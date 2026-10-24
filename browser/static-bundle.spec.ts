import { ZipFile } from 'yazl';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { test, expect } from '@playwright/test';
import { symlink, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { startBundleFixture } from '../test/bundle-fixture.js';

let f: Awaited<ReturnType<typeof startBundleFixture>>;
const html = `<!doctype html><html><head><meta charset="utf-8">
<link rel="icon" href="assets/logo.svg"><link rel="stylesheet" href="assets/site.css">
<script src="classic.js" defer></script><script type="module" src="main.mjs"></script>
</head><body><h1>Static bundle</h1><p id="classic">pending</p><p id="module">pending</p>
<p id="data">pending</p><p id="xhr">pending</p><p id="worker">pending</p>
<p id="wasm">pending</p><p id="font">pending</p>
<img id="logo" src="assets/logo.svg" srcset="assets/logo.svg 1x, assets/logo.svg 2x">
<a id="nested" href="nested?via=link">Nested page</a>
<iframe src="nested/"></iframe><audio id="media" preload="metadata" src="assets/tone.wav"></audio>
</body></html>`;

test.beforeAll(async () => {
  f = await startBundleFixture({ staticServing: true });
  await f.publish({
    ...f.files,
    'index.html': Buffer.from(html),
    'classic.js': Buffer.from(`document.getElementById('classic').textContent = new URL(document.currentScript.src).pathname;`),
    'main.mjs': Buffer.from(`
      const { answer } = await import('./helper.mjs');
      document.getElementById('module').textContent = answer + ' ' + import.meta.url;
      const data = await fetch(new URL('./data.json', import.meta.url));
      document.getElementById('data').textContent = (await data.json()).message + ' ' + data.url;
      const xhr = new XMLHttpRequest(); xhr.open('GET', './data.json');
      xhr.onload = () => document.getElementById('xhr').textContent = JSON.parse(xhr.responseText).value; xhr.send();
      const worker = new Worker(new URL('./worker.js', import.meta.url), {type: 'module'});
      worker.onmessage = e => { document.getElementById('worker').textContent = e.data; worker.terminate(); };
      await WebAssembly.compileStreaming(fetch('./empty.wasm'));
      document.getElementById('wasm').textContent = 'compiled';
      await document.fonts.load('16px Fixture'); document.getElementById('font').textContent = 'loaded';
    `),
    'helper.mjs': Buffer.from('export const answer = 42;'),
    'worker.js': Buffer.from(`import {answer} from './helper.mjs'; postMessage('worker ' + answer);`),
    'empty.wasm': Buffer.from('0061736d01000000', 'hex'),
    'empty.txt': Buffer.alloc(0),
    'nested/index.html': Buffer.from('<!doctype html><link rel="stylesheet" href="../assets/color.css"><p id="data">Nested page</p><a href="../">Home</a>'),
    'nested/space #%.html': Buffer.from('<p>Encoded member</p>'),
  }, 'site');
});
test.afterAll(async () => { await f?.close(); });
test.beforeEach(async ({ context }) => {
  // Real cookies with HttpOnly and SameSite, separately scoped to both hosts.
  await context.addCookies([f.base, f.staticBase].map(url => ({
    name: 'fixture_session', value: 'authenticated', url, httpOnly: true, sameSite: 'Lax' as const,
  })));
});

test('native scripts, modules, dynamic imports, fetch, XHR, workers, WASM, CSS, fonts, images and media', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  const before = await f.snapshot();
  const response = await page.goto(f.base + '/fixture/site/');
  expect(page.url()).toBe(f.staticBase + '/fixture/site/');
  expect(response?.headers()['content-security-policy']).toContain('allow-same-origin');
  await expect(page.locator('#classic')).toHaveText('/fixture/site/classic.js');
  await expect(page.locator('#module')).toHaveText('42 ' + f.staticBase + '/fixture/site/main.mjs');
  await expect(page.locator('#data')).toHaveText('JSON fetch worked ' + f.staticBase + '/fixture/site/data.json');
  await expect(page.locator('#xhr')).toHaveText('42');
  await expect(page.locator('#worker')).toHaveText('worker 42');
  await expect(page.locator('#wasm')).toHaveText('compiled');
  await expect(page.locator('#font')).toHaveText('loaded');
  await expect(page.locator('#data')).toHaveCSS('color', 'rgb(10, 20, 30)');
  await expect(page.locator('#data')).toHaveCSS('background-image', `url("${f.staticBase}/fixture/site/assets/logo.svg")`);
  expect(await page.locator('#logo').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(16);
  await expect.poll(() => page.locator('#media').evaluate((el: HTMLMediaElement) => el.readyState)).toBeGreaterThanOrEqual(1);
  await expect(page.frameLocator('iframe').locator('#data')).toHaveText('Nested page');
  const after = await f.snapshot();
  expect(after.head).toBe(before.head);
  expect(after.hashes).toEqual(before.hashes);
  expect(await page.evaluate(async () => (await fetch('/fixture/site/data.json')).status)).toBe(200);
  expect(await page.evaluate(async () => (await fetch('/assets/site.css')).status)).toBe(404);
  expect(errors).toEqual([]);
});

test('directory indexes, relative navigation, encoded names and query strings', async ({ page }) => {
  await page.goto(f.base + '/fixture/site?start=1');
  expect(page.url()).toBe(f.staticBase + '/fixture/site/?start=1');
  await page.locator('#nested').click();
  expect(page.url()).toBe(f.staticBase + '/fixture/site/nested/?via=link');
  await expect(page.locator('#data')).toHaveCSS('color', 'rgb(10, 20, 30)');
  await page.getByText('Home', { exact: true }).click();
  await expect(page.locator('h1')).toHaveText('Static bundle');
  await page.goto(f.base + '/fixture/site/nested/' + encodeURIComponent('space #%.html'));
  await expect(page.locator('p')).toHaveText('Encoded member');
});

test('original bytes, MIME types, HEAD, ranges, missing paths and no directory listings', async ({ request }) => {
  const headers = { Cookie: 'fixture_session=authenticated' };
  const get = (path: string) => request.get(f.staticBase + '/fixture/site/' + path, { headers });
  expect(await (await get('')).text()).toBe(html);
  expect(await (await get('index.html?raw=1')).text()).toBe(html);
  for (const [path, mime] of [['main.mjs', 'text/javascript'], ['assets/site.css', 'text/css'],
    ['assets/logo.svg', 'image/svg+xml'], ['assets/font.woff2', 'font/woff2'], ['empty.wasm', 'application/wasm']]) {
    const r = await get(path!);
    expect(r.status()).toBe(200);
    expect(r.headers()['content-type']).toContain(mime);
    expect(r.headers()['x-content-type-options']).toBe('nosniff');
  }
  const head = await request.head(f.staticBase + '/fixture/site/index.html', { headers });
  expect(head.status()).toBe(200);
  expect(head.headers()['content-length']).toBe(String(Buffer.byteLength(html)));
  expect((await head.body()).length).toBe(0);
  for (const [range, expected] of [['bytes=0-3', 'RIFF'], ['bytes=-4', '\0\0\0\0']]) {
    const r = await request.get(f.staticBase + '/fixture/site/assets/tone.wav', { headers: { ...headers, Range: range! } });
    expect(r.status()).toBe(206);
    expect(await r.text()).toBe(expected);
  }
  const invalid = await request.get(f.staticBase + '/fixture/site/assets/tone.wav', { headers: { ...headers, Range: 'bytes=99999-' } });
  expect(invalid.status()).toBe(416);
  expect((await get('empty.txt')).status()).toBe(200);
  for (const path of ['missing.js', 'assets/', 'nested/missing/', '%00.html'])
    expect((await get(path)).status()).toBe(404);
});

test('authentication and library isolation hold for fetch, frames, storage and direct endpoints', async ({ page, request, browser }) => {
  const anonymous = await browser.newContext();
  const anonymousPage = await anonymous.newPage();
  expect((await anonymousPage.goto(f.staticBase + '/fixture/site/'))?.status()).toBe(401);
  expect((await anonymousPage.goto(f.base + '/fixture/site/'))?.status()).toBe(401);
  await anonymous.close();
  const headers = { Cookie: 'fixture_session=authenticated' };
  for (const path of ['/library', '/api/organization', '/mcp', '/upload', '/assets/library.js', '/healthz']) {
    expect((await request.get(f.staticBase + path, { headers })).status()).toBe(404);
    expect((await request.post(f.staticBase + path, { headers, data: '{}' })).status()).toBe(404);
  }
  expect((await request.post(f.staticBase + '/fixture/site/', { headers, data: 'bad' })).status()).toBe(404);
  // Exercise the application guard with authenticated cookies even where a
  // browser's SameSite cookie policy would independently block credentials.
  const rejected = await request.post(f.base + '/api/organization', {
    headers: { ...headers, Origin: f.staticBase, 'Content-Type': 'text/plain' },
    data: JSON.stringify({action: 'create_folder', project: 'fixture', folder: 'cross-origin'}),
  });
  expect(rejected.status()).toBe(403);
  const library = await request.get(f.base + '/library', { headers: { ...headers, Origin: f.staticBase } });
  expect(library.status()).toBe(200);
  expect(library.headers()['access-control-allow-origin']).toBeUndefined();
  await page.goto(f.base + '/library');
  await page.evaluate(() => localStorage.setItem('library-secret', 'private'));
  const before = await f.snapshot();
  await page.goto(f.staticBase + '/fixture/site/');
  const result = await page.evaluate(async (library) => {
    const read = await fetch(library + '/library', {credentials: 'include'}).then(() => 'readable', () => 'blocked');
    const write = await fetch(library + '/api/organization', {method: 'POST', credentials: 'include',
      headers: {'Content-Type': 'text/plain'}, body: JSON.stringify({action: 'create_folder', project: 'fixture', folder: 'bad'})})
      .then(() => 'readable', () => 'blocked');
    const frame = document.createElement('iframe'); frame.src = library + '/library';
    const frameAccess = await new Promise<string>(resolve => {
      frame.onload = () => { try { void frame.contentWindow!.document.body; resolve('readable'); } catch { resolve('blocked'); } };
      document.body.append(frame);
    });
    localStorage.setItem('static-test', 'works');
    return {read, write, frameAccess, secret: localStorage.getItem('library-secret'), storage: localStorage.getItem('static-test')};
  }, f.base);
  expect(result).toEqual({read: 'blocked', write: 'blocked', frameAccess: 'blocked', secret: null, storage: 'works'});
  expect((await f.snapshot()).organization).toBe(before.organization);
});

test('files cannot escape the bundle through encoded traversal or symlinks', async ({ request }) => {
  const headers = { Cookie: 'fixture_session=authenticated' };
  await writeFile(join(f.repoDir, 'secret.txt'), 'PRIVATE');
  await symlink(join(f.repoDir, 'secret.txt'), join(f.repoDir, 'fixture/site/leak.txt'));
  await mkdir(join(f.repoDir, 'outside'));
  await writeFile(join(f.repoDir, 'outside/index.html'), 'PRIVATE');
  await symlink(join(f.repoDir, 'outside'), join(f.repoDir, 'fixture/site/escape'));
  for (const path of ['leak.txt', 'escape/', 'escape/index.html', '..%2f..%2fsecret.txt', '..%5c..%5csecret.txt']) {
    const r = await request.get(f.staticBase + '/fixture/site/' + path, { headers });
    expect(r.status()).toBe(404);
    expect(await r.text()).not.toContain('PRIVATE');
  }
});

test('overwrites are visible to browser reloads without generated views', async ({ page }) => {
  await f.publish({'index.html': Buffer.from('<script src="v.js"></script>'), 'v.js': Buffer.from('document.title="generation one"')}, 'replace');
  await page.goto(f.base + '/fixture/replace/');
  await expect(page).toHaveTitle('generation one');
  await f.publish({'index.html': Buffer.from('<script src="v.js"></script>'), 'v.js': Buffer.from('document.title="generation two"')}, 'replace', true);
  await page.reload();
  await expect(page).toHaveTitle('generation two');
});


test('uploaded ZIP published through MCP runs as a native site beyond embedding limits', async ({ request, page }) => {
  const archive = new ZipFile();
  archive.addBuffer(Buffer.from('<script type="module" src="app.mjs"></script><p id="result">pending</p>'), 'index.html');
  archive.addBuffer(Buffer.from(`const r = await fetch('./large.txt'); document.getElementById('result').textContent = (await r.text()).length;`), 'app.mjs');
  archive.addBuffer(Buffer.alloc(3 * 1024 * 1024, 'a'), 'large.txt');
  archive.end();
  const parts: Buffer[] = [];
  for await (const part of archive.outputStream) parts.push(Buffer.from(part));
  const auth = { Authorization: 'Bearer ' + f.agentToken };
  const upload = await request.post(f.inner + '/upload', { headers: auth, data: Buffer.concat(parts) });
  expect(upload.status()).toBe(200);
  const { handle } = await upload.json();
  expect(handle).toBeTruthy();
  const client = new Client({ name: 'synthetic-browser-test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(f.inner + '/mcp'), { requestInit: { headers: auth } }));
    const result = await client.callTool({ name: 'publish_artifact', arguments: {
      project: 'fixture', name: 'uploaded', description: 'Synthetic static site', upload_handle: handle, kind: 'static_site', base_path: '/fixture/uploaded/',
    } });
    expect(result.isError).not.toBe(true);
    const blocks = result.content as { type: string; text?: string }[];
    const published = JSON.parse(blocks.find(b => b.type === 'text')!.text!);
    expect(published.kind).toBe('static_site');
    expect(published.base_path).toBe('/fixture/uploaded/');
    expect(published.site_url).toBe(f.staticBase + '/fixture/uploaded/');
    await page.goto(published.url);
    await expect(page.locator('#result')).toHaveText(String(3 * 1024 * 1024));
    expect(new URL(page.url()).origin).toBe(f.staticBase);
  } finally { await client.close(); }
});
