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

test('tables wrap independently and scroll without widening the page', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto(f.base + '/fixture/layout.md');
  const regions = page.locator('.table-scroll');
  const buttons = page.locator('.table-controls button');
  await expect(buttons).toHaveCount(2);
  await expect(buttons.first()).toHaveText('Wrapping: On');
  const tableBox = (await regions.first().boundingBox())!;
  const controlBox = (await buttons.first().boundingBox())!;
  expect(controlBox.y).toBeGreaterThanOrEqual(tableBox.y + tableBox.height);
  expect(controlBox.height).toBeLessThan(26);
  const first = regions.first();
  const before = (await first.boundingBox())!.height;
  expect(await first.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await buttons.first().click();
  await expect(buttons.first()).toHaveAttribute('aria-pressed', 'false');
  await expect(buttons.first()).toHaveText('Wrapping: Off');
  await expect(buttons.nth(1)).toHaveAttribute('aria-pressed', 'true');
  expect(await first.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  expect((await first.boundingBox())!.height).toBeLessThan(before);
  await first.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => first.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  await buttons.first().click();
  await expect(buttons.first()).toHaveText('Wrapping: On');
  expect(await first.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});
