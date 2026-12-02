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
import { CSRF_TTL_MS, CsrfTokens } from '../src/csrf.js';
import { startBundleFixture } from './bundle-fixture.js';

const ISSUER = 'https://id.example.test';
const SUBJECT = '00000000-0000-4000-8000-000000000001';
const TOKEN = 'a-test-token-12345678';

/** What the forward-auth gateway sends for an agent's isolated browser holding a domain grant. */
function agent(overrides: Record<string, string | string[] | undefined> = {}): OutgoingHttpHeaders {
  return human({
    'remote-kind': 'agent', 'remote-issuer': 'nebartva', 'remote-user': 'helper',
    'remote-session': 'synthetic-agent-session', 'remote-groups': 'admins', ...overrides,
  });
}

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
function send(port: number, path: string, headers: OutgoingHttpHeaders, host = `127.0.0.1:${port}`, method = 'GET', body?: string) {
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: { host, ...headers } }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (part) => parts.push(Buffer.from(part)));
      res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(parts).toString('utf8'), headers: res.headers }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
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

  it('admits a trusted-peer human over an alias Host', async () => {
    // Agora sits only behind the proxy, so the socket peer is the trust
    // boundary and Host is not an identity check: aliases, internal names and
    // ports all reach the library.
    expect((await send(port, '/home/note.txt', human(), 'other.test')).status).toBe(200);
    expect((await send(port, '/home/note.txt', human(), 'agora.internal')).status).toBe(200);
    expect((await send(port, '/library', human(), 'nowhere.example:9999')).status).toBe(200);
    expect((await send(port, '/home/note.txt', human({ 'x-forwarded-host': 'other.test' }), 'other.test')).status).toBe(200);
    // The Host Agora would have demanded before still works.
    expect((await send(port, '/home/note.txt', human(), `127.0.0.1:${port}`)).status).toBe(200);
  });

  it('still refuses a foreign Host from an untrusted peer', async () => {
    // Removing the Host comparison must not weaken the peer check: the same
    // valid-looking identity from an untrusted socket is refused, whether it
    // forges a foreign Host, Agora's own Host, or a forwarded-IP header.
    config.browser!.trusted_proxy_ips = ['192.0.2.1'];
    expect((await send(port, '/home/note.txt', human(), 'other.test')).status).toBe(401);
    expect((await send(port, '/home/note.txt', human(), `127.0.0.1:${port}`)).status).toBe(401);
    const response = await send(port, '/home/note.txt',
      human({ 'x-forwarded-for': '192.0.2.1', 'x-real-ip': '192.0.2.1' }), 'other.test');
    expect(response.status).toBe(401);
    expect(JSON.parse(response.body)).toEqual({ error: 'authentication_required' });
  });
  it('trusts the real socket peer and never a forwarded client address', async () => {
    // The listener does no trust-proxy work, so a proxy-supplied client IP
    // in X-Forwarded-For changes nothing: this request still arrives from the
    // proxy itself and is admitted.
    expect((await send(port, '/home/note.txt',
      human({ 'x-forwarded-for': '203.0.113.9, 198.51.100.7' }))).status).toBe(200);
    // A client cannot claim the proxy's own address from the other side: the
    // socket peer still decides, and it is not trusted here.
    config.browser!.trusted_proxy_ips = ['192.0.2.1'];
    const spoofed = await send(port, '/home/note.txt', human({ 'x-forwarded-for': '192.0.2.1' }));
    expect(spoofed.status).toBe(401);
    expect(JSON.parse(spoofed.body)).toEqual({ error: 'authentication_required' });
  });

  it('accepts the MCP endpoint over an alias Host, but only its own Origin', async () => {
    // The MCP has no Host allowlist: its credential is the bearer token (or a
    // Nebartva attestation), never the Host header. A foreign Host must not
    // turn a valid call into a rejection.
    const call = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const bearer = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' };
    const own = await send(port, '/mcp', bearer, `127.0.0.1:${port}`, 'POST', call);
    expect(own.status).toBe(200);
    const aliased = await send(port, '/mcp', bearer, 'other.example', 'POST', call);
    expect(aliased.status).toBe(200);
    expect(JSON.parse(aliased.body)).toHaveProperty('result.tools');
    // Origin is the cross-site guard that Host used to be part of, and stays:
    // a native client sends none, a browser must name Agora's own origin.
    expect((await send(port, '/mcp', { ...bearer, origin: config.public_origin },
      'other.example', 'POST', call)).status).toBe(200);
    const crossSite = await send(port, '/mcp', { ...bearer, origin: 'https://evil.example' },
      'other.example', 'POST', call);
    expect(crossSite.status).toBe(403);
    expect(JSON.parse(crossSite.body).error.message).toMatch(/origin/i);
    // The Origin guard runs before authentication and never rescues a bad one.
    expect((await send(port, '/mcp', { authorization: 'Bearer wrong-token-000000',
      'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      'other.example', 'POST', call)).status).toBe(401);
    expect((await send(port, '/mcp', { origin: 'https://evil.example' },
      'other.example', 'POST', call)).status).toBe(403);
  });

  it.each([
    ['a repeated Origin', (own: string) => [own, own]],
    ['a trailing slash', (own: string) => own + '/'],
    ['the value null', () => 'null'],
    ['an empty value', () => ''],
    ['another scheme', (own: string) => own.replace(/^http:/, 'https:')],
    ['a comma-joined pair', (own: string) => own + ', ' + own],
  ])('refuses an MCP call carrying %s with 403', async (_label, shape) => {
    // The Origin match is exact: one header, byte-for-byte the public origin,
    // or no header at all. Nothing is trimmed, unquoted or normalised.
    const origin = shape(config.public_origin);
    const call = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const headers: OutgoingHttpHeaders = {
      authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    // Written under the canonical casing, which reaches Node's header index
    // signature, so a repeated Origin really is two headers on the wire.
    headers.Origin = origin;
    const response = await send(port, '/mcp', headers, 'other.example', 'POST', call);
    expect(response.status).toBe(403);
    expect(JSON.parse(response.body).error.message).toMatch(/origin/i);
  });
  it('serves the bare MCP path in one hop with no Host-derived redirect', async () => {
    // No Mount-style prefix here: on the library hostname POST /mcp is
    // answered directly whatever the Host carries (the content hostname is
    // covered by its own test below), and a near-miss spelling 404s instead of
    // answering 307 with an absolute Location built from an attacker-chosen Host.
    const call = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const bearer = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' };
    const direct = await send(port, '/mcp', bearer, 'other.example', 'POST', call);
    expect(direct.status).toBe(200);
    expect(direct.headers.location).toBeUndefined();
    for (const path of ['/mcp/', '//mcp', '/mcp//', '/MCP']) {
      const miss = await send(port, path, bearer, 'other.example', 'POST', call);
      expect([path, miss.status]).toEqual([path, 404]);
      expect([path, miss.headers.location]).toEqual([path, undefined]);
    }
  });
  it('answers 404 for the MCP and the library on the content hostname', async () => {
    // The content hostname (sites_public_origin) is a different application:
    // it serves only published static sites and single-file HTML. That is the
    // one Host excluded from the alias-Host acceptance above, and a credential
    // that works everywhere else gets nothing there.
    config.sites_public_origin = 'http://content.example.test';
    const call = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const bearer = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' };
    const mcp = await send(port, '/mcp', bearer, 'content.example.test', 'POST', call);
    expect(mcp.status).toBe(404);
    expect((await send(port, '/mcp', bearer, 'content.example.test')).status).toBe(404);
    // The library and its APIs are absent there too, even for an admitted
    // human whose peer and identity headers are otherwise valid.
    expect((await send(port, '/library', human(), 'content.example.test')).status).toBe(404);
    expect((await send(port, '/api/organization', human(), 'content.example.test', 'POST', '{}')).status).toBe(404);
    // Sanity: the very same MCP call still succeeds on the library hostname.
    expect((await send(port, '/mcp', bearer, `127.0.0.1:${port}`, 'POST', call)).status).toBe(200);
  });

  it('accepts a human browser write over an alias Host with a valid CSRF token', async () => {
    // Origin (not Host) is what guards a cookie-authenticated write, so an
    // alias Host must not break a legitimate write.
    const token = await csrfToken();
    const response = await send(port, '/api/organization', {
      origin: config.public_origin, 'content-type': 'application/json', 'x-csrf-token': token, ...human(),
    }, 'agora.alias.test', 'POST', JSON.stringify({ action: 'create_folder', project: 'home', folder: 'alias-host' }));
    expect(response.status).toBe(200);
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

  async function csrfToken(headers: OutgoingHttpHeaders = human()): Promise<string> {
    const response = await send(port, '/api/csrf', headers);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    return (JSON.parse(response.body) as { csrf_token: string }).csrf_token;
  }
  async function write(headers: OutgoingHttpHeaders, folder = 'rooms', host = `127.0.0.1:${port}`, targetPort = port) {
    return send(targetPort, '/api/organization', {
      origin: `http://${host}`, 'content-type': 'application/json', ...headers,
    }, host, 'POST', JSON.stringify({ action: 'create_folder', project: 'home', folder }));
  }

  it('records human:<subject> with the decoded name for library writes', async () => {
    expect((await write(human({ 'remote-groups': 'users' }))).status).toBe(403);
    const named = human({ 'remote-name': 'Jos%C3%A9%20Q.', 'remote-email': 'unverified@example.test' });
    const response = await write({ ...named, 'x-csrf-token': await csrfToken(named) });
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    const message = h.lastCommitMessage();
    expect(message).toBe(`organize: by human:${SUBJECT} (José Q.)`);
    expect(message).not.toContain('unverified@example.test');
  });

  describe('agent browser with a Nebartva domain grant', () => {
    it('may read pages, artifacts and the library', async () => {
      const note = await send(port, '/home/note.txt', agent());
      expect(note.status).toBe(200);
      expect(note.headers['cache-control']).toBe('private, no-store');
      expect((await send(port, '/library', agent())).status).toBe(200);
      expect((await send(port, '/home/note.txt', agent(), `127.0.0.1:${port}`, 'HEAD')).status).toBe(200);
    });

    it('never writes and never gets a CSRF token', async () => {
      const before = h.repoRev();
      const response = await write(agent());
      expect(response.status).toBe(403);
      expect(JSON.parse(response.body)).toEqual({ error: 'agent_read_only' });
      // Even a token minted for a human session does not let an agent write.
      expect((await write(agent({ 'x-csrf-token': await csrfToken() }))).status).toBe(403);
      expect(h.repoRev()).toBe(before);
      expect((await send(port, '/api/csrf', agent())).status).toBe(403);
    });

    it.each([
      ['the human issuer', { 'remote-issuer': ISSUER }],
      ['another issuer', { 'remote-issuer': 'https://nebartva.evil.test' }],
      ['a missing subject', { 'remote-user': undefined }],
      ['a subject outside the agent id grammar', { 'remote-user': 'Helper Agent' }],
      ['a duplicate subject', { 'remote-user': ['helper', 'scout'] }],
      ['a missing session', { 'remote-session': undefined }],
      ['missing Remote-Groups', { 'remote-groups': undefined }],
      ['a duplicate kind', { 'remote-kind': ['agent', 'agent'] }],
    ])('rejects %s with 401 authentication_required', async (_label, overrides) => {
      const response = await send(port, '/home/note.txt', agent(overrides));
      expect(response.status).toBe(401);
      expect(JSON.parse(response.body)).toEqual({ error: 'authentication_required' });
    });

    it('applies allowed_groups like a human', async () => {
      const response = await send(port, '/home/note.txt', agent({ 'remote-groups': 'users' }));
      expect(response.status).toBe(403);
      expect(JSON.parse(response.body)).toEqual({ error: 'group_not_allowed' });
    });

    it('admits a granted agent over an alias Host, and refuses an untrusted peer', async () => {
      // Host is not an identity check for an agent browser either.
      expect((await send(port, '/home/note.txt', agent(), 'other.test')).status).toBe(200);
      expect((await send(port, '/library', agent(), 'agora.internal')).status).toBe(200);
      // The peer check still decides: the same headers from another socket are
      // refused, with Agora's own Host or without it.
      config.browser!.trusted_proxy_ips = ['192.0.2.1'];
      expect((await send(port, '/home/note.txt', agent())).status).toBe(401);
      expect((await send(port, '/home/note.txt', agent(), `127.0.0.1:${port}`)).status).toBe(401);
      expect((await send(port, '/home/note.txt', agent(), 'other.test')).status).toBe(401);
    });

    it('distrusts agent headers on paths that decode to a machine route', async () => {
      expect((await send(port, '/mcp%2Ftransfers%2Fx', agent())).status).toBe(401);
    });
  });

  describe('session-bound CSRF tokens', () => {
    const forbiddenWrite = async (headers: OutgoingHttpHeaders, error = 'csrf_token_invalid',
      host = `127.0.0.1:${port}`) => {
      const before = h.repoRev();
      const response = await write(headers, 'must-not-exist', host);
      expect(response.status).toBe(403);
      expect(JSON.parse(response.body)).toEqual({ error });
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(h.repoRev()).toBe(before);
    };

    it('issues tokens only to verified humans in an allowed group', async () => {
      expect((await send(port, '/api/csrf', {})).status).toBe(401);
      expect((await send(port, '/api/csrf', human({ 'remote-groups': 'users' }))).status).toBe(403);
      expect((await send(port, '/api/csrf', { authorization: `Bearer ${TOKEN}` })).status).toBe(403);
      const body = JSON.parse((await send(port, '/api/csrf', human())).body);
      expect(body.header).toBe('x-csrf-token');
      expect(body.csrf_token).toMatch(/^[0-9]+\.[A-Za-z0-9_-]{43}$/);
    });

    it('accepts a token for the same session and rejects a missing or tampered one', async () => {
      const token = await csrfToken();
      await forbiddenWrite(human());
      await forbiddenWrite(human({ 'x-csrf-token': '' }));
      await forbiddenWrite(human({ 'x-csrf-token': [token, token] }));
      const mac = token.split('.')[1]!;
      const flipped = (mac[0] === 'A' ? 'B' : 'A') + mac.slice(1);
      await forbiddenWrite(human({ 'x-csrf-token': token.split('.')[0] + '.' + flipped }));
      await forbiddenWrite(human({ 'x-csrf-token': `${Number(token.split('.')[0]) + 60}.${mac}` }));
      expect((await write(human({ 'x-csrf-token': token }))).status).toBe(200);
      // A token stays valid for further writes in the same session until it expires.
      expect((await write(human({ 'x-csrf-token': token }), 'second')).status).toBe(200);
    });

    it('rejects tokens from another login session, human, or origin', async () => {
      const token = await csrfToken();
      await forbiddenWrite(human({ 'remote-session': 'another-session', 'x-csrf-token': token }));
      await forbiddenWrite(human({ 'remote-user': '11111111-2222-4333-8444-555555555555', 'x-csrf-token': token }));
      // The same listener reached as a different Agora origin.
      config.public_origin = `http://localhost:${port}`;
      await forbiddenWrite(human({ 'x-csrf-token': token }), 'csrf_token_invalid', `localhost:${port}`);
    });

    it('rejects expired tokens', async () => {
      const token = await csrfToken();
      h.advance(CSRF_TTL_MS + 1000);
      await forbiddenWrite(human({ 'x-csrf-token': token }));
    });

    it('rejects a token issued before a restart', async () => {
      const token = await csrfToken();
      const restarted = buildApp({
        config, store: h.store, gitops: h.gitops,
        staging: new Staging({ stagingDir: h.root + '/staging', claimMs: 30 * 60_000 }),
        repoDir: h.repoDir, version: 'test', now: h.now,
      });
      const other = serve({ fetch: restarted.app.fetch, hostname: '127.0.0.1', port: 0 });
      await new Promise<void>((resolve) => other.once('listening', resolve));
      const otherPort = (other.address() as AddressInfo).port;
      config.public_origin = `http://127.0.0.1:${otherPort}`;
      try {
        const before = h.repoRev();
        const response = await write(human({ 'x-csrf-token': token }), 'must-not-exist', `127.0.0.1:${otherPort}`, otherPort);
        expect(response.status).toBe(403);
        expect(JSON.parse(response.body)).toEqual({ error: 'csrf_token_invalid' });
        expect(h.repoRev()).toBe(before);
      } finally {
        await new Promise<void>((resolve, reject) => other.close((e) => (e ? reject(e) : resolve())));
        await restarted.knowledge.close();
      }
    });

    it('rejects cross-site and cross-origin writes even with a valid token', async () => {
      const token = await csrfToken();
      await forbiddenWrite(human({ 'x-csrf-token': token, 'sec-fetch-site': 'cross-site' }), 'forbidden');
      await forbiddenWrite(human({ 'x-csrf-token': token, 'sec-fetch-site': 'same-site' }), 'forbidden');
      const response = await send(port, '/api/organization', { ...human({ 'x-csrf-token': token }),
        origin: 'https://evil.test', 'content-type': 'application/json' }, `127.0.0.1:${port}`, 'POST',
      JSON.stringify({ action: 'create_folder', project: 'home', folder: 'must-not-exist' }));
      expect(response.status).toBe(403);
      expect((await write(human({ 'x-csrf-token': token, 'sec-fetch-site': 'same-origin' }))).status).toBe(200);
    });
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

describe('single HTML files on the content hostname', () => {
  it('redirect from the library origin and run with same-origin access only on the content hostname', async () => {
    const f = await startBundleFixture({ staticServing: true });
    try {
      await f.publishFile('planner.html', '<!doctype html><p>Synthetic planner</p>');
      await f.publishFile('notes.md', '# Synthetic notes');
      await f.publishFile('icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
      const cookie = { cookie: 'fixture_session=authenticated' };
      const mainPort = Number(new URL(f.base).port), mainHost = new URL(f.base).host;
      const sitesHost = new URL(f.staticBase).host;

      // The normal library URL (and its mixed-case spelling) redirects, keeping the query.
      const viaLibrary = await send(mainPort, '/fixture/planner.html?tab=2', cookie, mainHost);
      expect(viaLibrary.status).toBe(302);
      expect(viaLibrary.headers.location).toBe(f.staticBase + '/fixture/planner.html?tab=2');
      expect((await send(mainPort, '/Fixture/Planner.html', cookie, mainHost)).headers.location)
        .toBe(f.staticBase + '/fixture/planner.html');

      const onSites = await send(mainPort, '/fixture/planner.html?tab=2', cookie, sitesHost);
      expect(onSites.status).toBe(200);
      expect(onSites.body).toContain('Synthetic planner');
      expect(onSites.headers['content-type']).toMatch(/^text\/html/);
      expect(onSites.headers['content-security-policy']).toBe('sandbox allow-scripts allow-downloads allow-forms allow-popups allow-same-origin');
      expect(onSites.headers['referrer-policy']).toBe('no-referrer');
      expect((await send(mainPort, '/fixture/planner.html', cookie, sitesHost, 'HEAD')).status).toBe(200);
      expect((await send(mainPort, '/fixture/planner.html?raw=1', cookie, sitesHost)).status).toBe(200);

      // ?raw=1 stays on the library origin and stays sandboxed without same-origin.
      const raw = await send(mainPort, '/fixture/planner.html?raw=1', cookie, mainHost);
      expect(raw.status).toBe(200);
      expect(raw.headers['content-security-policy']).toBe('sandbox allow-scripts allow-downloads allow-forms allow-popups');
      const svg = await send(mainPort, '/fixture/icon.svg?raw=1', cookie, mainHost);
      expect(svg.headers['content-security-policy']).not.toContain('allow-same-origin');

      // The content hostname exposes nothing else: other kinds, subpaths, writes, library, APIs.
      for (const path of ['/fixture/notes.md', '/fixture/icon.svg', '/fixture/planner.html/', '/fixture/planner.html/x',
        '/', '/library', '/api/csrf', '/api/organization', '/mcp', '/upload', '/fixture', '/fixture/missing.html']) {
        expect([path, (await send(mainPort, path, cookie, sitesHost)).status]).toEqual([path, 404]);
      }
      expect((await send(mainPort, '/fixture/planner.html', { ...cookie, 'content-type': 'text/plain' }, sitesHost, 'POST', 'x')).status).toBe(404);
      // Straight to the backend, the content hostname still needs a gateway identity.
      expect((await send(Number(new URL(f.inner).port), '/fixture/planner.html', {}, sitesHost)).status).toBe(401);
      // Other single files keep their library viewers.
      expect((await send(mainPort, '/fixture/notes.md', cookie, mainHost)).status).toBe(200);
    } finally { await f.close(); }
  });

  it('stay on the library origin, sandboxed, when no content hostname is configured', async () => {
    const f = await startBundleFixture();
    try {
      await f.publishFile('planner.html', '<p>Synthetic planner</p>');
      const page = await send(Number(new URL(f.base).port), '/fixture/planner.html', { cookie: 'fixture_session=authenticated' }, new URL(f.base).host);
      expect(page.status).toBe(200);
      expect(page.headers['content-security-policy']).toBe('sandbox allow-scripts allow-downloads allow-forms allow-popups');
    } finally { await f.close(); }
  });
});

describe('CSRF token binding', () => {
  const binding = { origin: 'https://agora.example.test', issuer: ISSUER, subject: SUBJECT, session: 's1' };
  it('verifies only the exact origin, issuer, subject and session it was issued for', () => {
    let now = 1_800_000_000_000;
    const tokens = new CsrfTokens(() => now);
    const { token, expiresAt } = tokens.issue(binding);
    expect(expiresAt).toBe(now + CSRF_TTL_MS);
    expect(tokens.verify(token, binding)).toBe(true);
    expect(tokens.verify(token, { ...binding, origin: 'https://sites.example.test' })).toBe(false);
    expect(tokens.verify(token, { ...binding, issuer: 'https://id.evil.test' })).toBe(false);
    expect(tokens.verify(token, { ...binding, subject: 'other' })).toBe(false);
    expect(tokens.verify(token, { ...binding, session: 's2' })).toBe(false);
    expect(tokens.verify(undefined, binding)).toBe(false);
    expect(tokens.verify(token + '=', binding)).toBe(false);
    expect(new CsrfTokens(() => now).verify(token, binding)).toBe(false);
    now += CSRF_TTL_MS;
    expect(tokens.verify(token, binding)).toBe(false);
  });
});
