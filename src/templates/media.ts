// Image / video / audio viewer pages. Each shows the media centered with
// a header bar carrying the expiry badge and a Download button. The media is
// fetched via the artifact's own `?raw=1` URL (exact bytes, D50).

import type { ArtifactMeta } from '../types.js';
import { esc, humanSize, layout, metaBadges } from './layout.js';

export type MediaKind = 'image' | 'video' | 'audio';

function rawUrl(meta: ArtifactMeta): string {
  return `/${esc(meta.project)}/${esc(meta.name)}?raw=1`;
}

function headerRight(
  meta: ArtifactMeta,
  now: number,
  contentExpirationEnabled: boolean,
): string {
  return (
    metaBadges(meta, now, contentExpirationEnabled) +
    `<div class="btns"><a class="btn" href="${rawUrl(meta)}" download="${esc(meta.display_name ?? meta.name)}">Download</a></div>`
  );
}

/** Image / video / audio viewer. `kind` selects the media element. */
export function mediaPage(
  meta: ArtifactMeta,
  kind: MediaKind,
  now: number,
  contentExpirationEnabled: boolean,
  projectsHtml = '',
): string {
  const url = rawUrl(meta);
  let element: string;
  if (kind === 'image') {
    element = `<img class="media" src="${url}" alt="${esc(meta.name)}">`;
  } else if (kind === 'video') {
    element = `<video class="media" src="${url}" controls playsinline></video>`;
  } else {
    element = `<audio class="media" src="${url}" controls></audio>`;
  }

  const body = projectsHtml + `<div class="media-frame">
${element}
<p class="media-caption">${esc(meta.display_name ?? meta.name)} · ${esc(humanSize(meta.size_bytes))}</p>
</div>`;

  return layout({
    title: meta.display_path ?? `${meta.project}/${meta.name}`,
    headerTitle: esc(meta.display_path ?? `${meta.project}/${meta.name}`),
    headerRight: headerRight(meta, now, contentExpirationEnabled),
    body,
  });
}
