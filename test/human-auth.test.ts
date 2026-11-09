// The forward-auth gateway human identity contract: a real Agora HTTP listener on
// 127.0.0.1 with synthetic identities (no production credentials or data).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { request as httpRequest, type OutgoingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { makeHarness, type Harness } from './harness.js';
import { buildApp, type BuiltApp } from '../src/server.js';
import { Staging } from '../src/staging.js';
import { DEFAULT_ALLOWED_EXTENSIONS } from '../src/names.js';
import type { Config } from '../src/config.js';
import { displayName, parseGroups } from '../src/human-auth.js';
import { startBundleFixture } from './bundle-fixture.js';

const ISSUER = 'https://id.example.test';
const SUBJECT = '00000000-0000-4000-8000-000000000001';
const TOKEN = 'a-test-token-12345678';

function human(overrides: Record<string, string | string[] | undefined> = {}): OutgoingHttpHeaders {
  const headers: Record<string, string | string[] | undefined> = {
    'remote-kind': 'human',
    'remote-issuer': ISSUER,
    'remote-user': SUBJECT,
    'remote-session': 'synthetic-session-fingerprint',
    'remote-groups': 'admins,editors',
    ...overrides,
  };
  for (const [name, value] of Object.entries(headers)) if (value === undefined) delete headers[name];
  return headers as OutgoingHttpHeaders;
}

/** Raw HTTP so tests control Host and can repeat a header on the wire. */
function send(port: number, path: string, headers: OutgoingHttpHeaders, host = `127.0.0.1:${port}`) {
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers: { host, ...headers } }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (part) => parts.push(Buffer.from(part)));
      res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(parts).toString('utf8'), headers: res.headers }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Remote-Groups parsing', () => {
  const raw = (...values: string[]) => values.flatMap((value) => ['Remote-Groups', value]);
  it('accepts a single well-formed list and an empty value', () => {
    expect(parseGroups(raw('admins,editors'))).toEqual(['admins', 'editors']);
    expect(parseGroups(raw('zeta,alpha'))).toEqual(['zeta', 'alpha']);
    expect(parseGroups(raw('a.b_c:d-e'))).toEqual(['a.b_c:d-e']);
    expect(parseGroups(raw(''))).toEqual([]);
    expect(parseGroups(raw(Array.from({ length: 32 }, (_, i) => `g${i}`).join(',')))).toHaveLength(32);
  });
  it.each([
    ['missing', []],
    ['repeated', raw('admins', 'admins')],
    ['an empty entry', raw('admins,')],
    ['a leading empty entry', raw(',admins')],
    ['untrimmed whitespace', raw('admins, ops')],
    ['a repeated name', raw('admins,admins')],
    ['a name outside the grammar', raw('admins,ops/team')],
    ['a name over 64 characters', raw('a'.repeat(65))],
    ['more than 32 names', raw(Array.from({ length: 33 }, (_, i) => `g${i}`).join(','))],
  ])('rejects %s', (_label, headers) => {
    expect(parseGroups(headers as string[])).toBeUndefined();
  });
});

describe('Remote-Name decoding', () => {
  const raw = (...values: string[]) => values.flatMap((value) => ['Remote-Name', value]);
  it('strictly percent-decodes UTF-8 and keeps + literal', () => {
    expect(displayName(raw('Jos%C3%A9%20Q.'))).toBe('José Q.');
    expect(displayName(raw('a+b'))).toBe('a+b');
  });
  it.each([
    ['absent', []],
    ['repeated', raw('Ann', 'Bob')],
    ['over 256 bytes', raw('a'.repeat(257))],
    ['badly encoded', raw('Ann%2')],
    ['a stray percent', raw('100%')],
    ['invalid UTF-8', raw('%C3%28')],
    ['a control character', raw('Ann%0ABob')],
    ['raw spaces', raw('Ann Bob')],
    ['empty', raw('')],
  ])('treats %s as absent', (_label, headers) => {
    expect(displayName(headers as string[])).toBeUndefined();
  });
});

describe('gateway human admission', () => {
  let h: Harness;
  let config: Config;
  let built: BuiltApp;
  let server: ReturnType<typeof serve>;
  let port: number;

  beforeEach(async () => {
    h = await makeHarness({ remote: 'none' });
    config = {
      public_origin: 'http://placeholder.test',
      port: 8700,
      data_dir: h.root,
      content_expiration_enabled: false,
      default_ttl: 7 * 86_400_000,
      max_ttl: 30 * 86_400_000,
      staging_claim: 30 * 60_000,
      max_upload_mb: 32,
      allowed_extensions: [...DEFAULT_ALLOWED_EXTENSIONS],
      git: { remote: '', branch: 'master', ssh_key_path: '' },
      agents: [{ name: 'test', token: TOKEN }],
      browser: { issuer: ISSUER, trusted_proxy_ips: ['127.0.0.1'], allowed_groups: ['admins'] },
    };
    built = buildApp({
      config, store: h.store, gitops: h.gitops,
      staging: new Staging({ stagingDir: h.root + '/staging', claimMs: 30 * 60_000 }),
      repoDir: h.repoDir, version: 'test', now: h.now,
    });
    server = serve({ fetch: built.app.fetch, hostname: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    port = (server.address() as AddressInfo).port;
    config.public_origin = `http://127.0.0.1:${port}`;
    await h.store.publish({ project: 'home', name: 'note.txt', content: Buffer.from('synthetic'),
      description: 'Synthetic note', ttl_days: 7 }, 'test');
  });
  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    await built.knowledge.close();
    await h.cleanup();
  });

  it('admits a member of an allowed group, with or without optional headers', async () => {
    expect((await send(port, '/home/note.txt', human())).status).toBe(200);
    expect((await send(port, '/library', human({ 'remote-groups': 'admins' }))).status).toBe(200);
    const withExtras = await send(port, '/home/note.txt', human({
      'remote-name': 'Jos%C3%A9', 'remote-email': 'unverified@example.test',
    }));
    expect(withExtras.status).toBe(200);
    expect(withExtras.headers['cache-control']).toBe('private, no-store');
    // A malformed optional display name never denies access.
    expect((await send(port, '/home/note.txt', human({ 'remote-name': ['A', 'B'] }))).status).toBe(200);
  });

  it.each([
    ['a non-member', { 'remote-groups': 'editors,users' }],
    ['an empty group list', { 'remote-groups': '' }],
    ['a case variant of an allowed group', { 'remote-groups': 'Admins' }],
  ])('refuses %s with 403 group_not_allowed', async (_label, overrides) => {
    const response = await send(port, '/home/note.txt', human(overrides));
    expect(response.status).toBe(403);
    expect(JSON.parse(response.body)).toEqual({ error: 'group_not_allowed' });
  });

  it('admits nobody when allowed_groups is empty', async () => {
    config.browser!.allowed_groups = [];
    const response = await send(port, '/home/note.txt', human());
    expect(response.status).toBe(403);
    expect(JSON.parse(response.body)).toEqual({ error: 'group_not_allowed' });
  });

  it.each([
    ['missing Remote-Groups', { 'remote-groups': undefined }],
    ['duplicate Remote-Groups', { 'remote-groups': ['admins', 'admins'] }],
    ['malformed Remote-Groups', { 'remote-groups': 'admins, ops' }],
    ['an empty Remote-Groups entry', { 'remote-groups': 'admins,' }],
    ['a repeated group', { 'remote-groups': 'admins,admins' }],
    ['too many groups', { 'remote-groups': ['admins', ...Array.from({ length: 32 }, (_, i) => `g${i}`)].join(',') }],
    ['the wrong kind', { 'remote-kind': 'agent' }],
    ['a missing kind', { 'remote-kind': undefined }],
    ['the wrong issuer', { 'remote-issuer': 'https://id.evil.test' }],
    ['a duplicate issuer', { 'remote-issuer': [ISSUER, ISSUER] }],
    ['a missing subject', { 'remote-user': undefined }],
    ['an empty subject', { 'remote-user': '' }],
    ['a duplicate subject', { 'remote-user': [SUBJECT, 'other'] }],
    ['a missing session', { 'remote-session': undefined }],
    ['an empty session', { 'remote-session': '' }],
  ])('rejects %s with 401 authentication_required', async (_label, overrides) => {
    const response = await send(port, '/home/note.txt', human(overrides));
    expect(response.status).toBe(401);
    expect(JSON.parse(response.body)).toEqual({ error: 'authentication_required' });
  });

  it('no longer accepts the retired X-Forwarded-User header', async () => {
    expect((await send(port, '/library', { 'x-forwarded-user': 'alex@example.test' })).status).toBe(401);
    expect((await send(port, '/library', { 'x-forwarded-user': `human:${SUBJECT}` })).status).toBe(401);
  });

  it('ignores valid-looking headers from an untrusted peer', async () => {
    config.browser!.trusted_proxy_ips = ['192.0.2.1'];
    const response = await send(port, '/home/note.txt', human({ 'x-forwarded-for': '192.0.2.1', 'x-real-ip': '192.0.2.1' }));
    expect(response.status).toBe(401);
    expect(JSON.parse(response.body)).toEqual({ error: 'authentication_required' });
  });

  it('requires one of Agora\'s own hostnames', async () => {
    expect((await send(port, '/home/note.txt', human(), 'other.test')).status).toBe(401);
    expect((await send(port, '/home/note.txt', human({ 'x-forwarded-host': `127.0.0.1:${port}` }), 'other.test')).status).toBe(401);
  });

  it('distrusts identity headers on paths that decode to a machine route', async () => {
    // The proxy may route these around the forward-auth gateway, leaving client Remote-* in place.
    for (const path of ['/mcp%2Ftransfers%2Fx', '/.well-known%2Fopenapi.json', '/%6Dcp%2Ftransfers%2F/home/note.txt']) {
      const response = await send(port, path, human());
      expect(response.status, path).toBe(401);
      expect(JSON.parse(response.body)).toEqual({ error: 'authentication_required' });
    }
  });

  it('keeps bearer, health and OpenAPI paths unchanged', async () => {
    expect((await send(port, '/home/note.txt', { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    expect((await send(port, '/home/note.txt', { authorization: 'Bearer wrong-token-000000' })).status).toBe(401);
    // A valid human identity never rescues a rejected native credential.
    expect((await send(port, '/home/note.txt', human({ authorization: 'Bearer wrong-token-000000' }))).status).toBe(401);
    expect((await send(port, '/healthz', {})).status).toBe(200);
    expect((await send(port, '/.well-known/openapi.json', {})).status).toBe(200);
  });

  it('records human:<subject> with the decoded name for library writes', async () => {
    const write = (headers: OutgoingHttpHeaders) => new Promise<number>((resolve, reject) => {
      const body = JSON.stringify({ action: 'create_folder', project: 'home', folder: 'rooms' });
      const req = httpRequest({ host: '127.0.0.1', port, path: '/api/organization', method: 'POST', headers: {
        host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', ...headers,
      } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode!)); });
      req.on('error', reject);
      req.end(body);
    });
    expect(await write(human({ 'remote-groups': 'users' }))).toBe(403);
    expect(await write(human({ 'remote-name': 'Jos%C3%A9%20Q.', 'remote-email': 'unverified@example.test' }))).toBe(200);
    const message = h.lastCommitMessage();
    expect(message).toBe(`organize: by human:${SUBJECT} (José Q.)`);
    expect(message).not.toContain('unverified@example.test');
  });
});

describe('published static sites on the content hostname', () => {
  it('serve a logged-in human through the gateway and nothing without it', async () => {
    const f = await startBundleFixture({ staticServing: true });
    try {
      // The fixture proxy plays the forward-auth gateway and inserts a verified human.
      const viaGateway = await send(Number(new URL(f.staticBase).port), '/fixture/report/',
        { cookie: 'fixture_session=authenticated' }, new URL(f.staticBase).host);
      expect(viaGateway.status).toBe(200);
      expect(viaGateway.body).toContain('Synthetic bundle sandbox fixture');
      // Straight to the backend with the content Host but no gateway identity.
      const innerPort = Number(new URL(f.inner).port);
      expect((await send(innerPort, '/fixture/report/', {}, new URL(f.staticBase).host)).status).toBe(401);
      expect((await send(innerPort, '/fixture/report/', human({ 'remote-groups': 'users' }), new URL(f.staticBase).host)).status).toBe(403);
    } finally { await f.close(); }
  });
});
