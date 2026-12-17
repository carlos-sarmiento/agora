// Store + gitops gate — publish, overwrite, expiry, push and recovery: nine
// cases (a)–(i) plus edge coverage.
// Real temp git repos, real bare file:// remotes, no mocking.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeHarness, pollUntil, type Harness } from './harness.js';
import { ArtifactError } from '../src/store.js';
import type { ArtifactMeta } from '../src/types.js';

const DAY = 86_400_000;

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

/** Write a file inside the working repo, creating parent dirs. */
function put(repoDir: string, rel: string, content: string): void {
  const abs = join(repoDir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function repoGit(repoDir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim();
}

/** A valid schema-1 sidecar for hand-built recovery scenarios. */
function makeMeta(h: Harness, project: string, name: string, ttlDays = 7): ArtifactMeta {
  const iso = new Date(h.now()).toISOString();
  return {
    schema: 1,
    project,
    name,
    kind: 'file',
    description: 'hand-built',
    agent: 'test-agent',
    content_type: 'text/plain; charset=utf-8',
    size_bytes: 5,
    created_at: iso,
    updated_at: iso,
    expires_at: new Date(h.now() + ttlDays * DAY).toISOString(),
    git_origin: null,
  };
}

function putSidecar(h: Harness, meta: ArtifactMeta): string {
  const rel = `.index/${meta.project}/${meta.name}.json`;
  put(h.repoDir, rel, JSON.stringify(meta, null, 2) + '\n');
  return rel;
}

function putCache(h: Harness, project: string, name: string): string {
  const abs = join(h.cacheDir, project, `${name}.body.html`);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, '<p>stale render</p>');
  return abs;
}

describe('(a) publish text artifact', () => {
  it('writes file + sidecar, commits with the exact message, and the bare remote receives it', async () => {
    h = await makeHarness();
    const meta = await h.store.publish(
      {
        project: 'team',
        name: 'design-review.md',
        content: Buffer.from('# Review\n\nhello\n'),
        description: 'Design review notes',
        ttl_days: 7,
      },
      'example-agent',
    );

    // File and sidecar on disk
    expect(readFileSync(join(h.repoDir, 'team/design-review.md'), 'utf8')).toBe('# Review\n\nhello\n');
    const sidecarPath = join(h.repoDir, '.index/team/design-review.md.json');
    const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8')) as ArtifactMeta;

    // exact schema
    expect(sidecar.schema).toBe(1);
    expect(sidecar.project).toBe('team');
    expect(sidecar.name).toBe('design-review.md');
    expect(sidecar.kind).toBe('markdown');
    expect(sidecar.description).toBe('Design review notes');
    expect(sidecar.agent).toBe('example-agent');
    expect(sidecar.content_type).toBe('text/markdown; charset=utf-8');
    expect(sidecar.size_bytes).toBe(Buffer.byteLength('# Review\n\nhello\n'));
    expect(sidecar.created_at).toBe(new Date(h.now()).toISOString());
    expect(sidecar.updated_at).toBe(sidecar.created_at);
    expect(sidecar.expires_at).toBe(new Date(h.now() + 7 * DAY).toISOString());
    expect(sidecar.git_origin).toBeNull();
    expect(meta).toEqual(sidecar);

    // exact commit message
    expect(h.lastCommitMessage()).toBe('publish: team/design-review.md by example-agent');
    // committer identity
    expect(repoGit(h.repoDir, 'log', '-1', '--pretty=%cn <%ce>')).toBe('agora <agora@localhost>');

    // Bare remote receives the commit (poll <= 5 s, backoffBaseMs: 100 injected in harness)
    await pollUntil(() => h.remoteRev() === h.repoRev(), 5000, 'remote receives publish commit');
  });
});

describe('(b) republish without overwrite', () => {
  it('rejects with conflict carrying the existing metadata', async () => {
    h = await makeHarness();
    const first = await h.store.publish(
      { project: 'p', name: 'a.txt', content: Buffer.from('one'), description: 'first', ttl_days: 7 },
      'agent-1',
    );

    let caught: unknown;
    try {
      await h.store.publish(
        { project: 'p', name: 'a.txt', content: Buffer.from('two'), description: 'second', ttl_days: 7 },
        'agent-2',
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ArtifactError);
    const err = caught as ArtifactError;
    expect(err.code).toBe('conflict');
    expect(err.existing).toEqual(first);

    // Content untouched
    expect(readFileSync(join(h.repoDir, 'p/a.txt'), 'utf8')).toBe('one');
  });
});

describe('(c) overwrite', () => {
  it('preserves created_at, refreshes updated_at/expires_at, deletes old cache, commits update:', async () => {
    h = await makeHarness();
    const first = await h.store.publish(
      { project: 'p', name: 'a.txt', content: Buffer.from('one'), description: 'first', ttl_days: 7 },
      'agent-1',
    );
    const cacheFile = putCache(h, 'p', 'a.txt');
    h.advance(60_000);

    const second = await h.store.publish(
      {
        project: 'p',
        name: 'a.txt',
        content: Buffer.from('two!'),
        description: 'second',
        ttl_days: 3,
        overwrite: true,
        git_origin: { origin: 'git@example.com:x.git', branch: 'main', revision: 'abc1234', dirty: true },
      },
      'agent-2',
    );

    expect(second.created_at).toBe(first.created_at);
    expect(second.updated_at).toBe(new Date(h.now()).toISOString());
    expect(second.updated_at).not.toBe(first.updated_at);
    expect(second.expires_at).toBe(new Date(h.now() + 3 * DAY).toISOString());
    expect(second.description).toBe('second');
    expect(second.agent).toBe('agent-2');
    expect(second.git_origin).toEqual({
      origin: 'git@example.com:x.git', branch: 'main', revision: 'abc1234', dirty: true,
    });
    expect(second.size_bytes).toBe(4);

    expect(readFileSync(join(h.repoDir, 'p/a.txt'), 'utf8')).toBe('two!');
    expect(existsSync(cacheFile)).toBe(false); // cache entry removed with the artifact
    expect(h.lastCommitMessage()).toBe('update: p/a.txt by agent-2');
  });
});

describe('(d) overwrite with omitted description', () => {
  it('keeps the previous description', async () => {
    h = await makeHarness();
    await h.store.publish(
      { project: 'p', name: 'a.txt', content: Buffer.from('one'), description: 'keep me', ttl_days: 7 },
      'agent-1',
    );
    const second = await h.store.publish(
      { project: 'p', name: 'a.txt', content: Buffer.from('two'), ttl_days: 7, overwrite: true },
      'agent-2',
    );
    expect(second.description).toBe('keep me');
  });
});

describe('(e) delete', () => {
  it('git rm commit; file, sidecar and cache gone; index cleared', async () => {
    h = await makeHarness();
    await h.store.publish(
      { project: 'p', name: 'a.txt', content: Buffer.from('one'), description: 'd', ttl_days: 7 },
      'agent-1',
    );
    const cacheFile = putCache(h, 'p', 'a.txt');

    await h.store.remove('p', 'a.txt', 'agent-2');

    expect(existsSync(join(h.repoDir, 'p/a.txt'))).toBe(false);
    expect(existsSync(join(h.repoDir, '.index/p/a.txt.json'))).toBe(false);
    expect(existsSync(cacheFile)).toBe(false);
    expect(h.lastCommitMessage()).toBe('delete: p/a.txt by agent-2');
    expect(h.store.get('p', 'a.txt')).toBeUndefined();

    // deleting again => not_found
    await expect(h.store.remove('p', 'a.txt', 'agent-2')).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('(f) sweep', () => {
  it('past-dated sidecar => expire commit, files + cache gone', async () => {
    h = await makeHarness();
    await h.store.publish(
      { project: 'p', name: 'a.txt', content: Buffer.from('one'), description: 'd', ttl_days: 1 },
      'agent-1',
    );
    const cacheFile = putCache(h, 'p', 'a.txt');
    h.advance(2 * DAY);

    // expired-but-unswept is already invisible
    expect(h.store.get('p', 'a.txt')).toBeUndefined();
    expect(h.store.list()).toEqual([]);

    await h.store.sweep();

    expect(h.lastCommitMessage()).toBe('expire: 1 artifact(s): p/a.txt');
    expect(existsSync(join(h.repoDir, 'p/a.txt'))).toBe(false);
    expect(existsSync(join(h.repoDir, '.index/p/a.txt.json'))).toBe(false);
    expect(existsSync(cacheFile)).toBe(false);
  });

  it('caps the commit-message list at 5 then …', async () => {
    h = await makeHarness();
    for (let i = 1; i <= 6; i++) {
      await h.store.publish(
        { project: 'p', name: `f${i}.txt`, content: Buffer.from('x'), description: 'd', ttl_days: 1 },
        'a',
      );
    }
    h.advance(2 * DAY);
    await h.store.sweep();
    expect(h.lastCommitMessage()).toBe('expire: 6 artifact(s): p/f1.txt, p/f2.txt, p/f3.txt, p/f4.txt, p/f5.txt, …');
  });

  it('no expired artifacts => no commit', async () => {
    h = await makeHarness();
    await h.store.publish(
      { project: 'p', name: 'a.txt', content: Buffer.from('one'), description: 'd', ttl_days: 7 },
      'agent-1',
    );
    const head = h.repoRev();
    await h.store.sweep();
    expect(h.repoRev()).toBe(head);
  });
});

describe('(g) recovery matrix (steps 2-3)', () => {
  it('artifact file without sidecar => deleted, no recover commit', async () => {
    h = await makeHarness();
    const head = h.repoRev();
    put(h.repoDir, 'proj/orphan.txt', 'stray');

    await h.gitops.recover();

    expect(existsSync(join(h.repoDir, 'proj/orphan.txt'))).toBe(false);
    expect(h.repoRev()).toBe(head); // nothing staged => no commit
  });

  it('file + uncommitted sidecar => recover: commit, then indexed', async () => {
    h = await makeHarness();
    put(h.repoDir, 'proj/doc.txt', 'hello');
    const meta = makeMeta(h, 'proj', 'doc.txt');
    putSidecar(h, meta);

    await h.gitops.recover();

    expect(h.lastCommitMessage()).toBe('recover: startup reconciliation');
    // both paths are now tracked in HEAD
    expect(repoGit(h.repoDir, 'ls-tree', '-r', '--name-only', 'HEAD')).toContain('proj/doc.txt');
    expect(repoGit(h.repoDir, 'ls-tree', '-r', '--name-only', 'HEAD')).toContain('.index/proj/doc.txt.json');

    await h.store.rebuildIndex();
    expect(h.store.get('proj', 'doc.txt')).toEqual(meta);
  });

  it('clean sidecar without artifact file => sidecar git rm-d', async () => {
    h = await makeHarness();
    const rel = putSidecar(h, makeMeta(h, 'proj', 'ghost.txt'));
    repoGit(h.repoDir, 'add', rel);
    repoGit(h.repoDir, 'commit', '-m', 'simulate: sidecar without file');

    await h.gitops.recover();

    expect(h.lastCommitMessage()).toBe('recover: startup reconciliation');
    expect(existsSync(join(h.repoDir, rel))).toBe(false);
    expect(repoGit(h.repoDir, 'ls-tree', '-r', '--name-only', 'HEAD')).not.toContain(rel);

    await h.store.rebuildIndex();
    expect(h.store.get('proj', 'ghost.txt')).toBeUndefined();
  });

  it('overwrite-crash sim: dirty artifact file with clean committed sidecar => restored to HEAD content', async () => {
    h = await makeHarness();
    await h.store.publish(
      { project: 'proj', name: 'doc.txt', content: Buffer.from('committed content'), description: 'd', ttl_days: 7 },
      'a',
    );
    const head = h.repoRev();
    writeFileSync(join(h.repoDir, 'proj/doc.txt'), 'half-written overwrite');

    await h.gitops.recover();

    expect(readFileSync(join(h.repoDir, 'proj/doc.txt'), 'utf8')).toBe('committed content');
    expect(h.repoRev()).toBe(head); // rollback stages nothing => no commit
  });

  it('rebuildIndex: invalid-JSON and schema!=1 sidecars are logged + skipped', async () => {
    h = await makeHarness();
    // valid artifact to prove the good path still indexes
    const good = await h.store.publish(
      { project: 'proj', name: 'good.txt', content: Buffer.from('ok'), description: 'd', ttl_days: 7 },
      'a',
    );
    // invalid JSON sidecar with a backing file
    put(h.repoDir, 'proj/bad.txt', 'x');
    put(h.repoDir, '.index/proj/bad.txt.json', '{not json');
    // schema 2 sidecar with a backing file
    put(h.repoDir, 'proj/v2.txt', 'x');
    const v2 = { ...makeMeta(h, 'proj', 'v2.txt'), schema: 2 };
    put(h.repoDir, '.index/proj/v2.txt.json', JSON.stringify(v2, null, 2));

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await h.store.rebuildIndex();
      // assert before mockRestore — restore clears the recorded calls
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(h.store.get('proj', 'good.txt')).toEqual(good);
    expect(h.store.get('proj', 'bad.txt')).toBeUndefined();
    expect(h.store.get('proj', 'v2.txt')).toBeUndefined();
  });
});

describe('(h) push retry', () => {
  it('publish succeeds with a broken remote; fixing the remote lands the retry <= 60 s', async () => {
    h = await makeHarness({ remote: 'missing' });

    await h.store.publish(
      { project: 'p', name: 'a.txt', content: Buffer.from('one'), description: 'd', ttl_days: 7 },
      'agent-1',
    );
    expect(readFileSync(join(h.repoDir, 'p/a.txt'), 'utf8')).toBe('one');
    expect(h.lastCommitMessage()).toBe('publish: p/a.txt by agent-1');

    // give the loop time to fail at least once against the missing remote
    await new Promise((r) => setTimeout(r, 300));

    h.createRemote();
    await pollUntil(() => h.remoteRev() === h.repoRev(), 60_000, 'retry lands after remote fixed');
  }, 70_000);
});

describe('(i) expired-but-unswept name is free', () => {
  it('republishes without overwrite; created_at is fresh, not preserved', async () => {
    h = await makeHarness();
    const first = await h.store.publish(
      { project: 'p', name: 'a.txt', content: Buffer.from('one'), description: 'first', ttl_days: 1 },
      'agent-1',
    );
    h.advance(2 * DAY);
    expect(h.store.get('p', 'a.txt')).toBeUndefined(); // dropped from the index

    const second = await h.store.publish(
      { project: 'p', name: 'a.txt', content: Buffer.from('two'), description: 'second', ttl_days: 7 },
      'agent-2',
    );

    expect(second.created_at).toBe(new Date(h.now()).toISOString());
    expect(second.created_at).not.toBe(first.created_at);
    expect(second.description).toBe('second');
    expect(readFileSync(join(h.repoDir, 'p/a.txt'), 'utf8')).toBe('two');
    expect(h.lastCommitMessage()).toBe('publish: p/a.txt by agent-2'); // a create, not an update
  });
});

describe('supporting behaviors', () => {
  it('update_expiry rewrites the sidecar, commits once, updates the index', async () => {
    h = await makeHarness();
    await h.store.publish(
      { project: 'p', name: 'a.txt', content: Buffer.from('one'), description: 'd', ttl_days: 7 },
      'agent-1',
    );
    h.advance(60_000);

    const updated = await h.store.updateExpiry('p', 'a.txt', 14, 'agent-2');

    expect(updated.expires_at).toBe(new Date(h.now() + 14 * DAY).toISOString());
    expect(h.lastCommitMessage()).toBe('expiry: p/a.txt ttl=14d by agent-2');
    const sidecar = JSON.parse(
      readFileSync(join(h.repoDir, '.index/p/a.txt.json'), 'utf8'),
    ) as ArtifactMeta;
    expect(sidecar.expires_at).toBe(updated.expires_at);
    expect(h.store.get('p', 'a.txt')?.expires_at).toBe(updated.expires_at);

    await expect(h.store.updateExpiry('p', 'nope.txt', 14, 'x')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('description missing on create => bad_request (defense)', async () => {
    h = await makeHarness();
    await expect(
      h.store.publish({ project: 'p', name: 'a.txt', content: Buffer.from('x'), ttl_days: 7 }, 'a'),
    ).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('unpushedCount: null when push disabled; 0 once pushed', async () => {
    h = await makeHarness({ remote: 'none' });
    expect(await h.gitops.unpushedCount()).toBeNull();
    await h.cleanup();

    h = await makeHarness();
    await h.store.publish(
      { project: 'p', name: 'a.txt', content: Buffer.from('x'), description: 'd', ttl_days: 7 },
      'a',
    );
    await pollUntil(() => h.remoteRev() === h.repoRev(), 5000, 'push lands');
    expect(await h.gitops.unpushedCount()).toBe(0);
  });

  it('addAll with a nonexistent path among existing ones succeeds and stages only the real ones', async () => {
    h = await makeHarness({ remote: 'none' });
    put(h.repoDir, 'p/real.txt', 'content');

    // `git add -A -- <missing>` exits 128; addAll must filter to existing paths
    await h.gitops.addAll(['p/real.txt', 'p/ghost.txt']);

    const staged = repoGit(h.repoDir, 'diff', '--cached', '--name-only');
    expect(staged).toBe('p/real.txt');

    // all paths missing => no-op, no throw
    await h.gitops.addAll(['nope/none.txt']);
    expect(repoGit(h.repoDir, 'diff', '--cached', '--name-only')).toBe('p/real.txt');
  });

  it('commit failure rolls back the working tree and leaves the index untouched', async () => {
    h = await makeHarness({ remote: 'none' });
    await h.store.publish(
      { project: 'p', name: 'a.txt', content: Buffer.from('one'), description: 'd', ttl_days: 7 },
      'agent-1',
    );
    const before = h.store.get('p', 'a.txt');
    const head = h.repoRev();

    // Force the next commit to fail: a pre-commit hook that exits 1.
    const hookDir = join(h.repoDir, '.git', 'hooks');
    mkdirSync(hookDir, { recursive: true });
    const hook = join(hookDir, 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    await expect(
      h.store.publish(
        { project: 'p', name: 'a.txt', content: Buffer.from('TWO'), description: 'd2', ttl_days: 7, overwrite: true },
        'agent-2',
      ),
    ).rejects.toMatchObject({ code: 'internal' });
    rmSync(hook);

    expect(readFileSync(join(h.repoDir, 'p/a.txt'), 'utf8')).toBe('one'); // rolled back
    expect(h.repoRev()).toBe(head); // no commit
    expect(h.store.get('p', 'a.txt')).toEqual(before); // index untouched
  });
});
