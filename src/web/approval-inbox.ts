/**
 * @fileoverview Approvals Inbox: server-side registry of prompts waiting on a human.
 *
 * One cross-session queue of pending Claude prompts (permission dialogs,
 * AskUserQuestion/elicitation questions, idle prompts), fed by `/api/hook-event`
 * and answered via `POST /api/approvals/:id/answer`. Before this store existed,
 * pending prompts lived only in `app.js` memory (SSE-transient, lost on reload)
 * and the push notification Approve/Deny buttons had nothing to act on.
 * Design: `docs/approvals-inbox-plan.md`.
 *
 * Invariants:
 * - At most ONE active item per session: the Claude TUI shows one dialog at a
 *   time, so a new prompt supersedes the session's previous item.
 * - Module-level singleton in the style of `session-wait-registry.ts`: no
 *   `Session` import, no IO; the server injects emit callbacks (`onPending`/
 *   `onUpdated`/`onResolved`), which keeps this unit-testable and cycle-free.
 * - Items are in-memory only. A server restart drops them; the next prompt
 *   re-fires the hook. Answerable items are Claude's alone; the DeepSeek status
 *   bridge and the screen-read dialogs of a hook-less CLI (codex, see
 *   `web/screen-blocked.ts`) open alert-only items (`answerInTerminal`).
 * - Answer flow is take-then-write: `take()` removes the item BEFORE keystrokes
 *   are sent so a double-tap cannot double-send; `restore()` re-inserts on a
 *   failed write unless a newer prompt arrived meanwhile.
 * - Acknowledgement (`acknowledge()`, idle items only) is NOT resolution: the
 *   item stays pending, it just stops arming the tab alert on every client.
 *
 * @dependencies utils (stripAnsi, CLAUDE_WORKING_LINE_PATTERN)
 * @consumedby web/routes/hook-event-routes (notePrompt/resolve), web/routes/approval-routes,
 *   web/session-listener-wiring (working/exit resolution), web/screen-blocked (screen-read
 *   dialogs), web/server (emit callbacks + stop)
 *
 * @module web/approval-inbox
 */

import { withoutSidePanel } from '../pane-side-panel.js';
import { visibleWidth } from '../tui/tui-ansi.js';
import { stripAnsi, CLAUDE_WORKING_LINE_PATTERN } from '../utils/index.js';

// ─── Types ───────────────────────────────────────────────────────────────────

export type ApprovalKind = 'permission' | 'question' | 'idle';

export type ApprovalResolution =
  | 'answered'
  | 'resolved_in_terminal'
  | 'superseded'
  | 'session_ended'
  | 'dismissed'
  | 'expired';

/** A numbered choice parsed from the captured dialog frame. */
export interface ApprovalOption {
  n: number;
  label: string;
  /** The indented line(s) Claude Code draws under the option (an AskUserQuestion description). */
  description?: string;
  /**
   * A multi-select question's checkbox: true for `[✔]`, false for `[ ]`, absent for an option
   * without one. The label keeps its box, so a client that ignores this still shows the state.
   */
  checked?: boolean;
  /**
   * An AskUserQuestion's free-text option (`Type something.`, or `Type something else` since
   * Claude Code 2.1.339): its digit opens a text field.
   */
  input?: boolean;
}

export interface ApprovalItem {
  /** `${sessionId}:${seq}`, stable across re-captures, unique per prompt. */
  id: string;
  sessionId: string;
  sessionName: string;
  kind: ApprovalKind;
  createdAt: number;
  /** Sanitized hook fields (already bounded by sanitizeHookData). */
  toolName?: string;
  toolSummary?: string;
  message?: string;
  cwd?: string;
  /** ANSI-stripped tail of the visible pane frame at capture time. */
  context?: string;
  /**
   * Set when a human looked at the session (the web UI selecting its tab). The
   * item stays PENDING and answerable, only its tab alert is spent: clients
   * skip re-arming the alert for an acknowledged item when they seed from
   * `GET /api/approvals`, which is what makes "I checked it" survive a reload
   * and reach the user's other devices. See `acknowledge()`.
   */
  acknowledgedAt?: number;
  /**
   * Why the item arrived already acknowledged, for display only: the inbox
   * writes `watching 1 monitor` for a session that went quiet because work it
   * started itself is still running. A human acknowledgement leaves this unset,
   * so a card can say "quiet, watching 1 monitor" rather than implying somebody
   * looked. ⚠️ Pane-derived text, so it is bounded at the source and must not
   * reach the DOM as markup — see `watchingLabel()` in `session-activity.ts`.
   */
  acknowledgedReason?: string;
  /**
   * Present only when the frame parsed confidently. Gates which digits the
   * answer endpoint accepts; absent → only approve('1')/deny(Esc) are allowed.
   */
  options?: ApprovalOption[];
  /**
   * The dialog's own text above its options, from the same parse as `options`: an
   * AskUserQuestion's question, or a permission prompt's tool and command. Pane-derived, so a
   * client renders it as text, never as markup.
   */
  question?: string;
  /**
   * The dialog has a row of question tabs (`←  ☐ Color  ☐ Sizes  ✔ Submit  →`), drawn when an
   * AskUserQuestion has several questions or a multi-select one. The Right and Left arrows then
   * move between its questions and the review screen, so the answer route accepts `next` and
   * `back` only for such an item.
   */
  tabbed?: boolean;
  /**
   * Where a tabbed dialog stands: question `index` of `total`, 1-based. `index` is `total + 1`
   * on the review screen. Read from the highlighted tab, so it is absent when the frame showed
   * no highlight.
   */
  step?: QuestionStep;
  /**
   * Claude's note drawn right above the dialog: the last `●` text block, such as the reason it
   * asks again. Claude Code sometimes draws it before the transcript holds it, so the chat thread
   * cannot show it yet. Pane-derived, so a client renders it as text.
   */
  preface?: string;
  /**
   * When true the dialog belongs to a third-party TUI whose keystrokes Codeman
   * cannot verify (today: DeepSeek Harness / `hooks: 'supervised'`). The item
   * is an ALERT only: the answer route refuses keystrokes, push omits Approve/
   * Deny actions, and the UI offers "Open session" instead of answer buttons.
   */
  answerInTerminal?: boolean;
}

export interface ApprovalResolvedInfo {
  id: string;
  sessionId: string;
  kind: ApprovalKind;
  resolution: ApprovalResolution;
}

interface NotePromptArgs {
  sessionId: string;
  sessionName: string;
  kind: ApprovalKind;
  toolName?: string;
  toolSummary?: string;
  message?: string;
  cwd?: string;
  /**
   * What the session's pane says is still running in the background
   * (`Session.watching`, e.g. `1 monitor`). An idle prompt from such a session
   * opens ALREADY acknowledged: see `notePrompt()`.
   */
  watching?: string | null;
  /**
   * Alert-only item: answer in the terminal, not via Approve/Deny. See
   * `ApprovalItem.answerInTerminal`.
   */
  answerInTerminal?: boolean;
  /**
   * An idle prompt that should open ALREADY acknowledged for a reason other than
   * `watching`, e.g. `cache keep-alive` when the turn that just ended was Codeman's own
   * prompt-cache nudge. Same consequence as `watching`: the item exists, only its alert is spent.
   */
  preAcknowledged?: string;
  /** Returns the raw (ANSI-bearing) pane frame, or null when unavailable. */
  capture?: () => string | null;
  /**
   * A frame the caller already read, kept as the card's context when there is no
   * `capture`. Never parsed for options and never re-read: an item raised from the
   * screen (`web/screen-blocked.ts`) belongs to the session that keeps reading it, and
   * the option parser and staleness sweep here are shaped for Claude's dialogs.
   */
  context?: string;
}

// ─── Tunables ────────────────────────────────────────────────────────────────

/** Items older than this are dropped on read: a 12h-old dialog is stale by any measure. */
const ITEM_TTL_MS = 12 * 60 * 60 * 1000;
/**
 * The Notification hook can fire before Ink finishes painting the dialog, so a
 * single delayed re-capture picks up the frame the immediate capture missed.
 */
const RECAPTURE_DELAY_MS = 600;
/**
 * Delayed staleness pass for the late-hook case (see notePrompt). Comfortably
 * clear of RECAPTURE_DELAY_MS so a dialog Ink has not painted yet is never
 * mistaken for one that is gone.
 */
const STALE_CHECK_DELAY_MS = 3000;
/**
 * How long after an answer the inbox looks for the dialog's next step. An AskUserQuestion with
 * several questions, or a multi-select one, stays on screen after a digit: it moves to the next
 * question, ticks a box, or shows its review screen. Claude Code fires no hook for that, so
 * without this read the step would have no item and could only be answered in the terminal.
 * Measured on 2.1.337: the next frame is painted well inside this delay.
 */
const FOLLOW_UP_DELAY_MS = 700;
/** Context kept per item: enough for a dialog plus a few lines above it. */
// A dialog with long options in a narrow pane wraps onto many rows, and the top of the window
// holds its question and option 1, so the window must fit a whole dialog.
// The answer route's `seen` limit is this cap too (ApprovalAnswerSchema), because the question a
// client sends back is never longer than the context it was read from.
export const MAX_CONTEXT_CHARS = 8000;
const MAX_CONTEXT_LINES = 60;
const MAX_OPTION_LABEL_CHARS = 300;
/** Rows under one option (wrapped label plus description) that still belong to it. */
const MAX_OPTION_BODY_LINES = 12;

// ─── Pure helpers ────────────────────────────────────────────────────────────

/**
 * The visible-frame tmux capture (`formatPaneSnapshot`) carries NO newlines: it
 * repaints every row at its absolute position via `ESC[<row>;<col>H`. Verified
 * against a live dialog: without this conversion the whole frame collapses to
 * one line and no dialog ever parses. Column 1 (or omitted) means a fresh row →
 * newline; a mid-row jump becomes a space so adjacent words don't merge.
 */
// eslint-disable-next-line no-control-regex
const CURSOR_POSITION_PATTERN = /\x1b\[(?:(\d+)(?:;(\d+))?)?[Hf]/g;

/** A raw capture as styled rows separated by `\n`, without Claude Code's side panel. */
function frameRows(raw: string): string {
  return withoutSidePanel(raw.replace(CURSOR_POSITION_PATTERN, (_m, _row, col) => (!col || col === '1' ? '\n' : ' ')));
}

/**
 * Normalize a raw pane capture into card context: convert row repaints to
 * lines, drop Claude Code's side panel, strip ANSI, right-trim lines, drop trailing blanks, keep the last
 * MAX_CONTEXT_LINES lines.
 */
export function normalizeCapturedFrame(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const lines = stripAnsi(frameRows(raw))
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  while (lines.length > 0 && lines[0] === '') lines.shift();
  if (lines.length === 0) return undefined;
  const text = lines.slice(-MAX_CONTEXT_LINES).join('\n');
  return text.length > MAX_CONTEXT_CHARS ? text.slice(-MAX_CONTEXT_CHARS) : text;
}

/**
 * Parse the numbered options of a Claude dialog out of a normalized frame.
 *
 * Matches the shapes Ink renders for permission prompts and AskUserQuestion:
 *
 *     ❯ 1. Yes                                 ❯ 1. Red
 *       2. Yes, allow all edits (shift+tab)        Prefer red
 *       3. No, tell Claude what to do (esc)      2. Blue
 *                                                  Prefer blue
 *
 * Options must be consecutively numbered from 1 (2..6 of them); description /
 * wrap / separator lines between options are tolerated up to a small gap
 * (AskUserQuestion puts a description under every option and a ─ separator
 * before its "Chat about this" entry, measured against the live dialog). The
 * LAST complete block in the frame wins (dialogs render at the bottom).
 * Returns undefined when nothing parses; callers then fall back to
 * approve/deny only, so a mis-parse can never route a digit at a dialog that
 * does not have it.
 */
export function parseDialogOptions(context: string | undefined): ApprovalOption[] | undefined {
  return scanDialogOptions(context)?.options.map(({ n, label }) => ({ n, label }));
}

/** Where a tabbed AskUserQuestion stands. */
export interface QuestionStep {
  index: number;
  total: number;
}

// eslint-disable-next-line no-control-regex
const SGR_SPLIT_PATTERN = /(\x1b\[[\d;]*m)/;
// eslint-disable-next-line no-control-regex
const SGR_PARAMS_PATTERN = /^\x1b\[([\d;]*)m$/;
const TAB_GLYPH_PATTERN = /[☐☒✔]\s/g;
/** Claude Code 2.1.339's tab row starts with a bold `Ask` (see {@link parseQuestionStep}). */
const ASK_TAB_ROW_PREFIX_PATTERN = /^\s*Ask(?:\s+|$)/;

/**
 * Read which question a tabbed AskUserQuestion shows, from a STYLED frame (`capture-pane -e`).
 * Claude Code marks the current tab only by its background colour or reverse video, which a
 * plain frame loses. 2.1.337 draws a box before each tab, 2.1.339 a `✔` after each answered one:
 *
 *     ←  [bg] ☐ Color [/bg]  ☐ Size  ☐ Shape  ✔ Submit  →
 *     Ask  Color ✔  [rev] Size [/rev]  Submit
 *
 * Every tab but a last `Submit` one is a question. Returns undefined without a tab row or a
 * highlighted tab.
 */
export function parseQuestionStep(raw: string | null | undefined): QuestionStep | undefined {
  if (!raw) return undefined;
  const rows = frameRows(raw).split('\n');
  const row = [...rows].reverse().find((line) => {
    const plain = stripAnsi(line);
    return DIALOG_ARROW_TABS_PATTERN.test(plain) || DIALOG_ASK_TABS_PATTERN.test(plain);
  });
  if (!row) return undefined;
  const askRow = DIALOG_ASK_TABS_PATTERN.test(stripAnsi(row));
  const tabs: { label: string; current: boolean }[] = [];
  let background = false;
  let seenAsk = false;
  for (const part of row.split(SGR_SPLIT_PATTERN)) {
    const sgr = part.match(SGR_PARAMS_PATTERN);
    if (sgr) {
      background = nextBackground(background, sgr[1]);
      continue;
    }
    if (askRow) {
      // Tabs are set apart by two or more spaces; the highlighted one pads its label with one.
      let text = part;
      if (!seenAsk && ASK_TAB_ROW_PREFIX_PATTERN.test(text)) {
        text = text.replace(ASK_TAB_ROW_PREFIX_PATTERN, '');
        seenAsk = true;
      }
      for (const token of text.split(/\s{2,}/)) {
        const label = token.replace(/\s*✔$/, '').trim();
        if (label) tabs.push({ label, current: background });
      }
      continue;
    }
    TAB_GLYPH_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TAB_GLYPH_PATTERN.exec(part))) {
      const rest = part.slice(match.index + match[0].length);
      const label = rest.split(/\s{2,}|[☐☒✔→]/)[0].trim();
      tabs.push({ label, current: background });
    }
  }
  const questions = tabs.length && tabs[tabs.length - 1].label === 'Submit' ? tabs.length - 1 : tabs.length;
  const at = tabs.findIndex((tab) => tab.current);
  if (questions < 1 || at < 0) return undefined;
  return { index: at + 1, total: questions };
}

/** Follow one SGR sequence's effect on "a background colour or reverse video is on". */
function nextBackground(on: boolean, params: string): boolean {
  const codes = params === '' ? [0] : params.split(';').map(Number);
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (code === 38 || code === 58) i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
    else if (code === 48) {
      on = true;
      i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
    } else if (code === 0 || code === 49 || code === 27) on = false;
    else if (code === 7 || (code >= 40 && code <= 47) || (code >= 100 && code <= 107)) on = true;
  }
  return on;
}

/**
 * The styled rows of `raw` that line up with the last `count` lines of its normalized frame,
 * or undefined when the frame carries no colour. Both come from the same rows, so they line
 * up from the end.
 */
function alignStyledLines(raw: string | null | undefined, count: number): string[] | undefined {
  // eslint-disable-next-line no-control-regex
  if (!raw || !/\x1b\[[\d;]*m/.test(raw)) return undefined;
  const rows = frameRows(raw).split('\n');
  while (rows.length > 0 && stripAnsi(rows[rows.length - 1]).trim() === '') rows.pop();
  if (rows.length < count) return undefined;
  return rows.slice(rows.length - count);
}

/**
 * The foreground colour in force at the first visible character of a styled row that `pick`
 * accepts, as its SGR parameters (`38;5;246`), or `default`. Undefined when no character is.
 */
function foregroundAt(row: string | undefined, pick: (ch: string) => boolean): string | undefined {
  if (row === undefined) return undefined;
  let colour = 'default';
  for (const part of row.split(SGR_SPLIT_PATTERN)) {
    const sgr = part.match(SGR_PARAMS_PATTERN);
    if (sgr) {
      colour = nextForeground(colour, sgr[1]);
      continue;
    }
    for (const ch of part) if (pick(ch)) return colour;
  }
  return undefined;
}

/** Follow one SGR sequence's effect on the foreground colour. */
function nextForeground(colour: string, params: string): string {
  const codes = params === '' ? [0] : params.split(';').map(Number);
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    const span = codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
    if (code === 38) {
      colour = codes.slice(i, i + span + 1).join(';');
      i += span;
    } else if (code === 48 || code === 58) i += span;
    else if (code === 0 || code === 39) colour = 'default';
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) colour = String(code);
  }
  return colour;
}

/** What {@link parseDialog} reads from a dialog frame. */
export interface ParsedDialog {
  options: ApprovalOption[];
  question?: string;
  tabbed: boolean;
  preface?: string;
}

const MAX_PREFACE_CHARS = 1200;
const PREFACE_BULLET_PATTERN = /^● /;
/** A `●` row that is a tool call (`● Bash(...)`) or Claude Code's record of answers, not text. */
const PREFACE_NOT_TEXT_PATTERN = /^● (?:[\w.:-]+\(|(?:Answered|Declined|User answered)\b)/;

/**
 * The text block Claude drew right above the dialog that starts at row `top`: the nearest `●`
 * block, its wrapped rows joined. Claude Code tags a summary it generated with `· summary`,
 * which is dropped. Undefined when the nearest block is a tool call or no block is close.
 */
function readPreface(lines: string[], top: number): string | undefined {
  let at = top - 1;
  while (at >= 0 && !lines[at].trim()) at--;
  const end = at;
  while (at >= 0 && !PREFACE_BULLET_PATTERN.test(lines[at]) && end - at < 20) {
    if (!/^\s{2}\S/.test(lines[at])) return undefined;
    at--;
  }
  if (at < 0 || !PREFACE_BULLET_PATTERN.test(lines[at]) || PREFACE_NOT_TEXT_PATTERN.test(lines[at])) return undefined;
  const block = lines.slice(at, end + 1);
  if (block.some((line) => line.includes('⎿'))) return undefined;
  const text = block
    .map((line) => line.trim())
    .join(' ')
    .replace(PREFACE_BULLET_PATTERN, '')
    .replace(/\s+·\s+summary$/, '')
    .trim();
  return text ? text.slice(0, MAX_PREFACE_CHARS) : undefined;
}

const DIALOG_RULE_PATTERN = /^\s*[─━-]{3,}.*$/;
/** The question tabs of an AskUserQuestion: `←  ☐ Color  ☒ Sizes  ✔ Submit  →`, or `☐ Fruit` alone. */
const DIALOG_TABS_PATTERN = /^\s*(?:←\s.*→|[☐☒✔]\s\S.*)\s*$/;
const DIALOG_ARROW_TABS_PATTERN = /^\s*←\s.*→\s*$/;
/**
 * Claude Code 2.1.339's header over an AskUserQuestion: `Ask  Color ✔   Size   Submit` for
 * several questions, `Ask · Color` for one. Only the first has tabs to move between.
 */
const DIALOG_ASK_TABS_PATTERN = /^\s*Ask {2,}\S.*\S {2,}Submit\s*$/;
const DIALOG_ASK_HEADER_PATTERN = /^\s*Ask · \S.*$/;
/**
 * The footer Claude Code draws under a dialog: `Enter to select · ↑/↓ to navigate · Esc to cancel`.
 * Claude Code 2.1.348 writes it in lower case: `↑/↓ to navigate · enter to select · esc to cancel`.
 */
const DIALOG_FOOTER_PATTERN = /\besc to cancel\b/i;

/**
 * Whether a frame shows one of Claude Code's dialogs, not just a numbered list in Claude's own
 * answer: a `❯` on one of the options, and Claude Code's chrome around them. That chrome is the
 * `Esc to cancel` footer, or for an AskUserQuestion's review screen, which has no footer, its
 * arrow tab row.
 */
export function looksLikeOpenDialog(context: string | undefined): boolean {
  const scan = scanDialogOptions(context);
  if (!scan || !scan.options.some((o) => /❯/.test(scan.lines[o.line]))) return false;
  if (scan.lines.slice(-6).some((line) => DIALOG_FOOTER_PATTERN.test(line))) return true;
  return scan.lines
    .slice(0, scan.options[0].line)
    .some((line) => DIALOG_ARROW_TABS_PATTERN.test(line) || DIALOG_ASK_TABS_PATTERN.test(line));
}

/**
 * Whether the free-text option `n` holds the selection, which is how Claude Code shows that its
 * field opened after the option's digit.
 */
export function freeTextFieldOpen(raw: string | null | undefined, n: number): boolean {
  const scan = scanDialogOptions(normalizeCapturedFrame(raw));
  const option = scan?.options.find((o) => o.n === n);
  return !!option && /❯/.test(scan!.lines[option.line]);
}

/**
 * Whether two reads of a dialog's question are the same question. A pane of another width wraps
 * the question at other places, and {@link joinWrappedRows} may join a row with a space at one
 * width and without one at another, so whitespace does not count at all.
 */
export function sameQuestion(a: string | undefined, b: string | undefined): boolean {
  const flat = (text: string | undefined) => (text ?? '').replace(/\s+/g, '');
  return flat(a) === flat(b);
}
const QUESTION_GUTTER_PATTERN = /^│\s?/;
const CHECKBOX_PATTERN = /^\[([ ✔✓xX])\]\s*/;
// Claude Code 2.1.337 drew `Type something.`; 2.1.339 draws `Type something else`.
const FREE_TEXT_OPTION_PATTERN = /^Type something(?: else)?\.?$/i;
/**
 * The footer Claude Code 2.1.339 draws while the free-text field is open:
 * `Enter to submit · ctrl+g to edit in VS Code · Esc to cancel`. The field's row then shows the
 * text typed into it in place of its label, so this footer is what marks the row.
 */
const FREE_TEXT_FOOTER_PATTERN = /\bctrl\+g to edit\b/;
const MAX_DESCRIPTION_CHARS = 600;
/**
 * Rows kept of a question whose dialog top (its rule, tab row or `Ask` header) is not in the
 * context window. The rows above option 1 can then include Claude's answer above the dialog.
 */
const MAX_UNBOUNDED_QUESTION_LINES = 8;

/**
 * {@link parseDialogOptions}, plus what a card needs to stand in for the dialog: each option's
 * description and checkbox, the free-text option, the text above the options, and whether the
 * dialog has question tabs. The option block is the same one, so the digits match.
 *
 * - A description is an option's following lines indented at least as far as its label, up to
 *   the next option, a rule, or a line indented less (the footer). The bare `Submit` row of a
 *   multi-select question is not one.
 * - The question is the text between the nearest rule or tab row above option 1 and option 1,
 *   kept whole: a reader approves what the card shows, such as a long command. Only the context
 *   window bounds it. With no rule or tab row in the window, the question keeps its last
 *   MAX_UNBOUNDED_QUESTION_LINES rows, after a `…` row when it drops any. Rows that Claude Code
 *   wrapped are joined back into one line ({@link joinWrappedRows}).
 */
export function parseDialog(context: string | undefined, raw?: string | null): ParsedDialog | undefined {
  const scan = scanDialogOptions(context);
  if (!scan) return undefined;
  const { lines, options: found } = scan;
  const styled = alignStyledLines(raw, lines.length);
  const options: ApprovalOption[] = found.map((o, i) => {
    let label = o.label;
    const stop = i + 1 < found.length ? found[i + 1].line : lines.length;
    // Claude Code draws a description in the grey of the option's number, and a label that
    // wraps keeps the label's colour. Without styles every indented row is description.
    const numberColour = styled ? foregroundAt(styled[o.line], (ch) => /\d/.test(ch)) : undefined;
    const description: string[] = [];
    for (let at = o.line + 1; at < stop; at++) {
      const line = lines[at];
      if (!line.trim()) continue;
      if (DIALOG_RULE_PATTERN.test(line) || indentOf(line) < o.labelColumn) break;
      if (line.trim() === 'Submit') continue;
      const wrapsLabel =
        !description.length &&
        numberColour !== undefined &&
        foregroundAt(styled![at], (ch) => ch.trim() !== '') !== numberColour;
      if (wrapsLabel) label = `${label} ${line.trim()}`.slice(0, MAX_OPTION_LABEL_CHARS);
      else description.push(line.trim());
    }
    const option: ApprovalOption = { n: o.n, label };
    const box = label.match(CHECKBOX_PATTERN);
    if (box) option.checked = box[1] !== ' ';
    if (FREE_TEXT_OPTION_PATTERN.test(label.replace(CHECKBOX_PATTERN, '').trim())) option.input = true;
    if (description.length) option.description = description.join(' ').slice(0, MAX_DESCRIPTION_CHARS);
    return option;
  });
  if (lines.slice(-6).some((line) => FREE_TEXT_FOOTER_PATTERN.test(line))) {
    const at = found.findIndex((o) => /❯/.test(lines[o.line]));
    if (at >= 0) options[at].input = true;
  }
  let tabbed = false;
  let above: string[] = [];
  let top = -1;
  let bounded = false;
  // An AskUserQuestion: its tab row or `Ask` header bounds the question.
  let asks = false;
  for (let at = found[0].line - 1; at >= 0; at--) {
    const line = lines[at];
    if (DIALOG_RULE_PATTERN.test(line)) {
      top = at;
      bounded = true;
      break;
    }
    if (DIALOG_TABS_PATTERN.test(line) || DIALOG_ASK_TABS_PATTERN.test(line) || DIALOG_ASK_HEADER_PATTERN.test(line)) {
      tabbed = DIALOG_ARROW_TABS_PATTERN.test(line) || DIALOG_ASK_TABS_PATTERN.test(line);
      // The dialog's rule sits on the row above its tabs.
      top = at > 0 && DIALOG_RULE_PATTERN.test(lines[at - 1]) ? at - 1 : -1;
      bounded = true;
      asks = true;
      break;
    }
    above.unshift(line);
  }
  const preface = top > 0 ? readPreface(lines, top) : undefined;
  while (above.length && !above[above.length - 1].trim()) above.pop();
  const cut = !bounded && above.length > MAX_UNBOUNDED_QUESTION_LINES;
  if (cut) above = above.slice(-MAX_UNBOUNDED_QUESTION_LINES);
  while (above.length && !above[0].trim()) above.shift();
  // Claude Code draws a `│` bar in front of each line of some questions (seen on a long one
  // on 2.1.337). The bar is chrome, not text.
  // Only an AskUserQuestion's prose is reflowed. A permission prompt's rows are a command and its
  // description, where a real line break and a wrap look the same, and the card must show what
  // the user approves exactly as the pane does.
  const text = joinWrappedRows(above, asks ? paneWidthOf(lines) : undefined);
  const question = text && cut ? `…\n${text}` : text;
  return { options, ...(question ? { question } : {}), tabbed, ...(preface ? { preface } : {}) };
}

/** A row of Claude Code's `─` rule, which spans the pane. */
const PANE_RULE_PATTERN = /^\s*─{3,}/;
/**
 * How far left of the pane's last column the widest question row may end and still count as
 * reaching the wrap edge. Measured on 2.1.348: in a 213-column pane, wrapped rows end at
 * columns 208 to 210.
 */
const WRAP_EDGE_SLACK = 6;

/** The pane's width, read off the widest `─` rule in the frame. Undefined without one. */
function paneWidthOf(lines: string[]): number | undefined {
  let width = 0;
  for (const line of lines) if (PANE_RULE_PATTERN.test(line)) width = Math.max(width, visibleWidth(line.trimEnd()));
  return width || undefined;
}

/**
 * A question's rows as text, with the rows Claude Code wrapped joined back into one line. A row
 * was wrapped when the next row's first word would not have fit after it, and both rows start in
 * the same column. The wrap edge is where the widest row ends, so joining applies only when that
 * row reaches the pane's last columns; a question of short rows keeps every line break. Without
 * a pane width, every row stays a line of its own. Positions are terminal columns, so a CJK
 * character counts twice.
 *
 * A row that is one word reaching the edge is a word broken in two, so its rows join without a
 * space. A long word broken after other words on its first row gets a space at the break.
 */
function joinWrappedRows(rows: string[], paneWidth: number | undefined): string {
  const cells = rows.map((line) => {
    const body = line.trimEnd();
    const afterIndent = body.trimStart();
    const afterGutter = afterIndent.replace(QUESTION_GUTTER_PATTERN, '');
    const text = afterGutter.trimStart();
    const end = visibleWidth(body);
    return { text, start: end - visibleWidth(text), end };
  });
  const edge = Math.max(0, ...cells.filter((cell) => cell.text).map((cell) => cell.end));
  const wraps = paneWidth !== undefined && edge >= paneWidth - WRAP_EDGE_SLACK;
  let out = '';
  cells.forEach((cell, i) => {
    const prev = cells[i - 1];
    const firstWord = cell.text.split(/\s/, 1)[0];
    const wrapped =
      wraps &&
      !!prev?.text &&
      !!cell.text &&
      cell.start === prev.start &&
      prev.end + 1 + visibleWidth(firstWord) > edge;
    if (i === 0) out = cell.text;
    else if (!wrapped) out += `\n${cell.text}`;
    else if (prev.end === edge && !/\s/.test(prev.text)) out += cell.text;
    else out += ` ${cell.text}`;
  });
  return out.replace(/\n{2,}/g, '\n');
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

interface ScannedOption extends ApprovalOption {
  /** Index of the option's row in `lines`. */
  line: number;
  /** Column where the label starts, after `❯ 1. `. */
  labelColumn: number;
}

/** The scan behind {@link parseDialogOptions} and {@link parseDialog}: the last complete block. */
function scanDialogOptions(context: string | undefined): { lines: string[]; options: ScannedOption[] } | undefined {
  if (!context) return undefined;
  const lines = context.split('\n');
  let lastComplete: ScannedOption[] | undefined;
  let run: ScannedOption[] = [];
  let gap = 0;
  let body = 0;
  const commit = () => {
    if (run.length >= 2 && run.length <= 6) lastComplete = run;
    run = [];
    gap = 0;
    body = 0;
  };
  lines.forEach((line, at) => {
    const m = line.match(/^(\s*(?:❯\s*)?(\d)[.)]\s+)(.+)$/);
    const n = m ? Number(m[2]) : NaN;
    const option = (): ScannedOption => ({
      n,
      label: m![3].trim().slice(0, MAX_OPTION_LABEL_CHARS),
      line: at,
      labelColumn: m![1].length,
    });
    const last = run[run.length - 1];
    if (m && n === run.length + 1) {
      run.push(option());
      gap = 0;
      body = 0;
    } else if (m && n === 1) {
      commit();
      run = [option()];
    } else if (last && line.trim() && indentOf(line) >= last.labelColumn && ++body <= MAX_OPTION_BODY_LINES) {
      // A wrapped label or a description: indented under the option's label, so it belongs to
      // the option however many rows a narrow pane wraps it onto.
      gap = 0;
    } else if (run.length > 0 && ++gap > 3) {
      // Too far past the last option for this to still be its description:
      // the block is over.
      commit();
    }
  });
  commit();
  return lastComplete ? { lines, options: lastComplete } : undefined;
}

// ─── Registry ────────────────────────────────────────────────────────────────

export class ApprovalInbox {
  /** Keyed by sessionId; the one-active-item-per-session invariant lives here. */
  private items = new Map<string, ApprovalItem>();
  /** Post-capture timers per item id (re-capture + the delayed staleness check). */
  private itemTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
  /** Capture callbacks kept for answer-time re-verification; dropped on remove. */
  private captures = new Map<string, () => string | null>();
  /** Pending {@link followUp} reads and their sessions, cleared by `stop()` and `cancelFollowUps()`. */
  private followUpTimers = new Map<ReturnType<typeof setTimeout>, string>();
  private seq = 0;
  private stopped = false;

  /** Emit callbacks, injected by the server (SSE broadcast + push). */
  onPending?: (item: ApprovalItem) => void;
  onUpdated?: (item: ApprovalItem) => void;
  onResolved?: (info: ApprovalResolvedInfo) => void;

  /**
   * Record a prompt for a session, superseding any previous item, and return
   * the new item. Captures context immediately and once more after a short
   * delay (see RECAPTURE_DELAY_MS).
   *
   * ⚠️ An idle prompt from a session that is WATCHING its own background work
   * opens already acknowledged (`args.watching`). Claude Code ends the turn
   * after arming a monitor or backgrounding a shell and then reports the pane
   * idle a minute later, so the alert that follows asks a human to look at a
   * session that wants nothing from them. Acknowledging is deliberately what
   * happens here rather than skipping the item: the prompt is real and stays
   * pending, answerable and available as Read My Mind context, and only the
   * alert it would have armed is spent. A wrong label therefore costs a card
   * that does not blink, never an alert that was never created.
   *
   * It re-arms by itself. The next idle prompt supersedes this item and builds
   * a fresh one, so once the background work ends and the session goes quiet
   * for an ordinary reason, that item carries no acknowledgement and alerts
   * normally. Only `idle` is eligible: a permission or question dialog blocks
   * the agent whatever else it started, so its alert must survive.
   */
  notePrompt(args: NotePromptArgs): ApprovalItem {
    this.resolveForSession(args.sessionId, 'superseded');
    const item: ApprovalItem = {
      id: `${args.sessionId}:${++this.seq}`,
      sessionId: args.sessionId,
      sessionName: args.sessionName,
      kind: args.kind,
      createdAt: Date.now(),
      toolName: args.toolName,
      toolSummary: args.toolSummary,
      message: args.message,
      cwd: args.cwd,
      ...(args.answerInTerminal ? { answerInTerminal: true } : {}),
    };
    if (args.kind === 'idle' && (args.preAcknowledged || args.watching)) {
      item.acknowledgedAt = item.createdAt;
      item.acknowledgedReason = args.preAcknowledged ?? `watching ${args.watching}`;
    }
    if (!args.capture && args.context) item.context = normalizeCapturedFrame(args.context);
    this.applyCapture(item, args.capture);
    this.items.set(args.sessionId, item);
    if (args.capture) this.captures.set(args.sessionId, args.capture);
    this.onPending?.(item);
    if (args.capture && !this.stopped) {
      // Pass 1 (600ms): enrich the card with the painted frame.
      this.scheduleForItem(item, RECAPTURE_DELAY_MS, () => {
        this.applyCapture(item, args.capture);
        this.onUpdated?.(item);
      });
      // Pass 2: the late-hook staleness check. Claude Code fires the
      // Notification behind the dialog, so a prompt answered before the hook
      // lands creates an item for a dialog that is ALREADY gone: nothing ever
      // parsed, so the "options vanished" test can never fire, `stop` may have
      // gone by already, and the red alert then outlived reloads until the 12h
      // TTL. This pass re-reads the pane and resolves when the frame proves no
      // dialog is up. Deliberately LATER than the re-capture, whose whole
      // reason for existing is that Ink may not have painted the dialog yet:
      // resolving inside that window could clear the alert for a dialog that
      // was about to appear.
      this.scheduleForItem(item, STALE_CHECK_DELAY_MS, () => {
        this.verifyStillAnswerable(item.id);
      });
    }
    return item;
  }

  /**
   * Answer-time guard: re-capture the pane and check the dialog is still on
   * screen before keystrokes are sent at it. If the dialog is gone (answered in
   * the terminal moments ago) the item resolves and the answer is refused,
   * because the digit would land in whatever now has focus.
   *
   * A fresh frame that parses NO options is conclusive in two cases, and only
   * those; anything else stays answerable, so an unreadable capture keeps the
   * alert rather than losing a live dialog:
   *
   * 1. The item HAD parsed options. They cannot vanish while the dialog is up.
   * 2. The frame shows Claude actively running a turn. A modal dialog BLOCKS
   *    the turn, so a working line and a dialog cannot coexist — measured on
   *    v2.1.237: a live-dialog frame carries neither the `… (13s` timer nor
   *    even the `esc to interrupt` footer, which the dialog replaces with
   *    `Enter to select · ↑/↓ to navigate · Esc to cancel`.
   *
   * Case 2 is what closes the late-hook hole. Claude Code fires the
   * Notification behind the dialog, so a prompt answered before the hook lands
   * produces an item whose FIRST capture already has no dialog in it — never
   * parsed, so case 1 can never fire, and the red alert then outlived even
   * `stop` (which had already fired) and survived reloads until the 12h TTL.
   */
  verifyStillAnswerable(id: string): boolean {
    const item = this.getById(id);
    if (!item) return false;
    if (item.kind === 'idle') return true;
    const capture = this.captures.get(item.sessionId);
    if (!capture) return true;
    let raw: string | null = null;
    try {
      raw = capture();
    } catch {
      return true; // capture hiccup: inconclusive, keep the item answerable
    }
    const context = normalizeCapturedFrame(raw);
    if (!context) return true;
    const dialog = parseDialog(context, raw);
    if (!dialog) {
      if (item.options || CLAUDE_WORKING_LINE_PATTERN.test(context)) {
        this.remove(item, 'resolved_in_terminal');
        return false;
      }
      return true; // never parsed and the pane is not visibly working: unreadable, not gone
    }
    item.context = context;
    const before = dialogFields(item);
    applyDialog(item, dialog, raw);
    // A card drawn from the old read would send a question the server no longer holds.
    if (!this.stopped && dialogFields(item) !== before) this.onUpdated?.(item);
    return true;
  }

  /**
   * The list route's sweep: `verifyStillAnswerable`, but never before the delay
   * `notePrompt` waits out. A frame that shows no dialog proves nothing about a
   * dialog Ink has not painted yet, and the working line still on screen then
   * would resolve a live prompt, clearing its red alert on every device. The
   * list used to run once per page load, which made that rare; a client that
   * polls it (the macOS app's logo) would hit it on every new dialog. Each
   * call on an older dialog costs one synchronous pane capture.
   */
  sweepForList(id: string): boolean {
    const item = this.getById(id);
    if (item && Date.now() - item.createdAt < STALE_CHECK_DELAY_MS) return true;
    return this.verifyStillAnswerable(id);
  }

  /**
   * "This session's pane started moving again": re-verify its pending DIALOG
   * item against the screen and resolve it if the dialog is gone.
   *
   * The staleness check itself lived only in `GET /api/approvals`, which
   * nothing calls while a page is open (`seedApprovals()` runs on init and
   * reconnect), so a dialog answered in the terminal kept its red tab alert for
   * the whole rest of the turn. The `working` signal is exactly the moment an
   * answer lands, and routing it through `verifyStillAnswerable` is what makes
   * it safe to act on for a permission/question item: `working` is heuristic
   * and can flap, but it only decides WHEN to look — the pane decides the
   * outcome, and an unreadable capture keeps the alert.
   *
   * Cheap by construction: a Map miss unless a dialog item is actually pending,
   * and the item is gone after the first successful resolve.
   */
  resolveIfDialogGone(sessionId: string): void {
    const item = this.getForSession(sessionId);
    if (!item || item.kind === 'idle') return;
    this.verifyStillAnswerable(item.id);
  }

  /** Pending item for a session, TTL-checked. */
  getForSession(sessionId: string): ApprovalItem | undefined {
    const item = this.items.get(sessionId);
    if (!item) return undefined;
    if (this.isExpired(item)) {
      this.resolveForSession(sessionId, 'expired');
      return undefined;
    }
    return item;
  }

  /** Pending item by id, TTL-checked. */
  getById(id: string): ApprovalItem | undefined {
    const item = this.getForSession(sessionIdOf(id));
    return item?.id === id ? item : undefined;
  }

  /** All pending items, TTL-swept, oldest first. */
  listPending(): ApprovalItem[] {
    for (const sessionId of [...this.items.keys()]) this.getForSession(sessionId);
    return [...this.items.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  /** The pane reader an item was raised with, for {@link followUp} after a `take()`. */
  captureOf(sessionId: string): (() => string | null) | undefined {
    return this.captures.get(sessionId);
  }

  /**
   * After an answer went out, read the pane once more and open a new item for the dialog's next
   * step, if it is still on screen: an AskUserQuestion's next question, a ticked box, or its
   * review screen (see FOLLOW_UP_DELAY_MS). The new item copies the answered one's hook fields.
   *
   * A dialog without tabs closes on its answer, unless the answer only moved its selection, as a
   * free-text option's digit alone does. So after such a dialog a new item opens only while the
   * same question is still on screen; another dialog gets its own hook, whose tool the answered
   * item's fields would misname.
   *
   * A frame counts as the next step only when it looks like a dialog ({@link looksLikeOpenDialog}),
   * shows no working line, and shows no composer (`isComposer`). A frame with none of those is
   * read once more, at twice the delay, in case the next step was not painted yet. Once the dialog is gone, the composer is back or the turn
   * runs, and a numbered list the agent printed above the composer must never become an item
   * whose digits would then be typed into that composer. A new hook item that arrived meanwhile
   * wins, and so does a stopped inbox.
   */
  followUp(
    answered: ApprovalItem,
    capture: () => string | null,
    isComposer: (frame: string) => boolean,
    attempt = 0
  ): void {
    if (this.stopped || answered.kind === 'idle') return;
    const timer = setTimeout(
      () => {
        this.followUpTimers.delete(timer);
        if (this.stopped || this.items.has(answered.sessionId)) return;
        let raw: string | null = null;
        try {
          raw = capture();
        } catch {
          return;
        }
        const context = normalizeCapturedFrame(raw);
        if (!context || CLAUDE_WORKING_LINE_PATTERN.test(context) || isComposer(context)) return;
        if (!looksLikeOpenDialog(context)) {
          // Neither the composer nor a working line nor a dialog: the next step may not be painted
          // yet. One more read, so a slow paint does not leave a dialog with no card.
          if (attempt === 0) this.followUp(answered, capture, isComposer, 1);
          return;
        }
        if (!answered.tabbed) {
          const question = parseDialog(context, raw)?.question;
          if (answered.question === undefined || !sameQuestion(question, answered.question)) return;
        }
        this.notePrompt({
          sessionId: answered.sessionId,
          sessionName: answered.sessionName,
          kind: answered.kind,
          toolName: answered.toolName,
          toolSummary: answered.toolSummary,
          message: answered.message,
          cwd: answered.cwd,
          capture,
        });
      },
      FOLLOW_UP_DELAY_MS * (attempt + 1)
    );
    this.followUpTimers.set(timer, answered.sessionId);
  }

  /**
   * Open an item for a dialog that is already on screen, as the server does for each restored
   * session at boot. The inbox lives in memory, and Claude Code fires its hook once, when the
   * dialog opens, so a dialog left open across a restart would otherwise reach no card.
   *
   * A numbered list in Claude's own answer parses as options too, so the frame must also look
   * like a dialog ({@link looksLikeOpenDialog}), with no composer and no working line. Answering re-reads the pane anyway, as for every item. Returns the item, or
   * undefined when the session has one already or the screen shows no dialog.
   */
  noteDialogOnScreen(args: {
    sessionId: string;
    sessionName: string;
    capture: () => string | null;
    isComposer: (frame: string) => boolean;
  }): ApprovalItem | undefined {
    if (this.stopped || this.items.has(args.sessionId)) return undefined;
    let raw: string | null = null;
    try {
      raw = args.capture();
    } catch {
      return undefined;
    }
    const context = normalizeCapturedFrame(raw);
    if (!context || CLAUDE_WORKING_LINE_PATTERN.test(context) || args.isComposer(context)) return undefined;
    if (!looksLikeOpenDialog(context)) return undefined;
    return this.notePrompt({
      sessionId: args.sessionId,
      sessionName: args.sessionName,
      kind: 'permission',
      capture: args.capture,
    });
  }

  /** Drop the pending follow-up reads, of one session or of all (tests, a deleted session). */
  cancelFollowUps(sessionId?: string): void {
    for (const [timer, owner] of this.followUpTimers) {
      if (sessionId !== undefined && owner !== sessionId) continue;
      clearTimeout(timer);
      this.followUpTimers.delete(timer);
    }
  }

  /**
   * Remove the item as `answered` and return it, or undefined if it is no
   * longer pending. Callers send keystrokes AFTER a successful take, and
   * `restore()` on a failed write.
   */
  take(id: string): ApprovalItem | undefined {
    const item = this.getById(id);
    if (!item) return undefined;
    this.remove(item, 'answered');
    return item;
  }

  /** Re-insert a taken item after a failed write, unless superseded meanwhile. */
  restore(item: ApprovalItem): void {
    if (this.stopped || this.items.has(item.sessionId)) return;
    this.items.set(item.sessionId, item);
    this.onPending?.(item);
  }

  /**
   * Mark a session's pending item as SEEN by a human, and return it (undefined
   * when there is nothing to acknowledge or it is already acknowledged). The
   * item is NOT resolved: an idle prompt a human glanced at is still unanswered,
   * so it stays in the inbox, stays answerable, and stays available as Read My
   * Mind context. Only the tab alert it armed is spent.
   *
   * ⚠️ `kinds` defaults to `['idle']` and callers must keep it that narrow:
   * looking at a permission/question dialog does not answer it, so the red
   * "needs you" alert has to survive being viewed.
   */
  acknowledge(sessionId: string, kinds: ApprovalKind[] = ['idle']): ApprovalItem | undefined {
    const item = this.getForSession(sessionId);
    if (!item || !kinds.includes(item.kind) || item.acknowledgedAt) return undefined;
    item.acknowledgedAt = Date.now();
    if (!this.stopped) this.onUpdated?.(item);
    return item;
  }

  /** Remove an item without keystrokes (user chose Dismiss). */
  dismiss(id: string): boolean {
    const item = this.getById(id);
    if (!item) return false;
    this.remove(item, 'dismissed');
    return true;
  }

  /**
   * Resolve a session's pending item, if any (stop hook, exit, ...). `kinds`
   * restricts which item kinds the signal may clear: the heuristic `working`
   * transition passes `['idle']` so a mid-turn flap cannot false-clear a
   * pending permission/question dialog.
   */
  resolveForSession(sessionId: string, resolution: ApprovalResolution, kinds?: ApprovalKind[]): void {
    const item = this.items.get(sessionId);
    if (!item) return;
    if (kinds && !kinds.includes(item.kind)) return;
    this.remove(item, resolution);
  }

  /** Clear all timers (shutdown/tests). Items become inert; no events fire after this. */
  stop(): void {
    this.stopped = true;
    for (const timers of this.itemTimers.values()) for (const timer of timers) clearTimeout(timer);
    this.itemTimers.clear();
    this.cancelFollowUps();
    this.items.clear();
    this.captures.clear();
  }

  /**
   * Run `fn` after `delayMs` if the item is still the live one for its session,
   * tracking the timer so `remove()`/`stop()` can cancel it.
   */
  private scheduleForItem(item: ApprovalItem, delayMs: number, fn: () => void): void {
    const timer = setTimeout(() => {
      const timers = this.itemTimers.get(item.id)?.filter((t) => t !== timer) ?? [];
      if (timers.length > 0) this.itemTimers.set(item.id, timers);
      else this.itemTimers.delete(item.id);
      if (this.items.get(item.sessionId)?.id !== item.id) return;
      fn();
    }, delayMs);
    this.itemTimers.set(item.id, [...(this.itemTimers.get(item.id) ?? []), timer]);
  }

  private applyCapture(item: ApprovalItem, capture?: () => string | null): void {
    if (!capture) return;
    let raw: string | null = null;
    try {
      raw = capture();
    } catch {
      // Capture is best-effort; the card still renders from hook fields.
    }
    const context = normalizeCapturedFrame(raw);
    if (!context) return;
    item.context = context;
    // Idle prompts are not dialogs; never offer digit answers for them.
    if (item.kind === 'idle') return;
    const dialog = parseDialog(context, raw);
    // ⚠️ ADD-ONLY: a re-capture that parses NOTHING must never erase options a
    // previous capture found. Claude Code delays the Notification hook behind
    // the dialog (measured 6s here, up to ~30s), so the 600ms re-capture very
    // often lands AFTER the user has already answered in the terminal, on a
    // frame with no dialog in it. Clearing the field there was the whole bug:
    // `verifyStillAnswerable` reads a MISSING `options` as "never parsed" and
    // keeps such an item answerable by design, so a cleared field made the item
    // permanently unsweepable — the red "needs you" alert then survived every
    // `GET /api/approvals` and every page reload and only went away on `stop`
    // (owner report 2026-08-20: a confirmed question left a tab flowing red for
    // ~8 minutes while the turn ran on), and the stale card still accepted an
    // answer, typing a bare `1` into a composer with no dialog under it.
    // Keeping the parse means a later capture is CONCLUSIVE: options present +
    // fresh frame without them == answered in the terminal.
    if (dialog) applyDialog(item, dialog, raw);
  }

  private remove(item: ApprovalItem, resolution: ApprovalResolution): void {
    this.items.delete(item.sessionId);
    this.captures.delete(item.sessionId);
    for (const timer of this.itemTimers.get(item.id) ?? []) clearTimeout(timer);
    this.itemTimers.delete(item.id);
    if (!this.stopped) {
      this.onResolved?.({ id: item.id, sessionId: item.sessionId, kind: item.kind, resolution });
    }
  }

  private isExpired(item: ApprovalItem): boolean {
    return Date.now() - item.createdAt > ITEM_TTL_MS;
  }
}

/** The fields {@link applyDialog} writes, as one string, to tell whether a read changed them. */
function dialogFields(item: ApprovalItem): string {
  return JSON.stringify([item.options, item.question, item.tabbed, item.step, item.preface]);
}

/** Copy a parse onto an item. The fields go together, so a new parse never mixes with an old one. */
function applyDialog(item: ApprovalItem, dialog: ParsedDialog, raw: string | null): void {
  // Text typed into the free-text field replaces its label, and once the selection leaves the
  // field no footer marks it either. The same dialog keeps its free-text row, so keep the mark.
  const field = item.options?.find((o) => o.input)?.n;
  if (
    field !== undefined &&
    item.options?.length === dialog.options.length &&
    !dialog.options.some((o) => o.input) &&
    sameQuestion(item.question, dialog.question)
  ) {
    const option = dialog.options.find((o) => o.n === field);
    if (option) option.input = true;
  }
  item.options = dialog.options;
  if (dialog.question) item.question = dialog.question;
  else delete item.question;
  if (dialog.tabbed) item.tabbed = true;
  else delete item.tabbed;
  if (dialog.preface) item.preface = dialog.preface;
  else delete item.preface;
  const step = dialog.tabbed ? parseQuestionStep(raw) : undefined;
  if (step) item.step = step;
  else delete item.step;
}

function sessionIdOf(itemId: string): string {
  return itemId.slice(0, itemId.lastIndexOf(':'));
}

/** Process-wide singleton, mirroring `sessionWaits`. */
export const approvalInbox = new ApprovalInbox();
