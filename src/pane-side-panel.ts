/**
 * @fileoverview Cuts Claude Code's side panel off a captured screen.
 *
 * In a wide fullscreen terminal, Claude Code draws its diff panel to the right of the
 * conversation, and opens it by itself after an edit. A captured row then holds both: the left
 * part (the conversation, a dialog or the composer), a `│`, and a row of the diff. Code that reads
 * a dialog or the composer off the screen has to read the left part alone, or a question's options
 * end in lines of code and an empty composer looks like one with a draft in it.
 *
 * The panel's border gives it away: a `│` in the same column on every row of the screen, from top
 * to bottom (measured on Claude Code 2.1.348). A table, a box or the bar in front of a question
 * covers only some of the rows, because the composer or the dialog's rules and footer cross the
 * column.
 *
 * Pure, so the tests exercise the shipped code.
 */

import { charWidth } from './tui/tui-ansi.js';

const BORDER = '│';
/** The conversation is never narrower than this, so a border further left is not the panel's. */
const MIN_MAIN_COLUMNS = 40;
/** A frame with fewer rows than this says too little to tell a panel from a table. */
const MIN_ROWS = 8;
/** Rows that may lack the border, for one the terminal draws at another width than tmux counts. */
const MAX_ROWS_WITHOUT_BORDER = 2;

/** An escape sequence (CSI, or OSC such as a hyperlink), or one character. */
// eslint-disable-next-line no-control-regex
const TOKEN_PATTERN = /\x1b\[[0-9;:?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\s\S]/gu;

function isEscape(token: string): boolean {
  return token.length > 1 && token.startsWith('\x1b');
}

/**
 * `frame` without the side panel: every row ends before the panel's border. The frame is rows
 * separated by `\n`, plain or styled. Escape sequences are kept on both sides of the border,
 * because a colour set in the panel can still be in force on the next row. A frame with no panel
 * comes back unchanged.
 */
export function withoutSidePanel(frame: string): string {
  if (!frame.includes(BORDER)) return frame;
  const rows = frame.split('\n').map((row) => row.match(TOKEN_PATTERN) ?? []);

  let drawn = 0;
  const counts = new Map<number, number>();
  for (const row of rows) {
    let column = 0;
    let blank = true;
    for (const token of row) {
      if (isEscape(token)) continue;
      if (token.trim()) blank = false;
      if (token === BORDER && column >= MIN_MAIN_COLUMNS) counts.set(column, (counts.get(column) ?? 0) + 1);
      column += charWidth(token.codePointAt(0) ?? 0);
    }
    if (!blank) drawn++;
  }
  if (drawn < MIN_ROWS) return frame;
  // The leftmost one, since the panel can hold a full-height line of its own.
  const border = [...counts].filter(([, n]) => n >= drawn - MAX_ROWS_WITHOUT_BORDER).map(([column]) => column);
  if (border.length === 0) return frame;
  const cut = Math.min(...border);

  return rows
    .map((row) => {
      let column = 0;
      let kept = '';
      for (const token of row) {
        if (isEscape(token)) {
          kept += token;
          continue;
        }
        if (column < cut) kept += token;
        column += charWidth(token.codePointAt(0) ?? 0);
      }
      return kept;
    })
    .join('\n');
}
