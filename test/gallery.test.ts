import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yauzl from 'yauzl';
import { GitOps } from '../src/gitops.js';
import { Store } from '../src/store.js';
import { Staging } from '../src/staging.js';
import { buildApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { uniqueZipFolder } from '../src/gallery.js';

it('keeps gallery ZIP folders inside the archive root and distinct', () => {
  const used = new Set<string>();
  expect(['.', '..', '/', 'GROUP', 'group'].map(group => uniqueZipFolder(group, used)))
    .toEqual(['group', 'group-2', 'group-3', 'GROUP-4', 'group-5']);
});

const TOKEN = 'gallery-token-0123456789';
const ACCEPT = 'application/json, text/event-stream';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlQnH0AAAAASUVORK5CYII=',
  'base64',
);

interface Ctx {
  base: string;
  server: ReturnType<typeof serve>;
  gitops: GitOps;
  store: Store;
  staging: Staging;
  root: string;
  repoDir: string;
  advance(ms: number): void;
}

async function boot(): Promise<Ctx> {
  const root = await mkdtemp(join(tmpdir(), 'agora-gallery-'));
  const repoDir = join(root, 'artifacts');
  await mkdir(repoDir, { recursive: true });
  const configPath = join(root, 'config.yaml');
  await writeFile(
    configPath,
    [
      'public_origin: http://localhost:8700',
      `data_dir: ${root}`,
      'content_expiration_enabled: true',
      'git:',
      '  remote: ""',
      'agents:',
      '  gallery-agent:',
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
  const staging = new Staging({ stagingDir: join(root, 'staging'), claimMs: 30 * 60_000, now });
  await staging.reload();
  await store.rebuildIndex();
  const { app } = buildApp({ config, gitops, store, staging, repoDir, version: '0.0.0', now });
  const server = serve({ fetch: app.fetch, port: 0 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    server,
    gitops,
    store,
    staging,
    root,
    repoDir,
    advance(ms: number) {
      nowMs += ms;
    },
  };
}

async function teardown(ctx: Ctx): Promise<void> {
  ctx.gitops.close();
  await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
  await rm(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

async function call(base: string, name: string, args: unknown): Promise<any> {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      Accept: ACCEPT,
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const envelope: any = await response.json();
  const text = envelope.result?.content?.[0]?.text;
  return text ? JSON.parse(text) : envelope;
}

async function upload(base: string, bytes: Buffer): Promise<string> {
  const response = await fetch(`${base}/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: bytes,
  });
  return ((await response.json()) as { handle: string }).handle;
}

async function zipEntries(bytes: Buffer): Promise<string[]> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error ?? new Error('zip did not open'));
      const entries: string[] = [];
      zip.on('entry', (entry) => {
        entries.push(entry.fileName);
        zip.readEntry();
      });
      zip.on('end', () => resolve(entries));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

describe('Gallery', () => {
  let ctx: Ctx;

  beforeEach(async () => {
    ctx = await boot();
  });

  afterEach(async () => {
    await teardown(ctx);
  });

  it('publishes valid images, reports invalid inputs, and exposes page/artifact/ZIP surfaces', async () => {
    const validHandle = await upload(ctx.base, PNG);
    const invalidHandle = await upload(ctx.base, Buffer.from('not actually a png'));
    const created = await call(ctx.base, 'manage_gallery', {
      action: 'create',
      project: 'demo',
      name: 'launch',
      title: 'Launch Contact Sheet',
      description: 'Selected frames',
      metadata: { client: 'Agora', reviewed: true },
      images: [
        {
          name: 'hero.png',
          upload_handle: validHandle,
          caption: 'Hero frame',
          group: 'Finals',
          metadata: { score: 9 },
        },
        { name: 'broken.png', upload_handle: invalidHandle },
      ],
    });

    expect(created.gallery.url).toBe('http://localhost:8700/demo/gallery/launch');
    expect(created.gallery.images).toHaveLength(1);
    expect(created.image_errors).toMatchObject([{ name: 'broken.png', error: 'invalid_image' }]);
    expect(ctx.staging.get(validHandle)).toBeUndefined();
    expect(ctx.staging.get(invalidHandle)).toBeDefined();

    const artifact = await call(ctx.base, 'get_artifact', { project: 'demo', name: 'hero.png' });
    expect(artifact.url).toBe('http://localhost:8700/demo/hero.png');
    expect(artifact.gallery).toEqual({ project: 'demo', name: 'launch' });

    const page = await fetch(`${ctx.base}/demo/gallery/launch`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Launch Contact Sheet');
    expect(html).toContain('Hero frame');
    expect(html).toContain('data-gallery-lightbox');

    const raw = await fetch(`${ctx.base}/demo/hero.png?raw=1`);
    expect(Buffer.from(await raw.arrayBuffer())).toEqual(PNG);

    // An <img> embedding the canonical URL gets the bytes; a navigation gets the viewer.
    const embedded = await fetch(`${ctx.base}/demo/hero.png`, { headers: { 'Sec-Fetch-Dest': 'image' } });
    expect(embedded.status).toBe(200);
    expect(embedded.headers.get('content-type')).toBe('image/png');
    expect(embedded.headers.get('vary')).toContain('Sec-Fetch-Dest');
    expect(Buffer.from(await embedded.arrayBuffer())).toEqual(PNG);
    const viewer = await fetch(`${ctx.base}/demo/hero.png`, { headers: { 'Sec-Fetch-Dest': 'document' } });
    expect(viewer.headers.get('content-type')).toContain('text/html');
    expect(viewer.headers.get('vary')).toContain('Sec-Fetch-Dest');
    expect(await viewer.text()).toContain('hero.png?raw=1');

    // An <audio>/<video> probe gets range responses on the canonical URL.
    const wav = Buffer.from(Array.from({ length: 64 }, (_, i) => i));
    const published = await call(ctx.base, 'publish_artifact', {
      project: 'demo', name: 'tone.wav', upload_handle: await upload(ctx.base, wav), description: 'Tone',
    });
    expect(published.url).toBe('http://localhost:8700/demo/tone.wav');
    const probe = await fetch(`${ctx.base}/demo/tone.wav`, { headers: { 'Sec-Fetch-Dest': 'audio', Range: 'bytes=0-1' } });
    expect(probe.status).toBe(206);
    expect(probe.headers.get('content-range')).toBe('bytes 0-1/64');
    expect(probe.headers.get('content-length')).toBe('2');
    expect(probe.headers.get('accept-ranges')).toBe('bytes');
    expect(Buffer.from(await probe.arrayBuffer())).toEqual(wav.subarray(0, 2));
    const seek = await fetch(`${ctx.base}/demo/tone.wav`, { headers: { 'Sec-Fetch-Dest': 'audio', Range: 'bytes=60-' } });
    expect(seek.status).toBe(206);
    expect(seek.headers.get('content-range')).toBe('bytes 60-63/64');
    expect(Buffer.from(await seek.arrayBuffer())).toEqual(wav.subarray(60));
    const beyond = await fetch(`${ctx.base}/demo/tone.wav`, { headers: { 'Sec-Fetch-Dest': 'audio', Range: 'bytes=64-' } });
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get('content-range')).toBe('bytes */64');
    const audioViewer = await fetch(`${ctx.base}/demo/tone.wav`);
    expect(audioViewer.headers.get('content-type')).toContain('text/html');
    expect(audioViewer.headers.get('vary')).toContain('Sec-Fetch-Dest');

    const zipResponse = await fetch(`${ctx.base}/demo/gallery/launch/download.zip`);
    expect(zipResponse.status).toBe(200);
    expect(zipResponse.headers.get('content-type')).toBe('application/zip');
    const entries = await zipEntries(Buffer.from(await zipResponse.arrayBuffer()));
    expect(entries).toContain('Finals/hero.png');
    expect(entries).toContain('gallery.json');

    const dashboard = await (await fetch(ctx.base)).text();
    expect(dashboard).toContain('data-kind="gallery"');
    expect(dashboard).toContain('Launch Contact Sheet');
  });

  it('keeps gallery-owned artifacts immutable through artifact tools and cascades deletion', async () => {
    const handle = await upload(ctx.base, PNG);
    await call(ctx.base, 'manage_gallery', {
      action: 'create',
      project: 'demo',
      name: 'owned',
      title: 'Owned',
      images: [{ name: 'owned.png', upload_handle: handle }],
    });

    const deletedArtifact = await call(ctx.base, 'delete_artifact', {
      project: 'demo',
      name: 'owned.png',
    });
    expect(deletedArtifact.error).toBe('bad_request');

    const expiry = await call(ctx.base, 'update_expiry', {
      project: 'demo',
      name: 'owned.png',
      ttl_days: 14,
    });
    expect(expiry.error).toBe('bad_request');

    const deletedGallery = await call(ctx.base, 'manage_gallery', {
      action: 'delete',
      project: 'demo',
      name: 'owned',
    });
    expect(deletedGallery.deleted).toBe(true);
    expect(existsSync(join(ctx.repoDir, 'demo', 'owned.png'))).toBe(false);
    expect((await fetch(`${ctx.base}/demo/owned.png`)).status).toBe(404);
    expect((await fetch(`${ctx.base}/demo/gallery/owned`)).status).toBe(404);
  });

  it('applies update operation batches atomically and leaves failed add handles claimable', async () => {
    await call(ctx.base, 'manage_gallery', {
      action: 'create',
      project: 'demo',
      name: 'edits',
      title: 'Edits',
      images: [{ name: 'a.png', upload_handle: await upload(ctx.base, PNG) }],
    });
    const addHandle = await upload(ctx.base, PNG);

    const failed = await call(ctx.base, 'manage_gallery', {
      action: 'update',
      project: 'demo',
      name: 'edits',
      operations: [
        { op: 'add', name: 'b.png', upload_handle: addHandle },
        { op: 'remove', name: 'missing.png' },
      ],
    });
    expect(failed.error).toBe('not_found');
    expect(ctx.staging.get(addHandle)).toBeDefined();
    expect((await call(ctx.base, 'get_gallery', { project: 'demo', name: 'edits' })).images)
      .toHaveLength(1);

    const updated = await call(ctx.base, 'manage_gallery', {
      action: 'update',
      project: 'demo',
      name: 'edits',
      operations: [
        { op: 'add', name: 'b.png', upload_handle: addHandle, group: 'Second' },
        { op: 'update_image', name: 'a.png', caption: 'First image', group: 'First' },
        { op: 'update_gallery', title: 'Edited gallery', metadata: { pass: 2 } },
      ],
    });
    expect(updated.gallery.title).toBe('Edited gallery');
    expect(updated.gallery.images.map((image: { name: string }) => image.name)).toEqual(['a.png', 'b.png']);
    expect(ctx.staging.get(addHandle)).toBeUndefined();
  });

  it('sanitizes SVG before storing or serving it', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)" viewBox="0 0 10 10">' +
      '<script>alert(1)</script><foreignObject><p>bad</p></foreignObject>' +
      '<path d="M0 0L10 10" stroke="red"/></svg>',
    );
    await call(ctx.base, 'manage_gallery', {
      action: 'create',
      project: 'demo',
      name: 'vectors',
      title: 'Vectors',
      images: [{ name: 'safe.svg', upload_handle: await upload(ctx.base, svg) }],
    });

    const raw = await (await fetch(`${ctx.base}/demo/safe.svg?raw=1`)).text();
    expect(raw).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(raw).toContain('<path');
    expect(raw).not.toContain('script');
    expect(raw).not.toContain('foreignObject');
    expect(raw).not.toContain('onload');
  });

  it('renames owned artifacts, updates shared expiry, and rebuilds both indexes', async () => {
    await call(ctx.base, 'manage_gallery', {
      action: 'create',
      project: 'demo',
      name: 'rename',
      title: 'Rename',
      images: [{ name: 'before.png', upload_handle: await upload(ctx.base, PNG) }],
    });
    const updated = await call(ctx.base, 'manage_gallery', {
      action: 'update',
      project: 'demo',
      name: 'rename',
      operations: [
        { op: 'rename', name: 'before.png', new_name: 'after.png' },
        { op: 'set_expiry', ttl_days: 14 },
      ],
    });
    expect(updated.gallery.images[0].name).toBe('after.png');
    expect((await fetch(`${ctx.base}/demo/before.png`)).status).toBe(404);
    expect((await fetch(`${ctx.base}/demo/after.png?raw=1`)).status).toBe(200);
    expect(ctx.store.get('demo', 'after.png')?.expires_at).toBe(updated.gallery.expires_at);

    await ctx.store.rebuildIndex();
    expect(ctx.store.getGallery('demo', 'rename')?.images[0]?.name).toBe('after.png');
    expect(ctx.store.get('demo', 'after.png')?.gallery).toEqual({ project: 'demo', name: 'rename' });
  });

  it('skips gallery sidecars with malformed image entries during index rebuild', async () => {
    const timestamp = new Date().toISOString();
    const sidecarDir = join(ctx.repoDir, '.galleries', 'demo');
    await mkdir(sidecarDir, { recursive: true });
    await writeFile(
      join(sidecarDir, 'malformed.json'),
      JSON.stringify({
        schema: 1,
        project: 'demo',
        name: 'malformed',
        title: 'Malformed',
        description: '',
        metadata: {},
        images: [null, 42, { name: 'missing-fields.png' }],
        created_by: 'gallery-agent',
        updated_by: 'gallery-agent',
        created_at: timestamp,
        updated_at: timestamp,
        expires_at: timestamp,
      }, null, 2) + '\n',
    );

    await expect(ctx.store.rebuildIndex()).resolves.toBeUndefined();
    expect(ctx.store.getGallery('demo', 'malformed')).toBeUndefined();
  });

  it('rolls back an incomplete gallery update during startup recovery', async () => {
    await call(ctx.base, 'manage_gallery', {
      action: 'create',
      project: 'demo',
      name: 'recover-rollback',
      title: 'Recover rollback',
      images: [
        { name: 'keep-a.png', upload_handle: await upload(ctx.base, PNG) },
        { name: 'keep-b.png', upload_handle: await upload(ctx.base, PNG) },
      ],
    });

    // Simulate a crash after updateGallery staged one removal but before it
    // wrote the replacement gallery sidecar (the transaction marker).
    await ctx.gitops.removeTracked([
      'demo/keep-a.png',
      '.index/demo/keep-a.png.json',
    ]);

    await ctx.gitops.recover();
    await ctx.store.rebuildIndex();

    expect(existsSync(join(ctx.repoDir, 'demo', 'keep-a.png'))).toBe(true);
    expect(ctx.store.getGallery('demo', 'recover-rollback')?.images.map((image) => image.name))
      .toEqual(['keep-a.png', 'keep-b.png']);
  });

  it('commits a complete gallery update during startup recovery', async () => {
    await call(ctx.base, 'manage_gallery', {
      action: 'create',
      project: 'demo',
      name: 'recover-forward',
      title: 'Recover forward',
      images: [
        { name: 'remove.png', upload_handle: await upload(ctx.base, PNG) },
        { name: 'remain.png', upload_handle: await upload(ctx.base, PNG) },
      ],
    });

    const current = ctx.store.getGallery('demo', 'recover-forward')!;
    await ctx.gitops.removeTracked([
      'demo/remove.png',
      '.index/demo/remove.png.json',
    ]);
    await writeFile(
      join(ctx.repoDir, '.galleries', 'demo', 'recover-forward.json'),
      JSON.stringify({
        ...current,
        images: current.images.filter((image) => image.name !== 'remove.png'),
        updated_at: new Date(Date.parse(current.updated_at) + 1_000).toISOString(),
      }, null, 2) + '\n',
    );

    await ctx.gitops.recover();
    await ctx.store.rebuildIndex();

    expect(existsSync(join(ctx.repoDir, 'demo', 'remove.png'))).toBe(false);
    expect(ctx.store.getGallery('demo', 'recover-forward')?.images.map((image) => image.name))
      .toEqual(['remain.png']);
  });

  it('rolls back a gallery update with a truncated transaction marker', async () => {
    await call(ctx.base, 'manage_gallery', {
      action: 'create',
      project: 'demo',
      name: 'recover-invalid-marker',
      title: 'Recover invalid marker',
      images: [
        { name: 'restore.png', upload_handle: await upload(ctx.base, PNG) },
        { name: 'still-here.png', upload_handle: await upload(ctx.base, PNG) },
      ],
    });

    await ctx.gitops.removeTracked([
      'demo/restore.png',
      '.index/demo/restore.png.json',
    ]);
    // Simulate a crash in a pre-atomic writer after truncating the final marker.
    await writeFile(
      join(ctx.repoDir, '.galleries', 'demo', 'recover-invalid-marker.json'),
      '{"schema": 1',
    );

    await ctx.gitops.recover();
    await ctx.store.rebuildIndex();

    expect(existsSync(join(ctx.repoDir, 'demo', 'restore.png'))).toBe(true);
    expect(ctx.store.getGallery('demo', 'recover-invalid-marker')?.images.map((image) => image.name))
      .toEqual(['restore.png', 'still-here.png']);
  });

  it('expires a gallery and all owned artifacts in one sweep', async () => {
    await call(ctx.base, 'manage_gallery', {
      action: 'create',
      project: 'demo',
      name: 'short',
      title: 'Short lived',
      ttl_days: 1,
      images: [{ name: 'short.png', upload_handle: await upload(ctx.base, PNG) }],
    });
    ctx.advance(2 * 86_400_000);
    expect(ctx.store.getGallery('demo', 'short')).toBeUndefined();
    expect(ctx.store.get('demo', 'short.png')).toBeUndefined();

    await ctx.store.sweep();
    expect(existsSync(join(ctx.repoDir, '.galleries', 'demo', 'short.json'))).toBe(false);
    expect(existsSync(join(ctx.repoDir, 'demo', 'short.png'))).toBe(false);
  });
});
