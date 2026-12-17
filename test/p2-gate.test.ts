// MCP + upload gate — the vitest half of scripts/gate-p2.sh: a REAL serve()
// on port 0 so /mcp and /upload have live Node sockets. Covers: streamed 60 MB
// upload ⇒ sha256 match after claim; > cap upload ⇒ 413 + no staging file
// left; handle purge after an injected-clock advance. Plus MCP tool coverage
// backing the shell gate (initialize, tool list, invalid_ttl, conflict,
// bad_handle) so the guarantees are re-checkable without the bash script.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { GitOps } from '../src/gitops.js';
import { Store } from '../src/store.js';
import { Staging } from '../src/staging.js';
import { buildApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';

const TOKEN = 'p2-token-0123456789abcd';
const ACCEPT = 'application/json, text/event-stream';

interface Ctx {
  base: string;
  server: ReturnType<typeof serve>;
  gitops: GitOps;
  staging: Staging;
  store: Store;
  root: string;
  advance(ms: number): void;
  now(): number;
}

async function boot(opts: { claimMinutes?: number } = {}): Promise<Ctx> {
  const root = await mkdtemp(join(tmpdir(), 'artifacts-p2-'));
  const repoDir = join(root, 'artifacts');
  await mkdir(repoDir, { recursive: true });

  const configPath = join(root, 'config.yaml');
  await writeFile(
    configPath,
    [
      'public_origin: http://localhost:8700',
      `data_dir: ${root}`,
      'max_upload_mb: 100',
      `staging_claim: ${opts.claimMinutes ?? 30}m`,
      'git:',
      '  remote: ""',
      'agents:',
      '  p2-agent:',
      `    token: ${TOKEN}`,
    ].join('\n'),
    { mode: 0o600 },
  );
  const config = loadConfig(configPath);

  let nowMs = Date.now();
  const now = () => nowMs;

  const gitops = new GitOps({ repoDir, branch: 'master', now });
  await gitops.init();
  const store = new Store({ gitops, repoDir, cacheDir: join(root, 'cache'), config, now });
  const staging = new Staging({
    stagingDir: join(root, 'staging'),
    claimMs: config.staging_claim,
    now,
  });
  await staging.reload();
  await store.rebuildIndex();

  const { app } = buildApp({ config, gitops, store, staging, repoDir, version: '0.0.0', now });
  const server = serve({ fetch: app.fetch, port: 0 });
  await new Promise((r) => setTimeout(r, 50));
  const port = (server.address() as AddressInfo).port;

  return {
    base: `http://127.0.0.1:${port}`,
    server,
    gitops,
    staging,
    store,
    root,
    advance: (ms) => {
      nowMs += ms;
    },
    now,
  };
}

async function teardown(ctx: Ctx): Promise<void> {
  ctx.gitops.close();
  await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
  await rm(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** POST /mcp with the dual Accept header + bearer; returns parsed JSON. */
async function mcp(base: string, body: unknown, token = TOKEN): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      Accept: ACCEPT,
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

/** tools/call → parsed inner tool-result JSON. */
async function call(base: string, name: string, args: unknown): Promise<any> {
  const { json } = await mcp(base, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const text = json.result?.content?.[0]?.text;
  return text ? JSON.parse(text) : json;
}

/** Upload raw bytes ⇒ handle. */
async function upload(base: string, buf: Buffer): Promise<string> {
  const up = await fetch(`${base}/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: buf,
  });
  const { handle } = (await up.json()) as { handle: string };
  return handle;
}

describe('P2 gate — MCP endpoint + tools (real serve, port 0)', () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await boot();
  });
  afterEach(async () => {
    await teardown(ctx);
  });

  it('POST /mcp without the dual Accept header ⇒ 406', async () => {
    const res = await fetch(`${ctx.base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(res.status).toBe(406);
  });

  it('initialize + tools/list returns the artifact and gallery tool surface', async () => {
    const init = await mcp(ctx.base, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
    });
    expect(init.status).toBe(200);
    expect(init.json.result.protocolVersion).toBeDefined();
    expect(init.json.result.capabilities.extensions).toEqual({
      'io.modelcontextprotocol/skills': {},
    });

    const list = await mcp(ctx.base, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const names = (list.json.result.tools as { name: string }[]).map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'browse_knowledge', 'search_knowledge', 'read_document',
        'write_document', 'edit_document', 'organize_knowledge',
        'list_comments', 'add_comment', 'reply_comment', 'set_comment_status',
        'delete_artifact',
        'get_artifact',
        'get_gallery',
        'list_artifacts',
        'list_galleries',
        'manage_gallery',
        'publish_artifact',
        'update_expiry',
      ].sort(),
    );
  });

  it('answers a server/discover probe with a JSON-RPC error, not an HTTP failure', async () => {
    // MCP 2026-07-28 clients probe server/discover first and fall back to
    // initialize on a JSON-RPC error; an HTTP 4xx/5xx would be fatal.
    const probe = await mcp(ctx.base, { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} });
    expect(probe.status).toBe(200);
    expect(probe.json.id).toBe(1);
    // The SDK may implement the method later; until then it is Method not found.
    if (!('result' in probe.json)) expect(probe.json.error.code).toBe(-32601);
  });

  it('serves the Agora skill with a verified complete manifest', async () => {
    const listed = await mcp(ctx.base, {
      jsonrpc: '2.0', id: 1, method: 'skills/list', params: {},
    });
    const skill = listed.json.result.skills[0] as {
      uri: string;
      frontmatter: { name: string };
      resources: { digest: string; size: number }[];
    };
    expect(listed.json.result.resultType).toBe('complete');
    expect(skill.frontmatter.name).toBe('agora');
    const read = await mcp(ctx.base, {
      jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: skill.uri },
    });
    const bytes = Buffer.from(read.json.result.contents[0].text as string);
    expect(skill.resources[0]).toEqual({
      uri: skill.uri,
      digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      size: bytes.byteLength,
    });
  });

  it('wrong bearer ⇒ 401 {"error":"unauthorized"}', async () => {
    const res = await mcp(ctx.base, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, 'nope-token-xxxxxxxxxxxx');
    expect(res.status).toBe(401);
    expect(res.json.error).toBe('unauthorized');
  });

  it('GET and DELETE /mcp ⇒ 405 JSON-RPC -32000', async () => {
    for (const method of ['GET', 'DELETE']) {
      const res = await fetch(`${ctx.base}/mcp`, { method, headers: { Accept: ACCEPT } });
      expect(res.status).toBe(405);
      const j = (await res.json()) as { error: { code: number } };
      expect(j.error.code).toBe(-32000);
    }
  });

  it('publish upload_handle ⇒ url; raw bytes match', async () => {
    const handle = await upload(ctx.base, Buffer.from('hello world'));
    const pub = await call(ctx.base, 'publish_artifact', {
      project: 'p2',
      name: 'hello.txt',
      upload_handle: handle,
      description: 'a greeting',
    });
    expect(pub.url).toBe('http://localhost:8700/p2/hello.txt');
    expect(pub.kind).toBe('file');
    const raw = await fetch(`${ctx.base}/p2/hello.txt?raw=1`);
    expect(await raw.text()).toBe('hello world');
    expect(raw.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(raw.headers.get('cache-control')).toBe('no-cache');
  });

  it('.md uploaded bytes ⇒ stored kind markdown', async () => {
    const handle = await upload(ctx.base, Buffer.from('# hi'));
    const pub = await call(ctx.base, 'publish_artifact', {
      project: 'p2',
      name: 'doc.md',
      upload_handle: handle,
      description: 'markdown',
    });
    expect(pub.kind).toBe('markdown');
  });

  it('no content arg ⇒ bad_request', async () => {
    const r = await call(ctx.base, 'publish_artifact', { project: 'p2', name: 'x.txt', description: 'd' });
    expect(r.error).toBe('bad_request');
  });

  it('only upload_handle is exposed as a publish_artifact content parameter', async () => {
    const list = await mcp(ctx.base, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const publish = (list.json.result.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[]).find(
      (tool) => tool.name === 'publish_artifact',
    );
    expect(publish?.inputSchema.properties).toHaveProperty('upload_handle');
    expect(publish?.inputSchema.properties).not.toHaveProperty('content_text');
  });

  it('ttl_days 40 ⇒ invalid_ttl (proves handler validation)', async () => {
    const handle = await upload(ctx.base, Buffer.from('x'));
    const r = await call(ctx.base, 'publish_artifact', {
      project: 'p2',
      name: 'ttl.txt',
      upload_handle: handle,
      description: 'd',
      ttl_days: 40,
    });
    expect(r.error).toBe('invalid_ttl');
  });

  it('extensionless name ⇒ forbidden_extension', async () => {
    const handle = await upload(ctx.base, Buffer.from('x'));
    const r = await call(ctx.base, 'publish_artifact', {
      project: 'p2',
      name: 'noext',
      upload_handle: handle,
      description: 'd',
    });
    expect(r.error).toBe('forbidden_extension');
  });

  it('reserved project name ⇒ reserved_name', async () => {
    const handle = await upload(ctx.base, Buffer.from('x'));
    const r = await call(ctx.base, 'publish_artifact', {
      project: 'mcp',
      name: 'x.txt',
      upload_handle: handle,
      description: 'd',
    });
    expect(r.error).toBe('reserved_name');
  });

  it('kind:bundle without upload_handle ⇒ bad_request', async () => {
    const r = await call(ctx.base, 'publish_artifact', {
      project: 'p2',
      name: 'site',
      description: 'd',
      kind: 'bundle',
    });
    expect(r.error).toBe('bad_request');
  });

  it('conflict carries existing metadata; overwrite:true succeeds', async () => {
    await call(ctx.base, 'publish_artifact', {
      project: 'p2',
      name: 'dup.txt',
      upload_handle: await upload(ctx.base, Buffer.from('one')),
      description: 'first',
    });
    const conflict = await call(ctx.base, 'publish_artifact', {
      project: 'p2',
      name: 'dup.txt',
      upload_handle: await upload(ctx.base, Buffer.from('two')),
      description: 'second',
    });
    expect(conflict.error).toBe('conflict');
    expect(conflict.existing.description).toBe('first');

    const over = await call(ctx.base, 'publish_artifact', {
      project: 'p2',
      name: 'dup.txt',
      upload_handle: await upload(ctx.base, Buffer.from('two')),
      description: 'second',
      overwrite: true,
    });
    expect(over.url).toBeDefined();
    const raw = await fetch(`${ctx.base}/p2/dup.txt?raw=1`);
    expect(await raw.text()).toBe('two');
  });

  it('get_artifact and list_artifacts round-trip', async () => {
    await call(ctx.base, 'publish_artifact', {
      project: 'p2',
      name: 'g.txt',
      upload_handle: await upload(ctx.base, Buffer.from('g')),
      description: 'gettable',
    });
    const got = await call(ctx.base, 'get_artifact', { project: 'p2', name: 'g.txt' });
    expect(got.url).toBe('http://localhost:8700/p2/g.txt');
    expect(got.description).toBe('gettable');

    const listed = await call(ctx.base, 'list_artifacts', { project: 'p2' });
    expect(listed.artifacts.some((a: any) => a.name === 'g.txt')).toBe(true);
  });

  it('update_expiry without ttl_days ⇒ invalid_ttl', async () => {
    await call(ctx.base, 'publish_artifact', {
      project: 'p2',
      name: 'u.txt',
      upload_handle: await upload(ctx.base, Buffer.from('u')),
      description: 'd',
    });
    const r = await call(ctx.base, 'update_expiry', { project: 'p2', name: 'u.txt' });
    expect(r.error).toBe('invalid_ttl');
  });

  it('delete_artifact removes it', async () => {
    await call(ctx.base, 'publish_artifact', {
      project: 'p2',
      name: 'd.txt',
      upload_handle: await upload(ctx.base, Buffer.from('d')),
      description: 'd',
    });
    const del = await call(ctx.base, 'delete_artifact', { project: 'p2', name: 'd.txt' });
    expect(del.deleted).toBe(true);
    const raw = await fetch(`${ctx.base}/p2/d.txt?raw=1`);
    expect(raw.status).toBe(404);
  });
});

describe('P2 gate — upload endpoint (real serve, streaming)', () => {
  let ctx: Ctx;
  afterEach(async () => {
    await teardown(ctx);
  });

  it('60 MB streamed upload ⇒ sha256 match after claim', async () => {
    ctx = await boot();
    // Build 60 MB of deterministic-ish random bytes and its digest.
    const chunkCount = 60;
    const chunk = randomBytes(1024 * 1024); // 1 MB
    const hash = createHash('sha256');
    for (let i = 0; i < chunkCount; i++) hash.update(chunk);
    const expectedDigest = hash.digest('hex');

    // Stream the body so node-server counts bytes over real sockets.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < chunkCount; i++) controller.enqueue(new Uint8Array(chunk));
        controller.close();
      },
    });
    const up = await fetch(`${ctx.base}/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: stream,
      duplex: 'half',
    });
    expect(up.status).toBe(200);
    const upJson = (await up.json()) as { handle: string; size_bytes: number };
    expect(upJson.size_bytes).toBe(chunkCount * 1024 * 1024);

    const pub = await call(ctx.base, 'publish_artifact', {
      project: 'big',
      name: 'blob.pdf',
      upload_handle: upJson.handle,
      description: 'a large blob',
    });
    expect(pub.url).toBeDefined();

    // Fetch the raw bytes back and digest them.
    const raw = await fetch(`${ctx.base}/big/blob.pdf?raw=1`);
    const buf = Buffer.from(await raw.arrayBuffer());
    expect(buf.byteLength).toBe(chunkCount * 1024 * 1024);
    expect(createHash('sha256').update(buf).digest('hex')).toBe(expectedDigest);
  }, 30_000); // moves 60 MB over real sockets; ~2.4s warm but drifts past the 5s default cold.

  it('> cap upload ⇒ 413 + no staging file left', async () => {
    ctx = await boot(); // max_upload_mb: 100
    const oneMb = randomBytes(1024 * 1024);
    // 101 MB > 100 MB cap.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 101; i++) controller.enqueue(new Uint8Array(oneMb));
        controller.close();
      },
    });
    const up = await fetch(`${ctx.base}/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: stream,
      duplex: 'half',
    }).catch((e) => ({ status: 0, err: e }) as unknown as Response);
    // Some runtimes surface the 413 response; the server always deletes the
    // partial regardless. Assert the staging dir has no leftover .bin.
    if ('status' in up && up.status !== 0) {
      expect(up.status).toBe(413);
      const j = (await up.json()) as { error: string; max_mb: number };
      expect(j.error).toBe('too_large');
      expect(j.max_mb).toBe(100);
    }
    const stagingDir = join(ctx.root, 'staging');
    const files = await readdir(stagingDir).catch(() => [] as string[]);
    expect(files.filter((f) => f.endsWith('.bin'))).toHaveLength(0);
  }, 30_000); // streams 101 MB to trip the cap; ~1.3s warm but drifts cold.

  it('handle purge after injected-clock advance ⇒ bad_handle', async () => {
    ctx = await boot({ claimMinutes: 30 });
    const body = randomBytes(1024);
    const up = await fetch(`${ctx.base}/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body,
    });
    const { handle } = (await up.json()) as { handle: string };
    expect(ctx.staging.get(handle)).toBeDefined();

    // Advance past the 30-minute claim window and purge.
    ctx.advance(31 * 60_000);
    const purged = await ctx.staging.purge();
    expect(purged).toBe(1);
    expect(ctx.staging.get(handle)).toBeUndefined();

    // The handle is now unclaimable.
    const r = await call(ctx.base, 'publish_artifact', {
      project: 'big',
      name: 'gone.pdf',
      upload_handle: handle,
      description: 'd',
    });
    expect(r.error).toBe('bad_handle');
  });

  it('concurrent double-claim of one handle ⇒ exactly one success, one bad_handle (rename atomicity)', async () => {
    ctx = await boot();
    const body = randomBytes(4096);
    const up = await fetch(`${ctx.base}/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body,
    });
    const { handle } = (await up.json()) as { handle: string };

    // Two publishes race for the SAME handle, different names. The store mutex
    // serializes them, but the rename IS the claim: the loser's rename finds the
    // `.bin` gone ⇒ the record is consumed by the winner ⇒ bad_handle.
    const [a, b] = await Promise.all([
      call(ctx.base, 'publish_artifact', {
        project: 'race',
        name: 'a.pdf',
        upload_handle: handle,
        description: 'first',
      }),
      call(ctx.base, 'publish_artifact', {
        project: 'race',
        name: 'b.pdf',
        upload_handle: handle,
        description: 'second',
      }),
    ]);

    const results = [a, b];
    const wins = results.filter((r) => r.url !== undefined);
    const losses = results.filter((r) => r.error === 'bad_handle');
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);

    // The winner's bytes are intact; the record is gone.
    const winnerName = wins[0].name as string;
    const raw = await fetch(`${ctx.base}/race/${winnerName}?raw=1`);
    expect(raw.status).toBe(200);
    expect(Buffer.from(await raw.arrayBuffer()).equals(body)).toBe(true);
    expect(ctx.staging.get(handle)).toBeUndefined();
  });

  it('publish failure AFTER the rename ⇒ bytes rolled back to staging, handle still claimable', async () => {
    ctx = await boot();
    const body = randomBytes(2048);
    const up = await fetch(`${ctx.base}/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body,
    });
    const { handle } = (await up.json()) as { handle: string };

    // Force the commit to throw ONCE — after store.publish has already renamed
    // the `.bin` into the tree. The rollback path must rename it back so the
    // handle stays claimable and the bytes are not lost.
    const realCommit = ctx.gitops.commit.bind(ctx.gitops);
    let broken = true;
    ctx.gitops.commit = async (msg: string) => {
      if (broken) {
        broken = false;
        throw new Error('forced commit failure');
      }
      return realCommit(msg);
    };

    const failed = await call(ctx.base, 'publish_artifact', {
      project: 'recov',
      name: 'blob.pdf',
      upload_handle: handle,
      description: 'will fail once',
    });
    // N7: a fault AFTER the handle passes resolveForRead surfaces as internal,
    // never bad_handle (bad_handle is reserved for unknown/consumed handles and
    // the lost rename-claim race).
    expect(failed.error).toBe('internal');
    // Handle survived: record intact, `.bin` back in staging.
    expect(ctx.staging.get(handle)).toBeDefined();

    // Re-claim now succeeds and the bytes match — nothing was lost.
    const ok = await call(ctx.base, 'publish_artifact', {
      project: 'recov',
      name: 'blob.pdf',
      upload_handle: handle,
      description: 'retry',
    });
    expect(ok.url).toBeDefined();
    const raw = await fetch(`${ctx.base}/recov/blob.pdf?raw=1`);
    expect(raw.status).toBe(200);
    expect(Buffer.from(await raw.arrayBuffer()).equals(body)).toBe(true);
    expect(ctx.staging.get(handle)).toBeUndefined();
  });

  it('orphaned .bin (no record) purges under the injected clock (N6)', async () => {
    ctx = await boot({ claimMinutes: 30 });
    // Write a stray .bin with NO record — simulates a crash mid-upload.
    const stagingDir = join(ctx.root, 'staging');
    await mkdir(stagingDir, { recursive: true });
    const orphan = join(stagingDir, 'orphan-handle.bin');
    await writeFile(orphan, randomBytes(512));

    // Younger than the window (injected clock has not advanced) ⇒ survives.
    expect(await ctx.staging.purge()).toBe(0);
    expect((await readdir(stagingDir)).includes('orphan-handle.bin')).toBe(true);

    // Advance past the window ⇒ the orphan is purged by the injected-clock check.
    ctx.advance(31 * 60_000);
    expect(await ctx.staging.purge()).toBe(1);
    expect((await readdir(stagingDir)).includes('orphan-handle.bin')).toBe(false);
  });
});
