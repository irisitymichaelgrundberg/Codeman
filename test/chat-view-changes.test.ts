/**
 * @fileoverview Changed files in the chat view (chat-view-changes.js).
 *
 * What is pinned, and why:
 * - The pure helpers (`CodemanChatChanges`): an edit belongs to the latest turn that started at
 *   or before it, one from before the first turn on screen belongs to none, images are left out,
 *   files add up their edits, and diff rows carry the line numbers their hunk headers give.
 * - Under the last reply of Claude's in each turn that changed files, one "Changed N files" line;
 *   it opens the files, and a file opens its diff, read once from the Edit history route.
 * - Paths and diffs are untrusted text and are drawn as text.
 * - The per-device setting is off unless it is `true`, and a Docker session never gets it: no
 *   button, no lines, no request.
 * - The Changes panel lists the edits of the last 5 turns newest first, and the older ones in a
 *   section that reads them when it opens. It filters subagent edits on request, and
 *   its Uncommitted tab reads the Git panel's routes with the repository, path and kind git gave.
 * - The panel's width and the split between its file list and diff move by drag, arrow keys and
 *   Home/End, stay within their limits, are kept on this device, and reset on double-click.
 * - The panel opens as the reader last left it, on the tab the reader last clicked, after a reload and
 *   in the next session shown.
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

// Newest first, as the server sends them.
const ENTRIES: Entry[] = [
  entry('e5', '10:05:50', 'docs/d.md', { agentId: 'ag1', created: true, tool: 'Write', added: 5, removed: 0 }),
  entry('e4', '10:05:40', 'out/plot.png', { kind: 'image' }),
  entry('e3', '10:05:30', 'src/a.ts', { added: 1, removed: 4 }),
  entry('e2', '10:00:20', 'src/<b>x</b>.ts', { added: 3, removed: 0 }),
  entry('e1', '10:00:10', 'src/a.ts', { added: 2, removed: 1 }),
  entry('e0', '09:59:00', 'src/old.ts'),
];

const DIFF = '@@ -10,3 +10,3 @@\n keep\n-old <i>line</i>\n+new line\n keep2';

const GIT_ROOT = '/work/proj';
const GIT = {
  state: 'ok',
  repos: [
    {
      name: 'work',
      path: '.',
      status: {
        state: 'ok',
        repoRoot: GIT_ROOT,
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
    /** The git-status answer. */
    git?: unknown;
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
  /** Knobs a test turns while the session runs. */
  const ctl = {
    listState: 'ok',
    listReason: undefined as string | undefined,
    olderState: 'ok',
    editsFail: false,
    diffFail: false,
    gitDiffFail: false,
    gitStatusFail: false,
    /** Replaces the git-status answer while set. */
    git: undefined as unknown,
    diff: DIFF,
    /** While set, git diffs answer only once it resolves. */
    holdGitDiff: null as Promise<void> | null,
    /** While set, the git-status answer comes only once it resolves. */
    holdGitStatus: null as Promise<void> | null,
    /** While set, the edits list answers only once it resolves. */
    holdEdits: null as Promise<void> | null,
    /** While set, edit diffs answer only once it resolves. */
    holdDiff: null as Promise<void> | null,
    /** While set, `POST .../edits/older` answers only once it resolves. */
    holdOlder: null as Promise<void> | null,
    /** Adds an edit to what the server holds (newest first). */
    add: (e: Entry) => {
      stored = [e, ...stored];
    },
  };
  const list = () => ({
    state: ctl.listState,
    reason: ctl.listReason,
    backfillTruncated: older.length > 0,
    agents: { ag1: { description: 'Update docs', agentType: 'general' } },
    entries: stored,
  });
  const apiJson = vi.fn(async (path: string) => {
    if (path.includes('/last-response')) return { messages: opts.messages ?? MESSAGES };
    if (path.endsWith('/composer-read')) return { read: true };
    if (path.includes('/edits?sync=1')) {
      const hold = ctl.holdEdits;
      if (hold) await hold;
      if (ctl.editsFail) throw new Error('offline');
      return list();
    }
    if (path.endsWith('/edits/older')) {
      if (ctl.holdOlder) await ctl.holdOlder;
      // The older entries are the oldest, so they go at the end of a newest-first list.
      stored = [...stored, ...(older.shift() ?? [])];
      return { ...list(), state: ctl.olderState };
    }
    if (path.includes('/edits/')) {
      if (ctl.holdDiff) await ctl.holdDiff;
      if (ctl.diffFail) throw new Error('offline');
      return { diff: ctl.diff, truncated: false };
    }
    if (path.includes('/git-status')) {
      if (ctl.holdGitStatus) await ctl.holdGitStatus;
      if (ctl.gitStatusFail) throw new Error('offline');
      return ctl.git ?? opts.git ?? GIT;
    }
    if (path.includes('/git-diff')) {
      // The knobs are read when the call starts, so a test can change them for the next call.
      const hold = ctl.holdGitDiff;
      const fail = ctl.gitDiffFail;
      if (hold) await hold;
      if (fail) throw new Error('offline');
      // The route takes the repository's absolute root only; anything else is a 404.
      const repo = new URLSearchParams(path.split('?')[1]).get('repo');
      if (repo !== GIT_ROOT) throw new Error('404');
      return { diff: DIFF, truncated: false, binary: false };
    }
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
  return { win, app, apiJson, helpers, ctl };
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
    const files = helpers.files(ENTRIES.filter((e) => e.id !== 'e0'));
    expect(files.map((f) => f.path)).toEqual(['/work/src/a.ts', '/work/src/<b>x</b>.ts', '/work/docs/d.md']);
    expect(files[0]).toMatchObject({ added: 3, removed: 5 });
    expect(files[0].entries.map((e) => e.id)).toEqual(['e1', 'e3']);
    expect(files[2]).toMatchObject({ created: true, agentIds: ['ag1'] });
    expect(
      helpers
        .files(
          ENTRIES.filter((e) => e.id !== 'e0'),
          true
        )
        .map((f) => f.path)[0]
    ).toBe('/work/docs/d.md');
  });

  it('orders by the last edit, not the first, when asked for newest first', () => {
    const { helpers } = load();
    // x was first edited before everything else and last edited after everything else.
    const list = [
      entry('x2', '10:30:00', 'x.ts'),
      entry('z1', '10:05:00', 'z.ts'),
      entry('y1', '10:00:00', 'y.ts'),
      entry('x1', '09:00:00', 'x.ts'),
    ];
    expect(helpers.files(list, true).map((f) => f.relPath)).toEqual(['x.ts', 'z.ts', 'y.ts']);
    expect(helpers.files(list).map((f) => f.relPath)).toEqual(['x.ts', 'y.ts', 'z.ts']);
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

  it("reads git's combined diff of a conflicted file, with the new line numbers only", () => {
    const { helpers } = load();
    const rows = helpers.diffRows(
      [
        'diff --cc c.txt',
        'index 1..2..3',
        '--- a/c.txt',
        '+++ b/c.txt',
        '@@@ -1 -1 +1,5 @@@',
        '++<<<<<<< HEAD',
        ' +ours',
        '++=======',
        '+ theirs',
        '++>>>>>>> other',
        ' -gone',
        '  kept',
      ].join('\n')
    );
    expect(rows.map((r) => [r.kind, r.o, r.n, r.text])).toEqual([
      ['hunk', '', '', '@@@ -1 -1 +1,5 @@@'],
      ['add', '', '1', '<<<<<<< HEAD'],
      ['add', '', '2', 'ours'],
      ['add', '', '3', '======='],
      ['add', '', '4', 'theirs'],
      ['add', '', '5', '>>>>>>> other'],
      ['del', '', '', 'gone'],
      ['ctx', '', '6', 'kept'],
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

  it("puts the line under the last of a turn's replies, not the first", async () => {
    const messages = [
      ...MESSAGES.slice(0, 2),
      { role: 'assistant', text: 'and more', turn: 1, timestamp: iso('10:00:50') },
      ...MESSAGES.slice(2),
    ];
    const { app } = load({ messages });
    await showChat(app);
    const replies = app._chatView.thread.querySelectorAll('.rv-msg-assistant[data-turn="1"]');
    expect(replies).toHaveLength(2);
    expect(replies[0].querySelector('.chat-changes')).toBeNull();
    expect(replies[1].querySelector(':scope > .chat-changes')).not.toBeNull();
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

  it("updates a turn's block in place, so an open diff keeps its nodes and focus", async () => {
    const { win, app, ctl } = load();
    await showChat(app);
    const thread = app._chatView.thread as HTMLElement;
    const block = () => thread.querySelector('.rv-msg-assistant[data-turn="1"] > .chat-changes') as HTMLElement;
    (block().querySelector('.chat-changes-toggle') as HTMLButtonElement).click();
    const row = block().querySelector('.chat-changes-row') as HTMLButtonElement;
    row.click();
    await settle();
    const box = block().querySelector('.chat-changes-diffbox');
    const lines = box!.querySelector('.chat-changes-lines');
    expect(lines).not.toBeNull();
    row.focus();
    expect(win.document.activeElement).toBe(row);

    ctl.add(entry('e6', '10:00:30', 'src/c.ts'));
    await app._chatChangesRefresh();
    await settle();
    expect(block().querySelectorAll('.chat-changes-row')).toHaveLength(3);
    expect(block().querySelector('.chat-changes-summary')!.textContent).toBe('Changed 3 files');
    expect(block().querySelector('.chat-changes-row')).toBe(row);
    expect(win.document.activeElement).toBe(row);
    expect(block().querySelector('.chat-changes-diffbox')).toBe(box);
    expect(box!.querySelector('.chat-changes-lines')).toBe(lines);
    // The link still opens the panel on the turn's first file, from the latest edits.
    (block().querySelector('.chat-changes-link') as HTMLButtonElement).click();
    expect(app._chatView.changesPanel.hidden).toBe(false);
    const first = (block().querySelector('.chat-changes-file') as any)._path as string;
    expect(app._chatChanges.selAgent).toEqual({ section: 'recent', path: first });
    const on = app._chatView.changesList.querySelector('.chat-changes-row--on') as HTMLElement;
    expect(on.querySelector('.chat-changes-path')!.getAttribute('title')).toBe(first);
  });

  it('redraws the row of a file that a drawn block lists when one more edit changes that file', async () => {
    const { app, ctl } = load();
    await showChat(app);
    const thread = app._chatView.thread as HTMLElement;
    const block = () => thread.querySelector('.rv-msg-assistant[data-turn="1"] > .chat-changes') as HTMLElement;
    (block().querySelector('.chat-changes-toggle') as HTMLButtonElement).click();
    const wraps = () => [...block().querySelectorAll(':scope .chat-changes-file')] as HTMLElement[];
    (wraps()[0].querySelector('.chat-changes-row') as HTMLButtonElement).click();
    await settle();
    const other = wraps()[1];
    expect(wraps()[0].querySelectorAll('.chat-changes-card-body')).toHaveLength(1);
    expect(wraps()[0].querySelector('.chat-changes-row')!.textContent).toContain('+2');

    ctl.add(entry('e6', '10:00:30', 'src/a.ts', { added: 7, removed: 2 }));
    await app._chatChangesRefresh();
    await settle();
    const row = wraps()[0].querySelector('.chat-changes-row')!;
    expect(row.textContent).toContain('+9');
    expect(row.textContent).toContain('−3');
    expect(wraps()[0].querySelectorAll('.chat-changes-card-body')).toHaveLength(2);
    expect(wraps()[1]).toBe(other);
  });
});

describe('the Changes panel', () => {
  it("lists Claude's edits newest first, and hides a subagent's edits on request", async () => {
    const { app } = load();
    await showChat(app);
    const view = app._chatView;
    expect(view.changesBtn.hidden).toBe(false);
    // The button carries no number: each tab of the panel has its own.
    expect(view.changesBtn.textContent).toBe('Changes');
    view.changesBtn.click();
    // src/old.ts was changed before the first turn on screen, so it is an older edit.
    expect(view.changesTabAgentCount.textContent).toBe('3');
    expect(view.changesPanel.hidden).toBe(false);
    const paths = () =>
      [...view.changesBody.querySelectorAll('.chat-changes-list .chat-changes-path')].map((p) => p.textContent);
    expect(paths()).toEqual(['docs/d.md', 'src/a.ts', 'src/<b>x</b>.ts']);
    const meta = view.changesBody.querySelector('.chat-changes-meta')!.textContent;
    expect(meta).toBe('Turn 2 · 1 edit · new file · Agent: Update docs');
    const box = view.changesBody.querySelector('.chat-changes-check input') as HTMLInputElement;
    box.click();
    expect(paths()).toEqual(['src/a.ts', 'src/<b>x</b>.ts']);
    expect(view.changesTabAgentCount.textContent).toBe('2');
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
    expect(apiJson.mock.calls.some(([p]) => p === '/api/sessions/s1/git-status?maxRepos=12&fresh=1')).toBe(true);
    const metas = [...view.changesBody.querySelectorAll('.chat-changes-meta')].map((m) => m.textContent);
    expect(metas).toEqual(['Modified', 'Untracked']);
    const diffCall = apiJson.mock.calls.find(([p]) => String(p).includes('/git-diff'))![0] as string;
    const q = new URLSearchParams(diffCall.split('?')[1]);
    // The repository goes as its absolute root, the way the Git panel sends it.
    expect([q.get('repo'), q.get('path'), q.get('kind')]).toEqual([GIT_ROOT, 'src/a.ts', 'unstaged']);
    expect(view.changesDiff.querySelector('.chat-changes-line--add')).not.toBeNull();
    (view.changesBody.querySelector('.chat-changes-sel-head .chat-changes-mini') as HTMLButtonElement).click();
    expect(app.openFilePreview).toHaveBeenCalledWith(`${GIT_ROOT}/src/a.ts`, 's1');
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
    const { win, app, helpers } = load();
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
    handle.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    expect(panel.style.getPropertyValue('--chat-changes-width')).toBe(`${helpers.clampWidth(0, 1400)}px`);
    expect(panel.style.getPropertyValue('--chat-changes-width')).toBe('300px');
    handle.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'End', bubbles: true }));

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

describe('"Older edits"', () => {
  // Seven turns, a minute apart, each with one edit of its own file.
  const turns = Array.from({ length: 7 }, (_, i) => i + 1);
  const hms = (turn: number, sec: number) => `10:0${turn}:${String(sec).padStart(2, '0')}`;
  const MANY = turns.flatMap((t) => [
    { role: 'user', text: `ask ${t}`, turn: t, timestamp: iso(hms(t, 0)) },
    { role: 'assistant', text: `did ${t}`, turn: t, timestamp: iso(hms(t, 30)) },
  ]);
  // Newest first, as the server sends them: edits[0] is turn 7's.
  const edits = turns.map((t) => entry(`t${t}`, hms(t, 10), `f${t}.ts`)).reverse();
  const turnEdit = (t: number) => edits.find((e) => e.id === `t${t}`)!;
  const listed = (view: Record<string, any>) =>
    [...view.changesBody.querySelectorAll('.chat-changes-list .chat-changes-path')].map((p) => p.textContent);
  const inSection = (view: Record<string, any>, section: string) =>
    [...view.changesBody.querySelectorAll(`.chat-changes-list[data-section="${section}"] .chat-changes-path`)].map(
      (p) => p.textContent
    );
  const olderToggle = (view: Record<string, any>) =>
    view.changesBody.querySelector('.chat-changes-section--toggle') as HTMLButtonElement | null;
  const agentCount = (view: Record<string, any>) => view.changesTabAgentCount.textContent;

  it('starts the window at the 5th latest turn, or at the first turn when there are fewer', () => {
    const { helpers } = load();
    const starts = helpers.turnStarts(MANY);
    expect(helpers.recentSince(starts, 5)).toBe(at('10:03:00'));
    expect(helpers.recentSince(starts.slice(0, 2), 5)).toBe(at('10:01:00'));
    expect(helpers.recentSince([], 5)).toBeNull();
  });

  it('lists the last 5 turns, and reads every older block into a section of its own when it opens', async () => {
    const before = entry('b1', '09:00:00', 'before.ts');
    const { app, apiJson } = load({
      messages: MANY,
      entries: edits.slice(0, 5),
      olderBlocks: [[turnEdit(2)], [turnEdit(1), before]],
    });
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    expect(listed(view)).toEqual(['f7.ts', 'f6.ts', 'f5.ts', 'f4.ts', 'f3.ts']);
    expect(agentCount(view)).toBe('5');
    expect(view.changesBody.querySelector('h3.chat-changes-section')!.textContent).toBe('Last 5 turns');
    expect(olderToggle(view)!.getAttribute('aria-expanded')).toBe('false');
    expect(apiJson.mock.calls.some(([p]) => String(p).endsWith('/edits/older'))).toBe(false);

    olderToggle(view)!.click();
    await settle();
    // Both older blocks were read, one after the other, and nothing more once none was left.
    expect(apiJson.mock.calls.filter(([p]) => String(p).endsWith('/edits/older'))).toHaveLength(2);
    expect(inSection(view, 'recent')).toEqual(['f7.ts', 'f6.ts', 'f5.ts', 'f4.ts', 'f3.ts']);
    expect(inSection(view, 'older')).toEqual(['f2.ts', 'f1.ts', 'before.ts']);
    expect(olderToggle(view)!.getAttribute('aria-expanded')).toBe('true');
    // The number is that of the latest turns, so opening the section leaves it alone.
    expect(agentCount(view)).toBe('5');

    // Closed, only the latest turns are listed, and opening it again needs no read.
    olderToggle(view)!.click();
    expect(listed(view)).toEqual(['f7.ts', 'f6.ts', 'f5.ts', 'f4.ts', 'f3.ts']);
    olderToggle(view)!.click();
    await settle();
    expect(inSection(view, 'older')).toEqual(['f2.ts', 'f1.ts', 'before.ts']);
    expect(apiJson.mock.calls.filter(([p]) => String(p).endsWith('/edits/older'))).toHaveLength(2);
  });

  it('opens and reads the older blocks when an older turn opens the panel', async () => {
    const before = entry('b1', '09:00:00', 'before.ts');
    const { app, apiJson } = load({ messages: MANY, entries: edits, olderBlocks: [[before]] });
    await showChat(app);
    const view = app._chatView;
    const block = view.thread.querySelector('.rv-msg-assistant[data-turn="1"] > .chat-changes') as HTMLElement;
    (block.querySelector('.chat-changes-link') as HTMLButtonElement).click();
    expect(olderToggle(view)!.getAttribute('aria-expanded')).toBe('true');
    expect(view.changesBody.querySelector('.chat-changes-sel-path')!.textContent).toBe('f1.ts');
    await settle();
    expect(apiJson.mock.calls.filter(([p]) => String(p).endsWith('/edits/older'))).toHaveLength(1);
    expect(inSection(view, 'older')).toEqual(['f2.ts', 'f1.ts', 'before.ts']);
    expect(agentCount(view)).toBe('5');
  });

  it('lists a file edited in both periods in both sections, each with its own edits', async () => {
    const { app } = load({ messages: MANY, entries: [entry('late', hms(7, 10), 'f1.ts'), turnEdit(1)] });
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    olderToggle(view)!.click();
    expect(inSection(view, 'recent')).toEqual(['f1.ts']);
    expect(inSection(view, 'older')).toEqual(['f1.ts']);
    const rows = () => [...view.changesList.querySelectorAll('.chat-changes-row--list')] as HTMLElement[];
    const selected = () => rows().map((r) => r.getAttribute('aria-pressed'));
    const metas = rows().map((r) => r.querySelector('.chat-changes-meta')!.textContent);
    expect(metas).toEqual(['Turn 7 · 1 edit', 'Turn 1 · 1 edit']);
    expect(selected()).toEqual(['true', 'false']);
    rows()[1].click();
    expect(selected()).toEqual(['false', 'true']);
    expect(view.changesDiff.querySelectorAll('.chat-changes-card')).toHaveLength(1);
    expect(view.changesDiff.textContent).toContain('Turn 1');
  });

  it('keeps the selected file when a new turn moves it to the open older section', async () => {
    const messages = [...MANY];
    const { app } = load({ messages, entries: edits });
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    olderToggle(view)!.click();
    const row = () => [...view.changesList.querySelectorAll('.chat-changes-row--list')] as HTMLElement[];
    row()
      .find((r) => r.textContent!.includes('f3.ts'))!
      .click();
    view.lastMessages = [...messages, { role: 'user', text: 'ask 8', turn: 8, timestamp: iso(hms(8, 0)) }];
    app._chatChangesDecorate();
    expect(inSection(view, 'older')).toEqual(['f3.ts', 'f2.ts', 'f1.ts']);
    expect(view.changesDiff.querySelector('.chat-changes-sel-path')!.textContent).toBe('f3.ts');
    expect(agentCount(view)).toBe('4');
  });

  it('is left out when there is nothing older to list or read', async () => {
    const { app } = load({ messages: MANY, entries: edits.slice(0, 5) });
    await showChat(app);
    app._chatView.changesBtn.click();
    expect(olderToggle(app._chatView)).toBeNull();
  });

  it('says so when the older blocks held no edits', async () => {
    const { app } = load({ messages: MANY, entries: edits.slice(0, 5), olderBlocks: [[]] });
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    olderToggle(view)!.click();
    expect(view.changesBody.textContent).toContain('Loading older edits…');
    await settle();
    expect(view.changesBody.querySelector('.chat-changes-note')!.textContent).toBe('No older edits.');
  });

  it('asks only once when the older read fails, and says the transcript could not be read', async () => {
    const { app, apiJson, ctl } = load({ messages: MANY, entries: edits, olderBlocks: [[], [], []] });
    ctl.olderState = 'unavailable';
    ctl.listReason = 'EACCES';
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    olderToggle(view)!.click();
    await settle();
    expect(apiJson.mock.calls.filter(([p]) => String(p).endsWith('/edits/older'))).toHaveLength(1);
    expect(view.changesBody.querySelector('.chat-changes-note')!.textContent).toBe(
      'Showing saved entries only: EACCES'
    );
    expect(view.changesBody.textContent).toContain('Some older edits could not be read.');
  });

  it('stops reading older blocks when Chat stops showing the session', async () => {
    const { app, apiJson, ctl } = load({
      messages: MANY,
      entries: edits.slice(0, 5),
      olderBlocks: [[turnEdit(2)], [turnEdit(1)]],
    });
    let release!: () => void;
    ctl.holdOlder = new Promise<void>((r) => (release = r));
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    olderToggle(view)!.click();
    await settle();
    expect(apiJson.mock.calls.filter(([p]) => String(p).endsWith('/edits/older'))).toHaveLength(1);
    app.setChatViewMode('s1', 'terminal');
    release();
    await settle();
    expect(apiJson.mock.calls.filter(([p]) => String(p).endsWith('/edits/older'))).toHaveLength(1);
  });

  it('says so when the latest turns changed nothing', async () => {
    const { app } = load({ messages: MANY, entries: [turnEdit(1)] });
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    expect(listed(view)).toEqual([]);
    expect(view.changesBody.querySelector('.chat-changes-note')!.textContent).toBe(
      'No file changes in the last 5 turns.'
    );
    expect(view.changesTabAgentCount.hidden).toBe(false);
    expect(agentCount(view)).toBe('0');
  });

  it('reads the older blocks again when Chat shows the session after the read was stopped', async () => {
    const { app, apiJson, ctl } = load({
      messages: MANY,
      entries: edits.slice(0, 5),
      olderBlocks: [[turnEdit(2)], [turnEdit(1)]],
    });
    let release!: () => void;
    ctl.holdOlder = new Promise<void>((r) => (release = r));
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    olderToggle(view)!.click();
    await settle();
    const older = () => apiJson.mock.calls.filter(([p]) => String(p).endsWith('/edits/older')).length;
    expect(older()).toBe(1);
    app.setChatViewMode('s1', 'terminal');
    release();
    await settle();
    expect(older()).toBe(1);
    await showChat(app);
    expect(older()).toBe(2);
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
    // Home goes to the list's minimum share.
    split.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    expect(share()).toBe(`${((72 / 709) * 100).toFixed(2)}%`);
    split.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'End', bubbles: true }));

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

describe('the selected tab', () => {
  const TAB_KEY = 'codeman-chat-changes-tab';
  const openUncommitted = async () => {
    const r = load();
    r.app.sessions.set('s6', { id: 's6', mode: 'claude', status: 'idle' });
    await showChat(r.app);
    r.app._chatView.changesBtn.click();
    r.app._chatView.changesTabGit.click();
    return r;
  };
  const gitSelected = (app: Record<string, any>) => app._chatView.changesTabGit.getAttribute('aria-selected');

  it('shows again after a reload', async () => {
    const { win } = await openUncommitted();
    expect(win.localStorage.getItem(TAB_KEY)).toBe('git');
    const next = load();
    next.win.localStorage.setItem('codeman-chat-changes-open', '1');
    next.win.localStorage.setItem(TAB_KEY, 'git');
    await showChat(next.app);
    expect(gitSelected(next.app)).toBe('true');
  });

  it('shows in the next session after the shown one is closed', async () => {
    const { app } = await openUncommitted();
    const closed = app._chatChanges.sessionId;
    app._chatViewForget(closed);
    app.sessions.delete(closed);
    await showChat(app, 's6');
    expect(app._chatChanges.sessionId).toBe('s6');
    expect(gitSelected(app)).toBe('true');
  });

  it('is not replaced by "Open in the Changes panel", until the reader clicks the tab it opened', async () => {
    const { win, app } = await openUncommitted();
    (app._chatView.thread.querySelector('.chat-changes-link') as HTMLButtonElement).click();
    expect(gitSelected(app)).toBe('false');
    expect(win.localStorage.getItem(TAB_KEY)).toBe('git');
    app._chatView.changesTabAgent.click();
    expect(win.localStorage.getItem(TAB_KEY)).toBe('agent');
  });

  it("is Claude's edits when the stored value is not a tab", async () => {
    const { win, app } = load();
    win.localStorage.setItem(TAB_KEY, 'nonsense');
    await showChat(app);
    expect(app._chatChanges.tab).toBe('agent');
  });
});

const listRows = (view: Record<string, any>) => [...view.changesList.querySelectorAll('.chat-changes-row--list')];
const blocks = (app: Record<string, any>) => app._chatView.thread.querySelectorAll('.chat-changes');
const syncReads = (apiJson: { mock: { calls: unknown[][] } }) =>
  apiJson.mock.calls.filter(([p]) => String(p).includes('/edits?sync=1')).length;

describe('showing a session again', () => {
  it('draws the lines back from what it has, then reads what changed meanwhile', async () => {
    const { app, apiJson, ctl } = load();
    await showChat(app);
    expect(blocks(app)).toHaveLength(2);
    const reads = syncReads(apiJson);
    app.setChatViewMode('s1', 'terminal');
    expect(blocks(app)).toHaveLength(0);
    expect(app._chatView.changesBtn.hidden).toBe(true);
    ctl.add(entry('e9', '10:10:10', 'src/new.ts'));
    app.setChatViewMode('s1', 'chat');
    // At once, from the list the view already had.
    expect(blocks(app)).toHaveLength(2);
    await settle();
    expect(syncReads(apiJson)).toBe(reads + 1);
    expect(blocks(app)).toHaveLength(3);
    expect(app._chatView.thread.querySelector('.rv-msg-assistant[data-turn="3"] > .chat-changes')).not.toBeNull();
  });

  it('reads again when the view is shown while a read from before the hide is still running', async () => {
    const { app, apiJson, ctl } = load();
    let release!: () => void;
    ctl.holdEdits = new Promise<void>((r) => (release = r));
    await showChat(app);
    app.setChatViewMode('s1', 'terminal');
    app.setChatViewMode('s1', 'chat');
    release();
    await settle();
    expect(syncReads(apiJson)).toBe(2);
  });

  it('hides the button, the panel and the lines with the terminal and with a hidden chat view', async () => {
    const { app } = load();
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    expect(view.changesPanel.hidden).toBe(false);
    app.setChatViewMode('s1', 'terminal');
    expect(view.changesBtn.hidden).toBe(true);
    expect(view.changesPanel.hidden).toBe(true);
    expect(blocks(app)).toHaveLength(0);
    app.setChatViewMode('s1', 'chat');
    await settle();
    expect(view.changesPanel.hidden).toBe(false);
    app._chatViewHide();
    expect(view.changesBtn.hidden).toBe(true);
    expect(view.changesPanel.hidden).toBe(true);
    expect(blocks(app)).toHaveLength(0);
  });

  it('does not rebuild the open panel or read git again on a plain update', async () => {
    const { app, apiJson } = load();
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    view.changesTabGit.click();
    await settle();
    const git = () => apiJson.mock.calls.filter(([p]) => /git-(status|diff)/.test(String(p))).length;
    const before = git();
    const row = listRows(view)[0];
    app._chatViewSync();
    app._chatViewSync();
    await settle();
    expect(git()).toBe(before);
    expect(listRows(view)[0]).toBe(row);
  });
});

describe('the diffs of the panel', () => {
  it('draws a diff that was still loading when the panel redrew', async () => {
    const { app, ctl } = load();
    let release!: () => void;
    ctl.holdDiff = new Promise<void>((r) => (release = r));
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    // Another file and back: the first file's card is drawn again while its read is pending.
    listRows(view)[1].click();
    listRows(view)[0].click();
    release();
    await settle();
    expect(view.changesDiff.querySelector('.chat-changes-line')).not.toBeNull();
    expect(view.changesDiff.textContent).not.toContain('No text changes');
  });

  it('reads a diff only when its card comes into view', async () => {
    const { win, app, apiJson } = load({
      entries: [
        entry('m3', '10:01:30', 'src/m.ts'),
        entry('m2', '10:01:20', 'src/m.ts'),
        entry('m1', '10:01:10', 'src/m.ts'),
      ],
    });
    const seen: Array<{ cb: (r: unknown[]) => void; targets: Element[] }> = [];
    (win as any).IntersectionObserver = class {
      rec = { cb: (_r: unknown[]) => {}, targets: [] as Element[] };
      constructor(cb: (r: unknown[]) => void) {
        this.rec.cb = cb;
        seen.push(this.rec);
      }
      observe(el: Element) {
        this.rec.targets.push(el);
      }
      unobserve() {}
      disconnect() {}
    };
    await showChat(app);
    app._chatView.changesBtn.click();
    await settle();
    const diffReads = () => apiJson.mock.calls.filter(([p]) => /\/edits\/m\d/.test(String(p))).length;
    expect(diffReads()).toBe(0);
    const watcher = seen.find((w) => w.targets.length === 3)!;
    watcher.cb([{ target: watcher.targets[0], isIntersecting: true }]);
    await settle();
    expect(diffReads()).toBe(1);
  });

  it('says a diff could not be loaded, and asks again when the file is opened again', async () => {
    const { app, apiJson, ctl } = load();
    ctl.diffFail = true;
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    await settle();
    expect(view.changesDiff.textContent).toContain('Could not load this diff');
    ctl.diffFail = false;
    listRows(view)[1].click();
    listRows(view)[0].click();
    await settle();
    expect(apiJson.mock.calls.filter(([p]) => String(p).endsWith('/edits/e5'))).toHaveLength(2);
    expect(view.changesDiff.querySelector('.chat-changes-line')).not.toBeNull();
  });

  it('folds a long diff to 30 rows, unfolds on request, and remembers it', async () => {
    const { app, ctl } = load();
    ctl.diff = `@@ -1,50 +1,50 @@\n${Array.from({ length: 50 }, (_, i) => ` line ${i}`).join('\n')}`;
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    await settle();
    const lines = () => view.changesDiff.querySelectorAll('.chat-changes-line').length;
    expect(lines()).toBe(30);
    const more = view.changesDiff.querySelector('.chat-changes-more') as HTMLButtonElement;
    expect(more.textContent).toBe('Show all 51 lines');
    more.click();
    expect(lines()).toBe(51);
    // Another file and back: the card is drawn again, and stays unfolded.
    listRows(view)[1].click();
    await settle();
    listRows(view)[0].click();
    await settle();
    expect(lines()).toBe(51);
  });

  it('keeps keyboard focus on the same control when the panel redraws', async () => {
    const { app } = load();
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    const second = listRows(view)[1] as HTMLButtonElement;
    second.focus();
    second.click();
    const active = view.root.ownerDocument.activeElement as HTMLElement;
    expect(active).not.toBe(second);
    expect(active.isConnected).toBe(true);
    expect(active.dataset.focusKey).toBe(second.dataset.focusKey);
  });

  it('builds no diff again when a redraw shows the same diff, on either tab', async () => {
    const { app } = load();
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    await settle();
    const fillDiff = vi.spyOn(app, '_chatChangesFillDiff');
    const fillEdits = vi.spyOn(app, '_chatChangesFillEdits');
    const lines = view.changesDiff.querySelector('.chat-changes-lines');
    app._chatChangesRenderPanel();
    app._chatChangesRenderPanel();
    expect(fillDiff).not.toHaveBeenCalled();
    expect(fillEdits).not.toHaveBeenCalled();
    expect(view.changesDiff.querySelector('.chat-changes-lines')).toBe(lines);

    view.changesTabGit.click();
    await settle();
    fillDiff.mockClear();
    app._chatChangesRenderPanel();
    app._chatChangesRenderPanel();
    expect(fillDiff).not.toHaveBeenCalled();
  });

  it('watches the scroll container its card sits in, in the thread and in the panel', async () => {
    const { win, app } = load({ entries: [entry('m2', '10:01:20', 'src/m.ts'), entry('m1', '10:01:10', 'src/m.ts')] });
    const roots: unknown[] = [];
    (win as any).IntersectionObserver = class {
      constructor(_cb: unknown, opts: { root: unknown }) {
        roots.push(opts.root);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    await settle();
    expect(roots).toEqual([view.changesDiff]);
    const block = view.thread.querySelector('.rv-msg-assistant[data-turn="1"] > .chat-changes') as HTMLElement;
    (block.querySelector('.chat-changes-toggle') as HTMLButtonElement).click();
    (block.querySelector('.chat-changes-row') as HTMLButtonElement).click();
    expect(roots).toEqual([view.changesDiff, view.scroller]);
  });
});

describe('the Changes panel reading the edits', () => {
  it('says so when the first read fails', async () => {
    const { app, ctl } = load();
    ctl.editsFail = true;
    await showChat(app);
    app._chatView.changesBtn.click();
    expect(app._chatView.changesBody.querySelector('.chat-changes-note')!.textContent).toBe('Could not read the edits');
    expect(app._chatView.changesTabAgentCount.hidden).toBe(true);
  });

  it('keeps the earlier list when a later read fails', async () => {
    const { app, ctl } = load();
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    expect(listRows(view)).toHaveLength(3);
    ctl.editsFail = true;
    await app._chatChangesRefresh();
    expect(listRows(view)).toHaveLength(3);
    expect(view.changesBody.textContent).not.toContain('Could not read the edits');
  });

  it('names why the transcript could not be read and still lists the saved entries', async () => {
    const { app, ctl } = load({ entries: [ENTRIES[0]] });
    ctl.listState = 'unavailable';
    ctl.listReason = 'EACCES';
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    const notes = [...view.changesBody.querySelectorAll('.chat-changes-note')].map((n) => n.textContent);
    expect(notes).toContain('Showing saved entries only: EACCES');
    expect(listRows(view)).toHaveLength(1);
  });

  it('reads the edits again when a turn ends', async () => {
    vi.useFakeTimers();
    try {
      const { app, apiJson } = load();
      app.activeSessionId = 's1';
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      await vi.runAllTimersAsync();
      const before = syncReads(apiJson);
      app.onChatViewTurnEvent('s1', true, false);
      await vi.runAllTimersAsync();
      expect(syncReads(apiJson)).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('adds no "saved entries only" note when the transcript simply does not exist yet', async () => {
    const { app, ctl } = load({ entries: [ENTRIES[0]] });
    ctl.listState = 'unavailable';
    ctl.listReason = 'no-transcript';
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    expect(view.changesBody.textContent).not.toContain('Showing saved entries only');
    expect(listRows(view)).toHaveLength(1);
  });

  it('closes on Escape, remembers it, returns focus to the button and hides the key from the page', async () => {
    const { win, app } = load();
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    const seen = vi.fn();
    win.document.addEventListener('keydown', seen);
    const inside = view.changesTabGit as HTMLElement;
    inside.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(view.changesPanel.hidden).toBe(true);
    expect(win.localStorage.getItem('codeman-chat-changes-open')).toBe('0');
    expect(win.document.activeElement).toBe(view.changesBtn);
    expect(seen).not.toHaveBeenCalled();
  });

  it('reads the open Uncommitted tab again when a tool ends, from the cache, and fresh when a turn ends', async () => {
    vi.useFakeTimers();
    try {
      const { app, apiJson } = load();
      app.activeSessionId = 's1';
      app.setChatViewMode('s1', 'chat');
      app.onChatViewActiveSession('s1');
      await vi.runAllTimersAsync();
      app._chatView.changesBtn.click();
      app._chatView.changesTabGit.click();
      await vi.runAllTimersAsync();
      const statusReads = () =>
        apiJson.mock.calls.filter(([p]) => String(p).includes('/git-status')).map(([p]) => String(p));
      const freshOf = (p: string) => new URLSearchParams(p.split('?')[1]).get('fresh');
      // Opening the tab is a read the reader asked for.
      expect(freshOf(statusReads()[statusReads().length - 1])).toBe('1');
      const before = statusReads().length;
      app._onChatViewToolEnd({ sessionId: 's1', toolName: 'Edit' });
      await vi.runAllTimersAsync();
      expect(statusReads()).toHaveLength(before + 1);
      expect(freshOf(statusReads()[before])).toBeNull();
      app.onChatViewTurnEvent('s1', true, false);
      await vi.runAllTimersAsync();
      const all = statusReads();
      expect(all).toHaveLength(before + 2);
      expect(freshOf(all[all.length - 1])).toBe('1');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the Uncommitted tab', () => {
  const git = (over: Record<string, unknown> = {}, files?: unknown[]) => ({
    state: 'ok',
    repos: [
      {
        name: 'proj',
        path: '.',
        status: {
          state: 'ok',
          repoRoot: GIT_ROOT,
          files: files ?? [{ path: 'src/a.ts', index: 'M', worktree: '.', kind: 'staged' }],
          ...over,
        },
      },
    ],
  });
  const open = async (app: Record<string, any>) => {
    await showChat(app);
    // The panel opens on the tab it was left on: one git-status read, from the opening.
    app._chatChanges.tab = 'git';
    app._chatView.changesBtn.click();
    await settle();
    return app._chatView;
  };

  it('labels a diff by what it compares, per row kind', async () => {
    const files = [
      { path: 'a.ts', index: 'M', worktree: '.', kind: 'staged' },
      { path: 'a.ts', index: 'M', worktree: 'M', kind: 'unstaged' },
    ];
    const { app } = load({ git: git({}, files) });
    const view = await open(app);
    const label = () => view.changesDiff.querySelector('.chat-changes-card-label').textContent;
    expect(label()).toBe('Staged: the index against the last commit');
    listRows(view)[1].click();
    await settle();
    expect(label()).toBe('Not staged: the working tree against the staged version');
  });

  it('says when git cut the file list or the repository list short', async () => {
    const { app } = load({ git: { ...git({ filesTruncated: true }), reposTruncated: true, repoLimit: 12 } });
    const view = await open(app);
    const notes = [...view.changesList.querySelectorAll('.chat-changes-note')].map((n) => n.textContent);
    expect(notes).toEqual([
      'Showing only the first 1 changed files of a repository. The Git panel counts them all.',
      'Showing the first 12 repositories under this folder. Raise “Git status: max repositories” in Settings → Bottom bar to see more.',
    ]);
  });

  it('shows on its tab how many files are not committed, read while the panel is on either tab', async () => {
    const two = {
      state: 'ok',
      repos: [
        { name: 'a', path: 'a', status: { ...git().repos[0].status, counts: { uncommitted: 2 } } },
        { name: 'b', path: 'b', status: { ...git().repos[0].status, counts: { uncommitted: 3 } } },
        { name: 'c', path: 'c', status: { state: 'error', counts: { uncommitted: 9 } } },
      ],
    };
    const { app, apiJson, ctl } = load({ git: two });
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    await settle();
    // The panel opened on Claude's edits, and git was still read for the number.
    expect(view.changesTabAgent.getAttribute('aria-selected')).toBe('true');
    expect(apiJson.mock.calls.some(([p]) => String(p).includes('/git-status'))).toBe(true);
    const count = view.changesTabGitCount as HTMLElement;
    expect(count.hidden).toBe(false);
    expect(count.textContent).toBe('5');
    expect(view.changesTabGit.title).toBe('5 files not committed');
    // Nothing to commit, or no repository: no number.
    ctl.git = git({ counts: { uncommitted: 0 } });
    await app._chatChangesRefreshGit();
    expect(count.hidden).toBe(true);
    expect(view.changesTabGit.hasAttribute('title')).toBe(false);
    ctl.git = git({ counts: { uncommitted: 1 } });
    await app._chatChangesRefreshGit();
    expect(count.textContent).toBe('1');
    expect(view.changesTabGit.title).toBe('1 file not committed');
    ctl.git = { state: 'not-a-repo', repos: [] };
    await app._chatChangesRefreshGit();
    expect(count.hidden).toBe(true);
  });

  it('keeps the diff pane and its place when a refresh reads the same diff', async () => {
    const { app } = load();
    const view = await open(app);
    const diff = view.changesDiff as HTMLElement;
    let top = 0;
    Object.defineProperty(diff, 'scrollTop', { get: () => top, set: (v: number) => (top = v), configurable: true });
    top = 250;
    const lines = diff.querySelector('.chat-changes-lines');
    await app._chatChangesRefreshGit();
    // Right after the redraw, before the diff is read again: the old diff, not a "Loading…" note.
    expect(diff.textContent).not.toContain('Loading…');
    expect(top).toBe(250);
    await settle();
    expect(diff.querySelector('.chat-changes-lines')).toBe(lines);
    expect(top).toBe(250);
  });

  it('reads git again after a read that was running when another one was asked for', async () => {
    const { app, apiJson, ctl } = load();
    const statusReads = () => apiJson.mock.calls.filter(([p]) => String(p).includes('/git-status')).length;
    let release!: () => void;
    ctl.holdGitStatus = new Promise<void>((r) => (release = r));
    const view = await open(app);
    const before = statusReads();
    ctl.git = git({}, [{ path: 'src/late.ts', index: 'M', worktree: '.', kind: 'staged' }]);
    void app._chatChangesRefreshGit();
    void app._chatChangesRefreshGit();
    expect(statusReads()).toBe(before);
    ctl.holdGitStatus = null;
    release();
    await settle();
    expect(statusReads()).toBe(before + 1);
    expect(listRows(view).map((r) => r.querySelector('.chat-changes-path')!.textContent)).toEqual(['src/late.ts']);
  });

  it('reads git again fresh when any of the calls the queued read stands for asked for fresh', async () => {
    const { app, apiJson, ctl } = load();
    let release!: () => void;
    ctl.holdGitStatus = new Promise<void>((r) => (release = r));
    await open(app);
    const statusReads = () =>
      apiJson.mock.calls.filter(([p]) => String(p).includes('/git-status')).map(([p]) => String(p));
    const before = statusReads().length;
    void app._chatChangesRefreshGit({ fresh: false });
    void app._chatChangesRefreshGit();
    void app._chatChangesRefreshGit({ fresh: false });
    ctl.holdGitStatus = null;
    release();
    await settle();
    expect(statusReads()).toHaveLength(before + 1);
    expect(new URLSearchParams(statusReads()[before].split('?')[1]).get('fresh')).toBe('1');
  });

  it('sends no extra git-status read when no second one was asked for', async () => {
    const { app, apiJson, ctl } = load();
    let release!: () => void;
    ctl.holdGitStatus = new Promise<void>((r) => (release = r));
    await open(app);
    const statusReads = () => apiJson.mock.calls.filter(([p]) => String(p).includes('/git-status')).length;
    const before = statusReads();
    release();
    await settle();
    expect(statusReads()).toBe(before);
  });

  it('does not mark a row failed for a diff read that began before a git-status refresh', async () => {
    const { app, ctl } = load();
    let release!: () => void;
    ctl.holdGitDiff = new Promise<void>((r) => (release = r));
    ctl.gitDiffFail = true;
    const view = await open(app);
    // The next diff read answers at once and succeeds.
    ctl.holdGitDiff = null;
    ctl.gitDiffFail = false;
    await app._chatChangesRefreshGit();
    await settle();
    expect(view.changesDiff.querySelector('.chat-changes-line')).not.toBeNull();
    release();
    await settle();
    expect(view.changesDiff.textContent).not.toContain('Could not load this diff');
    expect(view.changesDiff.querySelector('.chat-changes-line')).not.toBeNull();
  });

  it('keeps the earlier diff drawn while two refreshes in a row leave its re-read pending', async () => {
    const { app, ctl } = load();
    const view = await open(app);
    const diff = view.changesDiff as HTMLElement;
    expect(diff.querySelector('.chat-changes-line')).not.toBeNull();
    let release!: () => void;
    ctl.holdGitDiff = new Promise<void>((r) => (release = r));
    await app._chatChangesRefreshGit();
    await app._chatChangesRefreshGit();
    expect(diff.textContent).not.toContain('Loading…');
    expect(diff.querySelector('.chat-changes-line')).not.toBeNull();
    ctl.holdGitDiff = null;
    release();
    await settle();
  });

  const staged = { path: 'src/a.ts', index: 'M', worktree: '.', kind: 'staged' };
  const unstaged = { path: 'src/a.ts', index: 'M', worktree: 'M', kind: 'unstaged' };

  it('keys the selection by the row, so a staged and an unstaged row of one file do not share a diff', async () => {
    const { app, ctl } = load({ git: git({}, [staged, unstaged]) });
    let release!: () => void;
    ctl.holdGitDiff = new Promise<void>((r) => (release = r));
    const view = await open(app);
    const diff = view.changesDiff as HTMLElement;
    let top = 0;
    Object.defineProperty(diff, 'scrollTop', { get: () => top, set: (v: number) => (top = v), configurable: true });
    const label = () => diff.querySelector('.chat-changes-card-label')!.textContent;
    expect(label()).toBe('Staged: the index against the last commit');
    top = 250;
    // The other row of the same file is chosen before either diff has answered.
    listRows(view)[1].click();
    expect(label()).toBe('Not staged: the working tree against the staged version');
    expect(top).toBe(0);
    release();
    await settle();
    expect(label()).toBe('Not staged: the working tree against the staged version');
    expect(diff.querySelector('.chat-changes-line')).not.toBeNull();
  });

  it('says when a repository could not be read, and keeps the readable ones named by repository', async () => {
    const broken = { name: 'b', path: 'b', status: { state: 'error' } };
    const ok = {
      name: 'a',
      path: 'a',
      status: {
        state: 'ok',
        repoRoot: GIT_ROOT,
        files: [{ path: 'x.ts', index: '.', worktree: 'M', kind: 'unstaged' }],
      },
    };
    const { app } = load({ git: { state: 'ok', repos: [ok, broken] } });
    const view = await open(app);
    expect(listRows(view)).toHaveLength(1);
    expect(listRows(view)[0].querySelector('.chat-changes-path')!.textContent).toBe('a/x.ts');
    const notes = [...view.changesList.querySelectorAll('.chat-changes-note')].map((n) => n.textContent);
    expect(notes).toContain('Could not read git status of 1 repository.');

    const only = load({ git: { state: 'ok', repos: [{ ...broken, path: '.' }] } });
    const view2 = await open(only.app);
    expect(view2.changesBody.textContent).toContain('Could not read git status of 1 repository.');
    expect(view2.changesBody.textContent).not.toContain('Nothing uncommitted.');
  });

  it('says so when the folder is not a repository, git cannot be read, or nothing changed', async () => {
    const notRepo = load({ git: { state: 'not-a-repo', repos: [] } });
    expect((await open(notRepo.app)).changesBody.textContent).toContain('This folder is not in a git repository.');

    const failing = load();
    failing.ctl.gitStatusFail = true;
    expect((await open(failing.app)).changesBody.textContent).toContain('Could not read git status');

    const empty = load({ git: git({}, []) });
    expect((await open(empty.app)).changesBody.textContent).toContain('Nothing uncommitted.');
  });

  it('draws a failed diff read as a note and asks again only on the next git-status read', async () => {
    const { app, apiJson, ctl } = load();
    ctl.gitDiffFail = true;
    const view = await open(app);
    const diffReads = () => apiJson.mock.calls.filter(([p]) => String(p).includes('/git-diff')).length;
    expect(view.changesDiff.textContent).toContain('Could not load this diff');
    expect(diffReads()).toBe(1);
    app._chatChangesRenderPanel();
    await settle();
    expect(diffReads()).toBe(1);
    await app._chatChangesRefreshGit();
    await settle();
    expect(diffReads()).toBe(2);
    expect(view.changesDiff.textContent).toContain('Could not load this diff');
  });

  it('forgets the diffs of files that left the list', async () => {
    const { app, ctl } = load();
    const view = await open(app);
    expect(view.changesDiff.querySelector('.chat-changes-line')).not.toBeNull();
    ctl.git = git({}, [{ path: 'src/b.ts', index: 'M', worktree: '.', kind: 'staged' }]);
    await app._chatChangesRefreshGit();
    await settle();
    const kept = [...app._chatChanges.gitDiffsPrev.keys()].map(String);
    expect(kept.some((k) => k.includes('src/a.ts'))).toBe(false);
  });
});

describe('dragging the Changes panel with the pointer', () => {
  const press = (win: any, target: Element, type: string, init: Record<string, number>) => {
    const ev = new win.MouseEvent(type, { bubbles: true, button: 0, ...init });
    Object.defineProperty(ev, 'pointerId', { value: 1 });
    target.dispatchEvent(ev);
  };
  const rect = (width: number, height: number) => ({ width, height, top: 0, left: 0, right: width, bottom: height });

  it('widens the panel as its edge moves left, and keeps the width only on release', async () => {
    const { win, app } = load();
    await showChat(app);
    const view = app._chatView;
    const panel = view.changesPanel as HTMLElement;
    view.root.getBoundingClientRect = () => rect(1400, 800);
    let width = 440;
    panel.getBoundingClientRect = () => rect(width, 800);
    view.changesBtn.click();
    press(win, view.changesResize, 'pointerdown', { clientX: 800 });
    press(win, view.changesResize, 'pointermove', { clientX: 700 });
    expect(panel.style.getPropertyValue('--chat-changes-width')).toBe('540px');
    expect(win.localStorage.getItem('codeman-chat-changes-width')).toBeNull();
    width = 540;
    press(win, view.changesResize, 'pointerup', { clientX: 700 });
    expect(win.localStorage.getItem('codeman-chat-changes-width')).toBe('540');
    // After the release, moving changes nothing.
    press(win, view.changesResize, 'pointermove', { clientX: 600 });
    expect(panel.style.getPropertyValue('--chat-changes-width')).toBe('540px');
  });

  it('gives the list more height as the line moves down, and keeps the share only on release', async () => {
    const { win, app } = load();
    await showChat(app);
    const view = app._chatView;
    view.changesBtn.click();
    view.changesBody.getBoundingClientRect = () => rect(400, 709);
    view.changesSplit.getBoundingClientRect = () => rect(400, 9);
    let list = 280;
    view.changesList.getBoundingClientRect = () => rect(400, list);
    const share = () => view.changesBody.style.getPropertyValue('--chat-changes-list-share');
    press(win, view.changesSplit, 'pointerdown', { clientY: 300 });
    press(win, view.changesSplit, 'pointermove', { clientY: 340 });
    expect(share()).toBe(`${((320 / 709) * 100).toFixed(2)}%`);
    expect(win.localStorage.getItem('codeman-chat-changes-split')).toBeNull();
    list = 320;
    press(win, view.changesSplit, 'pointerup', { clientY: 340 });
    expect(win.localStorage.getItem('codeman-chat-changes-split')).toBe((320 / 709).toFixed(4));
  });
});
