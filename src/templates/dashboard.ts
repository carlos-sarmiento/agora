// Dashboard: server-rendered table sorted `updated_at` desc, one
// client-side substring filter across all text columns. Read-only. Columns
// (exact, D37): name (link), project, kind icon, agent, description, size
// (human), created, expires-in (red < 24 h), git provenance (short rev + `*`
// dirty marker, title = origin@branch). esc() on every cell.

import type { ArtifactMeta } from '../types.js';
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
  return `<tr>
<td class="name"><a href="${url}">${esc(meta.name)}</a></td>
<td>${esc(meta.project)}</td>
<td class="kind" title="${esc(meta.kind)}">${kindIcon(meta.kind)}</td>
<td>${esc(meta.agent)}</td>
<td class="desc">${esc(meta.description)}</td>
<td class="num">${esc(humanSize(meta.size_bytes))}</td>
<td class="date">${esc(shortDate(meta.created_at))}</td>
<td class="expires"><span class="${expiresClass}" title="expires ${esc(meta.expires_at)}">${esc(humanExpiresIn(meta.expires_at, now))}</span></td>
${gitCell(meta)}
</tr>`;
}

/**
 * The dashboard page. `metas` MUST arrive already sorted `updated_at` desc
 * (store.list does this). The `<input>` filters rows client-side (site.js).
 */
export function dashboardPage(metas: ArtifactMeta[], now: number): string {
  const rows = metas.map((m) => row(m, now)).join('\n');
  const empty = metas.length === 0
    ? `<p class="empty">No live artifacts.</p>`
    : '';

  const body = `<div class="dash">
<div class="dash-head">
  <h1>Artifacts</h1>
  <input type="search" class="filter" data-filter placeholder="Filter…" aria-label="Filter artifacts">
</div>
${empty}
<table class="dash-table" data-dash-table>
<thead>
<tr>
<th>Name</th><th>Project</th><th>Kind</th><th>Agent</th><th>Description</th>
<th>Size</th><th>Created</th><th>Expires</th><th>Git</th>
</tr>
</thead>
<tbody>
${rows}
</tbody>
</table>
</div>`;

  return layout({ title: 'Artifacts', body });
}
