// Document comments: conversation threads anchored to Markdown source text.
//
// Storage: a small record per thread at .comments/{project}/{name}/{id}.json
// and one file per message under .comments/{project}/{name}/{id}/NNNN.json, in
// the artifacts git repo, committed through the GitOps mutex like every other
// mutation. No database. Listing threads reads only the records (status,
// anchor, counts, clipped first/latest message); history loads per thread. A thread's anchor records exact source offsets, the
// quoted source slice, and a little context on each side. When the document
// changes, Store.publish calls reanchorAll() inside the same commit: an edit
// outside the quote shifts the offsets; otherwise the quote is searched for and
// the best context match wins; if the quote no longer exists the thread is
// marked outdated rather than pinned to the wrong text.

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod/v3';
import { topBlockRanges } from './render.js';

export const COMMENT_BODY_MAX = 20_000;
export const QUOTE_MAX = 4_000;
export const MESSAGES_MAX = 500;
export const THREADS_MAX = 1_000;
const CONTEXT = 48;

export type ThreadStatus = 'open' | 'resolved';

export interface Anchor {
  /** UTF-16 offsets into the Markdown source the thread is currently placed on. */
  start: number;
  end: number;
  /** Exact source slice [start, end). */
  quote: string;
  prefix: string;
  suffix: string;
}

export interface CommentMessage {
  id: string;
  author: string;
  body: string;
  created_at: string;
}

/** A message as listed with its thread: body clipped to PREVIEW_CHARS. */
export interface MessagePreview extends CommentMessage {
  truncated?: true;
}

/** Thread record. Its messages live in their own files beside it. */
export interface Thread {
  schema: 2;
  id: string;
  status: ThreadStatus;
  /** null for a comment about the whole document. */
  anchor: Anchor | null;
  /** True once the quoted text disappeared from the document. */
  outdated: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
  resolved_by: string | null;
  resolved_at: string | null;
  message_count: number;
  first: MessagePreview;
  latest: MessagePreview;
}

/** Characters of a message body kept in a thread record's previews. */
export const PREVIEW_CHARS = 400;

export function previewOf(m: CommentMessage): MessagePreview {
  return m.body.length > PREVIEW_CHARS ? { ...m, body: m.body.slice(0, PREVIEW_CHARS) + '…', truncated: true } : { ...m };
}

const anchorSchema = z.object({
  start: z.number().int().min(0),
  end: z.number().int().min(0),
  quote: z.string(),
  prefix: z.string(),
  suffix: z.string(),
});
const messageSchema = z.object({ id: z.string(), author: z.string(), body: z.string(), created_at: z.string() });
const previewSchema = messageSchema.extend({ truncated: z.literal(true).optional() });
const threadSchema = z.object({
  schema: z.literal(2),
  id: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  status: z.enum(['open', 'resolved']),
  anchor: anchorSchema.nullable(),
  outdated: z.boolean(),
  created_by: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  resolved_by: z.string().nullable(),
  resolved_at: z.string().nullable(),
  message_count: z.number().int().min(1),
  first: previewSchema,
  latest: previewSchema,
});

export function commentsDir(project: string, name: string): string {
  return '.comments/' + project + '/' + name;
}

export function threadPath(project: string, name: string, id: string): string {
  return commentsDir(project, name) + '/' + id + '.json';
}

/** Directory of a thread's messages, one file per message in order. */
export function messagesDir(project: string, name: string, id: string): string {
  return commentsDir(project, name) + '/' + id;
}

export function messagePath(project: string, name: string, id: string, seq: number): string {
  return messagesDir(project, name, id) + '/' + String(seq).padStart(4, '0') + '.json';
}

export function newId(): string {
  return randomUUID();
}

export function makeAnchor(text: string, start: number, end: number): Anchor {
  return {
    start,
    end,
    quote: text.slice(start, end),
    prefix: text.slice(Math.max(0, start - CONTEXT), start),
    suffix: text.slice(end, end + CONTEXT),
  };
}

// ---- Relocation ------------------------------------------------------------

function commonPrefix(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function commonSuffix(a: string, b: string, limit: number): number {
  const n = Math.min(a.length, b.length) - limit;
  let i = 0;
  while (i < n && a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)) i++;
  return i;
}

function suffixOverlap(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  return i;
}

function prefixOverlap(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/**
 * Place an anchor made against oldText onto newText, or return null when its
 * quoted text no longer exists.
 *
 * 1. The single changed region between the two texts (common prefix/suffix)
 *    does not touch the quote: shift the offsets.
 * 2. Otherwise search newText for every exact occurrence of the quote and pick
 *    the one whose surrounding text best matches the stored context, breaking
 *    ties by distance from the expected position.
 */
export function relocate(anchor: Anchor, oldText: string, newText: string): Anchor | null {
  if (oldText === newText) return anchor;
  const p = commonPrefix(oldText, newText);
  const s = commonSuffix(oldText, newText, p);
  const oldChangeEnd = oldText.length - s;
  const delta = newText.length - oldText.length;
  let expected = anchor.start;
  if (anchor.end <= p) return makeAnchor(newText, anchor.start, anchor.end);
  if (anchor.start >= oldChangeEnd) return makeAnchor(newText, anchor.start + delta, anchor.end + delta);
  if (anchor.start > p) expected = Math.max(p, anchor.start + delta);
  return findQuote(newText, anchor, expected);
}

/** Best exact occurrence of anchor.quote in text, scored by context. */
export function findQuote(text: string, anchor: Pick<Anchor, 'quote' | 'prefix' | 'suffix'>, expected: number): Anchor | null {
  if (!anchor.quote) return null;
  let best: { at: number; score: number; dist: number } | null = null;
  for (let at = text.indexOf(anchor.quote); at >= 0; at = text.indexOf(anchor.quote, at + 1)) {
    const before = text.slice(Math.max(0, at - anchor.prefix.length), at);
    const after = text.slice(at + anchor.quote.length, at + anchor.quote.length + anchor.suffix.length);
    const score = suffixOverlap(before, anchor.prefix) + prefixOverlap(after, anchor.suffix);
    const dist = Math.abs(at - expected);
    if (!best || score > best.score || (score === best.score && dist < best.dist)) best = { at, score, dist };
  }
  return best ? makeAnchor(text, best.at, best.at + anchor.quote.length) : null;
}

/** Move one thread onto new document text; marks it outdated when lost. */
export function reanchorThread(thread: Thread, oldText: string, newText: string): Thread {
  if (!thread.anchor || thread.outdated) return thread;
  const moved = relocate(thread.anchor, oldText, newText);
  if (!moved) return { ...thread, outdated: true };
  return { ...thread, anchor: moved };
}

// ---- Line positions ----------------------------------------------------------

/** 1-based line of a UTF-16 offset. */
export function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

// ---- Plain-text projection ------------------------------------------------
//
// The browser selects rendered text; the server stores source offsets. Both
// sides reduce text to lowercase letters and digits (so Markdown markers,
// whitespace, smart quotes and dashes disappear). The Markdown projection also
// drops link targets, list numbers and fence info strings, which never render.

const ALNUM = /[\p{L}\p{N}]/u;

export function plain(text: string): string {
  let out = '';
  for (const ch of text) if (ALNUM.test(ch)) out += ch.toLowerCase();
  return out;
}

interface Projection {
  /** Plain characters. */
  text: string;
  /** Source offset of each plain character (UTF-16 index). */
  map: number[];
  /** Source offset just past each plain character. */
  endMap: number[];
}

interface Fence {
  /** Opening fence line start. */
  start: number;
  /** Code body: rendered literally. */
  bodyStart: number;
  bodyEnd: number;
  /** Just past the closing fence line (or end of source). */
  end: number;
}

let layoutCache: { src: string; fences: Fence[]; code: Array<[number, number]> } | null = null;

/** Fenced code blocks and inline code spans; their text renders literally. */
function codeLayout(src: string): { fences: Fence[]; code: Array<[number, number]> } {
  if (layoutCache && layoutCache.src === src) return layoutCache;
  const fences: Fence[] = [];
  const open = /^ {0,3}(\x60{3,}|~{3,})[^\n]*$/gm;
  for (let m = open.exec(src); m; m = open.exec(src)) {
    const marker = m[1]!;
    const bodyStart = Math.min(src.length, m.index + m[0].length + 1);
    const close = new RegExp('^ {0,3}' + (marker[0] === '~' ? '~' : '\\x60') + '{' + marker.length + ',}[ \\t]*$', 'gm');
    close.lastIndex = bodyStart;
    const c = close.exec(src);
    const end = c ? Math.min(src.length, c.index + c[0].length) : src.length;
    fences.push({ start: m.index, bodyStart, bodyEnd: c ? c.index : src.length, end });
    open.lastIndex = Math.max(end, m.index + 1);
  }
  const code: Array<[number, number]> = fences.map((f) => [f.bodyStart, f.bodyEnd]);
  for (const s of src.matchAll(/(\x60+)[^\n]+?\1/g)) {
    const at = s.index!;
    if (fences.some((f) => at >= f.start && at < f.end)) continue;
    code.push([at, at + s[0].length]);
  }
  layoutCache = { src, fences, code };
  return layoutCache;
}

let blocksCache: { src: string; ranges: Array<[number, number]> } | null = null;

/**
 * Source offset where the viewer starts searching for an anchor: the first
 * top-level rendered block whose lines reach the anchor's first line. The
 * viewer searches exactly the blocks intersecting the anchor's lines
 * (data-sl/data-el), so both sides count occurrences over the same text,
 * including loose lists whose items are separated by blank lines. Falls back
 * to the anchor's own line when it lies outside every block.
 */
function blockStartOf(src: string, offset: number): number {
  if (!blocksCache || blocksCache.src !== src) blocksCache = { src, ranges: topBlockRanges(src) };
  const starts = lineStarts(src);
  const line = lineOf(src, offset) - 1;
  const block = blocksCache.ranges.find(([a, b]) => line >= a && line < b);
  return starts[block ? block[0] : line] ?? 0;
}

/** Ranges of source that never render as text. */
function hiddenRanges(src: string, from: number, to: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const region = src.slice(from, to);
  const add = (re: RegExp, group: number) => {
    for (const m of region.matchAll(re)) {
      const whole = m.index!;
      const g = m[group];
      if (g === undefined) continue;
      const at = whole + m[0].indexOf(g, group === 0 ? 0 : 0);
      out.push([from + at, from + at + g.length]);
    }
  };
  // Inline link and image targets: ](url "title")
  add(/\]\(([^)\n]*)\)/g, 1);
  // Reference definitions: [id]: url
  add(/^ {0,3}(\[[^\]\n]+\]:.*)$/gm, 1);
  // Ordered list numbers: 12. or 12)
  add(/^[ \t>]*(\d{1,9}[.)])[ \t]/gm, 1);
  // Fence info strings: three backticks or tildes, then the language.
  add(/^ {0,3}(?:\x60{3,}|~{3,})[ \t]*([^\n\x60]+)$/gm, 1);
  // Task list markers: - [x]
  add(/^[ \t>]*[-*+][ \t]+(\[[ xX]\])[ \t]/gm, 1);
  // Code renders literally: a link target or list number inside it is text.
  const { code } = codeLayout(src);
  return out.filter(([s]) => !code.some(([a, b]) => s >= a && s < b));
}

function project(src: string, from: number, to: number): Projection {
  const hidden = hiddenRanges(src, from, to).sort((a, b) => a[0] - b[0]);
  const text: string[] = [];
  const map: number[] = [];
  const endMap: number[] = [];
  let h = 0;
  to = Math.min(to, src.length);
  for (let i = Math.max(0, from); i < to; ) {
    while (h < hidden.length && hidden[h]![1] <= i) h++;
    if (h < hidden.length && hidden[h]![0] <= i) {
      i = hidden[h]![1];
      continue;
    }
    const cp = src.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const width = ch.length;
    if (ALNUM.test(ch)) {
      // One map entry per UTF-16 code unit of the projected text, so offsets
      // from indexOf/length index map and endMap directly (astral letters
      // are two units).
      const lower = ch.toLowerCase();
      text.push(lower);
      for (let u = 0; u < lower.length; u++) {
        map.push(i);
        endMap.push(i + width);
      }
    }
    i += width;
  }
  return { text: text.join(''), map, endMap };
}

export interface SelectionInput {
  /** The selected rendered text. */
  quote: string;
  /** Rendered text just before the selection inside the selected blocks (a bounded tail). */
  before?: string;
  /**
   * Plain (letters and digits) position of the selection inside the selected
   * blocks, so a short `before` tail still says where the selection is.
   */
  before_offset?: number;
  /** 1-based source lines of the outermost blocks the selection touches. */
  start_line?: number;
  end_line?: number;
}

/**
 * Map a rendered-text selection to an exact source anchor. Throws a message
 * suitable for the user when the selection cannot be placed.
 */
export function anchorFromSelection(src: string, sel: SelectionInput): Anchor {
  const needle = plain(sel.quote);
  if (needle.length < 1) throw new Error('Select some words to comment on');
  const starts = lineStarts(src);
  let from = 0;
  let to = src.length;
  if (sel.start_line !== undefined && sel.end_line !== undefined) {
    const a = Math.min(Math.max(sel.start_line, 1), starts.length);
    const b = Math.min(Math.max(sel.end_line, a), starts.length);
    from = starts[a - 1]!;
    to = b < starts.length ? starts[b]! : src.length;
  }
  const tryRegion = (f: number, t: number) => {
    const proj = project(src, f, t);
    const candidates: number[] = [];
    for (let at = proj.text.indexOf(needle); at >= 0; at = proj.text.indexOf(needle, at + 1)) candidates.push(at);
    return { proj, candidates };
  };
  // Never fall back to the whole document when the reader's block is known:
  // the same words elsewhere are a different place, not this one.
  const bounded = sel.start_line !== undefined && sel.end_line !== undefined;
  const { proj, candidates } = tryRegion(from, to);
  if (candidates.length === 0)
    throw new Error(bounded ? 'The selected text could not be found in that part of the document source' : 'The selected text could not be found in the document source');
  const before = plain(sel.before ?? '');
  let pick = candidates[0]!;
  if (candidates.length > 1) {
    let bestScore = -1;
    let bestDist = Infinity;
    for (const at of candidates) {
      const score = suffixOverlap(proj.text.slice(0, at), before);
      const dist = Math.abs(at - (sel.before_offset ?? before.length));
      if (score > bestScore || (score === bestScore && dist < bestDist)) {
        bestScore = score;
        bestDist = dist;
        pick = at;
      }
    }
  }
  const start = proj.map[pick]!;
  const end = proj.endMap[pick + needle.length - 1]!;
  if (end - start > QUOTE_MAX) throw new Error('Selection is too long; comment on at most ' + QUOTE_MAX + ' characters');
  return makeAnchor(src, start, end);
}

/** Exact source quote from an agent: must match once, or name the occurrence. */
export function anchorFromQuote(src: string, quote: string, occurrence?: number): Anchor {
  if (!quote) throw new Error('quote must not be empty');
  if (quote.length > QUOTE_MAX) throw new Error('quote exceeds ' + QUOTE_MAX + ' characters');
  const hits: number[] = [];
  for (let at = src.indexOf(quote); at >= 0; at = src.indexOf(quote, at + 1)) hits.push(at);
  if (hits.length === 0) throw new Error('quote does not appear in the document; copy it exactly from read_document');
  if (occurrence === undefined && hits.length > 1)
    throw new Error('quote appears ' + hits.length + ' times; pass occurrence (1-' + hits.length + ') or a longer quote');
  const index = (occurrence ?? 1) - 1;
  if (index < 0 || index >= hits.length) throw new Error('occurrence must be between 1 and ' + hits.length);
  return makeAnchor(src, hits[index]!, hits[index]! + quote.length);
}

// ---- Files ---------------------------------------------------------------

/**
 * Read a document's threads. Listing skips a damaged file so the rest stay
 * visible; `strict` (used when a publish moves threads) throws instead, so
 * a thread is never left pointing at offsets of a replaced source.
 */
export async function readThreads(repoDir: string, project: string, name: string, strict = false): Promise<Thread[]> {
  const dir = join(repoDir, commentsDir(project, name));
  if (!existsSync(dir)) return [];
  const threads: Thread[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    // Thread records only; message directories are read per thread.
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const file = entry.name;
    const where = project + '/' + name + '/' + file;
    let parsed: ReturnType<typeof threadSchema.safeParse> | undefined;
    try {
      parsed = threadSchema.safeParse(JSON.parse(await readFile(join(dir, file), 'utf8')));
    } catch {
      parsed = undefined;
    }
    if (parsed?.success) {
      threads.push(parsed.data as Thread);
      continue;
    }
    if (strict) throw new Error('comment thread ' + where + ' is unreadable; cannot move it with this edit');
    console.error('comments: skipping unreadable thread ' + where);
  }
  return threads.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
}

/** One thread record, or null when it does not exist or cannot be read. */
export async function readThread(repoDir: string, project: string, name: string, id: string): Promise<Thread | null> {
  try {
    const parsed = threadSchema.safeParse(JSON.parse(await readFile(join(repoDir, threadPath(project, name, id)), 'utf8')));
    return parsed.success ? (parsed.data as Thread) : null;
  } catch {
    return null;
  }
}

async function writeJson(abs: string, value: unknown): Promise<void> {
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs + '.tmp', JSON.stringify(value, null, 2) + '\n');
  await rename(abs + '.tmp', abs);
}

/** Write a thread record atomically; returns its repo-relative path. */
export async function writeThread(repoDir: string, project: string, name: string, thread: Thread): Promise<string> {
  const rel = threadPath(project, name, thread.id);
  await writeJson(join(repoDir, rel), thread);
  return rel;
}

/** Write message number seq of a thread; returns its repo-relative path. */
export async function writeMessage(repoDir: string, project: string, name: string, id: string, seq: number, message: CommentMessage): Promise<string> {
  const rel = messagePath(project, name, id, seq);
  await writeJson(join(repoDir, rel), message);
  return rel;
}

/**
 * Messages [offset, offset+limit) of a thread holding `count` messages,
 * reading only those files. Every message below count must exist: a missing
 * or damaged one is an error, never an early end of history.
 */
export async function readMessages(repoDir: string, project: string, name: string, id: string, offset: number, limit: number, count: number): Promise<CommentMessage[]> {
  const out: CommentMessage[] = [];
  const end = Math.min(offset + limit, count);
  for (let seq = offset; seq < end; seq++) {
    let message: CommentMessage | undefined;
    try {
      const parsed = messageSchema.safeParse(JSON.parse(await readFile(join(repoDir, messagePath(project, name, id, seq)), 'utf8')));
      if (parsed.success) message = parsed.data;
    } catch {
      message = undefined;
    }
    if (!message) throw new Error('Message ' + (seq + 1) + ' of ' + count + ' in this comment thread cannot be read');
    out.push(message);
  }
  return out;
}

/**
 * Re-anchor every thread of a document after its source changed from oldText
 * to newText. Returns the repo-relative paths it rewrote (to stage in the same
 * commit). Must run inside the GitOps mutex.
 */
export async function reanchorAll(repoDir: string, project: string, name: string, oldText: string, newText: string, now: string): Promise<string[]> {
  if (oldText === newText) return [];
  const changed: string[] = [];
  for (const thread of await readThreads(repoDir, project, name, true)) {
    const next = reanchorThread(thread, oldText, newText);
    // Rewrite only when the placement changed; refreshed context alone is
    // recomputed on the next move, so it is not worth a file change.
    const same = next.outdated === thread.outdated && next.anchor?.start === thread.anchor?.start && next.anchor?.end === thread.anchor?.end;
    if (same) continue;
    changed.push(await writeThread(repoDir, project, name, next.outdated && !thread.outdated ? { ...next, updated_at: now } : next));
  }
  return changed;
}

export async function removeThreadsDir(repoDir: string, project: string, name: string): Promise<void> {
  await rm(join(repoDir, commentsDir(project, name)), { recursive: true, force: true });
}

export function hasThreads(repoDir: string, project: string, name: string): boolean {
  return existsSync(join(repoDir, commentsDir(project, name)));
}

// ---- Views ---------------------------------------------------------------

export interface ThreadView {
  id: string;
  status: ThreadStatus;
  outdated: boolean;
  /** null for whole-document comments. */
  anchor: null | {
    quote: string;
    start_line: number;
    end_line: number;
    /** Plain-text projection for browsers; letters and digits only. */
    plain_quote: string;
    plain_prefix: string;
    /**
     * 0-based index of this occurrence of plain_quote within the projected
     * text of its top-level block, so a phrase repeated with the same lead-in
     * highlights the right copy.
     */
    plain_occurrence: number;
  };
  created_by: string;
  created_at: string;
  updated_at: string;
  resolved_by: string | null;
  resolved_at: string | null;
  message_count: number;
  first: MessagePreview;
  /** Same as first when the thread has one message. */
  latest: MessagePreview;
}

function occurrenceInBlock(src: string, start: number, end: number, needle: string): number {
  if (!needle) return 0;
  const text = project(src, blockStartOf(src, start), end).text;
  let n = -1;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) n++;
  return Math.max(0, n);
}

export function viewThread(thread: Thread, src: string): ThreadView {
  const a = thread.anchor;
  const live = a !== null && !thread.outdated && a.end <= src.length;
  const plainQuote = (live ? project(src, a.start, a.end).text : '') || (a ? plain(a.quote) : '');
  return {
    id: thread.id,
    status: thread.status,
    outdated: thread.outdated,
    anchor: a
      ? {
          quote: a.quote,
          start_line: lineOf(src, a.start),
          end_line: lineOf(src, Math.max(a.start, a.end - 1)),
          // Outdated offsets refer to text that is gone; never project them.
          plain_quote: plainQuote,
          plain_prefix: plain(a.prefix).slice(-24),
          plain_occurrence: live ? occurrenceInBlock(src, a.start, a.end, plainQuote) : 0,
        }
      : null,
    created_by: thread.created_by,
    created_at: thread.created_at,
    updated_at: thread.updated_at,
    resolved_by: thread.resolved_by,
    resolved_at: thread.resolved_at,
    message_count: thread.message_count,
    first: thread.first,
    latest: thread.latest,
  };
}
