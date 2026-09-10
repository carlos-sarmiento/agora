import { afterEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../src/config.js';
import { makeBearerAuth, type AppEnv } from '../src/server.js';
import { NebartvaSchema, validateGrant } from '../src/nebartva.js';
import { registerUploadRoute } from '../src/routes/upload.js';
import { Staging } from '../src/staging.js';

const nebartva = NebartvaSchema.parse({ authority_url: 'https://authority.example', service_id: 'agora',
  service_token: 's'.repeat(32), validation_token: 'v'.repeat(32) });
const config = { agents: [{ name: 'codex', token: 'codex-token-12345678' }], nebartva,
  max_upload_mb: 10, staging_claim_minutes: 30 } as Config;
const compact = (value: object) => 'header.' + Buffer.from(JSON.stringify(value)).toString('base64url') + '.signature';
const attestation = (body: string, agent = 'writer') => compact({ version: 'nebartva.request-attestation.v1', aud: 'agora',
  assertion: compact({ version: 'nebartva.local-session.v1', aud: 'nebartva-local-signer', agent_id: agent }),
  request: { body_sha256: createHash('sha256').update(body).digest('base64url') } });
const allow = { version: 'nebartva.request-authorization.v1', allowed: true, grant_id: 'grant', scope: 'agent', expires_at: null, retry: false };
afterEach(() => vi.unstubAllGlobals());

it('rejects removed bearer credentials while retaining configured credentials', async () => {
  const app = new Hono<AppEnv>();
  app.post('/mcp', makeBearerAuth(config), (c) => c.json({ actor: c.get('identity') }));
  expect((await app.request('/mcp', { method: 'POST', headers: { authorization: 'Bearer old-writer-token-123' } })).status).toBe(401);
  const response = await app.request('/mcp', { method: 'POST', headers: { authorization: 'Bearer codex-token-12345678' } });
  expect(await response.json()).toEqual({ actor: 'codex' });
});

it.each([{ retry: true }, { expires_at: 1 }, { scope: 'session' }, { grant_id: true }])('rejects malformed allow %j', async (change) => {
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
    const staging = new Staging({ stagingDir: directory, claimMinutes: 30, now: Date.now });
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
