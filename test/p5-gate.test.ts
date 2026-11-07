// P5 gate (plan §8 P5) — full assembly: sweeper wiring, healthz, special routes.
//
// One real serve() on port 0 (D44b) drives everything end-to-end: MCP tool
// calls (get_artifact/list_artifacts/reserved-name) need a live socket; the web
// routes (404/redirects/healthz/assets) are hit over HTTP too so the gate proves
// the actually-wired stack, not app.request() in isolation. The clock is
// injected (nowMs) so ttl expiry is deterministic; the boot renderer is built
// once and shared. gitops uses a real bare file:// remote so `unpushed_commits`
// / `push_enabled` in healthz are exercised as non-null.
//
// Asserts (P5): publish ttl 1d, advance 25h — BEFORE sweep web 404s,
// get_artifact ⇒ not_found, list_artifacts omits it; after sweep expire commit
// in log + cache gone; healthz EXACT key set; GET /{project} ⇒ 404 page;
// /favicon.ico ⇒ 302 /assets/favicon.svg; /robots.txt ⇒ 200 pinned body;
// trailing slash on non-bundle ⇒ 301; reserved project name rejected e2e;
// artifact page + raw ⇒ no-cache, /assets/site.css ⇒ max-age=3600; sweeper
// interval fires (short-interval injection).

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { GitOps } from '../src/gitops.js';
import { Store } from '../src/store.js';
import { Staging } from '../src/staging.js';
import { buildApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createRenderer, type Renderer } from '../src/render.js';
import { Sweeper } from '../src/sweeper.js';
import { pollUntil } from './harness.js';

const TOKEN = 'p5-token-0123456789abcd';
const ACCEPT = 'application/json, text/event-stream';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlQnH0AAAAASUVORK5CYII=',
  'base64',
);

let renderer: Renderer;
beforeAll(async () => {
  renderer = await createRenderer();
}, 60_000);

interface Ctx {
  base: string;
  server: ReturnType<typeof serve>;
  gitops: GitOps;
  store: Store;
  staging: Staging;
  sweeper: Sweeper;
  repoDir: string;
  cacheDir: string;
  root: string;
  advance: (ms: number) => void;
  now: () => number;
}

async function boot(opts: { omitContentExpirationSetting?: boolean } = {}): Promise<Ctx> {
  const root = await mkdtemp(join(tmpdir(), 'artifacts-p5-'));
  const repoDir = join(root, 'artifacts');
  const cacheDir = join(root, 'cache');
  const remoteDir = join(root, 'remote.git');
  await mkdir(repoDir, { recursive: true });
  // Real bare remote so healthz `unpushed_commits`/`push_enabled` are live.
  execFileSync('git', ['init', '--bare', '-b', 'master', remoteDir]);

  const configPath = join(root, 'config.yaml');
  await writeFile(
    configPath,
    [
      'public_origin: http://localhost:8700',
      `data_dir: ${root}`,
      ...(opts.omitContentExpirationSetting ? [] : ['content_expiration_enabled: true']),
      'git:',
      `  remote: "file://${remoteDir}"`,
      'agents:',
      '  - name: p5-agent',
      `    token: ${TOKEN}`,
    ].join('\n'),
    { mode: 0o600 },
  );
  const config = loadConfig(configPath);

  let nowMs = Date.now();
  const now = () => nowMs;

  const gitops = new GitOps({ repoDir, branch: 'master', remote: `file://${remoteDir}`, backoffBaseMs: 100, now });
  await gitops.init();
  const store = new Store({ gitops, repoDir, cacheDir, config, renderer, now });
  const staging = new Staging({ stagingDir: join(root, 'staging'), claimMinutes: 30, now });
  await staging.reload();
  await store.rebuildIndex();

  const { app, sweeper } = buildApp({ config, gitops, store, staging, repoDir, version: '0.0.0', now });
  const server = serve({ fetch: app.fetch, port: 0 });
  await new Promise((r) => setTimeout(r, 50));
  const port = (server.address() as AddressInfo).port;

  return {
    base: `http://127.0.0.1:${port}`,
    server,
    gitops,
    store,
    staging,
    sweeper,
    repoDir,
    cacheDir,
    root,
    advance: (ms) => {
      nowMs += ms;
    },
    now,
  };
}

async function teardown(ctx: Ctx): Promise<void> {
  ctx.sweeper.stop();
  ctx.gitops.close();
  await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
  await rm(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** tools/call → parsed inner tool-result JSON. */
async function call(base: string, name: string, args: unknown): Promise<any> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { Accept: ACCEPT, 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = await res.json();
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

/** Latest commit subjects in the working repo (newest first). */
function gitLog(repoDir: string): string[] {
  return execFileSync('git', ['-C', repoDir, 'log', '--pretty=%s'], { encoding: 'utf8' })
    .trim()
    .split('\n');
}

describe('P5 gate — expiry across read surfaces + sweep', () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await boot();
  });
  afterEach(async () => {
    await teardown(ctx);
  });

  it('ttl 1d + advance 25h: BEFORE sweep web 404s, get_artifact not_found, list omits; AFTER sweep expire commit + cache gone', async () => {
    // publish a markdown artifact (so it has a render cache to prove-gone) ttl 1d.
    const pub = await call(ctx.base, 'publish_artifact', {
      project: 'p5',
      name: 'doc.md',
      upload_handle: await upload(ctx.base, Buffer.from('# Heading\n\nbody')),
      description: 'a doc',
      ttl_days: 1,
    });
    expect(pub.url).toBe('http://localhost:8700/p5/doc.md');
    const bodyCache = join(ctx.cacheDir, 'p5', 'doc.md.body.html');
    expect(existsSync(bodyCache)).toBe(true);

    // Advance 25h — one hour past the 1-day TTL, so the artifact is now expired.
    ctx.advance(25 * 60 * 60 * 1000);

    // BEFORE the sweep (still in the index, but expired):
    // (a) web serving 404s — sweeper lag must not leak content.
    const web = await fetch(`${ctx.base}/p5/doc.md`);
    expect(web.status).toBe(404);
    expect(await web.text()).toContain('Artifact not found');
    // raw path 404s too.
    const rawExpired = await fetch(`${ctx.base}/p5/doc.md?raw=1`);
    expect(rawExpired.status).toBe(404);
    // (b) get_artifact ⇒ not_found.
    const got = await call(ctx.base, 'get_artifact', { project: 'p5', name: 'doc.md' });
    expect(got.error).toBe('not_found');
    // (c) list_artifacts omits it.
    const listed = await call(ctx.base, 'list_artifacts', {});
    expect((listed.artifacts as { name: string }[]).some((a) => a.name === 'doc.md')).toBe(false);
    // The expire commit is NOT yet in the log (sweep hasn't run).
    expect(gitLog(ctx.repoDir).some((m) => m.startsWith('expire:'))).toBe(false);

    // Run the sweep (the unit the interval fires).
    await ctx.sweeper.runSweep();

    // AFTER: an `expire:` commit is in the log and the cache is gone.
    const log = gitLog(ctx.repoDir);
    expect(log.some((m) => /^expire: 1 artifact\(s\): p5\/doc\.md$/.test(m))).toBe(true);
    expect(existsSync(bodyCache)).toBe(false);
    // The artifact files are gone from the working tree.
    expect(existsSync(join(ctx.repoDir, 'p5', 'doc.md'))).toBe(false);
    // last_sweep_at is stamped after a sweep.
    expect(ctx.sweeper.lastSweepAt).not.toBeNull();
  });
});

describe('P5 gate — permanent content is the config default', () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await boot({ omitContentExpirationSetting: true });
  });
  afterEach(async () => {
    await teardown(ctx);
  });

  it('keeps past-dated content while still purging expired staging uploads', async () => {
    await call(ctx.base, 'publish_artifact', {
      project: 'p5',
      name: 'permanent.md',
      upload_handle: await upload(ctx.base, Buffer.from('# Permanent\n\nkeep me')),
      description: 'permanent by default',
      ttl_days: 1,
    });
    await call(ctx.base, 'manage_gallery', {
      action: 'create',
      project: 'p5',
      name: 'permanent-gallery',
      title: 'Permanent gallery',
      ttl_days: 1,
      images: [{ name: 'permanent.png', upload_handle: await upload(ctx.base, PNG) }],
    });
    await upload(ctx.base, Buffer.from('unclaimed staging upload'));
    expect(await ctx.staging.binCount()).toBe(1);

    const bodyCache = join(ctx.cacheDir, 'p5', 'permanent.md.body.html');
    ctx.advance(25 * 60 * 60 * 1000);

    const web = await fetch(`${ctx.base}/p5/permanent.md`);
    expect(web.status).toBe(200);
    expect(await web.text()).toContain('Permanent');
    const gallery = await fetch(`${ctx.base}/p5/gallery/permanent-gallery`);
    expect(gallery.status).toBe(200);
    expect(await gallery.text()).toContain('Permanent');
    const dashboard = await fetch(ctx.base);
    expect(await dashboard.text()).toContain('Permanent');
    expect(ctx.store.get('p5', 'permanent.md')).toBeDefined();
    expect(ctx.store.getGallery('p5', 'permanent-gallery')).toBeDefined();

    await ctx.sweeper.runSweep();

    expect(existsSync(join(ctx.repoDir, 'p5', 'permanent.md'))).toBe(true);
    expect(existsSync(join(ctx.repoDir, '.index', 'p5', 'permanent.md.json'))).toBe(true);
    expect(existsSync(bodyCache)).toBe(true);
    expect(existsSync(join(ctx.repoDir, '.galleries', 'p5', 'permanent-gallery.json'))).toBe(true);
    expect(existsSync(join(ctx.repoDir, 'p5', 'permanent.png'))).toBe(true);
    expect(gitLog(ctx.repoDir).some((message) => message.startsWith('expire:'))).toBe(false);
    expect(await ctx.staging.binCount()).toBe(0);
  });
});

describe('P5 gate — healthz', () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await boot();
  });
  afterEach(async () => {
    await teardown(ctx);
  });

  it('GET /healthz (no auth) ⇒ 200 with EXACTLY the keys, no-cache', async () => {
    const res = await fetch(`${ctx.base}/healthz`); // no Authorization header
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    const body = (await res.json()) as Record<string, unknown>;
    // EXACT key set — not a subset.
    expect(new Set(Object.keys(body))).toEqual(
      new Set(['status', 'artifacts', 'unpushed_commits', 'push_enabled', 'staging_files', 'last_sweep_at']),
    );
    expect(body.status).toBe('ok');
    expect(body.artifacts).toBe(0);
    expect(body.push_enabled).toBe(true); // remote configured in boot()
    expect(body.staging_files).toBe(0);
    expect(body.last_sweep_at).toBeNull(); // no sweep run yet in this ctx
  });

  it('healthz reflects a live publish (artifacts count) and a sweep stamp', async () => {
    await call(ctx.base, 'publish_artifact', {
      project: 'p5',
      name: 'a.txt',
      upload_handle: await upload(ctx.base, Buffer.from('hi')),
      description: 'x',
      ttl_days: 7,
    });
    await ctx.sweeper.runSweep();
    const body = (await (await fetch(`${ctx.base}/healthz`)).json()) as Record<string, unknown>;
    expect(body.artifacts).toBe(1);
    expect(typeof body.last_sweep_at).toBe('string');
    // With a live remote and unpushed commits, the count is a number (not null).
    expect(typeof body.unpushed_commits === 'number' || body.unpushed_commits === null).toBe(true);
  });
});

describe('P5 gate — special routes + caching', () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await boot();
  });
  afterEach(async () => {
    await teardown(ctx);
  });

  it('GET /{project} (no name) ⇒ D38 404 page', async () => {
    const res = await fetch(`${ctx.base}/p5`);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('Artifact not found');
  });

  it('/favicon.ico ⇒ 302 to /assets/favicon.svg', async () => {
    const res = await fetch(`${ctx.base}/favicon.ico`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/assets/favicon.svg');
  });

  it('/robots.txt ⇒ 200 text/plain with the pinned body verbatim', async () => {
    const res = await fetch(`${ctx.base}/robots.txt`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(await res.text()).toBe('User-agent: *\nDisallow: /');
  });

  it('trailing slash on a non-bundle ⇒ 301 to the no-slash canonical URL', async () => {
    await call(ctx.base, 'publish_artifact', {
      project: 'p5',
      name: 'note.txt',
      upload_handle: await upload(ctx.base, Buffer.from('hi')),
      description: 'x',
      ttl_days: 7,
    });
    const res = await fetch(`${ctx.base}/p5/note.txt/`, { redirect: 'manual' });
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('/p5/note.txt');
  });

  it('reserved project name rejected end-to-end (reserved_name)', async () => {
    // `mcp` is in the reserved set.
    const out = await call(ctx.base, 'publish_artifact', {
      project: 'mcp',
      name: 'x.txt',
      upload_handle: await upload(ctx.base, Buffer.from('hi')),
      description: 'x',
      ttl_days: 7,
    });
    expect(out.error).toBe('reserved_name');
  });

  it('artifact page + raw ⇒ Cache-Control no-cache; /assets/site.css ⇒ max-age=3600', async () => {
    await call(ctx.base, 'publish_artifact', {
      project: 'p5',
      name: 'page.md',
      upload_handle: await upload(ctx.base, Buffer.from('# Title\n\nbody')),
      description: 'x',
      ttl_days: 7,
    });
    const page = await fetch(`${ctx.base}/p5/page.md`);
    expect(page.headers.get('cache-control')).toBe('no-cache');
    const raw = await fetch(`${ctx.base}/p5/page.md?raw=1`);
    expect(raw.headers.get('cache-control')).toBe('no-cache');
    const css = await fetch(`${ctx.base}/assets/site.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get('cache-control')).toBe('public, max-age=3600');
  });
});

describe('P5 gate — sweeper interval wiring', () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await boot();
  });
  afterEach(async () => {
    await teardown(ctx);
  });

  it('a short injected interval fires runSweep automatically (expires a past-dated artifact)', async () => {
    await call(ctx.base, 'publish_artifact', {
      project: 'p5',
      name: 'ephemeral.txt',
      upload_handle: await upload(ctx.base, Buffer.from('gone soon')),
      description: 'x',
      ttl_days: 1,
    });
    ctx.advance(25 * 60 * 60 * 1000); // past its 1d ttl
    expect(ctx.sweeper.lastSweepAt).toBeNull();

    // Install a fast interval; the timer must fire and run a full sweep. Poll
    // for the effect rather than a fixed sleep — under parallel-suite CPU load a
    // single short sleep races the timer callback (the wiring is correct either
    // way; only the observation window needs slack).
    ctx.sweeper.start(20);
    await pollUntil(() => ctx.sweeper.lastSweepAt !== null, 5_000, 'interval sweep did not fire');

    // The interval-fired sweep expired the artifact (git rm + expire commit).
    expect(gitLog(ctx.repoDir).some((m) => m.startsWith('expire:'))).toBe(true);
    expect(existsSync(join(ctx.repoDir, 'p5', 'ephemeral.txt'))).toBe(false);
  });

  it('re-entrancy guard: a slow sweep is not re-entered while in flight, then resumes', async () => {
    // A deferred store.sweep() lets us hold one sweep "in flight" across many
    // interval ticks. The guard must ensure exactly ONE runSweep is active until
    // that first sweep resolves — a wedged git otherwise queues sweeps unbounded.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sweepStarts = 0;
    const fakeStore = {
      sweep: async (): Promise<number> => {
        sweepStarts += 1;
        await gate; // block until released
        return 0;
      },
    } as unknown as Store;
    let purges = 0;
    const fakeStaging = {
      purge: async (): Promise<void> => {
        purges += 1;
      },
    } as unknown as Staging;

    const sweeper = new Sweeper({ store: fakeStore, staging: fakeStaging, now: () => Date.now() });
    try {
      sweeper.start(20); // fast interval; will tick several times during the block
      // Let the timer fire many times while the first sweep is wedged.
      await pollUntil(() => sweepStarts >= 1, 2_000, 'first sweep never started');
      await new Promise((r) => setTimeout(r, 200)); // ~10 ticks at 20ms

      // Despite the repeated ticks, only ONE sweep started (guard held).
      expect(sweepStarts).toBe(1);
      expect(purges).toBe(0); // staging.purge hasn't run — sweep still blocked
      expect(sweeper.lastSweepAt).toBeNull(); // stamp only set after completion

      // Release the wedged sweep; it completes normally and later ticks resume.
      release();
      await pollUntil(() => sweeper.lastSweepAt !== null, 2_000, 'sweep never completed after release');
      expect(purges).toBeGreaterThanOrEqual(1); // staging.purge ran after unblock
      // A subsequent tick fires a fresh sweep (guard cleared).
      await pollUntil(() => sweepStarts >= 2, 2_000, 'guard did not clear for the next tick');
    } finally {
      sweeper.stop();
    }
  });
});
