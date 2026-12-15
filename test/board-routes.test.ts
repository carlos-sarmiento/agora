import { afterEach, beforeEach, expect, it } from "vitest";
import { makeHarness, type Harness } from "./harness.js";
import { buildApp } from "../src/server.js";
import { Staging } from "../src/staging.js";
import { DEFAULT_ALLOWED_EXTENSIONS, mimeFor } from "../src/names.js";
import type { Config } from "../src/config.js";
import { BOARD_BOXES, boardGlb, boardManifest } from "./board-glb.js";
let h: Harness;
beforeEach(async () => {
  h = await makeHarness({ remote: "none" });
});
afterEach(async () => {
  await h.cleanup();
});
function app() {
  const config: Config = {
    public_origin: "http://localhost:8700", port: 8700, data_dir: h.root, content_expiration_enabled: false,
    default_ttl: 604800000, max_ttl: 2592000000, staging_claim: 1800000, max_upload_mb: 32,
    allowed_extensions: [...DEFAULT_ALLOWED_EXTENSIONS],
    git: { remote: "", branch: "master", ssh_key_path: "" },
    agents: [{ name: "test", token: "test-token-123456789" }],
  };
  return buildApp({ config, store: h.store, gitops: h.gitops, staging: new Staging({ stagingDir: h.root + "/staging", claimMs: 1800000 }), repoDir: h.repoDir, version: "test", now: h.now }).app;
}
it("accepts .glb by default and opens it in the board viewer with the original bytes on ?raw=1", async () => {
  expect(DEFAULT_ALLOWED_EXTENSIONS).toContain("glb");
  expect(mimeFor("glb")).toBe("model/gltf-binary");
  const bytes = boardGlb(boardManifest(), BOARD_BOXES);
  await h.store.publish({ project: "boards", name: "demo.glb", content: bytes, description: "Board", ttl_days: 7 }, "test");
  const server = app();
  const page = await server.request("/boards/demo.glb");
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain('class="pcb-viewer"');
  expect(html).toContain('data-src="/boards/demo.glb?raw=1"');
  // Versioned so a cached viewer is never paired with a newer board format.
  expect(html).toMatch(/\/assets\/board-viewer\.js\?v=[\w-]+"/);
  expect(html).toMatch(/\/assets\/board-viewer\.css\?v=[\w-]+"/);
  expect(html).toContain('href="/boards/demo.glb?raw=1" download');
  const raw = await server.request("/boards/demo.glb?raw=1");
  expect(raw.status).toBe(200);
  expect(raw.headers.get("content-type")).toBe("model/gltf-binary");
  expect(raw.headers.get("content-security-policy")).toBeNull();
  expect(Buffer.from(await raw.arrayBuffer())).toEqual(bytes);
});
it("escapes the artifact name in the viewer page", async () => {
  await h.store.publish({ project: "boards", name: "a.glb", content: boardGlb(undefined, BOARD_BOXES), description: "x", ttl_days: 7, display_name: '<img src=x onerror=alert(1)>' } as never, "test");
  const html = await (await app().request("/boards/a.glb")).text();
  expect(html).not.toContain("<img src=x");
});
