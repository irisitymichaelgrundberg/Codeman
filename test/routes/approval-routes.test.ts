/**
 * Approvals Inbox route tests (src/web/routes/approval-routes.ts) via app.inject(),
 * no live port. The hook-event route is registered alongside so items are
 * created through the REAL ingestion path (sanitize → notePrompt with the
 * terminal-buffer capture fallback), not by poking the store directly.
 *
 * The routes read the process-wide `approvalInbox` singleton, so every test
 * drains it in afterEach; a leaked pending item would bleed into the next test.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { registerApprovalRoutes } from '../../src/web/routes/approval-routes.js';
import { registerHookEventRoutes } from '../../src/web/routes/hook-event-routes.js';
import { approvalInbox } from '../../src/web/approval-inbox.js';
import { sessionWaits } from '../../src/web/session-wait-registry.js';
import { raiseScreenBlocked } from '../../src/web/screen-blocked.js';
import { installRouteErrorHandler } from '../../src/web/route-error-handler.js';
import { httpStatusForErrorCode, type ApiErrorCode } from '../../src/types.js';
import { createMockRouteContext, type MockSession } from '../mocks/index.js';

type MockRouteContext = ReturnType<typeof createMockRouteContext>;

interface RouteTestHarness {
  app: FastifyInstance;
  ctx: MockRouteContext;
}

/**
 * Local harness mirroring production's uniform-envelope preSerialization hook
 * (server.ts), so `{success:false}` bodies carry their conventional 4xx status.
 * The shared createRouteTestHarness deliberately omits that hook; these routes
 * signal every guard through returned error envelopes, so the status IS the
 * behavior under test. Pattern copied from hook-event-routes.test.ts.
 */
async function createEnvelopeHarness(authUser?: {
  username: string;
  role: 'admin' | 'user';
}): Promise<RouteTestHarness> {
  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  if (authUser) {
    app.addHook('onRequest', async (req) => {
      (req as unknown as { authUser: typeof authUser }).authUser = authUser;
    });
  }

  const ctx = createMockRouteContext({ sessionId: SESSION_ID });
  registerHookEventRoutes(app, ctx as never);
  registerApprovalRoutes(app, ctx as never);

  app.addHook('preSerialization', (req, reply, payload: unknown, done) => {
    if (!req.url.startsWith('/api')) return done(null, payload);
    if (payload === null || typeof payload !== 'object') return done(null, payload);
    const p = payload as { success?: unknown; errorCode?: unknown };
    if (p.success === false) {
      if (reply.statusCode === 200 && typeof p.errorCode === 'string') {
        reply.code(httpStatusForErrorCode(p.errorCode as ApiErrorCode));
      }
      return done(null, payload);
    }
    if (p.success === true) return done(null, payload);
    return done(null, { success: true, data: payload });
  });

  installRouteErrorHandler(app);
  await app.ready();
  return { app, ctx };
}

const SESSION_ID = 'approval-test-session';

const PERMISSION_DIALOG = [
  ' Claude needs your permission to use Bash',
  ' ❯ 1. Yes',
  '   2. Yes, and don’t ask again for this command',
  '   3. No, and tell Claude what to do differently (esc)',
].join('\n');

async function postHook(harness: RouteTestHarness, event: string, data: Record<string, unknown> = {}): Promise<void> {
  const res = await harness.app.inject({
    method: 'POST',
    url: '/api/hook-event',
    payload: { event, sessionId: SESSION_ID, data },
  });
  expect(res.statusCode).toBe(200);
}

async function listApprovals(harness: RouteTestHarness): Promise<Array<Record<string, unknown>>> {
  const res = await harness.app.inject({ method: 'GET', url: '/api/approvals' });
  expect(res.statusCode).toBe(200);
  return res.json().data.approvals;
}

describe('approval routes', () => {
  let harness: RouteTestHarness;
  let session: MockSession;

  beforeEach(async () => {
    harness = await createEnvelopeHarness();
    session = harness.ctx.sessions.get(SESSION_ID)!;
    session.terminalBuffer = PERMISSION_DIALOG;
  });

  afterEach(async () => {
    for (const item of approvalInbox.listPending()) {
      approvalInbox.resolveForSession(item.sessionId, 'dismissed');
    }
    approvalInbox.onPending = approvalInbox.onUpdated = approvalInbox.onResolved = undefined;
    await harness.app.close();
  });

  it('a permission_prompt hook creates a pending item with parsed options and context', async () => {
    await postHook(harness, 'permission_prompt', {
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf node_modules' },
      message: 'Claude needs your permission to use Bash',
      cwd: '/tmp/case',
    });
    const approvals = await listApprovals(harness);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      sessionId: SESSION_ID,
      kind: 'permission',
      toolName: 'Bash',
      toolSummary: 'rm -rf node_modules',
      message: 'Claude needs your permission to use Bash',
    });
    expect(approvals[0].options).toHaveLength(3);
    expect(String(approvals[0].context)).toContain('permission to use Bash');
  });

  it('broadcast and push for the prompt carry the approvalId', async () => {
    await postHook(harness, 'permission_prompt', { tool_name: 'Bash' });
    const [item] = await listApprovals(harness);
    const hookBroadcast = harness.ctx.broadcast.mock.calls.find((c) => c[0] === 'hook:permission_prompt');
    expect(hookBroadcast?.[1]).toMatchObject({ approvalId: item.id });
    const push = harness.ctx.sendPushNotifications.mock.calls.find((c) => c[0] === 'hook:permission_prompt');
    expect(push?.[1]).toMatchObject({ approvalId: item.id });
  });

  it('answering with a parsed option sends exactly that digit (no Enter)', async () => {
    await postHook(harness, 'permission_prompt', { tool_name: 'Bash' });
    const [item] = await listApprovals(harness);
    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/${item.id}/answer`,
      payload: { action: 'option', option: 2 },
    });
    expect(res.statusCode).toBe(200);
    expect(session.writeBuffer).toEqual(['2']);
    expect(await listApprovals(harness)).toHaveLength(0);
  });

  it('approve sends "1", deny sends Esc', async () => {
    await postHook(harness, 'permission_prompt', {});
    let [item] = await listApprovals(harness);
    await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/${item.id}/answer`,
      payload: { action: 'approve' },
    });
    expect(session.writeBuffer).toEqual(['1']);

    session.writeBuffer.length = 0;
    await postHook(harness, 'permission_prompt', {});
    [item] = await listApprovals(harness);
    await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/${item.id}/answer`,
      payload: { action: 'deny' },
    });
    expect(session.writeBuffer).toEqual(['\x1b']);
  });

  it('a second answer 404s (answered items leave the inbox)', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/${item.id}/answer`,
      payload: { action: 'approve' },
    });
    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/${item.id}/answer`,
      payload: { action: 'deny' },
    });
    expect(res.statusCode).toBe(404);
    expect(session.writeBuffer).toEqual(['1']);
  });

  it('rejects option digits outside the parsed options', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/${item.id}/answer`,
      payload: { action: 'option', option: 7 },
    });
    expect(res.statusCode).toBe(400);
    expect(session.writeBuffer).toEqual([]);
  });

  it('refuses with 409 when the dialog left the screen since capture', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    // The dialog scrolled away, so the re-capture at answer time must refuse.
    session.terminalBuffer = 'claude is off doing something else now';
    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/${item.id}/answer`,
      payload: { action: 'approve' },
    });
    expect(res.statusCode).toBe(409);
    expect(session.writeBuffer).toEqual([]);
    expect(await listApprovals(harness)).toHaveLength(0);
  });

  it('idle prompts take a text answer, submitted with \\r; approve/deny are rejected', async () => {
    session.terminalBuffer = 'claude> waiting at the composer';
    await postHook(harness, 'idle_prompt', { message: 'Claude is waiting for your input' });
    const [item] = await listApprovals(harness);
    expect(item.kind).toBe('idle');

    const bad = await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/${item.id}/answer`,
      payload: { action: 'approve' },
    });
    expect(bad.statusCode).toBe(400);

    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/${item.id}/answer`,
      payload: { action: 'text', text: 'continue with the plan\nplease' },
    });
    expect(res.statusCode).toBe(200);
    // Embedded newlines are flattened; the trailing \r submits.
    expect(session.writeBuffer).toEqual(['continue with the plan please\r']);
  });

  it('text answers on dialog items are rejected', async () => {
    await postHook(harness, 'elicitation_dialog', {});
    const [item] = await listApprovals(harness);
    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/${item.id}/answer`,
      payload: { action: 'text', text: 'hello' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('stop resolves the pending item; elicitation_complete resolves questions', async () => {
    await postHook(harness, 'elicitation_dialog', {});
    expect(await listApprovals(harness)).toHaveLength(1);
    await postHook(harness, 'elicitation_complete', {});
    expect(await listApprovals(harness)).toHaveLength(0);

    await postHook(harness, 'permission_prompt', {});
    expect(await listApprovals(harness)).toHaveLength(1);
    await postHook(harness, 'stop', {});
    expect(await listApprovals(harness)).toHaveLength(0);
  });

  it('a failed write restores the item and reports 422', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    session.failWrites = true;
    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/${item.id}/answer`,
      payload: { action: 'approve' },
    });
    expect(res.statusCode).toBe(422);
    expect(await listApprovals(harness)).toHaveLength(1);
  });

  it('dismiss removes without keystrokes', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    const res = await harness.app.inject({ method: 'POST', url: `/api/approvals/${item.id}/dismiss`, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(session.writeBuffer).toEqual([]);
    expect(await listApprovals(harness)).toHaveLength(0);
  });

  describe('staleness sweep on GET /api/approvals', () => {
    /** Past the delay `notePrompt` waits before it judges a new dialog. */
    const pastTheDelay = () => vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_100);
    afterEach(() => vi.restoreAllMocks());

    it('resolves an item whose dialog left the pane, and tells the other clients', async () => {
      const resolved: Array<Record<string, unknown>> = [];
      await postHook(harness, 'permission_prompt', { tool_name: 'Bash' });
      expect((await listApprovals(harness))[0].options).toHaveLength(3);

      // Answered in the terminal: Claude Code fires no hook for that, so only
      // the pane knows. The dialog is gone from the frame the next capture sees.
      approvalInbox.onResolved = (info) => resolved.push({ ...info });
      session.terminalBuffer = 'claude> back at the composer';
      pastTheDelay();

      expect(await listApprovals(harness)).toHaveLength(0);
      expect(resolved).toEqual([expect.objectContaining({ resolution: 'resolved_in_terminal' })]);
    });

    it('leaves a dialog too new to judge, however often it is listed', async () => {
      // The hook beat Ink's paint: the frame still shows the turn, which alone
      // would count as proof that no dialog is up.
      session.terminalBuffer = '✻ Actualizing… (13s · esc to interrupt)';
      await postHook(harness, 'permission_prompt', { tool_name: 'Bash' });
      expect(await listApprovals(harness)).toHaveLength(1);
      expect(await listApprovals(harness)).toHaveLength(1);

      pastTheDelay();
      expect(await listApprovals(harness)).toHaveLength(0);
    });

    it('keeps an item whose dialog is still on screen', async () => {
      await postHook(harness, 'permission_prompt', { tool_name: 'Bash' });
      // Pane unchanged (PERMISSION_DIALOG): the human has not answered yet.
      expect(await listApprovals(harness)).toHaveLength(1);
      expect(await listApprovals(harness)).toHaveLength(1);
    });

    it('never drops an item that could not be read in the first place', async () => {
      // No parseable dialog at capture time, so a later "it does not parse" says
      // nothing new. Conservative by design: an unreadable pane keeps the alert.
      session.terminalBuffer = 'some output with no dialog in it';
      await postHook(harness, 'permission_prompt', { tool_name: 'Bash' });
      const [item] = await listApprovals(harness);
      expect(item.options).toBeUndefined();
      session.terminalBuffer = 'still nothing that parses';
      expect(await listApprovals(harness)).toHaveLength(1);
    });

    it('leaves idle prompts alone (they are not dialogs)', async () => {
      session.terminalBuffer = 'claude> waiting at the composer';
      await postHook(harness, 'idle_prompt', {});
      session.terminalBuffer = 'claude> still waiting, different frame';
      const [item] = await listApprovals(harness);
      expect(item.kind).toBe('idle');
    });
  });

  describe('an idle prompt from a session watching its own background work', () => {
    beforeEach(() => {
      session.terminalBuffer = 'claude> waiting at the composer';
      session.watching = '1 monitor';
    });

    it('opens acknowledged, so no surface has an alert to raise', async () => {
      await postHook(harness, 'idle_prompt', { message: 'Claude is waiting for your input' });
      const [item] = await listApprovals(harness);
      expect(item).toMatchObject({ kind: 'idle', acknowledgedReason: 'watching 1 monitor' });
      expect(item.acknowledgedAt).toEqual(expect.any(Number));
    });

    it('tells a live page why, so it declines to arm the alert', async () => {
      await postHook(harness, 'idle_prompt', {});
      const broadcast = harness.ctx.broadcast.mock.calls.find((c) => c[0] === 'hook:idle_prompt');
      expect(broadcast?.[1]).toMatchObject({ acknowledgedReason: 'watching 1 monitor' });
    });

    it('sends no push', async () => {
      // The loudest surface, and the one a false alarm is hardest to ignore on.
      await postHook(harness, 'idle_prompt', {});
      expect(harness.ctx.sendPushNotifications.mock.calls.find((c) => c[0] === 'hook:idle_prompt')).toBeUndefined();
    });

    it('stays answerable from the drawer', async () => {
      await postHook(harness, 'idle_prompt', {});
      const [item] = await listApprovals(harness);
      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/approvals/${item.id}/answer`,
        payload: { action: 'text', text: 'carry on' },
      });
      expect(res.statusCode).toBe(200);
      expect(session.writeBuffer.join('')).toContain('carry on');
    });

    it('still raises a permission dialog from the same session', async () => {
      // Watching says nothing about a dialog: that one blocks the agent outright.
      session.terminalBuffer = PERMISSION_DIALOG;
      await postHook(harness, 'permission_prompt', { tool_name: 'Bash' });
      const [item] = await listApprovals(harness);
      expect(item.acknowledgedAt).toBeUndefined();
      expect(item.acknowledgedReason).toBeUndefined();
      const broadcast = harness.ctx.broadcast.mock.calls.find((c) => c[0] === 'hook:permission_prompt');
      expect(broadcast?.[1]).not.toMatchObject({ acknowledgedReason: expect.any(String) });
      expect(harness.ctx.sendPushNotifications.mock.calls.find((c) => c[0] === 'hook:permission_prompt')).toBeDefined();
    });

    it('alerts normally again once the background work is over', async () => {
      await postHook(harness, 'idle_prompt', {});
      session.watching = null;
      await postHook(harness, 'idle_prompt', {});
      const [item] = await listApprovals(harness);
      expect(item.acknowledgedAt).toBeUndefined();
      expect(harness.ctx.sendPushNotifications.mock.calls.filter((c) => c[0] === 'hook:idle_prompt')).toHaveLength(1);
    });
  });

  it('viewing a session acknowledges its idle prompt (item stays pending) and broadcasts it', async () => {
    session.terminalBuffer = 'claude> waiting at the composer';
    await postHook(harness, 'idle_prompt', {});
    const [before] = await listApprovals(harness);
    expect(before.acknowledgedAt).toBeUndefined();

    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/session/${SESSION_ID}/viewed`,
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ sessionId: SESSION_ID, acknowledged: before.id });

    // Seen, not answered: still listed (so it stays answerable), no keystrokes,
    // and clients skip re-arming the tab alert because of acknowledgedAt.
    const [after] = await listApprovals(harness);
    expect(after.id).toBe(before.id);
    expect(after.acknowledgedAt).toBeGreaterThan(0);
    expect(session.writeBuffer).toEqual([]);

    // Second view is a no-op (nothing new to tell the other devices).
    const again = await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/session/${SESSION_ID}/viewed`,
      payload: {},
    });
    expect(again.json().data.acknowledged).toBeNull();
  });

  it('viewing a session leaves a permission dialog alerting (looking is not answering)', async () => {
    await postHook(harness, 'permission_prompt', {});
    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/session/${SESSION_ID}/viewed`,
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.acknowledged).toBeNull();
    const [item] = await listApprovals(harness);
    expect(item.kind).toBe('permission');
    expect(item.acknowledgedAt).toBeUndefined();
  });

  it('viewing an unknown session 404s', async () => {
    const res = await harness.app.inject({
      method: 'POST',
      url: '/api/approvals/session/not-a-session/viewed',
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });

  it('non-claude sessions never get inbox items', async () => {
    session.mode = 'codex';
    await postHook(harness, 'permission_prompt', {});
    expect(await listApprovals(harness)).toHaveLength(0);
  });

  it('unknown ids 404 on answer and dismiss', async () => {
    for (const url of ['/api/approvals/nope:1/answer', '/api/approvals/nope:1/dismiss']) {
      const res = await harness.app.inject({
        method: 'POST',
        url,
        payload: url.endsWith('answer') ? { action: 'approve' } : {},
      });
      expect(res.statusCode).toBe(404);
    }
  });
});

describe('approval routes: supervised-hook (DeepSeek) alert-only items', () => {
  let harness: RouteTestHarness;
  let session: MockSession;

  beforeEach(async () => {
    harness = await createEnvelopeHarness();
    session = harness.ctx.sessions.get(SESSION_ID)!;
    session.mode = 'deepseek';
    session.terminalBuffer = 'some dsh dialog frame';
  });

  afterEach(async () => {
    for (const item of approvalInbox.listPending()) {
      approvalInbox.resolveForSession(item.sessionId, 'dismissed');
    }
    approvalInbox.onPending = approvalInbox.onUpdated = approvalInbox.onResolved = undefined;
    await harness.app.close();
  });

  it('creates an answerInTerminal inbox item and omits approvalId from push', async () => {
    await postHook(harness, 'permission_prompt', { tool_name: 'Bash' });
    const approvals = await listApprovals(harness);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      sessionId: SESSION_ID,
      kind: 'permission',
      answerInTerminal: true,
    });
    const push = harness.ctx.sendPushNotifications.mock.calls.find((c) => c[0] === 'hook:permission_prompt');
    expect(push?.[1]).toBeDefined();
    expect(push?.[1]).not.toHaveProperty('approvalId');
  });

  it('refuses Approve/Deny with a terminal-only error', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/${item.id}/answer`,
      payload: { action: 'approve' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/answered in the terminal/i);
    expect(session.writeBuffer).toEqual([]);
    // Item stays pending — it is an alert, not a failed answer.
    expect(await listApprovals(harness)).toHaveLength(1);
  });
});

describe('approval routes: approval-only hook module (omp) alert-only items', () => {
  let harness: RouteTestHarness;
  let session: MockSession;

  beforeEach(async () => {
    harness = await createEnvelopeHarness();
    session = harness.ctx.sessions.get(SESSION_ID)!;
    session.mode = 'omp';
    // A Claude-shaped frame on purpose: even when the capture parses into options, an
    // omp item must stay alert-only, because omp's composer takes the keystroke.
    session.terminalBuffer = PERMISSION_DIALOG;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const item of approvalInbox.listPending()) {
      approvalInbox.resolveForSession(item.sessionId, 'dismissed');
    }
    approvalInbox.onPending = approvalInbox.onUpdated = approvalInbox.onResolved = undefined;
    await harness.app.close();
  });

  it('creates an answerInTerminal item and omits approvalId from push', async () => {
    await postHook(harness, 'permission_prompt', { tool_name: 'bash', message: 'restricted folder' });
    const approvals = await listApprovals(harness);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      sessionId: SESSION_ID,
      kind: 'permission',
      toolName: 'bash',
      message: 'restricted folder',
      answerInTerminal: true,
    });
    const push = harness.ctx.sendPushNotifications.mock.calls.find((c) => c[0] === 'hook:permission_prompt');
    expect(push?.[1]).toBeDefined();
    expect(push?.[1]).not.toHaveProperty('approvalId');
  });

  it('refuses Approve with a terminal-only error and writes nothing into the pane', async () => {
    await postHook(harness, 'permission_prompt', { tool_name: 'bash' });
    const [item] = await listApprovals(harness);
    for (const payload of [{ action: 'approve' }, { action: 'deny' }, { action: 'option', option: 1 }]) {
      const res = await harness.app.inject({ method: 'POST', url: `/api/approvals/${item.id}/answer`, payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/answered in the terminal/i);
    }
    expect(session.writeBuffer).toEqual([]);
    expect(await listApprovals(harness)).toHaveLength(1);
  });

  it('resolves the item on elicitation_complete', async () => {
    await postHook(harness, 'permission_prompt', { tool_name: 'bash' });
    await postHook(harness, 'elicitation_complete', { tool_name: 'bash', approved: true });
    expect(await listApprovals(harness)).toHaveLength(0);
  });

  it('wakes a blocked waiter, and never a stop waiter', async () => {
    const notify = vi.spyOn(sessionWaits, 'notifySignal');
    await postHook(harness, 'permission_prompt', { tool_name: 'bash' });
    await postHook(harness, 'stop', {});
    expect(notify.mock.calls).toEqual([[SESSION_ID, 'blocked']]);
  });

  it('drops events the module never sends (stop, idle_prompt) instead of opening items', async () => {
    await postHook(harness, 'idle_prompt', {});
    expect(await listApprovals(harness)).toHaveLength(0);
    await postHook(harness, 'permission_prompt', { tool_name: 'bash' });
    // A forged stop must not clear a real pending dialog either.
    await postHook(harness, 'stop', {});
    expect(await listApprovals(harness)).toHaveLength(1);
  });

  it('keeps the alert while a numbered list above the dialog scrolls out of the frame', async () => {
    // A stand-in for omp's dialog: it has no numbered rows. An agent's plan above it
    // does, and Claude's dialog parser took that list for the item's options. Once the
    // list scrolled out of the frame, the next read took the dialog for answered and
    // cleared the alert while omp was still waiting.
    const dialog = [' Allow bash?', ' rm -rf build', ' > Approve', '   Deny', '   Deny and send message'].join('\n');
    const plan = ['Plan:', ' 1. Remove the build folder', ' 2. Run the build', ' 3. Run the tests', ''].join('\n');
    session.terminalBuffer = `${plan}\n${dialog}`;
    await postHook(harness, 'permission_prompt', { tool_name: 'bash' });
    const [item] = await listApprovals(harness);
    // The frame is kept once, as the card's context, and never read for options.
    expect(item.options).toBeUndefined();
    expect(item.context).toContain('Allow bash?');

    const resolved: Array<Record<string, unknown>> = [];
    approvalInbox.onResolved = (info) => resolved.push({ ...info });
    session.terminalBuffer = dialog;
    // Past the delay `notePrompt` waits before it judges a new dialog.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_100);
    expect(await listApprovals(harness)).toHaveLength(1);
    expect(await listApprovals(harness)).toHaveLength(1);
    expect(resolved).toEqual([]);

    // The module's own report is what clears it.
    await postHook(harness, 'elicitation_complete', { tool_name: 'bash', approved: true });
    expect(await listApprovals(harness)).toHaveLength(0);
  });

  it('opens nothing for a remote omp session, where no module was installed', async () => {
    (session as unknown as { remote: unknown }).remote = { host: 'box' };
    await postHook(harness, 'permission_prompt', { tool_name: 'bash' });
    expect(await listApprovals(harness)).toHaveLength(0);
  });
});

describe('approval routes: dialogs read off a hook-less screen (codex) are alert-only', () => {
  let harness: RouteTestHarness;
  let session: MockSession;
  const noopDeps = {
    broadcast: () => {},
    broadcastSessionStateDebounced: () => {},
    sendPushNotifications: () => {},
  };

  beforeEach(async () => {
    harness = await createEnvelopeHarness();
    session = harness.ctx.sessions.get(SESSION_ID)!;
    session.mode = 'codex';
  });

  afterEach(async () => {
    for (const item of approvalInbox.listPending()) {
      approvalInbox.resolveForSession(item.sessionId, 'dismissed');
    }
    approvalInbox.onPending = approvalInbox.onUpdated = approvalInbox.onResolved = undefined;
    await harness.app.close();
  });

  it('lists the item, and the page-load sweep keeps it', async () => {
    raiseScreenBlocked(session as never, noopDeps, '› 1. Yes, proceed (y)\n  Press enter to confirm or esc to cancel');
    const approvals = await listApprovals(harness);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ sessionId: SESSION_ID, kind: 'permission', answerInTerminal: true });
  });

  it('refuses an answer with the terminal-only error, not "cannot have pending approvals"', async () => {
    // The hooks gate would say a codex session cannot have an item at all, which is false
    // about the one the caller holds; the alert-only check runs first.
    raiseScreenBlocked(session as never, noopDeps, null);
    const [item] = await listApprovals(harness);
    for (const payload of [{ action: 'approve' }, { action: 'deny' }, { action: 'option', option: 1 }]) {
      const res = await harness.app.inject({ method: 'POST', url: `/api/approvals/${item.id}/answer`, payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/^Codex approvals must be answered in the terminal/);
    }
    expect(session.writeBuffer).toEqual([]);
    expect(await listApprovals(harness)).toHaveLength(1);
  });

  it('can still be dismissed', async () => {
    raiseScreenBlocked(session as never, noopDeps, null);
    const [item] = await listApprovals(harness);
    const res = await harness.app.inject({ method: 'POST', url: `/api/approvals/${item.id}/dismiss`, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(await listApprovals(harness)).toHaveLength(0);
  });
});

describe('approval routes: multi-user scoping', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved.CODEMAN_MULTIUSER = process.env.CODEMAN_MULTIUSER;
    process.env.CODEMAN_MULTIUSER = '1';
  });

  afterEach(() => {
    if (saved.CODEMAN_MULTIUSER === undefined) delete process.env.CODEMAN_MULTIUSER;
    else process.env.CODEMAN_MULTIUSER = saved.CODEMAN_MULTIUSER;
    for (const item of approvalInbox.listPending()) {
      approvalInbox.resolveForSession(item.sessionId, 'dismissed');
    }
  });

  it("a non-admin neither lists nor answers another user's approvals (404, not 403)", async () => {
    const harness = await createEnvelopeHarness({ username: 'bob', role: 'user' });
    const session = harness.ctx.sessions.get(SESSION_ID)!;
    session.terminalBuffer = PERMISSION_DIALOG;
    (session as unknown as { owner?: string }).owner = 'alice';

    await harness.app.inject({
      method: 'POST',
      url: '/api/hook-event',
      payload: { event: 'permission_prompt', sessionId: SESSION_ID, data: {} },
    });
    // The item exists in the store...
    expect(approvalInbox.listPending()).toHaveLength(1);
    const [item] = approvalInbox.listPending();

    // ...but bob sees an empty list and cannot act on the id.
    const list = await harness.app.inject({ method: 'GET', url: '/api/approvals' });
    expect(list.json().data.approvals).toHaveLength(0);
    const answer = await harness.app.inject({
      method: 'POST',
      url: `/api/approvals/${item.id}/answer`,
      payload: { action: 'approve' },
    });
    expect(answer.statusCode).toBe(404);
    expect(session.writeBuffer).toEqual([]);

    await harness.app.close();
  });
});

// Frames measured on Claude Code 2.1.337 (an AskUserQuestion with two questions, the second
// multi-select), cut to what the parser reads.
const QUESTION_ONE = [
  '────────────────────────────────────────',
  '←  ☐ Color  ☐ Sizes  ✔ Submit  →',
  '',
  'Which color?',
  '',
  '❯ 1. Red',
  '     A warm, bold red.',
  '  2. Blue',
  '     A cool, calm blue.',
  '  3. Type something.',
  '────────────────────────────────────────',
  '  4. Chat about this',
  '',
  'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
].join('\n');

const QUESTION_TWO = [
  '────────────────────────────────────────',
  '←  ☒ Color  ☐ Sizes  ✔ Submit  →',
  '',
  'Which sizes?',
  '',
  '❯ 1. [ ] Small',
  '         The small size.',
  '  2. [✔] Medium',
  '         The medium size.',
  '  3. [ ] Type something',
  '     Submit',
  '────────────────────────────────────────',
  '  4. Chat about this',
  '',
  'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
].join('\n');

const COMPOSER_AFTER = [
  '● Answered Claude’s questions:',
  '  1. Red',
  '  2. Medium',
  '────────────────────────────────────────',
  '❯ ',
  '────────────────────────────────────────',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
].join('\n');

describe('approval routes: AskUserQuestion steps', () => {
  let harness: RouteTestHarness;
  let session: MockSession;

  beforeEach(async () => {
    harness = await createEnvelopeHarness();
    session = harness.ctx.sessions.get(SESSION_ID)!;
    session.terminalBuffer = QUESTION_ONE;
  });

  afterEach(async () => {
    approvalInbox.cancelFollowUps();
    for (const item of approvalInbox.listPending()) {
      approvalInbox.resolveForSession(item.sessionId, 'dismissed');
    }
    await harness.app.close();
  });

  async function answer(id: unknown, payload: Record<string, unknown>) {
    return harness.app.inject({ method: 'POST', url: `/api/approvals/${String(id)}/answer`, payload });
  }

  it('reads the question, the descriptions, the free-text option and the tabs into the item', async () => {
    await postHook(harness, 'permission_prompt', { message: 'Claude needs your permission' });
    const [item] = await listApprovals(harness);
    expect(item).toMatchObject({
      question: 'Which color?',
      tabbed: true,
      options: [
        { n: 1, label: 'Red', description: 'A warm, bold red.' },
        { n: 2, label: 'Blue', description: 'A cool, calm blue.' },
        { n: 3, label: 'Type something.', input: true },
        { n: 4, label: 'Chat about this' },
      ],
    });
  });

  it('moves to the next question with the Right arrow, and only in a tabbed dialog', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    expect((await answer(item.id, { action: 'next' })).statusCode).toBe(200);
    expect(session.writeBuffer).toEqual(['\x1b[C']);

    session.writeBuffer.length = 0;
    session.terminalBuffer = PERMISSION_DIALOG;
    await postHook(harness, 'permission_prompt', {});
    const [plain] = await listApprovals(harness);
    expect(plain.tabbed).toBeUndefined();
    expect((await answer(plain.id, { action: 'next' })).statusCode).toBe(400);
    expect(session.writeBuffer).toEqual([]);
  });

  it('moves back a question with the Left arrow, and only in a tabbed dialog', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    expect((await answer(item.id, { action: 'back' })).statusCode).toBe(200);
    expect(session.writeBuffer).toEqual(['\x1b[D']);

    session.writeBuffer.length = 0;
    session.terminalBuffer = PERMISSION_DIALOG;
    await postHook(harness, 'permission_prompt', {});
    const [plain] = await listApprovals(harness);
    expect((await answer(plain.id, { action: 'back' })).statusCode).toBe(400);
    expect(session.writeBuffer).toEqual([]);
  });

  it('types free text only after the free-text option opens its field, and only for that option', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    expect((await answer(item.id, { action: 'option', option: 1, text: 'Green' })).statusCode).toBe(400);
    expect(session.writeBuffer).toEqual([]);
    // The digit moves the selection to the free-text row, which is how its field shows open.
    const write = session.writeViaMux.bind(session);
    session.writeViaMux = async (text: string) => {
      const written = await write(text);
      if (text === '3')
        session.terminalBuffer = QUESTION_ONE.replace('❯ 1. Red', '  1. Red').replace('  3. Type', '❯ 3. Type');
      return written;
    };
    const res = await answer(item.id, { action: 'option', option: 3, text: 'Green\nplease' });
    expect(res.statusCode).toBe(200);
    // Ctrl+U empties the field, which keeps any text typed into it before.
    expect(session.writeBuffer).toEqual(['3', '\x15', 'Green please\r']);
  });

  // The selection on the free-text row: the field is open and takes every key as text.
  const FIELD_OPEN = QUESTION_ONE.replace('❯ 1. Red', '  1. Red').replace('  3. Type', '❯ 3. Type');

  it('types no digit into a free-text field that is already open', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    session.terminalBuffer = FIELD_OPEN;
    const res = await answer(item.id, { action: 'option', option: 3, text: 'Green' });
    expect(res.statusCode).toBe(200);
    expect(session.writeBuffer).toEqual(['\x15', 'Green\r']);
  });

  it('leaves an open free-text field before a digit or an arrow, which it would take as text', async () => {
    const write = session.writeViaMux.bind(session);
    session.writeViaMux = async (text: string) => {
      const written = await write(text);
      if (text === '\x1b[A')
        session.terminalBuffer = FIELD_OPEN.replace('  2. Blue', '❯ 2. Blue').replace('❯ 3.', '  3.');
      return written;
    };
    for (const [payload, key] of [
      [{ action: 'option', option: 1 }, '1'],
      [{ action: 'next' }, '\x1b[C'],
    ] as const) {
      session.terminalBuffer = QUESTION_ONE;
      await postHook(harness, 'permission_prompt', {});
      const [item] = await listApprovals(harness);
      session.terminalBuffer = FIELD_OPEN;
      session.writeBuffer.length = 0;
      expect((await answer(item.id, payload)).statusCode).toBe(200);
      // Ctrl+U so its text does not ride along as a note, then Up off the field.
      expect(session.writeBuffer).toEqual(['\x15', '\x1b[A', key]);
      approvalInbox.cancelFollowUps();
      for (const pending of approvalInbox.listPending())
        approvalInbox.resolveForSession(pending.sessionId, 'dismissed');
    }
  });

  it('gives the item back when the selection does not leave the free-text field', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    session.terminalBuffer = FIELD_OPEN;
    const res = await answer(item.id, { action: 'option', option: 1 });
    expect(res.statusCode).toBe(409);
    expect(session.writeBuffer).toEqual(['\x15', '\x1b[A']);
    expect((await listApprovals(harness)).map((i) => i.id)).toEqual([item.id]);
  });

  it('gives the item back when the free-text field does not open, and types no text', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    const res = await answer(item.id, { action: 'option', option: 3, text: 'Green' });
    expect(res.statusCode).toBe(409);
    expect(session.writeBuffer).toEqual(['3']);
    expect((await listApprovals(harness)).map((i) => i.id)).toEqual([item.id]);
  });

  it('refuses an answer meant for a question the dialog no longer shows', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    // Answered in the terminal: the pane shows question 2 while the client still shows question 1.
    session.terminalBuffer = QUESTION_TWO;
    const res = await answer(item.id, { action: 'option', option: 1, seen: 'Which color?' });
    expect(res.statusCode).toBe(409);
    expect(session.writeBuffer).toEqual([]);
    expect((await answer(item.id, { action: 'option', option: 1, seen: 'Which sizes?' })).statusCode).toBe(200);
    expect(session.writeBuffer).toEqual(['1']);
  });

  it('accepts a question the client holds wrapped at other places', async () => {
    session.terminalBuffer = QUESTION_ONE.replace('Which color?', 'Which color do you\nprefer for the logo?');
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    // The pane got wider: the screen now draws the question on one row.
    session.terminalBuffer = QUESTION_ONE.replace('Which color?', 'Which color do you prefer for the logo?');
    const res = await answer(item.id, {
      action: 'option',
      option: 1,
      seen: 'Which color do you\nprefer for the logo?',
    });
    expect(res.statusCode).toBe(200);
    expect(session.writeBuffer).toEqual(['1']);
  });

  it('accepts the whole of a question longer than 4,000 characters', async () => {
    // 40 rows of 120 characters in a 200-column pane: the context window keeps them all, and the
    // card shows them all, each on its own line since none reaches the pane's edge.
    const rows = Array.from({ length: 40 }, (_, i) => `${String(i + 1).padStart(3, '0')} ${'x'.repeat(116)}`);
    session.terminalBuffer = QUESTION_ONE.replaceAll('─'.repeat(40), '─'.repeat(200)).replace(
      'Which color?',
      rows.join('\n')
    );
    await postHook(harness, 'permission_prompt', {});
    const [item] = await listApprovals(harness);
    expect(item.question).toBe(rows.join('\n'));
    const res = await answer(item.id, { action: 'option', option: 1, seen: item.question });
    expect(res.statusCode).toBe(200);
    expect(session.writeBuffer).toEqual(['1']);
  });

  it('opens an item again when an untabbed question stays on screen after its answer', async () => {
    const single = QUESTION_ONE.replace('←  ☐ Color  ☐ Sizes  ✔ Submit  →', ' ☐ Color');
    session.terminalBuffer = single;
    await postHook(harness, 'permission_prompt', {});
    const [first] = await listApprovals(harness);
    expect(first.tabbed).toBeUndefined();
    // A free-text option's digit sent alone only moves the selection to its row.
    const write = session.writeViaMux.bind(session);
    session.writeViaMux = async (text: string) => {
      const written = await write(text);
      if (text === '3')
        session.terminalBuffer = single.replace('❯ 1. Red', '  1. Red').replace('  3. Type', '❯ 3. Type');
      return written;
    };
    expect((await answer(first.id, { action: 'option', option: 3 })).statusCode).toBe(200);
    expect(await listApprovals(harness)).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 900));
    const [again] = await listApprovals(harness);
    expect(again).toMatchObject({ question: 'Which color?' });
    expect(again.id).not.toBe(first.id);
  });

  it('opens an item for the next step the dialog shows after an answer', async () => {
    await postHook(harness, 'permission_prompt', { message: 'Claude needs your permission' });
    const [first] = await listApprovals(harness);
    session.terminalBuffer = QUESTION_TWO;
    expect((await answer(first.id, { action: 'option', option: 2 })).statusCode).toBe(200);
    expect(await listApprovals(harness)).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 900));
    const [next] = await listApprovals(harness);
    expect(next).toMatchObject({
      kind: 'permission',
      message: 'Claude needs your permission',
      question: 'Which sizes?',
    });
    expect(next.id).not.toBe(first.id);
    expect(next.options).toEqual([
      { n: 1, label: '[ ] Small', checked: false, description: 'The small size.' },
      { n: 2, label: '[✔] Medium', checked: true, description: 'The medium size.' },
      { n: 3, label: '[ ] Type something', checked: false, input: true },
      { n: 4, label: 'Chat about this' },
    ]);
  });

  it('opens nothing once the composer is back, even with a numbered list above it', async () => {
    await postHook(harness, 'permission_prompt', {});
    const [first] = await listApprovals(harness);
    session.terminalBuffer = COMPOSER_AFTER;
    expect((await answer(first.id, { action: 'option', option: 1 })).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 900));
    expect(await listApprovals(harness)).toHaveLength(0);
  });
});
