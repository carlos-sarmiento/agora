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

test('reading width dropdown supports every size, persists, and fits mobile screens', async ({ page }) => {
  await page.setViewportSize({ width: 2560, height: 900 });
  await page.goto(f.base + '/fixture/layout.md');
  const main = page.locator('main.markdown');
  const select = page.getByRole('combobox', { name: 'Reading width' });
  await expect(select).toHaveValue('narrow');
  for (const [value, width] of [['full', 2560], ['double', 1700], ['narrow', 850], ['extra-wide', 2125], ['wide', 1275]] as const) {
    await select.selectOption(value);
    expect((await main.boundingBox())!.width).toBe(width);
  }
  await page.reload();
  await expect(select).toHaveValue('wide');
  await page.setViewportSize({ width: 375, height: 812 });
  for (const value of ['narrow', 'wide', 'double', 'extra-wide', 'full']) {
    await select.selectOption(value);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  }
});

test('top-bar wrapping control updates all tables without widening the page', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto(f.base + '/fixture/layout.md');
  const regions = page.locator('.table-scroll');
  const button = page.locator('.topbar [data-table-wrap]');
  await expect(button).toHaveCount(1);
  await expect(page.locator('.table-controls, .table-view')).toHaveCount(0);
  await expect(button).toHaveText('Table Wrapping: On');
  const first = regions.first();
  const before = (await first.boundingBox())!.height;
  expect(await first.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await expect(button).toHaveText('Table Wrapping: Off');
  for (const region of await regions.all()) {
    await expect(region.locator('td').first()).toHaveCSS('white-space', 'nowrap');
    expect(await region.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  }
  expect(await first.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  expect((await first.boundingBox())!.height).toBeLessThan(before);
  await first.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => first.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  await button.click();
  await expect(button).toHaveText('Table Wrapping: On');
  for (const region of await regions.all()) {
    await expect(region.locator('td').first()).toHaveCSS('white-space', 'normal');
  }
  expect(await first.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});
