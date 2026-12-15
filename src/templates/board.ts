import type { ArtifactMeta } from "../types.js";
import { esc, layout, metaBadges, humanSize } from "./layout.js";
// /assets is cached for an hour: bump when board-viewer.js or .css changes so a
// cached viewer never meets a board file format it cannot read.
export const BOARD_VIEWER_ASSET_VERSION = "2026-12-15-2";
const views = [["studio", "Studio"], ["top", "Front"], ["bottom", "Back"], ["edge", "Edge"]] as const;
/**
 * Viewer for .glb artifacts. Every GLB opens as an orbitable model; files made by
 * tools/pcb-package add boards, lift/explode, enclosure layers, LED lights and
 * per-net Gerber routing through the manifest in their root extras. Nothing
 * here is board-specific: the controls are hidden or filled from the file.
 */
export function boardPage(meta: ArtifactMeta, now: number, expiration: boolean, projectsHtml = ""): string {
  const url = "/" + meta.project + "/" + meta.name;
  const button = (attr: string, value: string, label: string, pressed = false) =>
    `<button type="button" ${attr}="${value}" aria-pressed="${pressed}">${label}</button>`;
  return layout({
    title: meta.display_name ?? meta.name,
    headerTitle: esc(meta.display_path ?? meta.name),
    headerRight: metaBadges(meta, now, expiration) + '<a class="btn" href="' + esc(url) + '?raw=1" download>Download original</a>',
    headExtra:
      '<link rel="stylesheet" href="/assets/board-viewer.css?v=' + BOARD_VIEWER_ASSET_VERSION + '">' +
      '<script type="module" src="/assets/board-viewer.js?v=' + BOARD_VIEWER_ASSET_VERSION + '"></script>',
    body:
      projectsHtml +
      `<section class="pcb-viewer" data-src="${esc(url)}?raw=1" data-state="loading">
<div class="pcb-head"><h1><span id="pcb-title">${esc(meta.display_name ?? meta.name)}</span><small id="pcb-subtitle"></small></h1><nav id="pcb-boards" aria-label="Board" hidden></nav></div>
<div class="pcb-stage"><canvas tabindex="0" aria-label="Interactive 3D model. Drag to orbit, scroll or pinch to zoom, right-drag or two fingers to pan."></canvas><div id="pcb-inspect" hidden></div><p id="pcb-caption" aria-live="polite"></p><p id="pcb-readout"></p><output aria-live="polite">Loading model…</output></div>
<div class="pcb-controls">
<nav aria-label="Display">${button("data-mode", "board", "Board only", true)}${button("data-mode", "assembled", "Assembled")}${button("data-mode", "exploded", "Exploded")}${button("data-mode", "routing", "Routing")}</nav>
<section id="pcb-assembly"><label for="pcb-amount">Lift parts</label><input id="pcb-amount" type="range" min="0" max="100" value="0"><span id="pcb-percent">0%</span><select id="pcb-piece" aria-label="Highlight part or layer"></select></section>
<section id="pcb-routing" hidden><nav aria-label="Copper side">${button("data-side", "F", "Front")}${button("data-side", "B", "Back")}${button("data-side", "X", "Both")}</nav><select id="pcb-net" aria-label="Highlight net"></select><button type="button" id="pcb-pours" title="Show zone fills (ground pours)">Pours</button><button type="button" id="pcb-silk" title="Show silkscreen">Silk</button><button type="button" id="pcb-labels" title="Show reference designators">Refs</button></section>
<section id="pcb-lighting" hidden></section>
</div>
<div class="pcb-foot"><nav aria-label="Camera">${views.map(([v, l]) => button("data-view", v, l, v === "studio")).join("")}</nav><section class="pcb-light-level"><label for="pcb-ambient">Studio light</label><input id="pcb-ambient" type="range" min="5" max="150" value="100"><span id="pcb-ambient-pct">100%</span></section><nav aria-label="Magnification"><button type="button" id="pcb-out" aria-label="Zoom out">−</button><button type="button" id="pcb-fit">Fit</button><button type="button" id="pcb-in" aria-label="Zoom in">+</button></nav></div>
<p class="pcb-help">${esc(humanSize(meta.size_bytes))} · Drag to orbit · Scroll or pinch to zoom · Right-drag or two fingers to pan · Tap a part to identify it</p>
</section>`,
  });
}
