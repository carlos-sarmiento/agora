import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeHarness, type Harness } from './harness.js';
import { writeRenderCache } from '../src/render.js';
import { Knowledge, extract } from '../src/knowledge.js';
import {
  organize,
  organizeSchema,
  registerKnowledgeTools,
} from '../src/knowledge-tools.js';
import { DEFAULT_ALLOWED_EXTENSIONS } from '../src/names.js';
import type { Config } from '../src/config.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildApp } from '../src/server.js';
import { Staging } from '../src/staging.js';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';

let h: Harness, k: Knowledge, config: Config;
beforeEach(async () => {
  h = await makeHarness({ remote: 'none' });
  config = {
    public_origin: 'http://localhost:8700',
    port: 8700,
    data_dir: h.root,
    content_expiration_enabled: false,
    default_ttl: 7 * 86_400_000,
    max_ttl: 30 * 86_400_000,
    staging_claim: 30 * 60_000,
    max_upload_mb: 32,
    allowed_extensions: [...DEFAULT_ALLOWED_EXTENSIONS],
    git: { remote: '', branch: 'master', ssh_key_path: '' },
    agents: [{ name: 'test', token: 'a-test-token-12345678' }],
  };
  k = new Knowledge(h.store, config);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await k.close();
  await h.cleanup();
});
async function publish(name: string, text: string, project = 'home') {
  return h.store.publish(
    {
      project,
      name,
      content: Buffer.from(text),
      description: 'Reference document',
      ttl_days: 7,
    },
    'test',
  );
}

describe('knowledge documents', () => {
  it('rejects stale and ambiguous edits without writing partial changes', async () => {
    await publish('dogs.md', 'Luna weighs 12 kg.\nLuna is happy.');
    const read = await k.read('home/dogs.md');
    await expect(
      h.store.publish(
        {
          project: 'home',
          name: 'dogs.md',
          content: Buffer.alloc(0),
          overwrite: true,
          expected_revision: read.revision,
          edits: [
            { old_text: '12 kg', new_text: '13 kg' },
            { old_text: 'Luna', new_text: 'Dog' },
          ],
          ttl_days: 7,
        },
        'test',
      ),
    ).rejects.toThrow('exactly once');
    expect((await k.read('home/dogs.md')).content).toContain('12 kg');
    const args = {
      project: 'home',
      name: 'dogs.md',
      content: Buffer.alloc(0),
      overwrite: true,
      expected_revision: read.revision,
      edits: [{ old_text: '12 kg', new_text: '13 kg' }],
      ttl_days: 7,
    };
    const results = await Promise.allSettled([
      h.store.publish(args, 'one'),
      h.store.publish(args, 'two'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await k.read('home/dogs.md')).content).toContain('13 kg');
  });
  it('moves nested folders across projects with stable IDs and URLs and restart persistence', async () => {
    await publish('layout.md', 'Kitchen downstairs');
    await organize(
      k,
      organizeSchema.parse({
        action: 'move_document',
        id: 'home/layout.md',
        project: 'home',
        folder: 'rooms/kitchen',
        name: 'floor-plan.md',
      }),
      'test',
    );
    await organize(
      k,
      organizeSchema.parse({
        action: 'move_folder',
        source_project: 'home',
        source_folder: 'rooms',
        project: 'house',
        folder: 'plans',
      }),
      'test',
    );
    const entries = await k.entries();
    expect(entries[0]).toMatchObject({
      id: 'home/layout.md',
      project: 'house',
      folder: 'plans/kitchen',
      name: 'floor-plan.md',
      url: 'http://localhost:8700/home/layout.md',
    });
    await h.gitops.recover();
    await h.store.rebuildIndex();
    expect((await k.entries())[0]).toEqual(entries[0]);
    expect((await k.browse('house', 'plans')).items).toContainEqual({
      type: 'folder',
      path: 'house/plans/kitchen',
    });
  });
  it('rejects collisions and traversal; folder creation is idempotent', async () => {
    await publish('one.md', 'One');
    await publish('two.md', 'Two');
    await expect(
      organize(
        k,
        organizeSchema.parse({
          action: 'move_document',
          id: 'home/one.md',
          project: 'home',
          folder: '',
          name: 'two.md',
        }),
        'test',
      ),
    ).rejects.toThrow('already');
    expect(
      organizeSchema.safeParse({
        action: 'create_folder',
        project: 'home',
        folder: '../outside',
      }).success,
    ).toBe(false);
    const args = organizeSchema.parse({
      action: 'create_folder',
      project: 'home',
      folder: 'rooms',
    });
    await organize(k, args, 'test');
    await organize(k, args, 'test');
    expect((await h.store.organization()).folders).toHaveLength(1);
  });
  it('rolls back folder placement and document bytes together on commit failure', async () => {
    const before = await h.store.organization();
    const commit = vi
      .spyOn(h.gitops, 'commit')
      .mockRejectedValueOnce(new Error('disk failure'));
    await expect(
      h.store.publish(
        {
          project: 'home',
          name: 'new.md',
          content: Buffer.from('New reference'),
          description: 'Reference',
          location: { project: 'home', folder: 'rooms', name: 'new.md' },
          ttl_days: 7,
        },
        'test',
      ),
    ).rejects.toThrow('publish failed');
    commit.mockRestore();
    expect(h.store.get('home', 'new.md')).toBeUndefined();
    expect(await h.store.organization()).toEqual(before);
    await h.gitops.recover();
    await h.store.rebuildIndex();
    expect(h.store.list()).toHaveLength(0);
  });
  it('searches document contents, scopes results, and removes deleted text', async () => {
    await publish('floor.md', 'The conservatory faces east.');
    await publish('garden.md', 'The conservatory has orchids.', 'garden');
    expect(
      (await k.search('conservatory', 'home')).results.map((e) => e.id),
    ).toEqual(['home/floor.md']);
    const read = await k.read('home/floor.md');
    await h.store.publish(
      {
        project: 'home',
        name: 'floor.md',
        content: Buffer.from('Kitchen faces west.'),
        description: 'Updated',
        ttl_days: 7,
        overwrite: true,
        expected_revision: read.revision,
      },
      'test',
    );
    expect((await k.search('conservatory', 'home')).results).toHaveLength(0);
    expect((await k.search('Kitchen', 'home')).results).toHaveLength(1);
    await h.store.remove('home', 'floor.md', 'test');
    expect((await k.search('Kitchen', 'home')).results).toHaveLength(0);
  });
  it('extracts readable HTML without script/style noise and reports scanned PDFs', async () => {
    expect(
      (
        await extract(
          Buffer.from(
            '<h1>House</h1><script>noise</script><style>noise</style><p>Four rooms &amp; a garden</p>',
          ),
          'report.html',
        )
      ).text,
    ).toContain('Four rooms & a garden');
    expect(
      (await extract(Buffer.from('<script>noise</script>'), 'report.html'))
        .text,
    ).not.toContain('noise');
    const pdf = Buffer.from(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length 45>>stream\nBT /F1 12 Tf 10 100 Td (House layout) Tj ET\nendstream\nendobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF',
    );
    const result = await extract(pdf, 'layout.pdf');
    expect(result.pages?.[0]).toContain('House layout');
  });
  it('retrieves semantic matches and falls back to keyword results on provider failure', async () => {
    config.embeddings = {
      base_url: 'https://example.test/v1',
      model: 'qwen',
      api_key: 'test',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }),
            { headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    await publish('home.md', 'A conservatory with orchids');
    await k.refresh();
    await k.waitForEmbeddings();
    const result = await k.search('glass garden room');
    expect(result.semantic).toBe('ready');
    expect(result.results[0]?.id).toBe('home/home.md');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 503 })),
    );
    const fallback = await k.search('orchids');
    expect(fallback.semantic).toBe('unavailable');
    expect(fallback.results[0]?.id).toBe('home/home.md');
  });
  it('exposes the complete agent workflow over MCP', async () => {
    const server = new McpServer({ name: 'test', version: '1' });
    registerKnowledgeTools(server, k, 'test');
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const created = await client.callTool({
        name: 'write_document',
        arguments: {
          project: 'home',
          folder: 'pets',
          name: 'dogs.md',
          description: 'Dogs',
          markdown: 'Luna weighs 12 kg.',
        },
      });
      expect(created.isError).not.toBe(true);
      const read = await client.callTool({
        name: 'read_document',
        arguments: { id: 'home/dogs.md' },
      });
      const parsed = JSON.parse((read.content as { text: string }[])[0]!.text);
      const edited = await client.callTool({
        name: 'edit_document',
        arguments: {
          id: parsed.id,
          expected_revision: parsed.revision,
          edits: [{ old_text: '12 kg', new_text: '13 kg' }],
        },
      });
      expect(edited.isError).not.toBe(true);
      expect((await k.browse('home', 'pets')).total).toBe(1);
      const second = await client.callTool({
        name: 'write_document',
        arguments: {
          project: 'home',
          folder: 'archive',
          name: 'dogs.md',
          description: 'Earlier notes',
          markdown: 'Earlier dog notes.',
        },
      });
      expect(second.isError).not.toBe(true);
      const duplicate = await client.callTool({
        name: 'write_document',
        arguments: {
          project: 'home',
          folder: 'pets',
          name: 'dogs.md',
          description: 'Duplicate',
          markdown: 'Do not overwrite.',
        },
      });
      expect(duplicate.isError).toBe(true);
      expect((await k.browse('home', 'archive')).total).toBe(1);
      expect((await k.read('home/dogs.md')).content).toContain('13 kg');
    } finally {
      await client.close();
      await server.close();
    }
  });
});

it('requires a trusted forward-auth gateway human and same-origin writes while retaining bearer access', async () => {
  config.browser = { issuer: 'https://id.example.test', trusted_proxy_ips: ['127.0.0.1'], allowed_groups: ['admins'] };
  const human = {
    'remote-kind': 'human',
    'remote-issuer': 'https://id.example.test',
    'remote-user': '00000000-0000-4000-8000-000000000001',
    'remote-session': 'synthetic-session',
    'remote-groups': 'admins,editors',
    'remote-name': 'Jos%C3%A9%20Q.',
    'remote-email': 'unverified@example.test',
  };
  const staging = new Staging({
    stagingDir: h.root + '/staging',
    claimMs: 30 * 60_000,
  });
  const built = buildApp({
    config,
    store: h.store,
    gitops: h.gitops,
    staging,
    repoDir: h.repoDir,
    version: 'test',
    now: h.now,
  });
  const server = serve({
    fetch: built.app.fetch,
    hostname: '127.0.0.1',
    port: 0,
  });
  await new Promise<void>((r) => server.on('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.public_origin = base;
  try {
    await publish('test.md', 'Hello');
    await writeRenderCache(h.cacheDir, 'home', 'test.md', { bodyHtml: '<p>Hello</p>', toc: null });
    await publish('report.html', '<h1>Interactive</h1>');
    expect((await fetch(base + '/home/test.md')).status).toBe(401);
    expect(
      (
        await fetch(base + '/home/test.md', {
          headers: { authorization: 'Bearer wrong' },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(base + '/home/test.md', {
          headers: { authorization: 'Bearer a-test-token-12345678' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(base + '/library', {
          headers: human,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(base + '/home/report.html', {
          headers: human,
        })
      ).headers.get('content-security-policy'),
    ).toContain('sandbox');
    const viewer = await fetch(base + '/home/test.md', {
      headers: human,
    });
    expect(viewer.headers.get('content-security-policy')).toBeNull();
    expect(await viewer.text()).toContain('/assets/site.css');
    const body = JSON.stringify({
      action: 'create_folder',
      project: 'home',
      folder: 'rooms',
    });
    expect(
      (
        await fetch(base + '/api/organization', {
          method: 'POST',
          headers: {
            ...human,
            'content-type': 'application/json',
            origin: 'https://evil.test',
          },
          body,
        })
      ).status,
    ).toBe(403);
    const { csrf_token } = (await (
      await fetch(base + '/api/csrf', { headers: human })
    ).json()) as { csrf_token: string };
    expect(
      (
        await fetch(base + '/api/organization', {
          method: 'POST',
          headers: {
            ...human,
            'content-type': 'application/json',
            origin: base,
          },
          body,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(base + '/api/organization', {
          method: 'POST',
          headers: {
            ...human,
            'content-type': 'application/json',
            origin: base,
            'x-csrf-token': csrf_token,
          },
          body,
        })
      ).status,
    ).toBe(200);
    expect(
      execFileSync('git', ['-C', h.repoDir, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).trim(),
    ).toBe('organize: by human:00000000-0000-4000-8000-000000000001 (José Q.)');
    expect(
      (
        await fetch(base + '/api/organization', {
          method: 'POST',
          headers: { ...human, 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'cross-site', 'x-csrf-token': csrf_token },
          body: JSON.stringify({ action: 'create_folder', project: 'home', folder: 'other' }),
        })
      ).status,
    ).toBe(403);
    config.browser.trusted_proxy_ips = ['192.0.2.1'];
    expect(
      (
        await fetch(base + '/library', {
          headers: {
            ...human,
            'x-forwarded-for': '127.0.0.1',
          },
        })
      ).status,
    ).toBe(401);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
    await built.knowledge.close();
  }
});
