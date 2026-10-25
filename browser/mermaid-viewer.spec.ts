import { test, expect, type Page } from '@playwright/test';
import { startBundleFixture } from '../test/bundle-fixture.js';

// The real mermaid module comes from a CDN; a stub stands in so the test is
// offline and deterministic. It renders each block as a small 200×100 SVG,
// which is exactly the "too small to read" case the viewer exists for.
const MERMAID_STUB = `export default {
  initialize() {},
  async run({ nodes }) {
    for (const el of nodes) {
      el.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="100%" viewBox="0 0 200 100" style="max-width: 200px;"><rect width="200" height="100" fill="#ddd"/><text x="10" y="50">A --> B</text></svg>';
    }
  },
};`;

let f: Awaited<ReturnType<typeof startBundleFixture>>;

test.beforeAll(async () => {
  f = await startBundleFixture({ markdown: true });
  await f.publishFile('diagram.md', '# Diagram\n\n```mermaid\ngraph LR\n  A --> B\n```\n');
});
test.afterAll(async () => { await f?.close(); });
test.beforeEach(async ({ context }) => {
  await context.addCookies([{
    name: 'fixture_session', value: 'authenticated', url: f.base, httpOnly: true, sameSite: 'Lax' as const,
  }]);
  await context.route('https://cdn.jsdelivr.net/npm/mermaid@11/**', route =>
    route.fulfill({ contentType: 'text/javascript', body: MERMAID_STUB }));
});

const viewerSvg = (page: Page) => page.locator('dialog.diagram-viewer > .diagram-viewer-stage > svg');
const svgWidth = (page: Page) => viewerSvg(page).evaluate(el => Number(el.getAttribute('width')));
const svgOffset = (page: Page) => viewerSvg(page).evaluate(el => {
  const m = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec((el as SVGElement).style.transform);
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
});

test('clicking a mermaid diagram opens a fullscreen viewer with zoom and pan', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto(f.base + '/fixture/diagram.md');

  const block = page.locator('[data-rendered-body] pre.mermaid');
  await expect(block.locator('.diagram-expand')).toBeVisible();
  await block.locator('svg').click();

  const dialog = page.locator('dialog.diagram-viewer');
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box?.width).toBe(1200);
  expect(box?.height).toBe(800);

  // Opening fits the diagram to the screen, enlarging the tiny inline render.
  const fitWidth = await svgWidth(page);
  expect(fitWidth).toBeGreaterThan(1000);

  await dialog.getByRole('button', { name: 'Zoom in' }).click();
  expect(await svgWidth(page)).toBeCloseTo(fitWidth * 1.25, 0);
  await dialog.getByRole('button', { name: 'Zoom out' }).click();
  expect(await svgWidth(page)).toBeCloseTo(fitWidth, 0);

  await dialog.getByRole('button', { name: 'Actual size' }).click();
  expect(await svgWidth(page)).toBe(200);
  await expect(dialog.getByRole('button', { name: 'Actual size' })).toHaveText('100%');

  // Wheel zoom keeps the point under the cursor fixed.
  const stage = page.locator('.diagram-viewer-stage');
  const stageBox = (await stage.boundingBox())!;
  const before = (await svgOffset(page))!;
  await page.mouse.move(stageBox.x + stageBox.width / 2, stageBox.y + stageBox.height / 2);
  await page.mouse.wheel(0, -200);
  await expect.poll(() => svgWidth(page)).toBeGreaterThan(200);
  const zoomed = await svgWidth(page);
  const after = (await svgOffset(page))!;
  const cx = stageBox.width / 2;
  expect((cx - after.x) / zoomed).toBeCloseTo((cx - before.x) / 200, 3);

  // Dragging pans.
  await page.mouse.down();
  await page.mouse.move(stageBox.x + stageBox.width / 2 + 120, stageBox.y + stageBox.height / 2 + 40, { steps: 4 });
  await page.mouse.up();
  const panned = (await svgOffset(page))!;
  expect(panned.x - after.x).toBeCloseTo(120, 0);
  expect(panned.y - after.y).toBeCloseTo(40, 0);

  await dialog.getByRole('button', { name: 'Fit' }).click();
  expect(await svgWidth(page)).toBeCloseTo(fitWidth, 0);

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(viewerSvg(page)).toHaveCount(0);

  // The Expand button opens it too, and Close dismisses it.
  await block.locator('.diagram-expand').click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toBeHidden();
  expect(errors).toEqual([]);
});

test('the theme toggle re-render keeps diagrams expandable', async ({ page }) => {
  await page.goto(f.base + '/fixture/diagram.md');
  const block = page.locator('[data-rendered-body] pre.mermaid');
  await expect(block.locator('.diagram-expand')).toBeVisible();
  await page.locator('[data-theme-toggle]').click();
  await expect(block.locator('.diagram-expand')).toHaveCount(1);
  await block.locator('svg').click();
  await expect(page.locator('dialog.diagram-viewer')).toBeVisible();
});
