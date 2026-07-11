// Generates the P4 fixtures that are binary or harvested (P4 inventory).
// The hand-authored markdown/txt fixtures live in test/fixtures/md/ committed;
// this script produces the ones that must be built:
//
//   real-design-doc.md  — a copy of this project's design doc (harvest)
//   sample.json         — ~50 KB of synthetic-but-realistic package-lock JSON
//   large.txt           — > 512 KB of text (raw-bytes threshold)
//   pixel.png           — a 1×1 PNG
//   tone.wav            — a 1 s mono WAV
//
// Idempotent; safe to re-run. Run: npx tsx scripts/make-p4-fixtures.ts

import { mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const OUT = join(import.meta.dirname, '..', 'test', 'fixtures', 'md');
const DESIGN = join(import.meta.dirname, '..', 'docs', 'plans', '2026-07-10-artifacts-design.md');

mkdirSync(OUT, { recursive: true });

// ---- real-design-doc.md (harvest) -----------------------------------------
copyFileSync(DESIGN, join(OUT, 'real-design-doc.md'));

// ---- sample.json (~50 KB, package-lock shaped) ----------------------------
{
  const packages: Record<string, unknown> = {};
  let i = 0;
  while (JSON.stringify(packages).length < 50_000) {
    packages[`node_modules/pkg-${i}`] = {
      version: `1.${i}.0`,
      resolved: `https://registry.npmjs.org/pkg-${i}/-/pkg-${i}-1.${i}.0.tgz`,
      integrity: `sha512-${'a'.repeat(64)}==`,
      dependencies: { [`dep-${i}`]: `^${i}.0.0` },
    };
    i++;
  }
  const lock = { name: 'sample', lockfileVersion: 3, requires: true, packages };
  writeFileSync(join(OUT, 'sample.json'), JSON.stringify(lock, null, 2));
}

// ---- large.txt (> 512 KB) --------------------------------------------------
{
  const line = 'This line pads the fixture past the 512 KB code-viewer threshold.\n';
  const target = 600 * 1024;
  const buf: string[] = [];
  let size = 0;
  while (size < target) {
    buf.push(line);
    size += line.length;
  }
  writeFileSync(join(OUT, 'large.txt'), buf.join(''));
}

// ---- pixel.png (1×1) -------------------------------------------------------
{
  // Build a minimal valid 1×1 8-bit RGBA PNG from scratch (no image libs).
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // width
  ihdr.writeUInt32BE(1, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  // one scanline: filter byte 0 + 4 bytes RGBA (opaque red). PNG IDAT is a
  // zlib stream (header + deflate + adler32), so use deflateSync.
  const raw = Buffer.from([0x00, 0xff, 0x00, 0x00, 0xff]);
  const png = Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  writeFileSync(join(OUT, 'pixel.png'), png);
}

// ---- tone.wav (1 s mono, silence) -----------------------------------------
{
  const sampleRate = 8000;
  const seconds = 1;
  const numSamples = sampleRate * seconds;
  const dataSize = numSamples * 2; // 16-bit mono
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  // samples remain 0 (silence)
  writeFileSync(join(OUT, 'tone.wav'), buf);
}

// CRC-32 (PNG polynomial).
function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

console.log('P4 fixtures written to', OUT);
