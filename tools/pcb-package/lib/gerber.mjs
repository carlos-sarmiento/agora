// Copper routing data from released Gerber and drill files. Everything the viewer's routing mode draws
// comes from these files: copper is split per net using the X2 %TO.N attributes, zone fills (regions)
// are kept apart from tracks and pads, and nothing is synthesized.
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join, basename} from 'node:path';
import {unzipSync, strFromU8} from 'fflate';
import {parse} from '@tracespace/parser';
import {plot} from '@tracespace/plotter';
import {renderFragment} from '@tracespace/renderer';
import {toHtml} from 'hast-util-to-html';

const r4 = v => Math.round(v * 1e4) / 1e4;
const svg = img => toHtml(renderFragment(img), {space: 'svg'}).replace(/(\d+\.\d{5,})/g, m => String(r4(+m)));

/** Read every file of a Gerber directory or .zip (one level of nested folders is fine) into {name: text}. */
export function readFab(path) {
  const files = {};
  if (statSync(path).isDirectory()) {
    const walk = dir => { for (const f of readdirSync(dir)) { const p = join(dir, f); if (statSync(p).isDirectory()) walk(p); else files[p.slice(path.length + 1)] = readFileSync(p, 'latin1'); } };
    walk(path);
  } else {
    for (const [name, bytes] of Object.entries(unzipSync(readFileSync(path)))) if (!name.endsWith('/')) files[name] = strFromU8(bytes, true);
  }
  return files;
}

// Layer roles, decided by the X2 file function first and the KiCad/Protel file name second.
const ROLES = [
  ['F_Cu', /%TF\.FileFunction,Copper,L1,Top/, /(F[._]Cu|\.gtl$)/i],
  ['B_Cu', /%TF\.FileFunction,Copper,L\d+,Bot/, /(B[._]Cu|\.gbl$)/i],
  ['Edge_Cuts', /%TF\.FileFunction,Profile/, /(Edge[._]Cuts|\.gm1$|\.gko$)/i],
  ['F_Silk', /%TF\.FileFunction,Legend,Top/, /(F[._]Silk|\.gto$)/i],
  ['B_Silk', /%TF\.FileFunction,Legend,Bot/, /(B[._]Silk|\.gbo$)/i],
];
export function classify(files) {
  const out = {drills: []};
  for (const [name, text] of Object.entries(files)) {
    const base = basename(name);
    if (/\.(drl|xln|exc|txt)$/i.test(base) && /^M48/m.test(text)) { out.drills.push([base, text]); continue; }
    if (!/%FS|%MO/.test(text)) continue;
    const role = ROLES.find(([, x2]) => x2.test(text)) ?? ROLES.find(([, , re]) => re.test(base));
    if (!role) continue;
    if (out[role[0]]) throw Error('Two files claim ' + role[0] + ': ' + out[role[0]][0] + ' and ' + base);
    out[role[0]] = [base, text];
  }
  for (const k of ['F_Cu', 'B_Cu', 'Edge_Cuts']) if (!out[k]) throw Error('Gerber set has no ' + k + ' layer');
  return out;
}

function netsOf(text) {
  const tree = parse(text);
  let net = null; const tag = new Map();
  for (const n of tree.children) {
    if (n.type === 'unimplemented') {
      const v = n.value.replace(/\s/g, '');
      if (v.startsWith('%TO.N,')) net = v.slice(6, -2).split(',')[0];
      else if (v === '%TD*%' || v.startsWith('%TD.N')) net = null;
    } else if (n.type === 'graphic') tag.set(n, net ?? '');
  }
  const units = tree.children.find(n => n.type === 'units')?.units;
  if (units !== 'mm') throw Error('Copper layer is not in millimetres (' + units + '); export Gerbers in mm');
  const full = plot(tree).children.length;
  let sum = 0;
  const layer = [...new Set(tag.values())].sort().map(name => {
    const img = plot({...tree, children: tree.children.filter(n => n.type !== 'graphic' || tag.get(n) === name)});
    sum += img.children.length;
    const part = keep => svg({...img, children: img.children.filter(keep)});
    return [name, part(n => n.type !== 'imageRegion'), part(n => n.type === 'imageRegion')];
  });
  return {layer, full, sum, unsplit: svg(plot(tree))};
}

// Chain Edge.Cuts segments into closed loops so the substrate can be filled exactly (screen y = -gerber y).
function outline(tree) {
  const segs = tree.children.flatMap(n => n.segments ?? []);
  const pts = s => {
    if (s.type === 'line') return [s.start, s.end];
    const [cx, cy] = s.center, a0 = s.start[2], a1 = s.end[2], k = 16, out = [];
    for (let i = 0; i <= k; i++) { const t = a0 + (a1 - a0) * i / k; out.push([cx + s.radius * Math.cos(t), cy + s.radius * Math.sin(t)]); }
    out[0] = s.start.slice(0, 2); out[k] = s.end.slice(0, 2); return out;
  };
  const left = segs.map(pts), same = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 2e-3, loops = [];
  while (left.length) {
    const loop = left.shift();
    for (let guard = 0; guard < 1e5 && !same(loop[0], loop.at(-1)); guard++) {
      const end = loop.at(-1), i = left.findIndex(p => same(p[0], end) || same(p.at(-1), end));
      if (i < 0) return null;
      const p = left.splice(i, 1)[0]; loop.push(...(same(p[0], end) ? p : p.reverse()).slice(1));
    }
    loops.push('M' + loop.map(([x, y]) => r4(x) + ' ' + r4(-y)).join('L') + 'Z');
  }
  return loops.join('');
}

/**
 * Build the routing record for one board. parts are KiCad footprints (y down); edge is the KiCad
 * Edge.Cuts extent used to re-align parts when the Gerbers were plotted from an auxiliary origin.
 */
export function routing(id, fabPath, parts, edge, warn = console.warn) {
  const fab = classify(readFab(fabPath));
  const F = netsOf(fab.F_Cu[1]), B = netsOf(fab.B_Cu[1]);
  // Splitting by net can break merged paths into more plot nodes, never fewer; fewer means lost copper.
  for (const [k, v] of Object.entries({F, B})) if (v.sum < v.full) warn(id + ' ' + k + '.Cu: per-net split has ' + v.sum + ' plot nodes, unsplit ' + v.full);
  const edgeTree = plot(parse(fab.Edge_Cuts[1]));
  const [x1, y1, x2, y2] = edgeTree.size; // gerber coordinates, y up
  // KiCad y is down, Gerber y is up: KiCad (x, y) lands at Gerber (x + dx, -(y) + ...). Align the outlines.
  let dx = 0, dy = 0;
  // The plotted extent includes half the outline stroke, so only a real move (an auxiliary plot origin) counts.
  if (edge) { dx = r4(x1 - edge[0]); dy = r4(-y2 - edge[1]); if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) dx = dy = 0; }
  if (dx || dy) warn(id + ': Gerbers are offset from the board origin by ' + dx + ', ' + dy + ' mm; part labels shifted to match');
  const loops = outline(edgeTree);
  if (!loops) warn(id + ': Edge.Cuts outline is not closed; the substrate is drawn as an outline only');
  const silk = k => fab[k] ? svg(plot(parse(fab[k][1]))) : '';
  const drills = fab.drills.map(([name, text]) => ({name, plated: !/NPTH|NonPlated/i.test(name + text.slice(0, 2000)), svg: svg(plot(parse(text)))}));
  const data = {
    id, units: 'mm', box: [r4(x1), r4(-y2), r4(x2 - x1), r4(y2 - y1)],
    source: {F_Cu: fab.F_Cu[0], B_Cu: fab.B_Cu[0], Edge_Cuts: fab.Edge_Cuts[0], F_Silk: fab.F_Silk?.[0] ?? null, B_Silk: fab.B_Silk?.[0] ?? null, drills: drills.map(d => d.name)},
    F: F.layer, B: B.layer, outline: loops ?? '', edge: svg(edgeTree),
    pth: drills.filter(d => d.plated).map(d => d.svg).join(''), npth: drills.filter(d => !d.plated).map(d => d.svg).join(''),
    silkF: silk('F_Silk'), silkB: silk('B_Silk'),
    refs: parts.map(p => ({...p, x: r4(p.x + dx), y: r4(p.y + dy)})),
  };
  const nets = new Set([...F.layer, ...B.layer].map(n => n[0]).filter(Boolean));
  return {data, verify: {fullF: F.unsplit, fullB: B.unsplit}, nets: nets.size};
}
