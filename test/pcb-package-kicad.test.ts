import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { arcExtent, readBoard } from "../tools/pcb-package/lib/kicad.mjs";

function board(outline: string) {
  const dir = mkdtempSync(join(tmpdir(), "agora-kicad-"));
  const file = join(dir, "round.kicad_pcb");
  writeFileSync(file, `(kicad_pcb (version 20240108) (generator "pcbnew")
  ${outline}
  (footprint "Package:U" (layer "F.Cu") (at 100 100)
    (property "Reference" "U1" (at 0 0 0) (layer "F.SilkS"))
    (property "Value" "MCU" (at 0 0 0) (layer "F.Fab"))))`);
  return readBoard(file);
}

it("bounds a round KiCad outline by its radius, so a centred part stays centred", () => {
  const { parts, edge } = board('(gr_circle (center 100 100) (end 110 100) (stroke (width 0.1) (type default)) (layer "Edge.Cuts"))');
  expect(edge).toEqual([90, 90, 110, 110]);
  const [x0, y0, x1, y1] = edge!;
  expect(parts[0]).toMatchObject({ ref: "U1", x: (x0 + x1) / 2, y: (y0 + y1) / 2 });
});

it("includes arc extremes inside the sweep, not just the three defining points", () => {
  // A half circle bulging upwards (KiCad y down): start and end on the x axis, mid at the top.
  const { edge } = board(`(gr_arc (start 90 100) (mid 100 90) (end 110 100) (layer "Edge.Cuts"))
  (gr_line (start 90 100) (end 110 100) (layer "Edge.Cuts"))`);
  expect(edge).toEqual([90, 90, 110, 100]);
  // The same arc swept the other way covers the lower half instead.
  const low = arcExtent([90, 100], [100, 110], [110, 100]).map((p) => p.map((n) => Math.round(n * 1e6) / 1e6));
  expect(Math.max(...low.map((p) => p[1]!))).toBe(110);
  expect(Math.min(...low.map((p) => p[1]!))).toBe(100);
});
