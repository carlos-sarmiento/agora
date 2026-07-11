// Hono app assembly + bearerAuth middleware. P2 mounts /mcp and /upload
// (both bearer-guarded) plus a PARTIAL raw-bytes branch of /{project}/{name}
// (only the ?raw=1 path, for the P2 gate — full web routing is P4/P5) and a
// minimal 404 for everything else (P5 replaces).

import { createReadStream, existsSync, statSync } from 'node:fs';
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

  // Single artifact by name. P2 serves the ?raw=1 branch for single files; P3
  // adds the bundle 302. Full viewers/dashboard are P4/P5. Registered
  // BEFORE the `/:project/:name/*` wildcard so a no-trailing-slash bundle URL
  // reaches the redirect here rather than being swallowed by the wildcard
  // (Hono's `*` matches an empty tail — P3 routing finding).
  app.get('/:project/:name', async (c) => {
    const project = normalizeName(c.req.param('project'));
    const name = normalizeName(c.req.param('name'));
    const raw = c.req.query('raw') === '1';
    const meta = store.get(project, name);
    if (!meta) return notFound(c);

    if (meta.kind === 'bundle') {
      // rev-3 ordering: ?raw=1 at a bundle root ⇒ 404, checked BEFORE the
      // redirect. Otherwise 302 to the trailing-slash form, dropping the
      // query string.
      if (raw) return notFound(c);
      return c.redirect(`/${project}/${name}/`, 302);
    }

    // Non-bundle: only the ?raw=1 branch is wired before P4/P5.
    if (!raw) return notFound(c);
    const abs = resolve(join(repoDir, project, name));
    const projectRoot = resolve(join(repoDir, project)) + sep;
    if (!abs.startsWith(projectRoot) || !existsSync(abs)) return notFound(c);

    c.header('Content-Type', mimeFor(extOf(name)));
    c.header('Content-Disposition', `inline; filename="${name}"`);
    c.header('Cache-Control', 'no-cache');
    const nodeStream = createReadStream(abs);
    return c.body(Readable.toWeb(nodeStream) as ReadableStream);
  });

  // Bundle trailing-slash root + subpaths. Registered AFTER the
  // bare route so `/proj/site` redirects; `/proj/site/` and deeper land here.
  // The subpath is derived from `c.req.path` (Hono's `*` param comes back empty
  // in this version — P3 finding), then percent-decoded so an encoded traversal
  // like `..%2f..%2fetc%2fpasswd` is resolved and caught by the containment
  // check rather than served literally.
  app.get('/:project/:name/*', async (c) => {
    const project = normalizeName(c.req.param('project'));
    const name = normalizeName(c.req.param('name'));
    const meta = store.get(project, name);
    if (!meta || meta.kind !== 'bundle') return notFound(c);

    // Everything after `/{project}/{name}/` in the request path. The path's
    // first two segments are the (raw) project/name; the rest is the subpath.
    const segments = c.req.path.split('/').filter((s) => s.length > 0);
    const encodedSub = segments.slice(2).join('/');
    let sub: string;
    try {
      sub = encodedSub === '' ? '' : decodeURIComponent(encodedSub);
    } catch {
      return notFound(c); // malformed percent-encoding
    }

    // Empty subpath ⇒ the bundle root ⇒ serve index.html if present.
    const rel = sub === '' ? 'index.html' : sub;
    const artifactDir = resolve(join(repoDir, project, name));
    const abs = resolve(join(artifactDir, rel));

    // defense in depth: the resolved path must stay under the artifact
    // dir; a traversal that escapes ⇒ 404. No directory listings — a directory
    // or a missing file both 404.
    if (abs !== artifactDir && !abs.startsWith(artifactDir + sep)) return notFound(c);
    if (!existsSync(abs) || !statSync(abs).isFile()) return notFound(c);

    // Subpath extension drives the MIME; names are matched verbatim,
    // case-sensitively, against the extracted files.
    c.header('Content-Type', mimeFor(extOf(rel)));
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
