/**
 * @fileoverview Approvals Inbox routes.
 *
 * The cross-session queue of prompts waiting on a human (see
 * web/approval-inbox.ts, docs/approvals-inbox-plan.md):
 * - `GET  /api/approvals`: pending items, ownership-scoped in multi-user mode,
 *   with a pane-capture staleness sweep (a dialog answered in the terminal is
 *   resolved here rather than re-arming a tab alert on the next page load)
 * - `POST /api/approvals/:id/answer`: answer in place by sending the
 *   corresponding keystrokes to the session (digit / Esc / idle-prompt text,
 *   the Right arrow to the next question of a tabbed dialog, or the free-text option's
 *   digit followed by its text). A dialog that stays on screen after the
 *   answer, such as an AskUserQuestion's next question, gets a new item
 *   (`approvalInbox.followUp`).
 * - `POST /api/approvals/:id/dismiss`: drop the item without keystrokes
 * - `POST /api/approvals/session/:sessionId/viewed`: mark the session's pending
 *   IDLE prompt as seen (tab alert spent, item still pending)
 *
 * Normal authed API surface (NOT the localhost hook-secret bypass). Answering
 * is take-then-write: the item is removed BEFORE keystrokes go out so a
 * double-tap (or the service worker retrying a push action) cannot
 * double-send; a failed write restores the item.
 */

import { FastifyInstance } from 'fastify';
import { ApiErrorCode, createErrorResponse } from '../../types.js';
import { ApprovalAnswerSchema } from '../schemas.js';
import { parseBody, getAuthUser, canAccessOwned, findSessionOrFail } from '../route-helpers.js';
import { approvalInbox, freeTextFieldOpen, type ApprovalItem } from '../approval-inbox.js';
import { hooksAvailableForMode, sessionHookOptions } from '../session-wait-registry.js';
import { getCli } from '../../config/cli-registry/registry.js';
import type { SessionPort } from '../ports/index.js';
import { composerOnScreen } from '../../session-submit-verifier.js';

/**
 * How the free-text answer waits for its field: after the option's digit, the pane is read every
 * FREE_TEXT_POLL_MS until the option holds the selection, for at most FREE_TEXT_OPEN_TIMEOUT_MS.
 * Text typed before the field opens would reach the option list, where a digit in it picks an
 * option and the Enter confirms it.
 */
const FREE_TEXT_POLL_MS = 100;
const FREE_TEXT_OPEN_TIMEOUT_MS = 1000;

type ApprovalAnswer = {
  action: 'approve' | 'deny' | 'option' | 'text' | 'next' | 'back';
  option?: number;
  text?: string;
  seen?: string;
};

/**
 * Keystrokes for an answer, or an error string. Menu answers are a single digit
 * or Esc (dialogs react to the keypress itself, so no Enter is ever sent for
 * them). Free text is allowed only for idle prompts (there IS no dialog; the
 * text lands in the composer and `\r` submits it, per the CLAUDE.md input
 * discipline). `option` digits must match a PARSED option so a blind digit can
 * never be routed at a dialog we could not read.
 */
function keystrokesFor(
  item: ApprovalItem,
  answer: ApprovalAnswer
): { keys: string; then?: string } | { error: string } {
  switch (answer.action) {
    case 'approve':
      if (item.kind === 'idle') return { error: 'Idle prompts take a text answer, not approve/deny' };
      return { keys: '1' };
    case 'deny':
      if (item.kind === 'idle') return { error: 'Idle prompts take a text answer, not approve/deny' };
      return { keys: '\x1b' };
    case 'option': {
      if (item.kind === 'idle') return { error: 'Idle prompts take a text answer, not an option digit' };
      if (answer.option === undefined) return { error: 'action "option" requires the option field' };
      const option = item.options?.find((o) => o.n === answer.option);
      if (!option) {
        return { error: `Option ${answer.option} is not among the parsed dialog options` };
      }
      // Text goes only with the free-text option: its digit opens a field, and the text and
      // Enter fill and confirm it. Any other option acts on the digit alone.
      if (answer.text !== undefined) {
        if (!option.input) return { error: `Option ${answer.option} does not take text` };
        const text = answer.text.replace(/[\r\n]+/g, ' ').trim();
        if (!text) return { error: 'The free-text option needs non-empty text' };
        return { keys: String(answer.option), then: `${text}\r` };
      }
      return { keys: String(answer.option) };
    }
    case 'next':
      // The Right arrow moves a tabbed AskUserQuestion to its next question or its review
      // screen. A dialog without tabs has nowhere to move. Tab moves it too, but writeViaMux
      // trims whitespace, so a lone Tab would send nothing.
      if (!item.tabbed) return { error: 'Only a dialog with question tabs has a next question' };
      return { keys: '\x1b[C' };
    case 'back':
      // The Left arrow moves a tabbed AskUserQuestion back one question, so an answer can be
      // changed. On the first question it has nowhere to go and Claude Code ignores it.
      if (!item.tabbed) return { error: 'Only a dialog with question tabs has a previous question' };
      return { keys: '\x1b[D' };
    case 'text': {
      if (item.kind !== 'idle') return { error: 'Text answers are only valid for idle prompts' };
      const text = (answer.text ?? '').replace(/[\r\n]+/g, ' ').trim();
      if (!text) return { error: 'action "text" requires non-empty text' };
      return { keys: `${text}\r` };
    }
  }
}

/** Read the pane until the free-text option `n` holds the selection, or the timeout passes. */
async function waitForFreeTextField(capture: () => string | null, n: number): Promise<boolean> {
  const deadline = Date.now() + FREE_TEXT_OPEN_TIMEOUT_MS;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, FREE_TEXT_POLL_MS));
    let raw: string | null = null;
    try {
      raw = capture();
    } catch {
      // A capture hiccup reads as "not open yet".
    }
    if (freeTextFieldOpen(raw, n)) return true;
    if (Date.now() >= deadline) return false;
  }
}

export function registerApprovalRoutes(app: FastifyInstance, ctx: SessionPort): void {
  // List pending approvals. Items whose session is gone resolve lazily; items
  // whose session the caller cannot access are filtered (never 403-leaked),
  // matching the session-list scoping policy.
  app.get('/api/approvals', async (req) => {
    const user = getAuthUser(req);
    const approvals = approvalInbox.listPending().filter((item) => {
      const session = ctx.sessions.get(item.sessionId);
      if (!session) {
        approvalInbox.resolveForSession(item.sessionId, 'session_ended');
        return false;
      }
      if (!canAccessOwned(user, session.owner)) return false;
      // Staleness sweep, on the caller's own items only. Claude Code fires no
      // "permission answered" hook, so a dialog answered IN the terminal leaves
      // its item pending until `stop`, and this list is what re-arms tab alerts
      // on every page load: a red "needs you" would come back for a dialog that
      // is long gone. The pane is the truth, so ask it, using the SAME
      // conservative rule the answer path uses (`verifyStillAnswerable`): only
      // an item whose original frame parsed options can be resolved this way, so
      // an unreadable capture keeps the alert rather than dropping it. Resolving
      // here broadcasts `approval:resolved`, so the other devices clear too. A
      // dialog too new to judge is left alone (`sweepForList`).
      return approvalInbox.sweepForList(item.id);
    });
    return { success: true, data: { approvals } };
  });

  app.post<{ Params: { id: string } }>('/api/approvals/:id/answer', async (req) => {
    const answer = parseBody(ApprovalAnswerSchema, req.body);
    const item = approvalInbox.getById(req.params.id);
    if (!item) {
      // Covers unknown, already-answered, superseded and expired ids alike.
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Approval not found or no longer pending');
    }
    // Throws 404 (not 403) for sessions the caller does not own, same
    // no-existence-leak rule as every other session route.
    const session = findSessionOrFail(ctx, item.sessionId, req);
    // Alert-only items: the dialog belongs to a TUI whose keystroke contract Codeman
    // has not measured, so '1'/Esc would be a blind keystroke into a foreign composer.
    // Two sources today: a supervised-hook CLI (DeepSeek Harness), whose item clears on
    // the harness's own working/stop reports, and a dialog read off the screen of a
    // hook-less CLI (codex, web/screen-blocked.ts), which clears when it leaves the
    // screen and was read from text the agent writes, so it must never steer a key.
    // Checked BEFORE the hooks gate below: a codex session has no hooks, and "this mode
    // cannot have pending approvals" would be false about the item the caller holds.
    if (item.answerInTerminal) {
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        `${getCli(session.mode)?.label ?? session.mode} approvals must be answered in the terminal: the dialog belongs to a TUI whose keystrokes Codeman cannot verify.`
      );
    }
    if (!hooksAvailableForMode(session.mode, sessionHookOptions(session))) {
      return createErrorResponse(ApiErrorCode.CONFLICT, 'Session mode cannot have pending approvals');
    }

    // Re-capture the pane before aiming keystrokes at it: if the dialog was
    // answered in the terminal moments ago, the digit would land in whatever
    // now has focus. Conclusive only for items whose frame parsed options.
    if (!approvalInbox.verifyStillAnswerable(item.id)) {
      return createErrorResponse(ApiErrorCode.CONFLICT, 'The dialog is no longer on screen');
    }
    // The re-read above may show the dialog's next question: one answered in the terminal while
    // the client still showed the last. An answer meant for the question the client showed must
    // not land on another.
    if (answer.seen !== undefined && item.question !== undefined && item.question !== answer.seen) {
      return createErrorResponse(ApiErrorCode.CONFLICT, 'The dialog shows another question now');
    }

    const resolved = keystrokesFor(item, answer);
    if ('error' in resolved) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, resolved.error);
    }

    const capture = approvalInbox.captureOf(item.sessionId);
    const taken = approvalInbox.take(item.id);
    if (!taken) {
      return createErrorResponse(ApiErrorCode.CONFLICT, 'Approval was resolved by another actor');
    }
    const written = await session.writeViaMux(resolved.keys);
    if (!written) {
      approvalInbox.restore(taken);
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Session is not accepting input');
    }
    const glyph = getCli(session.mode)?.capabilities.workDetect?.promptGlyph ?? '';
    const isComposer = (frame: string) => composerOnScreen(frame, glyph);
    if (resolved.then) {
      // The digit stays typed either way, so on a failure the dialog is still up: give the item
      // back, and let the caller try again.
      if (!capture || !(await waitForFreeTextField(capture, answer.option!))) {
        approvalInbox.restore(taken);
        return createErrorResponse(ApiErrorCode.CONFLICT, 'The text field did not open');
      }
      if (!(await session.writeViaMux(resolved.then))) {
        approvalInbox.restore(taken);
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Session is not accepting input');
      }
    }
    // Only a tabbed dialog has a next step: a permission prompt or a single question closes on
    // its answer. A session without a tmux pane has no frame to read: its reader falls back to
    // the byte buffer, whose tail can still hold the step just answered.
    if (capture && taken.tabbed && session.muxName) approvalInbox.followUp(taken, capture, isComposer);
    return { success: true, data: { id: item.id, sessionId: item.sessionId, action: answer.action } };
  });

  /**
   * "A human is looking at this session": acknowledge its pending IDLE prompt.
   * The yellow tab alert used to be cleared in the browser's memory only, so
   * `GET /api/approvals` re-armed it on the next reload (a tab you had already
   * checked went yellow again) and the user's other devices never heard about
   * it at all. The item is NOT resolved, only marked seen; the
   * `approval:updated` broadcast is what clears the alert everywhere else.
   *
   * ⚠️ Idle only, by construction (`acknowledge()` defaults to `['idle']`):
   * viewing a permission/question dialog does not answer it, so the red alert
   * must survive being viewed.
   */
  app.post<{ Params: { sessionId: string } }>('/api/approvals/session/:sessionId/viewed', async (req) => {
    const session = findSessionOrFail(ctx, req.params.sessionId, req);
    const item = approvalInbox.acknowledge(session.id);
    return { success: true, data: { sessionId: session.id, acknowledged: item?.id ?? null } };
  });

  app.post<{ Params: { id: string } }>('/api/approvals/:id/dismiss', async (req) => {
    const item = approvalInbox.getById(req.params.id);
    if (!item) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Approval not found or no longer pending');
    }
    findSessionOrFail(ctx, item.sessionId, req);
    approvalInbox.dismiss(item.id);
    return { success: true, data: { id: item.id } };
  });
}
