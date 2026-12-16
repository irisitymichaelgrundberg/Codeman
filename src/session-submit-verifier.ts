/**
 * @fileoverview Verify that a programmatically sent prompt actually LEFT the composer,
 * and press Enter again while it has not.
 *
 * Claude Code 2.1.277 (auto-installed 2026-09-18) takes typed text the moment its
 * composer paints but ignores Enter for the first 30 to 50 seconds after it, so the
 * text + `send-keys Enter` pair `TmuxManager.sendInput()` sends 50 ms
 * apart leaves the prompt sitting on the composer with `0 tokens`, and every caller
 * that then waits for the turn (send-and-wait, the agent skill, the maintainer bot,
 * cron, Ralph) burns its whole timeout on a turn that never started. Measured through
 * the input route on 2026-09-19: an Enter at 28 s stranded, one at 51 s submitted.
 *
 * The rule: after a write that carried a carriage return, read the pane on a short
 * schedule; while the LAST composer line (the CLI's own prompt glyph) still holds the
 * head of what was sent, send Enter again. An empty composer ends it, and so does a
 * composer holding anything else, because that text is the user's or the CLI's, never
 * ours. A pane with no composer line at all (a shell, a CLI whose glyph is not
 * declared, a direct-PTY session with no pane to read) does nothing: this runs for
 * EVERY programmatic sender, so a blind Enter here could confirm a dialog nobody asked
 * about. The composer is the last glyph line on purpose: Claude Code echoes a submitted
 * prompt with the same glyph higher up in the transcript, so only the last one says
 * whether the text was taken.
 *
 * Pure apart from the injected capture, send and log, so the schedule, the cap and
 * every stop condition are unit-tested with fake timers (test/session-submit-verifier.test.ts).
 */
import { withoutSidePanel } from './pane-side-panel.js';
import { oneLineText, stripAnsi } from './utils/index.js';

/**
 * When to look, counted from the write: 2 s catches the common case (taken) with one
 * capture, and the tail reaches 60 s, past twice the longest window measured. Enter is
 * re-sent at every check that still finds the prompt, so a 50 s window costs about
 * seven Enters and one capture each; a taken prompt costs one capture.
 */
export const SUBMIT_VERIFY_DELAYS_MS: readonly number[] = [
  2_000, 3_000, 5_000, 5_000, 5_000, 10_000, 10_000, 10_000, 10_000,
];

/** How many leading characters of the prompt have to match, whitespace removed. */
const PROMPT_HEAD_CHARS = 24;

const compact = (s: string): string => s.replace(/\s+/g, '');

/**
 * Whether `prompt` is still sitting unsubmitted in the composer of `screen`.
 *
 * - `true`: the last `glyph` line holds the prompt's head.
 * - `false`: the composer is empty (the prompt was taken) or holds other text.
 * - `undefined`: no composer line at all; nothing can be said, so nothing is sent.
 *
 * Whitespace is removed on both sides before comparing, because the composer wraps a
 * long prompt onto indented continuation lines and Claude Code draws a no-break space
 * after the glyph; `\s` covers that one in JavaScript.
 */
export function promptStillInComposer(screen: string, prompt: string, glyph: string): boolean | undefined {
  if (!glyph) return undefined;
  const composerLines = stripAnsi(screen)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith(glyph));
  if (composerLines.length === 0) return undefined;
  const composer = compact(composerLines[composerLines.length - 1].slice(glyph.length));
  if (!composer) return false;
  const head = compact(prompt).slice(0, PROMPT_HEAD_CHARS);
  return head.length > 0 && composer.startsWith(head);
}

/**
 * A styled frame as plain text. SGR goes first with its own pattern because tmux writes
 * colon sub-parameters (`ESC[4:3m`, a curly underline), which `stripAnsi` leaves behind.
 */
export function plainFrame(styled: string): string {
  // eslint-disable-next-line no-control-regex
  return stripAnsi(styled.replace(/\x1b\[[0-9;:]*m/g, ''));
}

/**
 * `screen` (a `capture-pane -p -e` frame) split in two: `typed` without the text Claude Code
 * draws in an empty composer that nobody typed, and `suggestion` with only that text. The
 * suggestion is drawn faint (SGR 2), and its first letter sits in the reverse-video cursor cell
 * (SGR 7) right before the faint rest. A typed draft is never faint, so a cursor cell followed
 * by anything else counts as typed. Both keep every line break, so line `n` of either is line
 * `n` of the plain frame, and plain text passes through `typed` unchanged. Other escapes are
 * left for `stripAnsi`.
 */
function splitSuggestion(screen: string): { typed: string; suggestion: string } {
  let faint = false;
  let inverse = false;
  let cursorCell = '';
  let typed = '';
  let suggestion = '';
  // eslint-disable-next-line no-control-regex
  for (const m of screen.matchAll(/\x1b\[([0-9;:]*)m|[\s\S]/gu)) {
    if (m[1] !== undefined) {
      const params = m[1].split(';');
      for (let i = 0; i < params.length; i++) {
        const p = params[i];
        if (p === '' || p === '0') faint = inverse = false;
        else if (p === '2') faint = true;
        else if (p === '22') faint = false;
        else if (p === '7') inverse = true;
        else if (p === '27') inverse = false;
        // An extended colour's own arguments (`38;5;n`, `38;2;r;g;b`) are not attributes.
        else if (p === '38' || p === '48' || p === '58') i += params[i + 1] === '5' ? 2 : params[i + 1] === '2' ? 4 : 0;
      }
      continue;
    }
    const ch = m[0];
    if (ch !== '\n' && faint) {
      suggestion += cursorCell + ch;
      cursorCell = '';
      continue;
    }
    typed += cursorCell;
    cursorCell = '';
    if (ch === '\n') suggestion += ch;
    if (ch !== '\n' && inverse) cursorCell = ch;
    else typed += ch;
  }
  return { typed: typed + cursorCell, suggestion };
}

/**
 * Finds the composer's lines, from the last `glyph` line down to its bottom rule. It returns null
 * when either is missing.
 */
function composerSpan(plain: string, glyph: string): { at: number; end: number } | null {
  // The structure is read at column 0, before any trimming: Claude Code draws the glyph line and
  // both rules there and indents every continuation line, so a draft line that holds the glyph or
  // starts with a rule (`  ❯`, `  ───`) can never pass for the composer's own edges.
  // The top rule sits on the row right above the glyph line. A question dialog (AskUserQuestion)
  // also draws its selected option as `❯ 1.` at column 0 with a rule under the options, but a
  // blank row or the question sits above that option, so the dialog never passes for the composer.
  const lines = plain.split('\n');
  let at = lines.length - 1;
  while (at >= 0 && !lines[at].startsWith(glyph)) at--;
  if (at < 1 || !lines[at - 1].startsWith('\u2500')) return null;
  const end = lines.findIndex((l, i) => i > at && l.startsWith('\u2500'));
  return end < 0 ? null : { at, end };
}

/**
 * Whether the composer holds nothing: the LAST `glyph` line after the glyph, and every
 * continuation line below it down to the composer's bottom rule (a draft that opens with a
 * newline leaves the glyph line itself blank). Undefined when there is no composer line or no
 * rule under it to bound the read (a shell, a dialog, a direct-PTY session): nothing can be
 * said. The prompt-cache keep-warm refuses to type unless this is true: its paste would land
 * in whatever draft sits there, and the Enter would submit both.
 *
 * Pass a STYLED frame (`capture-pane -p -e`): Claude Code's prompt suggestion (on by default)
 * fills an empty composer with faint text, and only the styling tells it from a typed draft.
 * The paste replaces a suggestion rather than joining it (measured on 2.1.300). A plain frame
 * still parses, but reads a suggestion as a draft.
 */
export function composerIsEmpty(screen: string, glyph: string): boolean | undefined {
  if (!glyph) return undefined;
  const main = withoutSidePanel(screen);
  const span = composerSpan(plainFrame(main), glyph);
  if (!span) return undefined;
  const typed = plainFrame(splitSuggestion(main).typed).split('\n');
  return compact(typed[span.at].slice(glyph.length) + typed.slice(span.at + 1, span.end).join('')).length === 0;
}

/** A suggestion longer than this many UTF-16 code units is cut to it. */
export const PROMPT_SUGGESTION_MAX_CHARS = 500;

/**
 * The prompt Claude Code suggests in its empty composer, as one line of plain text, or null
 * when there is none: no composer on screen, something typed in it, or nothing faint there.
 * Pass a STYLED frame (`capture-pane -p -e`), as for {@link composerIsEmpty}; a plain frame
 * never shows a suggestion. The text is the model's, so it is only ever shown, never sent.
 */
export function composerSuggestion(screen: string, glyph: string): string | null {
  if (composerIsEmpty(screen, glyph) !== true) return null;
  const main = withoutSidePanel(screen);
  const span = composerSpan(plainFrame(main), glyph);
  if (!span) return null;
  const lines = plainFrame(splitSuggestion(main).suggestion).split('\n');
  // The glyph line's own glyph is not faint, so it is not in `lines`; continuation lines are
  // indented, and the indent collapses with the rest of the whitespace.
  const text = oneLineText(lines.slice(span.at, span.end).join(' '), PROMPT_SUGGESTION_MAX_CHARS, false);
  return text || null;
}

/** An unsent draft longer than this many UTF-16 code units is cut to it, with an ellipsis. */
export const COMPOSER_DRAFT_MAX_CHARS = 1000;

/**
 * The text typed in the composer but not sent, as one line of plain text, or null when there is
 * none: no composer on screen, an empty one, or one that holds only Claude Code's faint
 * suggestion. Pass a STYLED frame (`capture-pane -p -e`), as for {@link composerIsEmpty}: a plain
 * frame reads a suggestion as a draft. Claude Code wraps a long draft onto indented lines and
 * shows a multi-line paste as a `[Pasted text #1 +n lines]` placeholder, so the screen cannot say
 * where the draft's own line breaks are, and the lines are joined with spaces.
 */
export function composerDraft(screen: string, glyph: string): string | null {
  if (composerIsEmpty(screen, glyph) !== false) return null;
  const main = withoutSidePanel(screen);
  const span = composerSpan(plainFrame(main), glyph);
  if (!span) return null;
  const typed = plainFrame(splitSuggestion(main).typed).split('\n');
  const lines = [typed[span.at].slice(glyph.length), ...typed.slice(span.at + 1, span.end)];
  return oneLineText(lines.join(' '), COMPOSER_DRAFT_MAX_CHARS) || null;
}

/**
 * Whether the screen shows the composer at all. Claude Code draws a dialog, picker or panel in
 * the composer's place (the trust question `/add-dir` asks about a new folder, `/model`'s picker),
 * so a frame without one means the terminal waits for something the transcript never shows. A
 * permission dialog indents its `❯` row, and a question dialog has no rule right above its
 * `❯ 1.` row, so neither passes for the composer's glyph line.
 */
export function composerOnScreen(screen: string, glyph: string): boolean {
  return Boolean(glyph) && composerSpan(plainFrame(screen), glyph) !== null;
}

export interface SubmitVerifierDeps {
  /** The rendered pane, or null when there is none to read. */
  capture: () => string | null | undefined;
  /** Press Enter once. Failures are swallowed; the next check decides again. */
  sendEnter: () => Promise<unknown> | unknown;
  /** The CLI's composer glyph, resolved at check time (the registry can change). */
  glyph: () => string;
  log?: (message: string) => void;
  /** Test seam; production uses SUBMIT_VERIFY_DELAYS_MS. */
  delaysMs?: readonly number[];
}

/**
 * One per session. `arm(text)` starts the schedule for the prompt just sent and
 * cancels any earlier one: a newer write owns the composer now, and re-sending Enter
 * for an older prompt could submit the newer one early. `cancel()` is for teardown.
 */
export class SubmitVerifier {
  private timer: NodeJS.Timeout | null = null;
  private generation = 0;

  constructor(private readonly deps: SubmitVerifierDeps) {}

  arm(text: string): void {
    this.cancel();
    const gen = this.generation;
    const delays = this.deps.delaysMs ?? SUBMIT_VERIFY_DELAYS_MS;
    let step = 0;
    let elapsed = 0;
    let resent = 0;

    const schedule = (): void => {
      if (step >= delays.length) return;
      const delay = delays[step++];
      elapsed += delay;
      this.timer = setTimeout(() => void check(), delay);
      this.timer.unref?.();
    };
    const check = async (): Promise<void> => {
      this.timer = null;
      if (gen !== this.generation) return;
      const screen = this.deps.capture();
      if (promptStillInComposer(screen ?? '', text, this.deps.glyph()) !== true) return;
      resent++;
      this.deps.log?.(
        `prompt still in the composer after ${Math.round(elapsed / 1000)}s, re-sending Enter (${resent}/${delays.length})`
      );
      try {
        await this.deps.sendEnter();
      } catch {
        // The next check re-reads the screen and decides again.
      }
      if (gen !== this.generation) return;
      schedule();
    };
    schedule();
  }

  cancel(): void {
    this.generation++;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
