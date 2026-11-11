import { ZipFile } from 'yazl';
import * as yauzl from 'yauzl';
// Local Git/shared-engine validation with a synthetic authority. This does not
// exercise deployed Nebartva, Ilekun, or production file transfer.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFile, mkdir, chmod, symlink, stat } from 'node:fs/promises';
import { sha256, EMPTY_SHA256 } from '@oripoto/nebartva-file-transfers';
import type { Context } from 'hono';
import { AgoraTransfers, type TransferRequest, type DomainResult } from '../src/file-transfers.js';
import { buildMcpServer } from '../src/mcp-tools.js';
import { Staging } from '../src/staging.js';
import { DEFAULT_ALLOWED_EXTENSIONS } from '../src/names.js';
import type { Config } from '../src/config.js';
import { NebartvaSchema } from '../src/nebartva.js';
import { buildApp, type AppEnv } from '../src/server.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JsonObject } from '@oripoto/nebartva-file-transfers';
import { makeHarness, type Harness } from './harness.js';

// The fake authority is a stubbed global fetch; see fetch-authority.ts.
vi.mock('@oripoto/nebartva-resource', async importOriginal =>
  (await import('./fetch-authority.js')).withFetchTransport(await importOriginal()));

let h: Harness;
let transfers: AgoraTransfers;
let config: Config;
const request: TransferRequest = { context: {} as Context<AppEnv>, verified: {
  agentId: 'fixture', sessionFingerprint: 'fixture-session', grantExpiresAt: Math.floor(Date.now() / 1000) + 600,
} };
beforeEach(async () => {
  h = await makeHarness({ remote: 'none' });
  config = { port: 8700, content_expiration_enabled: false, git: { remote: '', branch: 'master', ssh_key_path: '' }, data_dir: h.root, public_origin: 'https://agora.fixture.test', max_upload_mb: 4,
    max_ttl: 30 * 86_400_000, default_ttl: 7 * 86_400_000, staging_claim: 30 * 60_000,
    allowed_extensions: [...DEFAULT_ALLOWED_EXTENSIONS], agents: [],
    nebartva: NebartvaSchema.parse({ authority_url: 'https://authority.fixture.test', service_id: 'agora', service_token: 's'.repeat(32), validation_token: 'v'.repeat(32), timeout: '5s' }),
  } as Config;
  transfers = await AgoraTransfers.create(config);
  vi.spyOn(transfers.engine.options.authority, 'authorize').mockImplementation(async input => input.verified!);
});
afterEach(async () => { await transfers.engine.close(); await h.cleanup(); });
async function upload(operation = 'agora.artifact.publish', context: JsonObject = { project: 'demo', name: 'note.txt', kind: 'auto' }, bytes = Buffer.from('fixture bytes')) {
  const descriptor = await transfers.engine.prepareUpload(request, { operation, context, filename: 'source.txt', mime_type: 'text/plain', size_bytes: bytes.length, sha256: sha256(bytes) });
  await transfers.engine.receive(request, { method: 'PUT', path_query: `/mcp/transfers/${descriptor.transfer_id}/content`, content_type: 'application/octet-stream', body_sha256: sha256(bytes) }, (async function* () { yield bytes; })());
  return descriptor.transfer_id;
}
async function mcpCall(name: string, args: object, callRequest: TransferRequest = request): Promise<DomainResult> {
  const server = buildMcpServer('fixture', { config, store: h.store, staging: new Staging({ stagingDir: `${h.root}/legacy`, claimMs: 30 * 60_000, now: Date.now }), repoDir: h.repoDir, now: Date.now, transfers, transferRequest: callRequest }, '2026.11.5');
  const client = new Client({ name: 'fixture', version: '2026.11.5' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  try { return await client.callTool({ name, arguments: args as Record<string, unknown> }) as DomainResult; }
  finally { await client.close(); await server.close(); }
}
async function downloadedBytes(id: string): Promise<Buffer> {
  let state = await transfers.engine.status(request, id);
  for (let i = 0; i < 50 && state.status === 'preparing'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10)); state = await transfers.engine.status(request, id);
  }
  expect(state.status).toBe('ready');
  const response = await transfers.engine.download(request, { method: 'GET', path_query: `/mcp/transfers/${id}/content`, content_type: 'application/octet-stream', body_sha256: EMPTY_SHA256 });
  const chunks = []; for await (const chunk of response.body) chunks.push(chunk);
  return Buffer.concat(chunks);
}
async function zipEntries(bytes: Buffer): Promise<string[]> {
  return new Promise((resolve, reject) => yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
    if (error || !zip) return reject(error ?? new Error('Invalid ZIP'));
    const names: string[] = [];
    zip.on('entry', entry => { names.push(entry.fileName); zip.readEntry(); });
    zip.on('end', () => resolve(names)); zip.on('error', reject); zip.readEntry();
  }));
}
it('publishes through a bound shared claim, consumes once, and downloads real local Git bytes', async () => {
  const id = await upload();
  const result = await mcpCall('publish_artifact', { project: 'DEMO', name: 'Note.txt', transfer_id: id, description: 'fixture' });
  expect(result.isError).not.toBe(true);
  expect(await readFile(h.store.artifactAbs('demo', 'note.txt'), 'utf8')).toBe('fixture bytes');
  expect((await transfers.engine.status(request, id)).status).toBe('consumed');
  const repeated = await mcpCall('publish_artifact', { project: 'demo', name: 'note.txt', transfer_id: id, description: 'fixture' });
  expect(repeated.isError).toBe(true);
  const descriptor = await transfers.download(request, h.store, 'demo', 'note.txt');
  let final = await transfers.engine.status(request, descriptor.transfer_id);
  for (let i = 0; i < 50 && final.status === 'preparing'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10)); final = await transfers.engine.status(request, descriptor.transfer_id);
  }
  expect(final.status).toBe('ready');
  const response = await transfers.engine.download(request, { method: 'GET', path_query: `/mcp/transfers/${descriptor.transfer_id}/content`, content_type: 'application/octet-stream', body_sha256: EMPTY_SHA256 });
  const chunks = []; for await (const chunk of response.body) chunks.push(chunk);
  expect(Buffer.concat(chunks).toString()).toBe('fixture bytes');
});
it.each(['stl', '3mf'])('publishes and downloads opaque %s originals through authenticated transfers', async ext => {
  const name = 'part.' + ext;
  const bytes = Buffer.from('opaque model bytes including invalid geometry\0');
  const descriptor = await transfers.engine.prepareUpload(request, {
    operation: 'agora.artifact.publish', context: {project:'demo',name,kind:'auto'},
    filename:name, mime_type:ext === 'stl' ? 'model/stl' : 'model/3mf', size_bytes:bytes.length,sha256:sha256(bytes),
  });
  await transfers.engine.receive(request, {method:'PUT',path_query:'/mcp/transfers/' + descriptor.transfer_id + '/content',content_type:'application/octet-stream',body_sha256:sha256(bytes)}, (async function*(){yield bytes;})());
  const result = await mcpCall('publish_artifact',{project:'demo',name,transfer_id:descriptor.transfer_id,description:'Model fixture'});
  expect(result.isError).not.toBe(true);
  expect(await readFile(h.store.artifactAbs('demo',name))).toEqual(bytes);
  const download = await transfers.download(request,h.store,'demo',name);
  expect(await downloadedBytes(download.transfer_id)).toEqual(bytes);
});
it('rejects destination substitution and session substitution without consuming the original', async () => {
  const id = await upload();
  const result = await mcpCall('publish_artifact', { project: 'other', name: 'note.txt', transfer_id: id, description: 'fixture' });
  expect(result.isError).toBe(true);
  await expect(transfers.engine.status({ ...request, verified: { ...request.verified!, sessionFingerprint: 'other-session' } }, id)).rejects.toMatchObject({ code: 'not_found' });
  expect((await transfers.engine.status(request, id)).status).toBe('ready');
});
it('keeps internal domain failures claimed while proven validation errors are reusable', async () => {
  const id = await upload();
  const input = [{ id, operation: 'agora.artifact.publish', context: { project: 'demo', name: 'note.txt', kind: 'auto' } }];
  const error = (code: string) => ({ isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ error: code }) }] });
  await transfers.runUploads(request, input, async () => error('bad_request'));
  expect((await transfers.engine.status(request, id)).status).toBe('ready');
  await expect(transfers.runUploads(request, input, async () => error('internal'))).rejects.toMatchObject({ code: 'conflict' });
  expect((await transfers.engine.status(request, id)).status).toBe('claimed');
});

it('keeps a thrown domain outcome claimed and explicitly forbids an automatic retry', async () => {
  const id = await upload();
  await expect(transfers.runUploads(request, [{ id, operation: 'agora.artifact.publish', context: { project: 'demo', name: 'note.txt', kind: 'auto' } }], async () => { throw new Error('connection lost after a possible commit'); })).rejects.toMatchObject({ code: 'conflict', retryable: false });
  expect((await transfers.engine.status(request, id)).status).toBe('claimed');
});

it('gallery creation accepts valid inputs, preserves rejected uploads, and binds later additions to their distinct operation', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlQnH0AAAAASUVORK5CYII=', 'base64');
  const context = (name: string) => ({ project: 'demo', gallery: 'launch', name });
  const good = await upload('agora.gallery.create_image', context('hero.png'), png);
  const bad = await upload('agora.gallery.create_image', context('broken.png'), Buffer.from('invalid image'));
  const result = await mcpCall('manage_gallery', { action: 'create', project: 'demo', name: 'launch', title: 'Fixture', images: [
    { name: 'hero.png', transfer_id: good, group: 'Finals' },
    { name: 'broken.png', transfer_id: bad },
    { name: 'missing.png', transfer_id: '00000000-0000-4000-8000-000000000000' },
  ] });
  expect(result.isError).not.toBe(true);
  const payload = JSON.parse(result.content[0]!.text);
  expect(payload.gallery.images).toHaveLength(1);
  expect(payload.image_errors).toHaveLength(2);
  expect((await transfers.engine.status(request, good)).status).toBe('consumed');
  expect((await transfers.engine.status(request, bad)).status).toBe('ready');
  const addition = await upload('agora.gallery.add_image', context('extra.png'), png);
  const added = await mcpCall('manage_gallery', { action: 'update', project: 'demo', name: 'launch', operations: [{ op: 'add', name: 'extra.png', transfer_id: addition }] });
  expect(added.isError).not.toBe(true);
  expect((await transfers.engine.status(request, addition)).status).toBe('consumed');
  expect(h.store.getGallery('demo', 'launch')?.images).toHaveLength(2);
  const descriptor = await transfers.download(request, h.store, 'demo', 'launch', true);
  expect((await zipEntries(await downloadedBytes(descriptor.transfer_id))).sort()).toEqual(['Finals/hero.png', 'gallery.json', 'ungrouped/extra.png']);
});

it('fails closed when Nebartva is configured without the engine and retires only the Nebartva raw upload', async () => {
  const deps = { config, store: h.store, staging: new Staging({ stagingDir: `${h.root}/legacy`, claimMs: 30 * 60_000, now: Date.now }), gitops: h.gitops, repoDir: h.repoDir, now: Date.now, version: '2026.11.5' };
  expect(() => buildApp(deps)).toThrow('requires the shared file-transfer engine');
  const { app } = buildApp({ ...deps, transfers });
  expect((await app.request('/upload', { method: 'POST', body: 'bytes' })).status).toBe(410);
  const id = await upload();
  const response = await app.request(`/mcp/transfers/${id}/content`, { method: 'PUT', body: 'bytes', headers: { 'Nebartva-Request': 'fixture', Authorization: 'Bearer forbidden', 'Content-Type': 'application/octet-stream' } });
  expect(response.status).toBe(401);
});

it('binds transfer PUTs to service-observed digests, never one read from the attestation', async () => {
  vi.restoreAllMocks(); // use the real authority adapter with a synthetic authority
  const bytes = Buffer.from('original chunk');
  const tamperedBytes = Buffer.from('tampered chunk');
  const descriptor = await transfers.engine.prepareUpload(request, { operation: 'agora.artifact.publish', context: { project: 'demo', name: 'note.txt', kind: 'auto' }, filename: 'note.txt', mime_type: 'text/plain', size_bytes: bytes.length, sha256: sha256(bytes) });
  // The synthetic authority allows only an observed request bound to the original bytes.
  const observed: { body_sha256: string; path_query: string }[] = [];
  const authority = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    observed.push(body.observed_request);
    // An unknown transfer is authenticated (identity only) before not-found.
    if (url.endsWith('/v1/request-authenticate'))
      return new Response(JSON.stringify({ version: 'nebartva.request-authentication.v1', authenticated: false, reason: 'request_mismatch', retry: false }));
    expect(body.capability).toEqual({ type: 'agora.access', payload: { resource: 'agora' }, scope: 'session' });
    return new Response(JSON.stringify(body.observed_request.body_sha256 === sha256(bytes)
      ? { version: 'nebartva.request-authorization.v1', allowed: true, grant_id: 'grant', scope: 'agent', expires_at: null, retry: false,
        principal: { agent_id: 'fixture', runtime_id: 'runtime-fixture', session_fingerprint: 'fixture-session' } }
      : { version: 'nebartva.request-authorization.v1', allowed: false, reason: 'request_mismatch', retry: false, expires_at: null }));
  });
  vi.stubGlobal('fetch', authority);
  try {
    const { app } = buildApp({ config, store: h.store, staging: new Staging({ stagingDir: `${h.root}/legacy`, claimMs: 30 * 60_000, now: Date.now }), gitops: h.gitops, repoDir: h.repoDir, now: Date.now, version: '2026.11.9', transfers });
    const put = (id: string, body: Buffer) => app.request(`/mcp/transfers/${id}/content`, { method: 'PUT', body,
      headers: { 'Nebartva-Request': 'opaque.attestation.claiming-the-original', 'Content-Type': 'application/octet-stream' } });
    // A whole-file PUT to a known upload is bound to the digest reserved by
    // prepareUpload; the streamed bytes must then match it before ready.
    const tampered = await put(descriptor.transfer_id, tamperedBytes);
    expect(observed[0]).toMatchObject({ body_sha256: sha256(bytes), path_query: `/mcp/transfers/${descriptor.transfer_id}/content` });
    expect(tampered.status).toBe(400);
    expect((await transfers.engine.status(request, descriptor.transfer_id)).status).not.toBe('ready');
    const good = await put(descriptor.transfer_id, bytes);
    expect(good.status).toBe(200);
    expect(observed[1]!.body_sha256).toBe(sha256(bytes));
    expect((await transfers.engine.status(request, descriptor.transfer_id)).status).toBe('ready');
    // Any other PUT (here an unknown ID) is buffered and bound to the digest
    // of the received bytes, so the authority refuses mismatched bytes.
    const unknown = globalThis.crypto.randomUUID();
    const unknownPut = await put(unknown, tamperedBytes);
    expect(unknownPut.status).toBe(401);
    expect(observed[2]).toMatchObject({ body_sha256: sha256(tamperedBytes), path_query: `/mcp/transfers/${unknown}/content` });
    const oversized = await put(unknown, Buffer.alloc(8 * 1024 * 1024 + 1));
    expect(oversized.status).toBe(413);
    expect(authority).toHaveBeenCalledTimes(3);
  } finally { vi.unstubAllGlobals(); }
});
it('preserves a trusted textual HTTPS origin, including host casing and explicit default port', async () => {
  const directory = `${h.root}/alternate`;
  await mkdir(directory, { mode: 0o700 });
  const service = await AgoraTransfers.create({ ...config, data_dir: directory, public_origin: 'https://AGORA.fixture.test:443' });
  try { expect(service.engine.options.origin).toBe('https://AGORA.fixture.test:443'); }
  finally { await service.engine.close(); }
});
it('rejects insecure existing domain workspaces and symlinked parents without repairing permissions', async () => {
  const directory = `${h.root}/unsafe`;
  await mkdir(directory, { mode: 0o700 });
  await mkdir(`${directory}/domain-transfers`, { mode: 0o700 });
  await chmod(`${directory}/domain-transfers`, 0o755);
  await expect(AgoraTransfers.create({ ...config, data_dir: directory })).rejects.toThrow('private owned directory');
  expect((await stat(`${directory}/domain-transfers`)).mode & 0o777).toBe(0o755);
  const alias = `${h.root}/aliased`;
  await symlink(directory, alias);
  await expect(AgoraTransfers.create({ ...config, data_dir: alias })).rejects.toThrow('Unsafe domain transfer parent');
});
it('marks download preparation failed if acquiring the repository snapshot fails', async () => {
  await h.store.publish({ project: 'demo', name: 'snapshot.txt', description: 'fixture', ttl_days: 7, content: Buffer.from('snapshot') }, 'fixture');
  vi.spyOn(h.store, 'withReadSnapshot').mockRejectedValue(new Error('lock failed'));
  const descriptor = await transfers.download(request, h.store, 'demo', 'snapshot.txt');
  let state = await transfers.engine.status(request, descriptor.transfer_id);
  for (let i = 0; i < 50 && state.status === 'preparing'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10)); state = await transfers.engine.status(request, descriptor.transfer_id);
  }
  expect(state.status).toBe('failed');
});
it('cancels a queued download producer without waiting for an unrelated repository mutation', async () => {
  await h.store.publish({ project: 'demo', name: 'queued.txt', description: 'fixture', ttl_days: 7, content: Buffer.from('queued') }, 'fixture');
  let unlock!: () => void;
  const blocked = h.gitops.withMutex(() => new Promise<void>(resolve => { unlock = resolve; }));
  await new Promise(resolve => setTimeout(resolve, 0));
  try {
    const descriptor = await transfers.download(request, h.store, 'demo', 'queued.txt');
    await transfers.engine.release(request, descriptor.transfer_id);
    await Promise.race([transfers.engine.close(), new Promise((_resolve, reject) => setTimeout(() => reject(new Error('cancelled producer hung')), 500))]);
  } finally { unlock(); await blocked; }
});

it.each(['bundle', 'static_site'] as const)('publishes and downloads a %s through its bound operation without browser URL transport', async kind => {
  const zip = new ZipFile();
  const member = kind === 'static_site' ? 'index.html' : 'note.txt';
  zip.addBuffer(Buffer.from(kind === 'static_site' ? '<html>fixture</html>' : 'fixture'), member);
  zip.end();
  const chunks: Buffer[] = []; for await (const chunk of zip.outputStream) chunks.push(Buffer.from(chunk));
  const id = await upload('agora.artifact.publish', { project: 'demo', name: 'archive', kind }, Buffer.concat(chunks));
  const result = await mcpCall('publish_artifact', { project: 'demo', name: 'archive', kind, transfer_id: id, description: 'fixture', ...(kind === 'static_site' ? { base_path: '/demo/archive/' } : {}) });
  expect(result.isError).not.toBe(true);
  expect((await transfers.engine.status(request, id)).status).toBe('consumed');
  const descriptor = await transfers.download(request, h.store, 'demo', 'archive');
  expect(await zipEntries(await downloadedBytes(descriptor.transfer_id))).toEqual([member]);
});

it.each(['timer', 'absolute_clock'])('rejects a publication whose grant expires while waiting for the Git mutation lock (%s)', async mode => {
  const id = await upload();
  let unlock!: () => void;
  const blocked = h.gitops.withMutex(() => new Promise<void>(resolve => { unlock = resolve; }));
  await new Promise(resolve => setTimeout(resolve, 0));
  const expires = Math.floor(Date.now() / 1000) + 600;
  let clock = expires * 1000 - (mode === 'timer' ? 40 : 500);
  transfers.engine.options.now = () => clock;
  const shortRequest = { ...request, verified: { ...request.verified!, grantExpiresAt: expires } };
  const publish = vi.spyOn(h.store, 'publish');
  const pending = mcpCall('publish_artifact', { project: 'demo', name: 'note.txt', transfer_id: id, description: 'fixture' }, shortRequest);
  try {
    for (let i = 0; i < 200 && publish.mock.calls.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 1));
    expect(publish).toHaveBeenCalledOnce();
    if (mode === 'timer') await new Promise(resolve => setTimeout(resolve, 70));
    else {
      expect(publish.mock.calls[0]![0].transferSignal!.aborted).toBe(false);
      clock = expires * 1000 + 1;
      unlock(); // queued native callback resumes before its timer gets a turn.
    }
    expect(h.store.get('demo', 'note.txt')).toBeUndefined();
    const result = await Promise.race([pending, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('expired admission waited behind unrelated mutation')), 500))]);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text).error.code).toBe('permission_denied');
    transfers.engine.options.now = undefined;
    expect((await transfers.engine.status(request, id)).status).toBe('ready');
  } finally { unlock(); await blocked; }
  expect(h.store.get('demo', 'note.txt')).toBeUndefined();
});

it('keeps cancellation after possible domain effects uncertain rather than restoring upload admission', async () => {
  const id = await upload();
  const cancel = new AbortController();
  transfers.engine.options.requestSignal = () => cancel.signal;
  let effectStarted = false;
  await expect(transfers.runUploads(request, [{ id, operation: 'agora.artifact.publish', context: { project: 'demo', name: 'note.txt', kind: 'auto' } }], async (_uploads, _consumed, signal) => {
    effectStarted = true;
    cancel.abort();
    expect(signal.aborted).toBe(true);
    throw new Error('request disconnected after a possible domain commit');
  })).rejects.toMatchObject({ code: 'conflict', retryable: false });
  expect(effectStarted).toBe(true);
  expect((await transfers.engine.status(request, id)).status).toBe('claimed');
});
