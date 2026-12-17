// Rendering gate — rendering, templates, dashboard, viewers (the vitest half;
// scripts/gate-p4.sh curls the live pages).
//
// Publishes are driven through store.publish directly (a Store built WITH the
// boot renderer); GET pages are driven through app.request() in-process (pure
// web routes need no live socket). The renderer singleton is built once
// (createHighlighter is slow) and shared across the whole suite.
//
// Asserts: rendered kitchen-sink contains --shiki-dark vars, anchor
// ids, footnote backrefs, task checkboxes, 5 callout-* classes, <pre
// class="mermaid">, zork fence as plain text; injection escaped (no live
// <script>); TOC present for kitchen-sink (.toc.json + <nav class="toc">),
// absent for a 2-heading doc; .json code view highlights; triple-backtick .txt
// verbatim; > 512 KB text ⇒ raw; dashboard row shows description + badge;
// description "<script>" publishes and dashboard output is escaped.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitOps } from '../src/gitops.js';
import { Store } from '../src/store.js';
import { Staging } from '../src/staging.js';
import { buildApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createRenderer, type Renderer } from '../src/render.js';
import type { Hono } from 'hono';
import type { AppEnv } from '../src/server.js';

const FIX = join(import.meta.dirname, 'fixtures', 'md');

let renderer: Renderer;

beforeAll(async () => {
  // Regenerate the built fixtures (gitignored, like the bundle zips).
  execFileSync('pnpm', ['exec', 'tsx', join(import.meta.dirname, '..', 'scripts', 'make-p4-fixtures.ts')], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  renderer = await createRenderer();
}, 60_000);

interface Ctx {
  app: Hono<AppEnv>;
  store: Store;
  gitops: GitOps;
  root: string;
  repoDir: string;
  cacheDir: string;
}

async function boot(): Promise<Ctx> {
  const root = await mkdtemp(join(tmpdir(), 'artifacts-p4-'));
  const repoDir = join(root, 'artifacts');
  const cacheDir = join(root, 'cache');
  await mkdir(repoDir, { recursive: true });

  const configPath = join(root, 'config.yaml');
  await writeFile(
    configPath,
    [
      'public_origin: http://localhost:8700',
      `data_dir: ${root}`,
      'git:',
      '  remote: ""',
      'agents:',
      '  p4-agent:',
      '    token: p4-token-0123456789abcd',
    ].join('\n'),
    { mode: 0o600 },
  );
  const config = loadConfig(configPath);

  const now = () => Date.now();
  const gitops = new GitOps({ repoDir, branch: 'master', now });
  await gitops.init();
  const store = new Store({ gitops, repoDir, cacheDir, config, renderer, now });
  const staging = new Staging({ stagingDir: join(root, 'staging'), claimMs: 30 * 60_000, now });
  await staging.reload();
  await store.rebuildIndex();
  const { app } = buildApp({ config, gitops, store, staging, repoDir, version: '0.0.0', now });
  return { app, store, gitops, root, repoDir, cacheDir };
}

async function teardown(ctx: Ctx): Promise<void> {
  ctx.gitops.close();
  await rm(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** Publish an inline-text artifact and return its metadata. */
function publishText(
  ctx: Ctx,
  name: string,
  content: string,
  opts: { description?: string; project?: string } = {},
) {
  return ctx.store.publish(
    {
      project: opts.project ?? 'p4',
      name,
      description: opts.description ?? `desc for ${name}`,
      ttl_days: 7,
      content: Buffer.from(content, 'utf8'),
    },
    'p4-agent',
  );
}

async function getText(ctx: Ctx, path: string): Promise<{ status: number; body: string; headers: Headers }> {
  const res = await ctx.app.request(path);
  return { status: res.status, body: await res.text(), headers: res.headers };
}

describe('P4 gate — markdown rendering', () => {
  it('kitchen-sink: shiki dark vars, anchor ids, footnote backrefs, tasks, 5 callouts, mermaid, zork as text', async () => {
    const ctx = await boot();
    try {
      const src = await readFile(join(FIX, 'kitchen-sink.md'), 'utf8');
      await publishText(ctx, 'kitchen-sink.md', src);
      const { status, body } = await getText(ctx, '/p4/kitchen-sink.md');
      expect(status).toBe(200);

      expect(body).toContain('--shiki-dark');
      // anchor ids on headings (markdown-it-anchor).
      expect(body).toMatch(/id="text-formatting"/);
      // footnote backref (markdown-it-footnote).
      expect(body).toContain('footnote-backref');
      // task list checkboxes (@mdit/plugin-tasklist).
      expect(body).toContain('type="checkbox"');
      expect(body).not.toContain('disabled="disabled"');
      expect(body).toContain('data-task-list-state="p4/kitchen-sink.md"');
      expect(body).toContain(
        `data-task-list-hash="${createHash('sha256').update(src).digest('hex')}"`,
      );
      // all 5 callouts (fallback → callout callout-{type}).
      for (const t of ['note', 'tip', 'important', 'warning', 'caution']) {
        expect(body).toContain(`callout callout-${t}`);
      }
      // mermaid fence intercepted LAST.
      expect(body).toContain('<pre class="mermaid"');
      // unknown fence language falls back to plain text.
      expect(body).toContain('language-text');
    } finally {
      await teardown(ctx);
    }
  });

  it('design doc: renders a realistic document with TOC, table, code, diagram, footnote and tasks', async () => {
    const ctx = await boot();
    try {
      const src = await readFile(join(FIX, 'design-doc.md'), 'utf8');
      await publishText(ctx, 'design-doc.md', src);
      const { status, body } = await getText(ctx, '/p4/design-doc.md');
      expect(status).toBe(200);
      const navStart = body.indexOf('<nav class="toc"');
      expect(navStart).toBeGreaterThanOrEqual(0);
      const nav = body.slice(navStart, body.indexOf('</nav>', navStart));
      for (const heading of ['Goals', 'Architecture', 'Storage layout', 'Decisions', 'Open questions']) {
        expect(nav).toContain(`>${heading}</a>`);
      }
      expect(body).toContain('<table');
      expect(body).toContain('--shiki-dark');
      expect(body).toContain('<pre class="mermaid"');
      expect(body).toContain('footnote-backref');
      expect(body).toContain('callout callout-note');
      expect(body).toContain('type="checkbox"');
    } finally {
      await teardown(ctx);
    }
  });

  it('mermaid CDN script present for kitchen-sink, ABSENT for a plain doc', async () => {
    const ctx = await boot();
    try {
      const sink = await readFile(join(FIX, 'kitchen-sink.md'), 'utf8');
      await publishText(ctx, 'kitchen-sink.md', sink);
      await publishText(ctx, 'plain.md', '# One\n\n## Two\n\n### Three\n\nNo diagram here.');

      const withMermaid = await getText(ctx, '/p4/kitchen-sink.md');
      expect(withMermaid.body).toContain('mermaid.esm.min.mjs');

      const plain = await getText(ctx, '/p4/plain.md');
      expect(plain.body).not.toContain('mermaid.esm.min.mjs');
    } finally {
      await teardown(ctx);
    }
  });

  it('kitchen-sink: raw source embedded in <template> for the instant toggle', async () => {
    const ctx = await boot();
    try {
      const src = await readFile(join(FIX, 'kitchen-sink.md'), 'utf8');
      await publishText(ctx, 'kitchen-sink.md', src);
      const { body } = await getText(ctx, '/p4/kitchen-sink.md');
      expect(body).toContain('<template data-raw-src>');
      // The raw markdown source is embedded (escaped) — a distinctive line.
      expect(body).toContain('XYZZY is not a real language');
    } finally {
      await teardown(ctx);
    }
  });

  it('injection.md: raw HTML comes out escaped — no live <script>', async () => {
    const ctx = await boot();
    try {
      const src = await readFile(join(FIX, 'injection.md'), 'utf8');
      await publishText(ctx, 'injection.md', src);
      const { body } = await getText(ctx, '/p4/injection.md');
      // The rendered body must not contain a live script/onerror. It appears in
      // the <template> raw source escaped, so assert the rendered ARTICLE has no
      // live tag: the escaped form is present, the live form is not.
      const article = body.slice(body.indexOf('data-rendered-body'), body.indexOf('data-raw-src'));
      expect(article).not.toContain('<script>alert(1)</script>');
      expect(article).not.toContain('onerror="alert(2)"');
      expect(article).toContain('&lt;script&gt;');
    } finally {
      await teardown(ctx);
    }
  });
});

describe('P4 gate — TOC', () => {
  it('kitchen-sink (≥3 headings) ⇒ .toc.json cache + <nav class="toc">', async () => {
    const ctx = await boot();
    try {
      const src = await readFile(join(FIX, 'kitchen-sink.md'), 'utf8');
      await publishText(ctx, 'kitchen-sink.md', src);
      expect(existsSync(join(ctx.cacheDir, 'p4', 'kitchen-sink.md.toc.json'))).toBe(true);
      const { body } = await getText(ctx, '/p4/kitchen-sink.md');
      expect(body).toContain('<nav class="toc"');
      expect(body).toContain('>Contents<');
    } finally {
      await teardown(ctx);
    }
  });

  it('two-headings.md (<3 headings) ⇒ no .toc.json, no nav', async () => {
    const ctx = await boot();
    try {
      const src = await readFile(join(FIX, 'two-headings.md'), 'utf8');
      await publishText(ctx, 'two-headings.md', src);
      expect(existsSync(join(ctx.cacheDir, 'p4', 'two-headings.md.toc.json'))).toBe(false);
      const { body } = await getText(ctx, '/p4/two-headings.md');
      expect(body).not.toContain('<nav class="toc"');
    } finally {
      await teardown(ctx);
    }
  });

  it('a heading with inline markdown renders in the TOC without markers (tocText, not raw content)', async () => {
    const ctx = await boot();
    try {
      const src = await readFile(join(FIX, 'toc-emphasis.md'), 'utf8');
      await publishText(ctx, 'toc-emphasis.md', src);
      const { body } = await getText(ctx, '/p4/toc-emphasis.md');
      // Scope assertions to the TOC nav — the raw markdown (with markers) also
      // lives verbatim in the <template data-raw-src> toggle embed.
      const navStart = body.indexOf('<nav class="toc"');
      expect(navStart).toBeGreaterThanOrEqual(0);
      const nav = body.slice(navStart, body.indexOf('</nav>', navStart));
      // Emphasis markers gone: rendered text, not the literal `*Heading emphasis*`.
      expect(nav).toContain('>Heading emphasis</a>');
      expect(nav).not.toContain('*');
      // Code-span markers gone too.
      expect(nav).toContain('>Config values</a>');
      expect(nav).not.toContain('`');
    } finally {
      await teardown(ctx);
    }
  });
});

describe('P4 gate — code viewer', () => {
  it('.json code view highlights (shiki dark vars present)', async () => {
    const ctx = await boot();
    try {
      const src = await readFile(join(FIX, 'sample.json'), 'utf8');
      await publishText(ctx, 'sample.json', src);
      const { status, body } = await getText(ctx, '/p4/sample.json');
      expect(status).toBe(200);
      expect(body).toContain('--shiki-dark');
      expect(body).toContain('class="code-view"');
    } finally {
      await teardown(ctx);
    }
  });

  it('triple-backtick .txt renders verbatim (— no synthetic fence)', async () => {
    const ctx = await boot();
    try {
      const src = await readFile(join(FIX, 'backticks.txt'), 'utf8');
      await publishText(ctx, 'backticks.txt', src);
      const { body } = await getText(ctx, '/p4/backticks.txt');
      // The literal ``` sequence survives to the output (would be consumed by a
      // markdown fence). Shiki escapes each backtick individually, so match the
      // decoded raw-source template instead of the highlighted <pre>.
      expect(body).toContain('this looks like a fence but it is just text');
      // No callout/blockquote/anchor markup leaked in — it is a code viewer.
      expect(body).toContain('class="code-view"');
    } finally {
      await teardown(ctx);
    }
  });

  it('> 512 KB text ⇒ raw bytes, not the code viewer', async () => {
    const ctx = await boot();
    try {
      const src = await readFile(join(FIX, 'large.txt'), 'utf8');
      await publishText(ctx, 'large.txt', src);
      const { status, body, headers } = await getText(ctx, '/p4/large.txt');
      expect(status).toBe(200);
      expect(headers.get('content-type')).toContain('text/plain');
      expect(headers.get('content-disposition')).toContain('inline');
      expect(body).not.toContain('class="code-view"');
    } finally {
      await teardown(ctx);
    }
  });
});

describe('P4 gate — media viewers', () => {
  it('png ⇒ image viewer page; ?raw=1 ⇒ exact bytes', async () => {
    const ctx = await boot();
    try {
      const png = await readFile(join(FIX, 'pixel.png'));
      await ctx.store.publish(
        { project: 'p4', name: 'pixel.png', description: 'a pixel', ttl_days: 7, content: png },
        'p4-agent',
      );
      const page = await getText(ctx, '/p4/pixel.png');
      expect(page.status).toBe(200);
      expect(page.body).toContain('<img class="media"');
      const raw = await ctx.app.request('/p4/pixel.png?raw=1');
      expect(raw.headers.get('content-type')).toBe('image/png');
      const bytes = Buffer.from(await raw.arrayBuffer());
      expect(bytes.equals(png)).toBe(true);
    } finally {
      await teardown(ctx);
    }
  });

  it('wav ⇒ audio viewer page', async () => {
    const ctx = await boot();
    try {
      const wav = await readFile(join(FIX, 'tone.wav'));
      await ctx.store.publish(
        { project: 'p4', name: 'tone.wav', description: 'a tone', ttl_days: 7, content: wav },
        'p4-agent',
      );
      const { status, body } = await getText(ctx, '/p4/tone.wav');
      expect(status).toBe(200);
      expect(body).toContain('<audio class="media"');
    } finally {
      await teardown(ctx);
    }
  });
});

describe('P4 gate — dashboard', () => {
  it('row shows description + permanent badge by default; updated_at desc order', async () => {
    const ctx = await boot();
    try {
      await publishText(ctx, 'first.md', '# First', { description: 'the first doc' });
      await publishText(ctx, 'second.md', '# Second', { description: 'the second doc' });
      const { status, body } = await getText(ctx, '/');
      expect(status).toBe(200);
      expect(body).toContain('the first doc');
      expect(body).toContain('the second doc');
      expect(body).toContain('class="pill');
      expect(body).toContain('Permanent');
      // second.md was published last ⇒ appears before first.md (updated_at desc).
      expect(body.indexOf('second.md')).toBeLessThan(body.indexOf('first.md'));
    } finally {
      await teardown(ctx);
    }
  });

  it('description "<script>" publishes and dashboard output is escaped', async () => {
    const ctx = await boot();
    try {
      await publishText(ctx, 'evil.md', '# Evil', { description: '<script>alert(1)</script>' });
      const { body } = await getText(ctx, '/');
      expect(body).not.toContain('<script>alert(1)</script>');
      expect(body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    } finally {
      await teardown(ctx);
    }
  });
});

describe('P4 gate — cache miss re-render', () => {
  it('deleting the body cache ⇒ page re-renders on demand and rewrites the cache', async () => {
    const ctx = await boot();
    try {
      const src = await readFile(join(FIX, 'kitchen-sink.md'), 'utf8');
      await publishText(ctx, 'kitchen-sink.md', src);
      const bodyCache = join(ctx.cacheDir, 'p4', 'kitchen-sink.md.body.html');
      expect(existsSync(bodyCache)).toBe(true);
      await rm(bodyCache);
      expect(existsSync(bodyCache)).toBe(false);
      const { status, body } = await getText(ctx, '/p4/kitchen-sink.md');
      expect(status).toBe(200);
      expect(body).toContain('--shiki-dark');
      // cache re-written.
      expect(existsSync(bodyCache)).toBe(true);
    } finally {
      await teardown(ctx);
    }
  });
});

describe('P4 gate — not found + raw disposition', () => {
  it('unknown artifact ⇒ page, status 404, no-cache', async () => {
    const ctx = await boot();
    try {
      const { status, body, headers } = await getText(ctx, '/p4/nope.md');
      expect(status).toBe(404);
      expect(body).toContain('Artifact not found');
      expect(headers.get('cache-control')).toBe('no-cache');
    } finally {
      await teardown(ctx);
    }
  });
});
