import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { GitOps } from '../src/gitops.js';

// Boot with the default `git.ssh_key_path`. simple-git v4 rejects a guarded
// GIT_* variable passed through .env() unless it is named in allowEnvironment,
// which stopped startup (GitOps.init() is awaited before the server listens).
// These tests run the keyed GitOps branch the way src/main.ts does.

const REMOTE = 'git@git.example.com:example/agora-boot-test.git';
const SAVED = { ...process.env };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agora-gitops-ssh-'));
});

afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in SAVED)) delete process.env[k];
  Object.assign(process.env, SAVED);
  rmSync(root, { recursive: true, force: true });
});

/** Config as an operator would write it: no git.ssh_key_path, so the default applies. */
function defaultKeyConfig() {
  const path = join(root, 'agora.yaml');
  writeFileSync(
    path,
    [
      'public_origin: http://localhost:8700',
      'data_dir: ' + root,
      'git:',
      '  remote: ' + REMOTE,
      'agents:',
      '  boot-agent:',
      '    token: plaintext-token-0123456789',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  return loadConfig(path);
}

async function waitFor(path: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    if (existsSync(path)) {
      const text = readFileSync(path, 'utf8');
      if (text.includes('--END--')) return text;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('fake ssh was never invoked');
}

describe('GitOps boot with the default SSH key path', () => {
  it('defaults to a non-empty key path and boots without rejecting the git environment', async () => {
    const config = defaultKeyConfig();
    expect(config.git.ssh_key_path).toBe('/data/config/deploy_key');

    const repoDir = join(root, 'artifacts');
    const gitops = new GitOps({
      repoDir,
      branch: config.git.branch,
      remote: config.git.remote,
      sshKeyPath: config.git.ssh_key_path,
    });
    await gitops.init();
    gitops.close();

    expect(execFileSync('git', ['-C', repoDir, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim()).toBe(REMOTE);
    expect(execFileSync('git', ['-C', repoDir, 'log', '--format=%s'], { encoding: 'utf8' }).trim()).toBe('init: artifacts repository');
  });

  it('hands the ssh child only an allowlisted environment', async () => {
    const config = defaultKeyConfig();
    const bin = join(root, 'bin');
    const out = join(root, 'ssh-out.txt');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ssh'), '#!/bin/sh\n{ echo "ARGS=$*"; env; echo --END--; } > ' + out + '\nexit 255\n');
    chmodSync(join(bin, 'ssh'), 0o755);

    process.env.PATH = bin + ':' + SAVED.PATH;
    process.env.AGORA_TEST_SECRET = 'must-not-reach-ssh';
    process.env.EDITOR = 'vi';
    process.env.GIT_ASKPASS = '/bin/false';
    process.env.SSH_ASKPASS = '/bin/false';

    const gitops = new GitOps({
      repoDir: join(root, 'artifacts'),
      branch: config.git.branch,
      remote: config.git.remote,
      sshKeyPath: config.git.ssh_key_path,
      backoffBaseMs: 100,
    });
    await gitops.init();
    gitops.schedulePush();
    const seen = await waitFor(out);
    gitops.close();

    expect(seen).toContain('ARGS=-i /data/config/deploy_key -o StrictHostKeyChecking=accept-new');
    expect(seen).toContain('git@git.example.com');
    expect(seen).toContain('GIT_SSH_COMMAND=ssh -i /data/config/deploy_key -o StrictHostKeyChecking=accept-new');
    expect(seen).toContain('GIT_TERMINAL_PROMPT=0');
    // git prepends its exec path, so only check that our PATH was inherited.
    expect(seen).toMatch(new RegExp('^PATH=.*' + bin + ':', 'm'));
    expect(seen).toContain('HOME=');
    expect(seen).not.toContain('AGORA_TEST_SECRET');
    expect(seen).not.toMatch(/^(EDITOR|GIT_ASKPASS|SSH_ASKPASS)=/m);
  });
});
