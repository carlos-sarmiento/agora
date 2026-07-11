// Artifact store: in-memory index over sidecars, publish / remove /
// updateExpiry / sweep — every mutation inside the gitops mutex. The
// sidecar is written LAST during publish: it is the crash-recovery marker
// — do not reorder the writes.

import { existsSync } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { GitOps } from './gitops.js';
import { extOf, mimeFor } from './names.js';
import type { Config } from './config.js';
import { extractBundle, isZipMagic, ZipError, type ZipSource } from './zip.js';
import type { ArtifactKind, ArtifactMeta, GitOrigin } from './types.js';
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

/** expired-but-unswept is nonexistent on every read surface. */
export function isLive(meta: ArtifactMeta, now: number): boolean {
  return Date.parse(meta.expires_at) > now;
}

/**
 * Content source for a publish. Exactly one variant:
 *  - `content` — an in-memory Buffer (inline text/base64, D27).
 *  - `staged`  — a file already on the shared volume, moved into the tree by an
 *    atomic `fs.rename` inside the mutex. The rename IS the
 *    claim: a second concurrent claim of the same file fails at rename (ENOENT).
 *    On a post-rename publish failure the file is renamed BACK to `staged.path`
 *    so the upload handle stays claimable.
 *  - `bundle` — an INLINE zip Buffer to unpack as a static site.
 *    Validation runs FIRST inside the mutex, then extraction writes into
 *    `{project}/{name}/`. The Buffer is not persisted anywhere to move.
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
  | { bundle: ZipSource }
  | { bundleStaged: { binPath: string; claimedPath: string } };

export type PublishInput = {
  project: string;
  name: string;
  /** Required 1–500 chars on create; optional on overwrite (§3a). */
  description?: string;
  /** Already handler-validated per D9. */
  ttl_days: number;
  overwrite?: boolean;
  kind?: ArtifactKind;
  git_origin?: GitOrigin;
} & ContentSource;

export interface StoreOptions {
  gitops: GitOps;
  repoDir: string;
  /** Render cache root ({data_dir}/cache). Deletion paths only in P1. */
  cacheDir: string;
  /** Whitelist source for bundle-entry validation. */
  config: Pick<Config, 'allowed_extensions'>;
  /**
   * The boot-time renderer (P4). When present, publish writes the render
   * cache after commit (markdown ≤ 10 MB and code-viewable extensions). Optional
   * so P1–P3 unit suites can construct a Store without a highlighter.
   */
  renderer?: Renderer;
  now?: () => number;
}

export class Store {
  private readonly gitops: GitOps;
  private readonly repoDir: string;
  private readonly cacheDir: string;
  private readonly config: Pick<Config, 'allowed_extensions'>;
  private readonly renderer?: Renderer;
  private readonly now: () => number;
  /** Keyed `"{project}/{name}"`. */
  private readonly index = new Map<string, ArtifactMeta>();

  constructor(opts: StoreOptions) {
    this.gitops = opts.gitops;
    this.repoDir = opts.repoDir;
    this.cacheDir = opts.cacheDir;
    this.config = opts.config;
    this.renderer = opts.renderer;
    this.now = opts.now ?? (() => Date.now());
  }

  /** Render-cache root, for the web route's cache read/miss path. */
  get cacheRoot(): string {
    return this.cacheDir;
  }

  /** Whether a boot-time renderer is wired (P4). */
  get hasRenderer(): boolean {
    return this.renderer !== undefined;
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

  /** Live-filtered lookup. */
  get(project: string, name: string): ArtifactMeta | undefined {
    const meta = this.index.get(this.key(project, name));
    if (!meta || !isLive(meta, this.now())) return undefined;
    return meta;
  }

  /** Live artifacts, `updated_at` desc (ordering). */
  list(): ArtifactMeta[] {
    const t = this.now();
    return [...this.index.values()]
      .filter((m) => isLive(m, t))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  /**
   * Render-cache deletion hook. P1 only deletes; cache WRITING is
   * P4 — later phases extend this to cover whatever files the renderer emits.
   */
  async deleteCache(project: string, name: string): Promise<void> {
    for (const suffix of ['.body.html', '.toc.json']) {
      await rm(join(this.cacheDir, project, `${name}${suffix}`), { force: true });
    }
  }

  /**
   * Absolute path to an artifact's backing file (single-file kinds). Bundles
   * are directories and are not passed here.
   */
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
      if (meta.size_bytes > MAX_RENDER_BYTES) return; // D29 — never rendered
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

  /** `.md` ⇒ markdown, every other whitelisted ext ⇒ file. */
  private kindFor(name: string, kind: ArtifactKind | undefined): ArtifactKind {
    if (kind === 'bundle') return 'bundle';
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
    return this.gitops.withMutex(async () => {
      const t = this.now();
      const key = this.key(input.project, input.name);
      const existing = this.index.get(key);
      const live = existing !== undefined && isLive(existing, t);

      if (live && !input.overwrite) {
        throw new ArtifactError('conflict', `${key} already exists`, existing);
      }
      const isOverwrite = live; // overwriting a live entry; expired = fresh create
      if (!isOverwrite && (input.description === undefined || input.description === '')) {
        throw new ArtifactError('bad_request', 'description is required on create');
      }

      const staged = 'staged' in input ? input.staged : undefined;
      const contentBuf = 'content' in input ? input.content : undefined;
      const bundle = 'bundle' in input ? input.bundle : undefined;
      const bundleStaged = 'bundleStaged' in input ? input.bundleStaged : undefined;
      // A bundle ContentSource (inline OR staged) always means the bundle kind —
      // the source and the stored kind are one invariant, independent of
      // input.kind.
      const isBundle = bundle !== undefined || bundleStaged !== undefined;
      const kind = isBundle ? 'bundle' : this.kindFor(input.name, input.kind);

      const nowIso = new Date(t).toISOString();

      const artifactRel = this.artifactPath(input.project, input.name);
      const sidecarRel = this.sidecarPath(input.project, input.name);
      const touched = [artifactRel, sidecarRel];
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
        // the byte count and its type is the D28 MIME for its extension.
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
          );
          sizeBytes = extracted;
          contentType = 'text/html; charset=utf-8';
        } else if (bundle) {
          // Inline bundle (base64 Buffer). D20/D25: validation runs FIRST inside
          // extractBundle — a validation failure (or a mid-extraction fault)
          // throws before the sidecar exists; the catch below rolls back any
          // partial tree. There is no staged file to move.
          const { sizeBytes: extracted } = await extractBundle(bundle, abs, this.config);
          sizeBytes = extracted;
          contentType = 'text/html; charset=utf-8';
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
          schema: 1,
          project: input.project,
          name: input.name,
          kind,
          // overwrite with omitted description keeps the previous one (§3a)
          description: input.description ?? (isOverwrite ? existing!.description : ''),
          agent: identity,
          content_type: contentType,
          size_bytes: sizeBytes,
          created_at: isOverwrite ? existing!.created_at : nowIso,
          updated_at: nowIso,
          expires_at: new Date(t + input.ttl_days * 86_400_000).toISOString(),
          git_origin: input.git_origin ?? null,
        };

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
    });
  }

  /** Remove: live check ⇒ `not_found`; git rm + commit + cache delete. */
  remove(project: string, name: string, identity: string): Promise<void> {
    return this.gitops.withMutex(async () => {
      const key = this.key(project, name);
      const meta = this.index.get(key);
      if (!meta || !isLive(meta, this.now())) {
        throw new ArtifactError('not_found', `${key} not found`);
      }
      await this.gitops.removeTracked([this.artifactPath(project, name), this.sidecarPath(project, name)]);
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
      if (!meta || !isLive(meta, this.now())) {
        throw new ArtifactError('not_found', `${key} not found`);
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
      const t = this.now();
      const expired = [...this.index.values()].filter((m) => !isLive(m, t));
      if (expired.length === 0) return 0;

      const paths: string[] = [];
      for (const m of expired) {
        paths.push(this.artifactPath(m.project, m.name), this.sidecarPath(m.project, m.name));
      }
      await this.gitops.removeTracked(paths);

      const names = expired.map((m) => this.key(m.project, m.name));
      const listed = names.length > 5 ? [...names.slice(0, 5), '…'] : names;
      await this.gitops.commit(`expire: ${expired.length} artifact(s): ${listed.join(', ')}`);

      for (const m of expired) {
        await this.deleteCache(m.project, m.name);
        this.index.delete(this.key(m.project, m.name));
      }
      this.gitops.schedulePush();
      return expired.length;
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
      const indexRoot = join(this.repoDir, '.index');
      if (!existsSync(indexRoot)) return;

      const entries = await readdir(indexRoot, { recursive: true, withFileTypes: true });
      const orphaned: string[] = [];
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

      if (orphaned.length > 0) {
        await this.gitops.removeTracked(orphaned);
        await this.gitops.commit('recover: startup reconciliation');
        this.gitops.schedulePush();
      }
    });
  }
}
