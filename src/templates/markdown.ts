// Markdown viewer page. Header bar with the buttons; an
// optional TOC nav between the bar and the body; the cached rendered body
// then the raw source embedded in a <template> so the raw⇄rendered toggle is
// instant (no second request). The mermaid module script is included ONLY when
// the body contains a mermaid block.

import type { ArtifactMeta } from '../types.js';
import type { TocEntry } from '../render.js';
import { esc, layout, metaBadges } from './layout.js';

/** Cache-busting version for comments.js. */
const COMMENTS_ASSET_VERSION = '2026-12-01-3';

// the mermaid ESM module is imported from the CDN ONLY on pages that
// contain a mermaid block (gate (b) asserts the CDN URL is present here and
// ABSENT on plain docs). The module imports mermaid, renders every `.mermaid`
// block from its `data-src`, and exposes a re-render hook on `window` so the
// theme toggle in site.js can switch mermaid's own theme. After every render it
// sets `__agoraMermaidReady` and calls site.js's `__agoraMermaidEnhance` hook,
// which makes each diagram open in the fullscreen zoom/pan viewer. Mermaid
// draws into the block before its SVG is complete, so site.js enhances or opens
// diagrams only while the ready flag is set.
const MERMAID_HEAD = `<script type="module">
import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';
function themeName(){return document.documentElement.classList.contains('dark')?'dark':'default';}
async function renderAll(){
  window.__agoraMermaidReady=false;
  mermaid.initialize({startOnLoad:false, theme: themeName()});
  const blocks=[...document.querySelectorAll('pre.mermaid')];
  for(const el of blocks){el.removeAttribute('data-processed'); el.textContent=el.getAttribute('data-src')||el.textContent;}
  try{await mermaid.run({nodes: blocks});}
  finally{window.__agoraMermaidReady=true; if(typeof window.__agoraMermaidEnhance==='function')window.__agoraMermaidEnhance();}
}
window.__artifactsMermaidRerender = renderAll;
renderAll();
</script>`;

/**
 * condition: the rendered body includes the mermaid marker only when it
 * actually contains a `<pre class="mermaid">` block.
 */
export function bodyHasMermaid(bodyHtml: string): boolean {
  return bodyHtml.includes('class="mermaid"');
}

function tocNav(toc: TocEntry[]): string {
  // Nested <ol> by heading level. A simple stack-free render: indent via
  // data-level; the CSS handles visual nesting. Kept flat-but-leveled to avoid
  // malformed nesting when levels skip (e.g. h1 → h3).
  const items = toc
    .map(
      (e) =>
        `<li class="toc-l${e.level}"><a href="#${esc(e.id)}">${esc(e.text)}</a></li>`,
    )
    .join('\n');
  return `<nav class="toc" aria-label="Contents">
<p class="toc-title">Contents</p>
<ol>
${items}
</ol>
</nav>`;
}

export interface MarkdownPageOptions {
  meta: ArtifactMeta;
  projectsHtml?: string;
  bodyHtml: string;
  /** Raw markdown source, embedded for the instant raw⇄rendered toggle. */
  rawSource: string;
  /** SHA-256 of the exact source bytes, used to invalidate local task state. */
  sourceHash: string;
  toc: TocEntry[] | null;
  now: number;
  contentExpirationEnabled: boolean;
  /** True for a gateway-verified human who may write comments. */
  commentsWritable?: boolean;
}

/**
 * The markdown viewer. Buttons: Raw⇄Rendered toggle, Copy markdown,
 * Copy HTML, Download. The raw source lives in a `<template>` and is
 * revealed by the toggle; `data-raw-src` on it also feeds Copy-markdown so the
 * clipboard gets the exact bytes.
 */
export function markdownPage(opts: MarkdownPageOptions): string {
  const {
    meta,
    bodyHtml,
    rawSource,
    sourceHash,
    toc,
    now,
    contentExpirationEnabled,
    commentsWritable = false,
  } = opts;
  const docPath = encodeURIComponent(meta.project) + '/' + encodeURIComponent(meta.name);
  const headerRight =
    metaBadges(meta, now, contentExpirationEnabled) +
    `<div class="btns">` +
    `<select data-reading-width aria-label="Reading width"><option value="narrow">Width: Normal</option><option value="wide">Width: 1.5×</option><option value="double">Width: 2×</option><option value="extra-wide">Width: 2.5×</option><option value="full">Width: Full</option></select>` +
    `<button type="button" data-table-wrap aria-pressed="true" title="Toggle wrapping for all tables">Table Wrapping: On</button>` +
    `<button type="button" class="comments-toggle" data-comments-toggle aria-expanded="false" aria-controls="comments-panel">Comments <span class="comments-count" data-comments-count>0</span></button>` +
    `<button type="button" data-toggle-raw>Raw</button>` +
    `<button type="button" data-copy-md>Copy MD</button>` +
    `<button type="button" data-copy-html>Copy HTML</button>` +
    `<a class="btn" href="/${esc(meta.project)}/${esc(meta.name)}?raw=1" download="${esc(meta.display_name ?? meta.name)}">Download</a>` +
    `</div>`;

  const body = `${opts.projectsHtml ?? ''}` + `${toc ? tocNav(toc) : ''}
<article class="rendered" data-rendered-body
  data-task-list-state="${esc(`${meta.project}/${meta.name}`)}"
  data-task-list-hash="${esc(sourceHash)}">
${bodyHtml}
</article>
<pre class="raw-view" data-raw-view hidden></pre>
<template data-raw-src>${esc(rawSource)}</template>
<aside id="comments-panel" class="comments-panel" data-comments data-comment-ui
  data-comments-doc="${esc(docPath)}" data-comments-write="${commentsWritable ? 'true' : 'false'}"
  aria-label="Comments" hidden>
<div class="comments-head"><h2 class="comments-title">Comments</h2>
<button type="button" data-comment-document hidden>Comment on document</button>
<button type="button" class="comments-close" data-comments-close aria-label="Close comments">×</button></div>
<p class="comments-error" data-comments-error role="alert" hidden></p>
<div class="comments-list" data-comments-list></div>
</aside>`;

  return layout({
    title: meta.display_path ?? `${meta.project}/${meta.name}`,
    headerTitle: esc(meta.display_path ?? `${meta.project}/${meta.name}`),
    headerRight,
    headExtra: (bodyHasMermaid(bodyHtml) ? MERMAID_HEAD : '') + `<script src="/assets/comments.js?v=${COMMENTS_ASSET_VERSION}" defer></script>`,
    markdownColumn: true,
    body,
  });
}
