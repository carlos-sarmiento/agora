// Store/gitops test harness: mkdtemp working repo + `git init --bare` file://
// remote, injectable clock, fast push backoff (backoffBaseMs: 100).

import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { GitOps } from '../src/gitops.js';
import { Store } from '../src/store.js';
import { DEFAULT_ALLOWED_EXTENSIONS } from '../src/names.js';

export interface Harness {
  root: string;
  repoDir: string;
  /** Path of the bare remote ({root}/remote.git) — may not exist in 'missing' mode. */
  remoteDir: string;
  cacheDir: string;
  gitops: GitOps;
  store: Store;
  /** Current injected time in ms. */
  now(): number;
  /** Advance the injected clock. */
  advance(ms: number): void;
  /** Create the bare remote at remoteDir (for the 'missing' → fixed flow, gate h). */
  createRemote(): void;
  /** rev-parse a ref in the bare remote (throws when unborn/missing). */
  remoteRev(branch?: string): string;
  /** rev-parse a ref in the working repo. */
  repoRev(ref?: string): string;
  /** Latest commit subject in the working repo. */
  lastCommitMessage(): string;
  cleanup(): Promise<void>;
}

/**
 * remote modes: 'bare' (default) = real bare remote; 'missing' = remote URL
 * points at a not-yet-existing path (gate h); 'none' = push disabled.
 */
export async function makeHarness(
  opts: { remote?: 'bare' | 'missing' | 'none' } = {},
): Promise<Harness> {
  const mode = opts.remote ?? 'bare';
  const root = await mkdtemp(join(tmpdir(), 'artifacts-p1-'));
  const repoDir = join(root, 'repo');
  const remoteDir = join(root, 'remote.git');
  const cacheDir = join(root, 'cache');
  await mkdir(repoDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });

  const createRemote = () => {
    execFileSync('git', ['init', '--bare', '-b', 'master', remoteDir]);
  };
  if (mode === 'bare') createRemote();

  let nowMs = Date.now();
  const now = () => nowMs;

  const gitops = new GitOps({
    repoDir,
    branch: 'master',
    remote: mode === 'none' ? undefined : `file://${remoteDir}`,
    backoffBaseMs: 100,
    now,
  });
  await gitops.init();

  const store = new Store({
    gitops,
    repoDir,
    cacheDir,
    config: {
      allowed_extensions: [...DEFAULT_ALLOWED_EXTENSIONS],
      content_expiration_enabled: true,
    },
    now,
  });

  return {
    root,
    repoDir,
    remoteDir,
    cacheDir,
    gitops,
    store,
    now,
    advance(ms: number) {
      nowMs += ms;
    },
    createRemote,
    remoteRev(branch = 'master') {
      return execFileSync('git', ['-C', remoteDir, 'rev-parse', branch], { encoding: 'utf8' }).trim();
    },
    repoRev(ref = 'HEAD') {
      return execFileSync('git', ['-C', repoDir, 'rev-parse', ref], { encoding: 'utf8' }).trim();
    },
    lastCommitMessage() {
      return execFileSync('git', ['-C', repoDir, 'log', '-1', '--pretty=%s'], { encoding: 'utf8' }).trim();
    },
    async cleanup() {
      gitops.close();
      // an in-flight push may still be writing to the bare remote; retry
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/** Poll until `cond()` is true or `deadlineMs` elapses; throws on timeout. */
export async function pollUntil(
  cond: () => boolean,
  deadlineMs: number,
  label: string,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < deadlineMs) {
    let ok = false;
    try {
      ok = cond();
    } catch {
      // condition not yet observable (e.g. remote ref unborn) — keep polling
    }
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`pollUntil timed out after ${deadlineMs}ms: ${label}`);
}
