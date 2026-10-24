// Bundle zip handling (zip / D20 / D21) — yauzl ^3.4 with the safety gates
// a static-site bundle needs before its files touch the tree. Untrusted zips
// only: `decodeStrings: true` makes yauzl auto-reject zip-slip names (it emits
// an `error` event on the offending entry — mapped here to `zip_unsafe`).
//
// The public entry point is `extractBundle(source, destDir, config)`. It:
//   1. Opens the archive ONCE (from a file path OR an in-memory Buffer).
//   2. Reads EVERY entry first (caps + whitelist), rejecting the whole
//      archive before a single byte is written (this is the "validation FIRST"
//      contract relies on for staged bundles).
//   3. Streams each FILE entry to disk via openReadStream (never buffering a
//      whole entry), mkdir-ing file dirnames (directory entries end `/` and are
//      skipped). Entry names are used verbatim, case-sensitive,
//      with no normalization beyond yauzl's own slip check.
//
// Magic-byte detection lives in `isZipMagic` and is applied by the caller
// BEFORE this module: an empty-zip (`PK\x05\x06`) is `not_a_zip`, so extraction
// is only reached for archives that begin `PK\x03\x04`.

import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { extOf, isAllowed } from './names.js';

/** Local-file-header magic that a real (non-empty) zip begins with. */
const ZIP_LOCAL_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // PK\x03\x04

// caps. `[owner]`: 4× the 1 GB upload cap.
const MAX_TOTAL_UNCOMPRESSED = 4 * 1024 * 1024 * 1024; // 4 GB
const MAX_ENTRY_COUNT = 10_000;
const MAX_SINGLE_ENTRY = 1 * 1024 * 1024 * 1024; // 1 GB

/** Website files require the explicit static_site publication contract. */
export const WEBSITE_EXTENSIONS = new Set(['html', 'htm', 'xhtml', 'css', 'js', 'mjs', 'cjs', 'wasm', 'webmanifest']);

/** codes this module raises. */
export type ZipErrorCode = 'not_a_zip' | 'zip_unsafe' | 'forbidden_extension' | 'bad_request';

/** Thrown by bundle validation/extraction; maps 1:1 to a tool error. */
export class ZipError extends Error {
  readonly code: ZipErrorCode;
  constructor(code: ZipErrorCode, message: string) {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

/**
 * magic-byte test: a bundle's content must begin with the local-file-header
 * signature `PK\x03\x04`. An empty-zip end-of-central-directory (`PK\x05\x06`)
 * and anything else fail — the caller raises `not_a_zip`.
 */
export function isZipMagic(head: Buffer): boolean {
  return head.length >= 4 && head.subarray(0, 4).equals(ZIP_LOCAL_MAGIC);
}

/** A single-file source: either a path on disk (staged `.bin`) or a Buffer (inline). */
export type ZipSource = { path: string } | { buffer: Buffer };

/**
 * Open a yauzl ZipFile from either source with the untrusted-input options:
 *  - `decodeStrings: true` — slip protection (yauzl validates entry names).
 *  - `lazyEntries: true`   — WE drive the cursor (read-all-first validation).
 *  - `autoClose: false`    — keep the fd open AFTER the `end` event so the
 *    second pass can `openReadStream` each entry (yauzl auto-closes on `end`
 *    by default, which would EBADF the extraction — the `finally` in
 *    extractBundle closes it).
 * Rejects with `not_a_zip` when yauzl cannot parse the container.
 */
function openZip(source: ZipSource): Promise<ZipFile> {
  const opts = { decodeStrings: true, lazyEntries: true, autoClose: false } as const;
  return new Promise((resolve, reject) => {
    const cb = (err: Error | null, zip?: ZipFile): void => {
      if (err || !zip) {
        reject(new ZipError('not_a_zip', `not a readable zip: ${err?.message ?? 'unknown'}`));
        return;
      }
      resolve(zip);
    };
    if ('path' in source) yauzl.open(source.path, opts, cb);
    else yauzl.fromBuffer(source.buffer, opts, cb);
  });
}

/**
 * Drain every entry from an open zip (lazyEntries cursor), returning them in
 * archive order. A yauzl `error` event — notably a zip-slip name that fails
 * `validateFileName` — rejects with `zip_unsafe`. This is the read-all-first
 * pass; nothing is written to disk here.
 *
 * The entry-count cap is checked in TWO places for defense in depth:
 *   1. Against `zip.entryCount` (the EOCD's declared total, known the moment
 *      the archive opens) BEFORE this drain starts — so a crafted archive
 *      declaring millions of central-dir entries is rejected without ever
 *      accumulating them into `entries` (the OOM/DoS guard).
 *   2. Inside the `entry` listener, as a belt-and-suspenders bound in case the
 *      EOCD under-reports and yauzl streams more entries than it declared.
 * The post-drain `validateEntries` check remains as a third, harmless backstop.
 */
function readAllEntries(zip: ZipFile): Promise<Entry[]> {
  return new Promise((resolve, reject) => {
    if (zip.entryCount > MAX_ENTRY_COUNT) {
      reject(
        new ZipError('zip_unsafe', `declared entry count too high: ${zip.entryCount} > ${MAX_ENTRY_COUNT}`),
      );
      return;
    }
    const entries: Entry[] = [];
    zip.on('entry', (entry: Entry) => {
      if (entries.length >= MAX_ENTRY_COUNT) {
        reject(new ZipError('zip_unsafe', `too many entries: > ${MAX_ENTRY_COUNT}`));
        return;
      }
      entries.push(entry);
      zip.readEntry();
    });
    zip.on('end', () => resolve(entries));
    zip.on('error', (err: Error) => {
      // decodeStrings makes yauzl validate names and emit `error` on a slip
      // (e.g. `../evil.txt`) — that IS the "fails yauzl validation" case.
      reject(new ZipError('zip_unsafe', `unsafe zip entry: ${err.message}`));
    });
    zip.readEntry();
  });
}

/** yauzl marks directory entries by a trailing `/`. */
function isDirectory(entry: Entry): boolean {
  return entry.fileName.endsWith('/');
}

/**
 * Enforce the caps + whitelist over the full entry set. Throws the
 * matching ZipError; returns the file entries (directories dropped) and their
 * summed uncompressed size on success.
 */
function validateEntries(
  entries: Entry[],
  config: { allowed_extensions: readonly string[] },
): { files: Entry[]; totalBytes: number } {
  if (entries.length > MAX_ENTRY_COUNT) {
    throw new ZipError('zip_unsafe', `too many entries: ${entries.length} > ${MAX_ENTRY_COUNT}`);
  }

  let totalBytes = 0;
  const files: Entry[] = [];
  for (const entry of entries) {
    if (isDirectory(entry)) continue; // dirs are made via mkdir on file dirnames
    if (entry.uncompressedSize > MAX_SINGLE_ENTRY) {
      throw new ZipError('zip_unsafe', `entry too large: ${entry.fileName} (${entry.uncompressedSize} bytes)`);
    }
    totalBytes += entry.uncompressedSize;
    if (totalBytes > MAX_TOTAL_UNCOMPRESSED) {
      throw new ZipError('zip_unsafe', `archive too large: > ${MAX_TOTAL_UNCOMPRESSED} bytes uncompressed`);
    }
    // every FILE entry's extension must be whitelisted (dirs exempt).
    const ext = extOf(entry.fileName);
    if (!isAllowed(ext, config)) {
      throw new ZipError('forbidden_extension', `bundle entry has forbidden extension: ${entry.fileName}`);
    }
    files.push(entry);
  }
  return { files, totalBytes };
}

/** Open one entry's decompressed byte stream (never buffered whole). */
function openEntryStream(zip: ZipFile, entry: Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(err ?? new Error(`no stream for ${entry.fileName}`));
        return;
      }
      resolve(stream);
    });
  });
}

/**
 * Validate then extract a bundle into `destDir`. Validation runs over
 * the FULL entry set before any write, so a rejected archive leaves `destDir`
 * untouched (staged-bundle contract). Returns the summed uncompressed size
 * of the extracted files (`size_bytes` for bundles).
 *
 * Directory entries are skipped; each file's parent dirs are created with
 * `mkdir recursive`. Names are used verbatim — yauzl's slip
 * check already guaranteed they stay within `destDir`.
 */
export async function extractBundle(
  source: ZipSource,
  destDir: string,
  config: { allowed_extensions: readonly string[] },
  kind: 'bundle' | 'static_site' = 'bundle',
): Promise<{ sizeBytes: number }> {
  const zip = await openZip(source);
  try {
    const entries = await readAllEntries(zip);
    const { files, totalBytes } = validateEntries(entries, config);

    if (kind === 'bundle' && files.some(entry => WEBSITE_EXTENSIONS.has(extOf(entry.fileName)))) {
      throw new ZipError('bad_request', 'Website files cannot be published as kind: bundle. Retry the same upload_handle with kind: static_site and base_path: /{project}/{name}/, or use kind: auto with a .zip name for an archive download.');
    }
    if (kind === 'static_site' && !files.some(entry => entry.fileName === 'index.html')) {
      throw new ZipError('bad_request', 'static_site requires index.html at the ZIP root. Zip the contents of your build directory, not its containing folder.');
    }
    await mkdir(destDir, { recursive: true });
    for (const entry of files) {
      const abs = join(destDir, entry.fileName);
      try {
        // A colliding archive (a FILE entry `a`, then `a/b` needing `a` to be a
        // directory — or vice versa) makes mkdir/openWriteStream fail EEXIST or
        // ENOTDIR. That is an adversarial/malformed zip, not a server fault, so
        // it surfaces as zip_unsafe — never a raw internal.
        await mkdir(dirname(abs), { recursive: true });
        const stream = await openEntryStream(zip, entry);
        await pipeline(stream, createWriteStream(abs));
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'EEXIST' || code === 'ENOTDIR') {
          throw new ZipError('zip_unsafe', `colliding bundle entry: ${entry.fileName}`);
        }
        throw e;
      }
    }
    return { sizeBytes: totalBytes };
  } finally {
    zip.close();
  }
}
