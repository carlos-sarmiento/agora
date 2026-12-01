// Synthetic-only browser fixture. No production credentials or data are used.
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { ZipFile } from "yazl";
import { serve } from "@hono/node-server";
import { GitOps } from "../src/gitops.js";
import { Store } from "../src/store.js";
import { Staging } from "../src/staging.js";
import { buildApp } from "../src/server.js";
import { DEFAULT_ALLOWED_EXTENSIONS } from "../src/names.js";
import { createRenderer } from "../src/render.js";
import type { Config } from "../src/config.js";

export async function startBundleFixture(
  opts: {
    port?: number;
    host?: string;
    publicUrl?: string;
    faviconAuthTrap?: boolean;
    staticServing?: boolean;
    markdown?: boolean;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "agora-bundle-browser-")),
    repoDir = join(root, "repo");
  await mkdir(repoDir);
  const config: Config = {
    sites_public_origin: opts.staticServing ? "http://localhost" : undefined,
    public_origin: opts.publicUrl ?? "http://localhost",
    port: 8700,
    data_dir: root,
    content_expiration_enabled: false,
    default_ttl: 7 * 86_400_000,
    max_ttl: 30 * 86_400_000,
    staging_claim: 30 * 60_000,
    max_upload_mb: 32,
    allowed_extensions: [...DEFAULT_ALLOWED_EXTENSIONS],
    git: { remote: "", branch: "master", ssh_key_path: "" },
    agents: [{ name: "synthetic-fixture", token: randomUUID() }],
    browser: { issuer: "https://id.example.test", trusted_proxy_ips: ["127.0.0.1"], allowed_groups: ["admins"] },
  };
  const now = () => Date.now(),
    gitops = new GitOps({ repoDir, branch: "master", now });
  await gitops.init();
  const store = new Store({
    gitops,
    repoDir,
    cacheDir: join(root, "cache"),
    config,
    renderer: opts.markdown ? await createRenderer() : undefined,
    now,
  });
  await store.rebuildIndex();
  const staging = new Staging({
    stagingDir: join(root, "staging"),
    claimMs: 30 * 60_000,
    now,
  });
  await staging.reload();
  const files: Record<string, Buffer> = {
    "index.html": Buffer.from(
      `<!doctype html><html><head><meta charset="utf-8"><title>Synthetic Agora bundle sandbox fixture</title><link rel="stylesheet" href="assets/site.css"><script src="classic.js" defer></script><script type="module" src="main.js"></script></head><body><h1>Synthetic bundle sandbox fixture</h1><p id="classic">pending</p><p id="module">pending</p><p id="data">pending</p><p id="storage">pending</p><p id="library">pending</p><p id="write">pending</p><p id="font">pending</p><img id="logo" src="assets/logo.svg" alt="Synthetic square"><audio id="media" preload="metadata" src="assets/tone.wav" controls></audio></body></html>`,
    ),
    "assets/site.css": Buffer.from(
      '@import "./color.css"; @font-face{font-family:Fixture;src:url(./font.woff2)} body{font-family:Fixture,sans-serif} #data{background-image:url(./logo.svg)}',
    ),
    "assets/color.css": Buffer.from("#data{color:rgb(10,20,30)}"),
    "assets/logo.svg": Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="green"/></svg>',
    ),
    "assets/font.woff2": await readFile(
      join(
        import.meta.dirname,
        "..",
        "public",
        "fonts",
        "source-sans-3-latin.woff2",
      ),
    ),
    "data.json": Buffer.from('{"message":"JSON fetch worked","value":42}'),
    "helper.js": Buffer.from("export const answer=42;"),
    "main.js": Buffer.from(
      'import {answer} from "./helper.js"; document.getElementById("module").textContent="module "+answer;',
    ),
    "classic.js":
      Buffer.from(`document.getElementById('classic').textContent='classic executed';
try {localStorage.setItem('fixture','forbidden');document.getElementById('storage').textContent='UNSAFE storage allowed';} catch(e){document.getElementById('storage').textContent='storage denied';}
fetch('./data.json').then(r=>r.json()).then(d=>{document.getElementById('data').textContent=d.message+' '+d.value;}).catch(e=>{document.getElementById('data').textContent='data failed: '+e.name;});
fetch('/library',{credentials:'include'}).then(r=>r.text()).then(()=>{document.getElementById('library').textContent='UNSAFE library readable';}).catch(()=>{document.getElementById('library').textContent='library blocked';});
fetch('/api/organization',{method:'POST',credentials:'include',headers:{'Content-Type':'text/plain'},body:JSON.stringify({action:'create_folder',project:'fixture',folder:'must-not-exist'})}).then(r=>r.text()).then(()=>{document.getElementById('write').textContent='UNSAFE write readable';}).catch(()=>{document.getElementById('write').textContent='write blocked';});
document.fonts.load('16px Fixture').then(f=>{document.getElementById('font').textContent=f.length?'font loaded':'font absent';}).catch(()=>{document.getElementById('font').textContent='font failed';});`),
  };
  const wav = Buffer.alloc(44 + 1600);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(1600, 40);
  files["assets/tone.wav"] = wav;
  async function publish(
    members: Record<string, Buffer> = files,
    name = "report",
    overwrite = false,
  ) {
    const zip = new ZipFile();
    for (const [file, bytes] of Object.entries(members))
      zip.addBuffer(bytes, file);
    zip.end();
    const chunks: Buffer[] = [];
    for await (const c of zip.outputStream) chunks.push(Buffer.from(c));
    const bin = join(root, randomUUID() + ".bin"),
      claimed = bin + ".claimed";
    await writeFile(bin, Buffer.concat(chunks));
    const result = await store.publish(
      {
        project: "fixture",
        name,
        description: "Synthetic browser verification only",
        ttl_days: 7,
        kind: "static_site",
        overwrite,
        bundleStaged: { binPath: bin, claimedPath: claimed },
      },
      "synthetic-fixture",
    );
    await rm(claimed, { force: true });
    return result;
  }
  async function publishFile(name: string, content: string | Buffer) {
    return store.publish(
      {
        project: "fixture",
        name,
        description: "Synthetic browser verification only",
        ttl_days: 7,
        content: Buffer.isBuffer(content) ? content : Buffer.from(content),
      },
      "synthetic-fixture",
    );
  }
  await publish();
  await publish(
    {
      "index.html": Buffer.from(
        '<script src="https://example.org/remote.js"></script>',
      ),
    },
    "unsupported",
  );
  if (opts.faviconAuthTrap) {
    await publish(
      {
        "index.html": Buffer.from(
          '<link rel="icon" href="/favicon.ico?control=1"><p id="icon-control">Icon control</p>',
        ),
      },
      "icon-control",
    );
    await publish(
      { "index.html": Buffer.from('<p id="icon-control">Icon control</p>') },
      "icon-implicit",
    );
  }
  const app = buildApp({
    config,
    gitops,
    store,
    staging,
    repoDir,
    version: "fixture",
    now,
  });
  const server = serve({
    fetch: app.app.fetch,
    hostname: "127.0.0.1",
    port: 0,
  });
  if (!server.listening)
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
  const address = server.address() as AddressInfo;
  const inner = `http://127.0.0.1:${address.port}`;
  const requests: { path: string; method: string; status: number }[] = [];
  async function snapshot() {
    const hashes: Record<string, string> = {};
    for (const file of Object.keys(files))
      hashes[file] = createHash("sha256")
        .update(await readFile(join(repoDir, "fixture", "report", file)))
        .digest("hex");
    return {
      hashes,
      head: execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim(),
      organization: existsSync(join(repoDir, ".organization.json"))
        ? await readFile(join(repoDir, ".organization.json"), "utf8")
        : null,
      requests: [...requests],
    };
  }
  const proxy = createServer(async (req, res) => {
    try {
      if (req.url === "/fixture/state") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(await snapshot()));
        return;
      }
      const path = new URL(req.url ?? "/", "http://fixture.local").pathname;
      if (
        opts.faviconAuthTrap &&
        [
          "/favicon.ico",
          "/fixture/auth-signin",
          "/fixture/auth-portal",
        ].includes(path)
      ) {
        const status = path === "/fixture/auth-portal" ? 401 : 303;
        requests.push({ path, method: req.method ?? "GET", status });
        res.statusCode = status;
        if (status === 303)
          res.setHeader(
            "Location",
            path === "/favicon.ico"
              ? "/fixture/auth-signin"
              : "/fixture/auth-portal",
          );
        res.end("Synthetic unauthenticated icon challenge");
        return;
      }
      if (opts.staticServing && req.headers.cookie !== 'fixture_session=authenticated') {
        res.statusCode = 401;
        res.end('Synthetic login required');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = Buffer.concat(chunks);
      const headers = new Headers();
      // A real reverse proxy preserves Host, and the forward-auth gateway inserts its
      // verified human identity (synthetic values only).
      if (req.headers.host) headers.set("host", req.headers.host);
      headers.set("remote-kind", "human");
      headers.set("remote-issuer", "https://id.example.test");
      headers.set("remote-user", "00000000-0000-4000-8000-000000000001");
      headers.set("remote-session", "synthetic-session");
      headers.set("remote-groups", "admins");
      if (req.headers.origin) headers.set("origin", req.headers.origin);
      if (req.headers["content-type"])
        headers.set("content-type", req.headers["content-type"]);
      const response = await new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        // A real reverse proxy preserves Host and range/conditional headers.
        // Node's fetch can replace Host, masking the origin routing boundary.
        for (const name of ['range', 'if-range', 'x-csrf-token', 'sec-fetch-site']) {
          const value = req.headers[name];
          if (typeof value === 'string') headers.set(name, value);
        }
        const upstream = httpRequest(inner + (req.url ?? '/'), {
          method: req.method ?? 'GET', headers: Object.fromEntries(headers),
        }, (reply) => {
          const parts: Buffer[] = [];
          reply.on('data', part => parts.push(Buffer.from(part)));
          reply.on('error', reject);
          reply.on('end', () => resolve({ status: reply.statusCode!, headers: reply.headers, body: Buffer.concat(parts) }));
        });
        upstream.on('error', reject);
        upstream.end(body.length ? body : undefined);
      });
      requests.push({ path: (req.url ?? '/').slice(0, 300), method: req.method ?? 'GET', status: response.status });
      if (requests.length > 500) requests.shift();
      res.statusCode = response.status;
      for (const [name, value] of Object.entries(response.headers))
        if (value !== undefined) res.setHeader(name, value);
      res.end(response.body);
    } catch {
      res.statusCode = 500;
      res.end("Synthetic fixture request failed");
    }
  });
  await new Promise<void>((resolve) =>
    proxy.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", resolve),
  );
  const outer = proxy.address() as AddressInfo;
  const base = `http://127.0.0.1:${outer.port}`;
  if (!opts.publicUrl) config.public_origin = base;
  const staticBase = `http://localhost:${outer.port}`;
  if (opts.staticServing) config.sites_public_origin = staticBase;
  return {
    base,
    staticBase,
    agentToken: config.agents[0]!.token,
    inner,
    files,
    publish,
    publishFile,
    snapshot,
    repoDir,
    store,
    async close() {
      await new Promise<void>((r) => proxy.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
      await app.knowledge.close();
      gitops.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
