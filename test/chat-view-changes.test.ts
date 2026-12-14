/**
 * @fileoverview Changed files in the chat view (chat-view-changes.js).
 *
 * What is pinned, and why:
 * - The pure helpers (`CodemanChatChanges`): an edit belongs to the latest turn that started at
 *   or before it, one from before the first turn on screen belongs to none, images are left out,
 *   files add up their edits, and diff rows carry the line numbers their hunk headers give.
 * - Under each reply of Claude's whose turn changed files, one "Changed N files" line; it opens
 *   the files, and a file opens its diff, read once from the Edit history route.
 * - Paths and diffs are untrusted text and are drawn as text.
 * - The per-device setting is off unless it is `true`, and a Docker session never gets it: no
 *   button, no lines, no request.
 * - The Changes panel lists the edits of the last 5 turns newest first until "Show older edits" reads
 *   and lists every edit, filters subagent edits on request, and
 *   its Uncommitted tab reads the Git panel's routes with the repository, path and kind git gave.
 * - The panel's width and the split between its file list and diff move by drag, arrow keys and
 *   Home/End, stay within their limits, are kept on this device, and reset on double-click.
 * - The panel opens as the reader last left it, after a reload and in the next session shown.
 *
 * The real constants.js, chat-view.js and chat-view-changes.js run inside a JSDOM window.
 *
 * Port: N/A.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

const read = (f: string) => readFileSync(resolve(import.meta.dirname, '../src/web/public', f), 'utf8');

type Entry = {
  id: string;
  ts: number;
  path: string;
  relPath: string;
  kind: 'code' | 'image';
  tool: string;
  created: boolean;
  added: number;
  removed: number;
  truncated: boolean;
  agentId?: string;
};

type Helpers = {
  turnStarts(messages: unknown[]): Array<{ turn: number; ts: number }>;
  byTurn(entries: Entry[], starts: Array<{ turn: number; ts: number }>): Map<number, Entry[]>;
  files(
    entries: Entry[],
    newestFirst?: boolean
  ): Array<{ path: string; added: number; removed: number; created: boolean; agentIds: string[]; entries: Entry[] }>;
  diffRows(text: string): Array<{ kind: string; o: string; n: string; text: string }>;
  clampWidth(wanted: number, total: number): number;
  clampSplit(wanted: number, total: number): number;
};

const at = (hms: string) => Date.parse(`2026-12-14T${hms}Z`);
const iso = (hms: string) => `2026-12-14T${hms}Z`;

const entry = (id: string, hms: string, path: string, more: Partial<Entry> = {}): Entry => ({
  id,
  ts: at(hms),
  path: `/work/${path}`,
  relPath: path,
  kind: 'code',
  tool: 'Edit',
  created: false,
  added: 1,
  removed: 1,
  truncated: false,
  ...more,
});

const MESSAGES = [
  { role: 'user', text: 'one', turn: 1, timestamp: iso('10:00:00') },
  { role: 'assistant', text: 'did one', turn: 1, timestamp: iso('10:00:40') },
  { role: 'user', text: 'two', turn: 2, timestamp: iso('10:05:00') },
  { role: 'assistant', text: 'did two', turn: 2, timestamp: iso('10:06:00') },
  { role: 'user', text: 'three', turn: 3, timestamp: iso('10:10:00') },
  { role: 'assistant', text: 'nothing to do', turn: 3, timestamp: iso('10:10:20') },
];

const ENTRIES: Entry[] = [
  entry('e0', '09:59:00', 'src/old.ts'),
  entry('e1', '10:00:10', 'src/a.ts', { added: 2, removed: 1 }),
  entry('e2', '10:00:20', 'src/<b>x</b>.ts', { added: 3, removed: 0 }),
  entry('e3', '10:05:30', 'src/a.ts', { added: 1, removed: 4 }),
  entry('e4', '10:05:40', 'out/plot.png', { kind: 'image' }),
  entry('e5', '10:05:50', 'docs/d.md', { agentId: 'ag1', created: true, tool: 'Write', added: 5, removed: 0 }),
];

const DIFF = '@@ -10,3 +10,3 @@\n keep\n-old <i>line</i>\n+new line\n keep2';

const GIT = {
  state: 'ok',
  repos: [
    {
      name: 'work',
      path: '.',
      status: {
        state: 'ok',
        repoRoot: '/work',
        files: [
          { path: 'src/a.ts', index: '.', worktree: 'M', kind: 'unstaged' },
          { path: '.changeset/x.md', index: '?', worktree: '?', kind: 'untracked' },
        ],
      },
    },
  ],
};

function load(
  opts: {
    settings?: Record<string, unknown>;
    messages?: unknown[];
    entries?: Entry[];
    /** Entries each `POST .../edits/older` adds, one block per call. */
    olderBlocks?: Entry[][];
  } = {}
) {
  const dom = new JSDOM(
    `<!doctype html><body><input type="file" id="attachFileInput" accept="image/*">
     <div class="terminal-wrap"><div id="terminalContainer"></div><textarea id="cjkInput"></textarea></div></body>`,
    { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://localhost/' }
  );
  const win = dom.window as unknown as Window & { eval: (s: string) => unknown; [k: string]: unknown };
  win.__codemanChatViewModes = ['claude'];
  win.eval('class CodemanApp {}; window.CodemanApp = CodemanApp;');
  win.eval(read('constants.js'));
  win.eval(read('chat-view.js'));
  win.eval(read('chat-view-changes.js'));
  const proto = (win.CodemanApp as { prototype: object }).prototype;
  const settings = opts.settings ?? { chatViewChanges: true };
  let stored = [...(opts.entries ?? ENTRIES)];
  const older = [...(opts.olderBlocks ?? [])];
  const list = () => ({
    state: 'ok',
    backfillTruncated: older.length > 0,
    agents: { ag1: { description: 'Update docs', agentType: 'general' } },
    entries: stored,
  });
  const apiJson = vi.fn(async (path: string) => {
    if (path.includes('/last-response')) return { messages: opts.messages ?? MESSAGES };
    if (path.endsWith('/composer-read')) return { read: true };
    if (path.includes('/edits?sync=1')) return list();
    if (path.endsWith('/edits/older')) {
      stored = [...(older.shift() ?? []), ...stored];
      return list();
    }
    if (path.includes('/edits/')) return { diff: DIFF, truncated: false };
    if (path.includes('/git-status')) return GIT;
    if (path.includes('/git-diff')) return { diff: DIFF, truncated: false, binary: false };
    return null;
  });
  // The app's own methods the two modules call, reduced to what these tests need.
  const app = Object.assign(Object.create(proto), {
    activeSessionId: 's1',
    sessions: new Map<string, Record<string, unknown>>([
      ['s1', { id: 's1', mode: 'claude', status: 'idle' }],
      ['s5', { id: 's5', mode: 'claude', status: 'idle', docker: { caseName: 'box' } }],
    ]),
    pendingHooks: new Map<string, Set<string>>(),
    loadAppSettingsFromStorage: () => settings,
    _getResponseViewerAgentLabel: () => 'Claude',
    _buildResponseViewerMessage: (text: string, role: string) => {
      const div = win.document.createElement('div');
      div.className = `rv-message rv-msg-${role}`;
      const body = win.document.createElement('div');
      body.className = 'rv-text';
      body.textContent = text;
      div.appendChild(body);
      return div;
    },
    _bindResponseViewerInteractions: () => {},
    _api: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true }) })),
    _apiJson: apiJson,
    gitStatusLimits: () => ({ maxRepos: '12' }),
    openFilePreview: vi.fn(),
    showToast: vi.fn(),
    terminal: { focus: vi.fn() },
  }) as Record<string, any>;
  const helpers = (win as unknown as { CodemanChatChanges: Helpers }).CodemanChatChanges;
  return { win, app, apiJson, helpers };
}

const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

async function showChat(app: Record<string, any>, id = 's1') {
  app.activeSessionId = id;
  app.setChatViewMode(id, 'chat');
  app.onChatViewActiveSession(id);
  await settle();
}

describe('CodemanChatChanges helpers', () => {
  it('puts each edit in the latest turn that started at or before it', () => {
    const { helpers } = load();
    const starts = helpers.turnStarts(MESSAGES);
    expect(starts.map((s) => s.turn)).toEqual([1, 2, 3]);
    const byTurn = helpers.byTurn(ENTRIES, starts);
    expect(byTurn.get(1)!.map((e) => e.id)).toEqual(['e1', 'e2']);
    // The image is no code edit, and e0 came before the first turn on screen (before a /clear).
    expect(byTurn.get(2)!.map((e) => e.id)).toEqual(['e3', 'e5']);
    expect(byTurn.has(3)).toBe(false);
  });

  it('adds up the edits of one file, and orders the files by their last edit on request', () => {
    const { helpers } = load();
    const files = helpers.files(ENTRIES.slice(1));
    expect(files.map((f) => f.path)).toEqual(['/work/src/a.ts', '/work/src/<b>x</b>.ts', '/work/docs/d.md']);
    expect(files[0]).toMatchObject({ added: 3, removed: 5 });
    expect(files[0].entries.map((e) => e.id)).toEqual(['e1', 'e3']);
    expect(files[2]).toMatchObject({ created: true, agentIds: ['ag1'] });
    expect(helpers.files(ENTRIES.slice(1), true).map((f) => f.path)[0]).toBe('/work/docs/d.md');
  });

  it("numbers diff rows from the hunk headers and drops git's file header", () => {
    const { helpers } = load();
    const rows = helpers.diffRows(
      'diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -3,2 +3,3 @@\n same\n-gone\n+new\n+newer\n\\ No newline at end of file\n'
    );
    expect(rows.map((r) => [r.kind, r.o, r.n, r.text])).toEqual([
      ['hunk', '', '', '@@ -3,2 +3,3 @@'],
      ['ctx', '3', '3', 'same'],
      ['del', '4', '', 'gone'],
      ['add', '', '4', 'new'],
      ['add', '', '5', 'newer'],
      ['meta', '', '', '\\ No newline at end of file'],
    ]);
    expect(helpers.diffRows('Binary files a/x and b/x differ')).toEqual([
      { kind: 'meta', o: '', n: '', text: 'Binary files a/x and b/x differ' },
    ]);
  });
});

describe('changed files under the replies', () => {
  it('puts one line under the last reply of each turn that changed files, and none elsewhere', async () => {
    const { app } = load();
    await showChat(app);
    const thread = app._chatView.thread as HTMLElement;
    const blocks = thread.querySelectorAll('.chat-changes');
    expect(blocks).toHaveLength(2);
    const one = thread.querySelector('.rv-msg-assistant[data-turn="1"] > .chat-changes')!;
    expect(one.querySelector('.chat-changes-summary')!.textContent).toBe('Changed 2 files');
    expect(one.querySelector('.chat-changes-add')!.textContent).toBe('+5');
    expect(one.querySelector('.chat-changes-del')!.textContent).toBe('−1');
    expect(thread.querySelector('.rv-msg-assistant[data-turn="3"] .chat-changes')).toBeNull();
    // The i18n observer must not rewrite paths and diffs.
    expect(one.hasAttribute('data-i18n-skip')).toBe(true);
  });

  it('opens the files, then a diff read once from the edit history route, all as text', async () => {
    const { app, apiJson } = load();
    await showChat(app);
    const block = app._chatView.thread.querySelector('.rv-msg-assistant[data-turn="1"] > .chat-changes') as HTMLElement;
    const files = block.querySelector('.chat-changes-files') as HTMLElement;
    expect(files.hidden).toBe(true);
    (block.querySelector('.chat-changes-toggle') as HTMLButtonElement).click();
    expect(files.hidden).toBe(false);
    const rows = files.querySelectorAll('.chat-changes-row');
    expect(rows).toHaveLength(2);
    // An untrusted path stays text.
    expect(rows[1].querySelector('.chat-changes-path')!.textContent).toBe('src/<b>x</b>.ts');
    expect(rows[1].querySelector('b')).toBeNull();
    (rows[0] as HTMLButtonElement).click();
    await settle();
    expect(apiJson).toHaveBeenCalledWith('/api/sessions/s1/edits/e1');
    const lines = [...files.querySelectorAll('.chat-changes-line')].map((l) =>
      [...l.children].map((c) => c.textContent)
    );
    expect(lines[2]).toEqual(['11', '', '−', 'old <i>line</i>']);
    expect(files.querySelector('i')).toBeNull();
    // Closed and opened again: the cached diff, no second request.
    (rows[0] as HTMLButtonElement).click();
    (rows[0] as HTMLButtonElement).click();
    await settle();
    expect(apiJson.mock.calls.filter(([p]) => p === '/api/sessions/s1/edits/e1')).toHaveLength(1);
  });

  it('stays off, with nothing requested, unless the device setting is true', async () => {
    const { app, apiJson } = load({ settings: {} });
    await showChat(app);
    expect(app._chatView.changesBtn.hidden).toBe(true);
    expect(app._chatView.thread.querySelector('.chat-changes')).toBeNull();
    expect(apiJson.mock.calls.some(([p]) => String(p).includes('/edits'))).toBe(false);
  });

  it('stays off for a Docker session, which neither source reads', async () => {
    const { app, apiJson } = load();
    await showChat(app, 's5');
    expect(app._chatView.changesBtn.hidden).toBe(true);
    expect(apiJson.mock.calls.some(([p]) => String(p).includes('/edits'))).toBe(false);
  });

  it('reads again after a tool that can change files ends, and not after a read', async () => {
    vi.useFakeTimers();
    try {
      const { app, apiJson } = load();
      app.activeSessionId = 's1';
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      await vi.runAllTimersAsync();
      const reads = () => apiJson.mock.calls.filter(([p]) => String(p).includes('/edits?sync=1')).length;
      const before = reads();
      app._onChatViewToolEnd({ sessionId: 's1', toolName: 'Read' });
      await vi.runAllTimersAsync();
      expect(reads()).toBe(before);
      app._onChatViewToolEnd({ sessionId: 's1', toolName: 'Edit' });
      app._onChatViewToolEnd({ sessionId: 's1', toolName: 'Write' });
      await vi.runAllTimersAsync();
      expect(reads()).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the Changes panel', () => {
  it("lists Claude's edits newest first, and hides a subagent's edits on request", async () => {
    const { app } = load();
    await showChat(app);
    const view = app._chatView;
    expect(view.changesBtn.hidden).toBe(false);
    // src/old.ts was changed before the first turn on screen, so it is an older edit.
    expect(view.changesCount.textContent).toBe('3');
    view.changesBtn.click();
    expect(view.changesPanel.hidden).toBe(false);
    const paths = () =>
      [...view.changesBody.querySelectorAll('.chat-changes-list .chat-changes-path')].map((p) => p.textContent);
    expect(paths()).toEqual(['docs/d.md', 'src/a.ts', 'src/<b>x</b>.ts']);
    const meta = view.changesBody.querySelector('.chat-changes-meta')!.textContent;
    expect(meta).toBe('Turn 2 · 1 edit · new file · Agent: Update docs');
    const box = view.changesBody.querySelector('.chat-changes-check input') as HTMLInputElement;
    box.click();
    expect(paths()).toEqual(['src/a.ts', 'src/<b>x</b>.ts']);
  });

  it('opens on the first file of a turn from that turn\'s "Open in the Changes panel"', async () => {
    const { app } = load();
    await showChat(app);
    const block = app._chatView.thread.querySelector('.rv-msg-assistant[data-turn="1"] > .chat-changes') as HTMLElement;
    (block.querySelector('.chat-changes-link') as HTMLButtonElement).click();
    expect(app._chatView.changesPanel.hidden).toBe(false);
    expect(app._chatView.changesBody.querySelector('.chat-changes-sel-path')!.textContent).toBe('src/a.ts');
  });

  it('reads the Uncommitted tab from the Git routes, with the repository, path and kind git gave', async () => {
    const { app, apiJson } = load();
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    view.changesTabGit.click();
    await settle();
    expect(apiJson.mock.calls.some(([p]) => p === '/api/sessions/s1/git-status?maxRepos=12')).toBe(true);
    const metas = [...view.changesBody.querySelectorAll('.chat-changes-meta')].map((m) => m.textContent);
    expect(metas).toEqual(['Modified', 'Untracked']);
    const diffCall = apiJson.mock.calls.find(([p]) => String(p).includes('/git-diff'))![0] as string;
    const q = new URLSearchParams(diffCall.split('?')[1]);
    expect([q.get('repo'), q.get('path'), q.get('kind')]).toEqual(['.', 'src/a.ts', 'unstaged']);
    (view.changesBody.querySelector('.chat-changes-sel-head .chat-changes-mini') as HTMLButtonElement).click();
    expect(app.openFilePreview).toHaveBeenCalledWith('/work/src/a.ts', 's1');
  });
});

describe('resizing the Changes panel', () => {
  it('keeps the panel at least 300 px wide and the conversation at least 360 px', () => {
    const { helpers } = load();
    expect(helpers.clampWidth(500, 1400)).toBe(500);
    expect(helpers.clampWidth(100, 1400)).toBe(300);
    expect(helpers.clampWidth(1300, 1400)).toBe(1040);
    // A view too narrow for both gets the panel's minimum.
    expect(helpers.clampWidth(500, 500)).toBe(300);
    expect(helpers.clampWidth(Number.NaN, 1400)).toBe(440);
  });

  it('is a separator that the arrow keys move, remembered on this device, and double-click resets', async () => {
    const { win, app } = load();
    await showChat(app);
    const view = app._chatView;
    const panel = view.changesPanel as HTMLElement;
    const rect = (width: number) => ({ width, height: 800, top: 0, left: 0, right: width, bottom: 800, x: 0, y: 0 });
    view.root.getBoundingClientRect = () => rect(1400);
    let width = 440;
    panel.getBoundingClientRect = () => rect(width);
    view.changesBtn.click();
    const handle = view.changesResize as HTMLElement;
    expect(handle.getAttribute('role')).toBe('separator');
    expect(handle.getAttribute('aria-orientation')).toBe('vertical');
    expect(handle.tabIndex).toBe(0);
    expect(handle.getAttribute('aria-valuemax')).toBe('1040');

    // The panel is on the right, so the left arrow widens it.
    handle.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    expect(panel.style.getPropertyValue('--chat-changes-width')).toBe('456px');
    expect(win.localStorage.getItem('codeman-chat-changes-width')).toBe('456');
    width = 456;
    handle.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true }));
    expect(panel.style.getPropertyValue('--chat-changes-width')).toBe('392px');
    handle.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(panel.style.getPropertyValue('--chat-changes-width')).toBe('1040px');

    // Closed and opened again, the panel keeps the width this device chose.
    view.changesBtn.click();
    panel.style.removeProperty('--chat-changes-width');
    view.changesBtn.click();
    expect(panel.style.getPropertyValue('--chat-changes-width')).toBe('1040px');

    handle.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true }));
    expect(panel.style.getPropertyValue('--chat-changes-width')).toBe('');
    expect(win.localStorage.getItem('codeman-chat-changes-width')).toBeNull();
  });
});

describe('"Show older edits"', () => {
  // Seven turns, a minute apart, each with one edit of its own file.
  const turns = Array.from({ length: 7 }, (_, i) => i + 1);
  const hms = (turn: number, sec: number) => `10:0${turn}:${String(sec).padStart(2, '0')}`;
  const MANY = turns.flatMap((t) => [
    { role: 'user', text: `ask ${t}`, turn: t, timestamp: iso(hms(t, 0)) },
    { role: 'assistant', text: `did ${t}`, turn: t, timestamp: iso(hms(t, 30)) },
  ]);
  const edits = turns.map((t) => entry(`t${t}`, hms(t, 10), `f${t}.ts`));
  const listed = (view: Record<string, any>) =>
    [...view.changesBody.querySelectorAll('.chat-changes-list .chat-changes-path')].map((p) => p.textContent);
  const olderBox = (view: Record<string, any>) =>
    [...view.changesBody.querySelectorAll('.chat-changes-check')]
      .find((l) => l.textContent === 'Show older edits')!
      .querySelector('input') as HTMLInputElement;

  it('starts the window at the 5th latest turn, or at the first turn when there are fewer', () => {
    const { helpers } = load();
    const starts = helpers.turnStarts(MANY);
    expect(helpers.recentSince(starts, 5)).toBe(at('10:03:00'));
    expect(helpers.recentSince(starts.slice(0, 2), 5)).toBe(at('10:01:00'));
    expect(helpers.recentSince([], 5)).toBeNull();
  });

  it('lists only the last 5 turns until checked, then reads every older block and lists everything', async () => {
    const before = entry('b1', '09:00:00', 'before.ts');
    const { app, apiJson } = load({
      messages: MANY,
      entries: edits.slice(2),
      olderBlocks: [[edits[1]], [before, edits[0]]],
    });
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    expect(listed(view)).toEqual(['f7.ts', 'f6.ts', 'f5.ts', 'f4.ts', 'f3.ts']);
    expect(view.changesCount.textContent).toBe('5');
    expect(view.changesBody.querySelector('.chat-changes-scope')!.textContent).toContain('the last 5 turns');
    expect(apiJson.mock.calls.some(([p]) => String(p).endsWith('/edits/older'))).toBe(false);

    olderBox(view).click();
    await settle();
    // Both older blocks were read, one after the other, and nothing more once none was left.
    expect(apiJson.mock.calls.filter(([p]) => String(p).endsWith('/edits/older'))).toHaveLength(2);
    expect(listed(view)).toEqual(['f7.ts', 'f6.ts', 'f5.ts', 'f4.ts', 'f3.ts', 'f2.ts', 'f1.ts', 'before.ts']);
    expect(view.changesCount.textContent).toBe('8');
    expect(olderBox(view).checked).toBe(true);

    // Unchecked, the list is back to the latest turns, with the older edits still loaded.
    olderBox(view).click();
    expect(listed(view)).toEqual(['f7.ts', 'f6.ts', 'f5.ts', 'f4.ts', 'f3.ts']);
    expect(view.changesCount.textContent).toBe('5');
  });

  it("turns itself on when an older turn opens the panel, so that turn's files are listed", async () => {
    const { app } = load({ messages: MANY, entries: edits });
    await showChat(app);
    const view = app._chatView;
    const block = view.thread.querySelector('.rv-msg-assistant[data-turn="1"] > .chat-changes') as HTMLElement;
    (block.querySelector('.chat-changes-link') as HTMLButtonElement).click();
    expect(olderBox(view).checked).toBe(true);
    expect(view.changesBody.querySelector('.chat-changes-sel-path')!.textContent).toBe('f1.ts');
  });

  it('says so when the latest turns changed nothing', async () => {
    const { app } = load({ messages: MANY, entries: edits.slice(0, 1) });
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    expect(listed(view)).toEqual([]);
    expect(view.changesBody.querySelector('.chat-changes-note')!.textContent).toBe(
      'No file changes in the last 5 turns.'
    );
  });
});

describe('the split between the file list and the diff', () => {
  const rect = (height: number) => ({ width: 400, height, top: 0, left: 0, right: 400, bottom: height, x: 0, y: 0 });

  it('keeps the list at least 72 px tall and the diff at least 120 px', () => {
    const { helpers } = load();
    expect(helpers.clampSplit(300, 700)).toBe(300);
    expect(helpers.clampSplit(10, 700)).toBe(72);
    expect(helpers.clampSplit(690, 700)).toBe(580);
    expect(helpers.clampSplit(Infinity, 700)).toBe(580);
    expect(helpers.clampSplit(300, 150)).toBe(72);
  });

  it('puts the list above the line and the selected file with its diff below, in panes of their own', async () => {
    const { app } = load();
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    const body = view.changesBody as HTMLElement;
    expect([...body.children].map((c) => c.className)).toEqual([
      'chat-changes-pane chat-changes-pane--list',
      'chat-changes-hsplit',
      'chat-changes-pane chat-changes-pane--diff',
    ]);
    expect(body.classList.contains('chat-changes-panel-body--split')).toBe(true);
    expect(view.changesList.querySelector('.chat-changes-list')).not.toBeNull();
    expect(view.changesList.querySelector('.chat-changes-sel-head')).toBeNull();
    expect(view.changesDiff.firstElementChild.className).toBe('chat-changes-sel-head');
    const split = view.changesSplit as HTMLElement;
    expect(split.getAttribute('role')).toBe('separator');
    expect(split.getAttribute('aria-orientation')).toBe('horizontal');
    expect(split.tabIndex).toBe(0);
  });

  it('starts another file at the top of its diff, and keeps the place on a redraw of the same one', async () => {
    const { app } = load();
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    const diff = view.changesDiff as HTMLElement;
    let top = 0;
    Object.defineProperty(diff, 'scrollTop', { get: () => top, set: (v: number) => (top = v), configurable: true });
    top = 250;
    app._chatChangesRenderPanel();
    expect(top).toBe(250);
    (view.changesList.querySelectorAll('.chat-changes-row--list')[1] as HTMLButtonElement).click();
    expect(top).toBe(0);
  });

  it('without a selected file, the list takes the whole height', async () => {
    const { app } = load({ entries: [] });
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    expect(view.changesBody.classList.contains('chat-changes-panel-body--split')).toBe(false);
    expect(view.changesDiff.childElementCount).toBe(0);
  });

  it('moves with the arrow keys, keeps the share on this device, and double-click resets', async () => {
    const { win, app } = load();
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    view.changesBody.getBoundingClientRect = () => rect(709);
    view.changesSplit.getBoundingClientRect = () => rect(9);
    let list = 280;
    view.changesList.getBoundingClientRect = () => rect(list);
    const split = view.changesSplit as HTMLElement;
    const share = () => view.changesBody.style.getPropertyValue('--chat-changes-list-share');
    // Down gives the list more height; the share is of the whole body, as the CSS reads it.
    split.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(share()).toBe(`${((296 / 709) * 100).toFixed(2)}%`);
    expect(win.localStorage.getItem('codeman-chat-changes-split')).toBe((296 / 709).toFixed(4));
    list = 296;
    split.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true, bubbles: true }));
    expect(share()).toBe(`${((232 / 709) * 100).toFixed(2)}%`);
    split.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(share()).toBe(`${((580 / 709) * 100).toFixed(2)}%`);
    expect(split.getAttribute('aria-valuemax')).toBe('580');

    // Closed and opened again, the panel keeps the share this device chose.
    view.changesBtn.click();
    view.changesBody.style.removeProperty('--chat-changes-list-share');
    view.changesBtn.click();
    expect(share()).toBe(`${((580 / 709) * 100).toFixed(2)}%`);

    split.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true }));
    expect(share()).toBe('40.00%');
    expect(win.localStorage.getItem('codeman-chat-changes-split')).toBeNull();
  });
});

describe('the open or closed panel', () => {
  it('opens again after a reload when the reader left it open, and stays closed once closed', async () => {
    const first = load();
    await showChat(first.app);
    const view = first.app._chatView;
    expect(view.changesPanel.hidden).toBe(true);
    view.changesBtn.click();
    expect(first.win.localStorage.getItem('codeman-chat-changes-open')).toBe('1');

    // A new page with this device's storage: the panel opens by itself.
    const second = load();
    second.win.localStorage.setItem('codeman-chat-changes-open', '1');
    await showChat(second.app);
    expect(second.app._chatView.changesPanel.hidden).toBe(false);
    expect(second.app._chatView.changesBtn.getAttribute('aria-expanded')).toBe('true');

    (second.app._chatView.changesPanel.querySelector('.chat-changes-close') as HTMLButtonElement).click();
    expect(second.win.localStorage.getItem('codeman-chat-changes-open')).toBe('0');
    const third = load();
    third.win.localStorage.setItem('codeman-chat-changes-open', '0');
    await showChat(third.app);
    expect(third.app._chatView.changesPanel.hidden).toBe(true);
  });

  it('opens in the next session shown in Chat as it was left in this one', async () => {
    const { app } = load();
    app.sessions.set('s6', { id: 's6', mode: 'claude', status: 'idle' });
    await showChat(app);
    app._chatView.changesBtn.click();
    await showChat(app, 's6');
    expect(app._chatChanges.sessionId).toBe('s6');
    expect(app._chatView.changesPanel.hidden).toBe(false);
  });

  it('a Docker session hides the panel without changing what the reader chose', async () => {
    const { win, app } = load();
    await showChat(app);
    app._chatView.changesBtn.click();
    await showChat(app, 's5');
    expect(app._chatView.changesPanel.hidden).toBe(true);
    expect(win.localStorage.getItem('codeman-chat-changes-open')).toBe('1');
  });
});
