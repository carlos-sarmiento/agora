import { it, expect } from 'vitest';
import { startBundleFixture } from './bundle-fixture.js';

it('protected sites fail explicitly without a content hostname and leave uploads reusable', async () => {
  const f = await startBundleFixture();
  try {
    const headers = { Authorization: 'Bearer ' + f.agentToken };
    const upload = await fetch(f.inner + '/upload', { method: 'POST', headers, body: 'staged bytes' });
    const { handle } = await upload.json() as { handle: string };
    const r = await fetch(f.inner + '/mcp', {
      method: 'POST',
      headers: { ...headers, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'publish_artifact', arguments: { project: 'fixture', name: 'new-site', kind: 'static_site',
          base_path: '/fixture/new-site/', upload_handle: handle, description: 'Synthetic site' },
      } }),
    });
    const result = await r.json() as { result: { content: { text: string }[] } };
    const failure = JSON.parse(result.result.content[0]!.text);
    expect(failure.error).toBe('bad_request');
    expect(failure.message).toContain('sites_public_origin');
    expect(failure.message).toContain('reusable');
    const retry = await fetch(f.inner + '/mcp', {
      method: 'POST',
      headers: { ...headers, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
        name: 'publish_artifact', arguments: { project: 'fixture', name: 'reused.txt', kind: 'auto',
          upload_handle: handle, description: 'Reused upload' },
      } }),
    });
    const retryResult = await retry.json() as { result: { content: { text: string }[] } };
    expect(JSON.parse(retryResult.result.content[0]!.text).kind).toBe('file');
    const page = await fetch(f.base + '/fixture/report/');
    expect(page.status).toBe(503);
    expect(await page.text()).toContain('sites_public_origin');
  } finally { await f.close(); }
});
