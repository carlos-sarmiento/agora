#!/usr/bin/env node
// agora-pcb-package: pack one or more PCB assemblies into a single .glb that Agora opens in its board viewer.
//
// The output is a standard glTF 2.0 binary. Any glTF viewer shows the geometry; Agora additionally reads the
// "agora_pcb" manifest in the root extras: board list, part list with sides, lift distances, enclosure layers,
// LED light groups and per-net copper routing extracted from the released Gerbers.
//
//   node pack.mjs spec.json -o out.glb           # several boards / enclosures, see README.md
//   node pack.mjs --pcb Board.kicad_pcb -o out.glb [--gerbers fab.zip] [--model board.glb] [--title T]
import {readFileSync, writeFileSync, mkdtempSync, existsSync, rmSync, renameSync} from 'node:fs';
import {dirname, resolve, basename, join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {parseArgs} from 'node:util';
import {NodeIO, Document, Logger, getBounds} from '@gltf-transform/core';
import {ALL_EXTENSIONS} from '@gltf-transform/extensions';
import {mergeDocuments, unpartition, dedup, prune, meshopt} from '@gltf-transform/functions';
import {MeshoptDecoder, MeshoptEncoder} from 'meshoptimizer';
import {readBoard} from './lib/kicad.mjs';
import {routing as buildRouting} from './lib/gerber.mjs';

export const FORMAT_VERSION = 1;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// Footprints that never carry a 3D body: mounting holes, test points, fiducials, logos, net ties.
const BODILESS = /^(H|MH|TP|FID|LOGO|NT|G|REF)\d*$/i;

function usage(msg) {
  if (msg) console.error('error: ' + msg + '\n');
  console.error(readFileSync(new URL('./README.md', import.meta.url), 'utf8').split('## Usage')[1]?.split('\n## ')[0] ?? '');
  process.exit(2);
}

/** kicad-cli on PATH, or the command in $KICAD_CLI (for example a docker wrapper script). */
function kicadCli(args) {
  const cmd = process.env.KICAD_CLI || 'kicad-cli';
  try { return execFileSync(cmd, args, {stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20, encoding: 'utf8'}); }
  catch (e) {
    if (e.code === 'ENOENT') throw Error('kicad-cli not found. Install KiCad 8+ or set KICAD_CLI, or pass --model and --gerbers');
    throw Error('kicad-cli ' + args.slice(0, 3).join(' ') + ' failed:\n' + (e.stderr?.toString() ?? e.message));
  }
}
function exportModel(pcb, out, warn) {
  const log = kicadCli(['pcb', 'export', 'glb', '--force', '--subst-models', '--include-tracks', '--include-pads', '--include-zones',
    '--include-silkscreen', '--include-soldermask', '-o', out, pcb]);
  // kicad-cli still succeeds when 3D model files are missing; say which library paths it could not resolve.
  const lost = [...new Set([...log.matchAll(/File not found: (.+)/g)].map(m => m[1].replace(/\/[^/]+$/, '/')))];
  if (lost.length) warn(basename(pcb) + ': kicad-cli could not find 3D models under ' + lost.slice(0, 4).join(', ') +
    (lost.length > 4 ? ' and ' + (lost.length - 4) + ' more' : '') + '. Set the KiCad 3D model path variables (for example KICAD9_3DMODEL_DIR, KISYS3DMOD) so these resolve');
  return out;
}
function exportFab(pcb, dir) {
  kicadCli(['pcb', 'export', 'gerbers', '-l', 'F.Cu,B.Cu,Edge.Cuts,F.Silkscreen,B.Silkscreen', '-o', dir + '/', pcb]);
  kicadCli(['pcb', 'export', 'drill', '--excellon-separate-th', '-o', dir + '/', pcb]);
  return dir;
}

const io = new NodeIO().setLogger(new Logger(Logger.Verbosity.WARN)).registerExtensions(ALL_EXTENSIONS).registerDependencies({'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder});

/** Metres per model unit. KiCad exports metres; Blender/CAD pipelines often use millimetres. */
function unitScale(units, bounds, label) {
  if (units === 'm') return 1;
  if (units === 'mm') return 0.001;
  if (units !== undefined && units !== 'auto') throw Error(label + ': units must be "m", "mm" or "auto"');
  const size = Math.max(...bounds.max.map((v, i) => v - bounds.min[i]));
  if (!(size > 0)) throw Error(label + ': model is empty');
  // A real board is 5 mm to 1 m across: under 2 units means metres, otherwise millimetres.
  return size < 2 ? 1 : 0.001;
}

/** Merge a GLB's default scene under a new node of the target document. Returns that node. */
async function graft(target, path, name, units, label) {
  if (!existsSync(path)) throw Error(label + ': model not found: ' + path);
  const src = await io.read(path);
  const srcScene = src.getRoot().getDefaultScene() ?? src.getRoot().listScenes()[0];
  if (!srcScene) throw Error(label + ': ' + path + ' has no scene');
  const scale = unitScale(units, getBounds(srcScene), label);
  for (const s of src.getRoot().listScenes()) if (s !== srcScene) s.dispose();
  const map = mergeDocuments(target, src);
  const scene = map.get(srcScene);
  const holder = target.createNode(name).setScale([scale, scale, scale]);
  for (const child of scene.listChildren()) { scene.removeChild(child); holder.addChild(child); }
  scene.dispose();
  return {node: holder, scale};
}

function walk(node, visit) { if (visit(node) !== false) for (const c of node.listChildren()) walk(c, visit); }

/** Tag component nodes with extras.pcb_ref and the bare board with extras.pcb_role = "board". */
function tagParts(assembly, parts, label, warn) {
  const refs = new Map(parts.map(p => [p.ref, p]));
  const whole = getBounds(assembly), span = i => whole.max[i] - whole.min[i];
  const found = new Set();
  let boardTagged = false;
  walk(assembly, node => {
    if (node === assembly) return true;
    const name = node.getName() ?? '';
    const ref = refs.get(name.split('.')[0]);
    if (!ref) return true;
    // A node named like a reference that spans the whole assembly is the PCB itself (Blender names
    // the board after the project, which can collide with a capacitor such as C18).
    const b = getBounds(node);
    if ((b.max[0] - b.min[0]) > .7 * span(0) && (b.max[2] - b.min[2]) > .7 * span(2)) {
      node.setExtras({...node.getExtras(), pcb_role: 'board'}); boardTagged = true; return false;
    }
    node.setExtras({...node.getExtras(), pcb_ref: ref.ref});
    found.add(ref.ref);
    return false;
  });
  const missing = parts.filter(p => !found.has(p.ref) && !p.dnp && !BODILESS.test(p.ref)).map(p => p.ref);
  if (missing.length) warn(label + ': ' + missing.length + ' placed parts have no 3D body in the model: ' + missing.join(' '));
  return {found: found.size, missing, boardTagged};
}

function vec3(v, label) {
  if (!Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite)) throw Error(label + ' must be [x, y, z] numbers');
  return v;
}
const color = (c, label) => { if (!/^#[0-9a-f]{6}$/i.test(c ?? '')) throw Error(label + ' must be a #rrggbb colour'); return c.toLowerCase(); };

export async function pack(spec, {base = process.cwd(), out, compress = true, warn = console.warn, log = console.log, onRouting} = {}) {
  if (!spec || !Array.isArray(spec.boards) || !spec.boards.length) throw Error('spec.boards must list at least one board');
  const doc = new Document().setLogger(new Logger(Logger.Verbosity.WARN));
  doc.createBuffer();
  const scene = doc.createScene('PCB assemblies');
  doc.getRoot().setDefaultScene(scene);
  const at = p => p === undefined ? undefined : resolve(base, p);
  // Scratch files live beside the output, so a containerised kicad-cli that mounts the project can reach them.
  const work = mkdtempSync(join(out ? dirname(out) : base, '.agora-pcb-'));
  const manifest = {version: FORMAT_VERSION, generator: 'agora-pcb-package', title: String(spec.title ?? ''), subtitle: String(spec.subtitle ?? ''), boards: []};
  const ids = new Set();
  try {
    for (const [i, b] of spec.boards.entries()) {
      const id = String(b.id ?? '').toLowerCase();
      const label = 'board ' + (id || i + 1);
      if (!ID_RE.test(id) || ids.has(id)) throw Error(label + ': id must be unique, lowercase letters, digits, - or _');
      ids.add(id);
      const pcb = at(b.kicad_pcb);
      if (pcb && !existsSync(pcb)) throw Error(label + ': kicad_pcb not found: ' + pcb);
      const board = pcb ? readBoard(pcb) : {parts: [], edge: null};
      const modelPath = at(b.model) ?? (pcb ? exportModel(pcb, join(work, id + '.glb'), warn) : undefined);
      if (!modelPath) throw Error(label + ': give "model" (a GLB) or "kicad_pcb" (exported with kicad-cli)');
      const group = doc.createNode('pcb:' + id).setExtras({pcb_board: id});
      scene.addChild(group);
      const {node: assembly, scale} = await graft(doc, modelPath, 'assembly', b.units, label);
      assembly.setExtras({pcb_part: 'assembly'});
      group.addChild(assembly);
      const tags = tagParts(assembly, board.parts, label, warn);
      if (!board.parts.length) warn(label + ': no kicad_pcb given; parts are found by node name only and cannot be labelled by side');
      const entry = {
        id, label: String(b.label ?? id.toUpperCase()), short: String(b.short ?? id.toUpperCase()),
        units: 'm', parts: board.parts, missing: tags.missing,
      };
      if (b.lift !== undefined) {
        // Fractions of the board's longest side: how far top parts rise (F) and rear parts drop (B).
        const l = typeof b.lift === 'number' ? {F: b.lift, B: b.lift} : b.lift;
        if (!(l.F >= 0 && l.F <= 3 && l.B >= 0 && l.B <= 3)) throw Error(label + ': lift must be a number or {F, B}, each 0..3 (fractions of the board size)');
        entry.lift = {F: l.F, B: l.B};
      }
      if (b.spread !== undefined) {
        // Outward spread when exploded: each part also moves away from the board centre by this multiple of
        // its own offset. 0 is a straight vertical lift; the viewer default is 0.8.
        if (!(typeof b.spread === 'number' && b.spread >= 0 && b.spread <= 3)) throw Error(label + ': spread must be a number 0..3');
        entry.spread = b.spread;
      }
      if (b.view !== undefined) {
        entry.view = {};
        for (const k of ['studio', 'exploded']) if (b.view[k] !== undefined) entry.view[k] = vec3(b.view[k], label + ' view.' + k);
      }
      if (b.enclosure) {
        const e = b.enclosure;
        const {node: shell, scale: shellScale} = await graft(doc, at(e.model), 'enclosure', e.units, label + ' enclosure');
        shell.setExtras({pcb_part: 'enclosure'});
        group.addChild(shell);
        const layers = typeof e.layers === 'string' ? JSON.parse(readFileSync(at(e.layers), 'utf8')) : e.layers ?? [];
        if (!Array.isArray(layers)) throw Error(label + ': enclosure.layers must be a list');
        const names = new Map();
        walk(shell, n => { const k = n.getName(); if (k) names.set(k, (names.get(k) ?? 0) + 1); });
        entry.enclosure = {label: String(e.label ?? 'Enclosure'), layers: layers.map((l, j) => {
          const where = label + ' enclosure layer ' + (l.name ?? j);
          if (names.get(l.name) !== 1) throw Error(where + ': needs exactly one node named "' + l.name + '" in ' + e.model);
          return {node: l.name, label: String(l.label ?? l.name), delta: vec3(l.delta, where + ' delta').map(v => v * shellScale)};
        })};
      }
      if (b.lights) entry.lights = b.lights.map((g, j) => {
        const where = label + ' light ' + (g.label ?? j);
        if (!Array.isArray(g.refs) || !g.refs.length) throw Error(where + ': refs must list the LED references');
        const absent = board.parts.length ? g.refs.filter(r => !board.parts.some(p => p.ref === r)) : [];
        if (absent.length) throw Error(where + ': unknown refs ' + absent.join(' '));
        return {label: String(g.label ?? 'LEDs'), color: color(g.color ?? '#ff6b05', where + ' color'), refs: g.refs.map(String),
          ...(g.material ? {material: String(g.material)} : {}), ...(g.diffuser ? {diffuser: String(g.diffuser)} : {}),
          ...(g.on === false ? {on: false} : {})};
      });
      const fab = at(b.gerbers) ?? (pcb && b.routing !== false ? exportFab(pcb, mkdtempSync(join(work, id + '-fab-'))) : undefined);
      if (fab && b.routing !== false) {
        if (!board.parts.length) warn(label + ': routing without kicad_pcb has no reference labels');
        const r = buildRouting(id, fab, board.parts, board.edge, warn);
        entry.routing = r.data;
        entry.routing_check = {nets: r.nets};
        log(label + ': routing from ' + Object.values(r.data.source).flat().filter(Boolean).length + ' fab files, ' + r.nets + ' nets');
        onRouting?.(id, r.verify);
      }
      log(label + ': ' + tags.found + ' parts with bodies' + (board.parts.length ? ' of ' + board.parts.length + ' placed' : '') + ', model units ' + (scale === 1 ? 'm' : 'mm'));
      manifest.boards.push(entry);
    }
    doc.getRoot().setExtras({agora_pcb: manifest});
    await doc.transform(unpartition(), dedup(), prune({keepLeaves: true, keepAttributes: true, keepExtras: true}));
    if (compress) await doc.transform(meshopt({encoder: MeshoptEncoder, level: 'medium'}));
    const bytes = await io.writeBinary(doc);
    if (out) { writeFileSync(out + '.tmp', bytes); renameSync(out + '.tmp', out); }
    return {bytes, manifest};
  } finally { rmSync(work, {recursive: true, force: true}); }
}

async function cli() {
  const {values, positionals} = parseArgs({allowPositionals: true, options: {
    out: {type: 'string', short: 'o'}, pcb: {type: 'string'}, model: {type: 'string'}, gerbers: {type: 'string'},
    title: {type: 'string'}, id: {type: 'string'}, label: {type: 'string'}, units: {type: 'string'},
    'no-compress': {type: 'boolean'}, help: {type: 'boolean', short: 'h'},
  }});
  if (values.help) usage();
  if (!values.out) usage('-o out.glb is required');
  let spec, base = process.cwd();
  if (positionals.length === 1) {
    spec = JSON.parse(readFileSync(positionals[0], 'utf8')); base = dirname(resolve(positionals[0]));
  } else if (!positionals.length && (values.pcb || values.model)) {
    const name = basename(values.pcb ?? values.model).replace(/\.[^.]+$/, '');
    spec = {title: values.title ?? name, boards: [{id: values.id ?? (name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'board'),
      label: values.label, kicad_pcb: values.pcb, model: values.model, gerbers: values.gerbers, units: values.units}]};
  } else usage('give one spec.json, or --pcb / --model for a single board');
  const {bytes, manifest} = await pack(spec, {base, out: resolve(values.out), compress: !values['no-compress']});
  console.log('wrote ' + values.out + ': ' + (bytes.length / 1048576).toFixed(1) + ' MB, ' + manifest.boards.length + ' board(s): ' + manifest.boards.map(b => b.id).join(', '));
}
if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) cli().catch(e => { console.error('error: ' + e.message); process.exit(1); });
