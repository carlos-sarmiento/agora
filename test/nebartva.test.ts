import { afterEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../src/config.js';
import { serve } from '@hono/node-server';
import { makeBearerAuth, NODE_SERVER_OPTIONS, type AppEnv } from '../src/server.js';
import { MAX_ATTESTATION_BYTES, NebartvaSchema, signedDigest, validateGrant } from '../src/nebartva.js';
import { registerUploadRoute } from '../src/routes/upload.js';
import { Staging } from '../src/staging.js';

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
])('asks at session scope with agent fallback and honors $name', async ({ change }) => {
  const authority = vi.fn(async () => new Response(JSON.stringify({ ...allow, ...change })));
  vi.stubGlobal('fetch', authority);
  const app = new Hono<AppEnv>();
  app.post('/mcp', makeBearerAuth(config), (c) => c.json({ actor: c.get('identity') }));
  const response = await app.request('/mcp', { method: 'POST', headers: { 'nebartva-request': attestation('{}') }, body: '{}' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ actor: 'writer' });
  const [url, init] = authority.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('https://authority.example/v1/request-authorize');
  expect(JSON.parse(init.body as string).capability).toEqual({ type: 'agora.access', payload: { resource: 'agora' }, scope: 'session', allow_agent_fallback: true });
});

it.each([{ retry: true }, { expires_at: 1 }, { grant_id: true }, { grant_id: '' }, { grant_id: undefined },
  { version: 'wrong' }, { expires_at: 'never' }])('rejects malformed allow %j', async (change) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...allow, ...change }))));
  const app = new Hono<AppEnv>();
  app.post('/mcp', makeBearerAuth(config), (c) => c.json({ actor: c.get('identity') }));
  expect((await app.request('/mcp', { method: 'POST', headers: { 'nebartva-request': attestation('{}') }, body: '{}' })).status).toBe(503);
});

it('accepts only agent standing callbacks with the service credential', () => {
  const request = { agent_id: 'writer', session_fingerprint: 'session', type: 'agora.access', payload: { resource: 'agora' }, requested: { scope: 'agent', standing: true } };
  expect(validateGrant(nebartva, 'Bearer ' + 'v'.repeat(32), request)).toMatchObject({ valid: true });
  expect(validateGrant(nebartva, 'Bearer ' + 'v'.repeat(32), { ...request, requested: { scope: 'session', standing: true } })).toEqual({ valid: false });
  expect(() => validateGrant(nebartva, undefined, request)).toThrow();
});

it('verifies streamed bytes before registering uploads and cleans up tampering', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agora-auth-'));
  try {
    const staging = new Staging({ stagingDir: directory, claimMs: 30 * 60_000, now: Date.now });
    const register = vi.spyOn(staging, 'register');
    const authority = vi.fn(async () => new Response(JSON.stringify(allow)));
    vi.stubGlobal('fetch', authority);
    const app = new Hono<AppEnv>();
    registerUploadRoute(app, makeBearerAuth(config), { config, staging, now: Date.now });
    const tampered = await app.request('/upload', { method: 'POST', headers: { 'nebartva-request': attestation('original') }, body: 'tampered' });
    expect(tampered.status).toBe(401);
    expect(register).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
    const good = await app.request('/upload', { method: 'POST', headers: { 'nebartva-request': attestation('original') }, body: 'original' });
    expect(good.status).toBe(200);
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ agent: 'writer', size_bytes: 8 }));
  } finally { await rm(directory, { recursive: true, force: true }); }
});


it('accepts an authority-approved agent absent from local credentials', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(allow))));
  const app = new Hono<AppEnv>();
  app.post('/mcp', makeBearerAuth(config), (c) => c.json({ actor: c.get('identity') }));
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...allow, principal: principal('new-agent') }))));
  const response = await app.request('/mcp', { method: 'POST', headers: { 'nebartva-request': attestation('{}', 'new-agent') }, body: '{}' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ actor: 'new-agent' });
  expect(validateGrant(nebartva, 'Bearer ' + 'v'.repeat(32), {agent_id:'new-agent',session_fingerprint:'session',type:'agora.access',payload:{resource:'agora'},requested:{scope:'agent',standing:true}})).toMatchObject({valid:true});
});

it('still denies an unapproved agent absent from local credentials', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({...allow, allowed:false}))));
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
  expect(JSON.parse((authority.mock.calls[0] as unknown as [string,RequestInit])[1].body as string)).not.toHaveProperty('capability');
  expect(executed).toHaveBeenCalledTimes(1);
  authority.mockImplementation(async()=>new Response(JSON.stringify({...allow,allowed:false,grant_id:undefined,reason:'no_matching_grant',principal:undefined})));
  const call=JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'search',arguments:{}}});
  expect((await app.request('/mcp',{method:'POST',headers:{'nebartva-request':attestation(call)},body:call})).status).toBe(403);
  expect(executed).toHaveBeenCalledTimes(1);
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

// An authority that predates include_principal sends no principal; Agora then
// reads the actor from the attestation Nebartva just verified.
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
  expect(await response.json()).toEqual({ error: 'Nebartva verified principal required' });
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

it('reads the upload digest of a relayed attestation and bounds the token at 32 KiB', () => {
  // relayed-attestation from Nebartva's pkg/nebartvamint/testdata/vectors.json
  // (synthetic keys): the outer request binding carries the rewritten digest.
  const vector = "REDACTED-FIXTURE-JWS";
  expect(signedDigest(vector)).toBe('P_Vss6sgQPqi4dbDCcPyoRJi5V69ZsY4y9Kh6wVbdPU');
  const body = 'original';
  const relayed = (padding: number) => compact({ version: 'nebartva.relayed-attestation.v1', aud: 'agora', inbound: 'a.b.c',
    padding: 'p'.repeat(padding), request: { body_sha256: createHash('sha256').update(body).digest('base64url') } });
  expect(relayed(20 * 1024).length).toBeGreaterThan(16 * 1024);
  expect(signedDigest(relayed(20 * 1024))).toBe(createHash('sha256').update(body).digest('base64url'));
  expect(() => signedDigest(relayed(MAX_ATTESTATION_BYTES))).toThrow();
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
