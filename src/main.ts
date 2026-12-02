import { AgoraTransfers } from './file-transfers.js';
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
import { buildApp, NODE_SERVER_OPTIONS } from './server.js';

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
  const configPath = process.env.AGORA_CONFIG ?? '/run/agora/config.yaml';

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
    claimMs: config.staging_claim,
    now,
  });

  const transfers = config.nebartva ? await AgoraTransfers.create(config) : undefined;
  const { app, sweeper, knowledge } = buildApp({
    transfers,
    config,
    gitops,
    store,
    staging,
    repoDir,
    version: readVersion(),
    now,
  });

  // startup order.
  await staging.reload(); // (1)
  await gitops.recover(); // (2)
  await store.rebuildIndex(); // (3)
  await sweeper.runSweep(); // (4) one sweep at boot (expire batch + staging purge, D30)

  // The socket peer is the whole trust boundary for gateway login
  // (human-auth trusts Remote-* only from browser.trusted_proxy_ips), so this
  // listener must never rewrite the client address from X-Forwarded-For or
  // Forwarded: no trust-proxy / RealIP / ProxyFix handling here or in the
  // image CMD, and no forwarded-header parsing anywhere in the app.
  serve({ fetch: app.fetch, port: config.port, serverOptions: NODE_SERVER_OPTIONS }, (info) => {
    // Install the recurring sweep timer once the server is up.
    sweeper.start();
    if (transfers) setInterval(() => { void transfers.engine.cleanup().catch(() => process.stderr.write('Transfer cleanup failed; will retry\n')); }, 60_000).unref();
    void knowledge.refresh().catch(() => process.stderr.write('Search indexing failed; will retry\n'));
    setInterval(() => { void knowledge.refresh().catch(() => undefined); }, 30000).unref(); // setInterval(sweep, 600_000).unref()
    process.stdout.write(`artifacts listening on :${info.port}\n`);
  });
}

main().catch((e) => {
  process.stderr.write(`fatal: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
  process.exit(1);
});
