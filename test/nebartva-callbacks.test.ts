// Route-level validation of the Nebartva callbacks on a full Agora app with
// OIDC browser protection enabled. No proxy identity is presented, so
// any path not exempted from browser authentication would answer 401.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgoraTransfers } from '../src/file-transfers.js';
import { Staging } from '../src/staging.js';
import { DEFAULT_ALLOWED_EXTENSIONS } from '../src/names.js';
import type { Config } from '../src/config.js';
import { NebartvaSchema } from '../src/nebartva.js';
import { buildApp } from '../src/server.js';
import { makeHarness, type Harness } from './harness.js';

const VALIDATION = 'Bearer ' + 'v'.repeat(32);
const grant = { agent_id: 'writer', session_fingerprint: 'session', type: 'agora.access', payload: { resource: 'agora' }, requested: { scope: 'agent', standing: true } };
const revocation = { grant_id: 'grant-1', revoked_at: '2026-11-05T12:00:00Z', reason: 'revoked by owner' };

let h: Harness;
let transfers: AgoraTransfers;
let app: ReturnType<typeof buildApp>['app'];
beforeEach(async () => {
  h = await makeHarness({ remote: 'none' });
  const config = { port: 8700, content_expiration_enabled: false, git: { remote: '', branch: 'master', ssh_key_path: '' }, data_dir: h.root, public_origin: 'https://agora.fixture.test', max_upload_mb: 4,
    max_ttl: 30 * 86_400_000, default_ttl: 7 * 86_400_000, staging_claim: 30 * 60_000,
    allowed_extensions: [...DEFAULT_ALLOWED_EXTENSIONS], agents: [{ name: 'codex', token: 'codex-token-12345678' }],
    browser: { issuer: 'https://id.example.test', trusted_proxy_ips: ['127.0.0.1'], allowed_groups: ['admins'] },
    nebartva: NebartvaSchema.parse({ authority_url: 'https://authority.fixture.test', service_id: 'agora', service_token: 's'.repeat(32), validation_token: 'v'.repeat(32), timeout: '5s' }),
  } as Config;
  transfers = await AgoraTransfers.create(config);
  ({ app } = buildApp({ config, store: h.store, gitops: h.gitops, staging: new Staging({ stagingDir: `${h.root}/legacy`, claimMs: 30 * 60_000, now: Date.now }), repoDir: h.repoDir, now: Date.now, version: '2026.11.5', transfers }));
});
afterEach(async () => { await transfers.engine.close(); await h.cleanup(); });

const post = (path: string, body: unknown, authorization?: string) => app.request(path, {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
});

describe.each(['/.well-known/nebartva/validate'])('validation callback at %s', (path) => {
  it('validates grants with the callback credential, outside browser authentication', async () => {
    const response = await post(path, grant, VALIDATION);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ valid: true, canonical_type: 'agora.access' });
    expect(await (await post(path, { ...grant, requested: { scope: 'session', standing: false, ttl_seconds: 600 } }, VALIDATION)).json()).toEqual({ valid: false, rejection_code: 'scope_unsupported' });
    expect(await (await post(path, { ...grant, type: 'agora.admin' }, VALIDATION)).json()).toEqual({ valid: false, rejection_code: 'capability_invalid' });
    // Malformed requests are answered with a code before the policy runs.
    for (const body of ['{not json', '[]', JSON.stringify({ ...grant, extra: true }), JSON.stringify({ ...grant, requested: { scope: 'session', standing: true } })])
      expect(await (await post(path, body, VALIDATION)).json()).toEqual({ valid: false, rejection_code: 'request_invalid' });
  });
  it('checks the credential before reading the body and caps the body at 64 KiB', async () => {
    expect((await post(path, 'x'.repeat(70_000))).status).toBe(401);
    expect((await post(path, { ...grant, payload: { resource: 'x'.repeat(70_000) } }, VALIDATION)).status).toBe(413);
  });
  it.each([undefined, 'Bearer ' + 'w'.repeat(32), 'Bearer codex-token-12345678', 'Bearer ' + 's'.repeat(32)])('rejects credential %s', async (authorization) => {
    const response = await post(path, grant, authorization);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'callback_unauthorized' });
  });
});

describe('revocation callback', () => {
  const path = '/.well-known/nebartva/revocations';
  it('acknowledges a well-formed revocation with the callback credential', async () => {
    const response = await post(path, revocation, VALIDATION);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    // Nebartva sends revoked_at as Unix seconds; it and reason are optional.
    expect((await post(path, { ...revocation, revoked_at: 1793966400 }, VALIDATION)).status).toBe(204);
    expect((await post(path, { grant_id: 'grant-1', revoked_at: null, reason: null, extra: true }, VALIDATION)).status).toBe(204);
    expect((await post(path, { grant_id: 'grant-1' }, VALIDATION)).status).toBe(204);
  });
  it.each([undefined, 'Bearer ' + 'w'.repeat(32), 'Bearer codex-token-12345678'])('rejects credential %s', async (authorization) => {
    expect((await post(path, revocation, authorization)).status).toBe(401);
  });
  it.each(['{not json', '[]', '"grant-1"', 'null', JSON.stringify({ revoked_at: 1793966400 }), JSON.stringify({ ...revocation, grant_id: '' }), JSON.stringify({ ...revocation, grant_id: 7 })])('rejects malformed body %s', async (body) => {
    expect((await post(path, body, VALIDATION)).status).toBe(400);
  });
  it('caps the body at 16 KiB', async () => {
    expect((await post(path, { ...revocation, reason: 'x'.repeat(16384) }, VALIDATION)).status).toBe(413);
  });
});

it.each(['/.well-known/nebartva/validate', '/.well-known/nebartva/revocations'])('allows only POST at %s', async (path) => {
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const response = await app.request(path, { method, headers: { authorization: VALIDATION } });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  }
});

it('exempts only the exact callback paths from browser authentication', async () => {
  for (const path of ['/.well-known/nebartva', '/.well-known/nebartva/other', '/.well-known/nebartva/validate/', '/.well-known/']) {
    expect((await app.request(path, { method: 'POST', headers: { authorization: VALIDATION }, body: '{}' })).status).toBe(401);
  }
});

it('no longer serves the retired /grants/validate callback', async () => {
  // Browser authentication now covers the path, so the callback credential
  // alone cannot reach the validation handler.
  const response = await post('/grants/validate', grant, VALIDATION);
  expect(response.status).toBe(401);
  expect(await response.text()).not.toContain('"valid"');
});
