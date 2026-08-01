import type { GalleryImage, GalleryMeta, JsonObject, JsonValue } from '../types.js';
import {
  esc,
  expiresSoon,
  humanExpiresIn,
  humanSize,
  layout,
} from './layout.js';
import type { Store } from '../store.js';

interface GalleryViewImage extends GalleryImage {
  sizeBytes: number;
  contentType: string;
  url: string;
  rawUrl: string;
}

function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function metadataValue(value: JsonValue): string {
  if (value === null) return '<span class="gallery-meta-null">null</span>';
  if (typeof value === 'string') return esc(value);
  if (typeof value === 'number' || typeof value === 'boolean') return esc(String(value));
  return `<code>${esc(JSON.stringify(value))}</code>`;
}

function metadataList(metadata: JsonObject, className: string): string {
  const entries = Object.entries(metadata);
  if (entries.length === 0) return '';
  return `<dl class="${className}">${entries.map(([key, value]) =>
    `<div><dt>${esc(key)}</dt><dd>${metadataValue(value)}</dd></div>`).join('')}</dl>`;
}

function imageCard(image: GalleryViewImage, index: number): string {
  const caption = image.caption ? `<p>${esc(image.caption)}</p>` : '';
  const metadata = metadataList(image.metadata, 'gallery-card-meta');
  return `<article class="gallery-card" data-gallery-card>
  <button type="button" class="gallery-image-button" data-gallery-open="${index}" aria-label="Open ${esc(image.name)}">
    <span class="gallery-image-wrap">
      <img src="${image.rawUrl}" alt="${esc(image.alt ?? image.caption ?? image.name)}" loading="lazy" decoding="async">
    </span>
  </button>
  <div class="gallery-card-copy">
    <div class="gallery-card-title">
      <a href="${image.url}">${esc(image.name)}</a>
      <span>${esc(humanSize(image.sizeBytes))}</span>
    </div>
    ${caption}
    ${metadata}
  </div>
</article>`;
}

function groups(images: GalleryViewImage[]): Array<{ name: string | null; images: GalleryViewImage[] }> {
  const grouped = new Map<string | null, GalleryViewImage[]>();
  for (const image of images) {
    const list = grouped.get(image.group) ?? [];
    list.push(image);
    grouped.set(image.group, list);
  }
  return [...grouped.entries()].map(([name, list]) => ({ name, images: list }));
}

export function galleryPage(gallery: GalleryMeta, store: Store, now: number): string {
  const images: GalleryViewImage[] = gallery.images.map((image) => {
    const artifact = store.get(gallery.project, image.name)!;
    return {
      ...image,
      sizeBytes: artifact.size_bytes,
      contentType: artifact.content_type,
      url: `/${esc(gallery.project)}/${esc(image.name)}`,
      rawUrl: `/${esc(gallery.project)}/${esc(image.name)}?raw=1`,
    };
  });
  const indexByName = new Map(images.map((image, index) => [image.name, index]));
  const sections = groups(images).map((group) => {
    const heading = group.name ?? 'Ungrouped';
    const cards = group.images.map((image) => imageCard(image, indexByName.get(image.name)!)).join('\n');
    return `<section class="gallery-group" data-gallery-group>
  <div class="gallery-group-heading">
    <h2>${esc(heading)}</h2>
    <span>${group.images.length} ${group.images.length === 1 ? 'image' : 'images'}</span>
  </div>
  <div class="gallery-grid" data-gallery-grid>${cards}</div>
</section>`;
  }).join('\n');

  const soon = expiresSoon(gallery.expires_at, now);
  const pillClass = soon ? 'pill pill-soon' : 'pill';
  const galleryUrl = `/${esc(gallery.project)}/gallery/${esc(gallery.name)}`;
  const zipUrl = `${galleryUrl}/download.zip`;
  const headerRight = `<span class="agent">${esc(gallery.updated_by)}</span>
<span class="${pillClass}" title="expires ${esc(gallery.expires_at)}">${esc(humanExpiresIn(gallery.expires_at, now))}</span>
<div class="btns">
  <button type="button" class="btn" data-copy-url="${galleryUrl}">Copy link</button>
  <a class="btn" href="${zipUrl}">Download ZIP</a>
</div>`;

  const galleryMetadata = metadataList(gallery.metadata, 'gallery-hero-meta');
  const description = gallery.description
    ? `<p class="gallery-description">${esc(gallery.description)}</p>`
    : '';
  const body = `<div class="gallery-shell">
  <section class="gallery-hero">
    <div class="gallery-kicker">${esc(gallery.project)} / gallery</div>
    <div class="gallery-hero-row">
      <div>
        <h1>${esc(gallery.title)}</h1>
        ${description}
      </div>
      <div class="gallery-stats">
        <strong>${images.length}</strong>
        <span>${images.length === 1 ? 'image' : 'images'}</span>
      </div>
    </div>
    ${galleryMetadata}
    <div class="gallery-view-controls" role="group" aria-label="Gallery layout">
      <button type="button" class="is-active" data-gallery-layout="uniform">Uniform</button>
      <button type="button" data-gallery-layout="masonry">Masonry</button>
    </div>
  </section>
  ${sections}
</div>

<dialog class="gallery-lightbox" data-gallery-lightbox>
  <div class="gallery-lightbox-bar">
    <span data-lightbox-count></span>
    <div class="gallery-lightbox-actions">
      <button type="button" data-lightbox-zoom-out aria-label="Zoom out">−</button>
      <button type="button" data-lightbox-zoom-reset aria-label="Reset zoom">100%</button>
      <button type="button" data-lightbox-zoom-in aria-label="Zoom in">+</button>
      <button type="button" data-lightbox-copy>Copy link</button>
      <a data-lightbox-download download>Download</a>
      <button type="button" data-lightbox-close aria-label="Close viewer">Close</button>
    </div>
  </div>
  <div class="gallery-lightbox-stage" data-lightbox-stage>
    <button type="button" class="gallery-lightbox-nav gallery-lightbox-prev" data-lightbox-prev aria-label="Previous image">‹</button>
    <div class="gallery-lightbox-canvas" data-lightbox-canvas>
      <img data-lightbox-image alt="">
    </div>
    <button type="button" class="gallery-lightbox-nav gallery-lightbox-next" data-lightbox-next aria-label="Next image">›</button>
  </div>
  <aside class="gallery-lightbox-info">
    <div>
      <h2 data-lightbox-name></h2>
      <p data-lightbox-caption></p>
    </div>
    <dl data-lightbox-meta></dl>
  </aside>
</dialog>
<script type="application/json" data-gallery-data>${jsonForScript(images)}</script>`;

  return layout({
    title: `${gallery.title} · Agora`,
    headerTitle: `${esc(gallery.project)}/gallery/${esc(gallery.name)}`,
    headerRight,
    body,
  });
}
