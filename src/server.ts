import { registerHono } from '@oripoto/nebartva-file-transfers/adapters';
import type { VerifiedAccess } from '@oripoto/nebartva-file-transfers';
import type { AgoraTransfers } from './file-transfers.js';
import { Knowledge } from './knowledge.js';
import { registerKnowledgeRoutes } from './routes/knowledge.js';
// Hono app assembly + bearerAuth middleware. Mounts /mcp and /upload
// (both bearer-guarded), the P4 web viewer/dashboard routes (routes/web.ts,
// §5.10), and the P5 special routes + /healthz, which live in web.ts.

import { isMcpDiscovery, authorizeVerified, AuthorizationError, requireCallbackCredential, RevocationNoticeSchema, signedDigest, uniqueHeader, validateGrant } from './nebartva.js';
import { bodyLimit } from 'hono/body-limit';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import type { HttpBindings } from '@hono/node-server';
import type { Config } from './config.js';
import type { GitOps } from './gitops.js';
import type { Store } from './store.js';
import type { Staging } from './staging.js';
import { Sweeper } from './sweeper.js';
import { registerMcpRoutes } from './routes/mcp.js';
import { registerUploadRoute } from './routes/upload.js';
import { registerWebRoutes } from './routes/web.js';
import { notFoundPage } from './templates/notfound.js';
import { buildMcpServer, type McpDeps } from './mcp-tools.js';
import { openApiDocument } from './openapi.js';
import { authenticateHuman, headerValues } from './human-auth.js';
import { CSRF_HEADER, CsrfTokens, type CsrfBinding } from './csrf.js';

/** Issues session-bound CSRF tokens for human browser writes. */
export const CSRF_PATH = '/api/csrf';

/** Agora's own hostnames (`host[:port]`, lowercase), the only ones that carry a human identity. */
function ownHosts(config: Config): string[] {
  const hosts = [new URL(config.public_origin).host];
  if (config.sites_public_origin) hosts.push(new URL(config.sites_public_origin).host);
  return hosts;
}

export type AppEnv = { Bindings: HttpBindings; Variables: { identity: string; verified?: VerifiedAccess; human?: boolean; humanName?: string; csrfBinding?: CsrfBinding; rawArtifact?: boolean; staticOrigin?: boolean; uploadDigest?: string } };

export interface ServerDeps {
  transfers?: AgoraTransfers;
  config: Config;
  gitops: GitOps;
  store: Store;
  staging: Staging;
  repoDir: string;
  version: string;
  now: () => number;
}

/** What buildApp returns: the Hono app plus the sweeper main.ts must drive. */
export interface BuiltApp {
  app: Hono<AppEnv>;
  /** The sweeper — main.ts runs one boot sweep (step 4) then start()s. */
  sweeper: Sweeper;
  knowledge: Knowledge;
}

/**
 * Node HTTP options for the listener. Node's default 16 KiB header limit is
 * too small for a relayed Nebartva-Request attestation, which may reach 32 KiB.
 */
export const NODE_SERVER_OPTIONS = { maxHeaderSize: 64 * 1024 } as const;

/**
 * Bearer auth: parse `Authorization: Bearer {token}`, compare against
 * each agent token via timingSafeEqual on EQUAL-length buffers (length mismatch
 * ⇒ reject). Miss ⇒ 401 {"error":"unauthorized"}; hit ⇒ c.set('identity',
 * agent.name). Guards /mcp and /upload.
 */
export function makeBearerAuth(config: Config): MiddlewareHandler<AppEnv> {
  const agents = config.agents.map((a) => ({ name: a.name, buf: Buffer.from(a.token, 'utf8') }));
  return async (c, next) => {
    try {
      const attestation = uniqueHeader(c, 'nebartva-request');
      if (config.nebartva && attestation) {
        if (['authorization', 'cookie', 'agent-session'].some(name => c.req.header(name) !== undefined))
          throw new AuthorizationError(401, 'Mixed agent credentials are forbidden');
        const upload = c.req.path === '/upload';
        const body = upload ? Buffer.alloc(0) : Buffer.from(await c.req.arrayBuffer());
        const digest = upload ? signedDigest(attestation) : createHash('sha256').update(body).digest('base64url');
        const access = await authorizeVerified(config.nebartva, c, digest, !upload && isMcpDiscovery(c.req.method, c.req.path, body));
        c.set('identity', access.agentId);
        c.set('verified', access);
        if (upload) c.set('uploadDigest', digest);
        await next();
        return;
      }
    } catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: error.message }, error.status);
      return c.json({ error: 'Invalid signed request' }, 401);
    }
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

// Standard Nebartva callbacks on the public origin root.
const WELL_KNOWN_VALIDATE_PATH = '/.well-known/nebartva/validate';
const WELL_KNOWN_REVOCATIONS_PATH = '/.well-known/nebartva/revocations';
/** The public OpenAPI document; it needs no credential at all. */
export const OPENAPI_PATH = '/.well-known/openapi.json';
/** Exact paths that skip browser and bearer authentication; each handler checks its own credential. */
const APPLICATION_AUTH_PATHS = ['/mcp', '/upload', WELL_KNOWN_VALIDATE_PATH, WELL_KNOWN_REVOCATIONS_PATH, OPENAPI_PATH];

/**
 * Paths the proxy routes to machine routers, which do not pass through
 * the forward-auth gateway and so do not strip client-sent Remote-* headers.
 */
function machinePath(path: string): boolean {
  return APPLICATION_AUTH_PATHS.includes(path) || path.startsWith('/mcp/transfers/') || path === '/healthz';
}

/**
 * True when the fully percent-decoded path is a machine path although Agora's
 * own path is not (for example an encoded slash). The proxy may have routed
 * such a request around the forward-auth gateway, so its identity headers are untrusted.
 */
function decodesToMachinePath(path: string): boolean {
  try { return machinePath(decodeURIComponent(path)); } catch { return false; }
}

export function buildApp(deps: ServerDeps): BuiltApp {
  const { config, gitops, store, staging, repoDir, version, now } = deps;
  if (config.nebartva && !deps.transfers) throw new Error('Nebartva-enabled Agora requires the shared file-transfer engine');
  const app = new Hono<AppEnv>();
  const bearerAuth = makeBearerAuth(config);
  const knowledge = new Knowledge(store, config);
  // Per-process signing key: tokens die on restart.
  const csrf = new CsrfTokens(now);
  app.use('*', async (c, next) => {
    const staticOrigin = config.sites_public_origin !== undefined &&
      new URL(c.req.url).host === new URL(config.sites_public_origin).host;
    c.set('staticOrigin', staticOrigin);
    if (staticOrigin) {
      // This hostname must never expose the library, APIs, upload or MCP,
      // even to authenticated clients. Do not trust X-Forwarded-Host.
      const [project, name] = c.req.path.split('/').slice(1, 3);
      if (!['GET', 'HEAD'].includes(c.req.method) ||
          !project || !name || store.get(project, name)?.kind !== 'static_site') {
        return c.text('Not found', 404);
      }
    }

    if (machinePath(c.req.path) && c.req.path !== '/healthz') return next();
    if (c.req.path === '/healthz' && config.browser) return c.json({status:'ok'});
    if (c.req.header('authorization')) {
      const rejected = await bearerAuth(c, next);
      if (rejected) return rejected;
    } else {
    if (config.browser) {
      // Only the forward-auth gateway's verified human headers, from the exact proxy
      // socket peer and for Agora's own hostnames, identify a human.
      const result = decodesToMachinePath(c.req.path)
        ? { ok: false, status: 401, error: 'authentication_required' } as const
        : authenticateHuman(config.browser, ownHosts(config), {
          peer: c.env?.incoming?.socket.remoteAddress,
          rawHeaders: c.env?.incoming?.rawHeaders,
        });
      if (!result.ok) {
        c.header('Cache-Control', 'private, no-store');
        return c.json({ error: result.error }, result.status);
      }
      c.set('identity', result.identity.principal);
      c.set('human', true);
      c.set('humanName', result.identity.name);
      const binding: CsrfBinding = {
        origin: staticOrigin ? config.sites_public_origin! : config.public_origin,
        issuer: config.browser.issuer,
        subject: result.identity.subject,
        session: result.identity.session,
      };
      c.set('csrfBinding', binding);
      if (!['GET', 'HEAD'].includes(c.req.method)) {
        // Every cookie-authenticated write: the exact origin, no cross-site
        // Fetch Metadata, and a CSRF token bound to this login session.
        c.header('Cache-Control', 'private, no-store');
        const fetchSite = c.req.header('sec-fetch-site');
        if (c.req.header('origin') !== binding.origin || (fetchSite !== undefined && fetchSite !== 'same-origin'))
          return c.json({ error: 'forbidden' }, 403);
        const tokens = headerValues(c.env.incoming.rawHeaders, CSRF_HEADER);
        if (tokens.length !== 1 || !csrf.verify(tokens[0], binding))
          return c.json({ error: 'csrf_token_invalid' }, 403);
      }
    }
    await next();
    }
    if (config.browser && c.get('rawArtifact') && (/^(text\/html|image\/svg\+xml)(;|$)/.test(c.res.headers.get('content-type') ?? ''))) {
      // Rich artifacts can execute scripts, but cannot inherit the library's
      // authenticated origin and mutate the collection through browser APIs.
      c.header('Content-Security-Policy', 'sandbox allow-scripts allow-downloads allow-forms allow-popups' + (staticOrigin ? ' allow-same-origin' : ''));
    }
    if (staticOrigin) {
      c.header('X-Content-Type-Options', 'nosniff');
      c.header('Referrer-Policy', 'no-referrer');
    }
    if (config.browser) c.header('Cache-Control','private, no-store');
  });
  const validateCallback = async (c: Context<AppEnv>) => {
    if (!config.nebartva) return c.json({ valid: false }, 404);
    try { return c.json(validateGrant(config.nebartva, uniqueHeader(c, 'authorization'), await c.req.json())); }
    catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: error.message }, error.status);
      return c.json({ valid: false }, 400);
    }
  };
  app.post(WELL_KNOWN_VALIDATE_PATH, bodyLimit({ maxSize: 65536 }), validateCallback);
  // Agora checks grants online on every request, so a revocation push needs no
  // local state: authenticate it, check its shape, and acknowledge it.
  app.post(WELL_KNOWN_REVOCATIONS_PATH, bodyLimit({ maxSize: 16384 }), async (c) => {
    if (!config.nebartva) return c.json({ error: 'not found' }, 404);
    try { requireCallbackCredential(config.nebartva, uniqueHeader(c, 'authorization')); }
    catch (error) {
      if (error instanceof AuthorizationError) return c.json({ error: error.message }, error.status);
      throw error;
    }
    let notice: unknown;
    try { notice = await c.req.json(); } catch { return c.json({ error: 'invalid revocation' }, 400); }
    if (!RevocationNoticeSchema.safeParse(notice).success) return c.json({ error: 'invalid revocation' }, 400);
    return c.body(null, 204);
  });
  for (const path of [WELL_KNOWN_VALIDATE_PATH, WELL_KNOWN_REVOCATIONS_PATH]) {
    app.all(path, (c) => c.json({ error: 'method not allowed' }, 405, { Allow: 'POST' }));
  }
  // Issues a CSRF token for the verified human session; the UI fetches a
  // fresh one before every write and never retries a failed write.
  app.get(CSRF_PATH, (c) => {
    const binding = c.get('csrfBinding');
    if (!c.get('human') || !binding) return c.json({ error: 'forbidden' }, 403);
    const { token, expiresAt } = csrf.issue(binding);
    return c.json({ csrf_token: token, header: CSRF_HEADER, expires_at: new Date(expiresAt).toISOString() });
  });
  // Registered before the web routes so /:project/:name cannot claim it.
  app.get(OPENAPI_PATH, (c) => c.json(openApiDocument, 200, { 'Cache-Control': 'public, max-age=300' }));
  app.all(OPENAPI_PATH, (c) => c.json({ error: 'method not allowed' }, 405, { Allow: 'GET, HEAD' }));
  const sweeper = new Sweeper({ store, staging, now });

  const mcpDeps: McpDeps = { config, store, staging, repoDir, now, knowledge };
  registerMcpRoutes(app, bearerAuth, (identity, context) => buildMcpServer(identity, {
    ...mcpDeps, transfers: deps.transfers,
    ...(context ? { transferRequest: { context, verified: context.get('verified') } } : {}),
  }, version));
  if (deps.transfers) {
    registerHono(app, deps.transfers.engine, {
      request: context => ({ context: context as import('hono').Context<AppEnv> }),
      pathQuery: context => (context.env?.incoming?.url as string | undefined) ?? new URL(context.req.url).pathname + new URL(context.req.url).search,
      claimedBodyDigest: context => signedDigest(uniqueHeader(context as import('hono').Context<AppEnv>, 'nebartva-request') ?? ''),
    });
    app.post('/upload', c => c.json({ error: 'retired', message: 'Use files_prepare_upload and nebartva-http upload' }, 410));
  } else registerUploadRoute(app, bearerAuth, { config, staging, now });

  // Web viewer + dashboard, /healthz, and the special routes
  // (/favicon.ico, /robots.txt, bare /{project}) — all live in routes/web.ts.
  registerKnowledgeRoutes(app, knowledge);
  registerWebRoutes(app, { store, gitops, staging, sweeper, repoDir, now, knowledge, get sitesOrigin() { return config.sites_public_origin; }, protectedBrowser: !!config.browser });

  // Fallback 404 = the page (unknown route, no name segment, etc.).
  app.notFound((c) => {
    c.header('Cache-Control', 'no-cache');
    return c.html(notFoundPage(), 404);
  });
  return { app, sweeper, knowledge };
}
