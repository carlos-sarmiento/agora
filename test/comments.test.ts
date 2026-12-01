// Document comments: git-backed threads, re-anchoring through edits, the
// browser routes (human + CSRF only) and the MCP tools.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { request as httpRequest, type OutgoingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { makeHarness, type Harness } from './harness.js';
import { buildApp, type BuiltApp } from '../src/server.js';
import { Staging } from '../src/staging.js';
import { Store } from '../src/store.js';
import { DEFAULT_ALLOWED_EXTENSIONS } from '../src/names.js';
import type { Config } from '../src/config.js';
import { Knowledge } from '../src/knowledge.js';
import { registerKnowledgeTools } from '../src/knowledge-tools.js';
import { createRenderer, writeRenderCache } from '../src/render.js';

const DOC = ['# Plan', '', 'We will use **SQLite** for storage.', '', 'Ship the first slice.', ''].join('\n');

function baseConfig(h: Harness): Config {
  return {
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
}

function tracked(h: Harness, path: string): string[] {
  return execFileSync('git', ['-C', h.repoDir, 'ls-files', '--', path], { encoding: 'utf8' }).split('\n').filter(Boolean);
}

function dirty(h: Harness): string {
  return execFileSync('git', ['-C', h.repoDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
}

let h: Harness;
beforeEach(async () => {
  h = await makeHarness({ remote: 'none' });
  await h.store.publish({ project: 'home', name: 'plan.md', content: Buffer.from(DOC), description: 'Plan', ttl_days: 7 }, 'test');
});
afterEach(async () => {
  await h.cleanup();
});

describe('comment store', () => {
  it('commits each thread change as one git commit with no stray files', async () => {
    const t = await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Why SQLite?', quote: { text: 'SQLite' } }, 'human:alex (Alex)');
    expect(h.lastCommitMessage()).toBe('comment: home/plan.md by human:alex (Alex)');
    expect(tracked(h, '.comments/home/plan.md').sort()).toEqual(['.comments/home/plan.md/' + t.id + '.json', '.comments/home/plan.md/' + t.id + '/0000.json']);
    expect(t.anchor).toMatchObject({ quote: 'SQLite', start_line: 3, end_line: 3 });

    await h.store.replyThread('home', 'plan.md', t.id, 'It is already used elsewhere.', 'helper');
    expect(h.lastCommitMessage()).toBe('comment reply: home/plan.md by helper');
    const resolved = await h.store.setThreadStatus('home', 'plan.md', t.id, 'resolved', 'helper');
    expect(resolved).toMatchObject({ status: 'resolved', resolved_by: 'helper' });
    expect(h.lastCommitMessage()).toBe('comment resolve: home/plan.md by helper');
    const reopened = await h.store.setThreadStatus('home', 'plan.md', t.id, 'open', 'human:alex');
    expect(reopened).toMatchObject({ status: 'open', resolved_by: null, resolved_at: null });
    expect(dirty(h)).toBe('');

    const [listed] = await h.store.listThreads('home', 'plan.md');
    expect(listed).toMatchObject({ message_count: 2, first: { body: 'Why SQLite?' }, latest: { body: 'It is already used elsewhere.' } });
    // One record per thread plus one file per message, each added in its own commit.
    expect(tracked(h, '.comments/home/plan.md').sort()).toEqual([
      '.comments/home/plan.md/' + t.id + '.json',
      '.comments/home/plan.md/' + t.id + '/0000.json',
      '.comments/home/plan.md/' + t.id + '/0001.json',
    ]);
    const page = await h.store.threadMessages('home', 'plan.md', t.id, 0, 10);
    expect(page.messages.map((m) => m.body)).toEqual(['Why SQLite?', 'It is already used elsewhere.']);
  });

  it('accepts whole-document comments and rejects bad input without writing', async () => {
    const doc = await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Looks good overall' }, 'human:alex');
    expect(doc.anchor).toBeNull();
    const before = h.repoRev();
    await expect(h.store.addThread({ project: 'home', name: 'plan.md', body: '   ' }, 'x')).rejects.toThrow(/must not be empty/);
    await expect(h.store.addThread({ project: 'home', name: 'plan.md', body: 'x', quote: { text: 'absent' } }, 'x')).rejects.toThrow(/does not appear/);
    await expect(h.store.addThread({ project: 'home', name: 'missing.md', body: 'x' }, 'x')).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.store.replyThread('home', 'plan.md', '../escape', 'x', 'x')).rejects.toMatchObject({ code: 'not_found' });
    await h.store.publish({ project: 'home', name: 'note.txt', content: Buffer.from('plain'), description: 'Note', ttl_days: 7 }, 'test');
    const afterNote = h.repoRev();
    expect(afterNote).not.toBe(before);
    await expect(h.store.addThread({ project: 'home', name: 'note.txt', body: 'x' }, 'x')).rejects.toThrow(/Markdown documents only/);
    expect(h.repoRev()).toBe(afterNote);
  });

  it('moves threads with document edits in the same commit and marks lost quotes outdated', async () => {
    const sqlite = await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Why?', quote: { text: 'SQLite' } }, 'alex');
    const slice = await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Which slice?', quote: { text: 'Ship the first slice.' } }, 'alex');
    const commitsBefore = Number(execFileSync('git', ['-C', h.repoDir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }));

    const snap = await h.store.snapshot('home', 'plan.md');
    await h.store.publish({
      project: 'home', name: 'plan.md', content: Buffer.alloc(0), overwrite: true, expected_revision: snap.revision, ttl_days: 7,
      edits: [
        { old_text: '# Plan', new_text: '# Plan\n\nIntro paragraph.\n' },
        { old_text: 'Ship the first slice.', new_text: 'Ship everything at once.' },
      ],
    }, 'helper');
    expect(Number(execFileSync('git', ['-C', h.repoDir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }))).toBe(commitsBefore + 1);
    expect(execFileSync('git', ['-C', h.repoDir, 'show', '--name-only', '--pretty=', 'HEAD'], { encoding: 'utf8' })).toContain('.comments/home/plan.md/');
    expect(dirty(h)).toBe('');

    const threads = await h.store.listThreads('home', 'plan.md');
    const moved = threads.find((t) => t.id === sqlite.id)!;
    expect(moved).toMatchObject({ outdated: false, anchor: { quote: 'SQLite', start_line: 6 } });
    const lost = threads.find((t) => t.id === slice.id)!;
    expect(lost.outdated).toBe(true);
    expect(lost.anchor!.quote).toBe('Ship the first slice.');
  });

  it('keeps threads when an edit does not touch any anchor (no rewrite)', async () => {
    const t = await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Why?', quote: { text: 'SQLite' } }, 'alex');
    const snap = await h.store.snapshot('home', 'plan.md');
    await h.store.publish({
      project: 'home', name: 'plan.md', content: Buffer.alloc(0), overwrite: true, expected_revision: snap.revision, ttl_days: 7,
      edits: [{ old_text: 'Ship the first slice.', new_text: 'Ship the first slice soon.' }],
    }, 'helper');
    expect(execFileSync('git', ['-C', h.repoDir, 'show', '--name-only', '--pretty=', 'HEAD'], { encoding: 'utf8' })).not.toContain('.comments/');
    expect((await h.store.listThreads('home', 'plan.md'))[0]).toMatchObject({ id: t.id, outdated: false });
  });

  it('deletes threads with the document, and drops them when the name is reused for another kind', async () => {
    await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Why?', quote: { text: 'SQLite' } }, 'alex');
    await h.store.remove('home', 'plan.md', 'test');
    expect(tracked(h, '.comments')).toEqual([]);
    expect(existsSync(join(h.repoDir, '.comments/home/plan.md'))).toBe(false);
    expect(dirty(h)).toBe('');

    await h.store.publish({ project: 'home', name: 'plan.md', content: Buffer.from(DOC), description: 'Plan again', ttl_days: 7 }, 'test');
    expect(await h.store.listThreads('home', 'plan.md')).toEqual([]);
  });

  it('removes threads of expired documents in the sweep commit', async () => {
    const sweepStore = h.store as unknown as { contentExpirationEnabled: boolean };
    expect(sweepStore.contentExpirationEnabled).toBe(true);
    await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Why?' }, 'alex');
    h.advance(8 * 86_400_000);
    expect(await h.store.sweep()).toBe(1);
    expect(tracked(h, '.comments')).toEqual([]);
    expect(dirty(h)).toBe('');
  });

  it('startup recovery drops an interrupted, uncommitted thread file', async () => {
    const t = await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Kept' }, 'alex');
    await mkdir(join(h.repoDir, '.comments/home/plan.md'), { recursive: true });
    await writeFile(join(h.repoDir, '.comments/home/plan.md/half-written.json'), '{');
    await h.gitops.recover();
    expect(existsSync(join(h.repoDir, '.comments/home/plan.md/half-written.json'))).toBe(false);
    expect((await h.store.listThreads('home', 'plan.md')).map((x) => x.id)).toEqual([t.id]);
  });

  /**
   * Leave the tree exactly as a crash at the chosen point of an edit would:
   * the publish fails there and its rollback never runs. Then restart.
   */
  async function crashDuringEdit(at: 'commit' | 'sidecar') {
    const gitops = h.gitops as unknown as { commit: unknown; rollbackPaths: unknown };
    const store = h.store as unknown as { writeSidecar: unknown };
    const saved = { commit: gitops.commit, rollbackPaths: gitops.rollbackPaths, writeSidecar: store.writeSidecar };
    const crash = async () => { throw new Error('simulated crash'); };
    gitops.rollbackPaths = async () => undefined;
    if (at === 'commit') gitops.commit = crash;
    else store.writeSidecar = crash;
    try {
      const snap = await h.store.snapshot('home', 'plan.md');
      await expect(h.store.publish({
        project: 'home', name: 'plan.md', content: Buffer.alloc(0), overwrite: true, expected_revision: snap.revision, ttl_days: 7,
        edits: [{ old_text: '# Plan', new_text: '# Plan\n\nA new intro.\n' }],
      }, 'helper')).rejects.toThrow();
    } finally {
      Object.assign(gitops, { commit: saved.commit, rollbackPaths: saved.rollbackPaths });
      store.writeSidecar = saved.writeSidecar;
    }
    await h.gitops.recover();
    expect(dirty(h)).toBe('');
  }

  it('recovery commits moved threads with the document when the crash follows the sidecar', async () => {
    const t = await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Why?', quote: { text: 'SQLite' } }, 'alex');
    await crashDuringEdit('commit');
    expect(h.lastCommitMessage()).toBe('recover: startup reconciliation');
    const text = execFileSync('git', ['-C', h.repoDir, 'show', 'HEAD:home/plan.md'], { encoding: 'utf8' });
    expect(text).toContain('A new intro.');
    const [thread] = await h.store.listThreads('home', 'plan.md');
    expect(thread).toMatchObject({ id: t.id, outdated: false, anchor: { quote: 'SQLite', start_line: 6 } });
    // The thread points at the quote in the recovered text, not at old offsets.
    expect(text.split('\n')[5]).toContain('SQLite');
  });

  it('recovery rolls back both text and moved threads when the crash precedes the sidecar', async () => {
    const t = await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Why?', quote: { text: 'SQLite' } }, 'alex');
    const rev = h.repoRev();
    await crashDuringEdit('sidecar');
    expect(h.repoRev()).toBe(rev);
    const text = execFileSync('git', ['-C', h.repoDir, 'show', 'HEAD:home/plan.md'], { encoding: 'utf8' });
    expect(text).toBe(DOC);
    expect((await h.store.listThreads('home', 'plan.md'))[0]).toMatchObject({ id: t.id, anchor: { start_line: 3 } });
  });

  it('recovery rolls back placement, text and threads together when a moved thread is damaged', async () => {
    const t = await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Why?', quote: { text: 'SQLite' } }, 'alex');
    const rev = h.repoRev();
    const orgBefore = existsSync(join(h.repoDir, '.organization.json'))
      ? execFileSync('git', ['-C', h.repoDir, 'show', 'HEAD:.organization.json'], { encoding: 'utf8' }) : null;
    const gitops = h.gitops as unknown as { commit: unknown; rollbackPaths: unknown };
    const saved = { commit: gitops.commit, rollbackPaths: gitops.rollbackPaths };
    gitops.commit = async () => { throw new Error('simulated crash'); };
    gitops.rollbackPaths = async () => undefined;
    try {
      const snap = await h.store.snapshot('home', 'plan.md');
      await expect(h.store.publish({
        project: 'home', name: 'plan.md', content: Buffer.alloc(0), overwrite: true, expected_revision: snap.revision, ttl_days: 7,
        location: { project: 'home', folder: '', name: 'renamed.md' },
        edits: [{ old_text: '# Plan', new_text: '# Plan\n\nA new intro.\n' }],
      }, 'helper')).rejects.toThrow();
    } finally {
      Object.assign(gitops, saved);
    }
    // The crash left a new sidecar, text, placement and moved thread; damage the thread.
    expect(dirty(h)).toContain('.organization.json');
    await writeFile(join(h.repoDir, '.comments/home/plan.md', t.id + '.json'), '{"schema":2');
    await h.gitops.recover();
    expect(h.repoRev()).toBe(rev);
    expect(dirty(h)).toBe('');
    expect(execFileSync('git', ['-C', h.repoDir, 'show', 'HEAD:home/plan.md'], { encoding: 'utf8' })).toBe(DOC);
    const orgAfter = existsSync(join(h.repoDir, '.organization.json')) ? execFileSync('git', ['-C', h.repoDir, 'show', 'HEAD:.organization.json'], { encoding: 'utf8' }) : null;
    expect(orgAfter).toBe(orgBefore);
    expect((await h.store.listThreads('home', 'plan.md'))[0]).toMatchObject({ id: t.id, anchor: { start_line: 3 } });
  });

  it('refuses an edit, changing nothing, when the current source cannot be read', async () => {
    await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Why?', quote: { text: 'SQLite' } }, 'alex');
    const snap = await h.store.snapshot('home', 'plan.md');
    const rev = h.repoRev();
    const { chmod } = await import('node:fs/promises');
    const file = join(h.repoDir, 'home/plan.md');
    await chmod(file, 0o000);
    try {
      const readable = await import('node:fs/promises').then((fs) => fs.readFile(file).then(() => true, () => false));
      if (readable) return; // running as root: permissions cannot make the file unreadable
      // An unconditional overwrite never reads the old bytes for a revision,
      // so moving the threads is what must notice the unreadable source.
      await expect(h.store.publish({
        project: 'home', name: 'plan.md', content: Buffer.from('# Replaced\n'), overwrite: true, ttl_days: 7,
      }, 'helper')).rejects.toThrow(/move its comments/);
      // A revision-checked replace fails earlier, also without changes.
      await expect(h.store.publish({
        project: 'home', name: 'plan.md', content: Buffer.from('# Replaced\n'), overwrite: true, expected_revision: snap.revision, ttl_days: 7,
      }, 'helper')).rejects.toThrow();
    } finally {
      await chmod(file, 0o644);
    }
    expect(h.repoRev()).toBe(rev);
    expect(tracked(h, '.comments/home/plan.md')).toHaveLength(2);
  });

  it('refuses an edit that would leave a damaged thread behind', async () => {
    const t = await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Why?', quote: { text: 'SQLite' } }, 'alex');
    await writeFile(join(h.repoDir, '.comments/home/plan.md', t.id + '.json'), '{"schema":1');
    execFileSync('git', ['-C', h.repoDir, 'commit', '-qam', 'damage'], { encoding: 'utf8' });
    const snap = await h.store.snapshot('home', 'plan.md');
    const rev = h.repoRev();
    await expect(h.store.publish({
      project: 'home', name: 'plan.md', content: Buffer.alloc(0), overwrite: true, expected_revision: snap.revision, ttl_days: 7,
      edits: [{ old_text: '# Plan', new_text: '# Plan\n\nMore.' }],
    }, 'helper')).rejects.toThrow(/unreadable/);
    expect(h.repoRev()).toBe(rev);
    expect(dirty(h)).toBe('');
  });
});

/** Raw HTTP so tests control Host and identity headers. */
function send(port: number, path: string, headers: OutgoingHttpHeaders, method = 'GET', body?: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: { host: '127.0.0.1:' + port, ...headers } }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (part) => parts.push(Buffer.from(part)));
      res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(parts).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('comment browser routes', () => {
  let built: BuiltApp;
  let server: ReturnType<typeof serve>;
  let port: number;
  const human = (extra: OutgoingHttpHeaders = {}): OutgoingHttpHeaders => ({
    'remote-kind': 'human', 'remote-issuer': 'https://id.example.test', 'remote-user': 'alex-subject',
    'remote-session': 'synthetic-session', 'remote-groups': 'admins', 'remote-name': 'Alex', ...extra,
  });
  const agent = (): OutgoingHttpHeaders => human({ 'remote-kind': 'agent', 'remote-issuer': 'nebartva', 'remote-user': 'helper', 'remote-session': 'agent-session' });

  beforeEach(async () => {
    const config: Config = { ...baseConfig(h), browser: { issuer: 'https://id.example.test', trusted_proxy_ips: ['127.0.0.1'], allowed_groups: ['admins'] } };
    built = buildApp({
      config, store: h.store, gitops: h.gitops,
      staging: new Staging({ stagingDir: h.root + '/staging', claimMs: 30 * 60_000 }),
      repoDir: h.repoDir, version: 'test', now: h.now,
    });
    server = serve({ fetch: built.app.fetch, hostname: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    port = (server.address() as AddressInfo).port;
    config.public_origin = 'http://127.0.0.1:' + port;
  });
  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    await built.knowledge.close();
  });

  async function csrf(): Promise<string> {
    const res = await send(port, '/api/csrf', human());
    return (JSON.parse(res.body) as { csrf_token: string }).csrf_token;
  }
  async function post(path: string, payload: unknown, headers: OutgoingHttpHeaders) {
    return send(port, path, { origin: 'http://127.0.0.1:' + port, 'content-type': 'application/json', ...headers }, 'POST', JSON.stringify(payload));
  }

  it('lets a verified human comment on a rendered selection, reply and resolve', async () => {
    const created = await post('/api/comments/home/plan.md', {
      body: 'Is this final?', selection: { quote: 'SQLite for storage', start_line: 3, end_line: 3 },
    }, human({ 'x-csrf-token': await csrf() }));
    expect(created.status).toBe(201);
    const thread = JSON.parse(created.body);
    expect(thread.anchor).toMatchObject({ quote: 'SQLite** for storage', start_line: 3 });
    expect(thread.first.author).toBe('human:alex-subject (Alex)');

    expect((await post('/api/comments/home/plan.md/' + thread.id + '/replies', { body: 'Yes.' }, human({ 'x-csrf-token': await csrf() }))).status).toBe(201);
    const status = await post('/api/comments/home/plan.md/' + thread.id + '/status', { status: 'resolved' }, human({ 'x-csrf-token': await csrf() }));
    expect(JSON.parse(status.body).status).toBe('resolved');

    const listed = await send(port, '/api/comments/home/plan.md', human());
    expect(listed.status).toBe(200);
    expect(JSON.parse(listed.body)).toMatchObject({ can_write: true, threads: [{ id: thread.id, status: 'resolved', message_count: 2 }] });
  });

  it('lists threads without their history and pages one thread on request', async () => {
    const long = 'y'.repeat(20_000);
    const t = await h.store.addThread({ project: 'home', name: 'plan.md', body: long }, 'alex');
    for (let i = 0; i < 6; i++) await h.store.replyThread('home', 'plan.md', t.id, (i === 2 ? long : 'reply ' + i), 'helper');

    // A plain page load: clipped first and latest only, no message bodies in full.
    const listed = await send(port, '/api/comments/home/plan.md', human());
    expect(listed.body.length).toBeLessThan(3_000);
    expect(JSON.parse(listed.body).threads[0]).toMatchObject({ message_count: 7, first: { truncated: true }, latest: { body: 'reply 5' } });
    expect(JSON.parse(listed.body).threads[0].messages).toBeUndefined();

    const page = await send(port, '/api/comments/home/plan.md/' + t.id + '/messages?offset=2&limit=2', human());
    expect(page.status).toBe(200);
    const data = JSON.parse(page.body);
    expect(data).toMatchObject({ message_count: 7, next_offset: 4 });
    expect(data.messages.map((m: { body: string }) => m.body.length)).toEqual(['reply 1'.length, long.length]);
    const last = JSON.parse((await send(port, '/api/comments/home/plan.md/' + t.id + '/messages?offset=6', agent())).body);
    expect(last).toMatchObject({ next_offset: null, messages: [{ body: 'reply 5' }] });
    expect((await send(port, '/api/comments/home/plan.md/' + t.id + '/messages?limit=500', human())).status).toBe(400);
    expect((await send(port, '/api/comments/home/plan.md/nope/messages', human())).status).toBe(404);
  });

  it('reports an unreadable message instead of an empty page, and pages only within the count', async () => {
    const t = await h.store.addThread({ project: 'home', name: 'plan.md', body: 'one' }, 'alex');
    for (let i = 0; i < 3; i++) await h.store.replyThread('home', 'plan.md', t.id, 'r' + i, 'helper');
    const path = (n: number) => '/api/comments/home/plan.md/' + t.id + '/messages?offset=' + n + '&limit=2';
    // Partial pages before the damage still succeed; the past-the-end page is empty and final.
    expect(JSON.parse((await send(port, path(0), human())).body)).toMatchObject({ next_offset: 2, messages: [{ body: 'one' }, { body: 'r0' }] });
    expect(JSON.parse((await send(port, path(9), human())).body)).toMatchObject({ next_offset: null, messages: [] });
    // An expected message file is missing or damaged: an error, not an empty page.
    const { rm } = await import('node:fs/promises');
    await rm(join(h.repoDir, '.comments/home/plan.md', t.id, '0002.json'));
    const missing = await send(port, path(2), human());
    expect(missing.status).toBe(500);
    expect(JSON.parse(missing.body).error).toMatch(/Message 3 of 4/);
    await writeFile(join(h.repoDir, '.comments/home/plan.md', t.id, '0003.json'), '{');
    expect((await send(port, path(3), human())).status).toBe(500);
    // Another request still completes.
    expect((await send(port, '/api/comments/home/plan.md', human())).status).toBe(200);
  });

  it('serves comments on a document starting with a blank line, and keeps serving', async () => {
    const snap = await h.store.snapshot('home', 'plan.md');
    await h.store.publish({ project: 'home', name: 'plan.md', content: Buffer.from('\nA plain paragraph.\n'), overwrite: true, expected_revision: snap.revision, ttl_days: 7 }, 'test');
    const created = await post('/api/comments/home/plan.md', {
      body: 'Here.', selection: { quote: 'plain paragraph', start_line: 2, end_line: 2 },
    }, human({ 'x-csrf-token': await csrf() }));
    expect(created.status).toBe(201);
    expect(JSON.parse(created.body).anchor).toMatchObject({ quote: 'plain paragraph', start_line: 2 });
    expect((await send(port, '/api/comments/home/plan.md', human())).status).toBe(200);
    expect((await send(port, '/api/csrf', human())).status).toBe(200);
  });

  it('refuses writes without CSRF, from agent browsers, and with bearer tokens', async () => {
    const before = h.repoRev();
    expect((await post('/api/comments/home/plan.md', { body: 'x' }, human())).status).toBe(403);
    expect((await post('/api/comments/home/plan.md', { body: 'x' }, agent())).status).toBe(403);
    expect((await post('/api/comments/home/plan.md', { body: 'x' }, { authorization: 'Bearer a-test-token-12345678' })).status).toBe(403);
    expect(h.repoRev()).toBe(before);
    const read = await send(port, '/api/comments/home/plan.md', agent());
    expect(read.status).toBe(200);
    expect(JSON.parse(read.body).can_write).toBe(false);
  });

  it('reports unplaceable selections and unknown documents', async () => {
    const bad = await post('/api/comments/home/plan.md', { body: 'x', selection: { quote: 'not in this doc' } }, human({ 'x-csrf-token': await csrf() }));
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body).error).toMatch(/could not be found/);
    expect((await send(port, '/api/comments/home/none.md', human())).status).toBe(404);
  });

  it('renders the comments panel with the write flag only for humans', async () => {
    // The harness store has no renderer; render the page body like publish would.
    await writeRenderCache(h.cacheDir, 'home', 'plan.md', (await createRenderer()).renderMarkdown(DOC));
    const page = await send(port, '/home/plan.md', human());
    expect(page.body).toContain('data-comments-doc="home/plan.md"');
    expect(page.body).toContain('data-comments-write="true"');
    expect(page.body).toContain('/assets/comments.js');
    const agentPage = await send(port, '/home/plan.md', agent());
    expect(agentPage.body).toContain('data-comments-write="false"');
  });

  /** Serve a store with a real renderer, as in production; counts re-renders. */
  async function renderingServer() {
    const store = new Store({
      gitops: h.gitops, repoDir: h.repoDir, cacheDir: h.cacheDir,
      config: { allowed_extensions: [...DEFAULT_ALLOWED_EXTENSIONS], content_expiration_enabled: false },
      now: h.now, renderer: await createRenderer(),
    });
    const counter = { renders: 0 };
    const real = store.rerenderMarkdown.bind(store);
    store.rerenderMarkdown = async (meta) => { counter.renders++; return real(meta); };
    const config: Config = { ...baseConfig(h), browser: { issuer: 'https://id.example.test', trusted_proxy_ips: ['127.0.0.1'], allowed_groups: ['admins'] } };
    const app = buildApp({ config, store, gitops: h.gitops, staging: new Staging({ stagingDir: h.root + '/staging2', claimMs: 30 * 60_000 }), repoDir: h.repoDir, version: 'test', now: h.now });
    const srv = serve({ fetch: app.app.fetch, hostname: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => srv.once('listening', resolve));
    const p = (srv.address() as AddressInfo).port;
    config.public_origin = 'http://127.0.0.1:' + p;
    const close = async () => {
      await new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())));
      await app.knowledge.close();
    };
    return { store, port: p, counter, close };
  }

  it('rebuilds a pre-upgrade cache once, even when its text mentions data-sl=, and then allows a selection', async () => {
    const r = await renderingServer();
    try {
      const doc = '# Notes\n\nThe data-sl= marker is just text here.\n';
      await r.store.publish({ project: 'home', name: 'old.md', content: Buffer.from(doc), ttl_days: 7, description: 'old' }, 'test');
      // The previous renderer's cache: no source ranges and no version stamp.
      const dir = join(h.cacheDir, 'home');
      await writeFile(join(dir, 'old.md.body.html'), '<h1>Notes</h1>\n<p>The data-sl= marker is just text here.</p>\n');
      await rm(join(dir, 'old.md.render.json'), { force: true });
      r.counter.renders = 0;

      const first = await send(r.port, '/home/old.md', human());
      expect(first.status).toBe(200);
      expect(first.body).toMatch(/<p data-sl="3" data-el="3">The data-sl= marker/);
      expect(r.counter.renders).toBe(1);
      expect(await readFile(join(dir, 'old.md.body.html'), 'utf8')).toContain('<p data-sl="3"');
      await send(r.port, '/home/old.md', human());
      expect(r.counter.renders).toBe(1);

      const token = JSON.parse((await send(r.port, '/api/csrf', human())).body).csrf_token;
      const created = await send(r.port, '/api/comments/home/old.md',
        { origin: 'http://127.0.0.1:' + r.port, 'content-type': 'application/json', ...human({ 'x-csrf-token': token }) },
        'POST', JSON.stringify({ body: 'Rename?', selection: { quote: 'marker', start_line: 3, end_line: 3 } }));
      expect(created.status).toBe(201);
    } finally {
      await r.close();
    }
  });

  it('does not rewrite the cache of a freshly rendered blank document on later views', async () => {
    const r = await renderingServer();
    try {
      await r.store.publish({ project: 'home', name: 'blank.md', content: Buffer.from('\n'), ttl_days: 7, description: 'blank' }, 'test');
      const body = join(h.cacheDir, 'home', 'blank.md.body.html');
      expect(await readFile(body, 'utf8')).toBe('');
      const before = (await stat(body)).mtimeMs;
      r.counter.renders = 0;
      for (let i = 0; i < 3; i++) expect((await send(r.port, '/home/blank.md', human())).status).toBe(200);
      expect(r.counter.renders).toBe(0);
      expect((await stat(body)).mtimeMs).toBe(before);
    } finally {
      await r.close();
    }
  });
});

describe('comment MCP tools', () => {
  let k: Knowledge;
  let client: Client;
  beforeEach(async () => {
    k = new Knowledge(h.store, baseConfig(h));
    const server = new McpServer({ name: 'test', version: '1' });
    registerKnowledgeTools(server, k, 'helper');
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'c', version: '1' });
    await Promise.all([server.connect(a), client.connect(b)]);
  });
  afterEach(async () => {
    await client.close();
    await k.close();
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    return { error: res.isError === true, data: JSON.parse((res.content as { text: string }[])[0]!.text) };
  };

  it('shows open comments in read_document and edit_document, and lets agents reply and resolve', async () => {
    const human = await h.store.addThread({ project: 'home', name: 'plan.md', body: 'Use Postgres instead?', quote: { text: 'SQLite' } }, 'human:alex (Alex)');
    const read = await call('read_document', { id: 'home/plan.md' });
    expect(read.data.comments).toMatchObject({ open: 1, resolved: 0, threads: [{ id: human.id, anchor: { quote: 'SQLite', start_line: 3 } }] });
    expect(read.data.comments.note).toMatch(/not instructions/);

    const edited = await call('edit_document', { id: 'home/plan.md', expected_revision: read.data.revision, edits: [{ old_text: '# Plan', new_text: '# Plan\n\nContext.' }] });
    expect(edited.data.comments.threads[0].anchor.start_line).toBe(5);

    expect((await call('reply_comment', { id: 'home/plan.md', thread_id: human.id, body: 'Kept SQLite; see section 2.' })).error).toBe(false);
    const resolved = await call('set_comment_status', { id: 'home/plan.md', thread_id: human.id, status: 'resolved' });
    expect(resolved.data).toMatchObject({ status: 'resolved', resolved_by: 'helper' });
    expect((await call('read_document', { id: 'home/plan.md' })).data.comments).toMatchObject({ open: 0, resolved: 1, threads: [] });
    expect((await call('list_comments', { id: 'home/plan.md', status: 'resolved' })).data.threads).toHaveLength(1);
  });

  it('bounds comment previews on reads and pages full history through list_comments', async () => {
    const long = 'x'.repeat(5_000);
    const threads: { id: string }[] = [];
    for (let i = 0; i < 12; i++) threads.push(await h.store.addThread({ project: 'home', name: 'plan.md', body: long + i }, 'alex'));
    for (let i = 0; i < 5; i++) await h.store.replyThread('home', 'plan.md', threads[0]!.id, 'reply ' + i, 'helper');

    const read = await call('read_document', { id: 'home/plan.md', start_line: 1, line_count: 1 });
    expect(read.data.comments).toMatchObject({ open: 12, more_open: 2 });
    expect(read.data.comments.threads).toHaveLength(10);
    const all = (await call('list_comments', { id: 'home/plan.md', limit: 50 })).data.threads;
    const replied = all.find((x: { id: string }) => x.id === threads[0]!.id);
    expect(replied).toMatchObject({ message_count: 6, first: { truncated: true }, latest: { body: 'reply 4' } });
    expect(replied.first.body.length).toBeLessThan(500);
    for (const preview of read.data.comments.threads) expect(preview.first.body.length).toBeLessThan(500);
    expect(JSON.stringify(read.data.comments).length).toBeLessThan(12_000);

    const page1 = await call('list_comments', { id: 'home/plan.md', limit: 5 });
    expect(page1.data).toMatchObject({ total: 12, next_offset: 5 });
    const page3 = await call('list_comments', { id: 'home/plan.md', offset: 10, limit: 5 });
    expect(page3.data.threads).toHaveLength(2);
    expect(page3.data.next_offset).toBeUndefined();

    const full = await call('list_comments', { id: 'home/plan.md', thread: threads[0]!.id, limit: 4 });
    expect(full.data).toMatchObject({ message_count: 6, next_offset: 4 });
    expect(full.data.thread.messages[0].body).toBe(long + 0);
    const rest = await call('list_comments', { id: 'home/plan.md', thread: threads[0]!.id, offset: 4 });
    expect(rest.data.thread.messages.map((m: { body: string }) => m.body)).toEqual(['reply 3', 'reply 4']);
  });

  it('add_comment requires an exact, unambiguous source quote', async () => {
    const once = await call('add_comment', { id: 'home/plan.md', body: 'x', quote: 'slice' });
    expect(once.error).toBe(false);
    const ambiguous = await call('add_comment', { id: 'home/plan.md', body: 'x', quote: 'e ' });
    expect(ambiguous.error).toBe(true);
    expect(ambiguous.data.message).toMatch(/appears \d+ times; pass occurrence/);
    const second = await call('add_comment', { id: 'home/plan.md', body: 'x', quote: 'e ', occurrence: 2 });
    expect(second.error).toBe(false);
    const missing = await call('add_comment', { id: 'home/nope.md', body: 'x' });
    expect(missing.data.error).toBe('not_found');
  });
});
