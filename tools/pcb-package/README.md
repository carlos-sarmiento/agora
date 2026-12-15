# agora-pcb-package

Packs a PCB assembly into one `.glb` that Agora's board viewer opens directly.
Upload the file to Agora like any other artifact; the viewer needs no change per
board or revision.

The output is a standard glTF 2.0 binary (meshopt-compressed), so any glTF
viewer shows the geometry. Agora also reads the `agora_pcb` manifest in the root
`extras`: boards, parts with their side, lift distances, enclosure layers, LED
light groups and per-net copper routing taken from the released Gerbers.

## Setup

Node 22+ and pnpm:

```sh
cd tools/pcb-package
pnpm install --frozen-lockfile
```

To build from a `.kicad_pcb` alone, `kicad-cli` (KiCad 8 or 9) must be on `PATH`,
or `KICAD_CLI` must name a wrapper, for example one that runs the
`kicad/kicad:9.0-full` image. kicad-cli resolves 3D models through the KiCad
path variables (`KICAD9_3DMODEL_DIR`, and `KICAD8_3DMODEL_DIR`, `KISYS3DMOD`
for older boards). The packer warns when parts end up without a body.

## Usage

One board, everything from KiCad:

    node pack.mjs --pcb Board.kicad_pcb -o board.glb [--title "Board rev B"]

One board from released fab outputs (no kicad-cli needed):

    node pack.mjs --pcb Board.kicad_pcb --model board.glb --gerbers Board-gerbers.zip -o out.glb

Several boards, enclosures, lift or LEDs:

    node pack.mjs spec.json -o assembly.glb

Paths in a spec resolve relative to the spec file. `--gerbers` takes a
directory or a `.zip`. Then publish the `.glb` with Agora's normal upload
workflow (`model/gltf-binary`, `kind: "auto"`).

## Spec

```json
{
  "title": "Valencia",
  "subtitle": "ARC 02 · C18 controller + S19 key panel",
  "boards": [
    {
      "id": "s19",
      "label": "Key panel",
      "short": "S19",
      "kicad_pcb": "S19/Valencia.kicad_pcb",
      "model": "work/s19/board.glb",
      "gerbers": "gerb/s19",
      "units": "auto",
      "lift": { "F": 0.11, "B": 0.13 },
      "view": { "studio": [0.14, 1, 0.64], "exploded": [0.17, 0.265, 1] },
      "enclosure": {
        "model": "work/s19/shell.glb",
        "label": "Rev H shield",
        "layers": [{ "name": "Fascia", "label": "Fascia", "delta": [0, 0.012, 0] }]
      },
      "lights": [
        { "label": "Amber LEDs", "color": "#ff6b05", "refs": ["D1", "D2"],
          "material": "mat_8", "diffuser": "Ice diffuser" }
      ]
    }
  ]
}
```

| Key                  | Meaning                                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `id`                 | Unique per file: lowercase letters, digits, `-`, `_`. Used in the viewer URL (`#board=s19`).                            |
| `kicad_pcb`          | Board file. Supplies the part list (reference, value, footprint, side) and, without `model`/`gerbers`, the exports.      |
| `model`              | Assembly GLB. KiCad's own export works as is; Blender re-exports work when part nodes keep the reference as their name. |
| `gerbers`            | Gerber + Excellon directory or zip with X2 net attributes (KiCad's default). Set `"routing": false` to skip routing.   |
| `units`              | `m`, `mm` or `auto` (default). KiCad exports metres; many CAD and Blender pipelines use millimetres.                  |
| `lift`               | How far top (F) and rear (B) parts move in lift/exploded views, as a fraction of the board's longest side. Optional.     |
| `spread`             | How far parts also fan out sideways when exploded, as a multiple of their distance from the board centre. Default 0.8; 0 lifts straight up. |
| `view`               | Optional camera directions for the studio and exploded views.                                                            |
| `enclosure.model`    | GLB of the enclosure, in the same coordinate frame as the board model.                                                   |
| `enclosure.layers`   | One entry per enclosure node to move when exploded: exact node `name`, `label`, `delta` in the enclosure's units.      |
| `lights[].refs`      | LED references. `material` limits the glow to the lens material; `diffuser` names an enclosure material that also glows. |

A layers file (`[{"name", "label", "delta"}]`) can be given as a path instead of
an inline list.

## What the packer checks

- Every part node is matched to a footprint by reference. A node named like a
  reference but spanning the whole board (Blender names the board after the
  project, which can collide with a capacitor such as `C18`) is treated as the
  PCB itself.
- Placed parts without a 3D body are listed, except mounting holes, test
  points, fiducials and logos (`H`, `MH`, `TP`, `FID`, `LOGO`, ...) and DNP parts.
- Gerber layers are found by their X2 file function first, then by name.
  Copper is split per net from `%TO.N`. Zone fills stay separate from tracks
  and pads, and nothing is synthesized.
- Gerbers plotted from an auxiliary origin are re-aligned to the board by the
  Edge.Cuts outline, and the shift is reported.

`node verify.mjs spec.json` re-packs in memory and rasterises each copper
layer twice in Chromium (per-net split and the unsplit Gerber) to prove they
are the same copper. Mismatch over 0.01% fails. It needs `playwright-core` and a
Chromium (`CHROMIUM=/path/to/chrome`).

## Format

Root `extras.agora_pcb`:

```
{ version: 1, generator, title, subtitle,
  boards: [{ id, label, short, units: "m", parts: [{ref, value, fp, side, x, y, rot, dnp?}],
             missing: [ref], lift?: {F, B}, spread?, view?: {studio?, exploded?},
             enclosure?: {label, layers: [{node, label, delta: [x, y, z] metres}]},
             lights?: [{label, color, refs, material?, diffuser?, on?}],
             routing?: {id, units: "mm", box, source, F, B, outline, edge, pth, npth, silkF, silkB, refs},
             routing_check?: {nets} }] }
```

The scene holds one node per board (`extras.pcb_board`) with an `assembly`
child (`pcb_part: "assembly"`) and an optional `enclosure` child. Part nodes
carry `extras.pcb_ref`. Routing layers are `[net, tracks+pads SVG, pours SVG]`
in Gerber millimetres, y up. Bump `FORMAT_VERSION` in both `pack.mjs` and
`viewer/board/main.js` when the format changes incompatibly.
