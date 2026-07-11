// Boot (order): load config (exit 1 on ConfigError, D40) → gitops init
// → staging reload → recover → rebuildIndex → sweep once → serve. Web routes
// beyond /mcp, /upload, and the P2 raw-bytes branch are P4/P5.

import { readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { ConfigError, loadConfig } from './config.js';
import { GitOps } from './gitops.js';
import { Store } from './store.js';
import { Staging } from './staging.js';
import { createRenderer } from './render.js';
import { buildApp } from './server.js';

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function main(): Promise<void> {
  const configPath = process.env.ARTIFACTS_CONFIG ?? '/data/config/artifacts.yaml';

  let config;
  try {
    config = loadConfig(configPath);
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`${e.message}\n`);
      process.exit(1);
    }
    throw e;
  }

  const repoDir = `${config.data_dir}/artifacts`;
  const cacheDir = `${config.data_dir}/cache`;
  const stagingDir = `${config.data_dir}/staging`;
  const now = () => Date.now();

  const gitops = new GitOps({
    repoDir,
    branch: config.git.branch,
    remote: config.git.remote,
    sshKeyPath: config.git.ssh_key_path,
    now,
  });
  await gitops.init();

  // The Shiki highlighter singleton is built once at boot and shared by
  // publish-time cache writes and on-demand re-renders.
  const renderer = await createRenderer();

  const store = new Store({ gitops, repoDir, cacheDir, config, renderer, now });
  const staging = new Staging({
    stagingDir,
    claimMinutes: config.staging_claim_minutes,
    now,
  });

  // startup order.
  await staging.reload(); // (1)
  await gitops.recover(); // (2)
  await store.rebuildIndex(); // (3)
  await store.sweep(); // (4) one sweep at boot
  await staging.purge();

  const app = buildApp({ config, store, staging, repoDir, version: readVersion(), now });

  serve({ fetch: app.fetch, port: config.port }, (info) => {
    process.stdout.write(`artifacts listening on :${info.port}\n`);
  });
}

main().catch((e) => {
  process.stderr.write(`fatal: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
  process.exit(1);
});
