// Bundle zip fixtures — SIX synthetic, labeled archives written under
// test/fixtures/zip/. Everything here is generated from raw zip bytes with a
// minimal store-mode (compression method 0) writer, so there is no archiver
// dependency and the adversarial fixtures (a `../` slip entry, a 10 001-entry
// bomb) can be built exactly — real archivers refuse to emit a zip-slip name.
//
// Run: `pnpm exec tsx scripts/make-zip-fixtures.ts`. The bundle vitest suite regenerates
// these in a beforeAll so the committed copies are a convenience, not a
// dependency; keep this generator authoritative.
//
// Fixtures:
//  - ok-site.zip        assets/ (explicit dir entry) + index.html + assets/site.css
//                       + assets/logo.png + assets/font.woff2
//  - slip.zip           one entry named `../evil.txt` (zip-slip; yauzl rejects)
//  - bomb-count.zip     10 001 tiny entries (entry-count cap is 10 000)
//  - forbidden-ext.zip  index.html + x.exe (.exe not whitelisted)
//  - no-index.zip        page.html + assets/site.css, NO index.html
//  - empty.zip           bare end-of-central-directory record (PK\x05\x06)
//  - quote-name.zip      index.html + an entry whose basename contains a `"`
//                        (a"b.html) — exercises Content-Disposition sanitizing

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';

/** A single file to place in the archive (store mode — no compression). */
interface ZipMember {
  name: string;
  data: Buffer;
}

const DOS_TIME = 0; // 00:00:00 — fixed so fixtures are byte-stable.
const DOS_DATE = 0x21; // 1980-01-01 (the DOS epoch); harmless, never inspected.

/**
 * Build a store-mode (method 0) zip from members, in listed order. Directory
 * entries can be included by passing a `name` ending in `/` with empty data.
 * The writer emits local file headers + data, then the central directory, then
 * the end-of-central-directory record — the minimum a conformant reader needs.
 */
function buildZip(members: ZipMember[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const m of members) {
    const nameBuf = Buffer.from(m.name, 'utf8');
    const crc = crc32(m.data) >>> 0;
    const size = m.data.byteLength;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature PK\x03\x04
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0, 6); // general purpose bit flag
    localHeader.writeUInt16LE(0, 8); // compression method 0 (store)
    localHeader.writeUInt16LE(DOS_TIME, 10);
    localHeader.writeUInt16LE(DOS_DATE, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18); // compressed size (== uncompressed, store)
    localHeader.writeUInt32LE(size, 22); // uncompressed size
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    const localRecord = Buffer.concat([localHeader, nameBuf, m.data]);
    local.push(localRecord);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central dir header signature PK\x01\x02
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0, 8); // gp bit flag
    centralHeader.writeUInt16LE(0, 10); // method 0
    centralHeader.writeUInt16LE(DOS_TIME, 12);
    centralHeader.writeUInt16LE(DOS_DATE, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20); // compressed size
    centralHeader.writeUInt32LE(size, 24); // uncompressed size
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header
    central.push(Buffer.concat([centralHeader, nameBuf]));

    offset += localRecord.byteLength;
  }

  const localBlock = Buffer.concat(local);
  const centralBlock = Buffer.concat(central);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature PK\x05\x06
  eocd.writeUInt16LE(0, 4); // this disk
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(members.length, 8); // entries on this disk
  eocd.writeUInt16LE(members.length, 10); // total entries
  eocd.writeUInt32LE(centralBlock.byteLength, 12); // central dir size
  eocd.writeUInt32LE(localBlock.byteLength, 16); // central dir offset
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([localBlock, centralBlock, eocd]);
}

/** A bare EOCD with zero entries — the `PK\x05\x06` empty zip (not_a_zip). */
function buildEmptyZip(): Buffer {
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  // all counts/sizes/offset already zero from alloc
  return eocd;
}

// A 1x1 transparent PNG (67 bytes) — a real PNG signature so MIME/serving is
// exercised end to end.
const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

// A tiny valid-enough woff2: the wOF2 signature + zero-padding. Serving only
// checks the extension for MIME; the bytes are never parsed.
const WOFF2 = Buffer.concat([Buffer.from('wOF2', 'ascii'), Buffer.alloc(60)]);

const INDEX_HTML = Buffer.from(
  '<!doctype html><html><head><link rel="stylesheet" href="assets/site.css"></head>' +
    '<body><h1>ok-site</h1><img src="assets/logo.png" alt="logo"></body></html>\n',
  'utf8',
);
const SITE_CSS = Buffer.from('body{font-family:system-ui;margin:2rem}h1{color:#0b57d0}\n', 'utf8');

async function main(): Promise<void> {
  const outDir = join(import.meta.dirname, '..', 'test', 'fixtures', 'zip');
  await mkdir(outDir, { recursive: true });

  const write = async (name: string, buf: Buffer): Promise<void> => {
    await writeFile(join(outDir, name), buf);
    process.stdout.write(`  ${name.padEnd(20)} ${buf.byteLength} bytes\n`);
  };

  // ok-site.zip — index.html + css + png + woff2 (all whitelisted), plus an
  // EXPLICIT `assets/` directory entry (trailing slash, no extension). yauzl
  // reports it as a directory; validation/extraction must skip it —
  // otherwise its extensionless name would trip the whitelist as
  // forbidden_extension. This proves the isDirectory skip branch end to end.
  await write(
    'ok-site.zip',
    buildZip([
      { name: 'assets/', data: Buffer.alloc(0) },
      { name: 'index.html', data: INDEX_HTML },
      { name: 'assets/site.css', data: SITE_CSS },
      { name: 'assets/logo.png', data: PNG_1x1 },
      { name: 'assets/font.woff2', data: WOFF2 },
    ]),
  );

  // slip.zip — a single entry that escapes the extraction root. yauzl's
  // validateFileName rejects it ⇒ zip_unsafe.
  await write(
    'slip.zip',
    buildZip([{ name: '../evil.txt', data: Buffer.from('pwned\n', 'utf8') }]),
  );

  // bomb-count.zip — 10 001 tiny entries; the count cap is 10 000 ⇒ zip_unsafe.
  const bombMembers: ZipMember[] = [];
  for (let i = 0; i < 10_001; i++) {
    bombMembers.push({ name: `f${i}.txt`, data: Buffer.from(String(i)) });
  }
  await write('bomb-count.zip', buildZip(bombMembers));

  // forbidden-ext.zip — a whitelisted index plus a non-whitelisted x.exe ⇒
  // forbidden_extension.
  await write(
    'forbidden-ext.zip',
    buildZip([
      { name: 'index.html', data: INDEX_HTML },
      { name: 'x.exe', data: Buffer.from('MZ\x90\x00', 'binary') },
    ]),
  );

  // no-index.zip — whitelisted files but NO index.html: publishes, root serves
  // 404, subpaths serve.
  await write(
    'no-index.zip',
    buildZip([
      { name: 'page.html', data: Buffer.from('<h1>a page</h1>\n', 'utf8') },
      { name: 'assets/site.css', data: SITE_CSS },
    ]),
  );

  await write('documents.zip', buildZip([{ name: 'notes.txt', data: Buffer.from('Notes') }]));

  // empty.zip — bare EOCD (PK\x05\x06). Magic bytes are not PK\x03\x04 ⇒ not_a_zip.
  await write('empty.zip', buildEmptyZip());

  // quote-name.zip — a whitelisted index plus an entry whose basename contains a
  // literal double-quote (`a"b.html`, .html is whitelisted, no slash/`..` so it
  // survives yauzl's validateFileName and serves). Exercises the
  // Content-Disposition filename sanitizer: served verbatim, the `"` would break
  // out of the quoted-string in the header.
  await write(
    'quote-name.zip',
    buildZip([
      { name: 'index.html', data: INDEX_HTML },
      { name: 'a"b.html', data: Buffer.from('<h1>quoted</h1>\n', 'utf8') },
    ]),
  );
}

main().catch((e: unknown) => {
  process.stderr.write(`make-zip-fixtures failed: ${e instanceof Error ? e.stack : String(e)}\n`);
  process.exit(1);
});
