/**
 * @fileoverview Changed files in the chat view: under Claude's last reply of each turn that
 * changed files, the files that turn changed, each opening its diff in the thread, and a Changes
 * panel beside the conversation with the edits of the latest turns, the older ones in a section
 * that opens on request, and, on a second tab, the working tree's uncommitted changes.
 *
 * OPTIONAL and per-device: `chatViewChanges` (App Settings, next to the chat view's rows),
 * default OFF; only an explicit `true` turns it on. While it is off nothing is drawn or requested.
 *
 * Where the data comes from, all through routes that already exist:
 * - Claude's edits: the Edit history store (`GET /api/sessions/:id/edits?sync=1`, one edit's diff
 *   from `GET /api/sessions/:id/edits/:entryId`). The server reads the transcript only on these
 *   requests, and this module asks only while the chat view shows a session: when it starts
 *   showing one, after a tool that can change files ends (debounced), and when a turn ends.
 *   `POST /api/sessions/:id/edits/older` also reads the transcript, one block after another, and
 *   this module sends it only while the Changes panel's "Older edits" section is open.
 * - Uncommitted: the Git panel's routes. `GET /api/sessions/:id/git-status` is read while the panel
 *   is open on either tab, so the Uncommitted tab can show how many files are not committed;
 *   `GET .../git-diff` only while that tab is open. A read the reader asked for (opening the panel,
 *   switching to the Uncommitted tab) and the read after a turn ends send `fresh=1`, which skips the server's caches.
 *   The read after a tool ends does not, so the server's caches answer it: mid-turn, a newly changed
 *   file can show up to 4 s late, until the next tool end or the turn end.
 * Both answer nothing for a Docker session (neither runs there), so the feature stays off for one.
 *
 * Which turn an edit belongs to: the latest turn whose first message is at or before the edit's
 * time (`CodemanChatChanges.byTurn`). An edit before the first turn on screen, such as one from
 * before a `/clear`, shows only in the panel, under "Older edits".
 *
 * Paths, agent descriptions and diffs are untrusted text: they are only ever written with
 * `textContent`, never `innerHTML`. Both surfaces carry `data-i18n-skip`, so the strings this
 * module draws go through `_chatViewT()`.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency chat-view.js (this._chatView, _chatViewT, _chatViewShowing)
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
/** The panel's first section lists the edits of this many latest turns; "Older edits" lists the rest. */
const CHAT_CHANGES_RECENT_TURNS = 5;
/** Older blocks read one after another while "Older edits" is open; bounds a transcript that keeps answering with more blocks. */
const CHAT_CHANGES_OLDER_MAX_READS = 50;
/** Per-device width of the panel, set by dragging its left edge (plain localStorage, like the filter). */
const CHAT_CHANGES_WIDTH_KEY = 'codeman-chat-changes-width';
/** The panel's width before anyone drags it, its narrowest, and what it always leaves the conversation. */
const CHAT_CHANGES_WIDTH_DEFAULT = 440;
const CHAT_CHANGES_WIDTH_MIN = 300;
const CHAT_CHANGES_CONVERSATION_MIN = 360;
/** One arrow key press on either resize handle (width and list/diff split); with Shift, four times as much. */
const CHAT_CHANGES_RESIZE_STEP = 16;
/**
 * The panel's file list and the diff under it share its height. The list's share is kept per
 * device as a fraction, so it holds when the window's height changes; each side keeps a minimum.
 */
const CHAT_CHANGES_SPLIT_KEY = 'codeman-chat-changes-split';
/** Whether the reader left the panel open, so it opens again after a reload and in other sessions. */
const CHAT_CHANGES_OPEN_KEY = 'codeman-chat-changes-open';
/** The tab the reader last picked ('agent' or 'git'), so it shows again after a reload and in other sessions. */
const CHAT_CHANGES_TAB_KEY = 'codeman-chat-changes-tab';
const CHAT_CHANGES_SPLIT_DEFAULT = 0.4;
const CHAT_CHANGES_LIST_MIN = 72;
const CHAT_CHANGES_DIFF_MIN = 120;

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
   * The time from which an edit counts as recent in the panel: the start of the `count`-th latest
   * turn, or of the first turn when there are fewer. Null with no turn on screen (a fresh
   * conversation), which makes every edit an older one.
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

  /**
   * The file list's height for a wanted height in a panel body `total` pixels tall: at least
   * CHAT_CHANGES_LIST_MIN, and at most what leaves the diff CHAT_CHANGES_DIFF_MIN. A body too short
   * for both gets the list's minimum.
   */
  clampSplit(wanted, total) {
    const h = typeof wanted === 'number' && !Number.isNaN(wanted) ? Math.round(wanted) : 0;
    const max = Number.isFinite(total) && total > 0 ? total - CHAT_CHANGES_DIFF_MIN : Infinity;
    return Math.max(CHAT_CHANGES_LIST_MIN, Math.min(h, max));
  },

  /**
   * Unified diff text → rows `{ kind, o, n, text }`, `kind` one of hunk, add, del, ctx, meta, with
   * the old (`o`) and new (`n`) line numbers from the hunk headers. Git's file header lines before
   * the first hunk are dropped, except a "Binary files … differ" line. Git's combined diff of a
   * conflicted file (`@@@` headers, one prefix column per parent) reads as ordinary rows with only
   * the new line number.
   */
  diffRows(text) {
    const rows = [];
    const lines = String(text || '').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    let o = 0;
    let n = 0;
    let inHunk = false;
    // Prefix columns of a hunk's lines: one for an ordinary hunk, one per parent for a combined one.
    let cols = 1;
    let prefixRe = null;
    for (const line of lines) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      const combined = m ? null : /^(@{3,}) (?:-\d+(?:,\d+)? )+\+(\d+)(?:,\d+)? \1/.exec(line);
      if (m || combined) {
        o = m ? Number(m[1]) : 0;
        n = Number((m || combined)[2]);
        cols = combined ? combined[1].length - 1 : 1;
        prefixRe = new RegExp(`^[ +-]{${cols}}`);
        inHunk = true;
        rows.push({ kind: 'hunk', o: '', n: '', text: line });
        continue;
      }
      if (!inHunk) {
        if (/^Binary files /.test(line)) rows.push({ kind: 'meta', o: '', n: '', text: line });
        continue;
      }
      const c = line[0];
      if (c === '\\') {
        rows.push({ kind: 'meta', o: '', n: '', text: line });
      } else if (cols > 1) {
        // Git's combined diff: a '-' in any column removes the line, a '+' in any adds it.
        const prefix = line.slice(0, cols);
        if (line !== '' && !prefixRe.test(prefix)) {
          inHunk = false;
          continue;
        }
        const text = line.slice(cols);
        if (prefix.includes('-')) rows.push({ kind: 'del', o: '', n: '', text });
        else if (prefix.includes('+')) rows.push({ kind: 'add', o: '', n: String(n++), text });
        else rows.push({ kind: 'ctx', o: '', n: String(n++), text });
      } else if (c === '+') rows.push({ kind: 'add', o: '', n: String(n++), text: line.slice(1) });
      else if (c === '-') rows.push({ kind: 'del', o: String(o++), n: '', text: line.slice(1) });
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
   * Makes `handle` a separator that a pointer drag and the keyboard move. `axis` is 'x' or 'y';
   * `grow` is the pointer movement, in pixels, that grows what the handle sizes by one pixel
   * (-1 when moving left or up grows it). `size()` reads the current size, `apply(px, save)` sets
   * one, and a double-click calls `reset()`. Arrow keys step by CHAT_CHANGES_RESIZE_STEP along the
   * axis, Home and End go to the smallest and largest size.
   */
  _chatChangesBindDrag(handle, { axis, grow, size, apply, reset }) {
    let drag = null;
    const end = (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      drag = null;
      document.body.classList.remove('chat-changes-resizing', `chat-changes-resizing--${axis}`);
      handle.classList.remove('chat-changes-resize--active');
      apply(size(), true);
    };
    const at = (ev) => (axis === 'x' ? ev.clientX : ev.clientY);
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      drag = { id: ev.pointerId, from: at(ev), size: size(), grow: grow() };
      handle.setPointerCapture?.(ev.pointerId);
      document.body.classList.add('chat-changes-resizing', `chat-changes-resizing--${axis}`);
      handle.classList.add('chat-changes-resize--active');
    });
    handle.addEventListener('pointermove', (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      apply(drag.size + (at(ev) - drag.from) * drag.grow, false);
    });
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
    handle.addEventListener('dblclick', () => reset());
    handle.addEventListener('keydown', (ev) => {
      const step = CHAT_CHANGES_RESIZE_STEP * (ev.shiftKey ? 4 : 1);
      const back = axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
      const fwd = axis === 'x' ? 'ArrowRight' : 'ArrowDown';
      let wanted;
      if (ev.key === back) wanted = size() - step * grow();
      else if (ev.key === fwd) wanted = size() + step * grow();
      else if (ev.key === 'Home') wanted = 0;
      else if (ev.key === 'End') wanted = Infinity;
      else return;
      ev.preventDefault();
      apply(wanted, true);
    });
  },

  /**
   * The panel's left edge: it sits at the inline end, so dragging toward the start widens it, and
   * in a right-to-left page it is on the left and the direction flips.
   */
  _chatChangesBindResize(handle, panel) {
    const view = this._chatView;
    this._chatChangesBindDrag(handle, {
      axis: 'x',
      grow: () => (getComputedStyle(view.root).direction === 'rtl' ? 1 : -1),
      size: () => panel.getBoundingClientRect().width,
      apply: (px, save) => this._chatChangesApplyWidth(px, { save }),
      reset: () => this._chatChangesApplyWidth(null, { save: true }),
    });
  },

  /** Whether the reader last left the panel open ('1') or closed ('0') on this device; null if never. */
  _chatChangesStoredOpen() {
    try {
      const v = localStorage.getItem(CHAT_CHANGES_OPEN_KEY);
      return v === '1' ? true : v === '0' ? false : null;
    } catch {
      return null;
    }
  },

  /** The tab the reader last picked on this device, or null if never. */
  _chatChangesStoredTab() {
    try {
      const v = localStorage.getItem(CHAT_CHANGES_TAB_KEY);
      return v === 'agent' || v === 'git' ? v : null;
    } catch {
      return null;
    }
  },

  /** The share of the panel body's height that the file list had on this device, or null. */
  _chatChangesStoredSplit() {
    try {
      const f = Number(localStorage.getItem(CHAT_CHANGES_SPLIT_KEY));
      return Number.isFinite(f) && f > 0 && f < 1 ? f : null;
    } catch {
      return null;
    }
  },

  /**
   * Sets the file list's height from a wanted height in pixels (null: the default share) and, when
   * `save`, remembers its share of the body on this device. The list is sized as a share, so it
   * follows the window's height.
   */
  _chatChangesApplySplit(wantedPx, { save = false } = {}) {
    const view = this._chatView;
    const body = view?.changesBody;
    if (!body) return;
    // The share is of the whole body, as the CSS flex-basis reads it; the limits leave room for the line.
    const height = body.getBoundingClientRect().height;
    const total = height - view.changesSplit.getBoundingClientRect().height;
    const share =
      wantedPx === null || !(height > 0)
        ? CHAT_CHANGES_SPLIT_DEFAULT
        : CodemanChatChanges.clampSplit(wantedPx, total) / height;
    body.style.setProperty('--chat-changes-list-share', `${(share * 100).toFixed(2)}%`);
    const handle = view.changesSplit;
    handle.setAttribute('aria-valuenow', String(Math.round(share * height)));
    handle.setAttribute('aria-valuemin', String(CHAT_CHANGES_LIST_MIN));
    handle.setAttribute('aria-valuemax', String(CodemanChatChanges.clampSplit(Infinity, total)));
    if (!save) return;
    try {
      if (wantedPx === null) localStorage.removeItem(CHAT_CHANGES_SPLIT_KEY);
      else localStorage.setItem(CHAT_CHANGES_SPLIT_KEY, share.toFixed(4));
    } catch {
      /* private window: the split still holds for this page */
    }
  },

  /** Sets the list's share of the body directly (null: the default), for a stored share. */
  _chatChangesApplySplitShare(share) {
    const body = this._chatView?.changesBody;
    if (!body) return;
    if (share === null) body.style.removeProperty('--chat-changes-list-share');
    else body.style.setProperty('--chat-changes-list-share', `${(share * 100).toFixed(2)}%`);
  },

  /** The line between the file list and the diff: dragging down gives the list more height. */
  _chatChangesBindSplit(handle) {
    const view = this._chatView;
    this._chatChangesBindDrag(handle, {
      axis: 'y',
      grow: () => 1,
      size: () => view.changesList.getBoundingClientRect().height,
      apply: (px, save) => this._chatChangesApplySplit(px, { save }),
      reset: () => this._chatChangesApplySplit(null, { save: true }),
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
        reloadAgain: false,
        data: null,
        diffs: new Map(),
        openTurns: new Set(),
        openFiles: new Set(),
        unfolded: new Set(),
        panelOpen: this._chatChangesStoredOpen() ?? s?.panelOpen ?? false,
        tab: this._chatChangesStoredTab() ?? s?.tab ?? 'agent',
        selAgent: null,
        olderOpen: false,
        selGit: null,
        git: null,
        gitDiffs: new Map(),
        gitDiffsPrev: new Map(),
        gitDiffFailed: new Set(),
        gitAgain: false,
        gitAgainFresh: false,
        gitFreshNext: false,
        panelDiffSig: '',
        panelSelKey: '',
        shown: false,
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
      if (this._chatChanges) this._chatChanges.shown = false;
      view.changesBtn.hidden = true;
      view.changesPanel.hidden = true;
      view.root.classList.remove('chat-view--changes-open');
      for (const block of view.thread.querySelectorAll('.chat-changes')) block.remove();
      return;
    }
    const s = this._chatChangesState(sessionId);
    // True when the chat view starts showing this session's changes again (after the terminal, the
    // tile grid or another session), as opposed to one more `session:updated` while it shows.
    const reshow = !s.shown;
    s.shown = true;
    view.changesBtn.hidden = false;
    this._chatChangesPlaceButton();
    // A plain update must not rebuild the open panel or read git again.
    if (reshow || view.changesPanel.hidden === s.panelOpen) this._chatChangesSetPanel(s.panelOpen);
    if (!s.loaded && !s.loading) this._chatChangesRefresh();
    else if (reshow) {
      // The blocks left with the view; draw them from the list we have, then read what changed meanwhile.
      if (s.loaded) this._chatChangesDecorate();
      this._chatChangesRefresh();
      if (s.olderOpen && s.data?.backfillTruncated) this._chatChangesLoadOlder();
    }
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
    // A read that is running may have started before the change this call is about, so one more follows it.
    if (s.loading) {
      s.reloadAgain = true;
      return;
    }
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
    this._chatChangesDecorate();
    this._chatChangesRenderPanel();
    // Only the read that follows a turn end skips the server's caches; one per tool end would re-walk the workspace each time.
    const fresh = s.gitFreshNext;
    s.gitFreshNext = false;
    if (s.panelOpen) this._chatChangesRefreshGit({ fresh });
    if (s.reloadAgain) {
      s.reloadAgain = false;
      this._chatChangesRefresh();
    }
  },

  /**
   * "Older edits" was opened: read the transcript's older blocks one after another until the
   * server has none left, the section is closed or the chat view shows another session.
   */
  async _chatChangesLoadOlder() {
    const s = this._chatChanges;
    const sid = s?.sessionId;
    if (!sid || s.loadingOlder) return;
    s.loadingOlder = true;
    this._chatChangesRenderPanel();
    for (let i = 0; i < CHAT_CHANGES_OLDER_MAX_READS; i++) {
      if (this._chatChanges !== s || !s.olderOpen || !s.data?.backfillTruncated) break;
      // Stop reading when the feature went off or Chat no longer shows this session.
      if (!this._chatChangesApplies(sid) || !this._chatViewShowing() || this._chatView?.sessionId !== sid) break;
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
      this._chatChangesDecorate();
      this._chatChangesRenderPanel();
      // A failed read leaves the cursors where they were, so asking again would repeat it.
      if (data.state !== 'ok') break;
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
    const s = this._chatChanges;
    if (s && s.sessionId === sessionId) s.gitFreshNext = true;
    this._chatChangesSchedule(sessionId);
  },

  /** Code entries of the loaded list. */
  _chatChangesEntries() {
    return (this._chatChanges?.data?.entries || []).filter((e) => e.kind === 'code');
  },

  /**
   * Entries split into the panel's two sections: `recent` holds those of the latest turns, `older`
   * the rest. A turn's edits are always in one section, because the split is at a turn's start.
   */
  _chatChangesSections(entries) {
    const since = CodemanChatChanges.recentSince(
      CodemanChatChanges.turnStarts(this._chatView?.lastMessages),
      CHAT_CHANGES_RECENT_TURNS
    );
    const recent = [];
    const older = [];
    for (const e of entries) (since !== null && e.ts >= since ? recent : older).push(e);
    return { recent, older };
  },

  /** The code entries the panel may list: all of them, or the main agent's while "Main agent only" is checked. */
  _chatChangesPanelEntries() {
    const all = this._chatChangesEntries();
    return this._chatChangesMainOnly() ? all.filter((e) => !e.agentId) : all;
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
    btn.append(label);
    btn.addEventListener('click', () => {
      const s = this._chatChanges;
      if (s) this._chatChangesSetPanel(!s.panelOpen, { remember: true });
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
    const tabAgentCount = this._chatChangesEl('span', 'chat-changes-tab-count');
    tabAgentCount.hidden = true;
    tabAgent.append(tabAgentCount);
    const tabGit = this._chatChangesButton('chat-changes-tab', this._chatViewT('Uncommitted'));
    tabGit.setAttribute('role', 'tab');
    tabGit.dataset.tab = 'git';
    const tabGitCount = this._chatChangesEl('span', 'chat-changes-tab-count');
    tabGitCount.hidden = true;
    tabGit.append(tabGitCount);
    const close = this._chatChangesButton('chat-changes-close');
    close.setAttribute('aria-label', this._chatViewT('Close the Changes panel'));
    close.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    close.addEventListener('click', () => this._chatChangesSetPanel(false, { remember: true }));
    tabs.append(tabAgent, tabGit, close);
    tabs.addEventListener('click', (ev) => {
      const tab = ev.target.closest?.('.chat-changes-tab');
      const s = this._chatChanges;
      if (!tab || !s) return;
      // Stored even when the tab already shows: "Open in the Changes panel" may have put it there.
      try {
        localStorage.setItem(CHAT_CHANGES_TAB_KEY, tab.dataset.tab);
      } catch {
        /* private window: the tab still switches for this page */
      }
      if (s.tab === tab.dataset.tab) return;
      s.tab = tab.dataset.tab;
      this._chatChangesRenderPanel();
      if (s.tab === 'git') this._chatChangesRefreshGit();
    });
    const body = this._chatChangesEl('div', 'chat-changes-panel-body');
    const listPane = this._chatChangesEl('div', 'chat-changes-pane chat-changes-pane--list');
    const split = this._chatChangesEl('div', 'chat-changes-hsplit');
    split.setAttribute('role', 'separator');
    split.setAttribute('aria-orientation', 'horizontal');
    split.setAttribute('aria-label', this._chatViewT('Resize the file list'));
    split.title = this._chatViewT('Drag to resize. Double-click for the default height.');
    split.tabIndex = 0;
    const diffPane = this._chatChangesEl('div', 'chat-changes-pane chat-changes-pane--diff');
    body.append(listPane, split, diffPane);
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
        this._chatChangesSetPanel(false, { remember: true });
        view.changesBtn.focus();
      }
    });

    Object.assign(view, {
      changesBtn: btn,
      changesPanel: panel,
      changesTabAgent: tabAgent,
      changesTabAgentCount: tabAgentCount,
      changesTabGit: tabGit,
      changesTabGitCount: tabGitCount,
      changesBody: body,
      changesList: listPane,
      changesSplit: split,
      changesDiff: diffPane,
      changesResize: resize,
    });
    this._chatChangesBindResize(resize, panel);
    this._chatChangesBindSplit(split);
  },

  /** The button sits left of the Chat / Terminal switch while that shows, else in its place. */
  _chatChangesPlaceButton() {
    const view = this._chatView;
    if (!view?.changesBtn) return;
    const offset = view.toggle.hidden ? 0 : view.toggle.offsetWidth + 8;
    view.changesBtn.style.setProperty('--chat-changes-offset', `${offset}px`);
  },

  /**
   * Opens or closes the panel. `remember` is set when the reader opened or closed it, so the next
   * page load and the next session shown in Chat open it the same way.
   */
  _chatChangesSetPanel(open, { remember = false } = {}) {
    const view = this._chatView;
    const s = this._chatChanges;
    if (!view?.changesPanel || !s) return;
    s.panelOpen = !!open;
    if (remember) {
      try {
        localStorage.setItem(CHAT_CHANGES_OPEN_KEY, open ? '1' : '0');
      } catch {
        /* private window: the panel still opens and closes for this page */
      }
    }
    view.changesPanel.hidden = !open;
    view.root.classList.toggle('chat-view--changes-open', !!open);
    view.changesBtn.classList.toggle('chat-view-changes-btn--on', !!open);
    view.changesBtn.setAttribute('aria-expanded', String(!!open));
    if (open) {
      this._chatChangesApplyWidth(this._chatChangesStoredWidth());
      this._chatChangesApplySplitShare(this._chatChangesStoredSplit());
      this._chatChangesRenderPanel();
      // Read whichever tab is open, so the Uncommitted tab can say how many files are not committed.
      this._chatChangesRefreshGit();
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
    // A read that ends after Chat stopped showing the session draws nothing into the hidden thread.
    if (!this._chatViewShowing()) return;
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
      this._chatChangesRenderPanel();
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

  /**
   * The block of one turn: its summary line, and while open its files. A block that already exists
   * is updated in place: a file whose edits are unchanged keeps its row and diff nodes, so a
   * text selection and keyboard focus inside an open diff survive a new edit to another file.
   */
  _chatChangesRenderTurn(block, turn, entries) {
    const s = this._chatChanges;
    const files = CodemanChatChanges.files(entries);
    let added = 0;
    let removed = 0;
    for (const f of files) {
      added += f.added;
      removed += f.removed;
    }
    // The handlers read these, so they always see the latest edits of the turn.
    block._entries = entries;
    block._files = files;
    if (!block._toggle) {
      const open = s.openTurns.has(turn);
      const toggle = this._chatChangesButton('chat-changes-toggle');
      toggle.setAttribute('aria-expanded', String(open));
      toggle.append(
        this._chatChangesEl('span', 'chat-changes-chev', open ? '▾' : '▸'),
        this._chatChangesEl('span', 'chat-changes-summary', ''),
        ...this._chatChangesCounts(0, 0)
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
      const panelLink = this._chatChangesButton('chat-changes-link', this._chatViewT('Open in the Changes panel'));
      panelLink.addEventListener('click', () => {
        // Not stored: the link shows this reply's files, and the reader's own choice of tab stays.
        s.tab = 'agent';
        const section = this._chatChangesSections(block._entries).older.length ? 'older' : 'recent';
        s.selAgent = { section, path: block._files[0]?.path };
        const opens = section === 'older' && !s.olderOpen;
        if (opens) s.olderOpen = true;
        this._chatChangesSetPanel(true, { remember: true });
        if (opens) this._chatChangesLoadOlder();
        // An older turn's file can sit far down the list.
        this._chatView.changesList.querySelector('.chat-changes-row--on')?.scrollIntoView?.({ block: 'nearest' });
      });
      list.append(panelLink);
      block._toggle = toggle;
      block._list = list;
      block._panelLink = panelLink;
      block.replaceChildren(toggle, list);
    }
    const toggle = block._toggle;
    const list = block._list;
    toggle.querySelector('.chat-changes-summary').textContent = this._chatChangesFilesLabel(files.length);
    toggle.querySelector('.chat-changes-add').textContent = `+${added}`;
    toggle.querySelector('.chat-changes-del').textContent = `−${removed}`;
    const have = new Map();
    for (const wrap of list.querySelectorAll(':scope > .chat-changes-file')) have.set(wrap._path, wrap);
    const wanted = files.map((f) => {
      const sig = f.entries.map((e) => e.id).join(',');
      const old = have.get(f.path);
      if (old && old._sig === sig) return old;
      const wrap = this._chatChangesTurnFile(turn, f);
      wrap._path = f.path;
      wrap._sig = sig;
      return wrap;
    });
    const keep = new Set(wanted);
    for (const wrap of have.values()) if (!keep.has(wrap)) wrap.remove();
    // Moving a node drops its focus, so only a node that is out of place moves.
    wanted.forEach((wrap, i) => {
      if (list.children[i] !== wrap) list.insertBefore(wrap, list.children[i]);
    });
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
      if (open)
        this._chatChangesFillEdits(box, f.entries, `t${turn}`, {
          withTurn: false,
          root: this._chatView?.scroller || null,
        });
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

  /**
   * Fill `box` with one card per edit. Each edit's diff is read once, when its card first comes
   * near the screen, so a file edited many times does not send all its reads at once.
   * `ctx` prefixes each card's fold key in `s.unfolded`, so each surface must pass its own (`t<turn>`
   * in the thread, `panel` in the panel). `withTurn` labels each card with its turn, `openButtons`
   * adds an Open file button to each card, and `root` is the scroll container the observer watches.
   */
  _chatChangesFillEdits(box, entries, ctx, { withTurn, openButtons = true, root = null }) {
    const s = this._chatChanges;
    box._observer?.disconnect();
    box._observer = null;
    const Observer = window.IntersectionObserver;
    let observer = null;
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
      const cached = this._chatChangesCachedResult(s.diffs, e.id);
      if (cached) {
        this._chatChangesFillDiff(body, cached, `${ctx}:${e.id}`);
        continue;
      }
      body.append(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Loading…')));
      const load = () =>
        this._chatChangesLoadDiff(e.id).then((d) => {
          if (this._chatChanges === s && body.isConnected) this._chatChangesFillDiff(body, d, `${ctx}:${e.id}`);
        });
      if (typeof Observer !== 'function') {
        load();
        continue;
      }
      body._loadDiff = load;
      observer ??= new Observer(
        (records) => {
          for (const r of records) {
            if (!r.isIntersecting) continue;
            observer.unobserve(r.target);
            const go = r.target._loadDiff;
            r.target._loadDiff = null;
            go?.();
          }
        },
        { root, rootMargin: '200px' }
      );
      observer.observe(body);
    }
    box._observer = observer;
    box.replaceChildren(card);
  },

  /** Whether a cached value is the Promise of a read still going (a result is a plain object). */
  _chatChangesPending(value) {
    return typeof value?.then === 'function';
  },

  /** The resolved value cached under `key` in `map`, or null while it is absent or still loading. */
  _chatChangesCachedResult(map, key) {
    const have = map.get(key);
    return have && !this._chatChangesPending(have) ? have : null;
  },

  /**
   * One read of `url`, cached in `map` under `key` (the pending Promise first, then the result).
   * `toResult(answer)` maps the answer, or returns a falsy value when it is unusable. A failed read
   * is not kept, so the next ask tries again.
   */
  _chatChangesLoadOnce(map, key, url, toResult) {
    const s = this._chatChanges;
    const have = map.get(key);
    if (have) return this._chatChangesPending(have) ? have : Promise.resolve(have);
    const p = this._apiJson(url)
      .catch(() => null)
      .then((d) => {
        const out = toResult(d) || { error: true };
        if (this._chatChanges === s) {
          if (out.error) map.delete(key);
          else map.set(key, out);
        }
        return out;
      });
    map.set(key, p);
    return p;
  },

  /** One edit's diff, cached (an edit never changes). Resolves to `{ diff, truncated }` or `{ error }`. */
  _chatChangesLoadDiff(entryId) {
    const s = this._chatChanges;
    return this._chatChangesLoadOnce(
      s.diffs,
      entryId,
      `/api/sessions/${encodeURIComponent(s.sessionId)}/edits/${encodeURIComponent(entryId)}`,
      (d) => (d && typeof d.diff === 'string' ? { diff: d.diff, truncated: !!d.truncated } : null)
    );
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
    // A fragment, never `append(...rows)`: a huge diff would exceed the engine's argument limit.
    const fragment = document.createDocumentFragment();
    const shownRows = folded ? rows.slice(0, CHAT_CHANGES_FOLD_SHOW) : rows;
    for (const r of shownRows) fragment.appendChild(this._chatChangesLine(r));
    lines.appendChild(fragment);
    if (rows.length) nodes.push(lines);
    if (folded) {
      const more = this._chatChangesButton(
        'chat-changes-link chat-changes-more',
        this._chatViewT('Show all {n} lines', { n: String(rows.length) })
      );
      more.dataset.focusKey = `more:${foldKey}`;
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

  /**
   * Draws the panel. The reader's keyboard focus (by `data-focus-key`) and the diff pane's own
   * nodes survive a redraw: the diff pane is rebuilt only when what it shows changed, so a text
   * selection and its scroll position stay through a debounced re-read.
   */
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
    this._chatChangesRenderAgentCount();
    this._chatChangesRenderGitCount();
    const { listNodes, diff } = s.tab === 'git' ? this._chatChangesGitNodes() : this._chatChangesAgentNodes();
    const selKey = diff ? diff.selKey : '';
    const diffSig = diff ? `${selKey}\u0000${diff.sig}` : '';
    const active = document.activeElement;
    const focusKey =
      active?.dataset?.focusKey && (view.changesList.contains(active) || view.changesDiff.contains(active))
        ? active.dataset.focusKey
        : null;
    const listTop = view.changesList.scrollTop;
    const diffTop = view.changesDiff.scrollTop;
    view.changesList.replaceChildren(...listNodes);
    const keepDiff = !!diff && diffSig === s.panelDiffSig && view.changesDiff.childElementCount > 0;
    let diffNodes = [];
    if (!keepDiff) {
      for (const box of view.changesDiff.querySelectorAll('.chat-changes-diffbox')) box._observer?.disconnect();
      diffNodes = diff ? diff.build() : [];
      view.changesDiff.replaceChildren(...diffNodes);
    }
    s.panelDiffSig = diffSig;
    view.changesList.scrollTop = listTop;
    // Another file's diff starts at its top; a redraw of the same one keeps its place.
    view.changesDiff.scrollTop = selKey === s.panelSelKey ? diffTop : 0;
    s.panelSelKey = selKey;
    view.changesBody.classList.toggle('chat-changes-panel-body--split', !!diff);
    if (focusKey && !view.changesPanel.contains(document.activeElement)) {
      const again = [...view.changesPanel.querySelectorAll('[data-focus-key]')].find(
        (el) => el.dataset.focusKey === focusKey
      );
      again?.focus({ preventScroll: true });
    }
  },

  /**
   * The Claude's edits tab. Returns `{ listNodes, diff }`: `diff` is null while no file is selected,
   * else `{ selKey, sig, build }`, and `build()` creates the diff side and is called only when
   * that pane is redrawn.
   */
  _chatChangesAgentNodes() {
    const s = this._chatChanges;
    const nodes = [
      this._chatChangesEl(
        'p',
        'chat-changes-scope',
        this._chatViewT(
          'The files Claude and its agents changed with Edit or Write, newest first. Changes made by shell commands are not listed here: see Uncommitted.'
        )
      ),
    ];
    if (!s.loaded) {
      nodes.push(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Loading…')));
      return { listNodes: nodes, diff: null };
    }
    if (s.data?.state === 'error') {
      nodes.push(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Could not read the edits')));
      return { listNodes: nodes, diff: null };
    }
    // The transcript could not be read: what is listed is only what the store had saved.
    if (s.data?.state === 'unavailable' && s.data.reason !== 'no-transcript') {
      const reason = String(s.data.reason || '');
      nodes.push(
        this._chatChangesEl(
          'div',
          'chat-changes-note',
          this._chatViewT('Showing saved entries only: {reason}', { reason })
        )
      );
    }
    const mainOnly = this._chatChangesMainOnly();
    const label = this._chatChangesEl('label', 'chat-changes-check');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = mainOnly;
    box.dataset.focusKey = 'main-only';
    box.addEventListener('change', () => {
      this._chatChangesSetMainOnly(box.checked);
      this._chatChangesRenderPanel();
    });
    label.append(box, document.createTextNode(this._chatViewT('Main agent only')));
    const checks = this._chatChangesEl('div', 'chat-changes-checks');
    checks.append(label);
    nodes.push(checks);

    // Each entry's turn, for the cards' labels.
    const turnOf = new Map();
    const byTurn = CodemanChatChanges.byTurn(
      this._chatChangesEntries(),
      CodemanChatChanges.turnStarts(this._chatView.lastMessages)
    );
    for (const [turn, list] of byTurn) for (const e of list) turnOf.set(e.id, turn);
    const sections = this._chatChangesSections(
      this._chatChangesPanelEntries().map((e) => ({ ...e, turn: turnOf.get(e.id) }))
    );
    const recent = CodemanChatChanges.files(sections.recent, true);
    const older = CodemanChatChanges.files(sections.older, true);
    const rows = [
      ...recent.map((f) => ({ section: 'recent', f })),
      ...(s.olderOpen ? older.map((f) => ({ section: 'older', f })) : []),
    ];
    // A new turn can move the selected file to the other section, so its path alone also finds it.
    const chosen =
      rows.find((r) => r.section === s.selAgent?.section && r.f.path === s.selAgent.path) ||
      rows.find((r) => r.f.path === s.selAgent?.path) ||
      rows[0];
    const list = (section) => {
      const el = this._chatChangesEl('div', 'chat-changes-list');
      el.dataset.section = section;
      for (const r of rows) if (r.section === section) el.append(this._chatChangesAgentRow(r.f, section, r === chosen));
      return el;
    };

    const recentN = { n: String(CHAT_CHANGES_RECENT_TURNS) };
    nodes.push(this._chatChangesEl('h3', 'chat-changes-section', this._chatViewT('Last {n} turns', recentN)));
    if (recent.length) nodes.push(list('recent'));
    else {
      nodes.push(
        this._chatChangesEl(
          'div',
          'chat-changes-note',
          this._chatViewT('No file changes in the last {n} turns.', recentN)
        )
      );
    }
    // With nothing older loaded and nothing older to read, a closed section would open on nothing.
    if (s.olderOpen || older.length || s.data?.backfillTruncated) {
      nodes.push(this._chatChangesOlderToggle());
      if (s.olderOpen) {
        if (older.length) nodes.push(list('older'));
        let note = '';
        if (s.loadingOlder) note = this._chatViewT('Loading older edits…');
        else if (s.data?.backfillTruncated) note = this._chatViewT('Some older edits could not be read.');
        else if (!older.length) note = this._chatViewT('No older edits.');
        if (note) nodes.push(this._chatChangesEl('div', 'chat-changes-note', note));
      }
    }
    if (!chosen) return { listNodes: nodes, diff: null };
    const { section, f } = chosen;
    return {
      listNodes: nodes,
      diff: {
        selKey: `agent:${section}:${f.path}`,
        sig: f.entries.map((e) => `${e.id}:${e.turn ?? ''}`).join(','),
        build: () => {
          const box = this._chatChangesEl('div', 'chat-changes-diffbox');
          this._chatChangesFillEdits(box, f.entries, 'panel', {
            withTurn: true,
            openButtons: false,
            root: this._chatView?.changesDiff || null,
          });
          return [this._chatChangesSelectedHead(f.relPath, f.path), box];
        },
      },
    };
  },

  /** The heading of the older edits, which opens and closes them. Opening reads what is not loaded yet. */
  _chatChangesOlderToggle() {
    const s = this._chatChanges;
    const toggle = this._chatChangesButton('chat-changes-section chat-changes-section--toggle');
    toggle.dataset.focusKey = 'older';
    toggle.setAttribute('aria-expanded', String(s.olderOpen));
    toggle.append(
      this._chatChangesEl('span', 'chat-changes-chev', s.olderOpen ? '▾' : '▸'),
      document.createTextNode(this._chatViewT('Older edits'))
    );
    toggle.addEventListener('click', () => {
      s.olderOpen = !s.olderOpen;
      this._chatChangesRenderPanel();
      if (!s.olderOpen) return;
      if (s.data?.backfillTruncated) this._chatChangesLoadOlder();
      // The list is short, so the files would open below its visible part.
      const pane = this._chatView.changesList;
      const drawn = pane.querySelector('.chat-changes-section--toggle');
      if (drawn) pane.scrollTop += drawn.getBoundingClientRect().top - pane.getBoundingClientRect().top;
    });
    return toggle;
  },

  /** One file of a section of the Claude's edits tab. */
  _chatChangesAgentRow(f, section, selected) {
    const s = this._chatChanges;
    const turns = [...new Set(f.entries.map((e) => e.turn).filter(Boolean))];
    const bits = [];
    if (turns.length) bits.push(this._chatViewT('Turn {n}', { n: turns.join(', ') }));
    bits.push(
      f.entries.length === 1 ? this._chatViewT('1 edit') : this._chatViewT('{n} edits', { n: String(f.entries.length) })
    );
    if (f.created) bits.push(this._chatViewT('new file'));
    for (const id of f.agentIds) bits.push(this._chatChangesAgentLabel(id));
    return this._chatChangesListRow(
      f.relPath,
      f.path,
      bits.join(' · '),
      [f.added, f.removed],
      selected,
      () => {
        s.selAgent = { section, path: f.path };
        this._chatChangesRenderPanel();
      },
      `row:agent:${section}:${f.path}`
    );
  },

  /** A selectable row of the panel's list. */
  _chatChangesListRow(shown, full, meta, counts, selected, onSelect, focusKey) {
    const row = this._chatChangesButton('chat-changes-row chat-changes-row--list');
    row.dataset.focusKey = focusKey;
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
    openBtn.dataset.focusKey = 'open';
    openBtn.addEventListener('click', () => this._chatChangesOpenFile(full));
    head.append(path, openBtn);
    return head;
  },

  // ─── Uncommitted (git) ───────────────────────────────────────

  /**
   * Read the Uncommitted tab's status. `fresh` (default true, for a read the reader asked for)
   * sends `fresh=1`, which skips the server's caches.
   */
  async _chatChangesRefreshGit({ fresh = true } = {}) {
    const s = this._chatChanges;
    const sid = s?.sessionId;
    if (!sid) return;
    // A read that is running may have started before the change this call is about, so one more follows it.
    // That read is fresh when any of the calls it stands for asked for fresh.
    if (s.gitLoading) {
      s.gitAgain = true;
      if (fresh) s.gitAgainFresh = true;
      return;
    }
    s.gitLoading = true;
    if (!s.git) this._chatChangesRenderPanel();
    let data = null;
    try {
      const query = new URLSearchParams({ ...(this.gitStatusLimits?.() || {}), ...(fresh ? { fresh: '1' } : {}) });
      data = await this._apiJson(`/api/sessions/${encodeURIComponent(sid)}/git-status?${query}`);
    } catch {
      data = null;
    }
    if (this._chatChanges !== s) return;
    s.gitLoading = false;
    s.git = data && typeof data === 'object' ? data : { state: 'error', repos: [] };
    // A file's diff may have changed since it was read, so each is read again. The diffs already
    // read stay on screen meanwhile, so the reader keeps their place.
    // Only a row of the new list can be drawn, so only its diff is kept.
    const resolved = new Map([...s.gitDiffs].filter(([, v]) => !this._chatChangesPending(v)));
    const prev = new Map();
    for (const { key } of this._chatChangesGitFiles()) {
      const have = resolved.get(key) || s.gitDiffsPrev.get(key);
      if (have) prev.set(key, have);
    }
    s.gitDiffsPrev = prev;
    s.gitDiffs = new Map();
    s.gitDiffFailed = new Set();
    this._chatChangesRenderPanel();
    if (s.gitAgain) {
      const again = { fresh: s.gitAgainFresh };
      s.gitAgain = false;
      s.gitAgainFresh = false;
      if (s.panelOpen) await this._chatChangesRefreshGit(again);
    }
  },

  /**
   * How many files the Claude's edits tab lists for the latest turns, on the tab itself. Files under
   * "Older edits" are not counted, open or closed. Hidden until the list is read.
   */
  _chatChangesRenderAgentCount() {
    const view = this._chatView;
    const s = this._chatChanges;
    const el = view?.changesTabAgentCount;
    if (!el) return;
    const known = !!s?.loaded && s.data?.state !== 'error';
    const n = known
      ? new Set(this._chatChangesSections(this._chatChangesPanelEntries()).recent.map((e) => e.path)).size
      : 0;
    el.hidden = !known;
    el.textContent = known ? String(n) : '';
    const turns = String(CHAT_CHANGES_RECENT_TURNS);
    if (!known) view.changesTabAgent.removeAttribute('title');
    else
      view.changesTabAgent.title =
        n === 1
          ? this._chatViewT('1 file changed in the last {turns} turns', { turns })
          : this._chatViewT('{n} files changed in the last {turns} turns', { n: String(n), turns });
  },

  /**
   * The number on the Uncommitted tab: the files git reports as not committed, summed over the
   * repositories it could read. The count is exact even where git cut the list short. The tab shows
   * no number before the first read, for a folder outside git and when there is nothing to commit.
   */
  _chatChangesRenderGitCount() {
    const view = this._chatView;
    const el = view?.changesTabGitCount;
    if (!el) return;
    const repos = (this._chatChanges?.git?.repos || []).filter((r) => r.status?.state === 'ok');
    const n = repos.reduce((sum, r) => sum + (Number(r.status.counts?.uncommitted) || 0), 0);
    el.hidden = !n;
    el.textContent = n ? String(n) : '';
    const title = !n
      ? ''
      : n === 1
        ? this._chatViewT('1 file not committed')
        : this._chatViewT('{n} files not committed', { n: String(n) });
    if (title) view.changesTabGit.title = title;
    else view.changesTabGit.removeAttribute('title');
  },

  /** The working tree's changed files across the workspace's repositories, as panel rows. */
  _chatChangesGitFiles() {
    const all = this._chatChanges?.git?.repos || [];
    // A repository that could not be read still counts, so a readable one keeps its name prefix.
    const many = all.length > 1;
    const out = [];
    for (const repo of all.filter((r) => r.status?.state === 'ok')) {
      for (const f of repo.status.files || []) {
        const shown = many && repo.path !== '.' ? `${repo.path}/${f.path}` : f.path;
        const root = String(repo.status.repoRoot || '').replace(/\/$/, '');
        out.push({
          key: `${repo.path}\u0000${f.path}\u0000${f.kind}`,
          // The route takes the repository's absolute root, as the Git panel sends it.
          repo: repo.status.repoRoot,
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

  /** What the diff of a row compares, by the row's kind (a file can have a staged and an unstaged row). */
  _chatChangesGitBase(f) {
    if (f.kind === 'staged') return this._chatViewT('Staged: the index against the last commit');
    if (f.kind === 'untracked') return this._chatViewT('New file, not tracked by git');
    if (f.kind === 'conflicted') return this._chatViewT("Conflict: git's combined diff");
    return this._chatViewT('Not staged: the working tree against the staged version');
  },

  /** Notes for a list that git cut short: files per repository, and repositories under the folder. */
  _chatChangesGitTruncation(git) {
    const notes = [];
    const cut = (git.repos || []).filter((r) => r.status?.filesTruncated);
    if (cut.length) {
      const n = Math.max(...cut.map((r) => (r.status.files || []).length));
      notes.push(
        this._chatViewT('Showing only the first {n} changed files of a repository. The Git panel counts them all.', {
          n: String(n),
        })
      );
    }
    if (git.reposTruncated) {
      const n = git.repoLimit || (git.repos || []).length;
      notes.push(
        this._chatViewT(
          'Showing the first {n} repositories under this folder. Raise “Git status: max repositories” in Settings → Bottom bar to see more.',
          { n: String(n) }
        )
      );
    }
    return notes.map((text) => this._chatChangesEl('div', 'chat-changes-note', text));
  },

  /**
   * The Uncommitted tab. Returns `{ listNodes, diff }`: `diff` is null while no file is selected,
   * else `{ selKey, sig, build }`, and `build()` creates the diff side and is called only when
   * that pane is redrawn.
   */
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
      return { listNodes: nodes, diff: null };
    }
    if (git.state === 'not-a-repo') {
      nodes.push(
        this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('This folder is not in a git repository.'))
      );
      return { listNodes: nodes, diff: null };
    }
    if (git.state !== 'ok') {
      nodes.push(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Could not read git status')));
      return { listNodes: nodes, diff: null };
    }
    const files = this._chatChangesGitFiles();
    const unread = (git.repos || []).filter((r) => r.status?.state === 'error').length;
    const unreadText =
      unread === 1
        ? this._chatViewT('Could not read git status of 1 repository.')
        : this._chatViewT('Could not read git status of {n} repositories.', { n: String(unread) });
    const unreadNote = unread ? this._chatChangesEl('div', 'chat-changes-note', unreadText) : null;
    if (files.length === 0) {
      nodes.push(
        unreadNote || this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Nothing uncommitted.'))
      );
      return { listNodes: nodes, diff: null };
    }
    const sel = files.find((f) => f.key === s.selGit) || files[0];
    const list = this._chatChangesEl('div', 'chat-changes-list');
    for (const f of files) {
      list.append(
        this._chatChangesListRow(
          f.shown,
          f.full,
          this._chatChangesGitKind(f),
          null,
          f === sel,
          () => {
            s.selGit = f.key;
            this._chatChangesRenderPanel();
          },
          `row:git:${f.key}`
        )
      );
    }
    nodes.push(list, ...this._chatChangesGitTruncation(git));
    if (unreadNote) nodes.push(unreadNote);
    const foldKey = `git:${sel.key}`;
    const failed = s.gitDiffFailed.has(sel.key);
    const fresh = failed ? null : this._chatChangesCachedResult(s.gitDiffs, sel.key);
    // While the diff is read again, the earlier one stays drawn.
    const shown = failed ? { error: true } : fresh || s.gitDiffsPrev.get(sel.key) || null;
    if (!fresh && !failed) {
      // The panel redraws when the read ends; its signature leaves an unchanged diff alone. A failed
      // read is remembered until the next git-status read, so its own redraw does not ask again.
      // A refresh in between starts a new set; a failure of the read it replaced is not the new read's.
      const failedSet = s.gitDiffFailed;
      this._chatChangesLoadGitDiff(sel).then((d) => {
        if (this._chatChanges !== s) return;
        if (d.error && s.gitDiffFailed === failedSet) failedSet.add(sel.key);
        this._chatChangesRenderPanel();
      });
    }
    return {
      listNodes: nodes,
      diff: {
        selKey: `git:${sel.key}`,
        sig: shown
          ? `${shown.error ? 'e' : ''}${shown.binary ? 'b' : ''}${shown.truncated ? 't' : ''}:${shown.diff}`
          : 'loading',
        build: () => {
          const card = this._chatChangesEl('div', 'chat-changes-card');
          const head = this._chatChangesEl('div', 'chat-changes-card-head');
          head.append(this._chatChangesEl('span', 'chat-changes-card-label', this._chatChangesGitBase(sel)));
          const body = this._chatChangesEl('div', 'chat-changes-card-body');
          card.append(head, body);
          if (shown) this._chatChangesFillDiff(body, shown, foldKey);
          else body.append(this._chatChangesEl('div', 'chat-changes-note', this._chatViewT('Loading…')));
          return [this._chatChangesSelectedHead(sel.shown, sel.full), card];
        },
      },
    };
  },

  _chatChangesLoadGitDiff(f) {
    const s = this._chatChanges;
    const query = new URLSearchParams({
      ...(this.gitStatusLimits?.() || {}),
      repo: f.repo,
      path: f.path,
      kind: f.kind,
    });
    return this._chatChangesLoadOnce(
      s.gitDiffs,
      f.key,
      `/api/sessions/${encodeURIComponent(s.sessionId)}/git-diff?${query}`,
      (d) => (d && typeof d.diff === 'string' ? { diff: d.diff, truncated: !!d.truncated, binary: !!d.binary } : null)
    );
  },
});
