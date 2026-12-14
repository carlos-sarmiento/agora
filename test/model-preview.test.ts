import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZipFile } from "yazl";
import {
  parseModelPreview,
  encodePreview,
  ModelPreviewError,
  MAX_TRIANGLES,
  PREVIEW_MAGIC,
  type Preview,
} from "../src/model-preview.js";
/** Absolute corner coordinates: positions are stored relative to origin. */
function absolute(p: Preview): number[] {
  return Array.from(p.positions, (v, i) => v + p.origin[i % 3]!);
}
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agora-model-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
const mesh =
  '<mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="5"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh>';
const core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
function model(
  objects = '<object id="1">' + mesh + "</object>",
  build = '<item objectid="1"/>',
  attrs = "",
) {
  return (
    '<model xmlns="' +
    core +
    '" ' +
    attrs +
    "><resources>" +
    objects +
    "</resources><build>" +
    build +
    "</build></model>"
  );
}
async function zip(files: Record<string, string | Buffer>) {
  const z = new ZipFile();
  for (const [name, b] of Object.entries(files))
    z.addBuffer(Buffer.from(b), name);
  const chunks: Buffer[] = [];
  z.outputStream.on("data", (b) => chunks.push(b));
  const done = new Promise<Buffer>((r) =>
    z.outputStream.on("end", () => r(Buffer.concat(chunks))),
  );
  z.end();
  const path = join(dir, "a.3mf");
  await writeFile(path, await done);
  return path;
}
async function parse(xml: string) {
  return parseModelPreview(await zip({ "3D/3dmodel.model": xml }), "3mf");
}
it("parses binary STL including solid-prefixed headers", async () => {
  const b = Buffer.alloc(134);
  b.write("solid misleading header");
  b.writeUInt32LE(1, 80);
  [0, 0, 0, 10, 0, 0, 0, 10, 5].forEach((n, i) =>
    b.writeFloatLE(n, 96 + i * 4),
  );
  const p = join(dir, "a.stl");
  await writeFile(p, b);
  expect(await parseModelPreview(p, "stl")).toMatchObject({
    objects: 1,
    triangles: 1,
    bounds: { min: [0, 0, 0], max: [10, 10, 5] },
  });
  b.writeFloatLE(NaN, 96);
  await writeFile(p, b);
  await expect(parseModelPreview(p, "stl")).rejects.toBeInstanceOf(
    ModelPreviewError,
  );
});
it("parses ASCII STL and rejects truncated facets", async () => {
  const p = join(dir, "a.stl");
  const text =
    "solid test\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 10 0 0\nvertex 0 10 5\nendloop\nendfacet\nendsolid test";
  await writeFile(p, text);
  expect((await parseModelPreview(p, "stl")).triangles).toBe(1);
  await writeFile(p, text.replace("endfacet", ""));
  await expect(parseModelPreview(p, "stl")).rejects.toThrow("facet");
});
it("applies build and component transforms and units", async () => {
  const out = await parse(
    model(
      '<object id="1">' +
        mesh +
        '</object><object id="2"><components><component objectid="1" transform="1 0 0 0 1 0 0 0 1 2 0 0"/></components></object>',
      '<item objectid="2" transform="1 0 0 0 1 0 0 0 1 3 0 0"/><item objectid="1"/>',
      'unit="centimeter"',
    ),
  );
  expect(out.objects).toBe(2);
  expect(out.triangles).toBe(2);
  expect(out.bounds).toEqual({ min: [0, 0, 0], max: [150, 100, 50] });
});
it("resolves archive-internal production model references and ignores G-code", async () => {
  const root = model(
    '<object id="2"><components><component p:path="/3D/Objects/part.model" objectid="1"/></components></object>',
    '<item objectid="2"/>',
    'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p"',
  );
  const p = await zip({
    "3D/3dmodel.model": root,
    "3D/Objects/part.model": model(),
    "Metadata/plate_1.gcode": "M112\n<script>throw Error()</script>",
  });
  expect(await parseModelPreview(p, "3mf")).toMatchObject({
    objects: 1,
    triangles: 1,
  });
});
it.each([
  [
    "cycle",
    model(
      '<object id="1"><components><component objectid="1"/></components></object>',
    ),
  ],
  [
    "invalid index",
    model('<object id="1">' + mesh.replace('v3="2"', 'v3="999"') + "</object>"),
  ],
  ["nonfinite", model().replace('x="10"', 'x="NaN"')],
  [
    "DTD",
    '<!DOCTYPE model [<!ENTITY x SYSTEM "file:///etc/passwd">]>' + model(),
  ],
  ["missing object", model(undefined, '<item objectid="9"/>')],
  ["unknown units", model(undefined, undefined, 'unit="parsec"')],
  [
    "external component",
    model(
      '<object id="1"><components><component p:path="https://evil/a.model" objectid="2"/></components></object>',
      undefined,
      'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"',
    ),
  ],
  [
    "traversal component",
    model(
      '<object id="1"><components><component p:path="../evil.model" objectid="2"/></components></object>',
      undefined,
      'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"',
    ),
  ],
  [
    "unsupported required extension",
    model(undefined, undefined, 'xmlns:x="urn:unknown" requiredextensions="x"'),
  ],
])("rejects %s safely", async (_name, xml) => {
  await expect(parse(xml)).rejects.toBeInstanceOf(ModelPreviewError);
});
it("bounds decompression before allocating model text", async () => {
  const p = await zip({ "3D/3dmodel.model": " ".repeat(2 * 1024 * 1024) });
  await expect(parseModelPreview(p, "3mf")).rejects.toThrow("decompression");
});
it("rejects archives without geometry without executing G-code", async () => {
  const p = await zip({ "Metadata/plate.gcode": "M112" });
  await expect(parseModelPreview(p, "3mf")).rejects.toThrow("G-code-only");
});
it.each([
  ["millimeter", "centimeter", [20, 0, 0], [120, 100, 50]],
  ["centimeter", "millimeter", [200, 0, 0], [210, 10, 5]],
] as const)(
  "converts external build references from %s to %s before translating",
  async (parentUnit, childUnit, min, max) => {
    const root = model(
      "",
      '<item p:path="/3D/child.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 20 0 0"/>',
      'unit="' +
        parentUnit +
        '" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"',
    );
    const p = await zip({
      "3D/3dmodel.model": root,
      "3D/child.model": model(undefined, undefined, 'unit="' + childUnit + '"'),
    });
    const out = await parseModelPreview(p, "3mf");
    expect(out).toMatchObject({
      objects: 1,
      triangles: 1,
      bounds: { min, max },
    });
    expect(absolute(out).slice(0, 3)).toEqual(min);
  },
);
it("composes nested external component references in each referring unit", async () => {
  const ns =
    'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"';
  const root = model(
    '<object id="3"><components><component p:path="/3D/middle.model" objectid="2" transform="1 0 0 0 1 0 0 0 1 20 0 0"/></components></object>',
    '<item objectid="3" transform="1 0 0 0 1 0 0 0 1 0 7 0"/>',
    ns,
  );
  const middle = model(
    '<object id="2"><components><component p:path="/3D/leaf.model" objectid="1" transform="2 0 0 0 1 0 0 0 1 3 0 0"/></components></object>',
    "",
    ns + ' unit="centimeter"',
  );
  const p = await zip({
    "3D/3dmodel.model": root,
    "3D/middle.model": middle,
    "3D/leaf.model": model(),
  });
  const out = await parseModelPreview(p, "3mf");
  expect(out).toMatchObject({
    objects: 1,
    triangles: 1,
    bounds: { min: [50, 7, 0], max: [70, 17, 5] },
  });
  expect(absolute(out)).toEqual([50, 7, 0, 70, 7, 0, 50, 17, 5]);
});
it("rejects malformed ZIP files", async () => {
  const p = join(dir, "bad.3mf");
  await writeFile(p, "not a zip");
  await expect(parseModelPreview(p, "3mf")).rejects.toThrow("Malformed");
});
it("rejects archive traversal entries", async () => {
  const p = await zip({ "aa/evil.model": model() });
  const { readFile } = await import("node:fs/promises");
  const bytes = await readFile(p);
  for (let i = 0; i < bytes.length - 13; i++)
    if (bytes.subarray(i, i + 13).toString() === "aa/evil.model")
      bytes.write("../evil.model", i);
  await writeFile(p, bytes);
  await expect(parseModelPreview(p, "3mf")).rejects.toBeInstanceOf(
    ModelPreviewError,
  );
});
it("rejects external root relationship", async () => {
  const p = await zip({
    "_rels/.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship TargetMode="External" Target="https://evil/model"/></Relationships>',
    "3D/3dmodel.model": model(),
  });
  await expect(parseModelPreview(p, "3mf")).rejects.toThrow("External");
});
it("keeps float32 precision for parts placed far from the origin", async () => {
  const out = await parse(
    model(undefined, '<item objectid="1" transform="1 0 0 0 1 0 0 0 1 100000 0 0"/>'),
  );
  expect(out.origin).toEqual([100000, 0, 0]);
  expect(absolute(out)).toEqual([100000, 0, 0, 100010, 0, 0, 100000, 10, 5]);
});
function gridModel(n: number, copies: number) {
  const v: string[] = [];
  const t: string[] = [];
  for (let i = 0; i <= n; i++)
    for (let j = 0; j <= n; j++)
      v.push('<vertex x="' + i + '" y="' + j + '" z="' + ((i * j) % 7) + '"/>');
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      const a = i * (n + 1) + j;
      t.push(
        '<triangle v1="' + a + '" v2="' + (a + 1) + '" v3="' + (a + n + 1) + '"/>',
        '<triangle v1="' + (a + 1) + '" v2="' + (a + n + 2) + '" v3="' + (a + n + 1) + '"/>',
      );
    }
  const grid =
    '<object id="1"><mesh><vertices>' + v.join("") + "</vertices><triangles>" +
    t.join("") + "</triangles></mesh></object>";
  const items = Array.from(
    { length: copies },
    (_, k) => '<item objectid="1" transform="1 0 0 0 1 0 0 0 1 ' + k * 200 + ' 0 0"/>',
  ).join("");
  return model(grid, items);
}
it("counts every placed copy of a shared mesh", async () => {
  const n = 120; // 2 * 120 * 120 = 28,800 triangles per copy
  const out = await parse(gridModel(n, 4));
  expect(out.objects).toBe(4);
  expect(out.triangles).toBe(4 * 2 * n * n);
  expect(out.positions.length).toBe(out.triangles * 9);
  expect(out.bounds.max[0]).toBe(3 * 200 + n);
});
it("rejects previews whose expanded copies exceed the triangle limit", async () => {
  const perCopy = 2 * 120 * 120;
  const copies = Math.floor(MAX_TRIANGLES / perCopy) + 1;
  await expect(parse(gridModel(120, copies))).rejects.toThrow(
    "Preview exceeds 1,000,000 triangles",
  );
});
it("encodes a compact binary preview that round-trips", async () => {
  const out = await parse(model());
  const bytes = encodePreview(out);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(view.getUint32(0, true)).toBe(PREVIEW_MAGIC);
  const size = view.getUint32(4, true);
  expect((8 + size) % 4).toBe(0);
  const header = JSON.parse(Buffer.from(bytes.subarray(8, 8 + size)).toString());
  expect(header).toEqual({
    objects: 1,
    triangles: 1,
    origin: [0, 0, 0],
    bounds: { min: [0, 0, 0], max: [10, 10, 5] },
  });
  expect(bytes.byteLength - 8 - size).toBe(36);
  const floats = Array.from({ length: 9 }, (_, i) =>
    view.getFloat32(8 + size + i * 4, true),
  );
  expect(floats).toEqual([0, 0, 0, 10, 0, 0, 0, 10, 5]);
});