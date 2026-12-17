import { withTransferAdmission } from './transfer-admission.js';
import { createHash } from 'node:crypto';
import { filterAdditionalProjects, organizationSchema, type Organization, type Location } from './organization.js';
// Artifact store: in-memory index over sidecars, publish / remove /
// updateExpiry / sweep — every mutation inside the gitops mutex. The
// sidecar is written LAST during publish: it is the crash-recovery marker
// — do not reorder the writes.

import { existsSync } from 'node:fs';
import { link, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { GitOps } from './gitops.js';
import { extOf, isAllowed, mimeFor, validateProject } from './names.js';
import type { Config } from './config.js';
import { extractBundle, isZipMagic, ZipError } from './zip.js';
import {
  anchorFromQuote,
  anchorFromSelection,
  commentsDir,
  COMMENT_BODY_MAX,
  MESSAGES_MAX,
  messagePath,
  newId,
  previewOf,
  reanchorAll,
  readMessages,
  readThread,
  readThreads,
  removeThreadsDir,
  THREADS_MAX,
  threadPath,
  viewThread,
  writeMessage,
  writeThread,
  type Anchor,
  type CommentMessage,
  type SelectionInput,
  type Thread,
  type ThreadStatus,
  type ThreadView,
} from './comments.js';
import type {
  ArtifactKind,
  ArtifactMeta,
  GalleryImage,
  GalleryMeta,
  GitOrigin,
  JsonObject,
} from './types.js';
import {
  GALLERY_IMAGE_EXTS,
  GalleryValidationError,
  parseGalleryMeta,
  prepareGalleryImage,
} from './gallery.js';
import {
  MAX_RENDER_BYTES,
  writeCodeCache,
  writeRenderCache,
  type Renderer,
  type RenderResult,
} from './render.js';

/**
 * Extensions the code viewer handles. Publishing one of these renders
 * a `.body.html` cache via the direct highlighter, so a cache miss at request
 * time is only a re-render, never a stall.
 */
const CODE_VIEW_EXTS: ReadonlySet<string> = new Set(['txt', 'json', 'csv', 'js', 'css']);

/** error codes reachable from store operations. */
export type ArtifactErrorCode = 'conflict' | 'not_found' | 'bad_request' | 'internal';

/** Domain error; `existing` carries the live metadata on `conflict`. */
export class ArtifactError extends Error {
  readonly code: ArtifactErrorCode;
  readonly existing?: ArtifactMeta;
  constructor(code: ArtifactErrorCode, message: string, existing?: ArtifactMeta) {
    super(message);
    this.name = 'ArtifactError';
    this.code = code;
    this.existing = existing;
  }
}

/**
 * Thrown when a staged content source's file is gone at rename time (ENOENT) —
 * i.e. another claim of the same upload handle already moved the bytes. The MCP
 * layer maps this to `bad_handle` (rename-claim atomicity); it is distinct
 * from a generic `internal` so a lost race reads as an already-claimed handle,
 * not a server fault.
 */
export class StagedBytesGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StagedBytesGoneError';
  }
}

export type GalleryErrorCode =
  | 'conflict'
  | 'not_found'
  | 'bad_request'
  | 'bad_handle'
  | 'invalid_image'
  | 'internal';

export class GalleryError extends Error {
  readonly code: GalleryErrorCode;

  constructor(code: GalleryErrorCode, message: string) {
    super(message);
    this.name = 'GalleryError';
    this.code = code;
  }
}

export interface GalleryStagedImage {
  index: number;
  name: string;
  uploadHandle: string;
  binPath: string;
  claimedPath: string;
  caption: string | null;
  alt: string | null;
  group: string | null;
  metadata: JsonObject;
}

export interface GalleryImageFailure {
  index: number;
  name: string;
  error: 'conflict' | 'bad_handle' | 'invalid_image';
  message: string;
}

export interface CreateGalleryInput {
  transferSignal?: AbortSignal;
  transferAdmission?: () => void;
  project: string;
  name: string;
  title: string;
  description: string;
  metadata: JsonObject;
  ttlDays: number;
  images: GalleryStagedImage[];
}

export interface CreateGalleryResult {
  gallery: GalleryMeta;
  failures: GalleryImageFailure[];
  consumedHandles: string[];
}

export type GalleryUpdateOperation =
  | { op: 'add'; image: GalleryStagedImage }
  | { op: 'remove'; name: string }
  | { op: 'rename'; name: string; newName: string }
  | {
      op: 'update_image';
      name: string;
      caption?: string | null;
      alt?: string | null;
      group?: string | null;
      metadata?: JsonObject;
    }
  | {
      op: 'update_gallery';
      title?: string;
      description?: string;
      metadata?: JsonObject;
    }
  | { op: 'set_expiry'; ttlDays: number };

export interface UpdateGalleryInput {
  transferSignal?: AbortSignal;
  transferAdmission?: () => void;
  project: string;
  name: string;
  operations: GalleryUpdateOperation[];
}

export interface UpdateGalleryResult {
  gallery: GalleryMeta;
  consumedHandles: string[];
}

interface PreparedStagedGalleryImage {
  input: GalleryStagedImage;
  prepared: Awaited<ReturnType<typeof prepareGalleryImage>>;
  sanitizedPath: string;
}

/** expired-but-unswept is nonexistent on every read surface. */
export function isLive(meta: ArtifactMeta, now: number): boolean {
  return Date.parse(meta.expires_at) > now;
}

function sortGalleryImages(images: GalleryImage[]): GalleryImage[] {
  return [...images].sort((a, b) => {
    if (a.group === null && b.group !== null) return 1;
    if (a.group !== null && b.group === null) return -1;
    const groupCmp = (a.group ?? '').localeCompare(b.group ?? '', undefined, { sensitivity: 'base' });
    if (groupCmp !== 0) return groupCmp;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

/**
 * Content source for a publish. Exactly one variant:
 *  - `content` — an in-memory Buffer (used by lower-level store tests only).
 *  - `staged`  — a file already on the shared volume, moved into the tree by an
 *    atomic `fs.rename` inside the mutex. The rename IS the
 *    claim: a second concurrent claim of the same file fails at rename (ENOENT).
 *    On a post-rename publish failure the file is renamed BACK to `staged.path`
 *    so the upload handle stays claimable.
 *  - `bundleStaged` — a zip that arrived via an upload handle. The claim
 *    is an atomic `fs.rename` of `binPath` → `claimedPath` INSIDE the mutex,
 *    BEFORE any validation or tree write — the rename IS the claim, exactly like
 *    the single-file path: a concurrent loser's rename finds the `.bin` gone
 *    (ENOENT ⇒ StagedBytesGoneError ⇒ bad_handle). Validation + extraction then
 *    read from `claimedPath`; on success the caller deletes it + consumes the
 *    record; on ANY failure (magic/validation/extraction) the store renames it
 *    BACK to `binPath` so the handle stays claimable.
 *
 * For every bundle variant `size_bytes` = summed extracted file bytes.
 */
export type ContentSource =
  | { content: Buffer }
  | { staged: { path: string; sizeBytes: number } }
  | { bundleStaged: { binPath: string; claimedPath: string } };

export type PublishInput = {
  transferSignal?: AbortSignal;
  transferAdmission?: () => void;
  project: string;
  name: string;
  /** Required 1–500 chars on create; optional on overwrite (keeps the previous one). */
  description?: string;
  /** Already validated by the handler (1–30 days). */
  ttl_days: number;
  overwrite?: boolean;
  kind?: ArtifactKind;
  git_origin?: GitOrigin;
  location?: Location;
  expected_revision?: string;
  edits?: { old_text: string; new_text: string }[];
} & ContentSource;

export interface StoreOptions {
  gitops: GitOps;
  repoDir: string;
  /** Render cache root ({data_dir}/cache) — written by the renderer, deleted here. */
  cacheDir: string;
  /** Whitelist source for bundle-entry validation. */
  config: Pick<Config, 'allowed_extensions' | 'content_expiration_enabled'>;
  /**
   * The boot-time renderer. When present, publish writes the render
   * cache after commit (markdown ≤ 10 MB and code-viewable extensions). Optional
   * so storage-only unit suites can construct a Store without a highlighter.
   */
  renderer?: Renderer;
  now?: () => number;
}

export class Store {
  private readonly gitops: GitOps;
  private readonly repoDir: string;
  private readonly cacheDir: string;
  private readonly config: Pick<Config, 'allowed_extensions' | 'content_expiration_enabled'>;
  private readonly renderer?: Renderer;
  private readonly now: () => number;
  /** Keyed `"{project}/{name}"`. */
  private readonly index = new Map<string, ArtifactMeta>();
  /** Keyed `"{project}/{name}"`; gallery images remain in `index`. */
  private readonly galleryIndex = new Map<string, GalleryMeta>();

  constructor(opts: StoreOptions) {
    this.gitops = opts.gitops;
    this.repoDir = opts.repoDir;
    this.cacheDir = opts.cacheDir;
    this.config = opts.config;
    this.renderer = opts.renderer;
    this.now = opts.now ?? (() => Date.now());
  }

  revision(meta: ArtifactMeta, bytes: Buffer): string {
    return createHash('sha256').update(JSON.stringify(meta)).update(bytes).digest('hex');
  }

  snapshot(project: string, name: string, maxBytes = 32 * 1024 * 1024) {
    return this.gitops.withMutex(async () => {
      const meta = this.get(project, name);
      if (!meta) throw new ArtifactError('not_found', 'Document not found');
      if (meta.kind === 'bundle' || meta.kind === 'static_site') throw new ArtifactError('bad_request', 'Use the artifact viewing URL for bundles and static sites');
      if (meta.size_bytes > maxBytes) throw new ArtifactError('bad_request', 'Document exceeds extraction limit');
      const bytes = await readFile(this.artifactAbs(project, name));
      return { meta: { ...meta }, bytes, revision: this.revision(meta, bytes) };
    });
  }

  async organization(): Promise<Organization> {
    try { return organizationSchema.parse(JSON.parse(await readFile(join(this.repoDir, '.organization.json'), 'utf8'))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { locations: {}, folders: [] };
      throw error;
    }
  }

  /** Project existence comes from live primary locations or explicit folders. */
  projectNames(org: Organization): ReadonlySet<string> {
    const items = [
      ...this.list().map((meta) => ({id: meta.project + '/' + meta.name, project: meta.project})),
      ...this.listGalleries().map((meta) => ({id: meta.project + '/gallery/' + meta.name, project: meta.project})),
    ];
    return new Set([
      ...items.map((item) => org.locations[item.id]?.project ?? item.project),
      ...org.folders.map((folder) => folder.project),
    ]);
  }

  /** Public projection only; never feed this copy into a sidecar mutation. */
  async responseMetadata<T extends ArtifactMeta | GalleryMeta>(meta: T, known?: ReadonlySet<string>) {
    known ??= this.projectNames(await this.organization());
    return {
      ...meta,
      additional_projects: meta.additional_projects === undefined ? undefined :
        filterAdditionalProjects(meta.additional_projects, known).projects,
    };
  }

  /** Memberships live in each item's backed-up sidecar, not in the search index. */
  setProjects(id: string, projects: string[], identity: string): Promise<void> {
    return this.gitops.withMutex(async () => {
      const org = await this.organization();
      const [project, part, galleryName, extra] = id.split('/');
      const gallery = part === 'gallery' && galleryName && !extra
        ? this.getGallery(project!, galleryName) : undefined;
      const artifact = part !== 'gallery' && !galleryName
        ? this.get(project!, part!) : undefined;
      const meta = gallery || artifact;
      if (!meta) throw new ArtifactError('not_found', 'Document not found');
      const known = this.projectNames(org);
      if (projects.length > 100 || projects.some((name) => !validateProject(name) || !known.has(name)))
        throw new ArtifactError('bad_request', 'Every project must already exist in Agora');
      const main = org.locations[id]?.project ?? meta.project;
      const additional = [...new Set(projects)].filter((name) => name !== main);
      if (JSON.stringify(meta.additional_projects === undefined ? [] : meta.additional_projects) === JSON.stringify(additional)) return;
      const updated = { ...meta, additional_projects: additional, updated_at: new Date(this.now()).toISOString() };
      const path = gallery ? this.gallerySidecarPath(meta.project, meta.name) : this.sidecarPath(meta.project, meta.name);
      try {
        if (gallery) await this.writeGallerySidecar(updated as GalleryMeta);
        else await this.writeSidecar(updated as ArtifactMeta);
        await this.gitops.addAll([path]);
        await this.gitops.commit('projects: ' + id + ' by ' + identity);
      } catch (error) {
        await this.gitops.rollbackPaths([path]);
        throw error;
      }
      if (gallery) this.galleryIndex.set(this.key(meta.project, meta.name), updated as GalleryMeta);
      else this.index.set(this.key(meta.project, meta.name), updated as ArtifactMeta);
      this.gitops.schedulePush();
    });
  }

  organize(change: (org: Organization) => void, identity: string): Promise<Organization> {
    return this.gitops.withMutex(async () => {
      const org = await this.organization();
      const before = JSON.stringify(org);
      change(org);
      if (JSON.stringify(org) === before) return org;
      organizationSchema.parse(org);
      const path = '.organization.json';
      try {
        await writeFile(join(this.repoDir, path + '.tmp'), JSON.stringify(org, null, 2) + '\n');
        await rename(join(this.repoDir, path + '.tmp'), join(this.repoDir, path));
        await this.gitops.addAll([path]);
        await this.gitops.commit(`organize: by ${identity}`);
      } catch (error) {
        await rm(join(this.repoDir, path + '.tmp'), { force: true });
        await this.gitops.rollbackPaths([path]);
        throw error;
      }
      this.gitops.schedulePush();
      return org;
    });
  }

  /** Render-cache root, for the web route's cache read/miss path. */
  get cacheRoot(): string {
    return this.cacheDir;
  }

  /** Whether a boot-time renderer is wired. */
  get hasRenderer(): boolean {
    return this.renderer !== undefined;
  }

  /** Whether artifact/gallery TTLs are enforced for reads and sweeps. */
  get contentExpirationEnabled(): boolean {
    return this.config.content_expiration_enabled;
  }

  private artifactIsLive(meta: ArtifactMeta, now = this.now()): boolean {
    return !this.contentExpirationEnabled || isLive(meta, now);
  }

  private galleryIsLive(meta: GalleryMeta, now = this.now()): boolean {
    return !this.contentExpirationEnabled || Date.parse(meta.expires_at) > now;
  }

  private key(project: string, name: string): string {
    return `${project}/${name}`;
  }

  private artifactPath(project: string, name: string): string {
    return `${project}/${name}`;
  }

  private sidecarPath(project: string, name: string): string {
    return `.index/${project}/${name}.json`;
  }

  private gallerySidecarPath(project: string, name: string): string {
    return `.galleries/${project}/${name}.json`;
  }

  /** Live-filtered lookup. */
  get(project: string, name: string): ArtifactMeta | undefined {
    const meta = this.index.get(this.key(project, name));
    if (!meta || !this.artifactIsLive(meta)) return undefined;
    return meta;
  }

  /** Live artifacts, `updated_at` desc (ordering). */
  list(): ArtifactMeta[] {
    const t = this.now();
    return [...this.index.values()]
      .filter((m) => this.artifactIsLive(m, t))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  getGallery(project: string, name: string): GalleryMeta | undefined {
    const meta = this.galleryIndex.get(this.key(project, name));
    if (!meta || !this.galleryIsLive(meta)) return undefined;
    return meta;
  }

  listGalleries(): GalleryMeta[] {
    const t = this.now();
    return [...this.galleryIndex.values()]
      .filter((gallery) => this.galleryIsLive(gallery, t))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  /**
   * Render-cache deletion hook — removes every file the renderer
   * emits for an artifact (.body.html, .toc.json, .render.json).
   */
  async deleteCache(project: string, name: string): Promise<void> {
    for (const suffix of ['.body.html', '.toc.json', '.render.json']) {
      await rm(join(this.cacheDir, project, `${name}${suffix}`), { force: true });
    }
  }

  /**
   * Absolute path to an artifact's backing file (single-file kinds). Bundles
   * are directories and are not passed here.
   */
  /** Keep a bounded transfer producer consistent with concurrent repo mutations. */
  withReadSnapshot<T>(reader: () => Promise<T>): Promise<T> {
    return this.gitops.withMutex(reader);
  }

  artifactAbs(project: string, name: string): string {
    return join(this.repoDir, this.artifactPath(project, name));
  }

  /**
   * Write the render cache for a just-published single-file artifact. No-op
   * without a renderer. Markdown > 10 MB is never rendered. Code-viewable
   * extensions render via the direct highlighter. Other files (images,
   * pdf, html, …) have no cache. Reads the on-disk bytes so staged/inline share
   * one path.
   */
  private async renderCacheFor(meta: ArtifactMeta, abs: string): Promise<void> {
    if (!this.renderer) return;
    if (meta.kind === 'markdown') {
      if (meta.size_bytes > MAX_RENDER_BYTES) return; // too large: never rendered
      const src = await readFile(abs, 'utf8');
      const result = this.renderer.renderMarkdown(src);
      await writeRenderCache(this.cacheDir, meta.project, meta.name, result);
      return;
    }
    // file kind: only code-viewable extensions get a render cache.
    if (CODE_VIEW_EXTS.has(extOf(meta.name)) && meta.size_bytes <= 512 * 1024) {
      const src = await readFile(abs, 'utf8');
      const html = this.renderer.renderCode(src, meta.name);
      await writeCodeCache(this.cacheDir, meta.project, meta.name, html);
    }
  }

  /**
   * Re-render an artifact's cache on demand (cache miss — volume
   * recreated). Returns the rendered body HTML, or null when there is nothing
   * to render (no renderer, too large, or a non-viewable file). Throwing is the
   * caller's cue to fall back to raw bytes.
   */
  /** True when a renderer is configured (production; some unit suites omit it). */
  get canRender(): boolean {
    return this.renderer !== undefined;
  }

  async rerenderMarkdown(meta: ArtifactMeta): Promise<RenderResult | null> {
    if (!this.renderer || meta.kind !== 'markdown' || meta.size_bytes > MAX_RENDER_BYTES) {
      return null;
    }
    const abs = this.artifactAbs(meta.project, meta.name);
    const src = await readFile(abs, 'utf8');
    const result = this.renderer.renderMarkdown(src);
    await writeRenderCache(this.cacheDir, meta.project, meta.name, result).catch(() => undefined);
    return result;
  }

  /** Re-render a code-viewable file on demand (cache miss). */
  async rerenderCode(meta: ArtifactMeta): Promise<string | null> {
    if (!this.renderer) return null;
    const abs = this.artifactAbs(meta.project, meta.name);
    const src = await readFile(abs, 'utf8');
    const html = this.renderer.renderCode(src, meta.name);
    await writeCodeCache(this.cacheDir, meta.project, meta.name, html).catch(() => undefined);
    return html;
  }

  /** Read the first `n` bytes of a file (magic gate on a claimed `.bin`). */
  private async readHead(path: string, n: number): Promise<Buffer> {
    const fh = await open(path, 'r');
    try {
      const buf = Buffer.alloc(n);
      const { bytesRead } = await fh.read(buf, 0, n, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  }

  private async writeSidecar(meta: ArtifactMeta): Promise<string> {
    const rel = this.sidecarPath(meta.project, meta.name);
    const abs = join(this.repoDir, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, JSON.stringify(meta, null, 2) + '\n');
    return rel;
  }

  private async writeGallerySidecar(meta: GalleryMeta): Promise<string> {
    const rel = this.gallerySidecarPath(meta.project, meta.name);
    const abs = join(this.repoDir, rel);
    const temp = `${abs}.tmp`;
    await mkdir(dirname(abs), { recursive: true });
    try {
      await writeFile(temp, JSON.stringify(meta, null, 2) + '\n');
      // The gallery sidecar is the crash-recovery transaction marker. Publish
      // it with an atomic same-filesystem rename so the final path is always
      // either the previous valid marker or the complete replacement.
      await rename(temp, abs);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    return rel;
  }

  private galleryArtifactMeta(
    gallery: Pick<GalleryMeta, 'project' | 'name' | 'expires_at'>,
    image: GalleryImage,
    sizeBytes: number,
    contentType: string,
    identity: string,
    nowIso: string,
    createdAt: string = nowIso,
  ): ArtifactMeta {
    return {
      schema: 1,
      project: gallery.project,
      name: image.name,
      kind: 'file',
      description: image.caption ?? `Image in gallery ${gallery.name}`,
      agent: identity,
      content_type: contentType,
      size_bytes: sizeBytes,
      created_at: createdAt,
      updated_at: nowIso,
      expires_at: gallery.expires_at,
      git_origin: null,
      gallery: { project: gallery.project, name: gallery.name },
    };
  }

  /** `.md` ⇒ markdown, every other whitelisted ext ⇒ file. */
  private kindFor(name: string, kind: ArtifactKind | undefined): ArtifactKind {
    if (kind === 'bundle' || kind === 'static_site') return kind;
    return extOf(name) === 'md' ? 'markdown' : 'file';
  }

  /**
   * Publish. Conflict per against LIVE entries only — an
   * expired-but-unswept name is free; its stale files are `git rm`'d in the
   * same commit. Inputs (name rules, ttl range, content caps) are validated
   * by the MCP handler; the description-on-create rule is enforced
   * here too since it decides sidecar content.
   */
  publish(input: PublishInput, identity: string): Promise<ArtifactMeta> {
    return withTransferAdmission(this.gitops, input.transferSignal, async () => {
      const t = this.now();
      const key = this.key(input.project, input.name);
      const existing = this.index.get(key);
      const live = existing !== undefined && this.artifactIsLive(existing, t);

      if (live && !input.overwrite) {
        throw new ArtifactError('conflict', `${key} already exists`, existing);
      }
      if (live && existing?.gallery) {
        throw new ArtifactError(
          'bad_request',
          `${key} is owned by gallery ${existing.gallery.project}/${existing.gallery.name}; use manage_gallery`,
        );
      }
      if (input.expected_revision !== undefined) {
        if (!live || !existing || (existing.kind === 'bundle' || existing.kind === 'static_site')) throw new ArtifactError('conflict', 'Document changed or was deleted');
        const bytes = await readFile(this.artifactAbs(input.project, input.name));
        if (this.revision(existing, bytes) !== input.expected_revision) throw new ArtifactError('conflict', 'Stale revision; read the document again', existing);
        if (input.edits) {
          if (existing.kind !== 'markdown') throw new ArtifactError('bad_request', 'Only Markdown supports text edits');
          let text = bytes.toString('utf8');
          for (const edit of input.edits) {
            const at = text.indexOf(edit.old_text);
            if (!edit.old_text || at < 0 || text.indexOf(edit.old_text, at + 1) >= 0) throw new ArtifactError('bad_request', 'old_text must match exactly once');
            text = text.slice(0, at) + edit.new_text + text.slice(at + edit.old_text.length);
          }
          if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new ArtifactError('bad_request', 'Edited Markdown exceeds 2 MiB');
          input = { ...input, content: Buffer.from(text) };
        }
      } else if (input.edits) throw new ArtifactError('bad_request', 'Edits require expected_revision');
      const organization = await this.organization();
      const location = input.location ?? organization.locations[key] ?? {project:input.project,folder:'',name:input.name};
      const occupied = [...this.index.values()].filter(m=>this.artifactIsLive(m,t)&&!m.gallery).map(m=>({id:this.key(m.project,m.name),project:m.project,folder:'',name:m.name}));
      for (const m of this.galleryIndex.values()) if (this.galleryIsLive(m,t)) occupied.push({id:`${m.project}/gallery/${m.name}`,project:m.project,folder:'',name:m.name});
      if (occupied.some(m=>{
        const other = organization.locations[m.id] ?? m;
        return m.id!==key && other.project===location.project && other.folder===location.folder && other.name===location.name;
      })) throw new ArtifactError('conflict','Destination already contains that name');
      if (input.location) organization.locations[key] = location;
      const isOverwrite = live; // overwriting a live entry; expired = fresh create
      if (!isOverwrite && (input.description === undefined || input.description === '')) {
        throw new ArtifactError('bad_request', 'description is required on create');
      }

      const staged = 'staged' in input ? input.staged : undefined;
      const contentBuf = 'content' in input ? input.content : undefined;
      const bundleStaged = 'bundleStaged' in input ? input.bundleStaged : undefined;
      // Archive transport is shared, but website intent is explicit in the
      // stored kind and controls validation and serving.
      const kind = bundleStaged !== undefined ? (input.kind === 'static_site' ? 'static_site' : 'bundle') : this.kindFor(input.name, input.kind);

      const nowIso = new Date(t).toISOString();

      const artifactRel = this.artifactPath(input.project, input.name);
      const sidecarRel = this.sidecarPath(input.project, input.name);
      const commentsRel = commentsDir(input.project, input.name);
      const touched = [artifactRel, sidecarRel, commentsRel, ...(input.location ? ['.organization.json'] : [])];
      // Comment threads follow a live Markdown document through edits; any
      // other replacement (expired name reclaimed, kind change) drops them.
      const keepsThreads = live && existing?.kind === 'markdown' && this.kindFor(input.name, input.kind) === 'markdown';
      const hadComments = await this.gitops.hasTracked(commentsRel);
      // Threads are re-anchored from the previous source. If it cannot be read,
      // fail before touching the tree rather than lose or misplace them.
      let oldMarkdown: string | null = null;
      if (keepsThreads && hadComments) {
        try {
          oldMarkdown = await readFile(join(this.repoDir, artifactRel), 'utf8');
        } catch {
          throw new ArtifactError('internal', 'Cannot read the current document to move its comments; nothing was changed');
        }
      }
      const abs = join(this.repoDir, artifactRel);

      // Tracks whether the staged file has been renamed into the tree yet, so
      // the rollback path knows to move it back to staging and keep the
      // upload handle claimable.
      let renamed = false;
      // Tracks whether a STAGED BUNDLE's `.bin` has been claimed (renamed to
      // `.claimed`); rollback renames it back so the handle stays claimable.
      let bundleClaimed = false;
      let meta: ArtifactMeta;

      try {
        // old cache goes BEFORE new content, on overwrite AND on
        // reclaiming an expired name.
        if (existing !== undefined) {
          await this.deleteCache(input.project, input.name);
          // stale files (expired-but-unswept, or old kind's tree) are removed
          // in the same commit; `add -A` below stages the deletion.
          await rm(join(this.repoDir, artifactRel), { recursive: true, force: true });
        }

        // size_bytes + content_type depend on the kind: a bundle's size
        // is the sum of its extracted files, its type is HTML; a file's size is
        // the byte count and its type is the MIME type for its extension.
        let sizeBytes: number;
        let contentType: string;

        if (bundleStaged) {
          // bundle claim atomicity: the claim is an atomic `.bin` →
          // `.claimed` rename, exactly like the single-file rename-into-tree.
          // A concurrent loser finds the `.bin` gone (ENOENT ⇒
          // StagedBytesGoneError ⇒ bad_handle). This MUST be the only move of
          // these bytes and it happens BEFORE any validation or tree write.
          try {
            await rename(bundleStaged.binPath, bundleStaged.claimedPath);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
              throw new StagedBytesGoneError(`staged bytes already claimed: ${bundleStaged.binPath}`);
            }
            throw e;
          }
          bundleClaimed = true;

          // magic gate against the CLAIMED bytes: an empty-zip (`PK\x05\x06`)
          // or non-zip fails not_a_zip. (yauzl parses an empty EOCD happily, so
          // this explicit check is what distinguishes not_a_zip.) On failure the
          // catch renames `.claimed` back to `.bin` (handle stays claimable).
          const head = await this.readHead(bundleStaged.claimedPath, 4);
          if (!isZipMagic(head)) {
            throw new ZipError('not_a_zip', 'bundle content is not a zip (missing PK\\x03\\x04 magic)');
          }

          // validation runs FIRST inside extractBundle — nothing lands in
          // the tree until the whole archive passes.
          const { sizeBytes: extracted } = await extractBundle(
            { path: bundleStaged.claimedPath },
            abs,
            this.config,
            kind === 'static_site' ? 'static_site' : 'bundle',
          );
          sizeBytes = extracted;
          contentType = kind === 'static_site' ? 'text/html; charset=utf-8' : 'application/octet-stream';
        } else {
          sizeBytes = staged ? staged.sizeBytes : contentBuf!.byteLength;
          contentType = mimeFor(extOf(input.name));
          await mkdir(dirname(abs), { recursive: true });
          if (staged) {
            // The rename IS the claim: staging and the repo
            // share the volume, so this is atomic and free. A second concurrent
            // claim of the same handle finds the `.bin` gone: the rename fails
            // with ENOENT ⇒ StagedBytesGoneError ⇒ bad_handle upstream. This
            // must be the ONLY move of these bytes.
            try {
              await rename(staged.path, abs);
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
                throw new StagedBytesGoneError(`staged bytes already claimed: ${staged.path}`);
              }
              throw e;
            }
            renamed = true;
          } else {
            await writeFile(abs, contentBuf!);
          }
        }

        meta = {
          additional_projects: isOverwrite ? existing?.additional_projects : undefined,
          schema: 1,
          project: input.project,
          name: input.name,
          kind,
          // overwrite with omitted description keeps the previous one
          description: input.description ?? (isOverwrite ? existing!.description : ''),
          agent: identity,
          content_type: contentType,
          size_bytes: sizeBytes,
          created_at: isOverwrite ? existing!.created_at : nowIso,
          updated_at: nowIso,
          expires_at: input.expected_revision && existing ? existing.expires_at : new Date(t + input.ttl_days * 86_400_000).toISOString(),
          git_origin: input.git_origin ?? (input.expected_revision ? existing?.git_origin ?? null : null),
        };

        if (input.location) {
          await writeFile(join(this.repoDir,'.organization.json.tmp'),JSON.stringify(organization,null,2)+'\n');
          await rename(join(this.repoDir,'.organization.json.tmp'),join(this.repoDir,'.organization.json'));
        }
        if (hadComments) {
          if (oldMarkdown !== null) {
            const newMarkdown = await readFile(abs, 'utf8');
            await reanchorAll(this.repoDir, input.project, input.name, oldMarkdown, newMarkdown, nowIso);
          } else {
            await this.gitops.removeTracked([commentsRel]);
            await removeThreadsDir(this.repoDir, input.project, input.name);
          }
        }
        await this.writeSidecar(meta); // sidecar LAST — recovery marker

        await this.gitops.addAll(touched);
        await this.gitops.commit(
          `${isOverwrite ? 'update' : 'publish'}: ${key} by ${identity}`,
        );

        // render cache is written AFTER commit and never committed
        //. A render throw must NOT fail the publish — the
        // viewer re-renders on demand, falling back to raw bytes if that also
        // throws. `content`/`staged` for single files: render markdown ≤ 10 MB
        // and code-viewable extensions; bundles are static, never rendered.
        if (kind === 'markdown' || kind === 'file') {
          await this.renderCacheFor(meta, abs).catch((err: unknown) => {
            console.error(
              `render cache failed for ${key}: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }
      } catch (e) {
        // if we already moved a staged file into the tree, move it back
        // so the handle stays claimable; then restore the working tree from
        // HEAD, drop untracked partials, and leave the index untouched.
        if (staged && renamed) {
          await rename(abs, staged.path).catch(() => undefined);
        }
        // Bundle claim rollback: if we claimed the `.bin` (renamed to
        // `.claimed`) but the publish then failed — magic gate, validation,
        // extraction fault, or a later commit error — rename the bytes BACK to
        // `.bin` so the upload handle stays claimable. A lost claim race
        // (StagedBytesGoneError) never sets bundleClaimed, so we do not clobber
        // the winner's `.claimed` here.
        if (bundleStaged && bundleClaimed) {
          await rename(bundleStaged.claimedPath, bundleStaged.binPath).catch(() => undefined);
        }
        await rm(join(this.repoDir,'.organization.json.tmp'),{force:true}).catch(()=>undefined);
        await this.gitops.rollbackPaths(touched).catch(() => undefined);
        // A lost rename-claim race is bad_handle, not a server fault — surface
        // it unwrapped (renamed is false here, so nothing was moved back).
        if (e instanceof StagedBytesGoneError) throw e;
        // Bundle safety rejections (not_a_zip / zip_unsafe / forbidden_extension)
        // are domain outcomes with their own codes — surface them unwrapped
        // so a bad archive never reads as an `internal` server fault, and (for
        // staged bundles) the handle stays claimable (the source was untouched).
        if (e instanceof ZipError) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        throw new ArtifactError('internal', `publish failed: ${msg}`);
      }

      this.index.set(key, meta);
      this.gitops.schedulePush();
      return meta;
    }, input.transferAdmission);
  }

  private async prepareGalleryStagedImage(
    input: GalleryStagedImage,
  ): Promise<PreparedStagedGalleryImage> {
    const sanitizedPath = `${input.claimedPath}.sanitized`;
    await rm(sanitizedPath, { force: true });
    try {
      await rename(input.binPath, input.claimedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new GalleryError('bad_handle', `unknown or already-claimed handle: ${input.uploadHandle}`);
      }
      throw error;
    }
    try {
      const prepared = await prepareGalleryImage(input.claimedPath, sanitizedPath, input.name);
      return { input, prepared, sanitizedPath };
    } catch (error) {
      await rm(sanitizedPath, { force: true });
      await rename(input.claimedPath, input.binPath).catch(() => undefined);
      if (error instanceof GalleryValidationError) {
        throw new GalleryError(error.code === 'invalid_image' ? 'invalid_image' : 'bad_request', error.message);
      }
      throw error;
    }
  }

  private async restorePreparedGalleryImage(prepared: PreparedStagedGalleryImage): Promise<void> {
    await rm(prepared.sanitizedPath, { force: true });
    await rename(prepared.input.claimedPath, prepared.input.binPath).catch(() => undefined);
  }

  async createGallery(input: CreateGalleryInput, identity: string): Promise<CreateGalleryResult> {
    return withTransferAdmission(this.gitops, input.transferSignal, async () => {
      const key = this.key(input.project, input.name);
      const t = this.now();
      const existingGallery = this.galleryIndex.get(key);
      if (existingGallery && this.galleryIsLive(existingGallery, t)) {
        throw new GalleryError('conflict', `${key} gallery already exists`);
      }

      const failures: GalleryImageFailure[] = [];
      const preparedImages: PreparedStagedGalleryImage[] = [];
      const seen = new Set<string>();

      for (const image of input.images) {
        if (seen.has(image.name)) {
          failures.push({
            index: image.index,
            name: image.name,
            error: 'conflict',
            message: `duplicate image name: ${image.name}`,
          });
          continue;
        }
        seen.add(image.name);
        const ext = extOf(image.name);
        if (!GALLERY_IMAGE_EXTS.has(ext) || !isAllowed(ext, this.config)) {
          failures.push({
            index: image.index,
            name: image.name,
            error: 'invalid_image',
            message: `gallery image extension is not allowed: .${ext}`,
          });
          continue;
        }
        const existingArtifact = this.index.get(this.key(input.project, image.name));
        if (existingArtifact && this.artifactIsLive(existingArtifact, t)) {
          failures.push({
            index: image.index,
            name: image.name,
            error: 'conflict',
            message: `${input.project}/${image.name} already exists`,
          });
          continue;
        }
        try {
          preparedImages.push(await this.prepareGalleryStagedImage(image));
        } catch (error) {
          if (error instanceof GalleryError && (error.code === 'bad_handle' || error.code === 'invalid_image')) {
            failures.push({
              index: image.index,
              name: image.name,
              error: error.code,
              message: error.message,
            });
            continue;
          }
          for (const prepared of preparedImages) await this.restorePreparedGalleryImage(prepared);
          throw error;
        }
      }

      if (preparedImages.length === 0) {
        throw new GalleryError('bad_request', 'a gallery requires at least one valid image');
      }

      const nowIso = new Date(t).toISOString();
      const expiresAt = new Date(t + input.ttlDays * 86_400_000).toISOString();
      const touched = new Set<string>();
      const removePaths = new Set<string>();
      const pendingArtifacts = new Map<string, ArtifactMeta>();

      if (existingGallery) {
        touched.add(this.gallerySidecarPath(input.project, input.name));
        for (const oldImage of existingGallery.images) {
          const current = this.index.get(this.key(input.project, oldImage.name));
          if (current?.gallery?.project === input.project && current.gallery.name === input.name) {
            removePaths.add(this.artifactPath(input.project, oldImage.name));
            removePaths.add(this.sidecarPath(input.project, oldImage.name));
          }
        }
      }

      const galleryImages = sortGalleryImages(
        preparedImages.map(({ input: image }) => ({
          name: image.name,
          caption: image.caption,
          alt: image.alt,
          group: image.group,
          metadata: image.metadata,
        })),
      );
      const gallery: GalleryMeta = {
        schema: 1,
        project: input.project,
        name: input.name,
        title: input.title,
        description: input.description,
        metadata: input.metadata,
        images: galleryImages,
        created_by: identity,
        updated_by: identity,
        created_at: nowIso,
        updated_at: nowIso,
        expires_at: expiresAt,
      };

      try {
        for (const prepared of preparedImages) {
          const artifactRel = this.artifactPath(input.project, prepared.input.name);
          const sidecarRel = this.sidecarPath(input.project, prepared.input.name);
          const existingArtifact = this.index.get(this.key(input.project, prepared.input.name));
          if (existingArtifact) {
            removePaths.add(artifactRel);
            removePaths.add(sidecarRel);
          }
          touched.add(artifactRel);
          touched.add(sidecarRel);
        }

        if (removePaths.size > 0) await this.gitops.removeTracked([...removePaths]);

        for (const prepared of preparedImages) {
          const abs = this.artifactAbs(input.project, prepared.input.name);
          await mkdir(dirname(abs), { recursive: true });
          if (prepared.prepared.kind === 'svg') {
            await rename(prepared.sanitizedPath, abs);
          } else {
            await link(prepared.input.claimedPath, abs);
          }
          const image = gallery.images.find((candidate) => candidate.name === prepared.input.name)!;
          const artifactMeta = this.galleryArtifactMeta(
            gallery,
            image,
            prepared.prepared.sizeBytes,
            prepared.prepared.contentType,
            identity,
            nowIso,
          );
          await this.writeSidecar(artifactMeta);
          pendingArtifacts.set(this.key(input.project, image.name), artifactMeta);
        }

        const galleryRel = await this.writeGallerySidecar(gallery);
        touched.add(galleryRel);
        await this.gitops.addAll([...touched]);
        await this.gitops.commit(`gallery publish: ${key} by ${identity}`);
      } catch (error) {
        await this.gitops.rollbackPaths([...new Set([...touched, ...removePaths])]).catch(() => undefined);
        for (const prepared of preparedImages) await this.restorePreparedGalleryImage(prepared);
        throw new GalleryError(
          'internal',
          `gallery publish failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      if (existingGallery) {
        for (const oldImage of existingGallery.images) {
          this.index.delete(this.key(input.project, oldImage.name));
        }
      }
      for (const [artifactKey, meta] of pendingArtifacts) this.index.set(artifactKey, meta);
      this.galleryIndex.set(key, gallery);
      this.gitops.schedulePush();
      return {
        gallery,
        failures,
        consumedHandles: preparedImages.map((prepared) => prepared.input.uploadHandle),
      };
    }, input.transferAdmission);
  }

  async updateGallery(input: UpdateGalleryInput, identity: string): Promise<UpdateGalleryResult> {
    return withTransferAdmission(this.gitops, input.transferSignal, async () => {
      const key = this.key(input.project, input.name);
      const current = this.galleryIndex.get(key);
      if (!current || !this.galleryIsLive(current)) {
        throw new GalleryError('not_found', `${key} gallery not found`);
      }
      if (input.operations.length === 0) {
        throw new GalleryError('bad_request', 'operations must not be empty');
      }

      const nextImages = new Map(current.images.map((image) => [image.name, { ...image }]));
      const renames = new Map<string, string>();
      const renamedTargets = new Set<string>();
      const addedNames = new Set<string>();
      const stagedAdds: GalleryStagedImage[] = [];
      const changedImages = new Set<string>();
      let title = current.title;
      let description = current.description;
      let metadata = current.metadata;
      let expiresAt = current.expires_at;

      for (const operation of input.operations) {
        if (operation.op === 'add') {
          const image = operation.image;
          if (nextImages.has(image.name)) {
            throw new GalleryError('conflict', `image already exists in gallery: ${image.name}`);
          }
          const existing = this.index.get(this.key(input.project, image.name));
          if (existing && this.artifactIsLive(existing)) {
            throw new GalleryError('conflict', `${input.project}/${image.name} already exists`);
          }
          nextImages.set(image.name, {
            name: image.name,
            caption: image.caption,
            alt: image.alt,
            group: image.group,
            metadata: image.metadata,
          });
          stagedAdds.push(image);
          addedNames.add(image.name);
          changedImages.add(image.name);
          continue;
        }
        if (operation.op === 'remove') {
          if (addedNames.has(operation.name) || renamedTargets.has(operation.name)) {
            throw new GalleryError(
              'bad_request',
              `cannot remove ${operation.name} after adding or renaming it in the same batch`,
            );
          }
          if (!nextImages.delete(operation.name)) {
            throw new GalleryError('not_found', `image not found in gallery: ${operation.name}`);
          }
          changedImages.add(operation.name);
          continue;
        }
        if (operation.op === 'rename') {
          if (addedNames.has(operation.name) || renamedTargets.has(operation.name)) {
            throw new GalleryError(
              'bad_request',
              `cannot rename ${operation.name} after adding or renaming it in the same batch`,
            );
          }
          const image = nextImages.get(operation.name);
          if (!image) throw new GalleryError('not_found', `image not found in gallery: ${operation.name}`);
          if (nextImages.has(operation.newName)) {
            throw new GalleryError('conflict', `image already exists in gallery: ${operation.newName}`);
          }
          const existing = this.index.get(this.key(input.project, operation.newName));
          if (existing && this.artifactIsLive(existing)) {
            throw new GalleryError('conflict', `${input.project}/${operation.newName} already exists`);
          }
          nextImages.delete(operation.name);
          nextImages.set(operation.newName, { ...image, name: operation.newName });
          renames.set(operation.name, operation.newName);
          renamedTargets.add(operation.newName);
          changedImages.add(operation.name);
          changedImages.add(operation.newName);
          continue;
        }
        if (operation.op === 'update_image') {
          const image = nextImages.get(operation.name);
          if (!image) throw new GalleryError('not_found', `image not found in gallery: ${operation.name}`);
          nextImages.set(operation.name, {
            ...image,
            caption: operation.caption === undefined ? image.caption : operation.caption,
            alt: operation.alt === undefined ? image.alt : operation.alt,
            group: operation.group === undefined ? image.group : operation.group,
            metadata: operation.metadata ?? image.metadata,
          });
          changedImages.add(operation.name);
          continue;
        }
        if (operation.op === 'update_gallery') {
          title = operation.title ?? title;
          description = operation.description ?? description;
          metadata = operation.metadata ?? metadata;
          continue;
        }
        expiresAt = new Date(this.now() + operation.ttlDays * 86_400_000).toISOString();
        for (const imageName of nextImages.keys()) changedImages.add(imageName);
      }

      if (nextImages.size === 0) {
        throw new GalleryError('bad_request', 'a gallery must retain at least one image');
      }

      const preparedAdds: PreparedStagedGalleryImage[] = [];
      try {
        for (const image of stagedAdds) {
          const ext = extOf(image.name);
          if (!GALLERY_IMAGE_EXTS.has(ext) || !isAllowed(ext, this.config)) {
            throw new GalleryError('invalid_image', `gallery image extension is not allowed: .${ext}`);
          }
          preparedAdds.push(await this.prepareGalleryStagedImage(image));
        }
      } catch (error) {
        for (const prepared of preparedAdds) await this.restorePreparedGalleryImage(prepared);
        throw error;
      }

      const nowIso = new Date(this.now()).toISOString();
      const nextGallery: GalleryMeta = {
        ...current,
        title,
        description,
        metadata,
        images: sortGalleryImages([...nextImages.values()]),
        updated_by: identity,
        updated_at: nowIso,
        expires_at: expiresAt,
      };
      const touched = new Set<string>([this.gallerySidecarPath(input.project, input.name)]);
      const removePaths = new Set<string>();
      const nextArtifactMetas = new Map<string, ArtifactMeta>();

      const removedNames = current.images
        .map((image) => image.name)
        .filter((name) => !nextImages.has(name) && !renames.has(name));

      try {
        for (const [oldName, newName] of renames) {
          const oldAbs = this.artifactAbs(input.project, oldName);
          const newAbs = this.artifactAbs(input.project, newName);
          await rename(oldAbs, newAbs);
          removePaths.add(this.artifactPath(input.project, oldName));
          removePaths.add(this.sidecarPath(input.project, oldName));
          touched.add(this.artifactPath(input.project, newName));
          touched.add(this.sidecarPath(input.project, newName));
        }
        for (const removedName of removedNames) {
          removePaths.add(this.artifactPath(input.project, removedName));
          removePaths.add(this.sidecarPath(input.project, removedName));
        }
        for (const prepared of preparedAdds) {
          const existing = this.index.get(this.key(input.project, prepared.input.name));
          if (existing) {
            removePaths.add(this.artifactPath(input.project, prepared.input.name));
            removePaths.add(this.sidecarPath(input.project, prepared.input.name));
          }
        }
        if (removePaths.size > 0) await this.gitops.removeTracked([...removePaths]);

        for (const prepared of preparedAdds) {
          const abs = this.artifactAbs(input.project, prepared.input.name);
          await mkdir(dirname(abs), { recursive: true });
          if (prepared.prepared.kind === 'svg') {
            await rename(prepared.sanitizedPath, abs);
          } else {
            await link(prepared.input.claimedPath, abs);
          }
          touched.add(this.artifactPath(input.project, prepared.input.name));
          touched.add(this.sidecarPath(input.project, prepared.input.name));
        }

        for (const image of nextGallery.images) {
          const add = preparedAdds.find((prepared) => prepared.input.name === image.name);
          let artifactMeta: ArtifactMeta;
          if (add) {
            artifactMeta = this.galleryArtifactMeta(
              nextGallery,
              image,
              add.prepared.sizeBytes,
              add.prepared.contentType,
              identity,
              nowIso,
            );
          } else {
            const oldName = [...renames.entries()].find(([, target]) => target === image.name)?.[0] ?? image.name;
            const existing = this.index.get(this.key(input.project, oldName));
            if (!existing) throw new GalleryError('internal', `missing backing metadata for ${oldName}`);
            artifactMeta = {
              ...existing,
              name: image.name,
              description: image.caption ?? `Image in gallery ${input.name}`,
              agent: changedImages.has(image.name) || changedImages.has(oldName) ? identity : existing.agent,
              updated_at: changedImages.has(image.name) || changedImages.has(oldName) ? nowIso : existing.updated_at,
              expires_at: expiresAt,
              gallery: { project: input.project, name: input.name },
            };
          }
          if (changedImages.has(image.name) || renamedTargets.has(image.name) || artifactMeta.expires_at !== current.expires_at) {
            const sidecarRel = await this.writeSidecar(artifactMeta);
            touched.add(sidecarRel);
          }
          nextArtifactMetas.set(this.key(input.project, image.name), artifactMeta);
        }

        await this.writeGallerySidecar(nextGallery);
        await this.gitops.addAll([...touched]);
        await this.gitops.commit(`gallery update: ${key} by ${identity}`);
      } catch (error) {
        await this.gitops.rollbackPaths([...new Set([...touched, ...removePaths])]).catch(() => undefined);
        for (const prepared of preparedAdds) await this.restorePreparedGalleryImage(prepared);
        if (error instanceof GalleryError) throw error;
        throw new GalleryError(
          'internal',
          `gallery update failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      for (const image of current.images) this.index.delete(this.key(input.project, image.name));
      for (const [artifactKey, meta] of nextArtifactMetas) this.index.set(artifactKey, meta);
      this.galleryIndex.set(key, nextGallery);
      this.gitops.schedulePush();
      return {
        gallery: nextGallery,
        consumedHandles: preparedAdds.map((prepared) => prepared.input.uploadHandle),
      };
    }, input.transferAdmission);
  }

  async removeGallery(project: string, name: string, identity: string): Promise<void> {
    return this.gitops.withMutex(async () => {
      const key = this.key(project, name);
      const gallery = this.galleryIndex.get(key);
      if (!gallery || !this.galleryIsLive(gallery)) {
        throw new GalleryError('not_found', `${key} gallery not found`);
      }
      const paths = [this.gallerySidecarPath(project, name)];
      for (const image of gallery.images) {
        const meta = this.index.get(this.key(project, image.name));
        if (meta?.gallery?.project === project && meta.gallery.name === name) {
          paths.push(this.artifactPath(project, image.name), this.sidecarPath(project, image.name));
        }
      }
      try {
        await this.gitops.removeTracked(paths);
        await this.gitops.commit(`gallery delete: ${key} by ${identity}`);
      } catch (error) {
        await this.gitops.rollbackPaths(paths).catch(() => undefined);
        throw new GalleryError(
          'internal',
          `gallery delete failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      for (const image of gallery.images) this.index.delete(this.key(project, image.name));
      this.galleryIndex.delete(key);
      this.gitops.schedulePush();
    });
  }

  /** Remove: live check ⇒ `not_found`; git rm + commit + cache delete. */
  remove(project: string, name: string, identity: string): Promise<void> {
    return this.gitops.withMutex(async () => {
      const key = this.key(project, name);
      const meta = this.index.get(key);
      if (!meta || !this.artifactIsLive(meta)) {
        throw new ArtifactError('not_found', `${key} not found`);
      }
      if (meta.gallery) {
        throw new ArtifactError(
          'bad_request',
          `${key} is owned by gallery ${meta.gallery.project}/${meta.gallery.name}; use manage_gallery`,
        );
      }
      const commentsRel = commentsDir(project, name);
      await this.gitops.removeTracked([
        this.artifactPath(project, name),
        this.sidecarPath(project, name),
        ...(await this.gitops.hasTracked(commentsRel) ? [commentsRel] : []),
      ]);
      await this.gitops.commit(`delete: ${key} by ${identity}`);
      await this.deleteCache(project, name);
      this.index.delete(key);
      this.gitops.schedulePush();
    });
  }

  /** update_expiry: expires_at = now + ttl; sidecar committed. */
  updateExpiry(project: string, name: string, ttlDays: number, identity: string): Promise<ArtifactMeta> {
    return this.gitops.withMutex(async () => {
      const key = this.key(project, name);
      const meta = this.index.get(key);
      if (!meta || !this.artifactIsLive(meta)) {
        throw new ArtifactError('not_found', `${key} not found`);
      }
      if (meta.gallery) {
        throw new ArtifactError(
          'bad_request',
          `${key} is owned by gallery ${meta.gallery.project}/${meta.gallery.name}; update the gallery expiry instead`,
        );
      }
      const updated: ArtifactMeta = {
        ...meta,
        expires_at: new Date(this.now() + ttlDays * 86_400_000).toISOString(),
      };
      const sidecarRel = await this.writeSidecar(updated);
      await this.gitops.addAll([sidecarRel]);
      await this.gitops.commit(`expiry: ${key} ttl=${ttlDays}d by ${identity}`);
      this.index.set(key, updated);
      this.gitops.schedulePush();
      return updated;
    });
  }

  /**
   * Sweep: one commit for all expired artifacts, message
   * `expire: {n} artifact(s): {list}` capped at 5 names then `…`. The staging
   * purge half of the sweep is composed by the Sweeper (src/sweeper.ts), which calls
   * this and then `staging.purge()` as one sweep unit and stamps last_sweep_at.
   */
  sweep(): Promise<number> {
    return this.gitops.withMutex(async () => {
      if (!this.contentExpirationEnabled) return 0;
      const t = this.now();
      const expired = [...this.index.values()].filter((m) => !this.artifactIsLive(m, t));
      const expiredGalleries = [...this.galleryIndex.values()].filter(
        (gallery) => !this.galleryIsLive(gallery, t),
      );
      if (expired.length === 0 && expiredGalleries.length === 0) return 0;

      const paths: string[] = [];
      for (const m of expired) {
        paths.push(this.artifactPath(m.project, m.name), this.sidecarPath(m.project, m.name));
        const commentsRel = commentsDir(m.project, m.name);
        if (await this.gitops.hasTracked(commentsRel)) paths.push(commentsRel);
      }
      for (const gallery of expiredGalleries) {
        paths.push(this.gallerySidecarPath(gallery.project, gallery.name));
      }
      await this.gitops.removeTracked(paths);

      const names = expired.map((m) => this.key(m.project, m.name));
      const listed = names.length > 5 ? [...names.slice(0, 5), '…'] : names;
      const message = expiredGalleries.length === 0
        ? `expire: ${expired.length} artifact(s): ${listed.join(', ')}`
        : `expire: ${expired.length} artifact(s), ${expiredGalleries.length} gallery(s): ${listed.join(', ')}`;
      await this.gitops.commit(message);

      for (const m of expired) {
        await this.deleteCache(m.project, m.name);
        this.index.delete(this.key(m.project, m.name));
      }
      for (const gallery of expiredGalleries) {
        this.galleryIndex.delete(this.key(gallery.project, gallery.name));
      }
      this.gitops.schedulePush();
      return expired.length + expiredGalleries.length;
    });
  }

  // ---- Document comments ---------------------------------------------------

  /** Current Markdown source of a live document, or a domain error. */
  private async commentableText(project: string, name: string): Promise<string> {
    const meta = this.get(project, name);
    if (!meta || meta.gallery) throw new ArtifactError('not_found', 'Document not found');
    if (meta.kind !== 'markdown') throw new ArtifactError('bad_request', 'Comments are supported on Markdown documents only');
    if (meta.size_bytes > 2 * 1024 * 1024) throw new ArtifactError('bad_request', 'Document exceeds the 2 MiB comment limit');
    return readFile(this.artifactAbs(project, name), 'utf8');
  }

  /** Commit a thread record, and the new message it gained, as one commit. */
  private async commitThread(project: string, name: string, thread: Thread, message: string, added?: { seq: number; message: CommentMessage }): Promise<void> {
    const rel = threadPath(project, name, thread.id);
    const paths = [rel, ...(added ? [messagePath(project, name, thread.id, added.seq)] : [])];
    try {
      if (added) await writeMessage(this.repoDir, project, name, thread.id, added.seq, added.message);
      await writeThread(this.repoDir, project, name, thread);
      await this.gitops.addAll(paths);
      await this.gitops.commit(message);
    } catch (e) {
      for (const p of paths) await rm(join(this.repoDir, p + '.tmp'), { force: true }).catch(() => undefined);
      await this.gitops.rollbackPaths(paths).catch(() => undefined);
      throw new ArtifactError('internal', 'comment write failed: ' + (e instanceof Error ? e.message : String(e)));
    }
    this.gitops.schedulePush();
  }

  private async findThread(project: string, name: string, id: string): Promise<Thread> {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new ArtifactError('not_found', 'Comment thread not found');
    const thread = await readThread(this.repoDir, project, name, id);
    if (!thread) throw new ArtifactError('not_found', 'Comment thread not found');
    return thread;
  }

  private static checkBody(body: string): string {
    const trimmed = body.trim();
    if (!trimmed) throw new ArtifactError('bad_request', 'Comment text must not be empty');
    if (trimmed.length > COMMENT_BODY_MAX) throw new ArtifactError('bad_request', 'Comment text exceeds ' + COMMENT_BODY_MAX + ' characters');
    return trimmed;
  }

  /** One page of a thread's full messages; reads only those message files. */
  threadMessages(project: string, name: string, id: string, offset: number, limit: number): Promise<{ thread: ThreadView; messages: CommentMessage[]; message_count: number; next_offset?: number }> {
    return this.gitops.withMutex(async () => {
      const text = await this.commentableText(project, name);
      const thread = await this.findThread(project, name, id);
      const from = Math.max(0, Math.floor(offset));
      const count = Math.min(Math.max(1, Math.floor(limit)), 100);
      let messages: CommentMessage[];
      try {
        messages = await readMessages(this.repoDir, project, name, id, from, count, thread.message_count);
      } catch (e) {
        throw new ArtifactError('internal', e instanceof Error ? e.message : String(e));
      }
      const next = from + messages.length;
      return { thread: viewThread(thread, text), messages, message_count: thread.message_count, next_offset: next < thread.message_count ? next : undefined };
    });
  }

  /** Threads of a Markdown document with current line positions and message previews. */
  listThreads(project: string, name: string): Promise<ThreadView[]> {
    return this.gitops.withMutex(async () => {
      const text = await this.commentableText(project, name);
      return (await readThreads(this.repoDir, project, name)).map((t) => viewThread(t, text));
    });
  }

  /**
   * Start a thread. Anchor with exactly one of: an exact source quote (agents),
   * a rendered selection (browser), or neither for a whole-document comment.
   */
  addThread(
    input: {
      project: string;
      name: string;
      body: string;
      quote?: { text: string; occurrence?: number };
      selection?: SelectionInput;
    },
    author: string,
  ): Promise<ThreadView> {
    return this.gitops.withMutex(async () => {
      const text = await this.commentableText(input.project, input.name);
      const body = Store.checkBody(input.body);
      if ((await readThreads(this.repoDir, input.project, input.name)).length >= THREADS_MAX)
        throw new ArtifactError('bad_request', 'A document holds at most ' + THREADS_MAX + ' comment threads');
      let anchor: Anchor | null = null;
      try {
        if (input.quote) anchor = anchorFromQuote(text, input.quote.text, input.quote.occurrence);
        else if (input.selection) anchor = anchorFromSelection(text, input.selection);
      } catch (e) {
        throw new ArtifactError('bad_request', e instanceof Error ? e.message : String(e));
      }
      const at = new Date(this.now()).toISOString();
      const first: CommentMessage = { id: newId(), author, body, created_at: at };
      const thread: Thread = {
        schema: 2,
        id: newId(),
        status: 'open',
        anchor,
        outdated: false,
        created_by: author,
        created_at: at,
        updated_at: at,
        resolved_by: null,
        resolved_at: null,
        message_count: 1,
        first: previewOf(first),
        latest: previewOf(first),
      };
      await this.commitThread(input.project, input.name, thread, 'comment: ' + input.project + '/' + input.name + ' by ' + author, { seq: 0, message: first });
      return viewThread(thread, text);
    });
  }

  /** Add a message to a thread. Replying never changes its status. */
  replyThread(project: string, name: string, id: string, body: string, author: string): Promise<ThreadView> {
    return this.gitops.withMutex(async () => {
      const text = await this.commentableText(project, name);
      const checked = Store.checkBody(body);
      const thread = await this.findThread(project, name, id);
      if (thread.message_count >= MESSAGES_MAX)
        throw new ArtifactError('bad_request', 'A thread holds at most ' + MESSAGES_MAX + ' messages');
      const at = new Date(this.now()).toISOString();
      const added: CommentMessage = { id: newId(), author, body: checked, created_at: at };
      const next: Thread = { ...thread, updated_at: at, message_count: thread.message_count + 1, latest: previewOf(added) };
      await this.commitThread(project, name, next, 'comment reply: ' + project + '/' + name + ' by ' + author, { seq: thread.message_count, message: added });
      return viewThread(next, text);
    });
  }

  /** Resolve or reopen a thread. */
  setThreadStatus(project: string, name: string, id: string, status: ThreadStatus, author: string): Promise<ThreadView> {
    return this.gitops.withMutex(async () => {
      const text = await this.commentableText(project, name);
      const thread = await this.findThread(project, name, id);
      if (thread.status === status) return viewThread(thread, text);
      const at = new Date(this.now()).toISOString();
      const next: Thread = {
        ...thread,
        status,
        updated_at: at,
        resolved_by: status === 'resolved' ? author : null,
        resolved_at: status === 'resolved' ? at : null,
      };
      await this.commitThread(project, name, next, 'comment ' + (status === 'resolved' ? 'resolve' : 'reopen') + ': ' + project + '/' + name + ' by ' + author);
      return viewThread(next, text);
    });
  }

  /**
   * Rebuild the index from `.index/**\/*.json` (step 3). A sidecar whose
   * artifact path is missing on disk is `git rm`'d in a second `recover:`
   * commit and skipped; invalid JSON or `schema` ≠ 1 ⇒ logged and skipped.
   *
   * MUST complete before the server accepts requests — clears and repopulates
   * the index non-atomically across awaits; reads during rebuild would see
   * partial state.
   */
  rebuildIndex(): Promise<void> {
    return this.gitops.withMutex(async () => {
      this.index.clear();
      this.galleryIndex.clear();
      const indexRoot = join(this.repoDir, '.index');
      const orphaned: string[] = [];
      if (existsSync(indexRoot)) {
        const entries = await readdir(indexRoot, { recursive: true, withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          const abs = join(entry.parentPath, entry.name);
          const rel = abs.slice(this.repoDir.length + 1);

          let meta: ArtifactMeta;
          try {
            meta = JSON.parse(await readFile(abs, 'utf8')) as ArtifactMeta;
          } catch {
            console.warn(`index rebuild: invalid JSON sidecar skipped: ${rel}`);
            continue;
          }
          if (meta.schema !== 1) {
            console.warn(`index rebuild: unsupported schema ${String(meta.schema)} skipped: ${rel}`);
            continue;
          }
          if (!existsSync(join(this.repoDir, this.artifactPath(meta.project, meta.name)))) {
            orphaned.push(rel);
            continue;
          }
          this.index.set(this.key(meta.project, meta.name), meta);
        }
      }

      const galleryRoot = join(this.repoDir, '.galleries');
      if (existsSync(galleryRoot)) {
        const entries = await readdir(galleryRoot, { recursive: true, withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          const abs = join(entry.parentPath, entry.name);
          const rel = abs.slice(this.repoDir.length + 1);
          let parsed: unknown;
          try {
            parsed = JSON.parse(await readFile(abs, 'utf8'));
          } catch {
            console.warn(`gallery rebuild: invalid JSON sidecar skipped: ${rel}`);
            continue;
          }
          const gallery = parseGalleryMeta(parsed);
          if (gallery === null || this.gallerySidecarPath(gallery.project, gallery.name) !== rel) {
            console.warn(`gallery rebuild: malformed sidecar skipped: ${rel}`);
            continue;
          }
          const complete = gallery.images.every((image) => {
            const artifact = this.index.get(this.key(gallery.project, image.name));
            return artifact?.gallery?.project === gallery.project && artifact.gallery.name === gallery.name;
          });
          if (!complete || gallery.images.length === 0) {
            console.warn(`gallery rebuild: incomplete gallery removed: ${rel}`);
            orphaned.push(rel);
            for (const artifact of this.index.values()) {
              if (artifact.gallery?.project === gallery.project && artifact.gallery.name === gallery.name) {
                orphaned.push(
                  this.artifactPath(artifact.project, artifact.name),
                  this.sidecarPath(artifact.project, artifact.name),
                );
                this.index.delete(this.key(artifact.project, artifact.name));
              }
            }
            continue;
          }
          this.galleryIndex.set(this.key(gallery.project, gallery.name), gallery);
        }
      }

      for (const artifact of [...this.index.values()]) {
        if (!artifact.gallery) continue;
        if (!this.galleryIndex.has(this.key(artifact.gallery.project, artifact.gallery.name))) {
          orphaned.push(
            this.artifactPath(artifact.project, artifact.name),
            this.sidecarPath(artifact.project, artifact.name),
          );
          this.index.delete(this.key(artifact.project, artifact.name));
        }
      }

      // Validate secondary references for diagnostics, but retain their raw value
      // in memory: unrelated writes must round-trip dormant memberships too.
      const known = this.projectNames(await this.organization());
      for (const meta of [...this.index.values(), ...this.galleryIndex.values()]) {
        if (meta.additional_projects === undefined) continue;
        const filtered = filterAdditionalProjects(meta.additional_projects, known);
        if (filtered.discarded) {
          console.warn('index rebuild: ignored invalid or missing additional project memberships');
        }
      }

      const uniqueOrphaned = [...new Set(orphaned)];
      if (uniqueOrphaned.length > 0) {
        await this.gitops.removeTracked(uniqueOrphaned);
        await this.gitops.commit('recover: startup reconciliation');
        this.gitops.schedulePush();
      }
    });
  }
}
