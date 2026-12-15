import { describe, it, expect } from 'vitest';
import {
  normalizeName,
  validateProject,
  validateName,
  extOf,
  mimeFor,
  isAllowed,
  RESERVED_PROJECT_NAMES,
  DEFAULT_ALLOWED_EXTENSIONS,
} from '../src/names.js';

describe('normalizeName', () => {
  it.each([
    ['Report.md', 'report.md'],
    ['  Trim-Me.TXT  ', 'trim-me.txt'],
    ['ALLCAPS', 'allcaps'],
    ['already-lower', 'already-lower'],
    ['Mixed_Case.PNG', 'mixed_case.png'],
  ])('normalizes %j -> %j', (input, expected) => {
    expect(normalizeName(input)).toBe(expected);
  });
});

describe('validateName / validateProject', () => {
  // For each case: does it pass validation, and (if it should be normalized) what to.
  // We validate the *normalized* form, mirroring publish + lookup behavior.
  const nameCases: Array<{ desc: string; input: string; ok: boolean }> = [
    { desc: 'simple valid', input: 'design-review.md', ok: true },
    { desc: 'single char', input: 'a', ok: true },
    { desc: 'digits/dots/dashes/underscores', input: 'a0._-name.txt', ok: true },
    { desc: 'exactly 100 chars', input: 'a' + 'b'.repeat(99), ok: true },
    { desc: 'uppercase normalizes then valid', input: 'Report.md', ok: true },
    { desc: 'contains ..', input: 'a..b', ok: false },
    { desc: 'is ..', input: '..', ok: false },
    { desc: 'trailing dot', input: 'name.', ok: false },
    { desc: 'just a dot', input: '.', ok: false },
    { desc: 'over 100 chars', input: 'a' + 'b'.repeat(100), ok: false },
    { desc: 'leading dot (not in [a-z0-9])', input: '.hidden', ok: false },
    { desc: 'leading dash', input: '-lead', ok: false },
    { desc: 'space inside', input: 'a b', ok: false },
    { desc: 'slash inside', input: 'a/b', ok: false },
    { desc: 'empty', input: '', ok: false },
  ];

  it.each(nameCases)('validateName: $desc ($input) -> ok=$ok', ({ input, ok }) => {
    expect(validateName(normalizeName(input))).toBe(ok);
  });

  it.each(nameCases)('validateProject: $desc ($input) -> ok=$ok', ({ input, ok }) => {
    // Same base rules apply to projects (plus reserved-name check below).
    if (RESERVED_PROJECT_NAMES.has(normalizeName(input))) return; // covered separately
    expect(validateProject(normalizeName(input))).toBe(ok);
  });

  // Every reserved project name (exact, exhaustive set D23) must be rejected as a project.
  const reserved = [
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
  ];

  it('reserved set is exactly the set', () => {
    expect([...RESERVED_PROJECT_NAMES].sort()).toEqual([...reserved].sort());
  });

  it.each(reserved)('reserved project %j is rejected', (p) => {
    expect(validateProject(normalizeName(p))).toBe(false);
  });

  // validateName does NOT consult the reserved set — a reserved word is a valid
  // artifact NAME iff it passes the base regex. Pin each reserved word's actual
  // validateName result AND its (rejected) validateProject result directly.
  it.each([
    // [reserved word, valid as a name?] — name validity is purely the base rule.
    ['assets', true],
    ['upload', true],
    ['mcp', true],
    ['healthz', true],
    ['raw', true],
    ['api', true],
    ['favicon.ico', true], // starts with a letter, no `..`, no trailing dot
    ['robots.txt', true], // ditto
    ['.index', false], // leading dot fails the [a-z0-9] first-char rule
  ] as Array<[string, boolean]>)(
    'reserved word %j: validateName === %s, validateProject === false',
    (word, nameValid) => {
      expect(validateName(word)).toBe(nameValid);
      // Always rejected as a PROJECT regardless of base validity (reserved set).
      expect(validateProject(word)).toBe(false);
    },
  );

  // The distinction is real: favicon.ico is a legal name but an illegal project.
  it('favicon.ico is a valid name but a reserved (invalid) project', () => {
    expect(validateName('favicon.ico')).toBe(true);
    expect(validateProject('favicon.ico')).toBe(false);
  });
});

describe('extOf', () => {
  it.each([
    ['design.md', 'md'],
    ['photo.JPG', 'jpg'],
    ['archive.tar.gz', 'gz'],
    ['noext', ''],
    ['trailingdot.', ''],
    ['.dotfile', 'dotfile'],
    ['UPPER.PNG', 'png'],
    ['a.b.c.WEBP', 'webp'],
  ])('extOf(%j) === %j', (input, expected) => {
    expect(extOf(input)).toBe(expected);
  });
});

describe('mimeFor (exhaustive)', () => {
  const table: Array<[string, string]> = [
    ['md', 'text/markdown; charset=utf-8'],
    ['txt', 'text/plain; charset=utf-8'],
    ['html', 'text/html; charset=utf-8'],
    ['css', 'text/css; charset=utf-8'],
    ['js', 'text/javascript; charset=utf-8'],
    ['json', 'application/json'],
    ['csv', 'text/csv; charset=utf-8'],
    ['png', 'image/png'],
    ['jpg', 'image/jpeg'],
    ['jpeg', 'image/jpeg'],
    ['gif', 'image/gif'],
    ['webp', 'image/webp'],
    ['svg', 'image/svg+xml'],
    ['mp4', 'video/mp4'],
    ['webm', 'video/webm'],
    ['mp3', 'audio/mpeg'],
    ['wav', 'audio/wav'],
    ['pdf', 'application/pdf'],
    ['zip', 'application/zip'],
    ['ico', 'image/x-icon'],
    ['woff', 'font/woff'],
    ['woff2', 'font/woff2'],
  ];

  it.each(table)('mimeFor(%j) === %j', (ext, mime) => {
    expect(mimeFor(ext)).toBe(mime);
  });

  it.each([['exe'], ['unknown'], [''], ['tar'], ['bin']])(
    'unknown ext %j falls back to application/octet-stream',
    (ext) => {
      expect(mimeFor(ext)).toBe('application/octet-stream');
    },
  );

  it('mimeFor is case-insensitive on already-lowered ext (extOf lowercases)', () => {
    // mimeFor receives lowercased ext from extOf; verify it handles it.
    expect(mimeFor('png')).toBe('image/png');
  });
});

describe('isAllowed', () => {
  const cfgDefault = { allowed_extensions: DEFAULT_ALLOWED_EXTENSIONS };

  it('default whitelist includes static web formats', () => {
    expect(DEFAULT_ALLOWED_EXTENSIONS).toEqual([
      'md', 'txt', 'html', 'css', 'js', 'json', 'csv', 'png', 'jpg', 'jpeg',
      'gif', 'webp', 'svg', 'mp4', 'webm', 'mp3', 'wav', 'pdf', 'zip', 'ico',
      'woff', 'woff2', 'mjs', 'wasm', 'avif', 'webmanifest', 'map', 'ttf', 'otf', 'stl', '3mf', 'glb',
    ]);
  });

  it.each(DEFAULT_ALLOWED_EXTENSIONS.map((e) => [e]))(
    'allows whitelisted ext %j',
    (ext) => {
      expect(isAllowed(ext, cfgDefault)).toBe(true);
    },
  );

  it.each([['exe'], ['sh'], ['bin'], [''], ['php']])(
    'rejects non-whitelisted ext %j',
    (ext) => {
      expect(isAllowed(ext, cfgDefault)).toBe(false);
    },
  );

  it('config replaces (not merges) the whitelist', () => {
    const cfg = { allowed_extensions: ['md', 'foo'] };
    expect(isAllowed('foo', cfg)).toBe(true);
    expect(isAllowed('md', cfg)).toBe(true);
    expect(isAllowed('png', cfg)).toBe(false); // in default, not in replacement
  });
});
