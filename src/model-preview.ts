import { open as openFile } from "node:fs/promises";
import * as yauzl from "yauzl";
import { SaxesParser, type SaxesTagNS } from "saxes";
export class ModelPreviewError extends Error {}
const MAX_BYTES = 32 * 1024 * 1024,
  MAX_VERTICES = 1500000,
  MAX_ENTRIES = 2048;
/** Expanded triangles one preview may contain (copies counted separately). */
export const MAX_TRIANGLES = 1000000;
const TOO_MANY =
  "Preview exceeds 1,000,000 triangles. Download the original instead.";
function bad(message: string): never {
  throw new ModelPreviewError(message);
}
type Vec = [number, number, number];
type Mat = number[];
const ID = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
/**
 * Triangle corners as float32 offsets from `origin`, nine values per triangle.
 * Offsets keep float32 precision for models placed far from the origin; bounds
 * stay absolute.
 */
export interface Preview {
  positions: Float32Array;
  origin: Vec;
  objects: number;
  triangles: number;
  bounds: { min: Vec; max: Vec };
}
function number(s: string | undefined): number {
  if (
    s === undefined ||
    !s.trim() ||
    !/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(s)
  )
    bad("Invalid numeric geometry value.");
  const n = Number(s);
  if (!Number.isFinite(n) || Math.abs(n) > 1e9)
    bad("Geometry coordinate exceeds preview limits.");
  return n;
}
function integer(s: string | undefined): number {
  const n = number(s);
  if (!Number.isSafeInteger(n) || n < 0) bad("Invalid geometry index.");
  return n;
}
function transform(s: string | undefined): Mat {
  if (s === undefined) return ID;
  if (s.length > 512) bad("Invalid transform.");
  const m = s.trim().split(/\s+/).map(number);
  if (m.length !== 12) bad("A transform must contain 12 numbers.");
  return m;
}
function apply(p: Vec, m: Mat): Vec {
  return [
    p[0] * m[0]! + p[1] * m[3]! + p[2] * m[6]! + m[9]!,
    p[0] * m[1]! + p[1] * m[4]! + p[2] * m[7]! + m[10]!,
    p[0] * m[2]! + p[1] * m[5]! + p[2] * m[8]! + m[11]!,
  ];
}
function result(capacity = 4096): Preview {
  return {
    positions: new Float32Array(capacity * 9),
    origin: [0, 0, 0],
    objects: 0,
    triangles: 0,
    bounds: {
      min: [Infinity, Infinity, Infinity],
      max: [-Infinity, -Infinity, -Infinity],
    },
  };
}
function triangle(out: Preview, points: Vec[]) {
  if (out.triangles >= MAX_TRIANGLES) bad(TOO_MANY);
  let at = out.triangles * 9;
  if (at + 9 > out.positions.length) {
    const grown = new Float32Array(
      Math.min(out.positions.length * 2, MAX_TRIANGLES * 9),
    );
    grown.set(out.positions);
    out.positions = grown;
  }
  if (!out.triangles) out.origin = [...points[0]!] as Vec;
  for (const p of points)
    for (let k = 0; k < 3; k++) {
      const v = p[k]!;
      if (!Number.isFinite(v) || Math.abs(v) > 1e9)
        bad("Transformed geometry exceeds preview limits.");
      out.positions[at++] = v - out.origin[k]!;
      if (v < out.bounds.min[k]!) out.bounds.min[k] = v;
      if (v > out.bounds.max[k]!) out.bounds.max[k] = v;
    }
  out.triangles++;
}
function complete(out: Preview) {
  if (!out.triangles)
    bad(
      "No supported model geometry was found. G-code-only archives cannot be previewed.",
    );
  if (out.positions.length !== out.triangles * 9)
    out.positions = out.positions.slice(0, out.triangles * 9);
  return out;
}
/** "AGP1" read as a little-endian uint32. */
export const PREVIEW_MAGIC = 0x31504741;
/**
 * Binary preview body: magic, header byte length, JSON header padded with
 * spaces to a 4-byte boundary, then the float32 positions (little-endian).
 */
export function encodePreview(p: Preview): Uint8Array {
  let header = JSON.stringify({
    objects: p.objects,
    triangles: p.triangles,
    origin: p.origin,
    bounds: p.bounds,
  });
  header += " ".repeat((4 - ((8 + Buffer.byteLength(header)) % 4)) % 4);
  const headerBytes = new TextEncoder().encode(header);
  // A fresh, unpooled buffer so the worker can transfer it without copying.
  const out = new Uint8Array(8 + headerBytes.length + p.positions.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, PREVIEW_MAGIC, true);
  view.setUint32(4, headerBytes.length, true);
  out.set(headerBytes, 8);
  let at = 8 + headerBytes.length;
  for (let i = 0; i < p.positions.length; i++, at += 4)
    view.setFloat32(at, p.positions[i]!, true);
  return out;
}
/** Parse and encode in one step: what the bounded worker returns. */
export async function encodeModelPreview(
  path: string,
  format: "stl" | "3mf",
): Promise<Uint8Array> {
  return encodePreview(await parseModelPreview(path, format));
}
async function boundedFile(path: string) {
  const f = await openFile(path, "r");
  try {
    const s = await f.stat();
    if (s.size > MAX_BYTES)
      bad(
        "Model exceeds the 32 MiB preview input limit. Download the original instead.",
      );
    const b = Buffer.alloc(s.size);
    const { bytesRead } = await f.read(b, 0, b.length, 0);
    if (bytesRead !== b.length)
      bad("Model changed while reading. Retry preview.");
    return b;
  } finally {
    await f.close();
  }
}
function stl(b: Buffer): Preview {
  let out = result();
  out.objects = 1;
  if (b.length >= 84 && 84 + b.readUInt32LE(80) * 50 === b.length) {
    const count = b.readUInt32LE(80);
    if (count > MAX_TRIANGLES) bad(TOO_MANY);
    out = result(Math.max(count, 1));
    out.objects = 1;
    for (let i = 0; i < count; i++) {
      const pts: Vec[] = [];
      for (let j = 0; j < 3; j++) {
        const o = 84 + i * 50 + 12 + j * 12;
        pts.push([
          b.readFloatLE(o),
          b.readFloatLE(o + 4),
          b.readFloatLE(o + 8),
        ]);
      }
      triangle(out, pts);
    }
    return complete(out);
  }
  const text = b.toString("utf8");
  if (!/^\s*solid(?:\s|$)/i.test(text) || text.includes("\0"))
    bad("Malformed binary or ASCII STL.");
  const lines = text.trim().split(/\r?\n/);
  let state = 0,
    points: Vec[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (state === 0) {
      if (!/^solid(?:\s|$)/i.test(line)) bad("Malformed ASCII STL solid.");
      state = 1;
      continue;
    }
    if (state === 1 && /^endsolid(?:\s|$)/i.test(line)) {
      state = 0;
      continue;
    }
    if (state === 1) {
      if (!/^facet normal\s+/i.test(line)) bad("Malformed ASCII STL facet.");
      const n = line.split(/\s+/).slice(2);
      if (n.length !== 3) bad("Invalid STL normal.");
      n.forEach(number);
      state = 2;
    } else if (state === 2) {
      if (line !== "outer loop") bad("Malformed ASCII STL loop.");
      points = [];
      state = 3;
    } else if (state >= 3 && state <= 5) {
      const t = line.split(/\s+/);
      if (t[0] !== "vertex" || t.length !== 4)
        bad("Malformed ASCII STL vertex.");
      points.push(t.slice(1).map(number) as Vec);
      state++;
    } else if (state === 6) {
      if (line !== "endloop") bad("Malformed ASCII STL loop ending.");
      state = 7;
    } else if (state === 7) {
      if (line !== "endfacet") bad("Malformed ASCII STL facet ending.");
      triangle(out, points);
      state = 1;
    }
  }
  if (state !== 0) bad("Truncated ASCII STL.");
  return complete(out);
}
function pathName(name: string, base = ""): string {
  if (
    name.length > 512 ||
    /[\\\x00-\x1f?#%]/.test(name) ||
    /^[a-z]+:/i.test(name)
  )
    bad("Unsafe or external archive reference.");
  const parts = name.replace(/^\//, "").split("/");
  if (parts.some((p) => p === ".." || p === "." || p === ""))
    bad("Unsafe archive path.");
  return name.startsWith("/") ? parts.join("/") : base + parts.join("/");
}
async function archive(path: string): Promise<Map<string, Buffer>> {
  const statFile = await openFile(path, "r");
  try {
    if ((await statFile.stat()).size > 128 * 1024 * 1024)
      bad("Archive exceeds the 128 MiB preview input limit.");
  } finally {
    await statFile.close();
  }
  return new Promise((resolve, reject) =>
    yauzl.open(
      path,
      {
        lazyEntries: true,
        autoClose: true,
        validateEntrySizes: true,
        strictFileNames: true,
      },
      (err, zip) => {
        if (err || !zip)
          return reject(new ModelPreviewError("Malformed 3MF ZIP archive."));
        let entries = 0,
          total = 0,
          done = false;
        const files = new Map<string, Buffer>(),
          seen = new Set<string>();
        const fail = (e: unknown) => {
          if (done) return;
          done = true;
          zip.close();
          reject(
            e instanceof ModelPreviewError
              ? e
              : new ModelPreviewError("Malformed or unsafe 3MF archive."),
          );
        };
        zip.on("error", fail);
        zip.on("end", () => {
          if (!done) {
            done = true;
            resolve(files);
          }
        });
        zip.on("entry", (entry: yauzl.Entry) => {
          try {
            if (++entries > MAX_ENTRIES) bad("Archive exceeds 2,048 entries.");
            const name = entry.fileName;
            if (name.startsWith("/"))
              bad("Absolute archive entry path is not supported.");
            const dir = name.endsWith("/");
            pathName(dir ? name.slice(0, -1) : name);
            if (seen.has(name.toLowerCase())) bad("Duplicate archive entry.");
            seen.add(name.toLowerCase());
            if (entry.generalPurposeBitFlag & 1)
              bad("Encrypted archives cannot be previewed.");
            if (((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000)
              bad("Archive symbolic links are not supported.");
            // Never open G-code, thumbnails or metadata; only bounded model/relationship XML.
            if (dir || !(/\.model$/i.test(name) || /\.rels$/i.test(name))) {
              zip.readEntry();
              return;
            }
            if (
              entry.uncompressedSize > MAX_BYTES ||
              entry.uncompressedSize >
                Math.max(1024 * 1024, entry.compressedSize * 200)
            )
              bad("Archive geometry exceeds decompression limits.");
            zip.openReadStream(entry, (error, stream) => {
              if (error || !stream) return fail(error);
              const chunks: Buffer[] = [];
              let size = 0;
              stream.on("data", (chunk: Buffer) => {
                size += chunk.length;
                total += chunk.length;
                if (size > MAX_BYTES || total > 64 * 1024 * 1024) {
                  stream.destroy();
                  fail(
                    new ModelPreviewError(
                      "Archive geometry exceeds decompression limits.",
                    ),
                  );
                } else chunks.push(chunk);
              });
              stream.on("error", fail);
              stream.on("end", () => {
                if (done) return;
                files.set(name, Buffer.concat(chunks));
                zip.readEntry();
              });
            });
          } catch (e) {
            fail(e);
          }
        });
        zip.readEntry();
      },
    ),
  );
}
const CORE = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
const PROD = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06";
function attr(tag: SaxesTagNS, key: string, uri = ""): string | undefined {
  const a = Object.values(tag.attributes).find(
    (a) => a.local === key && a.uri === uri,
  );
  return a?.value;
}
function xml(
  bytes: Buffer,
  open: (tag: SaxesTagNS, parent: string) => void,
  close: (tag: SaxesTagNS) => void = () => {},
) {
  const parser = new SaxesParser({ xmlns: true });
  const stack: string[] = [];
  let nodes = 0;
  parser.on("doctype", () =>
    bad("XML document types and entities are forbidden."),
  );
  parser.on("error", () => bad("Malformed model XML."));
  parser.on("opentag", (tag) => {
    if (
      ++nodes > 3000000 ||
      stack.length >= 64 ||
      Object.keys(tag.attributes).length > 64
    )
      bad("Model XML exceeds complexity limits.");
    open(tag, stack.at(-1) ?? "");
    stack.push(tag.local);
  });
  parser.on("closetag", (tag) => {
    close(tag);
    stack.pop();
  });
  try {
    parser
      .write(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
      .close();
  } catch (e) {
    if (e instanceof ModelPreviewError) throw e;
    bad("Malformed model XML.");
  }
}
interface Ref {
  // Transform translations belong to the model containing this reference.
  referringUnit: number;
  path: string;
  id: number;
  matrix: Mat;
}
interface Obj {
  // Flat x,y,z triples and v1,v2,v3 index triples: nested arrays cost several
  // times more heap per triangle than the bounded worker can spare.
  vertices: number[];
  triangles: number[];
  components: Ref[];
}
interface Model {
  unit: number;
  objects: Map<number, Obj>;
  build: Ref[];
}
function model(bytes: Buffer, path: string): Model {
  const m: Model = { unit: 1, objects: new Map(), build: [] };
  let obj: Obj | undefined,
    root = false,
    vertices = 0,
    faces = 0;
  const ref = (tag: SaxesTagNS): Ref => {
    const p = attr(tag, "path", PROD);
    return {
      path:
        p === undefined
          ? path
          : pathName(p, path.slice(0, path.lastIndexOf("/") + 1)),
      id: integer(attr(tag, "objectid")),
      matrix: transform(attr(tag, "transform")),
      referringUnit: m.unit,
    };
  };
  xml(
    bytes,
    (tag, parent) => {
      if (!root) {
        if (tag.local !== "model" || tag.uri !== CORE)
          bad("Unsupported 3MF model namespace.");
        root = true;
        const units: Record<string, number> = {
          micron: 0.001,
          millimeter: 1,
          centimeter: 10,
          inch: 25.4,
          foot: 304.8,
          meter: 1000,
        };
        m.unit =
          units[attr(tag, "unit") ?? "millimeter"] ??
          bad("Unsupported model units.");
        const required = attr(tag, "requiredextensions");
        if (required && required.split(/\s+/).some((p) => tag.ns[p] !== PROD))
          bad("Model requires unsupported 3MF extensions.");
        return;
      }
      if (tag.uri !== CORE) return;
      if (tag.local === "object" && parent === "resources") {
        const id = integer(attr(tag, "id"));
        if (!id || m.objects.has(id) || m.objects.size >= 4096)
          bad("Invalid or excessive model objects.");
        obj = { vertices: [], triangles: [], components: [] };
        m.objects.set(id, obj);
      } else if (tag.local === "vertex" && parent === "vertices" && obj) {
        if (++vertices > MAX_VERTICES) bad("Too many model vertices.");
        obj.vertices.push(
          number(attr(tag, "x")),
          number(attr(tag, "y")),
          number(attr(tag, "z")),
        );
      } else if (tag.local === "triangle" && parent === "triangles" && obj) {
        if (++faces > MAX_TRIANGLES) bad(TOO_MANY);
        obj.triangles.push(
          integer(attr(tag, "v1")),
          integer(attr(tag, "v2")),
          integer(attr(tag, "v3")),
        );
      } else if (tag.local === "component" && parent === "components" && obj) {
        if (obj.components.length >= 4096) bad("Too many components.");
        obj.components.push(ref(tag));
      } else if (tag.local === "item" && parent === "build") {
        if (m.build.length >= 4096) bad("Too many build items.");
        m.build.push(ref(tag));
      }
    },
    (tag) => {
      if (tag.uri === CORE && tag.local === "object") obj = undefined;
    },
  );
  if (!root) bad("Empty model XML.");
  return m;
}
export async function parseModelPreview(
  path: string,
  format: "stl" | "3mf",
): Promise<Preview> {
  if (format === "stl") return stl(await boundedFile(path));
  const files = await archive(path);
  let root: string | undefined;
  const rels = files.get("_rels/.rels");
  if (rels)
    xml(rels, (tag) => {
      if (tag.local === "Relationship") {
        if (attr(tag, "TargetMode") === "External")
          bad("External archive relationships are forbidden.");
        const target = attr(tag, "Target");
        if (target) pathName(target);
        if (
          attr(tag, "Type") ===
          "http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"
        ) {
          if (root) bad("Multiple root models are unsupported.");
          root = pathName(target ?? "");
        }
      }
    });
  if (!root)
    root = files.has("3D/3dmodel.model") ? "3D/3dmodel.model" : undefined;
  if (!root)
    bad("No 3MF root model found. G-code-only archives cannot be previewed.");
  const models = new Map<string, Model>();
  const load = (p: string) => {
    if (!models.has(p)) {
      if (models.size >= 64) bad("Too many model parts.");
      const bytes = files.get(p);
      if (!bytes) bad("Referenced model part is missing.");
      models.set(p, model(bytes, p));
    }
    return models.get(p)!;
  };
  const out = result();
  let instances = 0;
  const visit = (
    r: Ref,
    chain: { matrix: Mat; unit: number }[],
    ancestors: Set<string>,
  ) => {
    if (++instances > 4096 || chain.length >= 32)
      bad("Component expansion exceeds preview limits.");
    const key = r.path + "#" + r.id;
    if (ancestors.has(key)) bad("Cyclic model components are forbidden.");
    const m = load(r.path),
      o = m.objects.get(r.id);
    if (!o) bad("Referenced model object is missing.");
    const next = new Set(ancestors);
    next.add(key);
    if (o.components.length && o.triangles.length)
      bad("Mixed mesh/component object is unsupported.");
    const transforms = [{ matrix: r.matrix, unit: r.referringUnit }, ...chain];
    if (o.components.length) {
      for (const c of o.components) visit(c, transforms, next);
    } else {
      if (!o.triangles.length) bad("Object has no triangle geometry.");
      out.objects++;
      const vertexCount = o.vertices.length / 3;
      for (let f = 0; f < o.triangles.length; f += 3) {
        const pts = [0, 1, 2].map((corner) => {
          const i = o.triangles[f + corner]!;
          if (i >= vertexCount) bad("Triangle references an invalid vertex.");
          let p: Vec = [
            o.vertices[i * 3]!,
            o.vertices[i * 3 + 1]!,
            o.vertices[i * 3 + 2]!,
          ];
          let coordinateUnit = m.unit;
          for (const tr of transforms) {
            // Convert child coordinates into the referring model before its
            // matrix adds translations in that model's units.
            p = p.map((v) => (v * coordinateUnit) / tr.unit) as Vec;
            p = apply(p, tr.matrix);
            coordinateUnit = tr.unit;
          }
          return p.map((v) => v * coordinateUnit) as Vec;
        });
        triangle(out, pts);
      }
    }
  };
  for (const r of load(root).build) visit(r, [], new Set());
  return complete(out);
}
