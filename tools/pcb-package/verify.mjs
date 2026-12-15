#!/usr/bin/env node
// Proves the per-net copper split draws exactly the copper of the unsplit Gerber layer: the spec is packed
// in memory, both versions are rasterised in Chromium and compared pixel by pixel.
//   CHROMIUM=/path/to/chrome node verify.mjs spec.json
import {readFileSync} from 'node:fs';
import {resolve, dirname} from 'node:path';
import {chromium} from 'playwright-core';
import {pack} from './pack.mjs';
const spec = process.argv[2];
if (!spec) { console.error('usage: node verify.mjs spec.json'); process.exit(2); }
const verify = {};
const s = JSON.parse(readFileSync(spec, 'utf8'));
const {manifest} = await pack(s, {base: dirname(resolve(spec)), compress: false, log: () => {}, warn: () => {},
  onRouting: (id, v) => { verify[id] = v; }});
const browser = await chromium.launch({executablePath: process.env.CHROMIUM || undefined});
const page = await browser.newPage();
let worst = 0;
for (const b of manifest.boards) {
  if (!b.routing) continue;
  for (const side of ['F', 'B']) {
    const split = b.routing[side].map(([, t, p]) => t + p).join(''), full = verify[b.id]['full' + side];
    const res = await page.evaluate(async ([box, a, c]) => {
      const W = 2400, H = Math.round(W * box[3] / box[2]);
      const draw = async body => {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + box.join(' ') + '" width="' + W + '" height="' + H + '" fill="black" stroke="black" fill-rule="evenodd" stroke-linecap="round" stroke-linejoin="round" stroke-width="0">' + body + '</svg>';
        const img = new Image(); img.src = URL.createObjectURL(new Blob([svg], {type: 'image/svg+xml'})); await img.decode();
        const cv = new OffscreenCanvas(W, H), x = cv.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, W, H); x.drawImage(img, 0, 0);
        return x.getImageData(0, 0, W, H).data;
      };
      const A = await draw(a), B = await draw(c); let on = 0, diff = 0;
      for (let i = 0; i < A.length; i += 4) { const pa = A[i] < 128, pb = B[i] < 128; if (pa) on++; if (pa !== pb) diff++; }
      return {copperPx: on, diffPx: diff};
    }, [b.routing.box, split, full]);
    const pct = 100 * res.diffPx / Math.max(1, res.copperPx); worst = Math.max(worst, pct);
    console.log(b.id, side + '.Cu', 'copper px', res.copperPx, 'mismatch', pct.toFixed(4) + '%');
  }
}
await browser.close();
if (worst > 0.01) { console.error('per-net split differs from the Gerber by more than 0.01%'); process.exit(1); }
