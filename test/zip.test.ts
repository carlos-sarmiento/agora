// Unit tests for src/zip.ts safety gates that are awkward to reach through the
// full MCP path: the entry-count gate must fire on a LYING EOCD (count
// field says >10 000 while the archive holds a few entries) BEFORE yauzl
// streams the central directory into memory, and a file/dir name collision
// during extraction (`a` then `a/b`) must surface as zip_unsafe, not internal.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { extractBundle, ZipError } from '../src/zip.js';

const CONFIG = { allowed_extensions: ['txt', 'html', 'css'] as const };

interface Member {
  name: string;
  data: Buffer;
}

/** Minimal store-mode (method 0) zip writer — same layout as make-zip-fixtures. */
function buildZip(members: Member[], eocdTotalOverride?: number): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const m of members) {
    const nameBuf = Buffer.from(m.name, 'utf8');
    const crc = crc32(m.data) >>> 0;
    const size = m.data.byteLength;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 8); // store
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(size, 18);
    lh.writeUInt32LE(size, 22);
    lh.writeUInt16LE(nameBuf.byteLength, 26);
    const localRecord = Buffer.concat([lh, nameBuf, m.data]);
    local.push(localRecord);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 10); // store
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(size, 20);
    ch.writeUInt32LE(size, 24);
    ch.writeUInt16LE(nameBuf.byteLength, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([ch, nameBuf]));

    offset += localRecord.byteLength;
  }

  const localBlock = Buffer.concat(local);
  const centralBlock = Buffer.concat(central);
  const total = eocdTotalOverride ?? members.length;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(total, 8); // entries on this disk (patched for the lie)
  eocd.writeUInt16LE(total, 10); // total entries (patched for the lie)
  eocd.writeUInt32LE(centralBlock.byteLength, 12);
  eocd.writeUInt32LE(localBlock.byteLength, 16);

  return Buffer.concat([localBlock, centralBlock, eocd]);
}

describe('zip.ts safety gates', () => {
  let dest: string;
  beforeEach(async () => {
    dest = await mkdtemp(join(tmpdir(), 'zip-unit-'));
  });
  afterEach(async () => {
    await rm(dest, { recursive: true, force: true });
  });

  it.each(['html', 'HTML', 'htm', 'xhtml', 'css', 'js', 'mjs', 'cjs', 'wasm', 'webmanifest'])(
    'rejects website member .%s as bundle before extraction', async (ext) => {
      const buffer = buildZip([{ name: 'assets/page.' + ext, data: Buffer.from('website') }]);
      await expect(extractBundle({ buffer }, dest, { allowed_extensions: [ext.toLowerCase()] }))
        .rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('static_site') });
      expect(await readdir(dest)).toEqual([]);
    },
  );

  it('entry-count gate fires on a LYING EOCD before draining (DoS/OOM guard)', async () => {
    // Three real entries, but the EOCD claims 10 001. zip.entryCount reads the
    // EOCD field immediately after open, so the cap must reject here — WITHOUT
    // reading the (nonexistent) 10 001 central-dir records into an array.
    const buf = buildZip(
      [
        { name: 'a.txt', data: Buffer.from('a') },
        { name: 'b.txt', data: Buffer.from('b') },
        { name: 'c.txt', data: Buffer.from('c') },
      ],
      10_001,
    );
    // The reject must come from the DECLARED-count gate (zip.entryCount), not
    // from yauzl later choking on the phantom central-dir record — the message
    // distinguishes the two.
    await expect(extractBundle({ buffer: buf }, dest, CONFIG)).rejects.toMatchObject({
      code: 'zip_unsafe',
      message: expect.stringContaining('declared entry count too high'),
    });
    // Nothing was extracted — the reject happened before any write.
    await expect(readdir(dest)).resolves.toEqual([]);
  });

  it('a file/dir name collision (a then a/b.txt) ⇒ zip_unsafe, not internal', async () => {
    // `a.txt` is a file; `a.txt/inner.txt` then wants `a.txt` to be a directory.
    // The second write hits EEXIST/ENOTDIR — mapped to zip_unsafe (adversarial
    // archive), never a raw internal fault.
    const buf = buildZip([
      { name: 'a.txt', data: Buffer.from('i am a file') },
      { name: 'a.txt/inner.txt', data: Buffer.from('collision') },
    ]);
    await expect(extractBundle({ buffer: buf }, dest, CONFIG)).rejects.toBeInstanceOf(ZipError);
    await expect(extractBundle({ buffer: buf }, dest, CONFIG)).rejects.toMatchObject({
      code: 'zip_unsafe',
    });
  });
});
