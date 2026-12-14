/**
 * @fileoverview Changed files in the chat view: under each of Claude's replies, the files that
 * turn changed, each opening its diff in the thread, and a Changes panel beside the conversation
 * with every edit of the session and, on a second tab, the working tree's uncommitted changes.
 *
 * OPTIONAL and per-device: `chatViewChanges` (App Settings, next to the chat view's rows),
 * default OFF; only an explicit `true` turns it on. While it is off nothing is drawn or requested.
 *
 * Where the data comes from, all through routes that already exist:
 * - Claude's edits: the Edit history store (`GET /api/sessions/:id/edits?sync=1`, one edit's diff
 *   from `GET /api/sessions/:id/edits/:entryId`). The server reads the transcript only on these
 *   requests, and this module asks only while the chat view shows a session: when it starts
 *   showing one, after a tool that can change files ends (debounced), and when a turn ends.
 * - Uncommitted: the Git panel's routes (`GET /api/sessions/:id/git-status`, `GET .../git-diff`),
 *   read only while that tab is open.
 * Both answer nothing for a Docker session (neither runs there), so the feature stays off for one.
 *
 * Which turn an edit belongs to: the latest turn whose first message is at or before the edit's
 * time (`CodemanChatChanges.byTurn`). An edit before the first turn on screen, such as one from
 * before a `/clear`, shows only in the panel.
 *
 * Paths, agent descriptions and diffs are untrusted text: they are only ever written with
 * `textContent`, never `innerHTML`. Both surfaces carry `data-i18n-skip`, so the strings this
 * module draws go through `_chatViewT()`.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency chat-view.js (this._chatView, _chatViewT, _chatViewShowing, _chatViewSwitchShown)
 * @dependency edit-history-ui.js at runtime (_editHistoryTime)
 * @dependency git-status-ui.js at runtime (gitStatusLimits)
 * @dependency panels-ui.js at runtime (openFilePreview)
 * @dependency api-client.js at runtime (this._apiJson)
 * @loadorder 12.596 of 16, after chat-view.js, before entrance-animations.js
 */

/** Tool ends that can mean changed files (Agent/Task: a subagent's edits). */
const CHAT_CHANGES_FOLLOW_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Agent', 'Task']);
/** A burst of tool ends collapses into one read. */
const CHAT_CHANGES_DEBOUNCE_MS = 600;
/** A diff longer than this many rows shows its first CHAT_CHANGES_FOLD_SHOW rows until asked. */
const CHAT_CHANGES_FOLD_ROWS = 40;
const CHAT_CHANGES_FOLD_SHOW = 30;
/** Per-device "Main agent only" filter of the panel (a viewer convenience, so plain localStorage). */
const CHAT_CHANGES_MAIN_ONLY_KEY = 'codeman-chat-changes-main-only';
/** Until "Show older edits" is checked, the panel lists the edits of this many latest turns. */
const CHAT_CHANGES_RECENT_TURNS = 5;
/** Older blocks read one after another while "Show older edits" is on; a bound, never reached in practice. */
const CHAT_CHANGES_OLDER_MAX_READS = 50;
/** Per-device width of the panel, set by dragging its left edge (plain localStorage, like the filter). */
const CHAT_CHANGES_WIDTH_KEY = 'codeman-chat-changes-width';
/** The panel's width before anyone drags it, its narrowest, and what it always leaves the conversation. */
const CHAT_CHANGES_WIDTH_DEFAULT = 440;
const CHAT_CHANGES_WIDTH_MIN = 300;
const CHAT_CHANGES_CONVERSATION_MIN = 360;
/** One arrow key press on the resize handle; with Shift, four times as much. */
const CHAT_CHANGES_WIDTH_STEP = 16;

/**
 * Pure helpers, kept apart so the tests exercise the shipped code.
 */
const CodemanChatChanges = {
  /** The visible messages' turns as `{ turn, ts }`, each at its earliest message, oldest first. */
  turnStarts(messages) {
    const starts = new Map();
    for (const m of messages || []) {
      if (typeof m?.turn !== 'number') continue;
      const ts = Date.parse(m.timestamp || '');
      if (!Number.isFinite(ts)) continue;
      const prev = starts.get(m.turn);
      if (prev === undefined || ts < prev) starts.set(m.turn, ts);
    }
    return [...starts].map(([turn, ts]) => ({ turn, ts })).sort((a, b) => a.ts - b.ts);
  },

  /**
   * Code edits by turn (Map turn → entries, oldest first). An edit belongs to the latest turn that
   * started at or before it; one before the first start, or with no time, belongs to none.
   */
  byTurn(entries, starts) {
    const out = new Map();
    for (const e of entries || []) {
      if (e?.kind !== 'code' || !Number.isFinite(e.ts) || e.ts <= 0) continue;
      let turn = null;
      for (const s of starts) {
        if (s.ts <= e.ts) turn = s.turn;
        else break;
      }
      if (turn === null) continue;
      if (!out.has(turn)) out.set(turn, []);
      out.get(turn).push(e);
    }
    for (const list of out.values()) list.sort((a, b) => a.ts - b.ts);
    return out;
  },

  /**
   * One row per file: `{ path, relPath, added, removed, created, agentIds, entries }`, its entries
   * oldest first. Files in the order of their first edit, or `newestFirst` by their last.
   */
  files(entries, newestFirst = false) {
    const byPath = new Map();
    const sorted = [...(entries || [])].filter((e) => e?.kind === 'code').sort((a, b) => (a.ts || 0) - (b.ts || 0));
    for (const e of sorted) {
      let f = byPath.get(e.path);
      if (!f) {
        f = {
          path: e.path,
          relPath: e.relPath || e.path,
          added: 0,
          removed: 0,
          created: false,
          agentIds: [],
          entries: [],
          firstTs: e.ts || 0,
          lastTs: 0,
        };
        byPath.set(e.path, f);
      }
      f.added += Number(e.added) || 0;
      f.removed += Number(e.removed) || 0;
      if (e.created) f.created = true;
      if (e.agentId && !f.agentIds.includes(e.agentId)) f.agentIds.push(e.agentId);
      f.entries.push(e);
      f.lastTs = e.ts || f.lastTs;
    }
    const list = [...byPath.values()];
    return newestFirst ? list.sort((a, b) => b.lastTs - a.lastTs) : list.sort((a, b) => a.firstTs - b.firstTs);
  },

  /** `src/web/server.ts` → `{ dir: 'src/web/', name: 'server.ts' }`. */
  splitPath(path) {
    const p = String(path || '');
    const i = p.lastIndexOf('/');
    return i < 0 ? { dir: '', name: p } : { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
  },

  /**
   * Unified diff text → rows `{ kind, o, n, text }`, `kind` one of hunk, add, del, ctx, meta, with
   * the old (`o`) and new (`n`) line numbers from the hunk headers. Git's file header lines before
   * the first hunk are dropped, except a "Binary files … differ" line.
   */
  /**
   * The time from which the panel lists edits while older ones are hidden: the start of the
   * `count`-th latest turn, or of the first turn when there are fewer. Null with no turn on screen
   * (a fresh conversation), which hides every edit.
   */
  recentSince(starts, count) {
    if (!starts?.length) return null;
    return starts[Math.max(0, starts.length - count)].ts;
  },

  /**
   * The panel width to use for a wanted width in a chat view `total` pixels wide: at least
   * CHAT_CHANGES_WIDTH_MIN, and at most what leaves the conversation CHAT_CHANGES_CONVERSATION_MIN.
   * A view too narrow for both gets the minimum.
   */
  clampWidth(wanted, total) {
    // Infinity asks for the widest the view allows; only a missing number means the default.
    const w = typeof wanted === 'number' && !Number.isNaN(wanted) ? Math.round(wanted) : CHAT_CHANGES_WIDTH_DEFAULT;
    const max = Number.isFinite(total) && total > 0 ? total - CHAT_CHANGES_CONVERSATION_MIN : Infinity;
    return Math.max(CHAT_CHANGES_WIDTH_MIN, Math.min(w, max));
  },

  diffRows(text) {
    const rows = [];
    const lines = String(text || '').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    let o = 0;
    let n = 0;
    let inHunk = false;
    for (const line of lines) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) {
        o = Number(m[1]);
        n = Number(m[2]);
        inHunk = true;
        rows.push({ kind: 'hunk', o: '', n: '', text: line });
        continue;
      }
      if (!inHunk) {
        if (/^Binary files /.test(line)) rows.push({ kind: 'meta', o: '', n: '', text: line });
        continue;
      }
      const c = line[0];
      if (c === '+') rows.push({ kind: 'add', o: '', n: String(n++), text: line.slice(1) });
      else if (c === '-') rows.push({ kind: 'del', o: String(o++), n: '', text: line.slice(1) });
      else if (c === '\\') rows.push({ kind: 'meta', o: '', n: '', text: line });
      else if (c === ' ' || line === '')
        rows.push({ kind: 'ctx', o: String(o++), n: String(n++), text: line.slice(1) });
      else {
        // Another file's header in a multi-file diff: wait for its first hunk.
        inHunk = false;
      }
    }
    return rows;
  },
};

window.CodemanChatChanges = CodemanChatChanges;

Object.assign(CodemanApp.prototype, {
  /** Per-device setting, default OFF: only an explicit `true` turns it on. */
  isChatChangesEnabled() {
    return this.loadAppSettingsFromStorage?.().chatViewChanges === true;
  },

  /** Docker sessions get nothing from either source, so the feature stays off for them. */
  _chatChangesApplies(sessionId) {
    const session = sessionId ? this.sessions?.get(sessionId) : null;
    return !!session && !session.docker && this.isChatChangesEnabled();
  },

  _chatChangesEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  },

  _chatChangesButton(className, text) {
    const b = this._chatChangesEl('button', className, text);
    b.type = 'button';
    return b;
  },

  _chatChangesMainOnly() {
    try {
      return localStorage.getItem(CHAT_CHANGES_MAIN_ONLY_KEY) === '1';
    } catch {
      return false;
    }
  },

  /** The width this device chose for the panel, or null for the default. */
  _chatChangesStoredWidth() {
    try {
      const w = Number(localStorage.getItem(CHAT_CHANGES_WIDTH_KEY));
      return Number.isFinite(w) && w > 0 ? w : null;
    } catch {
      return null;
    }
  },

  /** Sets the panel's width (null: the default) and remembers it on this device when `save`. */
  _chatChangesApplyWidth(wanted, { save = false } = {}) {
    const view = this._chatView;
    const panel = view?.changesPanel;
    if (!panel) return;
    const total = view.root.getBoundingClientRect().width;
    const width = CodemanChatChanges.clampWidth(wanted ?? CHAT_CHANGES_WIDTH_DEFAULT, total);
    if (wanted === null) panel.style.removeProperty('--chat-changes-width');
    else panel.style.setProperty('--chat-changes-width', `${width}px`);
    const handle = view.changesResize;
    handle.setAttribute('aria-valuenow', String(width));
    handle.setAttribute('aria-valuemin', String(CHAT_CHANGES_WIDTH_MIN));
    handle.setAttribute(
      'aria-valuemax',
      String(CodemanChatChanges.clampWidth(Infinity, total || CHAT_CHANGES_WIDTH_DEFAULT * 2))
    );
    if (!save) return;
    try {
      if (wanted === null) localStorage.removeItem(CHAT_CHANGES_WIDTH_KEY);
      else localStorage.setItem(CHAT_CHANGES_WIDTH_KEY, String(width));
    } catch {
      /* private window: the width still holds for this page */
    }
  },

  /**
   * The panel's left edge is a separator: drag it, press the arrow keys on it, or double-click it
   * to go back to the default width. The panel sits at the inline end, so in a right-to-left page
   * it is on the left and the directions flip.
   */
  _chatChangesBindResize(handle, panel) {
    const view = this._chatView;
    const sign = () => (getComputedStyle(view.root).direction === 'rtl' ? -1 : 1);
    let drag = null;
    const end = (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      drag = null;
      document.body.classList.remove('chat-changes-resizing');
      handle.classList.remove('chat-changes-resize--active');
      this._chatChangesApplyWidth(panel.getBoundingClientRect().width, { save: true });
    };
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      drag = { id: ev.pointerId, x: ev.clientX, width: panel.getBoundingClientRect().width, sign: sign() };
      handle.setPointerCapture?.(ev.pointerId);
      document.body.classList.add('chat-changes-resizing');
      handle.classList.add('chat-changes-resize--active');
    });
    handle.addEventListener('pointermove', (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      this._chatChangesApplyWidth(drag.width + (drag.x - ev.clientX) * drag.sign);
    });
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
    handle.addEventListener('dblclick', () => this._chatChangesApplyWidth(null, { save: true }));
    handle.addEventListener('keydown', (ev) => {
      const step = CHAT_CHANGES_WIDTH_STEP * (ev.shiftKey ? 4 : 1);
      const now = panel.getBoundingClientRect().width;
      let wanted;
      if (ev.key === 'ArrowLeft') wanted = now + step * sign();
      else if (ev.key === 'ArrowRight') wanted = now - step * sign();
      else if (ev.key === 'Home') wanted = CHAT_CHANGES_WIDTH_MIN;
      else if (ev.key === 'End') wanted = Infinity;
      else return;
      ev.preventDefault();
      this._chatChangesApplyWidth(wanted, { save: true });
    });
  },

  _chatChangesSetMainOnly(on) {
    try {
      localStorage.setItem(CHAT_CHANGES_MAIN_ONLY_KEY, on ? '1' : '0');
    } catch {
      /* private window: the filter still works for this page */
    }
  },

  // ─── State ───────────────────────────────────────────────────

  /**
   * The data and view state of the session the chat view shows, made fresh when it shows
   * another. Diffs are cached by edit id (an edit never changes) and by git file key.
   */
  _chatChangesState(sessionId) {
    let s = this._chatChanges;
    if (!s || s.sessionId !== sessionId) {
      clearTimeout(s?.timer);
      s = this._chatChanges = {
        sessionId,
        epoch: (s?.epoch || 0) + 1,
        loaded: false,
        loading: false,
        data: null,
        diffs: new Map(),
        openTurns: new Set(),
        openFiles: new Set(),
        unfolded: new Set(),
        panelOpen: s?.panelOpen || false,
        tab: s?.tab || 'agent',
        selAgent: null,
        showOlder: false,
        selGit: null,
        git: null,
        gitDiffs: new Map(),
        timer: null,
      };
    }
    return s;
  },

  /** Called from `_chatViewSync` (and `_chatViewHide` with null): the session the chat view shows. */
  _chatChangesSync(sessionId) {
    const view = this._chatView;
    if (!view) return;
    this._chatChangesEnsureDom();
    const on = !!sessionId && this._chatChangesApplies(sessionId);
    if (!on) {
      view.changesBtn.hidden = true;
      view.changesPanel.hidden = true;
      view.root.classList.remove('chat-view--changes-open');
      for (const block of view.thread.querySelectorAll('.chat-changes')) block.remove();
      return;
    }
    const s = this._chatChangesState(sessionId);
    view.changesBtn.hidden = false;
    this._chatChangesPlaceButton();
    this._chatChangesRenderButton();
    this._chatChangesSetPanel(s.panelOpen);
    if (!s.loaded && !s.loading) this._chatChangesRefresh();
  },

  /** Called from `_chatViewForget`: a deleted session's cached edits go. */
  _chatChangesForget(sessionId) {
    if (this._chatChanges?.sessionId === sessionId) this._chatChanges = null;
  },

  /** Read the session's edits and redraw. Answers for a session no longer shown are dropped. */
  async _chatChangesRefresh() {
    const sid = this._chatView?.sessionId;
    if (!sid || !this._chatChangesApplies(sid) || !this._chatViewShowing()) return;
    const s = this._chatChangesState(sid);
    const epoch = s.epoch;
    s.loading = true;
    let data = null;
    try {
      data = await this._apiJson(`/api/sessions/${encodeURIComponent(sid)}/edits?sync=1`);
    } catch {
      data = null;
    }
    if (this._chatChanges !== s || s.epoch !== epoch) return;
    s.loading = false;
    s.loaded = true;
    if (data && typeof data === 'object' && Array.isArray(data.entries)) s.data = data;
    else if (!s.data) s.data = { state: 'error', entries: [], agents: {}, backfillTruncated: false };
    this._chatChangesRenderButton();
    this._chatChangesDecorate();
    this._chatChangesRenderPanel();
    if (s.panelOpen && s.tab === 'git') this._chatChangesRefreshGit();
  },

  /**
   * "Show older edits" was checked: read the transcript's older blocks one after another until the
   * server has none left, the box is unchecked or the chat view shows another session.
   */
  async _chatChangesLoadOlder() {
    const s = this._chatChanges;
    const sid = s?.sessionId;
    if (!sid || s.loadingOlder) return;
    s.loadingOlder = true;
    this._chatChangesRenderPanel();
    for (let i = 0; i < CHAT_CHANGES_OLDER_MAX_READS; i++) {
      if (this._chatChanges !== s || !s.showOlder || !s.data?.backfillTruncated) break;
      let data = null;
      try {
        data = await this._apiJson(`/api/sessions/${encodeURIComponent(sid)}/edits/older`, {
          method: 'POST',
          body: {},
        });
      } catch {
        data = null;
      }
      if (this._chatChanges !== s) return;
      if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) break;
      s.data = data;
      this._chatChangesRenderButton();
      this._chatChangesDecorate();
      this._chatChangesRenderPanel();
    }
    if (this._chatChanges !== s) return;
    s.loadingOlder = false;
    this._chatChangesRenderPanel();
  },

  /** A read soon, collapsing a burst of events into one. */
  _chatChangesSchedule(sessionId) {
    const s = this._chatChanges;
    if (!s || s.sessionId !== sessionId || !this._chatChangesApplies(sessionId)) return;
    clearTimeout(s.timer);
    s.timer = setTimeout(() => {
      s.timer = null;
      if (this._chatChanges === s) this._chatChangesRefresh();
    }, CHAT_CHANGES_DEBOUNCE_MS);
  },

  /** From `_onChatViewToolEnd`: a tool that can change files ended. */
  _chatChangesOnToolEnd(data) {
    if (data?.toolName !== undefined && !CHAT_CHANGES_FOLLOW_TOOLS.has(data.toolName)) return;
    this._chatChangesSchedule(data?.sessionId);
  },

  /** From `onChatViewTurnEvent`: a turn ended (a background subagent may have written after its tool end). */
  _chatChangesOnIdle(sessionId) {
    this._chatChangesSchedule(sessionId);
  },

  /** Code entries of the loaded list. */
  _chatChangesEntries() {
    return (this._chatChanges?.data?.entries || []).filter((e) => e.kind === 'code');
  },

  /**
   * The code entries the panel and the button count: those of the latest turns, or all of them
   * while "Show older edits" is checked.
   */
  _chatChangesShownEntries() {
    const all = this._chatChangesEntries();
    if (this._chatChanges?.showOlder) return all;
    const since = CodemanChatChanges.recentSince(
      CodemanChatChanges.turnStarts(this._chatView?.lastMessages),
      CHAT_CHANGES_RECENT_TURNS
    );
    return since === null ? [] : all.filter((e) => e.ts >= since);
  },

  _chatChangesAgentLabel(agentId) {
    const a = this._chatChanges?.data?.agents?.[agentId];
    const what = a?.description || a?.agentType || '';
    return what ? this._chatViewT('Agent: {what}', { what }) : this._chatViewT('Agent');
  },

  _chatChangesTime(ts) {
    if (typeof this._editHistoryTime === 'function') return this._editHistoryTime(ts);
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString();
  },

  /**
   * Something opened in the conversation grows downward from where the reader clicked. A view that
   * followed the bottom would scroll the click away, so it stops following until the reader goes
   * back to the bottom (chat-view.js `_chatViewKeepBottom`).
   */
  _chatChangesHoldPlace(el) {
    const view = this._chatView;
    if (view && el && view.thread.contains(el)) view.stuck = false;
  },

  _chatChangesOpenFile(path) {
    const sid = this._chatChanges?.sessionId;
    if (sid && path) this.openFilePreview?.(path, sid);
  },

  // ─── DOM ─────────────────────────────────────────────────────

  /**
   * The Changes button (beside the Chat / Terminal switch) and the panel (beside the
   * conversation). Made once, with the chat view's own DOM.
   */
  _chatChangesEnsureDom() {
    const view = this._chatView;
    if (!view || view.changesBtn) return;
    const btn = this._chatChangesButton('chat-view-changes-btn');
    btn.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M12 11v6M9 14h6"/></svg>';
    const label = this._chatChangesEl('span', 'chat-view-changes-label', this._chatViewT('Changes'));
    const count = this._chatChangesEl('span', 'chat-view-changes-count');
    count.hidden = true;
    btn.append(label, count);
    btn.addEventListener('click', () => {
      const s = this._chatChanges;
      if (s) this._chatChangesSetPanel(!s.panelOpen);
    });
    view.toggle.parentNode.append(btn);

    const panel = this._chatChangesEl('aside', 'chat-changes-panel');
    panel.hidden = true;
    panel.setAttribute('aria-label', this._chatViewT('Changes'));
    panel.setAttribute('data-i18n-skip', '');
    const head = this._chatChangesEl('div', 'chat-changes-panel-head');
    head.append(this._chatChangesEl('h2', 'chat-changes-panel-title', this._chatViewT('Changes')));
    const tabs = this._chatChangesEl('div', 'chat-changes-tabs');
    tabs.setAttribute('role', 'tablist');
    const tabAgent = this._chatChangesButton('chat-changes-tab', this._chatViewT("Claude's edits"));
    tabAgent.setAttribute('role', 'tab');
    tabAgent.dataset.tab = 'agent';
    const tabGit = this._chatChangesButton('chat-changes-tab', this._chatViewT('Uncommitted'));
    tabGit.setAttribute('role', 'tab');
    tabGit.dataset.tab = 'git';
    const close = this._chatChangesButton('chat-changes-close');
    close.setAttribute('aria-label', this._chatViewT('Close the Changes panel'));
    close.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    close.addEventListener('click', () => this._chatChangesSetPanel(false));
    tabs.append(tabAgent, tabGit, close);
    tabs.addEventListener('click', (ev) => {
      const tab = ev.target.closest?.('.chat-changes-tab');
      const s = this._chatChanges;
      if (!tab || !s || s.tab === tab.dataset.tab) return;
      s.tab = tab.dataset.tab;
      this._chatChangesRenderPanel();
      if (s.tab === 'git') this._chatChangesRefreshGit();
    });
    const body = this._chatChangesEl('div', 'chat-changes-panel-body');
    const resize = this._chatChangesEl('div', 'chat-changes-resize');
    resize.setAttribute('role', 'separator');
    resize.setAttribute('aria-orientation', 'vertical');
    resize.setAttribute('aria-label', this._chatViewT('Resize the Changes panel'));
    resize.title = this._chatViewT('Drag to resize. Double-click for the default width.');
    resize.tabIndex = 0;
    panel.append(resize, head, tabs, body);
    view.root.append(panel);
    panel.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        this._chatChangesSetPanel(false);
        view.changesBtn.focus();
      }
    });

    Object.assign(view, {
      changesBtn: btn,
      changesCount: count,
      changesPanel: panel,
      changesTabAgent: tabAgent,
      changesTabGit: tabGit,
      changesBody: body,
      changesResize: resize,
    });
    this._chatChangesBindResize(resize, panel);
  },

  /** The button sits left of the Chat / Terminal switch while that shows, else in its place. */
  _chatChangesPlaceButton() {
    const view = this._chatView;
    if (!view?.changesBtn) return;
    const offset = view.toggle.hidden ? 0 : view.toggle.offsetWidth + 8;
    view.changesBtn.style.setProperty('--chat-changes-offset', `${offset}px`);
  },

  _chatChangesRenderButton() {
    const view = this._chatView;
    const s = this._chatChanges;
    if (!view?.changesBtn || !s) return;
    const n = new Set(this._chatChangesShownEntries().map((e) => e.path)).size;
    view.changesCount.hidden = !s.loaded;
    view.changesCount.textContent = String(n);
    view.changesBtn.title =
      n === 1
        ? this._chatViewT('Claude changed 1 file')
        : this._chatViewT('Claude changed {n} files', { n: String(n) });
  },

  _chatChangesSetPanel(open) {
    const view = this._chatView;
    const s = this._chatChanges;
    if (!view?.changesPanel || !s) return;
    s.panelOpen = !!open;
    view.changesPanel.hidden = !open;
    view.root.classList.toggle('chat-view--changes-open', !!open);
    view.changesBtn.classList.toggle('chat-view-changes-btn--on', !!open);
    view.changesBtn.setAttribute('aria-expanded', String(!!open));
    if (open) {
      this._chatChangesApplyWidth(this._chatChangesStoredWidth());
      this._chatChangesRenderPanel();
      if (s.tab === 'git') this._chatChangesRefreshGit();
    }
  },

  // ─── Under each reply ────────────────────────────────────────

  /**
   * Put a "Changed N files" block at the end of each turn's last reply of Claude's that changed
   * files, and take it from wherever it no longer belongs. A block whose edits are unchanged is
   * left alone, so a re-read keeps its focus and what is open.
   */
  _chatChangesDecorate() {
    const view = this._chatView;
    const s = this._chatChanges;
    if (!view || !s || s.sessionId !== view.sessionId || !this._chatChangesApplies(s.sessionId)) return;
    const helpers = CodemanChatChanges;
    const byTurn = helpers.byTurn(this._chatChangesEntries(), helpers.turnStarts(view.lastMessages));
    const hosts = new Map();
    for (const el of view.thread.querySelectorAll('.rv-msg-assistant[data-turn]')) {
      hosts.set(Number(el.dataset.turn), el);
    }
    const keep = new Set();
    for (const [turn, entries] of byTurn) {
      const host = hosts.get(turn);
      if (!host) continue;
      let block = host.querySelector(':scope > .chat-changes');
      if (!block) {
        block =
          view.thread.querySelector(`.chat-changes[data-turn="${turn}"]`) || this._chatChangesEl('div', 'chat-changes');
        block.dataset.turn = String(turn);
        block.setAttribute('data-i18n-skip', '');
        host.append(block);
      }
      keep.add(block);
      const sig = entries.map((e) => e.id).join(',');
      if (block._sig !== sig) {
        block._sig = sig;
        this._chatChangesRenderTurn(block, turn, entries);
      }
    }
    for (const block of view.thread.querySelectorAll('.chat-changes')) {
      if (!keep.has(block)) block.remove();
    }
    // A new turn moves the window of latest turns, and the first render of the messages sets it.
    const since = helpers.recentSince(helpers.turnStarts(view.lastMessages), CHAT_CHANGES_RECENT_TURNS);
    if (since !== s.recentSince) {
      s.recentSince = since;
      this._chatChangesRenderButton();
      if (!s.showOlder) this._chatChangesRenderPanel();
    }
  },

  _chatChangesCounts(added, removed) {
    const add = this._chatChangesEl('span', 'chat-changes-add', `+${added}`);
    const del = this._chatChangesEl('span', 'chat-changes-del', `−${removed}`);
    return [add, del];
  },

  _chatChangesFilesLabel(n) {
    return n === 1 ? this._chatViewT('Changed 1 file') : this._chatViewT('Changed {n} files', { n: String(n) });
  },

  /** The block of one turn: its summary line, and while open its files. */
  _chatChangesRenderTurn(block, turn, entries) {
    const s = this._chatChanges;
    const files = CodemanChatChanges.files(entries);
    let added = 0;
    let removed = 0;
    for (const f of files) {
      added += f.added;
      removed += f.removed;
    }
    const open = s.openTurns.has(turn);
    const toggle = this._chatChangesButton('chat-changes-toggle');
    toggle.setAttribute('aria-expanded', String(open));
    toggle.append(
      this._chatChangesEl('span', 'chat-changes-chev', open ? '▾' : '▸'),
      this._chatChangesEl('span', 'chat-changes-summary', this._chatChangesFilesLabel(files.length)),
      ...this._chatChangesCounts(added, removed)
    );
    const list = this._chatChangesEl('div', 'chat-changes-files');
    list.hidden = !open;
    toggle.addEventListener('click', () => {
      const now = !s.openTurns.has(turn);
      if (now) this._chatChangesHoldPlace(block);
      if (now) s.openTurns.add(turn);
      else s.openTurns.delete(turn);
      toggle.setAttribute('aria-expanded', String(now));
      toggle.firstChild.textContent = now ? '▾' : '▸';
      list.hidden = !now;
    });
    for (const f of files) list.append(this._chatChangesTurnFile(turn, f));
    const panelLink = this._chatChangesButton('chat-changes-link', this._chatViewT('Open in the Changes panel'));
    panelLink.addEventListener('click', () => {
      s.tab = 'agent';
      s.selAgent = files[0]?.path || null;
      // A turn older than the latest ones is listed only with the older edits.
      const shown = new Set(this._chatChangesShownEntries().map((e) => e.id));
      if (!entries.every((e) => shown.has(e.id))) s.showOlder = true;
      this._chatChangesSetPanel(true);
    });
    list.append(panelLink);
    block.replaceChildren(toggle, list);
  },

  /** One file row in a turn's list, with its diff under it while open. */
  _chatChangesTurnFile(turn, f) {
    const s = this._chatChanges;
    const key = `${turn}\u0000${f.path}`;
    const wrap = this._chatChangesEl('div', 'chat-changes-file');
    const row = this._chatChangesFileRow(f, s.openFiles.has(key));
    const box = this._chatChangesEl('div', 'chat-changes-diffbox');
    const show = (open) => {
      row.setAttribute('aria-expanded', String(open));
      row.querySelector('.chat-changes-chev').textContent = open ? '▾' : '▸';
      box.hidden = !open;
      if (open) this._chatChangesFillEdits(box, f.entries, `t${turn}`, { withTurn: false });
    };
    row.addEventListener('click', () => {
      const open = !s.openFiles.has(key);
      if (open) this._chatChangesHoldPlace(wrap);
      if (open) s.openFiles.add(key);
      else s.openFiles.delete(key);
      show(open);
    });
    wrap.append(row, box);
    show(s.openFiles.has(key));
    return wrap;
  },

  /** A file row: chevron, path, badges, counts. */
  _chatChangesFileRow(f, open) {
    const row = this._chatChangesButton('chat-changes-row');
    row.setAttribute('aria-expanded', String(open));
    const { dir, name } = CodemanChatChanges.splitPath(f.relPath);
    const path = this._chatChangesEl('span', 'chat-changes-path');
    path.append(this._chatChangesEl('span', 'chat-changes-dir', dir), document.createTextNode(name));
    path.title = f.path;
    row.append(this._chatChangesEl('span', 'chat-changes-chev', open ? '▾' : '▸'), path);
    if (f.created)
      row.append(this._chatChangesEl('span', 'chat-changes-badge chat-changes-badge--new', this._chatViewT('new')));
    for (const id of f.agentIds)
      row.append(this._chatChangesEl('span', 'chat-changes-badge', this._chatChangesAgentLabel(id)));
    row.append(...this._chatChangesCounts(f.added, f.removed));
    return row;
  },

  // ─── Diffs ───────────────────────────────────────────────────

  /** Fill `box` with one card per edit, loading each edit's diff once. */
  _chatChangesFillEdits(box, entries, ctx, { withTurn, openButtons = true }) {
    const s = this._chatChanges;
    const card = this._chatChangesEl('div', 'chat-changes-card');
    for (const e of entries) {
      const head = this._chatChangesEl('div', 'chat-changes-card-head');
      const bits = [];
      if (withTurn && e.turn) bits.push(this._chatViewT('Turn {n}', { n: String(e.turn) }));
      bits.push(e.created ? this._chatViewT('New file') : this._chatViewT('Edit'));
      const time = this._chatChangesTime(e.ts);
      if (time) bits.push(time);
      if (e.agentId) bits.push(this._chatChangesAgentLabel(e.agentId));
      head.append(this._chatChangesEl('span', 'chat-changes-card-label', bits.join(' · ')));
      // The panel names the file once above its edits, with its own Open file button.
      if (openButtons) {
        const openBtn = this._chatChangesButton('chat-changes-mini', this._chatViewT('Open file'));
        openBtn.addEventListener('click', () => this._chatChangesOpenFile(e.path));
        head.append(openBtn);
      }
      const body = this._chatChangesEl('div', 'chat-changes-card-body');
      card.append(head, body);
      const cached = s.diffs.get(e.id);
      if (cached && typeof cached === 'object') {
        this._chatChangesFillDiff(body, cached, `${ctx}:${e.id}`);
      } else {
        body.append(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Loading…')));
        this._chatChangesLoadDiff(e.id).then((d) => {
          if (this._chatChanges === s && body.isConnected) this._chatChangesFillDiff(body, d, `${ctx}:${e.id}`);
        });
      }
    }
    box.replaceChildren(card);
  },

  /** One edit's diff, cached (an edit never changes). Resolves to `{ diff, truncated }` or `{ error }`. */
  _chatChangesLoadDiff(entryId) {
    const s = this._chatChanges;
    const sid = s?.sessionId;
    const have = s?.diffs.get(entryId);
    if (have) return have instanceof Promise ? have : Promise.resolve(have);
    const p = this._apiJson(`/api/sessions/${encodeURIComponent(sid)}/edits/${encodeURIComponent(entryId)}`)
      .catch(() => null)
      .then((d) => {
        const out = d && typeof d.diff === 'string' ? { diff: d.diff, truncated: !!d.truncated } : { error: true };
        if (this._chatChanges === s) {
          if (out.error) s.diffs.delete(entryId);
          else s.diffs.set(entryId, out);
        }
        return out;
      });
    s.diffs.set(entryId, p);
    return p;
  },

  /** Draw a diff into `body`; a long one folds until "Show all" (remembered by `foldKey`). */
  _chatChangesFillDiff(body, d, foldKey) {
    const s = this._chatChanges;
    if (d?.error) {
      body.replaceChildren(
        this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Could not load this diff'))
      );
      return;
    }
    const rows = CodemanChatChanges.diffRows(d.diff);
    const nodes = [];
    if (d.binary) nodes.push(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Binary file')));
    if (rows.length === 0 && !d.binary)
      nodes.push(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('No text changes')));
    const folded = rows.length > CHAT_CHANGES_FOLD_ROWS && !s.unfolded.has(foldKey);
    const lines = this._chatChangesEl('div', 'chat-changes-lines');
    lines.append(...(folded ? rows.slice(0, CHAT_CHANGES_FOLD_SHOW) : rows).map((r) => this._chatChangesLine(r)));
    if (rows.length) nodes.push(lines);
    if (folded) {
      const more = this._chatChangesButton(
        'chat-changes-link chat-changes-more',
        this._chatViewT('Show all {n} lines', { n: String(rows.length) })
      );
      more.addEventListener('click', () => {
        this._chatChangesHoldPlace(body);
        s.unfolded.add(foldKey);
        this._chatChangesFillDiff(body, d, foldKey);
      });
      nodes.push(more);
    }
    if (d.truncated)
      nodes.push(
        this._chatChangesEl(
          'div',
          'chat-changes-note',
          this._chatViewT('This diff was cut: it is too long to keep whole.')
        )
      );
    body.replaceChildren(...nodes);
  },

  _chatChangesLine(r) {
    const line = this._chatChangesEl('div', `chat-changes-line chat-changes-line--${r.kind}`);
    const sign = r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : '';
    line.append(
      this._chatChangesEl('span', 'chat-changes-ln', r.o),
      this._chatChangesEl('span', 'chat-changes-ln', r.n),
      this._chatChangesEl('span', 'chat-changes-sign', sign),
      this._chatChangesEl('span', 'chat-changes-code', r.text)
    );
    return line;
  },

  // ─── The Changes panel ───────────────────────────────────────

  _chatChangesRenderPanel() {
    const view = this._chatView;
    const s = this._chatChanges;
    if (!view?.changesPanel || !s || !s.panelOpen) return;
    for (const [btn, tab] of [
      [view.changesTabAgent, 'agent'],
      [view.changesTabGit, 'git'],
    ]) {
      btn.classList.toggle('chat-changes-tab--on', s.tab === tab);
      btn.setAttribute('aria-selected', String(s.tab === tab));
    }
    const scrollTop = view.changesBody.scrollTop;
    const nodes = s.tab === 'git' ? this._chatChangesGitNodes() : this._chatChangesAgentNodes();
    view.changesBody.replaceChildren(...nodes);
    view.changesBody.scrollTop = scrollTop;
  },

  _chatChangesAgentNodes() {
    const s = this._chatChanges;
    const recentN = { n: String(CHAT_CHANGES_RECENT_TURNS) };
    const nodes = [
      this._chatChangesEl(
        'p',
        'chat-changes-scope',
        s.showOlder
          ? this._chatViewT(
              'Every file Claude and its agents changed with Edit or Write in this session, newest first.'
            )
          : this._chatViewT(
              'The files Claude and its agents changed with Edit or Write in the last {n} turns, newest first.',
              recentN
            )
      ),
    ];
    if (!s.loaded) {
      nodes.push(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Loading…')));
      return nodes;
    }
    if (s.data?.state === 'error') {
      nodes.push(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Could not read the edits')));
      return nodes;
    }
    const mainOnly = this._chatChangesMainOnly();
    const label = this._chatChangesEl('label', 'chat-changes-check');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = mainOnly;
    box.addEventListener('change', () => {
      this._chatChangesSetMainOnly(box.checked);
      this._chatChangesRenderPanel();
    });
    label.append(box, document.createTextNode(this._chatViewT('Main agent only')));
    const olderLabel = this._chatChangesEl('label', 'chat-changes-check');
    const olderBox = document.createElement('input');
    olderBox.type = 'checkbox';
    olderBox.checked = !!s.showOlder;
    olderBox.addEventListener('change', () => {
      s.showOlder = olderBox.checked;
      this._chatChangesRenderButton();
      this._chatChangesRenderPanel();
      if (s.showOlder) this._chatChangesLoadOlder();
    });
    olderLabel.append(olderBox, document.createTextNode(this._chatViewT('Show older edits')));
    const checks = this._chatChangesEl('div', 'chat-changes-checks');
    checks.append(label, olderLabel);
    nodes.push(checks);

    // Each entry's turn, for the cards' labels.
    const turnOf = new Map();
    const byTurn = CodemanChatChanges.byTurn(
      this._chatChangesEntries(),
      CodemanChatChanges.turnStarts(this._chatView.lastMessages)
    );
    for (const [turn, list] of byTurn) for (const e of list) turnOf.set(e.id, turn);
    const entries = this._chatChangesShownEntries()
      .filter((e) => !mainOnly || !e.agentId)
      .map((e) => ({ ...e, turn: turnOf.get(e.id) }));
    const files = CodemanChatChanges.files(entries, true);
    if (files.length === 0 && !s.loadingOlder) {
      const empty = s.showOlder
        ? this._chatViewT('No file changes yet.')
        : this._chatViewT('No file changes in the last {n} turns.', recentN);
      nodes.push(this._chatChangesEl('div', 'chat-changes-note', empty));
    }
    const sel = files.some((f) => f.path === s.selAgent) ? s.selAgent : files[0]?.path;
    const list = this._chatChangesEl('div', 'chat-changes-list');
    for (const f of files) {
      const turns = [...new Set(f.entries.map((e) => e.turn).filter(Boolean))];
      const bits = [];
      if (turns.length) bits.push(this._chatViewT('Turn {n}', { n: turns.join(', ') }));
      bits.push(
        f.entries.length === 1
          ? this._chatViewT('1 edit')
          : this._chatViewT('{n} edits', { n: String(f.entries.length) })
      );
      if (f.created) bits.push(this._chatViewT('new file'));
      for (const id of f.agentIds) bits.push(this._chatChangesAgentLabel(id));
      list.append(
        this._chatChangesListRow(f.relPath, f.path, bits.join(' · '), [f.added, f.removed], f.path === sel, () => {
          s.selAgent = f.path;
          this._chatChangesRenderPanel();
        })
      );
    }
    nodes.push(list);
    if (s.showOlder && s.loadingOlder) {
      nodes.push(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Loading older edits…')));
    }
    const chosen = files.find((f) => f.path === sel);
    if (chosen) {
      nodes.push(this._chatChangesSelectedHead(chosen.relPath, chosen.path));
      const box = this._chatChangesEl('div', 'chat-changes-diffbox');
      this._chatChangesFillEdits(box, chosen.entries, 'panel', { withTurn: true, openButtons: false });
      nodes.push(box);
    }
    return nodes;
  },

  /** A selectable row of the panel's list. */
  _chatChangesListRow(shown, full, meta, counts, selected, onSelect) {
    const row = this._chatChangesButton('chat-changes-row chat-changes-row--list');
    if (selected) row.classList.add('chat-changes-row--on');
    row.setAttribute('aria-pressed', String(selected));
    const text = this._chatChangesEl('span', 'chat-changes-row-text');
    const { dir, name } = CodemanChatChanges.splitPath(shown);
    const path = this._chatChangesEl('span', 'chat-changes-path');
    path.append(this._chatChangesEl('span', 'chat-changes-dir', dir), document.createTextNode(name));
    path.title = full;
    text.append(path, this._chatChangesEl('span', 'chat-changes-meta', meta));
    row.append(text);
    if (counts) row.append(...this._chatChangesCounts(counts[0], counts[1]));
    row.addEventListener('click', onSelect);
    return row;
  },

  _chatChangesSelectedHead(shown, full) {
    const head = this._chatChangesEl('div', 'chat-changes-sel-head');
    const path = this._chatChangesEl('span', 'chat-changes-sel-path', shown);
    path.title = full;
    const openBtn = this._chatChangesButton('chat-changes-mini', this._chatViewT('Open file'));
    openBtn.addEventListener('click', () => this._chatChangesOpenFile(full));
    head.append(path, openBtn);
    return head;
  },

  // ─── Uncommitted (git) ───────────────────────────────────────

  async _chatChangesRefreshGit() {
    const s = this._chatChanges;
    const sid = s?.sessionId;
    if (!sid || s.gitLoading) return;
    s.gitLoading = true;
    if (!s.git) this._chatChangesRenderPanel();
    let data = null;
    try {
      const query = new URLSearchParams(this.gitStatusLimits?.() || {});
      data = await this._apiJson(`/api/sessions/${encodeURIComponent(sid)}/git-status?${query}`);
    } catch {
      data = null;
    }
    if (this._chatChanges !== s) return;
    s.gitLoading = false;
    s.git = data && typeof data === 'object' ? data : { state: 'error', repos: [] };
    // A file's diff may have changed since it was read.
    s.gitDiffs.clear();
    this._chatChangesRenderPanel();
  },

  /** The working tree's changed files across the workspace's repositories, as panel rows. */
  _chatChangesGitFiles() {
    const repos = (this._chatChanges?.git?.repos || []).filter((r) => r.status?.state === 'ok');
    const many = repos.length > 1;
    const out = [];
    for (const repo of repos) {
      for (const f of repo.status.files || []) {
        const shown = many && repo.path !== '.' ? `${repo.path}/${f.path}` : f.path;
        const root = String(repo.status.repoRoot || '').replace(/\/$/, '');
        out.push({
          key: `${repo.path}\u0000${f.path}\u0000${f.kind}`,
          repo: repo.path,
          path: f.path,
          kind: f.kind,
          worktree: f.worktree,
          shown,
          full: root ? `${root}/${f.path}` : f.path,
        });
      }
    }
    return out;
  },

  _chatChangesGitKind(f) {
    if (f.kind === 'untracked') return this._chatViewT('Untracked');
    if (f.kind === 'staged') return this._chatViewT('Staged');
    if (f.kind === 'conflicted') return this._chatViewT('Conflicted');
    return f.worktree === 'D' ? this._chatViewT('Deleted') : this._chatViewT('Modified');
  },

  _chatChangesGitNodes() {
    const s = this._chatChanges;
    const nodes = [
      this._chatChangesEl(
        'p',
        'chat-changes-scope',
        this._chatViewT(
          'The working tree against the last commit, from git. It also shows changes made by shell commands and by you.'
        )
      ),
    ];
    const git = s.git;
    if (!git) {
      nodes.push(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Loading…')));
      return nodes;
    }
    if (git.state === 'not-a-repo') {
      nodes.push(
        this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('This folder is not in a git repository.'))
      );
      return nodes;
    }
    if (git.state !== 'ok') {
      nodes.push(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Could not read git status')));
      return nodes;
    }
    const files = this._chatChangesGitFiles();
    if (files.length === 0) {
      nodes.push(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Nothing uncommitted.')));
      return nodes;
    }
    const sel = files.find((f) => f.key === s.selGit) || files[0];
    const list = this._chatChangesEl('div', 'chat-changes-list');
    for (const f of files) {
      list.append(
        this._chatChangesListRow(f.shown, f.full, this._chatChangesGitKind(f), null, f === sel, () => {
          s.selGit = f.key;
          this._chatChangesRenderPanel();
        })
      );
    }
    nodes.push(list, this._chatChangesSelectedHead(sel.shown, sel.full));
    const card = this._chatChangesEl('div', 'chat-changes-card');
    const head = this._chatChangesEl('div', 'chat-changes-card-head');
    head.append(
      this._chatChangesEl('span', 'chat-changes-card-label', this._chatViewT('Working tree against the last commit'))
    );
    const body = this._chatChangesEl('div', 'chat-changes-card-body');
    card.append(head, body);
    nodes.push(card);
    const cached = s.gitDiffs.get(sel.key);
    if (cached && !(cached instanceof Promise)) this._chatChangesFillDiff(body, cached, `git:${sel.key}`);
    else {
      body.append(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Loading…')));
      this._chatChangesLoadGitDiff(sel).then((d) => {
        if (this._chatChanges === s && body.isConnected) this._chatChangesFillDiff(body, d, `git:${sel.key}`);
      });
    }
    return nodes;
  },

  _chatChangesLoadGitDiff(f) {
    const s = this._chatChanges;
    const have = s.gitDiffs.get(f.key);
    if (have) return have instanceof Promise ? have : Promise.resolve(have);
    const query = new URLSearchParams({
      ...(this.gitStatusLimits?.() || {}),
      repo: f.repo,
      path: f.path,
      kind: f.kind,
    });
    const p = this._apiJson(`/api/sessions/${encodeURIComponent(s.sessionId)}/git-diff?${query}`)
      .catch(() => null)
      .then((d) => {
        const out =
          d && typeof d.diff === 'string'
            ? { diff: d.diff, truncated: !!d.truncated, binary: !!d.binary }
            : { error: true };
        if (this._chatChanges === s) {
          if (out.error) s.gitDiffs.delete(f.key);
          else s.gitDiffs.set(f.key, out);
        }
        return out;
      });
    s.gitDiffs.set(f.key, p);
    return p;
  },
});
