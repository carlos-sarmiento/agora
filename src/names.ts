// Name normalization, validation, extension + MIME rules.
// Pure functions, no I/O — the whitelist source is passed in so this file has
// no dependency on config loading (avoids an import cycle).

/**
 * Reserved project names (D23, exact + exhaustive). These may not be used as a
 * `project` segment; they collide with real routes or the on-disk `.index/`.
 * They are NOT reserved as artifact `name`s.
 */
export const RESERVED_PROJECT_NAMES: ReadonlySet<string> = new Set([
  'assets',
  'library',
  'upload',
  'mcp',
  'healthz',
  'raw',
  'api',
  'favicon.ico',
  '.index',
  'robots.txt',
]);

/**
 * Default extension whitelist. Config key `allowed_extensions` REPLACES
 * this list (does not merge). Matched on the final extension, case-insensitive.
 */
export const DEFAULT_ALLOWED_EXTENSIONS: readonly string[] = [
  'md', 'txt', 'html', 'css', 'js', 'json', 'csv', 'png', 'jpg', 'jpeg',
  'gif', 'webp', 'svg', 'mp4', 'webm', 'mp3', 'wav', 'pdf', 'zip', 'ico',
  'woff', 'woff2', 'mjs', 'wasm', 'avif', 'webmanifest', 'map', 'ttf', 'otf', 'stl', '3mf', 'glb',
];

/** Exhaustive extension → MIME map. */
const MIME_MAP: Readonly<Record<string, string>> = {
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  wasm: 'application/wasm',
  avif: 'image/avif',
  webmanifest: 'application/manifest+json',
  map: 'application/json',
  ttf: 'font/ttf',
  otf: 'font/otf',
  json: 'application/json',
  csv: 'text/csv; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  pdf: 'application/pdf',
  stl: 'model/stl',
  '3mf': 'model/3mf',
  glb: 'model/gltf-binary',
  zip: 'application/zip',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
};

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/** `s.trim().toLowerCase()`. Applied on publish AND on route lookup. */
export function normalizeName(s: string): string {
  return s.trim().toLowerCase();
}

/**
 * Base name/project rule: must match the regex, must not contain `..`,
 * must not end in `.`. Expects an already-normalized (lowercased) string.
 */
function validBase(s: string): boolean {
  if (!NAME_RE.test(s)) return false;
  if (s.includes('..')) return false;
  if (s.endsWith('.')) return false;
  return true;
}

/** Validate an artifact `name` segment. Expects normalized input. */
export function validateName(name: string): boolean {
  return validBase(name);
}

/**
 * Validate a `project` segment: base rules PLUS the reserved-name check.
 * Expects normalized input.
 */
export function validateProject(project: string): boolean {
  if (RESERVED_PROJECT_NAMES.has(project)) return false;
  return validBase(project);
}

/** Extension after the last dot, lowercased; `''` if no dot / trailing dot. */
export function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return '';
  return name.slice(dot + 1).toLowerCase();
}

/** MIME for an extension; unknown → `application/octet-stream`. */
export function mimeFor(ext: string): string {
  return MIME_MAP[ext.toLowerCase()] ?? 'application/octet-stream';
}

/** Whitelist check against the config's `allowed_extensions`. */
export function isAllowed(ext: string, config: { allowed_extensions: readonly string[] }): boolean {
  return config.allowed_extensions.includes(ext.toLowerCase());
}
