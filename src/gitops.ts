import { organizationSchema } from './organization.js';
// Git operations: the one in-process mutex every repo mutation runs
// through, boot/init, async push retry loop, unpushed counter,
// commit-failure rollback, and startup recovery (step 2).

import { existsSync, mkdirSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { simpleGit, type SimpleGit } from 'simple-git';
import { parseGalleryMeta } from './gallery.js';

export interface GitOpsOptions {
  /** Working-tree repo directory ({data_dir}/artifacts in prod). */
  repoDir: string;
  /** Branch used everywhere: init -b, push, rev-list. */
  branch: string;
  /** Remote URL; undefined/empty ⇒ push disabled. */
  remote?: string;
  /** SSH key for the remote; sets GIT_SSH_COMMAND when present. */
  sshKeyPath?: string;
  /** Push retry backoff base; tests inject 100. */
  backoffBaseMs?: number;
  /** Injectable clock — ALL time reads go through this. */
  now?: () => number;
}

/** The only guarded GIT_* variables the keyed branch sets (simple-git 4 allowEnvironment). */
const SSH_GIT_ENV = ['GIT_TERMINAL_PROMPT', 'GIT_SSH_COMMAND'] as const;

/** Ambient variables git+ssh need to run and find the user's ssh config/agent. */
const SSH_INHERITED_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SSH_AUTH_SOCK'] as const;

/**
 * Explicit environment for the git/ssh child: an allowlist copied from
 * process.env plus the non-interactive git settings and the deploy-key command.
 */
function sshChildEnv(sshKeyPath: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of SSH_INHERITED_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_SSH_COMMAND = `ssh -i ${sshKeyPath} -o StrictHostKeyChecking=accept-new`;
  return env;
}

const PUSH_BACKOFF_CAP_MS = 900_000; // 15 min
const UNPUSHED_CACHE_MS = 60_000; // how long the unpushed-commit count is cached

export class GitOps {
  readonly repoDir: string;
  readonly branch: string;
  readonly remote: string | undefined;
  private readonly git: SimpleGit;
  private readonly backoffBaseMs: number;
  private readonly now: () => number;

  // mutex: tail of the promise chain.
  private tail: Promise<unknown> = Promise.resolve();

  // push loop state.
  private pushPending = false;
  private pushRunning = false;
  private closed = false;
  private sleepTimer: NodeJS.Timeout | null = null;
  private wakeSleep: (() => void) | null = null;

  private unpushedCache: { at: number; value: number | null } | null = null;

  constructor(opts: GitOpsOptions) {
    this.repoDir = opts.repoDir;
    this.branch = opts.branch;
    this.remote = opts.remote || undefined;
    this.backoffBaseMs = opts.backoffBaseMs ?? 30_000;
    this.now = opts.now ?? (() => Date.now());
    mkdirSync(this.repoDir, { recursive: true });
    // The keyed branch hands git an explicit, narrow environment. simple-git
    // REPLACES (does not merge) process.env when .env() is used, so PATH/HOME
    // and the few other variables ssh needs are copied across by name (see
    // sshChildEnv) — never the whole ambient environment, so EDITOR/VISUAL/
    // *_ASKPASS, proxy and secret variables do not reach the ssh child.
    // simple-git 4.x rejects any guarded GIT_* variable passed through .env()
    // unless it is named in allowEnvironment; that stopped startup with the
    // default key path. The two we set on purpose are named there and nothing
    // else is relaxed. With no key set, git inherits the ambient environment.
    this.git = opts.sshKeyPath
      ? simpleGit({ baseDir: this.repoDir, allowEnvironment: [...SSH_GIT_ENV] }).env(sshChildEnv(opts.sshKeyPath))
      : simpleGit({ baseDir: this.repoDir });
  }

  /**
   * serialize every repo mutation (publish/delete/expire/recover) through
   * one promise chain — `tail = tail.then(fn, fn)`.
   */
  withMutex<T>(fn: () => Promise<T>): Promise<T> {
    const run = () => fn();
    const result = this.tail.then(run, run);
    // The chain itself must never carry a rejection forward.
    this.tail = result.catch(() => undefined);
    return result;
  }

  /**
   * Boot: init the repo when missing (init -b + empty `init:` commit),
   * set the committer identity, wire the remote.
   */
  async init(): Promise<void> {
    const fresh = !existsSync(join(this.repoDir, '.git'));
    if (fresh) {
      await this.git.raw(['init', '-b', this.branch]);
    }
    await this.git.addConfig('user.name', 'agora');
    await this.git.addConfig('user.email', 'agora@localhost');
    if (fresh) {
      await this.git.commit('init: artifacts repository', undefined, { '--allow-empty': null });
    }
    if (this.remote) {
      const remotes = await this.git.getRemotes();
      if (remotes.some((r) => r.name === 'origin')) {
        await this.git.remote(['set-url', 'origin', this.remote]);
      } else {
        await this.git.addRemote('origin', this.remote);
      }
    }
  }

  /**
   * `git add -A --` the given repo-relative paths. A pathspec matching
   * neither disk nor index makes git fatal with exit 128, so paths missing
   * on disk are filtered out. Deletions are staged via removeTracked, not
   * here — callers only pass paths they just wrote.
   */
  async addAll(paths: string[]): Promise<void> {
    const existing = paths.filter((p) => existsSync(join(this.repoDir, p)));
    if (existing.length === 0) return;
    await this.git.raw(['add', '-A', '--', ...existing]);
  }

  /** True when HEAD's index tracks at least one file under the path. */
  async hasTracked(path: string): Promise<boolean> {
    const out = await this.git.raw(['ls-files', '--', path]);
    return out.trim().length > 0;
  }

  /** `git rm -r -q --` the given repo-relative paths. */
  async removeTracked(paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.git.raw(['rm', '-r', '-q', '--', ...paths]);
  }

  /** Commit whatever is staged with the exact message. */
  async commit(message: string): Promise<void> {
    // simple-git resolves (with an empty hash) instead of rejecting when the
    // commit is blocked, e.g. by a hook — surface that as a failure.
    const result = await this.git.commit(message);
    if (!result.commit) {
      throw new Error(`git commit produced no commit: ${message}`);
    }
  }

  /**
   * Commit-failure rollback, scoped to the given paths only:
   * unstage, restore tracked files from HEAD, delete untracked files.
   */
  async rollbackPaths(paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.git.raw(['reset', '-q', 'HEAD', '--', ...paths]);
    const status = await this.git.status(['--', ...paths]);
    const untracked: string[] = [];
    const tracked: string[] = [];
    for (const f of status.files) {
      (f.index === '?' ? untracked : tracked).push(f.path);
    }
    for (const p of untracked) {
      await rm(join(this.repoDir, p), { recursive: true, force: true });
    }
    if (tracked.length > 0) {
      await this.git.raw(['checkout', '-q', '--', ...tracked]);
    }
  }

  /**
   * Startup recovery, step 2. The crash-recovery invariant:
   * the sidecar is written LAST during publish, so a dirty/untracked sidecar
   * marks a publish that reached its final write — commit it forward; dirty
   * artifact files under a clean-in-HEAD (or absent) sidecar mark an
   * interrupted first-publish or overwrite — roll them back.
   *
   * Gallery mutations span multiple artifact sidecars. Their gallery sidecar
   * is the transaction completion marker: artifact changes owned by a gallery
   * commit forward only when that gallery sidecar is also dirty. Otherwise a
   * crash occurred before the final write and every related path rolls back.
   */
  async recover(): Promise<void> {
    return this.withMutex(async () => {
      const status = await this.git.status();
      const dirty = status.files;

      const isArtifactSidecar = (p: string) => p.startsWith('.index/') && p.endsWith('.json');
      const isGallerySidecar = (p: string) => p.startsWith('.galleries/') && p.endsWith('.json');
      // `.index/{project}/{name}.json` → `{project}/{name}` (= the artifact path)
      const artifactOfSidecar = (p: string) => p.slice('.index/'.length, -'.json'.length);
      // `.galleries/{project}/{name}.json` → `{project}/{name}` (= gallery key)
      const galleryOfSidecar = (p: string) => p.slice('.galleries/'.length, -'.json'.length);
      // any repo path → its owning artifact path `{project}/{name}`
      const artifactOfFile = (p: string) => {
        const segs = p.split('/');
        return segs.length >= 2 ? `${segs[0]}/${segs[1]}` : p;
      };

      const dirtyGalleryKeys = new Set<string>();
      const validDirtyGallerySidecars = new Set<string>();
      for (const sidecar of dirty.filter((f) => isGallerySidecar(f.path))) {
        const key = galleryOfSidecar(sidecar.path);
        try {
          const abs = join(this.repoDir, sidecar.path);
          const raw = existsSync(abs)
            ? await readFile(abs, 'utf8')
            : await this.git.raw(['show', `HEAD:${sidecar.path}`]);
          const parsed = parseGalleryMeta(JSON.parse(raw));
          if (parsed === null || `${parsed.project}/${parsed.name}` !== key) {
            continue;
          }
          validDirtyGallerySidecars.add(sidecar.path);
          dirtyGalleryKeys.add(key);
        } catch {
          // A truncated or otherwise invalid marker means the transaction did
          // not complete. Its gallery-owned artifact changes must roll back.
        }
      }
      const dirtyArtifactSidecars = dirty.filter((f) => isArtifactSidecar(f.path));
      const galleryOwnerByArtifact = new Map<string, string | null | undefined>();

      for (const sidecar of dirtyArtifactSidecars) {
        const artifact = artifactOfSidecar(sidecar.path);
        let raw: string;
        try {
          const abs = join(this.repoDir, sidecar.path);
          raw = existsSync(abs)
            ? await readFile(abs, 'utf8')
            : await this.git.raw(['show', `HEAD:${sidecar.path}`]);
          const parsed = JSON.parse(raw) as {
            gallery?: { project?: unknown; name?: unknown };
          };
          const owner = parsed.gallery;
          galleryOwnerByArtifact.set(
            artifact,
            typeof owner?.project === 'string' && typeof owner.name === 'string'
              ? `${owner.project}/${owner.name}`
              : null,
          );
        } catch {
          // An unreadable artifact sidecar is never safe to commit forward.
          galleryOwnerByArtifact.set(artifact, undefined);
        }
      }

      const shouldCommitArtifact = (artifact: string): boolean => {
        if (!galleryOwnerByArtifact.has(artifact)) return false;
        const owner = galleryOwnerByArtifact.get(artifact);
        if (owner === undefined) return false;
        return owner === null || dirtyGalleryKeys.has(owner);
      };

      // A thread rewritten by an interrupted publish must parse before the
      // publish may commit forward; otherwise the whole transaction rolls back.
      const invalidThreadOwners = new Set<string>();
      for (const f of dirty) {
        if (!f.path.startsWith('.comments/') || !f.path.endsWith('.json')) continue;
        const abs = join(this.repoDir, f.path);
        if (!existsSync(abs)) continue;
        try {
          JSON.parse(await readFile(abs, 'utf8'));
        } catch {
          invalidThreadOwners.add(artifactOfFile(f.path.slice('.comments/'.length)));
        }
      }
      const commitForward = (artifact: string) => shouldCommitArtifact(artifact) && !invalidThreadOwners.has(artifact);

      const toStage: string[] = [];
      const toRollback: string[] = [];
      const stageIfNeeded = (file: (typeof dirty)[number]): void => {
        // A path changed only in the index (not the working tree) is already
        // staged. Re-adding a staged deletion by its now-missing path makes git
        // reject the pathspec, so only add paths with an unstaged component.
        if (file.working_dir !== ' ') toStage.push(file.path);
      };
      for (const f of dirty) {
        // Placement commits only with a document that itself commits forward.
        if (f.path === '.organization.json' && dirtyArtifactSidecars.some(sc=>commitForward(artifactOfSidecar(sc.path)))) {
          try {
            organizationSchema.parse(JSON.parse(await readFile(join(this.repoDir,f.path),'utf8')));
            stageIfNeeded(f);
          } catch { toRollback.push(f.path); }
        } else if (f.path.startsWith('.comments/')) {
          // Threads follow their document's transaction: a publish rewrites
          // or deletes them before its sidecar marker, so they commit forward
          // exactly when the owning artifact does. A standalone comment write
          // leaves the sidecar clean, so it rolls back. Temp files never stay.
          const owner = artifactOfFile(f.path.slice('.comments/'.length));
          if (!f.path.endsWith('.tmp') && commitForward(owner)) stageIfNeeded(f);
          else toRollback.push(f.path);
        } else if (isGallerySidecar(f.path)) {
          if (validDirtyGallerySidecars.has(f.path)) stageIfNeeded(f);
          else toRollback.push(f.path);
        } else if (isArtifactSidecar(f.path)) {
          if (commitForward(artifactOfSidecar(f.path))) stageIfNeeded(f);
          else toRollback.push(f.path);
        } else if (commitForward(artifactOfFile(f.path))) {
          stageIfNeeded(f);
        } else {
          toRollback.push(f.path);
        }
      }
      if (toStage.length > 0) await this.git.raw(['add', '-A', '--', ...toStage]);
      if (toRollback.length > 0) await this.rollbackPaths(toRollback);

      // Clean sidecars in HEAD whose artifact files are missing on disk
      // (checked AFTER rollback, which restores tracked deletions) ⇒ git rm.
      let headSidecars: string[] = [];
      try {
        const out = await this.git.raw(['ls-tree', '-r', '--name-only', 'HEAD', '--', '.index']);
        headSidecars = out.split('\n').filter((l) => l.length > 0);
      } catch {
        // unborn HEAD — nothing committed yet
      }
      const dirtyPaths = new Set(dirty.map((f) => f.path));
      const orphanSidecars = headSidecars.filter(
        (sc) =>
          !dirtyPaths.has(sc) && !existsSync(join(this.repoDir, artifactOfSidecar(sc))),
      );
      if (orphanSidecars.length > 0) {
        await this.git.raw(['rm', '-q', '--', ...orphanSidecars]);
      }

      const staged = (await this.git.raw(['diff', '--cached', '--name-only'])).trim();
      if (staged.length > 0) {
        await this.git.commit('recover: startup reconciliation');
        this.schedulePush();
      }
    });
  }

  /**
   * mark dirty and ensure exactly one background push loop is running.
   * No-op when push is disabled. Never blocks or rejects.
   */
  schedulePush(): void {
    if (!this.remote || this.closed) return;
    this.pushPending = true;
    if (this.pushRunning) return;
    this.pushRunning = true;
    void this.runPushLoop().finally(() => {
      this.pushRunning = false;
      // a schedulePush that landed between loop exit and here must not be lost
      if (this.pushPending && !this.closed) this.schedulePush();
    });
  }

  private async runPushLoop(): Promise<void> {
    let attempt = 0;
    while (this.pushPending && !this.closed) {
      this.pushPending = false;
      try {
        await this.git.push('origin', this.branch);
        attempt = 0;
        this.unpushedCache = null;
      } catch (e) {
        this.pushPending = true;
        const waitMs = Math.min(this.backoffBaseMs * 2 ** attempt, PUSH_BACKOFF_CAP_MS);
        attempt += 1;
        if (attempt === 1) {
          const msg = e instanceof Error ? e.message.split('\n')[0] : String(e);
          console.error(`git push failed, retrying with backoff: ${msg}`);
        }
        await this.sleep(waitMs);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.wakeSleep = resolve;
      this.sleepTimer = setTimeout(() => {
        this.wakeSleep = null;
        this.sleepTimer = null;
        resolve();
      }, ms);
      this.sleepTimer.unref();
    });
  }

  /**
   * `git rev-list origin/{branch}..HEAD --count`; null when push is disabled
   * or the remote ref is unknown. Cached 60 s.
   */
  async unpushedCount(): Promise<number | null> {
    if (!this.remote) return null;
    const t = this.now();
    if (this.unpushedCache && t - this.unpushedCache.at < UNPUSHED_CACHE_MS) {
      return this.unpushedCache.value;
    }
    let value: number | null;
    try {
      const out = await this.git.raw(['rev-list', `origin/${this.branch}..HEAD`, '--count']);
      value = Number.parseInt(out.trim(), 10);
    } catch {
      value = null;
    }
    this.unpushedCache = { at: t, value };
    return value;
  }

  /** Stop the push loop (tests + shutdown). */
  close(): void {
    this.closed = true;
    if (this.sleepTimer) clearTimeout(this.sleepTimer);
    this.sleepTimer = null;
    this.wakeSleep?.();
    this.wakeSleep = null;
  }
}
