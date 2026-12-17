// Bundles viewer/board (three.js + the board viewer) into public/board-viewer.js.
// Run by `pnpm run build`, before the browser suite, and in the Docker build stage.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
const root = new URL('../', import.meta.url).pathname;
await build({
  entryPoints: [root + 'viewer/board/main.js'],
  outfile: root + 'public/board-viewer.js',
  bundle: true,
  format: 'esm',
  minify: true,
  target: ['es2022'],
  legalComments: 'none',
  banner: { js: '/*! three.js ' + JSON.parse(readFileSync(root + 'node_modules/three/package.json', 'utf8')).version + ', MIT License, Copyright 2010-2026 three.js authors */' },
  logLevel: 'warning',
});
