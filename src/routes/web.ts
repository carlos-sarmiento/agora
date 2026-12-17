// Web viewer + dashboard routes. Registered on the
// Hono app after /mcp and /upload. Request handling order for /{project}/{name}
// matters — do not reorder: normalize project/name only, isLive check, ?raw=1
// BEFORE any redirect, trailing-slash/bundle redirects, then viewer routing.
// Every artifact page + raw response sends Cache-Control: no-cache.

import { createReadStream, existsSync, statSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { ZipFile } from 'yazl';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Context, Hono } from 'hono';
import type { AppEnv } from '../server.js';
import type { Store } from '../store.js';
import type { Knowledge } from '../knowledge.js';
import { projectMemberships } from '../templates/projects.js';
import type { GitOps } from '../gitops.js';
import type { Staging } from '../staging.js';
import type { Sweeper } from '../sweeper.js';
import { extOf, mimeFor, normalizeName } from '../names.js';
import type { ArtifactMeta } from '../types.js';
import { markdownCacheCurrent, readBodyCache, readTocCache } from '../render.js';
import { dashboardPage } from '../templates/dashboard.js';
import { notFoundPage } from '../templates/notfound.js';
import { markdownPage } from '../templates/markdown.js';
import { codePage } from '../templates/code.js';
import { mediaPage } from '../templates/media.js';
import { modelPage } from '../templates/model.js';
import { boardPage } from '../templates/board.js';
import { modelPreview } from '../model-preview-runner.js';
import { galleryPage } from '../templates/gallery.js';
import { esc } from '../templates/layout.js';
import { uniqueZipFolder } from '../gallery.js';
import { WEBSITE_EXTENSIONS } from '../zip.js';

/** Code-viewer extensions and the 512 KB threshold. */
const CODE_VIEW_EXTS: ReadonlySet<string> = new Set(['txt', 'json', 'csv', 'js', 'css']);
const CODE_VIEW_MAX = 512 * 1024;
const IMAGE_EXTS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);
const VIDEO_EXTS: ReadonlySet<string> = new Set(['mp4', 'webm']);
const AUDIO_EXTS: ReadonlySet<string> = new Set(['mp3', 'wav']);

export interface WebDeps {
  knowledge?: Knowledge;
  sitesOrigin?: string;
  protectedBrowser?: boolean;
  store: Store;
  gitops: GitOps;
  staging: Staging;
  sweeper: Sweeper;
  repoDir: string;
  now: () => number;
}

/** The shared 404 page, status 404, no-cache. */
function notFound(c: Context<AppEnv>): Response {
  c.header('Cache-Control', 'no-cache');
  return c.html(notFoundPage(), 404);
}

/**
 * Artifacts served from the sites origin: static sites, and single HTML files
 * so their scripts get a real origin with working browser storage. The main
 * origin never runs either with same-origin access.
 */
export function servedFromSitesOrigin(meta: Pick<ArtifactMeta, 'kind' | 'name'> | undefined): boolean {
  return meta !== undefined && (meta.kind === 'static_site' || (meta.kind === 'file' && extOf(meta.name) === 'html'));
}

/** Stream a file as raw bytes with the given disposition. */
function serveRaw(
  c: Context<AppEnv>,
  abs: string,
  name: string,
  disposition: 'inline' | 'attachment',
): Response {
  c.set('rawArtifact', true);
  c.header('Content-Type', mimeFor(extOf(name)));
  c.header('Content-Disposition', `${disposition}; filename="${cdFilename(name)}"`);
  c.header('Cache-Control', 'no-cache');
  const nodeStream = createReadStream(abs);
  return c.body(Readable.toWeb(nodeStream) as ReadableStream);
}

export function registerWebRoutes(app: Hono<AppEnv>, deps: WebDeps): void {
  const { store, gitops, staging, sweeper, repoDir, now } = deps;

  // Static assets: serveStatic from `{app root}/public` (root resolves
  // relative to process CWD — pins CWD=/app with public/ beside dist/).
  // `Cache-Control: public, max-age=3600` (assets are content-hashed by name in
  // practice and change rarely). Registered FIRST so /assets never falls into
  // the `/:project/:name` matcher.
  app.use(
    '/assets/*',
    serveStatic({
      root: './public',
      rewriteRequestPath: (p) => p.replace(/^\/assets/, ''),
      onFound: (_path, c) => {
        c.header('Cache-Control', 'public, max-age=3600');
      },
    }),
  );

  // Dashboard. Server-rendered, `updated_at` desc (store.list),
  // no-cache (badges + expiry change).
  app.get('/', (c) => {
    c.header('Cache-Control', 'no-cache');
    return c.html(dashboardPage(
      store.list(),
      store.listGalleries(),
      now(),
      store.contentExpirationEnabled,
    ));
  });

  // healthz: no auth, exactly these keys. `unpushed_commits` is null when
  // push is disabled or the remote ref is unknown; `push_enabled` = a remote is
  // configured; `staging_files` counts `.bin` files; `last_sweep_at` is the
  // sweeper's stamp (null before the first sweep). Always no-cache.
  app.get('/healthz', async (c) => {
    c.header('Cache-Control', 'no-cache');
    return c.json({
      status: 'ok',
      artifacts: store.list().length,
      unpushed_commits: await gitops.unpushedCount(),
      push_enabled: gitops.remote !== undefined,
      staging_files: await staging.binCount(),
      last_sweep_at: sweeper.lastSweepAt,
    });
  });

  // Special routes browsers request unprompted. Registered as STATIC paths
  // before `/:project`, so they take precedence over the single-segment matcher.
  // /favicon.ico ⇒ 302 to the real asset; /robots.txt ⇒ pinned body verbatim.
  app.get('/favicon.ico', (c) => c.redirect('/assets/favicon.svg', 302));
  app.get('/robots.txt', (c) => {
    c.header('Content-Type', 'text/plain; charset=utf-8');
    return c.body('User-agent: *\nDisallow: /');
  });

  app.get('/:project/gallery/:gallery/download.zip', (c) => {
    const project = normalizeName(c.req.param('project'));
    const galleryName = normalizeName(c.req.param('gallery'));
    const gallery = store.getGallery(project, galleryName);
    if (!gallery) return notFound(c);

    for (const image of gallery.images) {
      const meta = store.get(project, image.name);
      const abs = store.artifactAbs(project, image.name);
      if (!meta || !fileExists(abs)) return missingBacking(c, project, image.name);
    }

    const zip = new ZipFile();
    const folders = new Map<string | null, string>();
    const usedFolders = new Set<string>();
    for (const image of gallery.images) {
      let folder = folders.get(image.group);
      if (folder === undefined) {
        folder = uniqueZipFolder(image.group ?? 'ungrouped', usedFolders);
        folders.set(image.group, folder);
      }
      zip.addFile(store.artifactAbs(project, image.name), `${folder}/${image.name}`);
    }
    zip.addBuffer(
      Buffer.from(JSON.stringify(gallery, null, 2) + '\n'),
      'gallery.json',
    );
    zip.end();

    c.header('Content-Type', 'application/zip');
    c.header('Content-Disposition', `attachment; filename="${cdFilename(`${galleryName}.zip`)}"`);
    c.header('Cache-Control', 'no-cache');
    return c.body(Readable.toWeb(zip.outputStream as unknown as Readable) as ReadableStream);
  });

  app.get('/:project/gallery/:gallery', (c) => {
    const project = normalizeName(c.req.param('project'));
    const galleryName = normalizeName(c.req.param('gallery'));
    const gallery = store.getGallery(project, galleryName);
    if (!gallery) return notFound(c);
    for (const image of gallery.images) {
      if (!store.get(project, image.name) || !fileExists(store.artifactAbs(project, image.name))) {
        return missingBacking(c, project, image.name);
      }
    }
    c.header('Cache-Control', 'no-cache');
    return c.html(galleryPage(gallery, store, now(), store.contentExpirationEnabled));
  });

  // A bare `/{project}` (no name segment) ⇒ the 404 page — no project listings
  //. Registered before `/:project/:name` (different path arity; Hono keeps
  // them distinct) and after the static special routes above.
  app.get('/:project', (c) => notFound(c));

  // Single artifact by name. Registered BEFORE the wildcard so a no-slash bundle
  // URL reaches the redirect here rather than being swallowed by `*` (Hono's
  // `*` matches an empty tail).
  app.get('/:project/:name', async (c) => {
    const project = normalizeName(c.req.param('project'));
    const name = normalizeName(c.req.param('name'));
    const raw = c.req.query('raw') === '1';

    // (1) index lookup; (2) live filter — both fold into store.get.
    const meta = store.get(project, name);
    if (!meta) return notFound(c);

    // A single HTML file on the sites origin is always its own raw bytes.
    if (c.get('staticOrigin') && meta.kind === 'file') {
      const abs = store.artifactAbs(project, name);
      if (!fileExists(abs)) return missingBacking(c, project, name);
      c.header('Cache-Control', 'no-cache');
      return serveRaw(c, abs, name, 'inline');
    }

    // (3) ?raw=1 BEFORE any redirect. Bundle root + raw ⇒ 404.
    if (raw) {
      if (meta.kind === 'bundle' || meta.kind === 'static_site') return notFound(c);
      const abs = store.artifactAbs(project, name);
      if (!fileExists(abs)) return missingBacking(c, project, name);
      return serveRaw(c, abs, name, 'inline');
    }

    // (4) bundle redirect: bundle root ⇒ 302 to trailing-slash form.
    if (meta.kind === 'bundle' || meta.kind === 'static_site') {
      return c.redirect(`${meta.kind === 'static_site' ? deps.sitesOrigin ?? '' : ''}/${project}/${name}/${new URL(c.req.url).search}`, 302);
    }

    // Single HTML files run on the sites origin, where scripts may use
    // localStorage. ?raw=1 above stays on this origin, still sandboxed.
    if (deps.sitesOrigin && servedFromSitesOrigin(meta)) {
      return c.redirect(`${deps.sitesOrigin}/${project}/${name}${new URL(c.req.url).search}`, 302);
    }

    // (5) viewer routing for single files.
    return serveViewer(c, store, meta, now(), deps.knowledge);
  });

  // Bundle trailing-slash root + subpaths. Registered AFTER the bare
  // route. A NON-bundle with a trailing slash ⇒ 301 to the no-slash canonical
  // URL. The subpath is derived from `c.req.path` (Hono's `*` comes back
  // empty in this Hono version), then percent-decoded so an encoded
  // traversal resolves and is caught by the containment check (malformed
  // encoding ⇒ 404, never 500).
  app.get('/:project/:name/*', async (c) => {
    const project = normalizeName(c.req.param('project'));
    const name = normalizeName(c.req.param('name'));
    const meta = store.get(project, name);
    if (!meta) return notFound(c);

    // Everything after `/{project}/{name}/` in the request path.
    const segments = c.req.path.split('/').filter((s) => s.length > 0);
    const encodedSub = segments.slice(2).join('/');

    // A non-bundle with a trailing slash (no real subpath) ⇒ 301 canonical.
    if (meta.kind !== 'bundle' && meta.kind !== 'static_site') {
      if (encodedSub === '') return c.redirect(`/${project}/${name}`, 301);
      return notFound(c);
    }

    let sub: string;
    try {
      sub = encodedSub === '' ? '' : decodeURIComponent(encodedSub);
    } catch {
      return notFound(c); // malformed percent-encoding ⇒ 404, not 500
    }

    if (meta.kind === 'static_site' && deps.sitesOrigin && !c.get('staticOrigin')) {
      return c.redirect(deps.sitesOrigin + c.req.path + new URL(c.req.url).search, 302);
    }

    // Serve directory indexes with canonical slashes, preserving query strings
    // and member spelling. Never list directories or follow symlinks.
    if (sub.includes('\0') || sub.includes('\\')) return notFound(c);
    let rel = sub === '' ? 'index.html' : sub;
    const artifactDir = resolve(join(repoDir, project, name));
    let abs = resolve(artifactDir, rel);
    if (abs !== artifactDir && !abs.startsWith(artifactDir + sep)) return notFound(c);
    try {
      if (await realpath(artifactDir) !== artifactDir || await realpath(abs) !== abs)
        return notFound(c);
      if (statSync(abs).isDirectory()) {
        if (!c.req.path.endsWith('/'))
          return c.redirect(c.req.path + '/' + new URL(c.req.url).search, 302);
        rel = rel.replace(/\/$/, '') + '/index.html';
        abs = resolve(artifactDir, rel);
        if (await realpath(abs) !== abs) return notFound(c);
      }
      if (!statSync(abs).isFile()) return notFound(c);
    } catch { return notFound(c); }

    if (meta.kind === 'bundle' && WEBSITE_EXTENSIONS.has(extOf(rel))) {
      return c.text('This legacy bundle contains website files. Republish its ZIP with kind: static_site and base_path: /' + project + '/' + name + '/. The embedded viewer has been retired.', 409);
    }
    if (meta.kind === 'static_site' && deps.protectedBrowser && !c.get('staticOrigin')) {
      return c.text('Static site hosting requires an authenticated sites_public_origin on a dedicated hostname.', 503);
    }
    c.set('rawArtifact', true);
    return serveBundleFile(c, abs, rel);
  });
}

/** Byte-preserving static responses, including media seeking and HEAD. */
function serveBundleFile(c: Context<AppEnv>, abs: string, rel: string): Response {
  const size = statSync(abs).size;
  c.header('Content-Type', mimeFor(extOf(rel)));
  c.header('Content-Disposition', `inline; filename="${cdFilename(basename(rel))}"`);
  c.header('Cache-Control', 'no-cache');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Accept-Ranges', 'bytes');
  let start = 0, end = size - 1;
  let partial = false;
  // Without a matching validator, If-Range means send the full representation.
  const range = c.req.method === 'GET' && !c.req.header('if-range')
    ? /^bytes=(\d*)-(\d*)$/.exec(c.req.header('range') ?? '') : null;
  if (range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
      c.header('Content-Range', `bytes */${size}`);
      return c.body(null, 416);
    }
    partial = true;
    c.header('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  c.header('Content-Length', String(Math.max(0, end - start + 1)));
  if (c.req.method === 'HEAD' || size === 0) return c.body(null, 200);
  const stream = createReadStream(abs, { start, end });
  return c.body(Readable.toWeb(stream) as ReadableStream, partial ? 206 : 200);
}



/** Last path segment of a bundle subpath (for the Content-Disposition name). */
function basename(rel: string): string {
  const i = rel.lastIndexOf('/');
  return i < 0 ? rel : rel.slice(i + 1);
}

/**
 * Sanitize a filename for a quoted `Content-Disposition` value. Bundle entry
 * names are verbatim (they come from the uploaded zip), so a name containing a
 * `"` or a control character would break out of the quoted-string and inject
 * header content. Backslash-escape `"` and `\` (RFC 6266 quoted-string rules)
 * and drop control chars (incl. CR/LF, which would split the header).
 */
function cdFilename(name: string): string {
  // eslint-disable-next-line no-control-regex -- stripping control chars is the point
  return name.replace(/[\x00-\x1f\x7f]/g, '').replace(/[\\"]/g, '\\$&');
}

function fileExists(abs: string): boolean {
  return existsSync(abs) && statSync(abs).isFile();
}

/**
 * An indexed artifact whose backing file is gone (publish and delete keep file and index in step):
 * 404 + console.error (step 5).
 */
function missingBacking(c: Context<AppEnv>, project: string, name: string): Response {
  console.error(`missing backing file for indexed artifact ${project}/${name}`);
  return notFound(c);
}

/**
 * viewer routing for single-file artifacts (bundles handled by the caller).
 * Exhaustive over artifact kinds; the final branch is the catch-all attachment.
 */
async function serveViewer(
  c: Context<AppEnv>,
  store: Store,
  meta: ArtifactMeta,
  now: number,
  knowledge?: Knowledge,
): Promise<Response> {
  const { project, name } = meta;
  const projectsHtml = knowledge ? projectMemberships(
    await knowledge.projectMetadata(project + "/" + name), knowledge.config.kazi?.web_url,
  ) : "";
  const location = (await store.organization()).locations[`${project}/${name}`];
  if (location) meta = {...meta,display_name:location.name,display_path:[location.project,location.folder,location.name].filter(Boolean).join('/')};
  const abs = store.artifactAbs(project, name);
  if (!fileExists(abs)) return missingBacking(c, project, name);

  const ext = extOf(name);
  c.header('Cache-Control', 'no-cache'); // all artifact pages

  // markdown ≤ 10 MB ⇒ rendered page; > 10 MB ⇒ raw bytes. store.get only
  // returns markdown kind when ext is `.md`.
  if (meta.kind === 'markdown') {
    if (meta.size_bytes > 10 * 1024 * 1024) return serveRaw(c, abs, name, 'inline');
    return renderMarkdownPage(c, store, meta, abs, now, projectsHtml);
  }

  if (ext === 'stl' || ext === '3mf') {
    if (c.req.query('preview') === '1') {
      try {
        const body = await modelPreview(abs, ext);
        return c.body(body as Uint8Array<ArrayBuffer>, 200, {'Content-Type': 'application/octet-stream'});
      }
      catch (error) {
        return c.json({error: error instanceof Error ? error.message : 'Model preview unavailable.'}, 422);
      }
    }
    return c.html(modelPage(meta, now, store.contentExpirationEnabled, projectsHtml));
  }

  // GLB opens in the board viewer, which loads the original bytes from ?raw=1
  // in the browser. PCB files from tools/pcb-package carry their own manifest,
  // so new boards need a new file, never a viewer change.
  if (ext === 'glb') return c.html(boardPage(meta, now, store.contentExpirationEnabled, projectsHtml));

  // A browser embedding the canonical URL (<img>, <video>, <audio>, for example
  // a Markdown image in a chat) needs the bytes, not the viewer page. Browsers
  // say so in Sec-Fetch-Dest; a navigation sends "document" and gets the viewer.
  // Both representations (viewer HTML and bytes) vary on it, so declare that first.
  const dest = c.req.header('sec-fetch-dest');
  if (IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext) || AUDIO_EXTS.has(ext)) c.header('Vary', 'Sec-Fetch-Dest');
  if ((dest === 'image' && IMAGE_EXTS.has(ext))
    || ((dest === 'video' || dest === 'audio') && (VIDEO_EXTS.has(ext) || AUDIO_EXTS.has(ext)))) {
    // Same byte path as bundle files: media elements probe with Range and seek.
    c.set('rawArtifact', true);
    return serveBundleFile(c, abs, name);
  }

  // image / video / audio viewers.
  if (IMAGE_EXTS.has(ext)) {
    return c.html(mediaPage(meta, 'image', now, store.contentExpirationEnabled, projectsHtml));
  }
  if (VIDEO_EXTS.has(ext)) {
    return c.html(mediaPage(meta, 'video', now, store.contentExpirationEnabled, projectsHtml));
  }
  if (AUDIO_EXTS.has(ext)) {
    return c.html(mediaPage(meta, 'audio', now, store.contentExpirationEnabled, projectsHtml));
  }

  // pdf ⇒ raw bytes inline.
  if (ext === 'pdf') return serveRaw(c, abs, name, 'inline');

  // txt/json/csv/js/css ≤ 512 KB ⇒ code viewer; > 512 KB ⇒ raw bytes.
  if (CODE_VIEW_EXTS.has(ext)) {
    if (meta.size_bytes > CODE_VIEW_MAX) return serveRaw(c, abs, name, 'inline');
    return renderCodePage(c, store, meta, abs, now, projectsHtml);
  }

  // html (single file) ⇒ raw bytes as text/html (— trusted agents).
  // zip ⇒ attachment. ico/woff/woff2 ⇒ raw bytes inline. Any other extension
  // (config replaced the whitelist) ⇒ raw bytes octet-stream attachment.
  if (ext === 'html') return serveRaw(c, abs, name, 'inline');
  if (ext === 'zip') return serveRaw(c, abs, name, 'attachment');
  if (ext === 'ico' || ext === 'woff' || ext === 'woff2') return serveRaw(c, abs, name, 'inline');
  return serveRaw(c, abs, name, 'attachment'); // catch-all
}

/**
 * Markdown viewer: read the cached body (+ toc); on a cache miss
 * re-render on demand; if that throws serve raw bytes (a markdown page
 * never 500s). The raw source is embedded for the instant toggle.
 */
async function renderMarkdownPage(
  c: Context<AppEnv>,
  store: Store,
  meta: ArtifactMeta,
  abs: string,
  now: number,
  projectsHtml: string,
): Promise<Response> {
  const { project, name } = meta;
  let bodyHtml = await readBodyCache(store.cacheRoot, project, name);
  // A cache from an older renderer format (for example without the source
  // line ranges comments need) is rebuilt once when a renderer is available;
  // the rebuild stamps it current. Without a renderer it is served as is.
  if (bodyHtml !== null && store.canRender && !(await markdownCacheCurrent(store.cacheRoot, project, name))) {
    const fresh = await store.rerenderMarkdown(meta).catch(() => null);
    if (fresh) bodyHtml = fresh.bodyHtml;
  }
  let toc = bodyHtml ? await readTocCache(store.cacheRoot, project, name) : null;

  if (bodyHtml === null) {
    try {
      const result = await store.rerenderMarkdown(meta);
      if (result) {
        bodyHtml = result.bodyHtml;
        toc = result.toc;
      }
    } catch (err) {
      console.error(
        `markdown re-render failed for ${project}/${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
      bodyHtml = null;
    }
  }

  // Render threw or produced nothing ⇒ raw bytes fallback.
  if (bodyHtml === null) return serveRaw(c, abs, name, 'inline');

  let rawBytes: Buffer;
  try {
    rawBytes = await readFile(abs);
  } catch {
    return missingBacking(c, project, name);
  }
  const rawSource = rawBytes.toString('utf8');
  const sourceHash = createHash('sha256').update(rawBytes).digest('hex');
  return c.html(markdownPage({
    meta,
    bodyHtml,
    rawSource,
    sourceHash,
    toc,
    now,
    contentExpirationEnabled: store.contentExpirationEnabled,
    projectsHtml,
    // Only a gateway-verified human gets write controls; bearer callers and
    // unauthenticated local instances see comments read-only.
    commentsWritable: c.get('human') === true,
  }));
}

/**
 * Code viewer: cached body else re-render; if that throws serve raw bytes.
 */
async function renderCodePage(
  c: Context<AppEnv>,
  store: Store,
  meta: ArtifactMeta,
  abs: string,
  now: number,
  projectsHtml: string,
): Promise<Response> {
  const { project, name } = meta;
  let html = await readBodyCache(store.cacheRoot, project, name);
  if (html === null) {
    try {
      html = await store.rerenderCode(meta);
    } catch (err) {
      console.error(
        `code re-render failed for ${project}/${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
      html = null;
    }
  }
  if (html === null) return serveRaw(c, abs, name, 'inline');

  let rawSource: string;
  try {
    rawSource = await readFile(abs, 'utf8');
  } catch {
    return missingBacking(c, project, name);
  }
  return c.html(codePage({
    meta,
    highlightedHtml: html,
    rawSource,
    now,
    contentExpirationEnabled: store.contentExpirationEnabled,
    projectsHtml,
  }));
}
