// The OpenAPI document is public and describes every registered route.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgoraTransfers } from '../src/file-transfers.js';
import { Staging } from '../src/staging.js';
import { DEFAULT_ALLOWED_EXTENSIONS } from '../src/names.js';
import type { Config } from '../src/config.js';
import { NebartvaSchema } from '../src/nebartva.js';
import { buildApp, OPENAPI_PATH } from '../src/server.js';
import { openApiDocument } from '../src/openapi.js';
import { makeHarness, type Harness } from './harness.js';

let h: Harness;
let transfers: AgoraTransfers;
let app: ReturnType<typeof buildApp>['app'];
beforeEach(async () => {
  h = await makeHarness({ remote: 'none' });
  // Browser protection is on and no proxy identity is presented, so any path
  // that is not exempted answers 401.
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

describe('the OpenAPI document', () => {
  it('answers GET and HEAD without credentials', async () => {
    expect(OPENAPI_PATH).toBe('/.well-known/openapi.json');
    const get = await app.request(OPENAPI_PATH);
    expect(get.status).toBe(200);
    expect(get.headers.get('content-type')).toMatch(/^application\/json/);
    expect(get.headers.get('cache-control')).toBe('public, max-age=300');
    const body = await get.json() as { openapi: string };
    expect(body).toEqual(JSON.parse(JSON.stringify(openApiDocument)));
    expect(body.openapi).toMatch(/^3\./);
    const head = await app.request(OPENAPI_PATH, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await head.text()).toBe('');
    expect((await app.request('/library')).status).toBe(401);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('rejects %s with 405', async (method) => {
    const response = await app.request(OPENAPI_PATH, { method });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
  });

  it.each(['/.well-known/openapi.json/', '/.well-known/openapi.jsonx', '/.well-known/openapi', '/.well-known/', '/openapi.json', '/api/openapi.json', '/docs'])('does not exempt %s', async (path) => {
    expect((await app.request(path)).status).toBe(401);
  });

  it('describes every registered route and nothing else', () => {
    // Registered patterns that are middleware, method fallbacks or always 404.
    const fallbacks = new Set(['ALL /*', 'ALL /.well-known/nebartva/validate', 'ALL /.well-known/nebartva/revocations', `ALL ${OPENAPI_PATH}`, 'GET /mcp', 'DELETE /mcp', 'GET /:project']);
    const mounts: Record<string, string[]> = {
      'ALL /mcp/transfers/*': ['GET /mcp/transfers/{transfer_id}/content', 'PUT /mcp/transfers/{transfer_id}/content', 'PUT /mcp/transfers/{transfer_id}/chunks/{index}', 'POST /mcp/transfers/{transfer_id}/complete'],
      'ALL /assets/*': ['GET /assets/{path}'],
    };
    const served = new Set<string>();
    for (const route of app.routes) {
      const key = `${route.method} ${route.path}`;
      if (fallbacks.has(key)) continue;
      if (mounts[key]) { mounts[key].forEach((r) => served.add(r)); continue; }
      expect(route.method, `unmapped route ${key}`).not.toBe('ALL');
      served.add(`${route.method} ${route.path.replace(/:(\w+)/g, '{$1}').replace(/\/\*$/, '/{path}')}`);
    }
    const documented = new Set(Object.entries(openApiDocument.paths).flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${path}`)));
    expect([...served].sort()).toEqual([...documented].sort());
  });
});
