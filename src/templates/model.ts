import type { ArtifactMeta } from "../types.js";
import { esc, layout, metaBadges, humanSize } from "./layout.js";
// /assets is cached for an hour: bump when model-viewer.js or .css changes so a
// cached viewer never meets a preview body format it cannot read.
const MODEL_VIEWER_ASSET_VERSION = "2026-12-14-1";
export function modelPage(
  meta: ArtifactMeta,
  now: number,
  expiration: boolean,
  projectsHtml = "",
): string {
  const url = "/" + meta.project + "/" + meta.name;
  return layout({
    title: meta.display_name ?? meta.name,
    headerTitle: esc(meta.display_path ?? meta.name),
    headerRight:
      metaBadges(meta, now, expiration) +
      '<a class="btn" href="' +
      esc(url) +
      '?raw=1" download>Download original</a>',
    headExtra:
      '<link rel="stylesheet" href="/assets/model-viewer.css?v=' +
      MODEL_VIEWER_ASSET_VERSION +
      '"><script src="/assets/model-viewer.js?v=' +
      MODEL_VIEWER_ASSET_VERSION +
      '" defer></script>',
    body:
      projectsHtml +
      '<section class="model-viewer" data-preview="' +
      esc(url) +
      '?preview=1"><div class="model-toolbar"><strong>Geometry preview</strong><div><button class="btn" data-action="out" aria-label="Zoom out">−</button> <button class="btn" data-action="in" aria-label="Zoom in">+</button> <button class="btn" data-action="fit">Fit view</button></div></div><canvas tabindex="0" aria-label="3D model. Drag or use arrow keys to orbit; plus and minus to zoom; zero to fit."></canvas><p role="status">Loading geometry…</p><p class="model-help">Drag to orbit · Scroll to zoom · 0 to fit</p><p class="model-help">' +
      esc(humanSize(meta.size_bytes)) +
      " original · Geometry only; embedded G-code is never executed.</p></section>",
  });
}
