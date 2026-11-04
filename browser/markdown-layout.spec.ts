import { test, expect } from '@playwright/test';
import { startBundleFixture } from '../test/bundle-fixture.js';

let f: Awaited<ReturnType<typeof startBundleFixture>>;
test.beforeAll(async () => {
  f = await startBundleFixture({ markdown: true });
  const table = '| Name | Details |\n| --- | --- |\n| Example | ' + 'Long table value '.repeat(30) + ' |\n';
  await f.publishFile('layout.md', '# Layout\n\n' + table + '\nSecond table\n\n' + table);
});
test.afterAll(async () => { await f?.close(); });
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ name: 'fixture_session', value: 'authenticated', url: f.base }]);
});

test('reading widths cycle, persist, and fit mobile screens', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(f.base + '/fixture/layout.md');
  const main = page.locator('main.markdown');
  const button = page.locator('button[data-reading-width]');
  for (const [label, width] of [['Narrow', 850], ['Wide', 1275], ['Full', 1600]] as const) {
    await expect(button).toHaveText('Width: ' + label);
    expect((await main.boundingBox())!.width).toBe(width);
    await button.click();
  }
  await button.click();
  await page.reload();
  await expect(button).toHaveText('Width: Wide');
  await page.setViewportSize({ width: 375, height: 812 });
  for (let i = 0; i < 3; i++) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
    await button.click();
  }
});

test('tables wrap independently and scroll without widening the page', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto(f.base + '/fixture/layout.md');
  const regions = page.locator('.table-scroll');
  const buttons = page.getByRole('button', { name: 'Wrap values' });
  await expect(buttons).toHaveCount(2);
  const first = regions.first();
  const before = (await first.boundingBox())!.height;
  expect(await first.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await buttons.first().click();
  await expect(buttons.first()).toHaveAttribute('aria-pressed', 'false');
  await expect(buttons.nth(1)).toHaveAttribute('aria-pressed', 'true');
  expect(await first.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  expect((await first.boundingBox())!.height).toBeLessThan(before);
  await first.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => first.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  await buttons.first().click();
  expect(await first.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});
