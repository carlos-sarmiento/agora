import { test, expect } from '@playwright/test';
import { startBundleFixture } from '../test/bundle-fixture.js';

// The synthetic fixture proxy plays the forward-auth gateway: it keeps Host and inserts a
// verified human identity for one login session.
let f: Awaited<ReturnType<typeof startBundleFixture>>;
test.beforeAll(async () => { f = await startBundleFixture(); });
test.afterAll(async () => { await f?.close(); });
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ name: 'fixture_session', value: 'authenticated', url: f.base }]);
});

function writes(requests: { path: string; method: string; status: number }[], since: number) {
  return requests.slice(since).filter((r) => r.path.startsWith('/api/'))
    .map((r) => `${r.method} ${r.path} ${r.status}`);
}

test('library writes fetch a fresh CSRF token before each save', async ({ page }) => {
  await page.goto(f.base + '/library?project=fixture');
  for (const folder of ['rooms', 'garden']) {
    const since = (await f.snapshot()).requests.length;
    await page.getByRole('button', { name: 'New folder' }).click();
    await page.getByLabel('Folder').fill(folder);
    await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Save' }).click()]);
    await expect(page.locator('.library-folders')).toContainText(folder);
    expect(writes((await f.snapshot()).requests, since)).toEqual(['GET /api/csrf 200', 'POST /api/organization 200']);
  }
  expect(JSON.parse((await f.snapshot()).organization!).folders).toEqual(expect.arrayContaining([
    { project: 'fixture', folder: 'rooms' }, { project: 'fixture', folder: 'garden' },
  ]));
});

test('a failed write is reported and never retried automatically', async ({ page }) => {
  await page.goto(f.base + '/library?project=fixture');
  const before = await f.snapshot();
  await page.getByRole('button', { name: 'New folder' }).click();
  await page.getByLabel('Folder').fill('bad//name');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#organize-error')).not.toBeEmpty();
  await page.waitForTimeout(500);
  const after = await f.snapshot();
  expect(writes(after.requests, before.requests.length)).toEqual(['GET /api/csrf 200', 'POST /api/organization 400']);
  expect(after.organization).toBe(before.organization);
  expect(after.head).toBe(before.head);
});
