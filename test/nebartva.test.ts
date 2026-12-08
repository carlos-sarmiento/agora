import { afterEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import type { Config } from '../src/config.js';
import { serve } from '@hono/node-server';
import { decodeValidationRequest, ResourceError, type Verified } from '@oripoto/nebartva-resource';
import { TransferFailure } from '@oripoto/nebartva-file-transfers';
import { makeBearerAuth, NODE_SERVER_OPTIONS, type AppEnv } from '../src/server.js';
import { agoraValidationPolicy, NebartvaSchema, transferFailure, verifiedAccess } from '../src/nebartva.js';

// The fake authority is a stubbed global fetch; see fetch-authority.ts.
vi.mock('@oripoto/nebartva-resource', async importOriginal =>
  (await import('./fetch-authority.js')).withFetchTransport(await importOriginal()));

const nebartva = NebartvaSchema.parse({ authority_url: 'https://authority.example', service_id: 'agora',
  service_token: 's'.repeat(32), validation_token: 'v'.repeat(32) });
const config = { agents: [{ name: 'codex', token: 'codex-token-12345678' }], nebartva,
  max_upload_mb: 10, staging_claim: 30 * 60_000 } as Config;
const compact = (value: object) => 'header.' + Buffer.from(JSON.stringify(value)).toString('base64url') + '.signature';
const attestation = (body: string, agent = 'writer') => compact({ version: 'nebartva.request-attestation.v1', aud: 'agora',
  assertion: compact({ version: 'nebartva.local-session.v1', aud: 'nebartva-local-signer', agent_id: agent }),
  request: { body_sha256: createHash('sha256').update(body).digest('base64url') } });
const principal = (agent = 'writer', change: object = {}) => ({ agent_id: agent, runtime_id: 'runtime-1', session_fingerprint: 'keyed-session', ...change });
const allow = { version: 'nebartva.request-authorization.v1', allowed: true, grant_id: 'grant', scope: 'agent', expires_at: null, retry: false, principal: principal() };
afterEach(() => vi.unstubAllGlobals());
const sent = (authority: { mock: { calls: unknown[][] } }, index = 0) =>
  JSON.parse((authority.mock.calls[index] as [string, RequestInit])[1].body as string);

it('rejects removed bearer credentials while retaining configured credentials', async () => {
  const app = new Hono<AppEnv>();
  app.post('/mcp', makeBearerAuth(config), (c) => c.json({ actor: c.get('identity') }));
  expect((await app.request('/mcp', { method: 'POST', headers: { authorization: 'Bearer old-writer-token-123' } })).status).toBe(401);
  const response = await app.request('/mcp', { method: 'POST', headers: { authorization: 'Bearer codex-token-12345678' } });
  expect(await response.json()).toEqual({ actor: 'codex' });
});

it.each([
  { name: 'a standing agent-scope allow', change: {} },
  { name: 'a session-scope allow', change: { scope: 'session', expires_at: Math.floor(Date.now() / 1000) + 300 } },
  { name: 'a time-limited agent-scope allow', change: { expires_at: Math.floor(Date.now() / 1000) + 300 } },
  { name: 'an allow with additional decision fields', change: { covered_by: 'agent', standing: true, overridden: false } },
])('asks at session scope without the retired fallback flag and honors $name', async ({ change }) => {
  const authority = vi.fn(async () => new Response(JSON.stringify({ ...allow, ...change })));
  vi.stubGlobal('fetch', authority);
  const app = new Hono<AppEnv>();
  app.post('/mcp', makeBearerAuth(config), (c) => c.json({ actor: c.get('identity') }));
  const response = await app.request('/mcp', { method: 'POST', headers: { 'nebartva-request': attestation('{}') }, body: '{}' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ actor: 'writer' });
  const [url, init] = authority.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('https://authority.example/v1/request-authorize');
  const request = JSON.parse(init.body as string);
  expect(request.capability).toEqual({ type: 'agora.access', payload: { resource: 'agora' }, scope: 'session' });
  expect(request).not.toHaveProperty('allow_agent_fallback');
  expect(request.observed_request).toMatchObject({ method: 'POST', path_query: '/mcp',
    body_sha256: createHash('sha256').update('{}').digest('base64url') });
});

it.each([{ expires_at: 1 }, { grant_id: true }, { grant_id: '' }, { grant_id: undefined },
  { version: 'wrong' }, { expires_at: 'never' }, { scope: 'global' }, { scope: undefined }, { reason: 'unexpected' }])('rejects malformed allow %j', async (change) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...allow, ...change }))));
  const app = new Hono<AppEnv>();
  app.post('/mcp', makeBearerAuth(config), (c) => c.json({ actor: c.get('identity') }));
  expect((await app.request('/mcp', { method: 'POST', headers: { 'nebartva-request': attestation('{}') }, body: '{}' })).status).toBe(503);
});

// nebartva-resource 1.3.0: an exact replay (the recorded allow repeated with
// retry: true, or an authentication refused with reason replay_detected) is a
// 401 replay_detected, not a retryable 503.
it('refuses an exact replay as 401 replay_detected on both paths', async () => {
  const app = new Hono<AppEnv>();
  const executed = vi.fn();
  app.post('/mcp', makeBearerAuth(config), (c) => { executed(); return c.json({}); });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...allow, retry: true }))));
  const call = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search', arguments: {} } });
  const replayed = await app.request('/mcp', { method: 'POST', headers: { 'nebartva-request': attestation(call) }, body: call });
  expect(replayed.status).toBe(401);
  expect(JSON.stringify(await replayed.json())).toContain('replay_detected');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ version: 'nebartva.request-authentication.v1',
    authenticated: false, reason: 'replay_detected', retry: false }))));
  const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const discovery = await app.request('/mcp', { method: 'POST', headers: { 'nebartva-request': attestation(list) }, body: list });
  expect(discovery.status).toBe(401);
  expect(JSON.stringify(await discovery.json())).toContain('replay_detected');
  expect(executed).not.toHaveBeenCalled();
});

it('maps package refusals and verified principals onto the transfer engine', () => {
  // A replay on a transfer request is unauthenticated (401), not unavailable.
  const replay = transferFailure(new ResourceError('replay_detected', 'replayed'));
  expect(replay).toBeInstanceOf(TransferFailure);
  expect((replay as TransferFailure).code).toBe('unauthenticated');
  expect((transferFailure(new ResourceError('authority_unavailable', 'down')) as TransferFailure).code).toBe('unavailable');
  // A standing allow carries no expiry; file-transfers 2026.11.10+ takes null.
  const verified = (expiresAt: number | null) => ({ kind: 'authorization', agentId: 'writer', expiresAt,
    principal: { agentId: 'writer', runtimeId: 'runtime-1', sessionFingerprint: 'keyed-session' } }) as unknown as Verified;
  expect(verifiedAccess(verified(null))).toEqual({ agentId: 'writer', sessionFingerprint: 'keyed-session', grantExpiresAt: null });
  expect(verifiedAccess(verified(4102444800)).grantExpiresAt).toBe(4102444800);
});

const validation = (change: object = {}) => decodeValidationRequest({ agent_id: 'writer', session_fingerprint: 'session',
  type: 'agora.access', payload: { resource: 'agora' }, requested: { scope: 'agent', standing: true }, ...change })!;
it('accepts only agent standing agora.access grants and rejects others with codes', async () => {
  expect(await agoraValidationPolicy(validation())).toMatchObject({ accept: {
    canonicalType: 'agora.access', canonicalPayload: { resource: 'agora' },
    display: { title: 'Agora access', summary: 'Access Agora artifacts and knowledge as the authenticated agent.' } } });
  expect(await agoraValidationPolicy(validation({ requested: { scope: 'session', standing: false, ttl_seconds: 60 } }))).toEqual({ reject: { code: 'scope_unsupported' } });
  expect(await agoraValidationPolicy(validation({ requested: { scope: 'agent', standing: false, ttl_seconds: 60 } }))).toEqual({ reject: { code: 'request_invalid' } });
  expect(await agoraValidationPolicy(validation({ type: 'agora.write' }))).toEqual({ reject: { code: 'capability_invalid' } });
  expect(await agoraValidationPolicy(validation({ payload: { resource: 'agora', extra: true } }))).toEqual({ reject: { code: 'capability_invalid' } });
});

it.each([
  { name: 'an Authorization header', headers: { authorization: 'Bearer codex-token-12345678' }, status: 401 },
  { name: 'a cookie', headers: { cookie: 'session=1' }, status: 401 },
  { name: 'an Agent-Session header', headers: { 'agent-session': 'session' }, status: 401 },
])('refuses a signed request that also carries $name without asking the authority', async ({ headers, status }) => {
  const authority = vi.fn(async () => new Response(JSON.stringify(allow)));
  vi.stubGlobal('fetch', authority);
  const app = new Hono<AppEnv>();
  app.post('/mcp', makeBearerAuth(config), (c) => c.json({ actor: c.get('identity') }));
  const response = await app.request('/mcp', { method: 'POST', headers: { 'nebartva-request': attestation('{}'), ...headers }, body: '{}' });
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error: 'headers_invalid' });
  expect(authority).not.toHaveBeenCalled();
});

it('answers a denial with the exact grant to request', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ version: 'nebartva.request-authorization.v1',
    allowed: false, reason: 'no_matching_grant', retry: false, expires_at: null }))));
  const response = await post(attestation('{}'));
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: 'grant_required', service: 'agora', type: 'agora.access',
    payload: { resource: 'agora' }, reason: 'no_matching_grant' });
});

it('fails closed when the authority is unreachable', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('connection refused'); }));
  const response = await post(attestation('{}'));
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'authority_unavailable' });
});

it('accepts an authority-approved agent absent from local credentials', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(allow))));
  const app = new Hono<AppEnv>();
  app.post('/mcp', makeBearerAuth(config), (c) => c.json({ actor: c.get('identity') }));
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...allow, principal: principal('new-agent') }))));
  const response = await app.request('/mcp', { method: 'POST', headers: { 'nebartva-request': attestation('{}', 'new-agent') }, body: '{}' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ actor: 'new-agent' });
  expect(await agoraValidationPolicy(validation({ agent_id: 'new-agent' }))).toHaveProperty('accept');
});

it('still denies an unapproved agent absent from local credentials', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ version: 'nebartva.request-authorization.v1', allowed: false, reason: 'no_matching_grant', retry: false, expires_at: null }))));
  const app = new Hono<AppEnv>();
  app.post('/mcp', makeBearerAuth(config), (c) => c.json({ actor: c.get('identity') }));
  expect((await app.request('/mcp', {method:'POST',headers:{'nebartva-request':attestation('{}','new-agent')},body:'{}'})).status).toBe(403);
});

const authenticated = {version:'nebartva.request-authentication.v1',authenticated:true,agent_id:'helper',expires_at:Math.floor(Date.now()/1000)+300,retry:false,principal:principal('helper')};
it.each(['initialize','server/discover','tools/list','ping','notifications/initialized'])('authenticates %s without granting execution', async method => {
  const authority=vi.fn(async()=>new Response(JSON.stringify(authenticated)));
  vi.stubGlobal('fetch',authority);
  const app=new Hono<AppEnv>(); const executed=vi.fn();
  app.post('/mcp',makeBearerAuth(config),c=>{executed();return c.json({actor:c.get('identity')});});
  const body=JSON.stringify({jsonrpc:'2.0',id:1,method});
  const response=await app.request('/mcp',{method:'POST',headers:{'nebartva-request':attestation(body)},body});
  expect(response.status).toBe(200);expect(await response.json()).toEqual({actor:'helper'});
  expect(authority).toHaveBeenCalledWith('https://authority.example/v1/request-authenticate',expect.anything());
  expect(sent(authority)).not.toHaveProperty('capability');
  expect(sent(authority)).toMatchObject({ version: 'nebartva.request-authentication.v1', include_principal: true });
  expect(executed).toHaveBeenCalledTimes(1);
  authority.mockImplementation(async()=>new Response(JSON.stringify({...allow,allowed:false,grant_id:undefined,reason:'no_matching_grant',principal:undefined})));
  const call=JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'search',arguments:{}}});
  expect((await app.request('/mcp',{method:'POST',headers:{'nebartva-request':attestation(call)},body:call})).status).toBe(403);
  expect(executed).toHaveBeenCalledTimes(1);
});
// nebartva-resource 1.4.0: MCP is for agents, so a Nebartva service identity
// (agent_id `service.<service_id>`) on an MCP path is 403
// service_identity_http_only — on discovery (request-authenticate) and on a
// tool call (request-authorize) alike, before any grant check. The authority
// still decides grants; the package knows which of Agora's paths are MCP.
it('refuses a service identity on the MCP path on both decision paths', async () => {
  const servicePrincipal = principal('service.scheduler');
  const authority = vi.fn(async (url: string) => new Response(JSON.stringify(
    url.endsWith('/request-authenticate')
      ? { ...authenticated, agent_id: 'service.scheduler', principal: servicePrincipal }
      : { ...allow, principal: servicePrincipal },
  )));
  vi.stubGlobal('fetch', authority);
  // Hono's router is strict, so both default MCP paths are mounted; Agora
  // itself serves POST /mcp, and /mcp/ is here to show the package's own
  // default path list (not Agora's routing) decides what counts as MCP.
  const app = new Hono<AppEnv>(); const executed = vi.fn();
  const route = (path: string) => app.post(path, makeBearerAuth(config), (c) => { executed(); return c.json({ actor: c.get('identity') }); });
  route('/mcp');
  route('/mcp/');
  for (const [method, path] of [['tools/list', '/mcp'], ['tools/call', '/mcp'], ['tools/list', '/mcp/']] as const) {
    const body = JSON.stringify(method === 'tools/list'
      ? { jsonrpc: '2.0', id: 1, method }
      : { jsonrpc: '2.0', id: 2, method, params: { name: 'search', arguments: {} } });
    const response = await app.request(path, { method: 'POST', headers: { 'nebartva-request': attestation(body) }, body });
    expect(response.status, `${method} ${path}`).toBe(403);
    expect(await response.json()).toEqual({ error: 'service_identity_http_only' });
  }
  expect(executed).not.toHaveBeenCalled();
  // The rule is scoped to the MCP paths: the same identity on an ordinary
  // API path is authorized normally, because a service identity does use
  // Agora's HTTP API.
  const apiApp = new Hono<AppEnv>();
  apiApp.post('/api/thing', makeBearerAuth(config), c => c.json({ actor: c.get('identity') }));
  const api = await apiApp.request('/api/thing', { method: 'POST', headers: { 'nebartva-request': attestation('{}', 'service.scheduler') }, body: '{}' });
  expect(api.status).toBe(200);
  expect(await api.json()).toEqual({ actor: 'service.scheduler' });
});

it.each([{authenticated:false},{authenticated:1},{expires_at:1},{retry:true},{agent_id:''},{version:'wrong'}])('rejects invalid discovery identity %j',async change=>{
  vi.stubGlobal('fetch',vi.fn(async()=>new Response(JSON.stringify({...authenticated,...change}))));
  const app=new Hono<AppEnv>();const executed=vi.fn();
  app.post('/mcp',makeBearerAuth(config),c=>{executed();return c.json({});});
  const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'});
  expect((await app.request('/mcp',{method:'POST',headers:{'nebartva-request':attestation(body)},body})).status).toBeGreaterThanOrEqual(400);
  expect(executed).not.toHaveBeenCalled();
});

// Identity comes only from the verified principal Nebartva returns when asked
// with include_principal; the attestation itself is never decoded for it.
const actorApp = () => {
  const app = new Hono<AppEnv>();
  app.post('/mcp', makeBearerAuth(config), (c) => c.json({ actor: c.get('identity') }));
  return app;
};
const post = (token: string, body = '{}') => actorApp().request('/mcp', { method: 'POST', headers: { 'nebartva-request': token }, body });

it('asks for and uses the verified principal, passing the token through unread', async () => {
  const authority = vi.fn(async () => new Response(JSON.stringify({ ...allow, principal: principal('helper', { relay_id: 'ilekun' }) })));
  vi.stubGlobal('fetch', authority);
  const response = await post('opaque-relayed-token');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ actor: 'helper' });
  const request = JSON.parse((authority.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
  expect(request.include_principal).toBe(true);
  expect(request.request_attestation).toBe('opaque-relayed-token');
});

// An allow without a principal fails closed; Agora never reads the actor from
// the attestation, whatever it contains.
const relayedToken = (agent = 'helper', aud = 'agora') => compact({ version: 'nebartva.relayed-attestation.v1', relay_id: 'ilekun', aud,
  inbound: compact({ version: 'nebartva.request-attestation.v1', aud: 'ilekun',
    assertion: compact({ version: 'nebartva.local-session.v1', aud: 'nebartva-local-signer', agent_id: agent }) }) });

it.each([
  { name: 'a request attestation', token: () => attestation('{}'), actor: 'writer' },
  { name: 'an issuer principal', token: () => attestation('{}', 'ilekun.laptop-1'), actor: 'ilekun.laptop-1' },
  { name: 'a relayed attestation', token: () => relayedToken(), actor: 'helper' },
])('requires an authority-verified session principal for $name', async ({ token, actor }) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...allow, principal: undefined }))));
  const response = await post(token());
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'authority_unavailable' });
});

it.each([
  { name: 'another audience', token: () => relayedToken('helper', 'other-service') },
  { name: 'a nested relay', token: () => compact({ version: 'nebartva.relayed-attestation.v1', aud: 'agora', inbound: relayedToken() }) },
  { name: 'no inbound', token: () => compact({ version: 'nebartva.relayed-attestation.v1', aud: 'agora' }) },
  { name: 'an opaque token', token: () => 'opaque' },
])('does not decode an unverified fallback token with $name', async ({ token }) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...allow, principal: undefined }))));
  expect((await post(token())).status).toBe(503);
});

it.each([
  principal('Writer'), principal('ilekun.a.b'), principal('ilekun.'), principal('ilekun.laptop_1'),
  principal('writer', { runtime_id: '' }), principal('writer', { session_fingerprint: '' }),
  principal('writer', { extra: true }), principal('writer', { relay_id: 7 }),
])('rejects the malformed principal %j', async (bad) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...allow, principal: bad }))));
  expect((await post(attestation('{}'))).status).toBe(503);
});

it('requires the discovery principal to match the authenticated agent', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...authenticated, principal: principal('scout') }))));
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect((await post(attestation(body), body)).status).toBe(503);
});

it('accepts issuer principals on both paths', async () => {
  const issued = principal('ilekun.laptop-1', { runtime_id: 'ilekun' });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...allow, principal: issued }))));
  expect(await (await post(attestation('{}'))).json()).toEqual({ actor: 'ilekun.laptop-1' });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...authenticated, agent_id: 'ilekun.laptop-1', principal: issued }))));
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect(await (await post(attestation(body), body)).json()).toEqual({ actor: 'ilekun.laptop-1' });
});

it('passes a 32 KiB relayed attestation to the authority byte for byte', async () => {
  const authority = vi.fn(async () => new Response(JSON.stringify({ ...allow, principal: principal('helper', { relay_id: 'ilekun' }) })));
  vi.stubGlobal('fetch', authority);
  const token = relayedToken() + 'p'.repeat(32 * 1024 - relayedToken().length);
  expect(token.length).toBe(32 * 1024);
  const response = await post(token);
  expect(await response.json()).toEqual({ actor: 'helper' });
  expect(sent(authority).request_attestation).toBe(token);
});

it.each([
  { name: 'an empty attestation', headers: ['host', 'agora.example', 'nebartva-request', ''] },
  { name: 'a repeated attestation', headers: ['host', 'agora.example', 'nebartva-request', 'a.b.c', 'nebartva-request', 'd.e.f'] },
])('refuses $name on the Node listener', async ({ headers }) => {
  const authority = vi.fn(async () => new Response(JSON.stringify(allow)));
  vi.stubGlobal('fetch', authority);
  const app = new Hono<AppEnv>();
  app.post('/mcp', makeBearerAuth(config), (c) => c.json({ actor: c.get('identity') }));
  const server = await new Promise<{ close: () => void; port: number }>((resolve) => {
    const listener = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => resolve({ close: () => listener.close(), port: info.port }));
  });
  try {
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.port, method: 'POST', path: '/mcp', headers: headers as unknown as Record<string, string> }, (res) => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject); req.end('{}');
    });
    expect(status).toBe(401);
    expect(authority).not.toHaveBeenCalled();
  } finally { server.close(); }
});
// The MCP checks no Host, so a signed call over an alias Host must be answered
// by the protected handler on the FIRST hop: any redirect would force the
// client to sign a second Nebartva attestation for the new URL.
it('serves a signed MCP call over an alias Host directly, with no redirect', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...allow, principal: principal('helper') }))));
  const app = new Hono<AppEnv>();
  app.post('/mcp', makeBearerAuth(config), (c) => c.json({ actor: c.get('identity') }));
  const server = await new Promise<{ close: () => void; port: number }>((resolve) => {
    const listener = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => resolve({ close: () => listener.close(), port: info.port }));
  });
  try {
    const { request } = await import('node:http');
    const first = await new Promise<{ status: number; location?: string | string[]; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.port, method: 'POST', path: '/mcp',
        headers: { host: 'other.example', 'nebartva-request': attestation('{}'), 'content-type': 'application/json' } }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (part) => parts.push(Buffer.from(part)));
        res.on('end', () => resolve({ status: res.statusCode!, location: res.headers.location,
          body: Buffer.concat(parts).toString('utf8') }));
      });
      req.on('error', reject); req.end('{}');
    });
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body)).toEqual({ actor: 'helper' });
    expect(first.location).toBeUndefined();
  } finally { server.close(); }
});

it('accepts 32 KiB request headers on the Node listener', async () => {
  const app = new Hono();
  app.get('/', (c) => c.text(String(c.req.header('nebartva-request')?.length)));
  const listen = (options: object) => new Promise<{ close: () => void; port: number }>((resolve) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', ...options }, (info) => resolve({ close: () => server.close(), port: info.port }));
  });
  const header = { 'nebartva-request': 'a'.repeat(32 * 1024) };
  const configured = await listen({ serverOptions: NODE_SERVER_OPTIONS });
  const defaults = await listen({});
  try {
    vi.unstubAllGlobals();
    const accepted = await fetch(`http://127.0.0.1:${configured.port}/`, { headers: header });
    expect(accepted.status).toBe(200);
    expect(await accepted.text()).toBe(String(32 * 1024));
    expect((await fetch(`http://127.0.0.1:${defaults.port}/`, { headers: header })).status).toBe(431);
  } finally { configured.close(); defaults.close(); }
});
