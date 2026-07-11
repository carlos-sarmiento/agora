// Hono app assembly + bearerAuth middleware. P2 mounts /mcp and /upload
// (both bearer-guarded) plus a PARTIAL raw-bytes branch of /{project}/{name}
// (only the ?raw=1 path, for the P2 gate — full web routing is P4/P5) and a
// minimal 404 for everything else (P5 replaces).

import { createReadStream, existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import type { HttpBindings } from '@hono/node-server';
import type { Config } from './config.js';
import type { Store } from './store.js';
import type { Staging } from './staging.js';
import { extOf, mimeFor, normalizeName } from './names.js';
import { registerMcpRoutes } from './routes/mcp.js';
import { registerUploadRoute } from './routes/upload.js';
import { buildMcpServer, type McpDeps } from './mcp-tools.js';

export type AppEnv = { Bindings: HttpBindings; Variables: { identity: string } };

export interface ServerDeps {
  config: Config;
  store: Store;
  staging: Staging;
  repoDir: string;
  version: string;
  now: () => number;
}

/**
 * Bearer auth: parse `Authorization: Bearer {token}`, compare against
 * each agent token via timingSafeEqual on EQUAL-length buffers (length mismatch
 * ⇒ reject). Miss ⇒ 401 {"error":"unauthorized"}; hit ⇒ c.set('identity',
 * agent.name). Guards /mcp and /upload.
 */
export function makeBearerAuth(config: Config): MiddlewareHandler<AppEnv> {
  const agents = config.agents.map((a) => ({ name: a.name, buf: Buffer.from(a.token, 'utf8') }));
  return async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    const m = /^Bearer (.+)$/.exec(header);
    const token = m?.[1];
    if (token === undefined) return c.json({ error: 'unauthorized' }, 401);
    const presented = Buffer.from(token, 'utf8');
    let matched: string | null = null;
    for (const agent of agents) {
      // timingSafeEqual throws on unequal lengths — guard first, but still run
      // the compare (constant time within a length class).
      if (agent.buf.length === presented.length && timingSafeEqual(agent.buf, presented)) {
        matched = agent.name;
      }
    }
    if (matched === null) return c.json({ error: 'unauthorized' }, 401);
    c.set('identity', matched);
    await next();
  };
}

export function buildApp(deps: ServerDeps): Hono<AppEnv> {
  const { config, store, staging, repoDir, version, now } = deps;
  const app = new Hono<AppEnv>();
  const bearerAuth = makeBearerAuth(config);

  const mcpDeps: McpDeps = { config, store, staging, repoDir, now };
  registerMcpRoutes(app, bearerAuth, (identity) => buildMcpServer(identity, mcpDeps, version));
  registerUploadRoute(app, bearerAuth, { config, staging, now });

  // PARTIAL (P2 gate only): raw-bytes serving of a single-file artifact via
  // ?raw=1. Full web routing (viewers, bundles, redirects, dashboard) is
  // P4/P5. Non-raw requests and everything else fall through to the 404.
  app.get('/:project/:name', async (c) => {
    if (c.req.query('raw') !== '1') return notFound(c);
    const project = normalizeName(c.req.param('project'));
    const name = normalizeName(c.req.param('name'));
    const meta = store.get(project, name);
    if (!meta || meta.kind === 'bundle') return notFound(c);

    // Defense in depth: the resolved file must stay under the artifact dir.
    const abs = resolve(join(repoDir, project, name));
    const projectRoot = resolve(join(repoDir, project)) + sep;
    if (!abs.startsWith(projectRoot) || !existsSync(abs)) return notFound(c);

    c.header('Content-Type', mimeFor(extOf(name)));
    c.header('Content-Disposition', `inline; filename="${name}"`);
    c.header('Cache-Control', 'no-cache');
    const nodeStream = createReadStream(abs);
    return c.body(Readable.toWeb(nodeStream) as ReadableStream);
  });

  app.notFound(notFound);
  return app;
}

/** Minimal 404 (P5 replaces with the page). */
function notFound(c: Context<AppEnv>): Response {
  return c.text('Not found', 404);
}
