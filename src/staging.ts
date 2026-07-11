// Staging store: upload handles created by POST /upload, claimed by
// publish_artifact{upload_handle}. Records live in a Map mirrored to
// `{stagingDir}/{handle}.json`; bytes at `{stagingDir}/{handle}.bin`. A record
// is created ONLY on a complete successful upload; it is consumed ONLY on a
// successful publish — on any publish error the handle stays claimable until
// purge. ALL time reads go through the injected clock.

import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { StagingRecord } from './types.js';

export interface StagingOptions {
  /** `{data_dir}/staging`. */
  stagingDir: string;
  /** default 30; a record older than this is purgeable. */
  claimMinutes: number;
  /** Injectable clock. */
  now?: () => number;
}

/** Result of a successful claim — the caller reads the `.bin` from here. */
export interface ClaimedHandle {
  handle: string;
  binPath: string;
  record: StagingRecord;
}

export class Staging {
  private readonly stagingDir: string;
  private readonly claimMs: number;
  private readonly now: () => number;
  private readonly records = new Map<string, StagingRecord>();

  constructor(opts: StagingOptions) {
    this.stagingDir = opts.stagingDir;
    this.claimMs = opts.claimMinutes * 60_000;
    this.now = opts.now ?? (() => Date.now());
  }

  binPath(handle: string): string {
    return join(this.stagingDir, `${handle}.bin`);
  }

  private jsonPath(handle: string): string {
    return join(this.stagingDir, `${handle}.json`);
  }

  /** Reload records from `{stagingDir}/*.json` at startup (step 1). */
  async reload(): Promise<void> {
    this.records.clear();
    await mkdir(this.stagingDir, { recursive: true });
    const entries = await readdir(this.stagingDir).catch(() => [] as string[]);
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const abs = join(this.stagingDir, name);
      try {
        const rec = JSON.parse(await readFile(abs, 'utf8')) as StagingRecord;
        if (typeof rec.handle === 'string' && typeof rec.size_bytes === 'number') {
          this.records.set(rec.handle, rec);
        }
      } catch {
        console.warn(`staging reload: invalid record skipped: ${name}`);
      }
    }
  }

  /**
   * Register a completed upload: write the `.json` mirror and add the record.
   * The `.bin` is already on disk (the caller streamed it). Returns the record.
   */
  async register(rec: StagingRecord): Promise<StagingRecord> {
    await mkdir(this.stagingDir, { recursive: true });
    await writeFile(this.jsonPath(rec.handle), JSON.stringify(rec, null, 2) + '\n');
    this.records.set(rec.handle, rec);
    return rec;
  }

  /** Lookup a live (registered) record. */
  get(handle: string): StagingRecord | undefined {
    return this.records.get(handle);
  }

  /**
   * Claim a handle for a NON-bundle publish: atomically `fs.rename` the
   * `.bin` into `destPath` (staging + repo share the volume, gotcha 12). The
   * record is consumed here (record + `.json` deleted) — call ONLY once the
   * publish is guaranteed to proceed; on a downstream publish error the caller
   * must NOT have called this. Returns the record for size/metadata.
   *
   * Throws if the handle is unknown or its `.bin` is missing (⇒ `bad_handle`
   * upstream).
   */
  async claimRename(handle: string, destPath: string): Promise<StagingRecord> {
    const rec = this.records.get(handle);
    if (!rec || !existsSync(this.binPath(handle))) {
      throw new StagingError(`unknown or already-claimed handle: ${handle}`);
    }
    await mkdir(join(destPath, '..'), { recursive: true });
    await rename(this.binPath(handle), destPath);
    await this.forget(handle);
    return rec;
  }

  /**
   * Resolve a handle to its `.bin` for a bundle publish: the caller reads
   * the archive directly from `.bin`, and on successful extraction calls
   * `consume(handle)` to delete `.bin` + `.json` + record. On failure the
   * caller consumes nothing and the handle stays claimable. Throws (⇒
   * `bad_handle`) when unknown or the `.bin` is gone.
   */
  resolveForRead(handle: string): ClaimedHandle {
    const rec = this.records.get(handle);
    if (!rec || !existsSync(this.binPath(handle))) {
      throw new StagingError(`unknown or already-claimed handle: ${handle}`);
    }
    return { handle, binPath: this.binPath(handle), record: rec };
  }

  /** Delete `.bin` + `.json` + record (bundle success path). */
  async consume(handle: string): Promise<void> {
    await rm(this.binPath(handle), { force: true });
    await this.forget(handle);
  }

  /** Drop the record + `.json` mirror (the `.bin` is already gone/renamed). */
  private async forget(handle: string): Promise<void> {
    this.records.delete(handle);
    await rm(this.jsonPath(handle), { force: true });
  }

  /** Count of `.bin` files on disk (healthz `staging_files`). */
  async binCount(): Promise<number> {
    const entries = await readdir(this.stagingDir).catch(() => [] as string[]);
    return entries.filter((n) => n.endsWith('.bin')).length;
  }

  /**
   * Purge: registered records older than the claim window (delete
   * `.bin` + `.json` + Map entry) AND orphaned `.bin` files with no record
   * (crash mid-upload) whose mtime is older than the window. Returns the number
   * of handles purged.
   */
  async purge(): Promise<number> {
    const t = this.now();
    let purged = 0;

    for (const [handle, rec] of [...this.records]) {
      if (Date.parse(rec.created_at) + this.claimMs < t) {
        await rm(this.binPath(handle), { force: true });
        await this.forget(handle);
        purged += 1;
      }
    }

    // Orphaned .bin files with no record (crash mid-upload).
    const entries = await readdir(this.stagingDir).catch(() => [] as string[]);
    for (const name of entries) {
      if (!name.endsWith('.bin')) continue;
      const handle = name.slice(0, -'.bin'.length);
      if (this.records.has(handle)) continue;
      const abs = join(this.stagingDir, name);
      try {
        const st = await stat(abs);
        if (st.mtimeMs + this.claimMs < t) {
          await rm(abs, { force: true });
          purged += 1;
        }
      } catch {
        // vanished under us — nothing to do
      }
    }
    return purged;
  }
}

/** Thrown by claim/resolve when a handle is unknown/consumed ⇒ `bad_handle`. */
export class StagingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StagingError';
  }
}
