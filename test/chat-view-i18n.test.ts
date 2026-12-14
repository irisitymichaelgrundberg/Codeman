/**
 * @fileoverview The chat view's strings in Chinese (zh-CN), run through the real translator.
 *
 * chat-view.js looks its strings up itself (`_chatViewT`), because i18n.js skips the textarea
 * and the `data-i18n-skip` conversation. Pinned here:
 * - each string the chat view draws or toasts reads in Chinese, and the numbers in it survive;
 * - the "too long" and "not sent" toasts keep their numbers and reasons, and no catch-all
 *   `Message (.+)` pattern turns other text into a "send a message to" line;
 * - the message box placeholders are `{agent}` templates with their own entries;
 * - "still running" is an exact entry for the chat view's own tail, so other English
 *   sentences that end in those words are not half translated.
 * - the setting that shows or hides the Chat / Terminal switch reads in Chinese.
 * - the toast for a picker command that opens in the terminal fills its `{command}` slot, and the
 *   compacting status reads in Chinese.
 * - the running status line translates its own words and leaves the agent's text (a path, a
 *   described command) as it came.
 * - every built-in command description in the `/` menu has a Chinese entry of its own.
 * - the question card's heading, refusal and send toast read in Chinese and keep the agent and
 *   tool names.
 *
 * Port: N/A.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterAll, describe, expect, it } from 'vitest';
import { CLAUDE_BUILTIN_COMMANDS } from '../src/claude-slash-commands.js';

const I18N = readFileSync(resolve(import.meta.dirname, '../src/web/public/i18n.js'), 'utf8');

type Api = { t(s: string, vars?: Record<string, string>): string; configure(o: Record<string, string>): void };
type Activity = (
  toolName: string | undefined,
  detail: string,
  workingDir: string,
  command?: string,
  t?: (text: string) => string
) => string;

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  runScripts: 'outside-only',
  url: 'http://localhost/',
});
vm.runInContext(I18N, dom.getInternalVMContext(), { filename: 'i18n.js' });
const api = (dom.window as unknown as { CodemanI18n: Api }).CodemanI18n;
api.configure({ language: 'zh-CN' });
afterAll(() => dom.window.close());

// The status line's helper from the real constants.js, with the translator chat-view.js hands it.
const constantsContext = vm.createContext({ window: {}, globalThis: {} });
vm.runInContext(
  readFileSync(resolve(import.meta.dirname, '../src/web/public/constants.js'), 'utf8'),
  constantsContext,
  {
    filename: 'constants.js',
  }
);
const activity = (constantsContext.window as { CodemanChatView: { activity: Activity } }).CodemanChatView.activity;
const zh = (text: string) => api.t(text, { what: '{what}' });

const CJK = /[一-鿿]/;

describe('the chat view in zh-CN', () => {
  it('takes the too-long toast by its own pattern and keeps the limit', () => {
    const text = api.t('Message too long to send (maximum 1,000 characters)');
    expect(text).toBe('消息过长，无法发送（最多 1,000 个字符）');
    expect(text).not.toContain('发消息');
  });

  it('says the agent exited, with its label passed through', () => {
    expect(api.t('Claude has exited. The terminal shows how it ended.')).toBe(
      'Claude 已退出。终端中显示了它是如何结束的。'
    );
  });

  it('takes the refused-send toast by its own pattern and keeps the reason', () => {
    expect(api.t('Message not sent: Input too long')).toBe('消息未发送：Input too long');
  });

  it("translates the `/` menu's accessible name", () => {
    expect(api.t('Commands')).toBe('命令');
  });

  it('translates the message box placeholders, with the agent filled in', () => {
    expect(api.t('Message {agent}', { agent: 'Claude' })).toBe('给 Claude 发消息');
    expect(api.t('Message {agent} (Enter to send, Shift+Enter for a new line)', { agent: 'Claude' })).toBe(
      '给 Claude 发消息（Enter 发送，Shift+Enter 换行）'
    );
  });

  it('leaves other text that starts with Message alone', () => {
    expect(api.t('Message Claude')).toBe('Message Claude');
    expect(api.t('Message queue drained')).toBe('Message queue drained');
  });

  it('takes the connection-failure toast by its static entry', () => {
    const text = api.t(
      'Message may not have been sent. Check the connection and the conversation before sending it again.'
    );
    expect(text).toBe('消息可能未发送。请先检查连接和对话，再重新发送。');
    expect(text).not.toContain('发消息');
  });

  it('translates the message box label and the composer buttons', () => {
    expect(api.t('Message')).toBe('消息');
    expect(api.t('Attach files')).toBe('附加文件');
    expect(api.t('Interrupt the current turn (sends Esc)')).toBe('中断当前轮次（发送 Esc）');
  });

  it("translates the queued note under a prompt that waits in Claude's queue", () => {
    expect(api.t('Chat view: queued note')).toBe('排队中');
    // A bare key would also catch the connection tile's value word, which the lookup's case
    // folding reaches (test/header-stats-style.test.ts).
    expect(api.t('queued')).toBe('queued');
  });

  it("translates the notice and the toast about unsent text in the terminal's input box", () => {
    expect(api.t("Unsent text in the terminal's input box:")).toBe('终端输入框里有未发送的文字：');
    expect(api.t("Send or clear the unsent text in the terminal's input box first.")).toBe(
      '请先发送或清除终端输入框里未发送的文字。'
    );
  });

  it('translates the fold button, the empty notice, the status line and the dialog notice', () => {
    expect(api.t('Show all (3 lines)')).toBe('显示全部（3 行）');
    expect(api.t('No messages yet. Send a prompt to start.')).toBe('还没有消息。发送提示词开始。');
    expect(api.t('Working')).toBe('工作中');
    expect(api.t('Claude is waiting for your answer in the terminal.')).toBe('Claude 正在终端中等待你的回答。');
    // The notification drawer shows the same sentence without the period.
    expect(api.t('Codex is waiting for your answer in the terminal')).toBe('Codex 正在终端中等待你的回答');
    expect(api.t('still running')).toBe('仍在运行');
  });

  it("translates the running status line's own words, never the agent's text", () => {
    expect(activity(undefined, '', '/w', undefined, zh)).toBe('工作中');
    expect(activity('Read', '/w/src/$&a.ts', '/w', undefined, zh)).toBe('正在读取 src/$&a.ts');
    expect(activity('Read', '', '/w', undefined, zh)).toBe('正在读取');
    expect(activity('Task', 'Explore the repo', '/w', undefined, zh)).toBe('正在运行智能体：Explore the repo');
    expect(activity('TodoWrite', '', '/w', undefined, zh)).toBe('正在更新待办列表');
    expect(activity('Bash', 'Run the tests', '/w', 'npm test', zh)).toBe('Run the tests');
    expect(activity('mcp__db__query', 'select 1', '/w', undefined, zh)).toBe('mcp__db__query: select 1');
  });

  it('translates the Chat / Terminal switch setting', () => {
    expect(api.t('Show the Chat / Terminal switch')).toBe('显示聊天 / 终端开关');
    expect(
      api.t(
        'Show the Chat / Terminal switch at the top right of a Claude session. Alt+Shift+C switches views without it. Not on phones.'
      )
    ).toBe('在 Claude 会话右上角显示聊天 / 终端开关。没有它时，Alt+Shift+C 也能切换视图。手机上不可用。');
  });

  it('translates the compacting status', () => {
    expect(api.t('Compacting conversation')).toBe('正在压缩对话');
  });

  it('translates the picker toast through its own entry and keeps the command', () => {
    expect(api.t('/{command} opens in the terminal. Press Alt+Shift+C to go back to Chat.', { command: 'model' })).toBe(
      '/model 在终端中打开。按 Alt+Shift+C 返回聊天。'
    );
  });

  it("translates every built-in command's description in the `/` menu", () => {
    for (const command of CLAUDE_BUILTIN_COMMANDS.filter((c) => !c.hidden)) {
      const text = api.t(command.description);
      expect(text, command.name).not.toBe(command.description);
      expect(text, command.name).toMatch(/[\u4e00-\u9fff]/);
    }
    expect(api.t("Set the model's effort level")).toBe('设置模型的思考强度');
  });

  it('leaves other sentences that end in "still running" whole', () => {
    for (const text of [
      'Check the Codeman server is still running',
      'Tab hidden, tmux still running',
      'All tabs removed, tmux still running',
    ]) {
      const out = api.t(text);
      // Either untouched or translated as a whole, never English with a Chinese tail.
      if (CJK.test(out)) expect(out).not.toMatch(/[A-Za-z]{4,}.*仍在运行/);
      else expect(out).toBe(text);
    }
  });
});

describe('the question card', () => {
  it('reads in Chinese and keeps the agent and tool names', () => {
    expect(api.t('{agent} asks', { agent: 'Claude' })).toBe('Claude 提问');
    expect(api.t('{agent} asks to use {tool}', { agent: 'Claude', tool: 'Bash' })).toBe('Claude 请求使用 Bash');
    expect(api.t('Answer the question from {agent} first.', { agent: 'Claude' })).toBe('请先回答 Claude 的问题。');
    for (const text of ['Could not answer, the question may already be answered', 'Next', 'Cancel', 'Send']) {
      expect(api.t(text)).toMatch(CJK);
    }
  });
});

describe('the chat view changes module in zh-CN', () => {
  const source = readFileSync(resolve(import.meta.dirname, '../src/web/public/chat-view-changes.js'), 'utf8');
  const strings = new Set<string>();
  for (const m of source.matchAll(/_chatViewT\(\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)) {
    strings.add((m[1] ?? m[2]).replace(/\\'/g, "'"));
  }
  const vars: Record<string, string> = { n: '7', what: 'W', reason: 'R' };
  const english = (text: string) => text.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? `{${k}}`);

  it('finds the strings the module draws', () => {
    expect(strings.size).toBeGreaterThan(40);
    expect(strings.has('New file')).toBe(true);
  });

  it('translates every string the module draws', () => {
    const untranslated = [...strings].filter((text) => {
      const out = api.t(text, vars);
      return out === english(text) || !CJK.test(out);
    });
    expect(untranslated).toEqual([]);
  });
});

describe('the App Settings row for changed files in the chat view', () => {
  it('translates its label and its description, read from index.html', () => {
    const html = new JSDOM(readFileSync(resolve(import.meta.dirname, '../src/web/public/index.html'), 'utf8')).window
      .document;
    const row = html.querySelector('#appSettingsChatViewChanges')!.closest('.set-row')!;
    for (const cls of ['.set-row-label', '.set-row-desc']) {
      const english = row.querySelector(cls)!.textContent!.trim();
      expect(english.length, cls).toBeGreaterThan(0);
      const out = api.t(english);
      expect(out, cls).not.toBe(english);
      expect(out, cls).toMatch(CJK);
    }
  });
});
