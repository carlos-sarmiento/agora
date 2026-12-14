import { afterEach, beforeEach, expect, it } from "vitest";
import { makeHarness, type Harness } from "./harness.js";
import { buildApp } from "../src/server.js";
import { Staging } from "../src/staging.js";
import { DEFAULT_ALLOWED_EXTENSIONS, mimeFor } from "../src/names.js";
import type { Config } from "../src/config.js";
let h: Harness;
beforeEach(async () => {
  h = await makeHarness({ remote: "none" });
});
afterEach(async () => {
  await h.cleanup();
});
function app(protectedBrowser = false) {
  const config: Config = {
    public_origin: "http://localhost:8700",
    port: 8700,
    data_dir: h.root,
    content_expiration_enabled: false,
    default_ttl: 604800000,
    max_ttl: 2592000000,
    staging_claim: 1800000,
    max_upload_mb: 32,
    allowed_extensions: [...DEFAULT_ALLOWED_EXTENSIONS],
    git: { remote: "", branch: "master", ssh_key_path: "" },
    agents: [{ name: "test", token: "test-token-123456789" }],
    ...(protectedBrowser
      ? { browser: { issuer: "https://id.example.test", trusted_proxy_ips: ["127.0.0.1"], allowed_groups: ["admins"] } }
      : {}),
  };
  return buildApp({
    config,
    store: h.store,
    gitops: h.gitops,
    staging: new Staging({ stagingDir: h.root + "/staging", claimMs: 1800000 }),
    repoDir: h.repoDir,
    version: "test",
    now: h.now,
  }).app;
}
it.each(["stl", "3mf"])(
  "stores original %s bytes and keeps download available when preview fails",
  async (ext) => {
    const bytes = Buffer.from("invalid geometry preserved verbatim\0");
    await h.store.publish(
      {
        project: "models",
        name: "part." + ext,
        content: bytes,
        description: "Model",
        ttl_days: 7,
      },
      "test",
    );
    const server = app();
    const page = await server.request("/models/part." + ext);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("model-viewer");
    // The viewer reads the binary preview format; a versioned URL keeps a
    // cached pre-binary script from being reused after deploy.
    expect(html).toMatch(/\/assets\/model-viewer\.js\?v=[\w-]+"/);
    const raw = await server.request("/models/part." + ext + "?raw=1");
    expect(raw.headers.get("content-type")).toBe(mimeFor(ext));
    expect(Buffer.from(await raw.arrayBuffer())).toEqual(bytes);
    const preview = await server.request("/models/part." + ext + "?preview=1");
    expect(preview.status).toBe(422);
    expect(((await preview.json()) as { error: string }).error).toBeTruthy();
    expect(
      Buffer.from(
        await (
          await server.request("/models/part." + ext + "?raw=1")
        ).arrayBuffer(),
      ),
    ).toEqual(bytes);
  },
);
it("protects viewer, preview and original using existing authentication", async () => {
  await h.store.publish(
    {
      project: "models",
      name: "part.stl",
      content: Buffer.from("invalid"),
      description: "Model",
      ttl_days: 7,
    },
    "test",
  );
  const server = app(true);
  for (const suffix of ["", "?preview=1", "?raw=1"])
    expect((await server.request("/models/part.stl" + suffix)).status).toBe(
      401,
    );
});
it("advertises formats without changing configured allowlist semantics", () => {
  expect(DEFAULT_ALLOWED_EXTENSIONS).toContain("stl");
  expect(DEFAULT_ALLOWED_EXTENSIONS).toContain("3mf");
  expect(mimeFor("stl")).toBe("model/stl");
  expect(mimeFor("3mf")).toBe("model/3mf");
});
it("serves a successful preview as compact binary geometry", async () => {
  const b = Buffer.alloc(134);
  b.writeUInt32LE(1, 80);
  [0, 0, 0, 10, 0, 0, 0, 10, 5].forEach((n, i) => b.writeFloatLE(n, 96 + i * 4));
  await h.store.publish(
    { project: "models", name: "ok.stl", content: b, description: "Model", ttl_days: 7 },
    "test",
  );
  const res = await app().request("/models/ok.stl?preview=1");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/octet-stream");
  const body = Buffer.from(await res.arrayBuffer());
  expect(body.readUInt32LE(0)).toBe(0x31504741);
  const size = body.readUInt32LE(4);
  expect(JSON.parse(body.subarray(8, 8 + size).toString())).toMatchObject({
    objects: 1,
    triangles: 1,
  });
  expect(body.length).toBe(8 + size + 36);
});
