/**
 * @fileoverview Claude Code's diff panel beside the conversation must not leak into what is read
 * off the screen. In a wide fullscreen terminal Claude Code opens the panel by itself after an
 * edit, so a captured row holds the conversation, a `│`, and a row of the diff. The layout below
 * was measured on Claude Code 2.1.348 (213 columns, the border at column 123, on every row).
 *
 * - the dialog parser reads the question and its options without the diff;
 * - an empty composer stays empty, so the chat view sends and never offers to clear it;
 * - a table, a box or a narrow screen is not taken for the panel.
 *
 * Port: N/A.
 */
import { describe, expect, it } from 'vitest';
import { withoutSidePanel } from '../src/pane-side-panel.js';
import { composerDraft, composerIsEmpty, composerSuggestion } from '../src/session-submit-verifier.js';
import {
  looksLikeOpenDialog,
  normalizeCapturedFrame,
  parseDialog,
  parseQuestionStep,
} from '../src/web/approval-inbox.js';
import { visibleWidth } from '../src/tui/tui-ansi.js';

const MAIN = 123;
// eslint-disable-next-line no-control-regex
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

/** `rows` on the left, a diff on the right, as Claude Code draws them side by side. */
function beside(rows: string[]): string {
  return rows
    .map((row, i) => {
      const pad = ' '.repeat(Math.max(0, MAIN - visibleWidth(plain(row))));
      return `\x1b[49m${row}${pad}\x1b[2m\x1b[48;5;235m│\x1b[0m\x1b[38;5;77m\x1b[48;5;22m ${700 + i} +\x1b[39m  added = "${i}"`;
    })
    .join('\n');
}

const RULE = '─'.repeat(MAIN);
const ABOVE = ['● I changed two files.', '', '● 编辑完成 ✅', '', '✻ Brewed for 2m 26s', ''];
const composer = (text: string) => [...ABOVE, RULE, `❯ ${text}`, RULE, '  Opus 5.5 high', '  ⏵⏵ bypass permissions on'];
const DIALOG = [
  ...ABOVE,
  RULE,
  '  Ask · Review',
  '',
  '  │ Nobody has read this change yet. Do you want a review before I',
  '  │ commit it?',
  '  ❯ \x1b[38;5;246m1.\x1b[39m Review it first (Recommended)',
  '       \x1b[38;5;246mA reviewer reads the change.\x1b[39m',
  '    \x1b[38;5;246m2.\x1b[39m Commit it now',
  '       \x1b[38;5;246mI commit and push.\x1b[39m',
  '    \x1b[38;5;246m3.\x1b[39m Type something else',
  '',
  '  ↑/↓ to navigate · enter to select · esc to cancel',
  RULE,
];

describe('a dialog beside the diff panel', () => {
  const raw = beside(DIALOG);

  it('reads the question and the options without the diff', () => {
    const dialog = parseDialog(normalizeCapturedFrame(raw), raw);
    expect(dialog?.question).toBe('Nobody has read this change yet. Do you want a review before I\ncommit it?');
    expect(dialog?.options.map((o) => o.label)).toEqual([
      'Review it first (Recommended)',
      'Commit it now',
      'Type something else',
    ]);
    expect(dialog?.options[0].description).toBe('A reviewer reads the change.');
    expect(dialog?.options[2].input).toBe(true);
  });

  it('reads the same from a frame that repaints each row at its position', () => {
    const repainted = raw
      .split('\n')
      .map((row, i) => `\x1b[${i + 1};1H${row}`)
      .join('');
    expect(normalizeCapturedFrame(repainted)).toBe(normalizeCapturedFrame(raw));
    expect(normalizeCapturedFrame(repainted)).not.toContain('added');
  });

  it("takes Claude Code 2.1.348's lower-case footer for an open dialog, with or without the panel", () => {
    expect(looksLikeOpenDialog(normalizeCapturedFrame(raw))).toBe(true);
    expect(looksLikeOpenDialog(normalizeCapturedFrame(DIALOG.join('\n')))).toBe(true);
  });

  it('finds the question tabs', () => {
    const tabs = [...ABOVE, RULE, '  Ask  Color ✔  \x1b[7m Size \x1b[27m  Submit', '', '  Which size?'];
    expect(parseQuestionStep(beside(tabs))).toEqual({ index: 2, total: 2 });
  });
});

describe('the composer beside the diff panel', () => {
  it('reads an empty composer as empty', () => {
    expect(composerIsEmpty(beside(composer('')), '❯')).toBe(true);
    expect(composerDraft(beside(composer('')), '❯')).toBeNull();
  });

  it('reads a draft and a suggestion without the diff', () => {
    expect(composerDraft(beside(composer('fix the typo')), '❯')).toBe('fix the typo');
    const suggestion = '\x1b[7mr\x1b[0m\x1b[2mun the tests\x1b[0m';
    expect(composerSuggestion(beside(composer(suggestion)), '❯')).toBe('run the tests');
  });
});

describe('withoutSidePanel', () => {
  it('keeps the styles set in the panel, which can still be in force on the next row', () => {
    const cut = withoutSidePanel(beside(composer('')));
    expect(cut.split('\n')[0].endsWith('\x1b[39m')).toBe(true);
    expect(plain(cut)).not.toMatch(/│|added/);
    // Wide characters take two columns, so the row is cut at the border and not at an index.
    expect(plain(cut).split('\n')[2].trimEnd()).toBe('● 编辑完成 ✅');
  });

  it('leaves a frame without the panel alone', () => {
    const cell = (a: string, b: string) => `  │ ${a.padEnd(50)}│ ${b.padEnd(20)}│`;
    const table = [...Array.from({ length: 12 }, (_, i) => cell(`row ${i}`, 'value')), ...composer('').slice(-5)];
    for (const frame of [table.join('\n'), DIALOG.join('\n'), 'one row │ only', '']) {
      expect(withoutSidePanel(frame)).toBe(frame);
    }
    const narrow = Array.from({ length: 20 }, (_, i) => `row ${i}`.padEnd(30) + '│ right').join('\n');
    expect(withoutSidePanel(narrow)).toBe(narrow);
  });
});
