import { createReadStream, createWriteStream } from 'node:fs';
import { open, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { SaxesParser, type SaxesTagPlain } from 'saxes';
import { extOf, mimeFor, normalizeName, validateName, validateProject } from './names.js';
import type { GalleryImage, GalleryMeta, JsonObject, JsonValue } from './types.js';

export const GALLERY_IMAGE_EXTS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
]);

const METADATA_MAX_BYTES = 64 * 1024;
const METADATA_MAX_DEPTH = 8;

export class GalleryValidationError extends Error {
  readonly code: 'invalid_image' | 'bad_metadata';

  constructor(code: 'invalid_image' | 'bad_metadata', message: string) {
    super(message);
    this.name = 'GalleryValidationError';
    this.code = code;
  }
}

function jsonDepth(value: JsonValue, depth = 0): number {
  if (value === null || typeof value !== 'object') return depth;
  if (Array.isArray(value)) {
    return value.reduce<number>(
      (max, item) => Math.max(max, jsonDepth(item, depth + 1)),
      depth + 1,
    );
  }
  return Object.values(value).reduce<number>(
    (max, item) => Math.max(max, jsonDepth(item, depth + 1)),
    depth + 1,
  );
}

/** Clone and bound arbitrary JSON metadata so sidecars and pages stay tractable. */
export function normalizeMetadata(value: unknown): JsonObject {
  if (value === undefined) return {};
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    throw new GalleryValidationError('bad_metadata', 'metadata must be a JSON object');
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new GalleryValidationError('bad_metadata', 'metadata must be JSON-serializable');
  }
  if (encoded === undefined || Buffer.byteLength(encoded) > METADATA_MAX_BYTES) {
    throw new GalleryValidationError(
      'bad_metadata',
      `metadata must be at most ${METADATA_MAX_BYTES} bytes`,
    );
  }
  const cloned = JSON.parse(encoded) as JsonObject;
  if (jsonDepth(cloned) > METADATA_MAX_DEPTH) {
    throw new GalleryValidationError(
      'bad_metadata',
      `metadata nesting must be at most ${METADATA_MAX_DEPTH} levels`,
    );
  }
  return cloned;
}

function storedMetadata(value: unknown): JsonObject | null {
  if (value === null || Array.isArray(value) || typeof value !== 'object') return null;
  try {
    return normalizeMetadata(value);
  } catch {
    return null;
  }
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

/** Parse and fully validate an on-disk gallery sidecar before using it. */
export function parseGalleryMeta(value: unknown): GalleryMeta | null {
  if (value === null || Array.isArray(value) || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (
    raw.schema !== 1 ||
    typeof raw.project !== 'string' ||
    normalizeName(raw.project) !== raw.project ||
    !validateProject(raw.project) ||
    typeof raw.name !== 'string' ||
    normalizeName(raw.name) !== raw.name ||
    !validateName(raw.name) ||
    typeof raw.title !== 'string' ||
    raw.title.trim().length === 0 ||
    typeof raw.description !== 'string' ||
    typeof raw.created_by !== 'string' ||
    raw.created_by.length === 0 ||
    typeof raw.updated_by !== 'string' ||
    raw.updated_by.length === 0 ||
    !validTimestamp(raw.created_at) ||
    !validTimestamp(raw.updated_at) ||
    !validTimestamp(raw.expires_at) ||
    !Array.isArray(raw.images) ||
    raw.images.length === 0
  ) {
    return null;
  }

  const metadata = storedMetadata(raw.metadata);
  if (metadata === null) return null;

  const names = new Set<string>();
  const images: GalleryImage[] = [];
  for (const value of raw.images) {
    if (value === null || Array.isArray(value) || typeof value !== 'object') return null;
    const image = value as Record<string, unknown>;
    if (
      typeof image.name !== 'string' ||
      normalizeName(image.name) !== image.name ||
      !validateName(image.name) ||
      !GALLERY_IMAGE_EXTS.has(extOf(image.name)) ||
      names.has(image.name) ||
      !nullableString(image.caption) ||
      !nullableString(image.alt) ||
      !nullableString(image.group)
    ) {
      return null;
    }
    const imageMetadata = storedMetadata(image.metadata);
    if (imageMetadata === null) return null;
    names.add(image.name);
    images.push({
      name: image.name,
      caption: image.caption,
      alt: image.alt,
      group: image.group,
      metadata: imageMetadata,
    });
  }

  return {
    ...(raw.additional_projects === undefined ? {} : {
      additional_projects: raw.additional_projects,
    }),
    schema: 1,
    project: raw.project,
    name: raw.name,
    title: raw.title,
    description: raw.description,
    metadata,
    images,
    created_by: raw.created_by,
    updated_by: raw.updated_by,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    expires_at: raw.expires_at,
  };
}

async function readHead(path: string, length: number): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function hasRasterMagic(ext: string, head: Buffer): boolean {
  if (ext === 'png') {
    return head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  }
  if (ext === 'jpg' || ext === 'jpeg') {
    return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  }
  if (ext === 'gif') {
    const sig = head.subarray(0, 6).toString('ascii');
    return sig === 'GIF87a' || sig === 'GIF89a';
  }
  if (ext === 'webp') {
    return head.length >= 12 &&
      head.subarray(0, 4).toString('ascii') === 'RIFF' &&
      head.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

const SVG_TAGS = new Set([
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'defs', 'linearGradient', 'radialGradient', 'stop', 'clipPath',
  'mask', 'pattern', 'marker', 'title', 'desc',
]);

const SVG_ATTRIBUTES = new Set([
  'xmlns', 'viewBox', 'width', 'height', 'preserveAspectRatio', 'id', 'class',
  'd', 'points', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry',
  'fill', 'fill-rule', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-opacity',
  'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'opacity', 'transform',
  'offset', 'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform',
  'clip-path', 'mask', 'marker-start', 'marker-mid', 'marker-end', 'font-family',
  'font-size', 'font-weight', 'text-anchor', 'dominant-baseline', 'role',
  'aria-label', 'aria-labelledby', 'focusable',
]);

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function safeSvgAttribute(name: string, value: string): boolean {
  if (!SVG_ATTRIBUTES.has(name) || /^on/i.test(name)) return false;
  const trimmed = value.trim();
  if (/javascript:|data:|https?:|file:/i.test(trimmed)) return false;
  if (/url\s*\(/i.test(trimmed) && !/^url\(#[A-Za-z0-9_.:-]+\)$/.test(trimmed)) return false;
  return true;
}

/**
 * Stream a conservative SVG allowlist into `outputPath`. Scripts, external
 * resources, foreignObject, CSS, event handlers, entities, and doctypes are
 * discarded or rejected. The uploaded SVG is never served directly.
 */
async function sanitizeSvgFile(inputPath: string, outputPath: string): Promise<void> {
  const out = createWriteStream(outputPath, { flags: 'wx' });
  let sawRoot = false;
  let skipDepth = 0;
  const emitted: Array<{ name: string; emitted: boolean; selfClosing: boolean }> = [];

  const parser = new SaxesParser({ xmlns: false, fragment: false });
  parser.on('doctype', () => {
    throw new GalleryValidationError('invalid_image', 'SVG doctypes are not allowed');
  });
  parser.on('opentag', (tag: SaxesTagPlain) => {
    const allowed = skipDepth === 0 && SVG_TAGS.has(tag.name);
    if (!sawRoot) {
      if (tag.name !== 'svg') {
        throw new GalleryValidationError('invalid_image', 'SVG root element must be <svg>');
      }
      sawRoot = true;
    }
    emitted.push({ name: tag.name, emitted: allowed, selfClosing: tag.isSelfClosing });
    if (!allowed) {
      skipDepth += 1;
      return;
    }
    const attributes = Object.entries(tag.attributes)
      .filter(([name, value]) => safeSvgAttribute(name, String(value)))
      .map(([name, value]) => [name, String(value)] as const);
    if (tag.name === 'svg' && !attributes.some(([name]) => name === 'xmlns')) {
      attributes.unshift(['xmlns', 'http://www.w3.org/2000/svg']);
    }
    const attrs = attributes
      .map(([name, value]) => ` ${name}="${escapeXml(value)}"`)
      .join('');
    out.write(`<${tag.name}${attrs}${tag.isSelfClosing ? '/>' : '>'}`);
  });
  parser.on('closetag', () => {
    const item = emitted.pop();
    if (!item) return;
    if (!item.emitted) {
      skipDepth = Math.max(0, skipDepth - 1);
      return;
    }
    if (!item.selfClosing) out.write(`</${item.name}>`);
  });
  parser.on('text', (text) => {
    if (skipDepth === 0) out.write(escapeXml(text));
  });
  parser.on('cdata', (text) => {
    if (skipDepth === 0) out.write(escapeXml(text));
  });

  try {
    const input = createReadStream(inputPath, { encoding: 'utf8' });
    for await (const chunk of input) {
      parser.write(chunk);
      if (out.writableNeedDrain) await once(out, 'drain');
    }
    parser.close();
    if (!sawRoot) throw new GalleryValidationError('invalid_image', 'SVG is empty');
    out.end();
    await once(out, 'close');
  } catch (error) {
    out.destroy();
    await rm(outputPath, { force: true });
    if (error instanceof GalleryValidationError) throw error;
    throw new GalleryValidationError(
      'invalid_image',
      `invalid SVG: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export type PreparedGalleryImage =
  | { kind: 'raster'; sizeBytes: number; contentType: string }
  | { kind: 'svg'; sizeBytes: number; contentType: string };

/** Validate raster magic or write a sanitized SVG to the final artifact path. */
export async function prepareGalleryImage(
  claimedPath: string,
  outputPath: string,
  name: string,
): Promise<PreparedGalleryImage> {
  const ext = extOf(name);
  if (!GALLERY_IMAGE_EXTS.has(ext)) {
    throw new GalleryValidationError('invalid_image', `unsupported gallery image extension: .${ext}`);
  }
  if (ext === 'svg') {
    await sanitizeSvgFile(claimedPath, outputPath);
    return {
      kind: 'svg',
      sizeBytes: (await stat(outputPath)).size,
      contentType: mimeFor(ext),
    };
  }
  const head = await readHead(claimedPath, 12);
  if (!hasRasterMagic(ext, head)) {
    throw new GalleryValidationError('invalid_image', `file content does not match .${ext}`);
  }
  return {
    kind: 'raster',
    sizeBytes: (await stat(claimedPath)).size,
    contentType: mimeFor(ext),
  };
}

export function uniqueZipFolder(group: string, used: Set<string>): string {
  const normalized = group
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  const base = !normalized || normalized === '.' || normalized === '..' ? 'group' : normalized;
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}
