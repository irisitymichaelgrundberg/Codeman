/**
 * @fileoverview Reads Claude Code's suggested next prompt off the pane, for the chat view.
 *
 * When a turn ends, Claude Code may draw a predicted next prompt, faint, in its empty composer.
 * It writes that prediction nowhere else in an interactive session (the transcript never holds
 * it), so the screen is the only source. The model generates it after the turn, so it appears
 * a few seconds after the session goes idle, or never (the user switched suggestions off, or
 * Claude Code backed off after a run of unused ones).
 *
 * So each idle transition starts a short schedule of styled captures
 * ({@link PROMPT_SUGGESTION_READ_DELAYS_MS}): three reads, at about 1.5 s, 4 s and 10 s after the
 * turn ends. The schedule ends at the first of these:
 * - A suggestion is on screen. It is published, and the schedule stops.
 * - Something is typed in the composer. The suggestion is cleared, since none is on screen.
 * - The session is no longer idle, or the pane cannot be read.
 * - The schedule runs out.
 *
 * While no browser is connected to the server, nobody would see a suggestion, so a read that
 * falls due then is skipped and the schedule goes on to its next read. A browser that connects
 * a few seconds after the turn ends still gets the later reads.
 *
 * Each capture is synchronous and blocks the server's event loop while tmux answers, which is
 * why the schedule is short and why no read runs while no browser is connected. Moving every screen
 * read (this reader, the submit verifier, the idle probe and keep-warm) to an async capture is a
 * follow-up.
 *
 * Claude Code also draws a launch placeholder, faint, in a new session's empty composer:
 * `Try "<example>"`, picked from a fixed list of examples such as `fix lint errors` (measured on
 * 2.1.331). It is a hint, not a prediction, so {@link isLaunchPlaceholder} keeps it out: the
 * reader treats it as an empty composer and goes on with its schedule.
 *
 * A turn starting clears the suggestion at once (`onWorking`): the CLI drops it as soon as a
 * prompt goes in. Every decision lives here, and the server lends the IO (`read`, `publish`,
 * `publishDraft`), so the test drives the shipped code with fake timers.
 *
 * The same reads also report text typed in the composer but not sent (`publishDraft`), which the
 * transcript never holds either. A prompt can strand there: a paste whose Enter Claude ignored,
 * or something typed in the terminal and left. The chat view shows such a draft, because its
 * own send would paste after it and submit both as one prompt. A draft can sit in a session that
 * never ends a turn, so the chat view also asks for one read when it starts showing a session
 * (`readNow`), at most once per {@link COMPOSER_READ_NOW_MIN_INTERVAL_MS} per session. A
 * frame with no composer on it leaves the draft as it was, because the text still sits in the
 * composer under whatever covers it.
 *
 * An on-demand read also says whether the composer is on screen at all. A dialog or picker that
 * Claude Code draws in its place, such as the trust question `/add-dir` asks about a new folder,
 * raises no hook, so the chat view reads the screen after it sends a slash command.
 *
 * The chat view can also ask for the draft to be cleared ({@link PromptSuggestionReader.clearDraft}),
 * which presses Ctrl+C once in the pane. Claude Code clears a composer that holds text on one
 * Ctrl+C, wherever the cursor is, and a multi-line paste's placeholder with it (measured on
 * 2.1.339). The same key does harm in two other states, so the reader checks a fresh frame first:
 * - On an empty composer, Ctrl+C arms "ctrl+c again to exit" for a few seconds, and a second one
 *   inside that window quits Claude Code. So the key goes only to a frame that shows typed text,
 *   and never twice within {@link COMPOSER_CLEAR_MIN_INTERVAL_MS}.
 * - During a turn, Ctrl+C stops the turn. So the key goes only to an idle session.
 * A dialog in the composer's place would take the key as well, so a frame without the composer
 * gets none either.
 */

import type { CliEntry } from '../config/cli-registry/types.js';
import { composerDraft, composerOnScreen, composerSuggestion } from '../session-submit-verifier.js';

/**
 * Waits between reads after a turn ends: reads at about 1.5 s, 4 s and 10 s, so a suggestion
 * the model writes later than that is missed.
 */
export const PROMPT_SUGGESTION_READ_DELAYS_MS: readonly number[] = [1500, 2500, 6000];

/** The shortest gap between two on-demand reads (`readNow`) of one session's composer. */
export const COMPOSER_READ_NOW_MIN_INTERVAL_MS = 2000;

/**
 * The shortest gap between two Ctrl+C presses that clear one session's draft (`clearDraft`). After
 * a Ctrl+C on an empty composer, Claude Code exits on a second one for a few seconds (the hint
 * was gone within four on 2.1.339), so two clears never come closer than this.
 */
export const COMPOSER_CLEAR_MIN_INTERVAL_MS = 8000;

/** How long after a clear the reader reads the composer again, to publish what it holds then. */
export const COMPOSER_CLEAR_CHECK_DELAY_MS = 600;

/**
 * What `clearDraft` did: `cleared` pressed Ctrl+C; `empty` found nothing to clear; `busy` found a
 * turn running; `covered` found a dialog in the composer's place; `too-soon` refused a second
 * clear inside {@link COMPOSER_CLEAR_MIN_INTERVAL_MS}; `unreadable` could not read the pane or send
 * the key.
 */
export type ComposerClearOutcome = 'cleared' | 'empty' | 'busy' | 'covered' | 'too-soon' | 'unreadable';

export interface PromptSuggestionReaderDeps {
  /**
   * The pane as a styled frame (`capture-pane -p -e`) and the CLI's composer glyph, or null
   * when this session is not one to read (wrong CLI, no pane) or the capture failed. A null
   * ends the schedule.
   */
  read(sessionId: string): { screen: string; glyph: string } | null;
  /** Whether the session is still idle; a read for a session that is not is dropped. */
  isIdle(sessionId: string): boolean;
  /**
   * Whether at least one browser holds an SSE connection. While none does, a read that falls
   * due is skipped and the schedule goes on, since each capture blocks the event loop.
   */
  hasViewers(): boolean;
  /** Store the suggestion ('' for none) and tell the pages when it changed. */
  publish(sessionId: string, text: string): void;
  /** Store the unsent draft ('' for none) and tell the pages when it changed. */
  publishDraft(sessionId: string, text: string): void;
  /** Press Ctrl+C once in the session's pane. False when it could not be sent. */
  interrupt?(sessionId: string): boolean;
  delaysMs?: readonly number[];
  /** Test seam: the clock `readNow` spaces its reads by. */
  now?: () => number;
}

/** The parts of a session that decide whether its pane is read. */
export interface PromptSuggestionSession {
  readonly remote?: unknown;
  readonly isAdopted: boolean;
  readonly muxName: string | null;
}

/**
 * The server's `read` dependency. Only sessions the chat view can show are read: a CLI that
 * writes a Claude-format transcript and names a composer glyph, a local pane, not adopted. The
 * reader asks it only while at least one browser holds an SSE connection (`hasViewers`). The
 * capture is styled, because the suggestion is told from a draft by its faint text.
 */
export function readPromptSuggestionFrame(
  session: PromptSuggestionSession | undefined,
  cli: CliEntry | undefined,
  capture: (muxName: string, opts: { styles: boolean }) => string | null
): { screen: string; glyph: string } | null {
  const glyph = cli?.capabilities.workDetect?.promptGlyph;
  if (!session || cli?.capabilities.transcript !== 'claude-jsonl' || !glyph) return null;
  if (session.remote || session.isAdopted || !session.muxName) return null;
  const screen = capture(session.muxName, { styles: true });
  return screen ? { screen, glyph } : null;
}

/** Claude Code draws this launch placeholder (`Try "fix lint errors"`), which is not a suggested prompt. */
const LAUNCH_PLACEHOLDER = /^Try "[^"]*"$/;

export function isLaunchPlaceholder(text: string): boolean {
  return LAUNCH_PLACEHOLDER.test(text);
}

export class PromptSuggestionReader {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly lastReadNow = new Map<string, number>();
  private readonly lastClear = new Map<string, number>();
  private readonly clearChecks = new Map<string, NodeJS.Timeout>();

  constructor(private readonly deps: PromptSuggestionReaderDeps) {}

  /** A turn ended: look for the suggestion again from the start of the schedule. */
  onIdle(sessionId: string): void {
    this.cancel(sessionId);
    this.schedule(sessionId, 0);
  }

  /** A turn started: the CLI has dropped its suggestion and taken the composer's text, so drop ours. */
  onWorking(sessionId: string): void {
    this.cancel(sessionId);
    this.deps.publish(sessionId, '');
    this.deps.publishDraft(sessionId, '');
  }

  /**
   * A page asks what the composer holds now, busy or idle, and whether it is on screen at all.
   * Null when the read was skipped, because the last one was less than
   * {@link COMPOSER_READ_NOW_MIN_INTERVAL_MS} ago, or when the pane could not be read.
   */
  readNow(sessionId: string): { composerOnScreen: boolean } | null {
    const now = (this.deps.now ?? Date.now)();
    const last = this.lastReadNow.get(sessionId);
    if (last !== undefined && now - last < COMPOSER_READ_NOW_MIN_INTERVAL_MS) return null;
    this.lastReadNow.set(sessionId, now);
    const frame = this.deps.read(sessionId);
    if (!frame) return null;
    this.publishFrame(sessionId, frame);
    return { composerOnScreen: composerOnScreen(frame.screen, frame.glyph) };
  }

  /**
   * Clear the text typed in the session's composer, for the chat view's Clear button: one Ctrl+C,
   * pressed only when a fresh frame shows typed text in the composer of an idle session (see the
   * file overview). A clear publishes an empty draft at once, then reads the composer again after
   * {@link COMPOSER_CLEAR_CHECK_DELAY_MS} and publishes what it holds.
   */
  clearDraft(sessionId: string): ComposerClearOutcome {
    if (!this.deps.isIdle(sessionId)) return 'busy';
    const now = (this.deps.now ?? Date.now)();
    const last = this.lastClear.get(sessionId);
    if (last !== undefined && now - last < COMPOSER_CLEAR_MIN_INTERVAL_MS) return 'too-soon';
    if (!this.deps.interrupt) return 'unreadable';
    const frame = this.deps.read(sessionId);
    if (!frame) return 'unreadable';
    this.lastReadNow.set(sessionId, now);
    if (!composerOnScreen(frame.screen, frame.glyph)) return 'covered';
    if (!composerDraft(frame.screen, frame.glyph)) {
      this.publishFrame(sessionId, frame);
      return 'empty';
    }
    this.lastClear.set(sessionId, now);
    if (!this.deps.interrupt(sessionId)) return 'unreadable';
    this.deps.publishDraft(sessionId, '');
    const pending = this.clearChecks.get(sessionId);
    if (pending) clearTimeout(pending);
    const timer = setTimeout(() => {
      this.clearChecks.delete(sessionId);
      const after = this.deps.read(sessionId);
      if (after) this.publishFrame(sessionId, after);
    }, COMPOSER_CLEAR_CHECK_DELAY_MS);
    timer.unref?.();
    this.clearChecks.set(sessionId, timer);
    return 'cleared';
  }

  /** The session is gone. */
  forget(sessionId: string): void {
    this.cancel(sessionId);
    this.lastReadNow.delete(sessionId);
    this.lastClear.delete(sessionId);
    const check = this.clearChecks.get(sessionId);
    if (check) clearTimeout(check);
    this.clearChecks.delete(sessionId);
  }

  /** The server is shutting down, so clear every timer. */
  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const timer of this.clearChecks.values()) clearTimeout(timer);
    this.clearChecks.clear();
  }

  private cancel(sessionId: string): void {
    const timer = this.timers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.timers.delete(sessionId);
  }

  private schedule(sessionId: string, step: number): void {
    const delays = this.deps.delaysMs ?? PROMPT_SUGGESTION_READ_DELAYS_MS;
    if (step >= delays.length) return;
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      this.check(sessionId, step);
    }, delays[step]);
    timer.unref?.();
    this.timers.set(sessionId, timer);
  }

  private check(sessionId: string, step: number): void {
    if (!this.deps.isIdle(sessionId)) return;
    if (!this.deps.hasViewers()) {
      this.schedule(sessionId, step + 1);
      return;
    }
    const frame = this.deps.read(sessionId);
    if (!frame) return;
    if (this.publishFrame(sessionId, frame)) return;
    this.schedule(sessionId, step + 1);
  }

  /**
   * Publish what one frame's composer holds. True when the frame settles it: a suggestion, or a
   * draft (which leaves no room for a suggestion). False for an empty or unreadable composer,
   * where a suggestion may still appear.
   */
  private publishFrame(sessionId: string, frame: { screen: string; glyph: string }): boolean {
    const suggestion = composerSuggestion(frame.screen, frame.glyph);
    if (suggestion && !isLaunchPlaceholder(suggestion)) {
      this.deps.publish(sessionId, suggestion);
      this.deps.publishDraft(sessionId, '');
      return true;
    }
    const draft = composerDraft(frame.screen, frame.glyph);
    // A frame without the composer (a dialog in its place, a repaint) says nothing about the text
    // that may still sit in it, so the draft stays as it was.
    if (draft || composerOnScreen(frame.screen, frame.glyph)) this.deps.publishDraft(sessionId, draft ?? '');
    if (draft) {
      this.deps.publish(sessionId, '');
      return true;
    }
    return false;
  }
}
