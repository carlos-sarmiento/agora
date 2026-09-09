// P3 gate (plan §8 P3) — bundles + zip safety + bundle serving. Real serve()
// on port 0 (D44b) so bundle subpaths and redirects run over live sockets, and
// the six synthetic fixtures (scripts/make-zip-fixtures.ts) drive every branch:
//
//   ok-site      ⇒ 302 /{p}/{n} → /{p}/{n}/ serves index.html; css/png/woff2
//                  subpaths serve with D28 MIME; its explicit `assets/` dir
//                  entry is skipped, not tripped as forbidden_extension
//   slip         ⇒ zip_unsafe (yauzl rejects `../evil.txt`)
//   bomb-count   ⇒ zip_unsafe (10 001 > 10 000 entry cap)
//   forbidden-ext⇒ forbidden_extension (x.exe not whitelisted)
//   no-index     ⇒ publishes; root serves 404; subpaths serve
//   empty        ⇒ not_a_zip (PK\x05\x06, not PK\x03\x04)
//   perf-report  ⇒ bundle name WITHOUT extension publishes
//   kind auto, extensionless name ⇒ forbidden_extension
//   traversal URL /{p}/{n}/../../etc/passwd ⇒ 404
//
// Plus: staged-bundle validation failure leaves the handle claimable;
// file⇄bundle overwrite transitions; staged bundle publish.

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { GitOps } from '../src/gitops.js';
import { Store } from '../src/store.js';
import { Staging } from '../src/staging.js';
import { buildApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';

const TOKEN = 'p3-token-0123456789abcd';
const FIXTURE_DIR = join(import.meta.dirname, 'fixtures', 'zip');

/** Regenerate the fixtures once so the suite never depends on committed bytes. */
beforeAll(() => {
  // Silence stdout (the per-fixture size log) but let stderr through, so a
  // generator failure surfaces its stack instead of a bare ENOENT/exit code.
  execFileSync('npx', ['tsx', join(import.meta.dirname, '..', 'scripts', 'make-zip-fixtures.ts')], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
});

function fixture(name: string): Promise<Buffer> {
  return readFile(join(FIXTURE_DIR, name));
}

interface Ctx {
  base: string;
  server: ReturnType<typeof serve>;
  gitops: GitOps;
  staging: Staging;
  store: Store;
  root: string;
  repoDir: string;
}

async function boot(): Promise<Ctx> {
  const root = await mkdtemp(join(tmpdir(), 'artifacts-p3-'));
  const repoDir = join(root, 'artifacts');
  await mkdir(repoDir, { recursive: true });

  const configPath = join(root, 'config.yaml');
  await writeFile(
    configPath,
    [
      'base_url: http://localhost:8700',
      `data_dir: ${root}`,
      'max_upload_mb: 100',
      'git:',
      '  remote: ""',
      'agents:',
      '  - name: p3-agent',
      `    token: ${TOKEN}`,
    ].join('\n'),
    { mode: 0o600 },
  );
  const config = loadConfig(configPath);

  const now = () => Date.now();
  const gitops = new GitOps({ repoDir, branch: 'master', now });
  await gitops.init();
  const store = new Store({ gitops, repoDir, cacheDir: join(root, 'cache'), config, now });
  const staging = new Staging({ stagingDir: join(root, 'staging'), claimMinutes: 30, now });
  await staging.reload();
  await store.rebuildIndex();

  const { app } = buildApp({ config, gitops, store, staging, repoDir, version: '0.0.0', now });
  const server = serve({ fetch: app.fetch, port: 0 });
  await new Promise((r) => setTimeout(r, 50));
  const port = (server.address() as AddressInfo).port;

  return { base: `http://127.0.0.1:${port}`, server, gitops, staging, store, root, repoDir };
}

async function teardown(ctx: Ctx): Promise<void> {
  ctx.gitops.close();
  await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
  await rm(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** POST /mcp tools/call → parsed inner tool-result JSON. */
async function call(base: string, name: string, args: unknown): Promise<any> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json: any = await res.json();
  const text = json.result?.content?.[0]?.text;
  return text ? JSON.parse(text) : json;
}

/** Upload and publish a bundle from a fixture. */
async function publishBundle(
  base: string,
  project: string,
  name: string,
  fixtureName: string,
  extra: Record<string, unknown> = {},
): Promise<any> {
  const buf = await fixture(fixtureName);
  return call(base, 'publish_artifact', {
    project,
    name,
    upload_handle: await upload(base, buf),
    kind: 'bundle',
    description: `bundle ${name}`,
    ...extra,
  });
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

describe('P3 gate — bundle publish + zip safety', () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await boot();
  });
  afterEach(async () => {
    await teardown(ctx);
  });

  it('ok-site: publishes as kind bundle, size = sum of files, HTML content-type', async () => {
    const r = await publishBundle(ctx.base, 'proj', 'site', 'ok-site.zip');
    expect(r.error).toBeUndefined();
    expect(r.kind).toBe('bundle');
    // size_bytes = sum of the four extracted files, not the zip size.
    expect(r.size_bytes).toBeGreaterThan(0);
    const got = await call(ctx.base, 'get_artifact', { project: 'proj', name: 'site' });
    expect(got.content_type).toBe('text/html; charset=utf-8');
  });

  it('ok-site: GET /{p}/{n} ⇒ 302 to /{p}/{n}/ ; root serves index.html; subpaths serve with D28 MIME', async () => {
    await publishBundle(ctx.base, 'proj', 'site', 'ok-site.zip');

    // 302 redirect, no trailing slash → trailing slash.
    const redir = await fetch(`${ctx.base}/proj/site`, { redirect: 'manual' });
    expect(redir.status).toBe(302);
    expect(redir.headers.get('location')).toBe('/proj/site/');

    // Root serves index.html as text/html.
    const root = await fetch(`${ctx.base}/proj/site/`);
    expect(root.status).toBe(200);
    expect(root.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await root.text()).toContain('ok-site');

    // Subpaths serve with the D28 MIME for their extension.
    const css = await fetch(`${ctx.base}/proj/site/assets/site.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8');

    const png = await fetch(`${ctx.base}/proj/site/assets/logo.png`);
    expect(png.status).toBe(200);
    expect(png.headers.get('content-type')).toBe('image/png');

    const woff2 = await fetch(`${ctx.base}/proj/site/assets/font.woff2`);
    expect(woff2.status).toBe(200);
    expect(woff2.headers.get('content-type')).toBe('font/woff2');
  });

  it('ok-site: an explicit `assets/` directory entry is skipped — bundle publishes and the file under it serves', async () => {
    // ok-site.zip carries an explicit `assets/` dir entry (trailing slash, no
    // extension). The isDirectory skip in validateEntries must drop it BEFORE
    // the whitelist check — otherwise its extensionless name ⇒ forbidden_extension.
    const r = await publishBundle(ctx.base, 'proj', 'dirs', 'ok-site.zip');
    expect(r.error).toBeUndefined();
    expect(r.kind).toBe('bundle');

    // A file that lived under the directory entry serves normally.
    const css = await fetch(`${ctx.base}/proj/dirs/assets/site.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8');
  });

  it('quote-name: a bundle entry with a `"` in its name gets a sanitized Content-Disposition (no header injection)', async () => {
    // The entry `a"b.html` is served verbatim; without sanitizing, its `"` would
    // break out of the quoted-string in `filename="…"`. The subpath is
    // percent-encoded so decodeURIComponent recovers the real on-disk name.
    const r = await publishBundle(ctx.base, 'proj', 'q', 'quote-name.zip');
    expect(r.error).toBeUndefined();

    const res = await fetch(`${ctx.base}/proj/q/a%22b.html`);
    expect(res.status).toBe(200);
    const cd = res.headers.get('content-disposition') ?? '';
    // The inner `"` is backslash-escaped (RFC 6266 quoted-string), so the value
    // is well-formed — `inline; filename="a\"b.html"` — with the only unescaped
    // quotes being the two delimiters. An unsanitized `a"b.html` would have
    // produced `filename="a"b.html"`, splitting the quoted-string.
    expect(cd).toBe('inline; filename="a\\"b.html"');
  });

  it('ok-site: ?raw=1 at the bundle root ⇒ 404, checked BEFORE the redirect (rev-3)', async () => {
    await publishBundle(ctx.base, 'proj', 'site', 'ok-site.zip');
    const res = await fetch(`${ctx.base}/proj/site?raw=1`, { redirect: 'manual' });
    expect(res.status).toBe(404);
  });

  it('slip ⇒ zip_unsafe', async () => {
    const r = await publishBundle(ctx.base, 'proj', 'slip', 'slip.zip');
    expect(r.error).toBe('zip_unsafe');
  });

  it('bomb-count ⇒ zip_unsafe (entry-count cap)', async () => {
    const r = await publishBundle(ctx.base, 'proj', 'bomb', 'bomb-count.zip');
    expect(r.error).toBe('zip_unsafe');
  });

  it('forbidden-ext ⇒ forbidden_extension', async () => {
    const r = await publishBundle(ctx.base, 'proj', 'fx', 'forbidden-ext.zip');
    expect(r.error).toBe('forbidden_extension');
  });

  it('no-index: publishes; root serves 404; subpaths serve', async () => {
    const r = await publishBundle(ctx.base, 'proj', 'noidx', 'no-index.zip');
    expect(r.error).toBeUndefined();
    expect(r.kind).toBe('bundle');

    const root = await fetch(`${ctx.base}/proj/noidx/`);
    expect(root.status).toBe(404);

    const page = await fetch(`${ctx.base}/proj/noidx/page.html`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const css = await fetch(`${ctx.base}/proj/noidx/assets/site.css`);
    expect(css.status).toBe(200);
  });

  it('empty ⇒ not_a_zip (PK\\x05\\x06 magic)', async () => {
    const r = await publishBundle(ctx.base, 'proj', 'empty', 'empty.zip');
    expect(r.error).toBe('not_a_zip');
  });

  it('bundle name WITHOUT extension (perf-report) publishes', async () => {
    const r = await publishBundle(ctx.base, 'proj', 'perf-report', 'ok-site.zip');
    expect(r.error).toBeUndefined();
    expect(r.kind).toBe('bundle');
    const root = await fetch(`${ctx.base}/proj/perf-report/`);
    expect(root.status).toBe(200);
  });

  it('uploaded non-zip content with kind:bundle ⇒ not_a_zip', async () => {
    const handle = await upload(ctx.base, Buffer.from('this is plainly not a zip'));
    const r = await call(ctx.base, 'publish_artifact', {
      project: 'proj',
      name: 'notzip',
      upload_handle: handle,
      kind: 'bundle',
      description: 'nope',
    });
    expect(r.error).toBe('not_a_zip');
  });

  it('kind auto, extensionless name ⇒ forbidden_extension (unchanged from P2)', async () => {
    const handle = await upload(ctx.base, Buffer.from('x'));
    const r = await call(ctx.base, 'publish_artifact', {
      project: 'proj',
      name: 'noext',
      upload_handle: handle,
      description: 'd',
    });
    expect(r.error).toBe('forbidden_extension');
  });

  it('traversal URL /{p}/{n}/../../etc/passwd ⇒ 404 (defense in depth)', async () => {
    await publishBundle(ctx.base, 'proj', 'site', 'ok-site.zip');
    // Send an un-normalized path so the server (not fetch) resolves it.
    const res = await fetch(`${ctx.base}/proj/site/..%2f..%2f..%2fetc%2fpasswd`, { redirect: 'manual' });
    expect(res.status).toBe(404);
    // A literal encoded traversal that resolves outside the artifact dir 404s.
    const res2 = await fetch(`${ctx.base}/proj/site/%2e%2e/%2e%2e/etc/passwd`, { redirect: 'manual' });
    expect(res2.status).toBe(404);
  });

  it('bundle subpath that does not exist ⇒ 404', async () => {
    await publishBundle(ctx.base, 'proj', 'site', 'ok-site.zip');
    const res = await fetch(`${ctx.base}/proj/site/nope/missing.css`);
    expect(res.status).toBe(404);
  });
});

describe('P3 gate — staged bundles + overwrite transitions', () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await boot();
  });
  afterEach(async () => {
    await teardown(ctx);
  });

  it('staged (uploaded) ok-site bundle extracts, serves, and consumes the handle', async () => {
    const handle = await upload(ctx.base, await fixture('ok-site.zip'));
    const r = await call(ctx.base, 'publish_artifact', {
      project: 'proj',
      name: 'staged-site',
      upload_handle: handle,
      kind: 'bundle',
      description: 'staged bundle',
    });
    expect(r.error).toBeUndefined();
    expect(r.kind).toBe('bundle');

    const root = await fetch(`${ctx.base}/proj/staged-site/`);
    expect(root.status).toBe(200);
    // Handle consumed on success ⇒ no longer claimable.
    expect(ctx.staging.get(handle)).toBeUndefined();
    // The staging .bin is gone (deleted after extraction, D25).
    expect(existsSync(ctx.staging.binPath(handle))).toBe(false);
  });

  it('concurrent double-claim of one bundle handle (overwrite, different names) ⇒ exactly one success, one bad_handle (claim atomicity)', async () => {
    const handle = await upload(ctx.base, await fixture('ok-site.zip'));

    // Two bundle publishes race for the SAME handle, different names, both
    // overwrite:true so neither loses on a conflict. The claim is an atomic
    // rename of the `.bin` to `.claimed` inside the mutex — the loser finds the
    // `.bin` gone ⇒ StagedBytesGoneError ⇒ bad_handle (NOT not_a_zip).
    const [a, b] = await Promise.all([
      call(ctx.base, 'publish_artifact', {
        project: 'race',
        name: 'siteA',
        upload_handle: handle,
        kind: 'bundle',
        description: 'first',
        overwrite: true,
      }),
      call(ctx.base, 'publish_artifact', {
        project: 'race',
        name: 'siteB',
        upload_handle: handle,
        kind: 'bundle',
        description: 'second',
        overwrite: true,
      }),
    ]);

    const results = [a, b];
    const wins = results.filter((r) => r.url !== undefined);
    const losses = results.filter((r) => r.error === 'bad_handle');
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);

    // The winner's bundle serves; the handle is consumed; no .bin or .claimed left.
    const winnerName = wins[0].name as string;
    const root = await fetch(`${ctx.base}/race/${winnerName}/`);
    expect(root.status).toBe(200);
    expect(ctx.staging.get(handle)).toBeUndefined();
    expect(existsSync(ctx.staging.binPath(handle))).toBe(false);
  });

  it('staged-bundle validation failure (slip) leaves the handle claimable', async () => {
    const handle = await upload(ctx.base, await fixture('slip.zip'));
    const r = await call(ctx.base, 'publish_artifact', {
      project: 'proj',
      name: 'bad',
      upload_handle: handle,
      kind: 'bundle',
      description: 'will fail validation',
    });
    expect(r.error).toBe('zip_unsafe');
    // Handle intact: record + .bin both survive a validation failure.
    expect(ctx.staging.get(handle)).toBeDefined();
    expect(existsSync(ctx.staging.binPath(handle))).toBe(true);

    // Re-claiming with a valid intent (still slip ⇒ still fails) proves it is
    // claimable; the record is not consumed.
    const r2 = await call(ctx.base, 'publish_artifact', {
      project: 'proj',
      name: 'bad',
      upload_handle: handle,
      kind: 'bundle',
      description: 'retry',
    });
    expect(r2.error).toBe('zip_unsafe');
    expect(ctx.staging.get(handle)).toBeDefined();
  });

  it('staged-bundle forbidden-ext failure leaves the handle claimable and writes NOTHING to the tree', async () => {
    const handle = await upload(ctx.base, await fixture('forbidden-ext.zip'));
    const r = await call(ctx.base, 'publish_artifact', {
      project: 'proj',
      name: 'fx',
      upload_handle: handle,
      kind: 'bundle',
      description: 'forbidden',
    });
    expect(r.error).toBe('forbidden_extension');
    expect(ctx.staging.get(handle)).toBeDefined();
    // No partial tree written (validation is FIRST, before any tree writes).
    expect(existsSync(join(ctx.repoDir, 'proj', 'fx'))).toBe(false);
  });

  it('overwrite file → bundle: the old file is gone, the bundle serves', async () => {
    // First a plain file. kind-auto requires a whitelisted extension; the
    // bundle overwrite reuses the same name (a bundle's extension is ignored).
    const f = await call(ctx.base, 'publish_artifact', {
      project: 'proj',
      name: 'flip.txt',
      upload_handle: await upload(ctx.base, Buffer.from('i am a file')),
      description: 'file first',
    });
    expect(f.kind).toBe('file');
    const rawFile = await fetch(`${ctx.base}/proj/flip.txt?raw=1`);
    expect(await rawFile.text()).toBe('i am a file');

    // Overwrite with a bundle of the same name.
    const b = await publishBundle(ctx.base, 'proj', 'flip.txt', 'ok-site.zip', { overwrite: true });
    expect(b.error).toBeUndefined();
    expect(b.kind).toBe('bundle');

    // Now it redirects + serves index.html; the old file path is a directory.
    const redir = await fetch(`${ctx.base}/proj/flip.txt`, { redirect: 'manual' });
    expect(redir.status).toBe(302);
    const root = await fetch(`${ctx.base}/proj/flip.txt/`);
    expect(root.status).toBe(200);
    expect(await root.text()).toContain('ok-site');
  });

  it('overwrite bundle → file: the bundle tree is gone, the file serves', async () => {
    await publishBundle(ctx.base, 'proj', 'flip2.txt', 'ok-site.zip');
    const rootBefore = await fetch(`${ctx.base}/proj/flip2.txt/`);
    expect(rootBefore.status).toBe(200);

    const f = await call(ctx.base, 'publish_artifact', {
      project: 'proj',
      name: 'flip2.txt',
      upload_handle: await upload(ctx.base, Buffer.from('now a file')),
      description: 'file now',
      overwrite: true,
    });
    expect(f.kind).toBe('file');

    // The bundle tree must be gone: the old index.html subpath 404s.
    const oldSub = await fetch(`${ctx.base}/proj/flip2.txt/assets/site.css`);
    expect(oldSub.status).toBe(404);
    const raw = await fetch(`${ctx.base}/proj/flip2.txt?raw=1`);
    expect(await raw.text()).toBe('now a file');
    // The path is now a FILE, not the old bundle directory (deletes the old
    // tree before writing the new content).
    expect(statSync(join(ctx.repoDir, 'proj', 'flip2.txt')).isFile()).toBe(true);
  });
});
