// Reads what the viewer needs from a .kicad_pcb: placed footprints and the board outline extent.
// A small S-expression reader instead of line regexes, so KiCad 6, 7, 8 and 9 layouts all parse.
import {readFileSync} from 'node:fs';

/**
 * Points bounding a three-point arc: both ends plus every axis extreme (0, 90, 180, 270 degrees) that
 * lies within the sweep from start through mid to end.
 */
export function arcExtent(s, m, e) {
  const d = 2 * (s[0] * (m[1] - e[1]) + m[0] * (e[1] - s[1]) + e[0] * (s[1] - m[1]));
  if (Math.abs(d) < 1e-12) return [s, m, e]; // collinear: a straight segment
  const sq = p => p[0] * p[0] + p[1] * p[1];
  const cx = (sq(s) * (m[1] - e[1]) + sq(m) * (e[1] - s[1]) + sq(e) * (s[1] - m[1])) / d;
  const cy = (sq(s) * (e[0] - m[0]) + sq(m) * (s[0] - e[0]) + sq(e) * (m[0] - s[0])) / d;
  const r = Math.hypot(s[0] - cx, s[1] - cy), TAU = 2 * Math.PI;
  const ang = p => (Math.atan2(p[1] - cy, p[0] - cx) + TAU) % TAU;
  const a0 = ang(s), sweep = (ang(e) - a0 + TAU) % TAU, ccw = (ang(m) - a0 + TAU) % TAU <= sweep;
  const within = a => { const t = (a - a0 + TAU) % TAU; return ccw ? t <= sweep : t === 0 || t >= sweep; };
  const out = [s, e];
  for (const a of [0, Math.PI / 2, Math.PI, 1.5 * Math.PI]) if (within(a)) out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  return out;
}

/** Parse an S-expression document into nested arrays of atoms (strings). Quoted atoms keep their text. */
export function parseSexpr(text) {
  const root = [], stack = [root];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '(') { const list = []; stack.at(-1).push(list); stack.push(list); i++; }
    // A stray ')' that would close the top-level list early is ignored, as KiCad itself does
    // (some shipped demo boards contain one inside a teardrops block).
    else if (ch === ')') { if (stack.length > 2 || !text.slice(i + 1).trim()) { if (stack.length === 1) throw Error('Unbalanced ) at ' + i); stack.pop(); } i++; }
    else if (ch === '"') {
      let j = i + 1, out = '';
      while (j < n && text[j] !== '"') { if (text[j] === '\\') { out += text[j + 1]; j += 2; } else out += text[j++]; }
      stack.at(-1).push({q: out}); i = j + 1;
    } else if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r') i++;
    else { let j = i; while (j < n && !' \n\t\r()"'.includes(text[j])) j++; stack.at(-1).push(text.slice(i, j)); i = j; }
  }
  if (stack.length !== 1) throw Error('Unbalanced S-expression');
  return root;
}
const atom = v => (v && typeof v === 'object' && 'q' in v) ? v.q : v;
const head = l => Array.isArray(l) ? atom(l[0]) : undefined;
const child = (l, name) => l.find(x => head(x) === name);
const children = (l, name) => l.filter(x => head(x) === name);

/** Footprints with a reference: {ref, value, fp, side, x, y, rot, dnp}. Coordinates are KiCad mm, y down. */
export function readBoard(path) {
  const [pcb] = parseSexpr(readFileSync(path, 'utf8'));
  if (head(pcb) !== 'kicad_pcb') throw Error(path + ' is not a KiCad board file');
  const parts = [];
  for (const fp of children(pcb, 'footprint').concat(children(pcb, 'module'))) {
    const layer = atom(child(fp, 'layer')?.[1]);
    const at = child(fp, 'at');
    if (!layer || !at) continue;
    let ref, value;
    for (const p of children(fp, 'property')) {
      if (atom(p[1]) === 'Reference') ref = atom(p[2]);
      if (atom(p[1]) === 'Value') value = atom(p[2]);
    }
    for (const t of children(fp, 'fp_text')) {
      if (atom(t[1]) === 'reference' && ref === undefined) ref = atom(t[2]);
      if (atom(t[1]) === 'value' && value === undefined) value = atom(t[2]);
    }
    if (!ref || ref.startsWith('#') || ref === 'REF**') continue;
    const attr = child(fp, 'attr')?.slice(1).map(atom) ?? [];
    parts.push({
      ref, value: value ?? '', fp: String(atom(fp[1])).split(':').pop(),
      side: layer.startsWith('B.') ? 'B' : 'F',
      x: +atom(at[1]), y: +atom(at[2]), rot: +(atom(at[3]) ?? 0),
      ...(attr.includes('dnp') ? {dnp: true} : {}),
    });
  }
  // Edge.Cuts extent (KiCad mm, y down) so Gerbers plotted with an auxiliary origin can be re-aligned.
  const pts = [];
  const collect = (list, dx = 0, dy = 0) => {
    for (const g of list) {
      if (!Array.isArray(g) || !/^(gr|fp)_(line|arc|rect|circle|poly)$/.test(head(g) ?? '')) continue;
      if (atom(child(g, 'layer')?.[1]) !== 'Edge.Cuts') continue;
      const at = k => { const p = child(g, k); return p ? [+atom(p[1]) + dx, +atom(p[2]) + dy] : null; };
      const kind = head(g).slice(3);
      if (kind === 'circle') {
        // (center) and (end), where end is any point on the circle: the extent is center ± radius.
        const c = at('center'), e = at('end'), r = Math.hypot(e[0] - c[0], e[1] - c[1]);
        pts.push([c[0] - r, c[1] - r], [c[0] + r, c[1] + r]);
        continue;
      }
      if (kind === 'arc' && child(g, 'mid')) { pts.push(...arcExtent(at('start'), at('mid'), at('end'))); continue; }
      for (const k of ['start', 'end', 'mid', 'center']) { const p = at(k); if (p) pts.push(p); }
      const poly = child(g, 'pts'); if (poly) for (const xy of children(poly, 'xy')) pts.push([+atom(xy[1]) + dx, +atom(xy[2]) + dy]);
    }
  };
  collect(pcb);
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const edge = pts.length ? [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] : null;
  return {parts, edge};
}
