/**
 * Approvals Inbox store unit tests (src/web/approval-inbox.ts).
 *
 * Pure in-memory registry: no ports, no server. Constructs its own
 * ApprovalInbox instances (never the process singleton) so tests cannot
 * leak state into the route tests that share the module.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ApprovalInbox,
  normalizeCapturedFrame,
  parseDialog,
  parseQuestionStep,
  looksLikeOpenDialog,
  freeTextFieldOpen,
  parseDialogOptions,
  sameQuestion,
  type ApprovalItem,
  type ApprovalResolvedInfo,
} from '../src/web/approval-inbox.js';

const PERMISSION_FRAME = [
  ' Do you want to make this edit to foo.ts?',
  ' ❯ 1. Yes',
  '   2. Yes, allow all edits during this session (shift+tab)',
  '   3. No, and tell Claude what to do differently (esc)',
].join('\n');

const TWO_OPTION_FRAME = [' Trust the files in this folder?', ' ❯ 1. Yes, proceed', '   2. No, exit'].join('\n');

// The live AskUserQuestion shape (measured on Claude Code v2.1.226): a
// description row under every option and a ─ separator before "Chat about this".
const ASK_USER_QUESTION_FRAME = [
  ' ☐ Color',
  ' Which color do you prefer?',
  '❯ 1. Red',
  '     Prefer red',
  '  2. Blue',
  '     Prefer blue',
  '  3. Green',
  '     Prefer green',
  '  4. Type something.',
  '────────────────────────────────────────',
  '  5. Chat about this',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');

// Both frames captured off a live Claude Code v2.1.237 pane. They are the
// discriminator behind the late-hook resolution: a modal dialog BLOCKS the
// turn, so a working line and a dialog cannot coexist. Note the dialog frame
// carries no `esc to interrupt` footer either — the dialog replaces it.
const LIVE_DIALOG_FRAME = [
  '● Bash(sleep 12; echo "slept 12s")',
  '  ⎿  slept 12s',
  '────────────────────────────────────────',
  ' ☐ Proceed',
  '',
  'Proceed?',
  '',
  '❯ 1. Yes',
  '     Go ahead and proceed.',
  '  2. No',
  '     Do not proceed.',
  '  3. Type something.',
  '────────────────────────────────────────',
  '  4. Chat about this',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');

// A single question on Claude Code 2.1.339, which titles it `Ask · <header>` and labels the
// free-text option `Type something else` (measured 2026-12-08).
const ASK_339_FRAME = [
  '────────────────────────────────────────',
  '  Ask · Color',
  '',
  '  Which color do you prefer?',
  '  ❯ 1. Red',
  '       The color red.',
  '    2. Blue',
  '       The color blue.',
  '    3. Type something else',
  '',
  '  ↑/↓ to navigate · Enter to select · Esc to cancel',
].join('\n');

const WORKING_FRAME = [
  '● Bash(sleep 25)',
  '  ⎿  Tip: Use git worktrees to run multiple Claude sessions in parallel.',
  '✢ Clauding… (13s · ↓ 1.4k tokens)',
  '────────────────────────────────────────',
  '❯',
  '────────────────────────────────────────',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← for agents',
].join('\n');

function collect(inbox: ApprovalInbox) {
  const pending: ApprovalItem[] = [];
  const updated: ApprovalItem[] = [];
  const resolved: ApprovalResolvedInfo[] = [];
  inbox.onPending = (i) => pending.push(i);
  inbox.onUpdated = (i) => updated.push(i);
  inbox.onResolved = (i) => resolved.push(i);
  return { pending, updated, resolved };
}

describe('parseDialogOptions', () => {
  it('parses a 3-option permission dialog with the ❯ cursor', () => {
    const options = parseDialogOptions(PERMISSION_FRAME);
    expect(options).toEqual([
      { n: 1, label: 'Yes' },
      { n: 2, label: 'Yes, allow all edits during this session (shift+tab)' },
      { n: 3, label: 'No, and tell Claude what to do differently (esc)' },
    ]);
  });

  it('parses a 2-option dialog', () => {
    expect(parseDialogOptions(TWO_OPTION_FRAME)).toHaveLength(2);
  });

  it('returns undefined when nothing parses', () => {
    expect(parseDialogOptions('just some terminal output\nwith no menu')).toBeUndefined();
    expect(parseDialogOptions(undefined)).toBeUndefined();
    // A single numbered line is not a dialog.
    expect(parseDialogOptions('1. lonely item')).toBeUndefined();
  });

  it('requires consecutive numbering from 1', () => {
    expect(parseDialogOptions('2. Yes\n3. No')).toBeUndefined();
  });

  it('takes the LAST complete block in the frame (dialogs render at the bottom)', () => {
    const frame = ['1. old option', '2. old option two', 'some output in between', TWO_OPTION_FRAME].join('\n');
    const options = parseDialogOptions(frame);
    expect(options?.[0].label).toBe('Yes, proceed');
  });

  it('caps option labels at 300 chars', () => {
    const long = 'x'.repeat(500);
    const options = parseDialogOptions(`1. ${long}\n2. No`);
    expect(options?.[0].label).toHaveLength(300);
  });

  it('parses the AskUserQuestion shape (descriptions between options, separator before the last)', () => {
    const options = parseDialogOptions(ASK_USER_QUESTION_FRAME);
    expect(options?.map((o) => o.label)).toEqual(['Red', 'Blue', 'Green', 'Type something.', 'Chat about this']);
  });

  it('a gap of more than 3 lines ends the option block', () => {
    const frame = ['1. Yes', '2. No', 'a', 'b', 'c', 'd', 'unrelated 3. text'].join('\n');
    const options = parseDialogOptions(frame);
    expect(options).toHaveLength(2);
  });
});

describe('normalizeCapturedFrame', () => {
  it('strips ANSI, right-trims, and drops trailing blank lines', () => {
    const raw = '\x1b[31mred\x1b[0m   \nline2\n\n\n';
    expect(normalizeCapturedFrame(raw)).toBe('red\nline2');
  });

  it('keeps only the last 60 lines', () => {
    const raw = Array.from({ length: 80 }, (_, i) => `line${i}`).join('\n');
    const out = normalizeCapturedFrame(raw)!;
    expect(out.split('\n')).toHaveLength(60);
    expect(out.startsWith('line20')).toBe(true);
  });

  it('returns undefined for empty/null captures', () => {
    expect(normalizeCapturedFrame(null)).toBeUndefined();
    expect(normalizeCapturedFrame('\n\n')).toBeUndefined();
  });

  it('converts absolute row repaints (formatPaneSnapshot frames) into lines', () => {
    // The visible tmux capture carries NO newlines; every row is painted at
    // `ESC[<row>;1H`. Measured against a live dialog frame.
    const raw = '\x1b[12;1H Which color do you prefer?\x1b[13;1H❯ 1. Red\x1b[14;1H     Prefer red\x1b[15;1H  2. Blue';
    const out = normalizeCapturedFrame(raw)!;
    expect(out.split('\n')).toEqual([' Which color do you prefer?', '❯ 1. Red', '     Prefer red', '  2. Blue']);
    expect(parseDialogOptions(out)).toEqual([
      { n: 1, label: 'Red' },
      { n: 2, label: 'Blue' },
    ]);
  });

  it('turns mid-row cursor jumps into spaces instead of gluing words', () => {
    const out = normalizeCapturedFrame('\x1b[5;1Hstatus:\x1b[5;20Hready');
    expect(out).toBe('status: ready');
  });
});

describe('ApprovalInbox', () => {
  let inbox: ApprovalInbox;

  beforeEach(() => {
    vi.useFakeTimers();
    inbox = new ApprovalInbox();
  });

  afterEach(() => {
    inbox.stop();
    vi.useRealTimers();
  });

  describe('followUp (the next step of a tabbed dialog)', () => {
    const answered = () => {
      const item = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission' });
      item.tabbed = true;
      return item;
    };

    it('reads once more when the first read finds the next step not painted yet', () => {
      const item = answered();
      inbox.take(item.id);
      const frames = ['● Working on it', LIVE_DIALOG_FRAME];
      const capture = vi.fn(() => frames[Math.min(capture.mock.calls.length - 1, 1)]);
      inbox.followUp(item, capture, () => false);
      vi.advanceTimersByTime(700);
      expect(inbox.getForSession('s1')).toBeUndefined();
      vi.advanceTimersByTime(1400);
      expect(inbox.getForSession('s1')?.question).toBe('Proceed?');
    });

    it("opens nothing for a numbered list in Claude's answer", () => {
      const item = answered();
      inbox.take(item.id);
      inbox.followUp(
        item,
        () => ['Two ways:', '1. Rebase', '2. Merge'].join('\n'),
        () => false
      );
      vi.advanceTimersByTime(3000);
      expect(inbox.getForSession('s1')).toBeUndefined();
    });

    it('opens an item again for an untabbed question its answer left on screen', () => {
      // The free-text option's digit alone only moves the selection, so the question stays up.
      const moved = ASK_339_FRAME.replace('❯ 1. Red', '  1. Red').replace('  3. Type', '❯ 3. Type');
      const item = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission', capture: () => moved });
      inbox.take(item.id);
      inbox.followUp(
        item,
        () => moved,
        () => false
      );
      vi.advanceTimersByTime(700);
      expect(inbox.getForSession('s1')?.question).toBe('Which color do you prefer?');
    });

    it('opens none for another untabbed dialog, which gets its own hook', () => {
      const item = inbox.notePrompt({
        sessionId: 's1',
        sessionName: 'w1',
        kind: 'permission',
        capture: () => ASK_339_FRAME,
      });
      inbox.take(item.id);
      inbox.followUp(
        item,
        () => LIVE_DIALOG_FRAME,
        () => false
      );
      vi.advanceTimersByTime(3000);
      expect(inbox.getForSession('s1')).toBeUndefined();
    });
  });

  describe('noteDialogOnScreen (a dialog left open across a restart)', () => {
    const note = (frame: string, isComposer = () => false) =>
      inbox.noteDialogOnScreen({ sessionId: 's1', sessionName: 'w1', capture: () => frame, isComposer });

    it('opens an item for a dialog on screen', () => {
      const { pending } = collect(inbox);
      const item = note(LIVE_DIALOG_FRAME);
      expect(item?.kind).toBe('permission');
      expect(item?.question).toBe('Proceed?');
      expect(item?.options?.map((o) => o.label)).toEqual(['Yes', 'No', 'Type something.', 'Chat about this']);
      expect(pending).toHaveLength(1);
    });

    it("opens none for a numbered list in Claude's answer", () => {
      const answer = ['Two ways:', '1. Rebase', '2. Merge', '', '❯ ', '? for shortcuts'].join('\n');
      expect(note(answer)).toBeUndefined();
      // Even with a selection mark, a frame without the dialog footer is no dialog.
      expect(note(['❯ 1. Rebase', '  2. Merge'].join('\n'))).toBeUndefined();
      expect(note(LIVE_DIALOG_FRAME, () => true)).toBeUndefined();
      expect(inbox.listPending()).toHaveLength(0);
    });

    it('opens none while Claude works, or when the session has an item already', () => {
      expect(note(WORKING_FRAME)).toBeUndefined();
      const first = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission' });
      expect(note(LIVE_DIALOG_FRAME)).toBeUndefined();
      expect(inbox.getForSession('s1')?.id).toBe(first.id);
    });
  });

  it('notePrompt creates a pending item with parsed options and emits onPending', () => {
    const { pending } = collect(inbox);
    const item = inbox.notePrompt({
      sessionId: 's1',
      sessionName: 'w1-case',
      kind: 'permission',
      toolName: 'Edit',
      capture: () => PERMISSION_FRAME,
    });
    expect(item.options).toHaveLength(3);
    expect(item.context).toContain('Do you want to make this edit');
    expect(pending).toHaveLength(1);
    expect(inbox.listPending()).toHaveLength(1);
    expect(inbox.getById(item.id)?.id).toBe(item.id);
    expect(inbox.getForSession('s1')?.id).toBe(item.id);
  });

  it('a new prompt supersedes the session previous item', () => {
    const { resolved } = collect(inbox);
    const first = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission' });
    const second = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'question' });
    expect(inbox.listPending()).toHaveLength(1);
    expect(inbox.getById(first.id)).toBeUndefined();
    expect(inbox.getById(second.id)).toBeDefined();
    expect(resolved).toEqual([expect.objectContaining({ id: first.id, resolution: 'superseded' })]);
  });

  it('idle prompts never get digit options', () => {
    const item = inbox.notePrompt({
      sessionId: 's1',
      sessionName: 'w1',
      kind: 'idle',
      capture: () => PERMISSION_FRAME,
    });
    expect(item.options).toBeUndefined();
    expect(item.context).toBeDefined();
  });

  it('resolveForSession with a kinds filter skips other kinds (working-flap guard)', () => {
    const { resolved } = collect(inbox);
    inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission' });
    inbox.resolveForSession('s1', 'resolved_in_terminal', ['idle']);
    expect(inbox.listPending()).toHaveLength(1);

    inbox.notePrompt({ sessionId: 's2', sessionName: 'w2', kind: 'idle' });
    inbox.resolveForSession('s2', 'resolved_in_terminal', ['idle']);
    expect(inbox.getForSession('s2')).toBeUndefined();
    expect(resolved.filter((r) => r.resolution === 'resolved_in_terminal')).toHaveLength(1);
  });

  it('take removes as answered; restore re-inserts unless superseded', () => {
    const { resolved } = collect(inbox);
    const item = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission' });
    const taken = inbox.take(item.id)!;
    expect(taken.id).toBe(item.id);
    expect(inbox.take(item.id)).toBeUndefined();
    expect(resolved.at(-1)).toMatchObject({ id: item.id, resolution: 'answered' });

    inbox.restore(taken);
    expect(inbox.getById(item.id)).toBeDefined();

    // A newer prompt wins over a restore.
    const taken2 = inbox.take(item.id)!;
    const newer = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'question' });
    inbox.restore(taken2);
    expect(inbox.getForSession('s1')?.id).toBe(newer.id);
  });

  it('acknowledge marks an idle item seen without resolving it, and emits onUpdated once', () => {
    const { updated, resolved } = collect(inbox);
    const item = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'idle' });
    const acked = inbox.acknowledge('s1');
    expect(acked?.id).toBe(item.id);
    expect(acked?.acknowledgedAt).toBeGreaterThan(0);
    // Still pending and still answerable: the human looked, they did not answer.
    expect(inbox.getById(item.id)?.acknowledgedAt).toBeGreaterThan(0);
    expect(inbox.listPending()).toHaveLength(1);
    expect(resolved).toHaveLength(0);
    expect(updated).toEqual([expect.objectContaining({ id: item.id })]);
    // Idempotent: a second view does not re-broadcast.
    expect(inbox.acknowledge('s1')).toBeUndefined();
    expect(updated).toHaveLength(1);
  });

  it('acknowledge never touches a permission/question item (viewing is not answering)', () => {
    const { updated } = collect(inbox);
    const permission = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission' });
    expect(inbox.acknowledge('s1')).toBeUndefined();
    expect(inbox.getById(permission.id)?.acknowledgedAt).toBeUndefined();

    const question = inbox.notePrompt({ sessionId: 's2', sessionName: 'w2', kind: 'question' });
    expect(inbox.acknowledge('s2')).toBeUndefined();
    expect(inbox.getById(question.id)?.acknowledgedAt).toBeUndefined();
    expect(updated).toHaveLength(0);

    expect(inbox.acknowledge('nope')).toBeUndefined();
  });

  it('a new prompt after an acknowledgement arms the alert again', () => {
    inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'idle' });
    inbox.acknowledge('s1');
    const next = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'idle' });
    expect(next.acknowledgedAt).toBeUndefined();
    expect(inbox.getForSession('s1')?.acknowledgedAt).toBeUndefined();
  });

  it('dismiss removes without answering', () => {
    const { resolved } = collect(inbox);
    const item = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'question' });
    expect(inbox.dismiss(item.id)).toBe(true);
    expect(inbox.dismiss(item.id)).toBe(false);
    expect(resolved.at(-1)).toMatchObject({ resolution: 'dismissed' });
  });

  it('items expire after the TTL on read', () => {
    const { resolved } = collect(inbox);
    inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission' });
    vi.advanceTimersByTime(13 * 60 * 60 * 1000);
    expect(inbox.listPending()).toHaveLength(0);
    expect(resolved.at(-1)).toMatchObject({ resolution: 'expired' });
  });

  it('re-captures once after a short delay and emits onUpdated', () => {
    const { updated } = collect(inbox);
    let frame = 'still painting...';
    const item = inbox.notePrompt({
      sessionId: 's1',
      sessionName: 'w1',
      kind: 'permission',
      capture: () => frame,
    });
    expect(item.options).toBeUndefined();
    frame = PERMISSION_FRAME;
    vi.advanceTimersByTime(700);
    expect(updated).toHaveLength(1);
    expect(inbox.getById(item.id)?.options).toHaveLength(3);
  });

  it('the delayed re-capture never touches a superseded item', () => {
    let frame = 'first';
    const first = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission', capture: () => frame });
    const second = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'question', capture: () => frame });
    frame = PERMISSION_FRAME;
    const { updated } = collect(inbox);
    vi.advanceTimersByTime(700);
    expect(updated.every((i) => i.id !== first.id)).toBe(true);
    expect(inbox.getById(second.id)).toBeDefined();
  });

  describe('a session watching its own background work', () => {
    it('opens its idle prompt already acknowledged, and says why', () => {
      const item = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'idle', watching: '1 monitor' });
      expect(item.acknowledgedAt).toBe(item.createdAt);
      expect(item.acknowledgedReason).toBe('watching 1 monitor');
    });

    it('keeps the prompt pending and answerable: only its alert is spent', () => {
      // Acknowledging rather than skipping creation is what makes a wrong label cheap.
      // The prompt is real either way, and this way it is still in the drawer, still
      // answerable and still Read My Mind context.
      const item = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'idle', watching: '2 shells' });
      expect(inbox.listPending().map((i) => i.id)).toEqual([item.id]);
      expect(inbox.getForSession('s1')?.id).toBe(item.id);
      expect(inbox.verifyStillAnswerable(item.id)).toBe(true);
    });

    it('never pre-acknowledges a dialog that blocks the agent', () => {
      // A permission or question dialog blocks the turn whatever else the agent started,
      // so watching says nothing about whether a human is needed.
      for (const kind of ['permission', 'question'] as const) {
        const item = inbox.notePrompt({ sessionId: `s-${kind}`, sessionName: 'w1', kind, watching: '1 monitor' });
        expect(item.acknowledgedAt).toBeUndefined();
        expect(item.acknowledgedReason).toBeUndefined();
      }
    });

    it('leaves an ordinary idle prompt alone', () => {
      for (const watching of [undefined, null, '']) {
        const item = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'idle', watching });
        expect(item.acknowledgedAt).toBeUndefined();
      }
    });

    it('re-arms by itself once the background work is over', () => {
      // The next prompt supersedes this one and is built fresh, so nothing has to
      // remember to clear the flag when the monitor ends.
      const watched = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'idle', watching: '1 monitor' });
      expect(watched.acknowledgedAt).toBeDefined();
      const after = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'idle' });
      expect(after.id).not.toBe(watched.id);
      expect(after.acknowledgedAt).toBeUndefined();
      expect(after.acknowledgedReason).toBeUndefined();
    });

    it('cannot be acknowledged a second time by a human opening the session', () => {
      const item = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'idle', watching: '1 monitor' });
      expect(inbox.acknowledge('s1')).toBeUndefined();
      expect(inbox.getById(item.id)?.acknowledgedReason).toBe('watching 1 monitor');
    });
  });

  describe('verifyStillAnswerable', () => {
    it('resolves the item and refuses when a parsed dialog left the screen', () => {
      const { resolved } = collect(inbox);
      let frame = PERMISSION_FRAME;
      const item = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission', capture: () => frame });
      expect(item.options).toHaveLength(3);
      frame = 'the dialog is gone, claude is typing';
      expect(inbox.verifyStillAnswerable(item.id)).toBe(false);
      expect(inbox.getById(item.id)).toBeUndefined();
      expect(resolved.at(-1)).toMatchObject({ id: item.id, resolution: 'resolved_in_terminal' });
    });

    it('refreshes context/options when the dialog is still up', () => {
      let frame = PERMISSION_FRAME;
      const item = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission', capture: () => frame });
      frame = TWO_OPTION_FRAME;
      expect(inbox.verifyStillAnswerable(item.id)).toBe(true);
      expect(inbox.getById(item.id)?.options).toHaveLength(2);
    });

    it('tells clients when the refreshed dialog differs, and only then', () => {
      const { updated } = collect(inbox);
      let frame = PERMISSION_FRAME;
      const item = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission', capture: () => frame });
      expect(inbox.verifyStillAnswerable(item.id)).toBe(true);
      expect(updated).toHaveLength(0);
      frame = TWO_OPTION_FRAME;
      expect(inbox.verifyStillAnswerable(item.id)).toBe(true);
      expect(updated.map((i) => i.options?.length)).toEqual([2]);
    });

    it('is inconclusive (allows) for items that never parsed options', () => {
      const item = inbox.notePrompt({
        sessionId: 's1',
        sessionName: 'w1',
        kind: 'permission',
        capture: () => 'unparseable dialog',
      });
      expect(item.options).toBeUndefined();
      expect(inbox.verifyStillAnswerable(item.id)).toBe(true);
    });

    it('is true for unknown ids only as false (missing item refuses)', () => {
      expect(inbox.verifyStillAnswerable('nope:1')).toBe(false);
    });
  });

  describe('answered-in-the-terminal staleness', () => {
    // Claude Code delays the Notification hook behind the dialog (measured 6s
    // on v2.1.237, documented up to ~30s), so the 600ms re-capture routinely
    // lands on a frame the user has ALREADY answered. Erasing `options` there
    // made the item permanently unsweepable, because a missing `options` is how
    // "we never could read this dialog" is expressed, and such items stay
    // answerable on purpose. The red tab alert then survived every
    // `GET /api/approvals` and every reload, clearing only on `stop`.
    it('a re-capture taken after the answer does not erase parsed options', () => {
      const { updated } = collect(inbox);
      let frame = ASK_USER_QUESTION_FRAME;
      const item = inbox.notePrompt({
        sessionId: 's1',
        sessionName: 'w1',
        kind: 'permission',
        capture: () => frame,
      });
      expect(item.options).toHaveLength(5);

      // Answered in the terminal before the re-capture fires.
      frame = "● User answered Claude's questions:\n  ⎿  · Which color do you prefer? → Red\n\n✶ Cooking… (6s)";
      vi.advanceTimersByTime(600);

      expect(updated).toHaveLength(1);
      expect(inbox.getById(item.id)?.context).toContain('User answered');
      expect(inbox.getById(item.id)?.options).toHaveLength(5);
      // ...which keeps the staleness check conclusive instead of inconclusive.
      expect(inbox.verifyStillAnswerable(item.id)).toBe(false);
      expect(inbox.getById(item.id)).toBeUndefined();
    });

    it('resolveIfDialogGone resolves a dialog answered in the terminal', () => {
      const { resolved } = collect(inbox);
      let frame = PERMISSION_FRAME;
      const item = inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission', capture: () => frame });
      frame = 'the dialog is gone, claude is typing';

      inbox.resolveIfDialogGone('s1');

      expect(inbox.getById(item.id)).toBeUndefined();
      expect(resolved.at(-1)).toMatchObject({ id: item.id, resolution: 'resolved_in_terminal' });
    });

    it('resolveIfDialogGone keeps a dialog that is still on screen', () => {
      const item = inbox.notePrompt({
        sessionId: 's1',
        sessionName: 'w1',
        kind: 'permission',
        capture: () => PERMISSION_FRAME,
      });
      inbox.resolveIfDialogGone('s1');
      expect(inbox.getById(item.id)).toBeDefined();
    });

    it('resolveIfDialogGone never touches an idle item (that is the working signal job)', () => {
      const item = inbox.notePrompt({
        sessionId: 's1',
        sessionName: 'w1',
        kind: 'idle',
        capture: () => 'composer is empty',
      });
      inbox.resolveIfDialogGone('s1');
      expect(inbox.getById(item.id)).toBeDefined();
    });

    // The late-hook hole: Claude Code fires the Notification behind the dialog,
    // so a prompt answered before the hook lands produces an item whose FIRST
    // capture already has no dialog in it. Nothing ever parsed, so "options
    // vanished" can never fire, and `stop` had already gone by too — the red
    // alert then survived reloads until the 12h TTL.
    it('resolves an item that never parsed options once the pane is visibly working', () => {
      const { resolved } = collect(inbox);
      const item = inbox.notePrompt({
        sessionId: 's1',
        sessionName: 'w1',
        kind: 'permission',
        capture: () => WORKING_FRAME,
      });
      expect(item.options).toBeUndefined();

      expect(inbox.verifyStillAnswerable(item.id)).toBe(false);
      expect(inbox.getById(item.id)).toBeUndefined();
      expect(resolved.at(-1)).toMatchObject({ id: item.id, resolution: 'resolved_in_terminal' });
    });

    it('keeps an unreadable dialog answerable when the pane is NOT visibly working', () => {
      // The conservative rule this fix must not loosen: no options and no proof
      // the turn is running means "we cannot read it", not "it is gone".
      const item = inbox.notePrompt({
        sessionId: 's1',
        sessionName: 'w1',
        kind: 'permission',
        capture: () => 'some dialog shape we cannot parse',
      });
      expect(item.options).toBeUndefined();
      expect(inbox.verifyStillAnswerable(item.id)).toBe(true);
      expect(inbox.getById(item.id)).toBeDefined();
    });

    it('a real live-dialog frame carries no working line, so it is never false-resolved', () => {
      const item = inbox.notePrompt({
        sessionId: 's1',
        sessionName: 'w1',
        kind: 'permission',
        capture: () => LIVE_DIALOG_FRAME,
      });
      expect(item.options).toHaveLength(4);
      expect(inbox.verifyStillAnswerable(item.id)).toBe(true);
      expect(inbox.getById(item.id)).toBeDefined();
    });

    it('resolveIfDialogGone clears a late-hook item on the next working signal', () => {
      const item = inbox.notePrompt({
        sessionId: 's1',
        sessionName: 'w1',
        kind: 'permission',
        capture: () => WORKING_FRAME,
      });
      inbox.resolveIfDialogGone('s1');
      expect(inbox.getById(item.id)).toBeUndefined();
    });

    it('the delayed staleness pass resolves a late-hook item with no working signal needed', () => {
      const { resolved } = collect(inbox);
      const item = inbox.notePrompt({
        sessionId: 's1',
        sessionName: 'w1',
        kind: 'permission',
        capture: () => WORKING_FRAME,
      });
      expect(item.options).toBeUndefined();

      vi.advanceTimersByTime(600); // re-capture: enrichment only, never resolves
      expect(inbox.getById(item.id)).toBeDefined();

      vi.advanceTimersByTime(2400); // the delayed staleness pass
      expect(inbox.getById(item.id)).toBeUndefined();
      expect(resolved.at(-1)).toMatchObject({ id: item.id, resolution: 'resolved_in_terminal' });
    });

    it('a dialog Ink paints late is NOT resolved by the delayed pass', () => {
      // The paint race the re-capture exists for: the hook can beat Ink to the
      // screen. Resolving inside that window would clear the alert for a dialog
      // that was about to appear, so the frame is what decides, every time.
      let frame = WORKING_FRAME;
      const item = inbox.notePrompt({
        sessionId: 's1',
        sessionName: 'w1',
        kind: 'permission',
        capture: () => frame,
      });
      frame = LIVE_DIALOG_FRAME; // Ink finishes painting

      vi.advanceTimersByTime(600);
      expect(inbox.getById(item.id)?.options).toHaveLength(4);
      vi.advanceTimersByTime(2400);
      expect(inbox.getById(item.id)).toBeDefined();
    });

    it('resolving cancels both pending timers', () => {
      const { updated } = collect(inbox);
      const item = inbox.notePrompt({
        sessionId: 's1',
        sessionName: 'w1',
        kind: 'permission',
        capture: () => PERMISSION_FRAME,
      });
      inbox.dismiss(item.id);
      vi.advanceTimersByTime(5000);
      expect(updated).toHaveLength(0);
      expect(inbox.listPending()).toHaveLength(0);
    });

    it('resolveIfDialogGone is a no-op for a session with nothing pending', () => {
      const { resolved } = collect(inbox);
      expect(() => inbox.resolveIfDialogGone('nobody')).not.toThrow();
      expect(resolved).toHaveLength(0);
    });
  });

  it('stop() clears items and silences events', () => {
    const { resolved } = collect(inbox);
    inbox.notePrompt({ sessionId: 's1', sessionName: 'w1', kind: 'permission' });
    inbox.stop();
    expect(inbox.listPending()).toHaveLength(0);
    expect(resolved).toHaveLength(0);
  });
});

describe('parseDialog in a narrow pane', () => {
  // Claude Code 2.1.337 at 70 columns: option 1's label wraps onto a second row indented like
  // its description, and the description takes four more rows. Colours as drawn: the selected
  // label in 153, the numbers and descriptions in 246, an unselected label in the default.
  const grey = (text: string) => `\x1b[38;5;246m${text}\x1b[39m`;
  const ROWS = [
    ' ☐ Plan',
    'Which deployment plan should we follow for the next release?',
    `\x1b[38;5;153m❯\x1b[39m ${grey('1.')} \x1b[38;5;153mCommit everything now and push the branch to the fork, then open`,
    '\x1b[39m     \x1b[38;5;153ma draft pull request for review\x1b[39m',
    `     ${grey('This option commits all the uncommitted work on the branch, ')}`,
    `     ${grey('pushes it to the fork on GitHub, and opens a draft pull request ')}`,
    `     ${grey('so the maintainer can look at it before it is marked ready for ')}`,
    `     ${grey('review.')}`,
    `  ${grey('2.')} Wait`,
    `     ${grey('Keep the branch uncommitted while you try the card in daily use ')}`,
    `     ${grey('for a few more days, then decide.')}`,
    `  ${grey('3.')} Type something.`,
    '─'.repeat(70),
    `  ${grey('4.')} Chat about this`,
    'Enter to select · ↑/↓ to navigate · Esc to cancel',
  ];
  const raw = ROWS.join('\n');

  it('keeps a wrapped label whole and every description row', () => {
    const dialog = parseDialog(normalizeCapturedFrame(raw), raw)!;
    expect(dialog.options.map((o) => o.n)).toEqual([1, 2, 3, 4]);
    expect(dialog.options[0]).toEqual({
      n: 1,
      label: 'Commit everything now and push the branch to the fork, then open a draft pull request for review',
      description:
        'This option commits all the uncommitted work on the branch, pushes it to the fork on GitHub, and opens a draft pull request so the maintainer can look at it before it is marked ready for review.',
    });
    expect(dialog.options[1].description).toBe(
      'Keep the branch uncommitted while you try the card in daily use for a few more days, then decide.'
    );
  });

  it('still finds every option in a plain frame, with the wrapped rows as description', () => {
    const dialog = parseDialog(normalizeCapturedFrame(raw))!;
    expect(dialog.options.map((o) => o.label)).toEqual([
      'Commit everything now and push the branch to the fork, then open',
      'Wait',
      'Type something.',
      'Chat about this',
    ]);
    expect(dialog.options[0].description?.startsWith('a draft pull request for review This option')).toBe(true);
  });

  it("reads Claude's note right above the dialog, without Claude Code's summary tag", () => {
    const frame = [
      "● Answered Claude's questions:",
      '  ⎿  · Which way? → Why not the first?',
      '● I recommend failing the write, since every backend then',
      '  agrees. The audit service already rejects such ranges. · summary',
      '─'.repeat(40),
      ' ☐ Bad ranges',
      'How should docdb treat it?',
      '❯ 1. Fail the write',
      '  2. Never match it',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ];
    expect(parseDialog(frame.join('\n'))!.preface).toBe(
      'I recommend failing the write, since every backend then agrees. The audit service already rejects such ranges.'
    );
    // A tool call or Claude Code's record of the answers is no note.
    const tool = ['● Bash(go test ./...)', '  ⎿  ok', ...frame.slice(4)];
    expect(parseDialog(tool.join('\n'))!.preface).toBeUndefined();
    expect(parseDialog(frame.slice(0, 2).concat(frame.slice(4)).join('\n'))!.preface).toBeUndefined();
  });

  it("drops the bar Claude Code draws in front of a question's lines", () => {
    const frame = [
      '│ Should the chat view hide the line',
      '│ when Esc closes a dialog?',
      '',
      '❯ 1. Hide it',
      '  2. Leave it',
    ];
    expect(parseDialog(frame.join('\n'))!.question).toBe(
      'Should the chat view hide the line\nwhen Esc closes a dialog?'
    );
  });
});

describe('looksLikeOpenDialog and freeTextFieldOpen', () => {
  it("takes a dialog's footer, or the review screen's arrow tab row, as a dialog", () => {
    expect(looksLikeOpenDialog(LIVE_DIALOG_FRAME)).toBe(true);
    // Measured on 2.1.337: the review screen draws no footer.
    const review = ['←  ☒ Color  ☒ Size  ✔ Submit  →', 'Review your answers', '❯ 1. Submit answers', '  2. Cancel'];
    expect(looksLikeOpenDialog(review.join('\n'))).toBe(true);
    expect(looksLikeOpenDialog(['❯ 1. Rebase', '  2. Merge'].join('\n'))).toBe(false);
    expect(looksLikeOpenDialog(['1. Rebase', '2. Merge', 'Esc to cancel'].join('\n'))).toBe(false);
  });

  it('sees the free-text field open once its option holds the selection', () => {
    expect(freeTextFieldOpen(LIVE_DIALOG_FRAME, 3)).toBe(false);
    const open = LIVE_DIALOG_FRAME.replace('❯ 1. Yes', '  1. Yes').replace('  3. Type', '❯ 3. Type');
    expect(freeTextFieldOpen(open, 3)).toBe(true);
    expect(freeTextFieldOpen(null, 3)).toBe(false);
  });
});

describe('parseQuestionStep', () => {
  // The tab row as Claude Code 2.1.337 draws it: the current tab has a background colour.
  const row = (current: number) => {
    const tabs = ['☐ Color', '☐ Size', '☐ Shape', '✔ Submit'];
    const drawn = tabs.map((tab, i) =>
      i === current ? `\x1b[38;5;16m\x1b[48;5;153m ${tab} \x1b[39m\x1b[49m` : ` ${tab} `
    );
    return `\x1b[1;1H\x1b[38;5;246m← ${drawn.join('')} →\x1b[2;1H  Which color?`;
  };

  it('reads the highlighted question and the question count', () => {
    expect(parseQuestionStep(row(0))).toEqual({ index: 1, total: 3 });
    expect(parseQuestionStep(row(2))).toEqual({ index: 3, total: 3 });
  });

  it('puts the review screen after the last question', () => {
    expect(parseQuestionStep(row(3))).toEqual({ index: 4, total: 3 });
  });

  it('reads nothing from a plain frame or a frame without tabs', () => {
    expect(parseQuestionStep('←  ☐ Color  ☐ Size  ✔ Submit  →')).toBeUndefined();
    expect(parseQuestionStep('\x1b[48;5;153m ❯ 1. Yes\x1b[49m')).toBeUndefined();
    expect(parseQuestionStep(null)).toBeUndefined();
  });
});

describe('Claude Code 2.1.339 question tabs', () => {
  let shared: ApprovalInbox | undefined;
  const inbox339 = () => (shared ??= new ApprovalInbox());
  afterEach(() => {
    shared?.stop();
    shared = undefined;
  });
  // Rows captured with `capture-pane -e` on 2.1.339 (2026-12-08): a bold `Ask`, the tabs set
  // apart by spaces, a `✔` after each answered one, and the current tab in reverse video.
  const tabRow = (row: string) =>
    [
      '────────────────────────────────────────',
      row,
      '',
      '  Which size do you prefer?',
      '  ❯ 1. Small',
      '    2. Large',
      '    3. Type something else',
      '',
      '  ↑/↓ to navigate · ←/→ to switch · Enter to select · Esc to cancel',
    ].join('\n');
  const FIRST = '  \x1b[1mAsk\x1b[0m\x1b[39m\x1b[49m \x1b[1;7m Color \x1b[0m\x1b[39m\x1b[49m  Size   Submit';
  const SECOND = '  \x1b[1mAsk\x1b[0m\x1b[39m\x1b[49m  Color ✔  \x1b[1;7m Size \x1b[0m\x1b[39m\x1b[49m  Submit';
  const REVIEW = '  \x1b[1mAsk\x1b[0m\x1b[39m\x1b[49m  Color ✔   Size ✔  \x1b[1;7m Submit \x1b[0m\x1b[39m\x1b[49m';

  it('reads the tab row as tabs, and the highlighted tab as the step', () => {
    expect(parseQuestionStep(tabRow(FIRST))).toEqual({ index: 1, total: 2 });
    expect(parseQuestionStep(tabRow(SECOND))).toEqual({ index: 2, total: 2 });
    expect(parseQuestionStep(tabRow(REVIEW))).toEqual({ index: 3, total: 2 });
    const frame = tabRow(SECOND);
    expect(parseDialog(normalizeCapturedFrame(frame), frame)).toMatchObject({
      question: 'Which size do you prefer?',
      tabbed: true,
    });
  });

  it('marks the open free-text field by its footer, though its row shows the typed text', () => {
    const open = ASK_339_FRAME.replace('  ❯ 1. Red', '    1. Red')
      .replace('    3. Type something else', '  ❯ 3. abc')
      .replace('Enter to select', 'Enter to submit · ctrl+g to edit in VS Code');
    expect(parseDialog(open)?.options.map((o) => o.input)).toEqual([undefined, undefined, true]);
    expect(freeTextFieldOpen(open, 3)).toBe(true);
  });

  it('keeps the free-text mark on a row whose label became typed text', () => {
    let frame = ASK_339_FRAME;
    const item = inbox339().notePrompt({
      sessionId: 's1',
      sessionName: 'w1',
      kind: 'permission',
      capture: () => frame,
    });
    frame = ASK_339_FRAME.replace('Type something else', 'abc');
    expect(inbox339().verifyStillAnswerable(item.id)).toBe(true);
    expect(item.options?.find((o) => o.n === 3)).toMatchObject({ label: 'abc', input: true });
  });

  it("keeps a single question's `Ask · <header>` out of its text, untabbed", () => {
    expect(parseDialog(ASK_339_FRAME)).toMatchObject({ question: 'Which color do you prefer?', tabbed: false });
  });
});

describe('parseDialog: what a question card needs', () => {
  it("reads Claude Code 2.1.339's `Type something else` as the free-text option", () => {
    expect(parseDialog(ASK_339_FRAME)?.options).toEqual([
      { n: 1, label: 'Red', description: 'The color red.' },
      { n: 2, label: 'Blue', description: 'The color blue.' },
      { n: 3, label: 'Type something else', input: true },
    ]);
  });

  it('keeps a long question whole, and joins the rows Claude Code wrapped', () => {
    // Claude Code 2.1.348 draws a long AskUserQuestion behind a `│` bar, wrapped to the pane: in
    // a 60-column pane its text runs from column 4 to column 58 at most.
    const paragraphs = [
      'Today, every switch to another revision of a document puts the reader back at the top of the page.',
      `"${"A switch to another revision keeps the reader's place. ".repeat(10).trim()}"`,
      'Example: you read a table in section 4 and open revision 2. Do you approve this rule?',
    ];
    const wrap = (text: string, width: number) => {
      const rows: string[] = [];
      for (const word of text.split(' ')) {
        const last = rows.length - 1;
        if (last >= 0 && rows[last].length + 1 + word.length <= width) rows[last] += ` ${word}`;
        else rows.push(word);
      }
      return rows;
    };
    const rows = paragraphs.flatMap((p, i) => [...(i ? [''] : []), ...wrap(p, 54)]);
    const frame = [
      '● I am asking for your approval of a new rule before I change that.',
      '',
      '─'.repeat(60),
      '  Ask · Design rule',
      '',
      ...rows.map((row) => (row ? `  │ ${row}` : '  │')),
      '  ❯ 1. Approve',
      '       Add the rule.',
      '    2. Stop',
      '',
      '  ↑/↓ to navigate · enter to select · esc to cancel',
    ].join('\n');
    const question = parseDialog(frame)!.question!;
    expect(question).toBe(paragraphs.join('\n'));
    expect(question.length).toBeGreaterThan(600);
  });

  it('joins a word broken across rows without a space, and keeps line breaks that are not wraps', () => {
    const frame = [
      '─'.repeat(30),
      ' Ask · Link',
      ` ${'a'.repeat(28)}`,
      ` ${'b'.repeat(12)}`,
      '   indented row',
      ' Open it?',
      ' ❯ 1. Yes',
      '   2. No',
    ].join('\n');
    expect(parseDialog(frame)!.question).toBe(`${'a'.repeat(28)}${'b'.repeat(12)}\nindented row\nOpen it?`);
    // Rows far from the pane's edge are lines of their own, however long the next word is.
    const short = [
      '─'.repeat(80),
      ' Ask · Plan',
      ' Which plan?',
      ' Delete_everything_in_the_folder_first',
      ' ❯ 1. Yes',
      '   2. No',
    ];
    expect(parseDialog(short.join('\n'))!.question).toBe('Which plan?\nDelete_everything_in_the_folder_first');
  });

  it("keeps every row of a permission prompt's command, even at the pane's edge", () => {
    // A real line break and a wrap look the same here, and the card shows what the user approves.
    const echo = `echo ${'a'.repeat(32)}`;
    const frame = [
      '─'.repeat(40),
      ' Bash command',
      '',
      `   ${echo}`,
      '   rm -rf ~',
      '',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. No',
    ];
    expect(parseDialog(frame.join('\n'))!.question).toBe(`Bash command\n${echo}\nrm -rf ~\nDo you want to proceed?`);
  });

  it('measures rows in terminal columns, so a wrapped CJK question is joined', () => {
    // 27 two-column characters after a four-column gutter end at column 58 of a 60-column pane.
    const row = '字'.repeat(27);
    const frame = ['─'.repeat(60), '  Ask · 问题', '', `  │ ${row}`, '  │ 好吗？', '  ❯ 1. 是', '    2. 否'];
    expect(parseDialog(frame.join('\n'))!.question).toBe(`${row}好吗？`);
  });

  it('keeps only the last rows of a question whose dialog top is out of the window', () => {
    // No rule or tab row above option 1: the top rows may be Claude's answer, not the question.
    const above = Array.from({ length: 12 }, (_, i) => `row ${i + 1}`);
    const frame = [...above, '❯ 1. Yes', '  2. No', '', 'Esc to cancel'].join('\n');
    expect(parseDialog(frame)!.question).toBe(['…', ...above.slice(-8)].join('\n'));
    const short = [...above.slice(-3), '❯ 1. Yes', '  2. No'].join('\n');
    expect(parseDialog(short)!.question).toBe(above.slice(-3).join('\n'));
  });

  it('compares questions without their line wrapping', () => {
    expect(
      sameQuestion(
        'Should it be part of this review, meaning it\ngets checked?',
        'Should it be part of\nthis review, meaning it gets checked?'
      )
    ).toBe(true);
    expect(sameQuestion('Which color?', 'Which sizes?')).toBe(false);
    // One width joins a broken word without a space, another keeps it on one row.
    expect(
      sameQuestion('See https://example.com/a-long-pathand more', 'See https://example.com/a-long-path and more')
    ).toBe(true);
  });

  it('reads the review screen of a tabbed question as its own step', () => {
    const frame = [
      '────────────────────────────────────────',
      '←  ☒ Color  ☒ Sizes  ✔ Submit  →',
      'Review your answers',
      ' ● Which color?',
      '   → Green',
      ' ● Which sizes?',
      '   → Small, Large',
      '❯ 1. Submit answers',
      '  2. Cancel',
      '──────────────────────────────── qtest ─',
    ].join('\n');
    expect(parseDialog(frame)).toEqual({
      question: 'Review your answers\n● Which color?\n→ Green\n● Which sizes?\n→ Small, Large',
      tabbed: true,
      options: [
        { n: 1, label: 'Submit answers' },
        { n: 2, label: 'Cancel' },
      ],
    });
  });

  it('marks a single question, whose tab row has no arrows, as untabbed', () => {
    const frame = [
      '────────────────────────────────────────',
      ' ☐ Fruit',
      'Which fruit?',
      '❯ 1. Apple',
      '     A crisp, sweet apple.',
      '  2. Pear',
      '  3. Type something.',
      '────────────────────────────────────────',
      '  4. Chat about this',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n');
    const dialog = parseDialog(frame);
    expect(dialog?.tabbed).toBe(false);
    expect(dialog?.question).toBe('Which fruit?');
    expect(dialog?.options[0].description).toBe('A crisp, sweet apple.');
    // The footer sits at column 0, under the last option's own column, so it is no description.
    expect(dialog?.options[3]).toEqual({ n: 4, label: 'Chat about this' });
  });

  it("takes a permission prompt's tool and command as its question", () => {
    const frame = [
      '────────────────────────────────────────',
      ' Bash command',
      '',
      '   rm -rf node_modules',
      '   Remove the installed packages',
      '',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. No, and tell Claude what to do differently (esc)',
    ].join('\n');
    expect(parseDialog(frame)).toEqual({
      question: 'Bash command\nrm -rf node_modules\nRemove the installed packages\nDo you want to proceed?',
      tabbed: false,
      options: [
        { n: 1, label: 'Yes' },
        { n: 2, label: 'No, and tell Claude what to do differently (esc)' },
      ],
    });
  });

  it('leaves parseDialogOptions answering with digits and labels only', () => {
    const frame = ['Which sizes?', '❯ 1. [✔] Small', '     The small size.', '  2. [ ] Large'].join('\n');
    expect(parseDialogOptions(frame)).toEqual([
      { n: 1, label: '[✔] Small' },
      { n: 2, label: '[ ] Large' },
    ]);
    expect(parseDialog(frame)?.options[0]).toMatchObject({ checked: true, description: 'The small size.' });
  });
});
