/**
 * @fileoverview POST /api/sessions/:id/composer-clear: the chat view's Clear button throws away
 * the text left unsent in Claude's composer.
 *
 * Pinned: the route asks the route context's `clearComposer` for that session and turns its
 * outcome into the answer. A clear and an empty composer succeed (`cleared` says which), a turn
 * running is `SESSION_BUSY`, a dialog `CONFLICT`, a clear too soon after the last `RATE_LIMITED`,
 * and an unreadable pane or a server without the reader `OPERATION_FAILED`. The server's onSend
 * hook gives each code its status (`httpStatusForErrorCode`); the bare app here has no such hook,
 * so the statuses are checked against that table. An unknown session is a 404.
 *
 * Uses app.inject(); no real ports.
 * Port: N/A
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerSessionRoutes } from '../../src/web/routes/session-routes.js';
import type { ComposerClearOutcome } from '../../src/web/prompt-suggestion-reader.js';
import { httpStatusForErrorCode, type ApiErrorCode } from '../../src/types.js';
import { createMockRouteContext, type MockRouteContext } from '../mocks/index.js';

describe('POST /api/sessions/:id/composer-clear', () => {
  let app: FastifyInstance;
  let ctx: MockRouteContext;
  let outcome: ComposerClearOutcome;
  let clearComposer: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    ctx = createMockRouteContext();
    outcome = 'cleared';
    clearComposer = vi.fn((_id: string) => outcome);
    (ctx as unknown as { clearComposer: typeof clearComposer }).clearComposer = clearComposer;
    registerSessionRoutes(app, ctx);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (id: string) => app.inject({ method: 'POST', url: `/api/sessions/${id}/composer-clear` });

  it('clears the composer of that session', async () => {
    const res = await post(ctx._session.id);
    expect(res.statusCode).toBe(200);
    expect(clearComposer).toHaveBeenCalledWith(ctx._session.id);
    expect(JSON.parse(res.body)).toEqual({ success: true, data: { cleared: true } });
  });

  it('succeeds without a clear when the composer held nothing', async () => {
    outcome = 'empty';
    const res = await post(ctx._session.id);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ success: true, data: { cleared: false } });
  });

  it.each([
    ['busy', 409, 'SESSION_BUSY'],
    ['covered', 409, 'CONFLICT'],
    ['too-soon', 429, 'RATE_LIMITED'],
    ['unreadable', 422, 'OPERATION_FAILED'],
  ] as const)('answers %s with %i %s', async (refusal, status, errorCode) => {
    outcome = refusal;
    const res = await post(ctx._session.id);
    expect(JSON.parse(res.body)).toMatchObject({ success: false, errorCode });
    expect(httpStatusForErrorCode(errorCode as ApiErrorCode)).toBe(status);
  });

  it('refuses when the server has no composer reader', async () => {
    delete (ctx as unknown as { clearComposer?: unknown }).clearComposer;
    const res = await post(ctx._session.id);
    expect(JSON.parse(res.body)).toMatchObject({ success: false, errorCode: 'OPERATION_FAILED' });
  });

  it('answers 404 for an unknown session', async () => {
    const res = await post('no-such-session');
    expect(res.statusCode).toBe(404);
    expect(clearComposer).not.toHaveBeenCalled();
  });
});
