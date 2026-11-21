import { test, expect } from '@playwright/test';
import { startBundleFixture } from '../test/bundle-fixture.js';

// A single-file HTML artifact opened through its library URL lands on the
// sites origin, where its scripts get working, persistent localStorage.
let f: Awaited<ReturnType<typeof startBundleFixture>>;
const planner = `<!doctype html><meta charset="utf-8"><title>Synthetic planner</title>
<p id="count">pending</p><p id="library">pending</p>
<script>
try {
  const n = Number(localStorage.getItem('visits') || '0') + 1;
  localStorage.setItem('visits', String(n));
  document.getElementById('count').textContent = 'visits ' + n;
} catch (e) { document.getElementById('count').textContent = 'storage failed: ' + e.name; }
fetch('/library', {credentials: 'include'}).then(r => document.getElementById('library').textContent = 'library ' + r.status)
  .catch(() => document.getElementById('library').textContent = 'library blocked');
</script>`;

test.beforeAll(async () => {
  f = await startBundleFixture({ staticServing: true });
  await f.publishFile('planner.html', planner);
});
test.afterAll(async () => { await f?.close(); });
test.beforeEach(async ({ context }) => {
  await context.addCookies([f.base, f.staticBase].map(url => ({
    name: 'fixture_session', value: 'authenticated', url, httpOnly: true, sameSite: 'Lax' as const,
  })));
});

test('library URL redirects to the sites origin and localStorage persists across reloads', async ({ page }) => {
  await page.goto(f.base + '/fixture/planner.html');
  expect(page.url()).toBe(f.staticBase + '/fixture/planner.html');
  await expect(page.locator('#count')).toHaveText('visits 1');
  // The sites origin has no library to reach.
  await expect(page.locator('#library')).toHaveText('library 404');
  await page.reload();
  await expect(page.locator('#count')).toHaveText('visits 2');
});

test('?raw=1 on the library origin stays sandboxed without storage', async ({ page }) => {
  await page.goto(f.base + '/fixture/planner.html?raw=1');
  expect(page.url()).toBe(f.base + '/fixture/planner.html?raw=1');
  await expect(page.locator('#count')).toHaveText('storage failed: SecurityError');
});
