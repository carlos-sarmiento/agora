// Browser routes for document comments. Reads are open to every admitted
// browser caller (the operator, or an agent browser with a domain grant). Writes need
// a gateway-verified human; the server middleware has already enforced the
// exact Origin, same-origin Fetch Metadata and a session-bound CSRF token.

import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod/v3';
import type { AppEnv } from '../server.js';
import type { Knowledge } from '../knowledge.js';
import { ArtifactError } from '../store.js';
import { auditLabel } from '../human-auth.js';
import { normalizeName } from '../names.js';

const selectionSchema = z.object({
  quote: z.string().min(1).max(8_000),
  before: z.string().max(20_000).optional(),
  before_offset: z.number().int().min(0).optional(),
  start_line: z.number().int().min(1).optional(),
  end_line: z.number().int().min(1).optional(),
});

const createSchema = z.object({
  body: z.string().min(1).max(20_000),
  selection: selectionSchema.optional(),
});
const replySchema = z.object({ body: z.string().min(1).max(20_000) });
const statusSchema = z.object({ status: z.enum(['open', 'resolved']) });

function failure(c: Context<AppEnv>, error: unknown) {
  if (error instanceof ArtifactError) {
    const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : error.code === 'internal' ? 500 : 400;
    return c.json({ error: error.message }, status);
  }
  return c.json({ error: 'Invalid comment request' }, 400);
}

export function registerCommentRoutes(app: Hono<AppEnv>, k: Knowledge, writable: boolean) {
  const doc = (c: Context<AppEnv>) => [normalizeName(c.req.param('project')!), normalizeName(c.req.param('name')!)] as const;
  const author = (c: Context<AppEnv>) => auditLabel({ principal: c.get('identity'), name: c.get('humanName') });
  const humanOnly = (c: Context<AppEnv>) => (!writable || !c.get('human') ? c.json({ error: 'forbidden' }, 403) : null);
  const limit = bodyLimit({ maxSize: 64 * 1024 });

  app.get('/api/comments/:project/:name', async (c) => {
    try {
      const [project, name] = doc(c);
      c.header('Cache-Control', 'no-store');
      return c.json({ threads: await k.store.listThreads(project, name), can_write: writable && c.get('human') === true });
    } catch (error) {
      return failure(c, error);
    }
  });

  // Full history of one thread, a page at a time. The list above carries only
  // records with clipped first/latest messages, so a page load never reads
  // unrelated message bodies.
  app.get('/api/comments/:project/:name/:thread/messages', async (c) => {
    try {
      const [project, name] = doc(c);
      const offset = Number(c.req.query('offset') ?? 0);
      const count = Number(c.req.query('limit') ?? 50);
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(count) || count < 1 || count > 100)
        return c.json({ error: 'offset must be 0 or more and limit 1-100' }, 400);
      c.header('Cache-Control', 'no-store');
      const page = await k.store.threadMessages(project, name, c.req.param('thread'), offset, count);
      return c.json({ id: page.thread.id, messages: page.messages, message_count: page.message_count, next_offset: page.next_offset ?? null });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.post('/api/comments/:project/:name', limit, async (c) => {
    const denied = humanOnly(c);
    if (denied) return denied;
    try {
      const [project, name] = doc(c);
      const input = createSchema.parse(await c.req.json());
      return c.json(await k.store.addThread({ project, name, body: input.body, selection: input.selection }, author(c)), 201);
    } catch (error) {
      return failure(c, error);
    }
  });

  app.post('/api/comments/:project/:name/:thread/replies', limit, async (c) => {
    const denied = humanOnly(c);
    if (denied) return denied;
    try {
      const [project, name] = doc(c);
      const input = replySchema.parse(await c.req.json());
      return c.json(await k.store.replyThread(project, name, c.req.param('thread'), input.body, author(c)), 201);
    } catch (error) {
      return failure(c, error);
    }
  });

  app.post('/api/comments/:project/:name/:thread/status', limit, async (c) => {
    const denied = humanOnly(c);
    if (denied) return denied;
    try {
      const [project, name] = doc(c);
      const input = statusSchema.parse(await c.req.json());
      return c.json(await k.store.setThreadStatus(project, name, c.req.param('thread'), input.status, author(c)));
    } catch (error) {
      return failure(c, error);
    }
  });
}
