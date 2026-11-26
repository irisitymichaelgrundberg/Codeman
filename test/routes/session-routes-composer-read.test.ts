/**
 * @fileoverview POST /api/sessions/:id/composer-read: the chat view asks what Claude's composer
 * holds when it starts showing a session.
 *
 * Pinned: the route asks the route context's `readComposer` for an on-demand read of that
 * session, answers whether the read ran, and returns the session's unsent text and suggestion as
 * they stand after it, each absent when empty, and whether the composer was on screen at all
 * (false while a dialog holds its place). A skipped read answers `read: false`. An unknown
 * session is a 404.
 *
 * Uses app.inject(); no real ports.
 * Port: N/A
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerSessionRoutes } from '../../src/web/routes/session-routes.js';
import { createMockRouteContext, type MockRouteContext } from '../mocks/index.js';

type ComposerFields = { composerDraft?: string; promptSuggestion?: string };

describe('POST /api/sessions/:id/composer-read', () => {
  let app: FastifyInstance;
  let ctx: MockRouteContext;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    ctx = createMockRouteContext();
    registerSessionRoutes(app, ctx);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (id: string) => app.inject({ method: 'POST', url: `/api/sessions/${id}/composer-read` });

  it('reads the composer and returns the unsent text found', async () => {
    const session = ctx._session as typeof ctx._session & ComposerFields;
    const readComposer = vi.fn((_id: string) => {
      session.composerDraft = '/pr-review https://example.com/pull/120';
      return { composerOnScreen: true };
    });
    (ctx as unknown as { readComposer: typeof readComposer }).readComposer = readComposer;

    const res = await post(session.id);

    expect(res.statusCode).toBe(200);
    expect(readComposer).toHaveBeenCalledWith(session.id);
    expect(JSON.parse(res.body)).toEqual({
      success: true,
      data: { read: true, composerOnScreen: true, composerDraft: '/pr-review https://example.com/pull/120' },
    });
  });

  it('says when a dialog holds the composer place', async () => {
    (ctx as unknown as { readComposer: () => { composerOnScreen: boolean } }).readComposer = () => ({
      composerOnScreen: false,
    });
    const res = await post(ctx._session.id);
    expect(JSON.parse(res.body).data).toEqual({ read: true, composerOnScreen: false });
  });

  it('answers read: false when the read was skipped, and leaves out empty fields', async () => {
    const session = ctx._session as typeof ctx._session & ComposerFields;
    session.composerDraft = '';
    session.promptSuggestion = '';
    const res = await post(session.id);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ success: true, data: { read: false } });
  });

  it('answers 404 for an unknown session', async () => {
    const res = await post('no-such-session');
    expect(res.statusCode).toBe(404);
  });
});
