import { test, expect, type Page } from '@playwright/test';
import { startBundleFixture } from '../test/bundle-fixture.js';

const DOC = [
  '# Release plan',
  '',
  'We will store comments **next to the document** in git, with no database.',
  '',
  '1. Ship the *first* slice.',
  '2. Ship the second slice.',
  '',
  'Ship the second slice.',
  '',
].join('\n');

let f: Awaited<ReturnType<typeof startBundleFixture>>;
test.beforeAll(async () => {
  f = await startBundleFixture({ markdown: true });
  await f.publishFile('plan.md', DOC);
});
test.afterAll(async () => { await f?.close(); });

async function selectText(page: Page, selector: string, text: string, nth = 0) {
  await page.evaluate(({ selector, text, nth }) => {
    const root = document.querySelectorAll(selector)[nth]!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let all = '';
    const nodes: { node: Text; start: number }[] = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push({ node: n as Text, start: all.length }); all += n.nodeValue; }
    const at = all.indexOf(text);
    const end = at + text.length;
    const find = (pos: number) => { const hit = [...nodes].reverse().find((x) => x.start <= pos)!; return [hit.node, pos - hit.start] as const; };
    const range = document.createRange();
    range.setStart(...find(at));
    range.setEnd(...find(end));
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  }, { selector, text, nth });
}

async function openPanel(page: Page) {
  // comments.js opens the panel itself once threads load (remembered choice).
  await expect(page.locator('[data-comments-count]')).not.toHaveText('0');
  if (await page.locator('.comments-panel').isHidden()) await page.locator('[data-comments-toggle]').click();
  await expect(page.locator('.comments-panel')).toBeVisible();
}

test('comment on a selection, see it highlighted, reply and resolve', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(f.base + '/fixture/plan.md');
  await expect(page.locator('[data-comments-toggle] [data-comments-count]')).toHaveText('0');

  // Selection across bold text maps to the Markdown source.
  await selectText(page, '[data-rendered-body] p', 'next to the document in git');
  const add = page.locator('button.comment-add');
  await expect(add).toBeVisible();
  await add.click();
  const panel = page.locator('.comments-panel');
  await expect(panel).toBeVisible();
  await expect(panel.locator('.comment-draft-quote')).toHaveText('next to the document in git');
  await panel.locator('.comment-draft textarea').fill('Should this live under .comments/ instead?');
  await panel.locator('.comment-draft button[type=submit]').click();

  const thread = panel.locator('.comment-thread');
  await expect(thread).toHaveCount(1);
  await expect(thread.locator('.comment-quote-text')).toHaveText('next to the document** in git');
  await expect(thread.locator('.comment-where')).toHaveText('Line 3');
  await expect(page.locator('[data-comments-count]')).toHaveText('1');
  await expect(page.locator('mark.comment-mark')).not.toHaveCount(0);
  expect((await page.locator('mark.comment-mark').allTextContents()).join('')).toBe('next to the document in git');

  // The second of two identical list/paragraph texts is anchored to its own line.
  await selectText(page, '[data-rendered-body] > p', 'Ship the second slice.', 1);
  await add.click();
  await panel.locator('.comment-draft textarea').fill('Duplicate of item 2?');
  await panel.locator('.comment-draft button[type=submit]').click();
  await expect(panel.locator('.comment-thread')).toHaveCount(2);
  await expect(panel.locator('.comment-thread').nth(1).locator('.comment-where')).toHaveText('Line 8');

  // Reply and resolve the first thread.
  const first = panel.locator('.comment-thread').first();
  await first.locator('textarea').fill('Yes, moved it.');
  await first.locator('button[type=submit]').click();
  await expect(first.locator('.comment-message')).toHaveCount(2);
  await first.locator('.comment-resolve').click();
  await expect(panel.locator('details.comment-section summary')).toHaveText('Resolved (1)');
  await expect(page.locator('[data-comments-count]')).toHaveText('1');
  expect((await page.locator('mark.comment-mark').allTextContents()).join('')).toBe('Ship the second slice');
  await page.screenshot({ path: 'test-results/comments-panel.png' });
});

test('threads follow edits and become outdated when their text is removed', async ({ page }) => {
  const before = (await f.store.listThreads('fixture', 'plan.md')).find((t) => t.status === 'open')!;
  const snap = await f.store.snapshot('fixture', 'plan.md');
  await f.store.publish({
    project: 'fixture', name: 'plan.md', content: Buffer.alloc(0), overwrite: true, expected_revision: snap.revision, ttl_days: 7,
    edits: [{ old_text: '# Release plan', new_text: '# Release plan\n\nA new intro.\n' }],
  }, 'synthetic-fixture');
  await page.goto(f.base + '/fixture/plan.md');
  const panel = page.locator('.comments-panel');
  await openPanel(page);
  const card = panel.locator('[data-thread-id="' + before.id + '"]');
  await expect(card.locator('.comment-where')).toHaveText('Line 11');
  expect((await page.locator('mark.comment-mark').allTextContents()).join('')).toBe('Ship the second slice');

  const snap2 = await f.store.snapshot('fixture', 'plan.md');
  await f.store.publish({
    project: 'fixture', name: 'plan.md', content: Buffer.alloc(0), overwrite: true, expected_revision: snap2.revision, ttl_days: 7,
    // Remove both copies: with one copy left the thread would rightly move there.
    edits: [
      { old_text: '2. Ship the second slice.', new_text: '2. Ship it all.' },
      { old_text: '\nShip the second slice.\n', new_text: '\nDone.\n' },
    ],
  }, 'synthetic-fixture');
  const after = (await f.store.listThreads('fixture', 'plan.md')).find((t) => t.id === before.id)!;
  expect(after.outdated, JSON.stringify(after.anchor)).toBe(true);
  await page.reload();
  await openPanel(page);
  await expect(panel.locator('.comment-section-title').filter({ hasText: 'Outdated' })).toHaveText('Outdated (1)');
  await expect(panel.locator('[data-thread-id="' + before.id + '"] .comment-where')).toHaveText('Text was changed or removed');
  await expect(page.locator('mark.comment-mark')).toHaveCount(0);
});


const LEAD = 'The quick brown fox jumps over the lazy dog then ';
const TRICKY = [
  '# Examples',
  '',
  'Read the sample first.',
  '',
  '~~~markdown',
  'Link: [x](sample)',
  '~~~',
  '',
  LEAD + 'target and ' + LEAD + 'target end.',
  '',
].join('\n');

test('selections in a fenced example and on a repeated phrase stay where the reader put them', async ({ page }) => {
  await f.publishFile('tricky.md', TRICKY);
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(f.base + '/fixture/tricky.md');
  const panel = page.locator('.comments-panel');
  const add = page.locator('button.comment-add');

  // "sample" in the fence is visible code, not the prose word.
  await selectText(page, '[data-rendered-body] > pre', 'sample');
  await add.click();
  await panel.locator('.comment-draft textarea').fill('Use a real URL here.');
  await panel.locator('.comment-draft button[type=submit]').click();
  await expect(panel.locator('.comment-thread')).toHaveCount(1);

  // The second "target" after an identical lead-in.
  await page.evaluate(() => {
    // Narrow the selection to the final "target" only.
    const p = document.querySelectorAll('[data-rendered-body] > p')[1]!;
    const node = p.firstChild as Text;
    const at = node.nodeValue!.lastIndexOf('target');
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + 'target'.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await add.click();
  await panel.locator('.comment-draft textarea').fill('Second target.');
  await panel.locator('.comment-draft button[type=submit]').click();
  await expect(panel.locator('.comment-thread')).toHaveCount(2);

  // Stored source offsets.
  const threads = await f.store.listThreads('fixture', 'tricky.md');
  const fence = threads.find((t) => t.first.body.startsWith('Use a real'))!;
  const target = threads.find((t) => t.first.body === 'Second target.')!;
  expect(fence.anchor).toMatchObject({ quote: 'sample', start_line: 6 });
  expect(target.anchor).toMatchObject({ quote: 'target', start_line: 9, plain_occurrence: 1 });

  // Highlights after reload sit in the fence and on the second "target".
  await page.reload();
  await openPanel(page);
  const marks = page.locator('mark.comment-mark');
  await expect(marks).toHaveCount(2);
  const placed = await page.evaluate(() => [...document.querySelectorAll('mark.comment-mark')].map((m) => {
    const block = m.closest('[data-rendered-body] > *')!;
    const range = document.createRange();
    range.setStart(block, 0);
    range.setEnd(m, 0);
    return { tag: block.tagName, text: m.textContent, before: range.toString().length, id: m.getAttribute('data-thread') };
  }));
  const inFence = placed.find((p) => p.id === fence.id)!;
  expect(inFence).toMatchObject({ tag: 'PRE', text: 'sample' });
  const onTarget = placed.find((p) => p.id === target.id)!;
  expect(onTarget).toMatchObject({ tag: 'P', text: 'target' });
  expect(onTarget.before).toBe(TRICKY.split('\n')[8]!.lastIndexOf('target'));
});

test('a long thread lists only its ends until the reader asks for the rest', async ({ page }) => {
  await f.publishFile('long.md', '# Long\n\nA paragraph to discuss.\n');
  const t = await f.store.addThread({ project: 'fixture', name: 'long.md', body: 'Opening note.' }, 'human:alex (Alex)');
  for (let i = 1; i <= 4; i++) await f.store.replyThread('fixture', 'long.md', t.id, 'Reply ' + i, 'helper');
  await page.goto(f.base + '/fixture/long.md');
  await openPanel(page);
  const card = page.locator('[data-thread-id="' + t.id + '"]');
  await expect(card.locator('.comment-body')).toHaveText(['Opening note.', 'Reply 4']);
  await card.locator('.comment-more').click();
  await expect(card.locator('.comment-body')).toHaveText(['Opening note.', 'Reply 1', 'Reply 2', 'Reply 3', 'Reply 4']);
});

test('a comment on the second of two identical loose-list items highlights that item after reload', async ({ page }) => {
  await f.publishFile('loose.md', ['# List', '', '- ' + LEAD + 'target', '', '- ' + LEAD + 'target', ''].join('\n'));
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(f.base + '/fixture/loose.md');
  await page.evaluate(() => {
    const li = document.querySelectorAll('[data-rendered-body] > ul li')[1]!;
    const walker = document.createTreeWalker(li, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode() as Text;
    while (node && !node.nodeValue!.includes('target')) node = walker.nextNode() as Text;
    const at = node.nodeValue!.lastIndexOf('target');
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + 'target'.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await page.locator('button.comment-add').click();
  const panel = page.locator('.comments-panel');
  await panel.locator('.comment-draft textarea').fill('Second item.');
  await panel.locator('.comment-draft button[type=submit]').click();
  await expect(panel.locator('.comment-thread')).toHaveCount(1);
  const [thread] = await f.store.listThreads('fixture', 'loose.md');
  expect(thread!.anchor).toMatchObject({ quote: 'target', start_line: 5, plain_occurrence: 1 });

  await page.reload();
  await openPanel(page);
  await expect(page.locator('mark.comment-mark')).toHaveCount(1);
  const item = await page.evaluate(() => {
    const mark = document.querySelector('mark.comment-mark')!;
    return [...document.querySelectorAll('[data-rendered-body] > ul li')].indexOf(mark.closest('li')!);
  });
  expect(item).toBe(1);
});

async function selectWord(page: Page, selector: string, word: string, last = false) {
  await page.evaluate(({ selector, word, last }) => {
    const root = document.querySelector(selector)!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let hit: { node: Text; at: number } | null = null;
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      const at = last ? n.nodeValue!.lastIndexOf(word) : n.nodeValue!.indexOf(word);
      if (at >= 0) { hit = { node: n, at }; if (!last) break; }
    }
    const range = document.createRange();
    range.setStart(hit!.node, hit!.at);
    range.setEnd(hit!.node, hit!.at + word.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  }, { selector, word, last });
}

test('a word in a table cell can be commented on and stays highlighted after reload', async ({ page }) => {
  await f.publishFile('table.md', ['# Table', '', '| Name | Owner |', '| --- | --- |', '| Storage | Alex |', '| Viewer | Helper |', ''].join('\n'));
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(f.base + '/fixture/table.md');
  await expect(page.locator('[data-rendered-body] > .table-scroll > table')).toHaveCount(1);
  await selectWord(page, '[data-rendered-body] table tbody tr:nth-child(2) td:nth-child(2)', 'Helper');
  await page.locator('button.comment-add').click();
  const panel = page.locator('.comments-panel');
  await panel.locator('.comment-draft textarea').fill('Is Helper the owner?');
  await panel.locator('.comment-draft button[type=submit]').click();
  await expect(panel.locator('.comment-thread')).toHaveCount(1);
  const [thread] = await f.store.listThreads('fixture', 'table.md');
  expect(thread!.anchor).toMatchObject({ quote: 'Helper', start_line: 6 });

  await page.reload();
  await openPanel(page);
  const mark = page.locator('mark.comment-mark');
  await expect(mark).toHaveText('Helper');
  expect(await mark.evaluate((m) => m.closest('td')?.textContent?.trim())).toBe('Helper');
});

test('a short word near the end of a long fenced block can be commented on', async ({ page }) => {
  const lines = Array.from({ length: 1200 }, (_, i) => 'line ' + i + ' alpha beta gamma delta');
  const doc = ['# Big', '', '~~~text', ...lines, 'final omega here', '~~~', ''].join('\n');
  await f.publishFile('big.md', doc);
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(f.base + '/fixture/big.md');
  await selectWord(page, '[data-rendered-body] > pre', 'omega');
  await page.locator('button.comment-add').click();
  const panel = page.locator('.comments-panel');
  await panel.locator('.comment-draft textarea').fill('Rename this.');
  const response = page.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/comments\/fixture\/big\.md$/.test(r.url()));
  await panel.locator('.comment-draft button[type=submit]').click();
  const res = await response;
  expect(res.status()).toBe(201);
  const sent = JSON.parse(res.request().postData()!).selection;
  expect(sent.before.length).toBeLessThanOrEqual(256);
  expect(sent.before_offset).toBeGreaterThan(20_000);
  await expect(panel.locator('.comment-thread')).toHaveCount(1);
  const [thread] = await f.store.listThreads('fixture', 'big.md');
  expect(thread!.anchor).toMatchObject({ quote: 'omega', start_line: 1204 });

  // A repeated word late in the block still lands on the selected copy.
  await selectWord(page, '[data-rendered-body] > pre', 'delta', true);
  await page.locator('button.comment-add').click();
  await panel.locator('.comment-draft textarea').fill('Last delta.');
  await panel.locator('.comment-draft button[type=submit]').click();
  await expect(panel.locator('.comment-thread')).toHaveCount(2);
  const delta = (await f.store.listThreads('fixture', 'big.md')).find((t) => t.first.body === 'Last delta.')!;
  expect(delta.anchor).toMatchObject({ quote: 'delta', start_line: 1203 });
});
