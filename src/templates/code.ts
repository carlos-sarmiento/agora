// Code viewer page. The highlighted `<pre>` comes from the direct
// `codeToHtml` (never md.render), passed in pre-rendered. Header
// bar carries a per-page Copy button (copies the raw source, embedded in a
// <template>) and a Download button.

import type { ArtifactMeta } from '../types.js';
import { esc, humanSize, layout, metaBadges } from './layout.js';

export interface CodePageOptions {
  meta: ArtifactMeta;
  projectsHtml?: string;
  /** Highlighted HTML from `renderer.renderCode`. */
  highlightedHtml: string;
  /** Raw source, embedded for the Copy button. */
  rawSource: string;
  now: number;
  contentExpirationEnabled: boolean;
}

/** Code viewer: highlighted <pre> + Copy + Download. */
export function codePage(opts: CodePageOptions): string {
  const { meta, highlightedHtml, rawSource, now, contentExpirationEnabled } = opts;
  const headerRight =
    metaBadges(meta, now, contentExpirationEnabled) +
    `<div class="btns">` +
    `<button type="button" data-copy-code>Copy</button>` +
    `<a class="btn" href="/${esc(meta.project)}/${esc(meta.name)}?raw=1" download="${esc(meta.display_name ?? meta.name)}">Download</a>` +
    `</div>`;

  const body = `${opts.projectsHtml ?? ''}` + `<div class="code-view" data-code-view>
${highlightedHtml}
</div>
<p class="media-caption">${esc(meta.display_name ?? meta.name)} · ${esc(humanSize(meta.size_bytes))}</p>
<template data-raw-src>${esc(rawSource)}</template>`;

  return layout({
    title: meta.display_path ?? `${meta.project}/${meta.name}`,
    headerTitle: esc(meta.display_path ?? `${meta.project}/${meta.name}`),
    headerRight,
    body,
  });
}
