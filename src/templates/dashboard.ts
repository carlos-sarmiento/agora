// Dashboard: server-rendered table sorted `updated_at` desc, one
// client-side substring filter across all text columns. Read-only. Columns
// (exact, D37): name (link), project, kind icon, agent, description, size
// (human), created, expires-in (red < 24 h), git provenance (short rev + `*`
// dirty marker, title = origin@branch). esc() on every cell.

import type { ArtifactMeta, GalleryMeta } from '../types.js';
import {
  esc,
  expiresSoon,
  humanExpiresIn,
  humanSize,
  layout,
} from './layout.js';

/** Kind → glyph ("kind icon"). */
function kindIcon(kind: ArtifactMeta['kind']): string {
  switch (kind) {
    case 'markdown':
      return '📄';
    case 'bundle':
      return '📦';
    default:
      return '📎';
  }
}

/** Short date `YYYY-MM-DD` for the created column. */
function shortDate(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * Git provenance cell: short rev + `*` when dirty, `title` = origin@branch.
 * Empty dash when the artifact carries no git_origin.
 */
function gitCell(meta: ArtifactMeta): string {
  const g = meta.git_origin;
  if (!g) return '<td class="git">—</td>';
  const rev = g.revision.slice(0, 7);
  const dirty = g.dirty ? '*' : '';
  const title = `${g.origin}@${g.branch}`;
  return `<td class="git" title="${esc(title)}"><code>${esc(rev)}${dirty}</code></td>`;
}

function row(meta: ArtifactMeta, now: number): string {
  const soon = expiresSoon(meta.expires_at, now);
  const url = `/${esc(meta.project)}/${esc(meta.name)}`;
  const expiresClass = soon ? 'pill pill-soon' : 'pill';
  return `<tr data-kind="artifact">
<td class="name"><a href="${url}">${esc(meta.name)}</a></td>
<td>${esc(meta.project)}</td>
<td class="kind" title="artifact / ${esc(meta.kind)}">${kindIcon(meta.kind)} <span>Artifact</span></td>
<td>${esc(meta.agent)}</td>
<td class="desc">${esc(meta.description)}</td>
<td class="num">${esc(humanSize(meta.size_bytes))}</td>
<td class="date">${esc(shortDate(meta.created_at))}</td>
<td class="expires"><span class="${expiresClass}" title="expires ${esc(meta.expires_at)}">${esc(humanExpiresIn(meta.expires_at, now))}</span></td>
${gitCell(meta)}
</tr>`;
}

function galleryRow(meta: GalleryMeta, now: number): string {
  const soon = expiresSoon(meta.expires_at, now);
  const url = `/${esc(meta.project)}/gallery/${esc(meta.name)}`;
  const expiresClass = soon ? 'pill pill-soon' : 'pill';
  return `<tr data-kind="gallery">
<td class="name"><a href="${url}">${esc(meta.title)}</a><small>${esc(meta.name)}</small></td>
<td>${esc(meta.project)}</td>
<td class="kind" title="gallery">▦ <span>Gallery</span></td>
<td>${esc(meta.updated_by)}</td>
<td class="desc">${esc(meta.description)}</td>
<td class="num">${meta.images.length} ${meta.images.length === 1 ? 'image' : 'images'}</td>
<td class="date">${esc(shortDate(meta.created_at))}</td>
<td class="expires"><span class="${expiresClass}" title="expires ${esc(meta.expires_at)}">${esc(humanExpiresIn(meta.expires_at, now))}</span></td>
<td class="git">—</td>
</tr>`;
}

/**
 * The dashboard page. `metas` MUST arrive already sorted `updated_at` desc
 * (store.list does this). The `<input>` filters rows client-side (site.js).
 */
export function dashboardPage(
  metas: ArtifactMeta[],
  galleries: GalleryMeta[],
  now: number,
): string {
  const entries = [
    ...metas.map((meta) => ({ updatedAt: meta.updated_at, html: row(meta, now) })),
    ...galleries.map((gallery) => ({ updatedAt: gallery.updated_at, html: galleryRow(gallery, now) })),
  ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const rows = entries.map((entry) => entry.html).join('\n');
  const empty = entries.length === 0
    ? `<p class="empty">No live artifacts.</p>`
    : '';

  const body = `<div class="dash">
<div class="dash-head">
  <h1>Agora</h1>
  <div class="dash-tools">
    <div class="dash-kind-filter" role="group" aria-label="Content type">
      <button type="button" class="is-active" data-dash-kind="all">All</button>
      <button type="button" data-dash-kind="artifact">Artifacts</button>
      <button type="button" data-dash-kind="gallery">Galleries</button>
    </div>
    <input type="search" class="filter" data-filter placeholder="Filter…" aria-label="Filter Agora content">
  </div>
</div>
${empty}
<table class="dash-table" data-dash-table>
<thead>
<tr>
<th>Name</th><th>Project</th><th>Type</th><th>Agent</th><th>Description</th>
<th>Size</th><th>Created</th><th>Expires</th><th>Git</th>
</tr>
</thead>
<tbody>
${rows}
</tbody>
</table>
</div>`;

  return layout({ title: 'Agora', body });
}
