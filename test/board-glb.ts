// Synthetic board files for the viewer tests: a hand-built glTF binary with a
// 1 mm thick 40 x 20 mm board, one top and one rear part, and the agora_pcb
// manifest that tools/pcb-package writes. No production data is used.
type Box = { name: string; extras?: Record<string, unknown>; min: number[]; max: number[]; color: number[] };

function boxMesh(min: number[], max: number[]): Float32Array {
  const [x0, y0, z0] = min as [number, number, number], [x1, y1, z1] = max as [number, number, number];
  const c = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const faces = [[0, 2, 1, 0, 3, 2], [4, 5, 6, 4, 6, 7], [0, 1, 5, 0, 5, 4], [3, 6, 2, 3, 7, 6], [0, 4, 7, 0, 7, 3], [1, 2, 6, 1, 6, 5]];
  return new Float32Array(faces.flat().flatMap((i) => c[i]!));
}

/** Pack boxes and a manifest (root extras) into a GLB. */
export function boardGlb(manifest: unknown, boxes: Box[], board = "demo"): Buffer {
  const bins: Buffer[] = [];
  const json: Record<string, any> = {
    asset: { version: "2.0", generator: "agora synthetic test" },
    extras: manifest === undefined ? undefined : { agora_pcb: manifest },
    scene: 0, scenes: [{ nodes: [0] }], buffers: [], bufferViews: [], accessors: [], meshes: [], materials: [],
    nodes: [{ name: "pcb:" + board, extras: { pcb_board: board }, children: [1] }, { name: "assembly", extras: { pcb_part: "assembly" }, scale: [0.001, 0.001, 0.001], children: [] }],
  };
  let offset = 0;
  for (const box of boxes) {
    const pos = boxMesh(box.min, box.max), bytes = Buffer.from(pos.buffer);
    json.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, target: 34962 });
    json.accessors.push({ bufferView: json.bufferViews.length - 1, componentType: 5126, count: pos.length / 3, type: "VEC3", min: box.min, max: box.max });
    json.materials.push({ name: box.name, pbrMetallicRoughness: { baseColorFactor: [...box.color, 1], metallicFactor: 0, roughnessFactor: 0.6 } });
    json.meshes.push({ primitives: [{ attributes: { POSITION: json.accessors.length - 1 }, material: json.materials.length - 1 }] });
    json.nodes.push({ name: box.name, mesh: json.meshes.length - 1, ...(box.extras ? { extras: box.extras } : {}) });
    json.nodes[1].children.push(json.nodes.length - 1);
    bins.push(bytes); offset += bytes.length;
  }
  json.buffers.push({ byteLength: offset });
  const pad = (b: Buffer, fill: number) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4, fill)]);
  const jsonChunk = pad(Buffer.from(JSON.stringify(json)), 0x20), binChunk = pad(Buffer.concat(bins), 0);
  const header = Buffer.alloc(12), jh = Buffer.alloc(8), bh = Buffer.alloc(8);
  header.write("glTF", 0); header.writeUInt32LE(2, 4); header.writeUInt32LE(12 + 8 + jsonChunk.length + 8 + binChunk.length, 8);
  jh.writeUInt32LE(jsonChunk.length, 0); jh.writeUInt32LE(0x4e4f534a, 4);
  bh.writeUInt32LE(binChunk.length, 0); bh.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jh, jsonChunk, bh, binChunk]);
}

export const BOARD_BOXES: Box[] = [
  { name: "Demo", extras: { pcb_role: "board" }, min: [0, 0, 0], max: [40, 1, 20], color: [0.1, 0.4, 0.2] },
  { name: "U1", extras: { pcb_ref: "U1" }, min: [10, 1, 5], max: [20, 3, 12], color: [0.05, 0.05, 0.06] },
  { name: "D1", extras: { pcb_ref: "D1" }, min: [30, 1, 4], max: [32, 1.6, 6], color: [1, 0.8, 0.5] },
  { name: "J1", extras: { pcb_ref: "J1" }, min: [5, -4, 5], max: [15, 0, 15], color: [0.9, 0.9, 0.85] },
];

/** A manifest with one LED group and routing whose markup tries to run script. */
export function boardManifest() {
  return {
    version: 1, generator: "synthetic", title: "Synthetic board", subtitle: "Rev A",
    boards: [{
      id: "demo", label: "Demo board", short: "A1", units: "m",
      parts: [
        { ref: "U1", value: "MCU", fp: "QFN", side: "F", x: 15, y: 8 },
        { ref: "D1", value: "LED", fp: "0603", side: "F", x: 31, y: 5 },
        { ref: "J1", value: "Header", fp: "PH", side: "B", x: 10, y: 10 },
      ],
      missing: [],
      lights: [{ label: "Status LED", color: "#ff6b05", refs: ["D1"] }],
      routing: {
        id: "demo", units: "mm", box: [0, 0, 40, 20],
        source: { F_Cu: "demo-F_Cu.gtl", B_Cu: "demo-B_Cu.gbl", Edge_Cuts: "demo-Edge_Cuts.gm1", F_Silk: null, B_Silk: null, drills: [] },
        F: [["/VCC", '<path d="M2 2L38 2" stroke-width="1" fill="none"/><script>window.__pwned=1</script><image href="x" onerror="window.__pwned=2"/>', ""],
          ["/GND", '<rect x="5" y="5" width="10" height="10" onclick="window.__pwned=3"/>', '<path d="M0 0H40V20H0Z"/>']],
        B: [["/GND", '<circle cx="20" cy="10" r="2"/>', ""]],
        outline: "M0 0L40 0L40 20L0 20Z", edge: "", pth: '<circle cx="3" cy="3" r="0.5"/>', npth: "",
        silkF: '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>', silkB: "",
        refs: [{ ref: "U1", value: "MCU", fp: "QFN", side: "F", x: 15, y: 8 }],
      },
    }],
  };
}
