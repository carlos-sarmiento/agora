// Markdown + code rendering.
//
// One Shiki highlighter singleton built at boot with the pinned dual
// themes and language list. markdown-it pipeline order is EXACTLY §5.7 (gotcha
// 6/7). renderMarkdown returns {bodyHtml, toc}; the caller writes the cache
// files. Code-viewer rendering goes through `highlighter.codeToHtml`
// DIRECTLY — never md.render, so content containing
// triple backticks renders verbatim.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import MarkdownIt from 'markdown-it';
import anchor from 'markdown-it-anchor';
import footnote from 'markdown-it-footnote';
import { tasklist } from '@mdit/plugin-tasklist';
import { createHighlighter, type Highlighter } from 'shiki';
import { fromHighlighter } from '@shikijs/markdown-it/core';
import { extOf } from './names.js';

/** theme pair, referenced by every highlight call. */
const THEMES = { light: 'vitesse-light', dark: 'vitesse-dark' } as const;

/**
 * pinned language list. Anything outside this set is highlighted as `text`
 * (markdown fences via `fallbackLanguage`, the code viewer via the extension
 * lookup below) — an unloaded language would otherwise throw.
 */
const LANGS = [
  'ts', 'tsx', 'js', 'jsx', 'json', 'jsonc', 'yaml', 'toml', 'bash', 'shell',
  'python', 'go', 'rust', 'java', 'c', 'cpp', 'csharp', 'sql', 'html', 'css',
  'scss', 'markdown', 'diff', 'docker', 'xml', 'ini',
] as const;

/** rev-3: markdown above this size is never rendered (Shiki would stall). */
export const MAX_RENDER_BYTES = 10 * 1024 * 1024;

/** One TOC entry: h1–h3 headings, anchor id, plain text. */
export interface TocEntry {
  level: number;
  id: string;
  text: string;
}

export interface RenderResult {
  bodyHtml: string;
  /** null when < 3 h1–h3 headings — no nav, no `.toc.json`. */
  toc: TocEntry[] | null;
}

/**
 * GitHub alert callouts (fallback). The capture confirmed
 * `@mdit/plugin-alert` works but emits `markdown-alert-*` classes with a
 * built-in title; pin the classes to `callout callout-{type}` with an
 * icon-less bold label line, so we ship the sanctioned fallback rule below to
 * match the pin exactly and do NOT depend on the plugin.
 *
 * A core rule (after `block`) scans for blockquotes whose first inline line is
 * `[!TYPE]`, strips the marker, and rewrites the wrapping blockquote tokens
 * into a `<div class="callout callout-{type}">` with a `<p class="callout-label">`
 * heading. The body paragraphs stay real markdown-it tokens, so nested markdown
 * still renders (and stays escaped — `html:false`).
 */
const CALLOUT_TYPES = new Set(['note', 'tip', 'important', 'warning', 'caution']);

const CALLOUT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\n?/;

function calloutPlugin(md: MarkdownIt): void {
  md.core.ruler.after('block', 'github_callouts', (state) => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i++) {
      const open = tokens[i];
      if (!open || open.type !== 'blockquote_open') continue;

      const paraOpen = tokens[i + 1];
      const inline = tokens[i + 2];
      if (!paraOpen || paraOpen.type !== 'paragraph_open') continue;
      if (!inline || inline.type !== 'inline') continue;

      const m = CALLOUT_RE.exec(inline.content);
      if (!m) continue;
      const type = m[1]!.toLowerCase();
      if (!CALLOUT_TYPES.has(type)) continue;

      // Find the matching blockquote_close for this open (blockquotes can nest).
      let depth = 1;
      let close = i + 1;
      for (; close < tokens.length && depth > 0; close++) {
        const t = tokens[close]!;
        if (t.type === 'blockquote_open') depth++;
        else if (t.type === 'blockquote_close') {
          depth--;
          if (depth === 0) break;
        }
      }
      const closeTok = tokens[close];
      if (depth !== 0 || !closeTok) continue; // unbalanced — leave as a blockquote

      // Strip the `[!TYPE]` marker from the inline token's CONTENT. This rule
      // runs in the block phase, BEFORE markdown-it's `inline` core rule has
      // tokenized `content` into `children` (children is still empty here), so
      // we edit `content` and let the later inline rule build the children from
      // the cleaned text. (Editing `children` here, or re-parsing, doubled the
      // body.)
      inline.content = inline.content.slice(m[0].length);
      // If the marker was the whole first line, a leading newline remains — drop
      // it so the body does not start with a blank softbreak.
      inline.content = inline.content.replace(/^\n/, '');
      const firstParaEmpty = inline.content.trim() === '';

      const label = type.charAt(0).toUpperCase() + type.slice(1);

      // Rewrite blockquote_open ⇒ opening html_block + label paragraph markup.
      open.type = 'html_block';
      open.tag = '';
      open.block = true;
      open.content = `<div class="callout callout-${type}">\n<p class="callout-label">${label}</p>\n`;

      // Rewrite blockquote_close ⇒ closing div.
      closeTok.type = 'html_block';
      closeTok.tag = '';
      closeTok.block = true;
      closeTok.content = `</div>\n`;

      if (firstParaEmpty) {
        // Remove the now-empty leading paragraph_open/inline/paragraph_close.
        const paraClose = tokens[i + 3];
        if (paraClose && paraClose.type === 'paragraph_close') {
          tokens.splice(i + 1, 3);
        }
      }
    }
    return true;
  });
}

/**
 * Mermaid fence interceptor. Installed LAST so it wraps the fence renderer
 * that Shiki (and everything else) already replaced: a `mermaid`
 * fence becomes `<pre class="mermaid" data-src="…">…</pre>` (both attribute and
 * body escaped); every other fence delegates to the wrapped renderer.
 */
function installMermaidFenceInterceptor(md: MarkdownIt): void {
  const prev = md.renderer.rules.fence;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    if (token && token.info.trim() === 'mermaid') {
      const escaped = md.utils.escapeHtml(token.content);
      return `<pre class="mermaid" data-src="${escaped}">${escaped}</pre>\n`;
    }
    return prev
      ? prev(tokens, idx, options, env, self)
      : self.renderToken(tokens, idx, options);
  };
}

export interface Renderer {
  renderMarkdown(source: string): RenderResult;
  renderCode(source: string, name: string): string;
  highlighter: Highlighter;
}

/**
 * Build the boot-time renderer. Async because `createHighlighter`
 * loads themes + grammars once; the returned `md` and `codeToHtml` are sync.
 */
export async function createRenderer(): Promise<Renderer> {
  const highlighter = await createHighlighter({
    themes: ['vitesse-light', 'vitesse-dark'],
    langs: [...LANGS],
  });
  const loaded = new Set(highlighter.getLoadedLanguages());

  const md = new MarkdownIt({ html: false, linkify: true, typographer: true });
  // Pipeline order is §5.7 EXACTLY — do not reorder.
  md.use(
    fromHighlighter(highlighter, {
      themes: { light: 'vitesse-light', dark: 'vitesse-dark' },
      // 'text' is Shiki's always-available plain grammar and is the load-bearing
      // fallback for unknown fence languages; it is not in the
      // bundled-lang union, so cast.
      defaultLanguage: 'text' as never,
      fallbackLanguage: 'text' as never,
    }),
  );
  md.use(anchor, { permalink: anchor.permalink.headerLink({ safariReaderFix: true }) });
  md.use(footnote);
  // Task checkboxes are interactive in the viewer. site.js persists their
  // browser-local state against the markdown source hash emitted by the page.
  md.use(tasklist, { disabled: false });
  md.use(calloutPlugin);
  installMermaidFenceInterceptor(md); // LAST

  function renderMarkdown(source: string): RenderResult {
    const env: Record<string, unknown> = {};
    const tokens = md.parse(source, env);
    const bodyHtml = md.renderer.render(tokens, md.options, env);
    const toc = extractToc(tokens);
    return { bodyHtml, toc };
  }

  function renderCode(source: string, name: string): string {
    // direct codeToHtml with lang = the file extension if it is a
    // loaded grammar, else 'text' (gotcha 19 — never a synthetic markdown fence,
    // so content containing ``` renders verbatim).
    const ext = extOf(name);
    // 'text' is Shiki's always-available plain grammar; the bundled-lang
    // union type does not list it, so pass through the loaded-lang check as a
    // string.
    const lang = loaded.has(ext) ? ext : 'text';
    return highlighter.codeToHtml(source, { lang: lang as never, themes: THEMES });
  }

  return { renderMarkdown, renderCode, highlighter };
}

/**
 * D51 TOC extraction from parsed tokens: h1–h3 headings, ids assigned by the
 * anchor plugin (verified present on `heading_open` token attrs at P4 capture
 * ii), plain text from the following inline token. Fewer than 3 ⇒ null.
 */
function extractToc(tokens: ReturnType<MarkdownIt['parse']>): TocEntry[] | null {
  const entries: TocEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t || t.type !== 'heading_open') continue;
    const level = Number(t.tag.slice(1)); // 'h2' ⇒ 2
    if (level < 1 || level > 3) continue;
    const id = t.attrGet('id');
    if (id === null) continue;
    const inline = tokens[i + 1];
    const text = inline && inline.type === 'inline' ? tocText(inline) : '';
    entries.push({ level, id, text });
  }
  return entries.length >= 3 ? entries : null;
}

/**
 * Plain-text of a heading's inline token for the TOC label. Uses the rendered
 * TEXT of the children (`text`/`code_inline` leaf content), NOT the raw
 * `inline.content`, so `## Heading *emphasis*` shows "Heading emphasis" in the
 * TOC rather than the literal asterisks. Children exist here because
 * `extractToc` runs on a fully-tokenized `md.parse()` tree (unlike the callout
 * core rule, which runs before inline tokenization).
 */
function tocText(inline: ReturnType<MarkdownIt['parse']>[number]): string {
  const children = inline.children;
  if (!children) return inline.content;
  let out = '';
  for (const child of children) {
    if (child.type === 'text' || child.type === 'code_inline') out += child.content;
  }
  return out;
}

// ---- Render cache ---------------------------------------------------
//
// Cache files live OUTSIDE the repo at {cacheDir}/{project}/{name}.body.html
// (+ .toc.json when a TOC applies). Written at publish time; re-created on a
// cache miss at request time (volume recreated). Never committed.

function bodyCachePath(cacheDir: string, project: string, name: string): string {
  return join(cacheDir, project, `${name}.body.html`);
}

function tocCachePath(cacheDir: string, project: string, name: string): string {
  return join(cacheDir, project, `${name}.toc.json`);
}

/**
 * Write the render cache for a markdown artifact. Writes
 * `.body.html` always and `.toc.json` when a TOC applies; removes a stale
 * `.toc.json` when it does not (overwrite from a many-heading doc to a few).
 */
export async function writeRenderCache(
  cacheDir: string,
  project: string,
  name: string,
  result: RenderResult,
): Promise<void> {
  const bodyPath = bodyCachePath(cacheDir, project, name);
  await mkdir(dirname(bodyPath), { recursive: true });
  await writeFile(bodyPath, result.bodyHtml);
  const tocPath = tocCachePath(cacheDir, project, name);
  if (result.toc) {
    await writeFile(tocPath, JSON.stringify(result.toc));
  } else {
    await rm(tocPath, { force: true });
  }
}

/**
 * Write the render cache for a code-viewable artifact: `.body.html` only,
 * no TOC.
 */
export async function writeCodeCache(
  cacheDir: string,
  project: string,
  name: string,
  bodyHtml: string,
): Promise<void> {
  const bodyPath = bodyCachePath(cacheDir, project, name);
  await mkdir(dirname(bodyPath), { recursive: true });
  await writeFile(bodyPath, bodyHtml);
}

/**
 * Read a cached body (`.body.html`) if present, else null. The `.toc.json`
 * sibling is read separately by the caller so a page without a TOC skips it.
 */
export async function readBodyCache(
  cacheDir: string,
  project: string,
  name: string,
): Promise<string | null> {
  const bodyPath = bodyCachePath(cacheDir, project, name);
  if (!existsSync(bodyPath)) return null;
  return readFile(bodyPath, 'utf8');
}

/** Read a cached TOC (`.toc.json`) if present, else null. */
export async function readTocCache(
  cacheDir: string,
  project: string,
  name: string,
): Promise<TocEntry[] | null> {
  const tocPath = tocCachePath(cacheDir, project, name);
  if (!existsSync(tocPath)) return null;
  try {
    return JSON.parse(await readFile(tocPath, 'utf8')) as TocEntry[];
  } catch {
    return null;
  }
}
