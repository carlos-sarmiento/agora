// Agora board viewer. Opens any .glb artifact; files made by tools/pcb-package also carry an
// "agora_pcb" manifest (root extras) that adds boards, parts, lift, enclosure layers, LED lights and
// Gerber routing. Ported from the Valencia studio viewer with every board-specific constant moved into
// that manifest, so a new board or revision needs a new file, not a new viewer.
import * as T from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {RoomEnvironment} from 'three/addons/environments/RoomEnvironment.js';
import {MeshoptDecoder} from 'three/addons/libs/meshopt_decoder.module.js';
import {createInspector} from './routing.js';

const root = document.querySelector('.pcb-viewer');
function fail(message) {
  const out = root.querySelector('output');
  root.dataset.state = 'error';
  out.textContent = message + ' The original download remains available.';
}
const V = T.Vector3;
export const FORMAT_VERSION = 1;
const nameOf = o => o.userData.name ?? o.name ?? '';
const userError = message => Object.assign(Error(message), {userMessage: message});

async function fetchModel(url, status) {
  const response = await fetch(url, {credentials: 'same-origin'});
  if (!response.ok) throw userError('The model could not be downloaded (HTTP ' + response.status + ').');
  const total = +response.headers.get('content-length') || 0, chunks = [];
  let got = 0;
  const reader = response.body.getReader();
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length;
    status.textContent = 'Loading model… ' + (total ? Math.round(100 * got / total) + '%' : (got / 1048576).toFixed(1) + ' MB');
  }
  const bytes = new Uint8Array(got);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.length; }
  return bytes.buffer;
}

/**
 * Board files are uploaded artifacts: only self-contained binary glTF is opened, so the viewer never
 * fetches anything the file names (external buffers or images could reach other services).
 */
export function checkSelfContained(buffer) {
  const view = new DataView(buffer);
  if (buffer.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67 || view.getUint32(16, true) !== 0x4e4f534a)
    throw userError('This file is not a binary glTF (.glb) model.');
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, view.getUint32(12, true))));
  for (const list of [json.buffers, json.images]) for (const item of list ?? [])
    if (typeof item.uri === 'string' && !item.uri.startsWith('data:'))
      throw userError('This model refers to external files, which the viewer does not load. Re-export it as a self-contained .glb.');
}

/** Validate the manifest; a GLB without one is shown as a single plain model. */
function readManifest(gltf, fileName) {
  const m = gltf.userData?.agora_pcb;
  if (m === undefined) return {title: fileName, subtitle: '', plain: true, boards: [{id: 'model', label: 'Model', short: 'Model', parts: []}]};
  if (!m || m.version !== FORMAT_VERSION || !Array.isArray(m.boards) || !m.boards.length)
    throw userError('This board file was made by a newer or unknown packer (format ' + m?.version + ').');
  for (const b of m.boards) if (typeof b.id !== 'string' || !Array.isArray(b.parts)) throw userError('This board file has an invalid board list.');
  return m;
}

async function main() {
  const $ = s => root.querySelector(s), all = s => [...root.querySelectorAll(s)];
  const status = $('output'), caption = $('#pcb-caption'), canvas = $('canvas'), stage = $('.pcb-stage');
  const probe = document.createElement('canvas');
  // three.js renders through WebGL 2 only; a WebGL 1 context cannot host the studio.
  if (!probe.getContext('webgl2')) throw userError('WebGL is unavailable in this browser (WebGL 2 is required).');
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const fileName = decodeURIComponent(root.dataset.src.split('?')[0].split('/').pop());
  const bytes = await fetchModel(root.dataset.src, status);
  checkSelfContained(bytes);
  const gltf = await loader.parseAsync(bytes, '');
  const manifest = readManifest(gltf, fileName);
  status.textContent = 'Preparing studio…';

  const renderer = new T.WebGLRenderer({canvas, alpha: true, antialias: true, powerPreference: 'high-performance', preserveDrawingBuffer: true});
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.toneMapping = T.NeutralToneMapping;
  renderer.toneMappingExposure = 1.02;
  const scene = new T.Scene(), camera = new T.OrthographicCamera(-1, 1, 1, -1, .01, 24);
  const controls = new OrbitControls(camera, canvas);
  controls.zoomToCursor = true; controls.minZoom = .1; controls.maxZoom = 40; controls.zoomSpeed = 1.45;
  controls.screenSpacePanning = true;
  const room = new RoomEnvironment(), pmrem = new T.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(room, .04).texture;
  scene.environmentRotation.y = .75; scene.environmentIntensity = .49; room.dispose(); pmrem.dispose();
  const lightAt = (color, intensity, x, y, z) => { const l = new T.DirectionalLight(color, intensity); l.position.set(x, y, z); scene.add(l); return l; };
  const key = lightAt(0xfff8ee, 1.8, .58, 3, -.7);
  const fillLight = lightAt(0xc3d9ff, .55, -2, 1, 2), under = lightAt(0xfff9f1, 1.76, -.55, -3, -.7);
  const studio = [key, fillLight, under].map(l => [l, l.intensity]);
  key.castShadow = true; key.shadow.mapSize.setScalar(Math.min(2048, renderer.capabilities.maxTextureSize));
  Object.assign(key.shadow.camera, {near: 1, far: 6});
  key.shadow.normalBias = .00042; key.shadow.bias = -.000055; key.shadow.radius = 9;
  const floor = new T.Mesh(new T.PlaneGeometry(6, 6), new T.ShadowMaterial({color: 0x070e18, opacity: .3, depthWrite: false}));
  floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; scene.add(floor);

  // Board groups as written by the packer; a plain GLB is one group.
  const groups = new Map();
  if (manifest.plain) groups.set('model', gltf.scene);
  else gltf.scene.traverse(o => { if (o.userData.pcb_board) groups.set(o.userData.pcb_board, o); });
  for (const g of groups.values()) g.removeFromParent();
  const boards = manifest.boards.filter(b => groups.has(b.id));
  if (!boards.length) throw userError('This board file contains no board geometry.');

  function haloMaterial(color) {
    const c = document.createElement('canvas'); c.width = c.height = 128;
    const x = c.getContext('2d'), g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
    const hot = color.clone().lerp(new T.Color(1, 1, 1), .55), rgba = (k, a) => 'rgba(' + [k.r, k.g, k.b].map(v => Math.round(255 * v)).join(',') + ',' + a + ')';
    g.addColorStop(0, rgba(hot, 1)); g.addColorStop(.12, rgba(color, .95)); g.addColorStop(.4, rgba(color, .32)); g.addColorStop(1, rgba(color, 0));
    x.fillStyle = g; x.fillRect(0, 0, 128, 128);
    const map = new T.CanvasTexture(c); map.colorSpace = T.SRGBColorSpace;
    return new T.SpriteMaterial({map, blending: T.AdditiveBlending, depthWrite: false, transparent: true, toneMapped: false});
  }

  function prepare(board) {
    const g = groups.get(board.id);
    const asm = g.children.find(c => c.userData.pcb_part === 'assembly') ?? g;
    const shell = g.children.find(c => c.userData.pcb_part === 'enclosure');
    const group = new T.Group(); group.add(g); group.updateMatrixWorld(true);
    const box = new T.Box3().setFromObject(asm, true), size = box.getSize(new V()), center = box.getCenter(new V());
    if (box.isEmpty() || !size.length()) throw userError(board.label + ' has no geometry.');
    // Boards are normalised by their footprint so lift and LED sizes stay proportional; any other model by
    // its longest side, so an upright part cannot reach past the camera.
    const scale = 1 / (manifest.plain ? Math.max(size.x, size.y, size.z) : Math.max(size.x, size.z) || size.y);
    group.scale.setScalar(scale); group.position.copy(center).multiplyScalar(-scale);
    const materials = new Set();
    asm.traverse(o => { if (!o.isMesh) return; o.castShadow = o.receiveShadow = true; for (const m of [].concat(o.material)) materials.add(m); });
    for (const m of materials) {
      if (m.map) m.map.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
      // KiCad/OCCT exports every material as fully rough metal; split it into plated metal and plastic.
      if (m.roughness === 1 && m.metalness === 1 && !m.metalnessMap) {
        const hsl = m.color.getHSL({}), metal = hsl.l > .43 && hsl.s < .09;
        m.metalness = metal ? .78 : .04; m.roughness = metal ? .33 : .49;
      }
    }
    group.updateMatrixWorld(true);
    const bounds = new T.Box3().setFromObject(group, true), mid = bounds.getCenter(new V()).y;
    const refs = new Map(board.parts.map(p => [p.ref, p]));
    const comps = new Map();
    asm.traverse(o => {
      const ref = o.userData.pcb_ref;
      if (!ref) return;
      if (!comps.has(ref)) comps.set(ref, {ref: refs.get(ref) ?? {ref, value: '', fp: '', side: null}, nodes: []});
      comps.get(ref).nodes.push(o);
    });
    const parts3 = [];
    for (const c of comps.values()) {
      c.box = new T.Box3(); for (const n of c.nodes) c.box.expandByObject(n, true);
      c.side = c.ref.side ?? (c.box.getCenter(new V()).y >= mid ? 'F' : 'B');
    }
    const front = [...comps.values()].filter(c => c.side === 'F'), rear = [...comps.values()].filter(c => c.side === 'B');
    // Lift: fractions of the board's longest side. Default clears the tallest part on each side.
    const tallest = list => Math.max(0, ...list.map(c => c.box.max.y - c.box.min.y));
    const lift = board.lift ?? {F: Math.min(.42, Math.max(.07, tallest(front) * 1.7)), B: Math.min(.42, Math.max(.07, tallest(rear) * 1.7))};
    // Exploding spreads parts outward as well as up, like a radial exploded drawing: each part also moves
    // away from the board centre by `spread` times its own offset, so parts stop stacking over each other
    // and the board stays visible between them. Assembly is centred on the origin here.
    const radial = Number.isFinite(board.spread) ? T.MathUtils.clamp(board.spread, 0, 3) : .8;
    for (const c of comps.values()) {
      const at = c.box.getCenter(new V());
      c.world = new V(at.x * radial, c.side === 'F' ? lift.F : -lift.B, at.z * radial);
      for (const node of c.nodes) parts3.push({node, base: node.position.clone(), local: toLocal(c.world, node.parent)});
    }
    const inComp = o => { for (; o && o !== asm; o = o.parent) if (o.userData.pcb_ref) return true; return false; };
    const boardNodes = []; asm.traverse(o => { if (o.isMesh && !inComp(o)) boardNodes.push(o); });

    const lights = (board.lights ?? []).map(L => {
      const color = new T.Color(L.color), lit = new Map(), glows = [];
      for (const ref of L.refs) {
        const c = comps.get(ref); if (!c) { console.warn(board.id, 'light ref without a 3D body', ref); continue; }
        c.nodes.forEach(n => n.traverse(o => {
          if (!o.isMesh) return;
          const swap = m => { if (L.material && m.name !== L.material) return m; if (!lit.has(m)) lit.set(m, Object.assign(m.clone(), {name: m.name + ' (lit)'})); return lit.get(m); };
          o.material = Array.isArray(o.material) ? o.material.map(swap) : swap(o.material);
        }));
        const at = c.box.getCenter(new V()); at.y = c.box.max.y;
        const span = Math.max(c.box.max.x - c.box.min.x, c.box.max.z - c.box.min.z, .004);
        const halo = new T.Sprite(haloMaterial(color)); halo.position.copy(g.worldToLocal(at.clone()));
        halo.userData.base = 2.4 * span / scale; halo.scale.setScalar(halo.userData.base); halo.renderOrder = 2;
        const lamp = new T.PointLight(color, 0, 5 * span, 2); lamp.position.copy(halo.position).y += .2 * span / scale;
        g.add(halo, lamp); c.nodes.push(halo, lamp); glows.push({halo, lamp});
        for (const node of [halo, lamp]) parts3.push({node, base: node.position.clone(), local: toLocal(c.world, g)});
      }
      let diffuser = null;
      if (L.diffuser && shell) shell.traverse(o => { if (o.isMesh) for (const m of [].concat(o.material)) if (m.name === L.diffuser) diffuser = m; });
      if (L.diffuser && !diffuser) console.warn(board.id, 'diffuser material not found', L.diffuser);
      return {label: L.label, color, lit: [...lit.values()], glows, diffuser, diffuserColor: diffuser?.color.clone(), level: L.on === false ? 0 : 1, last: 1};
    });

    const eye = board.view?.exploded ?? [1, .4, .6], back = new V(-eye[0], 0, -eye[2]);
    if (back.lengthSq()) back.normalize();
    let parts = [];
    if (shell) {
      shell.traverse(o => { if (o.isMesh) o.castShadow = o.receiveShadow = true; });
      parts = (board.enclosure?.layers ?? []).map(({node: name, label, delta}) => {
        let node; shell.traverse(o => { if (nameOf(o) === name) node = o; });
        if (!node) throw userError(board.label + ': enclosure layer ' + name + ' is missing from the model.');
        const world = new V(...delta).multiplyScalar(scale);
        // Shell layers move further out so they clear the lifted components on their side.
        if (world.y > 0) world.y += lift.F; else if (world.y < 0 && rear.length) world.y -= lift.B;
        // Layers that rise also slide back, away from the exploded camera, so a lid no longer hides
        // the board and the spread parts beneath it.
        if (world.y > 0 && radial) world.addScaledVector(back, world.y * radial);
        return {node, label, world, local: toLocal(world, node.parent), base: node.position.clone(), box: new T.Box3().setFromObject(node, true)};
      });
    }
    return {board, group, bounds, shell, parts, comps, parts3, front, rear, boardNodes, lights};
  }
  function toLocal(world, parent) { return world.clone().applyMatrix3(new T.Matrix3().setFromMatrix4(parent.matrixWorld).invert()); }

  // ---- UI state ----
  let active, selected, aspect = 1, ideal = 1, preset = 'studio', queued = false, current = 'board';
  let shown = false, amount = 0, lifted = 0, animation, restore = [], focused = null, choices = [];
  const cache = new Map();
  function draw() {
    if (queued || !active) return; queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const up = camera.position.y - controls.target.y, away = Math.max(shown ? amount : 0, lifted);
      floor.visible = up > 0 && away < .15;
      floor.material.opacity = .3 * Math.max(0, 1 - away / .15) * T.MathUtils.smoothstep(up, 0, 1.65);
      renderer.render(scene, camera);
    });
  }
  const range = $('#pcb-amount'), piece = $('#pcb-piece');
  function boxes() {
    const list = [active.bounds];
    for (const c of active.comps.values()) list.push(c.box.clone().translate(c.world.clone().multiplyScalar(lifted)));
    if (shown) list.push(...active.parts.map(p => p.box.clone().translate(p.world.clone().multiplyScalar(amount))));
    return list;
  }
  function shadowFit() {
    const full = boxes().reduce((b, e) => b.union(e), new T.Box3());
    const span = Math.max(.6, ...[full.min.x, full.max.x, full.min.z, full.max.z].map(Math.abs)) * 1.15;
    Object.assign(key.shadow.camera, {left: -span, right: span, top: span, bottom: -span}); key.shadow.camera.updateProjectionMatrix();
  }
  function fit(reset = true) {
    if (!active) return;
    if (current === 'routing') return inspector.fit();
    const bs = boxes(), full = bs.reduce((b, e) => b.union(e), new T.Box3());
    if (reset) {
      camera.position.sub(controls.target);
      if (shown || lifted) full.getCenter(controls.target); else controls.target.setScalar(0);
      camera.position.add(controls.target); controls.update();
    }
    // Keep the whole scene between the near and far planes: tall enclosures or exploded parts can extend
    // further than the default camera distance, and orthographic zoom cannot recover clipped depth.
    const radius = full.getBoundingSphere(new T.Sphere()).radius + full.getCenter(new V()).distanceTo(controls.target);
    const dist = Math.max(8, 3 * radius);
    camera.position.sub(controls.target).setLength(dist).add(controls.target);
    camera.near = Math.max(.01, dist - 2 * radius); camera.far = dist + 2 * radius;
    camera.updateMatrixWorld();
    const b = bs.reduce((a, e) => a.union(e.clone().applyMatrix4(camera.matrixWorldInverse)), new T.Box3());
    const extent = 2 * Math.max(-b.min.x / aspect, b.max.x / aspect, -b.min.y, b.max.y), next = 2 / (extent * 1.09);
    camera.zoom = reset ? next : T.MathUtils.clamp(camera.zoom * next / ideal, .1, 40); ideal = next;
    camera.updateProjectionMatrix(); draw();
  }
  function mark() { all('[data-view]').forEach(b => b.setAttribute('aria-pressed', b.dataset.view === preset)); }
  function view(name) {
    if (!active) return;
    if (current === 'routing') { preset = null; mark(); if (name === 'top' || name === 'bottom') inspector.side(name === 'top' ? 'F' : 'B'); else inspector.fit(); return; }
    preset = name; mark(); controls.target.setScalar(0);
    const v = active.board.view ?? {};
    const angles = {studio: v.studio ?? [.35, 1, .75], top: [0, 1, .00001], bottom: [0, -1, -.00001], edge: [0, 0, 1]};
    camera.position.set(...angles[name]).normalize();
    const away = Math.max(shown ? amount : 0, lifted);
    if (away && name === 'studio') camera.position.lerp(new V(...(v.exploded ?? (aspect > 1.25 ? [1, .4, .6] : [.45, .4, 1]))).normalize(), away);
    camera.position.setLength(8); controls.update(); fit();
  }
  function highlight(nodes, text = '') {
    for (const [o, original, clones] of restore) { o.material = original; clones.forEach(m => m.dispose()); }
    restore = []; focused = nodes; if (current !== 'routing') caption.textContent = text;
    for (const node of [].concat(nodes ?? [])) node.traverse(o => {
      if (!o.isMesh) return;
      const clones = [].concat(o.material).map(m => { const c = m.clone(); c.emissive?.set(0xff9a29); c.emissiveIntensity = .82; return c; });
      restore.push([o, o.material, clones]); o.material = Array.isArray(o.material) ? clones : clones[0];
    });
    draw();
  }
  function describe(c) {
    const r = c.ref;
    return [r.ref, r.value, r.fp, c.side === 'F' ? 'top side' : 'rear side'].filter(Boolean).join(' · ');
  }
  function options() {
    choices = [[null, 'Highlight part or layer', '']];
    if (active.comps.size) choices.push([active.boardNodes, 'Bare PCB', 'Bare PCB: substrate, copper, mask and silk']);
    if (active.front.length) choices.push([active.front.flatMap(c => c.nodes), 'Top-side parts (' + active.front.length + ')', 'Top-side components (' + active.front.length + ')']);
    if (active.rear.length) choices.push([active.rear.flatMap(c => c.nodes), 'Rear parts (' + active.rear.length + ')', 'Rear components: ' + active.rear.map(c => c.ref.ref + (c.ref.value ? ' ' + c.ref.value : '')).join(' · ')]);
    if (shown) for (const p of active.parts) choices.push([p.node, p.label, p.label]);
    const keep = piece.value;
    piece.replaceChildren(...choices.map(c => new Option(c[1])));
    piece.selectedIndex = Math.max(0, choices.findIndex(c => c[1] === keep));
    piece.disabled = choices.length < 2;
  }
  piece.onchange = () => { const c = choices[piece.selectedIndex]; highlight(c[0], c[2]); };
  let down;
  canvas.addEventListener('pointerdown', e => down = [e.clientX, e.clientY]);
  canvas.addEventListener('pointerup', e => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4 || e.button) return;
    const r = canvas.getBoundingClientRect(), ray = new T.Raycaster();
    ray.setFromCamera({x: 2 * (e.clientX - r.left) / r.width - 1, y: 1 - 2 * (e.clientY - r.top) / r.height}, camera);
    const visible = o => { for (; o; o = o.parent) if (!o.visible) return false; return true; };
    let o = ray.intersectObject(active.group, true).find(h => visible(h.object) && !h.object.isSprite)?.object;
    const shellNodes = active.parts.map(p => p.node);
    for (; o && o !== active.group; o = o.parent) {
      if (shellNodes.includes(o)) { const i = choices.findIndex(c => c[0] === o); piece.selectedIndex = focused === o ? 0 : i; piece.onchange(); return; }
      const c = [...active.comps.values()].find(c => c.nodes.includes(o));
      if (c) { piece.selectedIndex = 0; if (focused === c.nodes) highlight(null); else highlight(c.nodes, describe(c)); return; }
    }
    piece.selectedIndex = 0; highlight(null);
  });
  function spread(value, lift = lifted) {
    amount = value; lifted = lift;
    range.value = Math.round((shown ? value : lift) * 100); $('#pcb-percent').textContent = range.value + '%';
    for (const p of active.parts) p.node.position.copy(p.base).addScaledVector(p.local, value);
    for (const p of active.parts3) p.node.position.copy(p.base).addScaledVector(p.local, lift);
    active.group.updateMatrixWorld(true);
    floor.position.y = Math.min(...boxes().map(b => b.min.y)) - .004;
    shadowFit(); renderer.shadowMap.needsUpdate = true;
    if (preset) view(preset); else fit();
  }
  const inspector = createInspector($('#pcb-inspect'), {caption, net: $('#pcb-net'), pours: $('#pcb-pours'), silk: $('#pcb-silk'), labels: $('#pcb-labels'), sides: all('[data-side]'), readout: $('#pcb-readout')});
  function mode(name, instant = false) {
    if (!active) return;
    if (!modeAvailable(name)) name = 'board';
    cancelAnimationFrame(animation);
    const was = current; current = name;
    all('[data-mode]').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === name));
    const route = name === 'routing';
    root.dataset.mode = name;
    $('#pcb-routing').hidden = !route; $('#pcb-assembly').hidden = route; $('#pcb-lighting').hidden = route || !active.lights.length;
    canvas.hidden = route; $('#pcb-inspect').hidden = !route;
    hashState();
    if (route) { highlight(null); piece.selectedIndex = 0; preset = null; mark(); inspector.show(active.board.id, active.board.routing, active.board.short ?? active.board.id); return; }
    if (was === 'routing') { caption.textContent = ''; resize(); }
    shown = !!active.shell && name !== 'board';
    if (active.shell) active.shell.visible = shown;
    $('label[for=pcb-amount]').textContent = shown ? 'Spread' : 'Lift parts';
    range.setAttribute('aria-label', shown ? 'Separate layers and components' : 'Lift components off the PCB');
    range.disabled = !active.comps.size && !active.parts.length;
    options(); resize(); preset = 'studio'; mark();
    const from = [amount, lifted], to = name === 'exploded' ? [1, 1] : [0, 0], start = performance.now();
    if (instant || (from[0] === to[0] && from[1] === to[1]) || matchMedia('(prefers-reduced-motion: reduce)').matches) return spread(...to);
    function frame(now) { const t = T.MathUtils.smoothstep(now - start, 0, 780); spread(T.MathUtils.lerp(from[0], to[0], t), T.MathUtils.lerp(from[1], to[1], t)); if (t < 1) animation = requestAnimationFrame(frame); }
    frame(start);
  }
  function modeAvailable(name) {
    if (name === 'routing') return !!active.board.routing;
    if (name === 'assembled') return !!active.shell;
    if (name === 'exploded') return !!(active.shell || active.comps.size);
    return name === 'board';
  }
  all('[data-mode]').forEach(b => b.onclick = () => mode(b.dataset.mode));
  range.oninput = () => {
    cancelAnimationFrame(animation); const v = +range.value / 100;
    if (shown) { spread(v, v); all('[data-mode]').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === (amount ? 'exploded' : 'assembled'))); }
    else spread(0, v);
  };

  // ---- LED lights: one toggle and brightness slider per light group ----
  function setLight(i, level) {
    const L = active?.lights[i]; if (!L) return;
    L.level = T.MathUtils.clamp(level, 0, 1); if (L.level) L.last = L.level;
    const k = L.level;
    for (const m of L.lit) { m.color.copy(L.color).multiplyScalar(.23); m.roughness = .25; m.metalness = 0; m.emissive?.copy(L.color); m.emissiveIntensity = 6 * k; }
    for (const {halo, lamp} of L.glows) { halo.visible = k > 0; halo.material.opacity = .95 * k; halo.scale.setScalar(halo.userData.base * (.6 + .6 * k)); lamp.intensity = .0009 * k; }
    if (L.diffuser) { L.diffuser.emissive.copy(L.color); L.diffuser.emissiveIntensity = .9 * k; L.diffuser.color.copy(L.diffuserColor).lerp(L.color.clone().multiplyScalar(.55), Math.min(1, k * 1.4)); }
    const row = $('#pcb-lighting').children[i];
    if (row) {
      const [btn, , input, pct] = row.children;
      btn.setAttribute('aria-pressed', k > 0); btn.textContent = L.label + (k > 0 ? ' on' : ' off');
      input.value = Math.round(k * 100); pct.textContent = input.value + '%';
    }
    draw();
  }
  function lightingControls() {
    const box = $('#pcb-lighting'); box.replaceChildren();
    active.lights.forEach((L, i) => {
      const row = document.createElement('div'); row.className = 'pcb-light';
      const hex = '#' + L.color.getHexString();
      row.style.setProperty('--led', hex);
      const btn = document.createElement('button'); btn.type = 'button'; btn.title = 'Turn ' + L.label + ' on or off';
      const lab = document.createElement('label'); lab.textContent = 'Level'; lab.htmlFor = 'pcb-glow-' + i;
      const input = Object.assign(document.createElement('input'), {type: 'range', min: 0, max: 100, id: 'pcb-glow-' + i});
      input.setAttribute('aria-label', L.label + ' brightness');
      const pct = document.createElement('span'); pct.className = 'pcb-pct';
      btn.onclick = () => setLight(i, L.level ? 0 : L.last || 1);
      input.oninput = () => setLight(i, +input.value / 100);
      row.append(btn, lab, input, pct); box.append(row);
      setLight(i, L.level);
    });
  }
  // Studio light level, for dark-room checks of the LEDs and the enclosure.
  const ambient = $('#pcb-ambient');
  ambient.oninput = () => {
    const k = +ambient.value / 100;
    for (const [l, base] of studio) l.intensity = base * k;
    scene.environmentIntensity = .49 * k; $('#pcb-ambient-pct').textContent = ambient.value + '%'; draw();
  };

  // ---- boards ----
  const nav = $('#pcb-boards');
  nav.replaceChildren(...boards.map(b => {
    const btn = document.createElement('button'); btn.type = 'button'; btn.dataset.board = b.id; btn.setAttribute('aria-pressed', 'false');
    const s = document.createElement('b'); s.textContent = b.short ?? b.id.toUpperCase();
    btn.append(s, document.createTextNode(b.label === b.short ? '' : b.label ?? ''));
    btn.onclick = () => select(b.id);
    return btn;
  }));
  nav.hidden = boards.length < 2;
  $('#pcb-title').textContent = manifest.title || fileName;
  const sub = $('#pcb-subtitle');
  async function select(id) {
    const board = boards.find(b => b.id === id) ?? boards[0];
    selected = board.id; sub.textContent = manifest.subtitle || (boards.length > 1 ? board.label : '');
    all('[data-board]').forEach(b => b.setAttribute('aria-pressed', b.dataset.board === board.id));
    try {
      if (!cache.has(board.id)) cache.set(board.id, prepare(board));
      const model = cache.get(board.id); if (board.id !== selected) return;
      highlight(null); if (active) { spread(0, 0); scene.remove(active.group); }
      active = model; scene.add(active.group);
      floor.position.y = model.bounds.min.y - .004; renderer.shadowMap.needsUpdate = true;
      amount = lifted = 0; piece.selectedIndex = 0;
      for (const b of all('[data-mode]')) b.hidden = !modeAvailable(b.dataset.mode);
      lightingControls();
      const keep = current; current = 'board';
      mode(keep, true); status.textContent = ''; canvas.dataset.ready = board.id; root.dataset.state = 'ready';
    } catch (error) {
      cache.delete(board.id); console.error(error);
      if (!active) throw error;
      status.textContent = error.userMessage ?? 'Could not prepare ' + board.label + '.';
    }
  }
  function hashState() {
    if (!active) return;
    const h = new URLSearchParams(); if (boards.length > 1) h.set('board', active.board.id); if (current !== 'board') h.set('mode', current);
    history.replaceState(null, '', h.size ? '#' + h : location.pathname + location.search);
  }
  function resize() {
    const w = stage.clientWidth, h = stage.clientHeight; if (!w || !h) return;
    if (current === 'routing') return inspector.resize();
    renderer.setPixelRatio(Math.min(2.5, Math.max(1.65, devicePixelRatio), Math.sqrt(6400000 / (w * h))));
    renderer.setSize(w, h, false); aspect = w / h; camera.left = -aspect; camera.right = aspect; camera.updateProjectionMatrix();
    if ((shown || lifted) && preset === 'studio') view(preset); else fit(false);
  }
  resize(); new ResizeObserver(resize).observe(stage);
  controls.addEventListener('change', draw);
  controls.addEventListener('start', () => { preset = null; mark(); });
  all('[data-view]').forEach(b => b.onclick = () => view(b.dataset.view));
  $('#pcb-fit').onclick = () => fit();
  for (const [id, f] of [['#pcb-in', 1.4], ['#pcb-out', 1 / 1.4]]) $(id).onclick = () => {
    if (current === 'routing') return inspector.zoom(f);
    camera.zoom = T.MathUtils.clamp(camera.zoom * f, .1, 40); camera.updateProjectionMatrix(); draw();
  };
  window.agoraBoard = {
    select, mode, view, light: setLight, inspector, manifest,
    lift: v => { range.value = Math.round(v * 100); range.oninput(); },
    // Where a part sits now, in board-normalised scene units (tests and scripted checks).
    partAt: ref => { const c = active?.comps.get(ref); if (!c) return null; const b = new T.Box3(); c.nodes.forEach(n => b.expandByObject(n, true)); return b.getCenter(new V()).toArray(); },
    pick: ref => { const c = active.comps.get(ref); if (c) highlight(c.nodes, describe(c)); return !!c; },
    get state() {
      return {board: active?.board.id, mode: current, amount, lifted, components: active?.comps.size ?? 0, front: active?.front.length ?? 0,
        rear: active?.rear.map(c => c.ref.ref) ?? [], enclosure: active?.parts.length ?? 0, routing: !!active?.board.routing,
        lights: active?.lights.map(L => ({label: L.label, level: L.level, leds: L.glows.length})) ?? [], missing: active?.board.missing ?? []};
    },
  };
  const hash = new URLSearchParams(location.hash.slice(1));
  await select(hash.get('board') ?? boards[0].id);
  if (hash.get('mode')) mode(hash.get('mode'), true);
}

// Started last: main() runs synchronously until its first await, so every module-level binding it
// touches (userError, constants) must already be initialised.
if (root) main().catch(error => {
  console.error(error);
  fail(error?.userMessage ?? 'The viewer could not open this file. Use a current browser with WebGL 2.');
});
