import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  symlink,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  renderBundleHtml,
  BUNDLE_RENDER_LIMITS,
  EMBEDDED_BUNDLE_FAVICON,
} from "../src/bundle-render.js";
let parent: string, root: string;
beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), "agora-embed-"));
  root = join(parent, "bundle");
  await mkdir(root);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(parent, { recursive: true, force: true });
});
async function file(name: string, value: string | Buffer) {
  const path = join(root, name);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, value);
}
async function page(html: string) {
  await file("index.html", html);
  return renderBundleHtml({ rootDir: root, entryPath: "index.html" });
}
describe("bounded self-contained bundle views", () => {
  it("declares an embedded favicon when the report has none", async () => {
    const original = "<p>Report content</p>";
    const { html } = await page(original);
    expect(html).toContain(`rel="icon" href="${EMBEDDED_BUNDLE_FAVICON}"`);
    expect(await readFile(join(root, "index.html"), "utf8")).toBe(original);
  });
  it.each([
    "/favicon.ico",
    "../favicon.ico",
    "https://example.org/favicon.ico",
    "missing.ico",
    "#icon",
    "",
  ])("does not fail the report for optional icon %s", async (href) => {
    const { html } = await page(
      `<link rel="icon" href="${href}"><p>Report content</p>`,
    );
    expect(html).toContain("Report content");
    expect(html).toContain(`href="${EMBEDDED_BUNDLE_FAVICON}"`);
    expect(html).not.toContain(`href="${href}"`);
  });
  it("keeps icon file limits and symlink containment mandatory", async () => {
    await file("large.ico", Buffer.alloc(BUNDLE_RENDER_LIMITS.fileBytes + 1));
    await expect(page('<link rel="icon" href="large.ico">')).rejects.toThrow(
      /limit/,
    );
    await writeFile(
      join(parent, "outside.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
    );
    await symlink(join(parent, "outside.svg"), join(root, "linked.svg"));
    await expect(page('<link rel="icon" href="linked.svg">')).rejects.toThrow(
      /outside|Symlink/,
    );
  });
  it("keeps a fallback when icon metadata was removed as a resource hint", async () => {
    const { html } = await page(
      '<link rel="preload icon" href="/favicon.ico"><p>Report</p>',
    );
    expect(html).toContain(`rel="icon" href="${EMBEDDED_BUNDLE_FAVICON}"`);
  });
  it("retains valid local and already embedded icons", async () => {
    const uploadedIcon = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="16" height="16" fill="rebeccapurple"/></svg>`;
    await file("icon.svg", uploadedIcon);
    const { html } = await page(
      `<link rel="icon" href="icon.svg"><link rel="apple-touch-icon" href="data:image/png;base64,aGVsbG8=">`,
    );
    const uploadedHref =
      "data:image/svg+xml;base64," +
      Buffer.from(uploadedIcon).toString("base64");
    expect(uploadedHref).not.toBe(EMBEDDED_BUNDLE_FAVICON);
    expect(html).toContain(`rel="icon" href="${uploadedHref}"`);
    expect(html).toContain("data:image/png;base64,aGVsbG8=");
  });
  it("embeds CSS imports, images, fonts, classic scripts, modules and JSON without modifying originals", async () => {
    await file(
      "assets/site.css",
      '@import "./nested.css"; @font-face {font-family:Fixture;src:url(./font.woff2)} .report{background-image:url(./logo.svg)}',
    );
    await file("assets/nested.css", ".report{color:rgb(10,20,30)}");
    await file("assets/font.woff2", Buffer.from([0, 1, 2, 3]));
    await file(
      "assets/logo.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>',
    );
    await file("classic.js", "globalThis.neverExecutedOnServer = true;");
    await file(
      "main.js",
      'import {answer} from "./helper.js"; document.body.dataset.answer=answer;',
    );
    await file("helper.js", "export const answer=42;");
    await file("data.json", '{"value":"embedded"}');
    const original =
      '<!doctype html><link rel="stylesheet" href="assets/site.css"><script src="classic.js" defer></script><script type="module" src="main.js"></script><body class="report"><img src="assets/logo.svg"></body>';
    const { html } = await page(original);
    expect(html).toContain("data:text/css;base64,");
    expect(html).toContain("data:text/javascript;base64,");
    expect(html).toContain('type="module"');
    expect(html).not.toContain('src="main.js"');
    expect(html).toContain("data:image/svg+xml");
    expect(html).toContain("embedded-data");
    expect(
      (globalThis as Record<string, unknown>).neverExecutedOnServer,
    ).toBeUndefined();
    expect(await readFile(join(root, "index.html"), "utf8")).toBe(original);
    expect(await readFile(join(root, "data.json"), "utf8")).toBe(
      '{"value":"embedded"}',
    );
  });
  it("resolves nested HTML and data paths", async () => {
    await file("docs/page.html", '<script src="../classic.js"></script>');
    await file("classic.js", "console.log(1)");
    await file("data.json", "{}");
    const { html } = await renderBundleHtml({
      rootDir: root,
      entryPath: "docs/page.html",
    });
    expect(html).toContain('new URL("../", document.URL)');
    expect(html).toContain("data:text/javascript");
  });
  it("supports inline module imports and CSS style attributes", async () => {
    await file("helper.js", "export const x=1;");
    await file("logo.svg", "<svg/>");
    const { html } = await page(
      '<style>p{background:url(./logo.svg)}</style><script type="module">import {x} from "./helper.js"; document.title=String(x)</script><p style="background:url(./logo.svg)">hello</p>',
    );
    expect(html).toContain("data:image/svg+xml");
    expect(html).not.toContain('from "./helper.js"');
  });
  it.each([
    "https://example.org/x.js",
    "//example.org/x.js",
    "/library",
    "../../service-secret.js",
    "%2e%2e/%2e%2e/service-secret.js",
    "..%2fservice-secret.js",
  ])(
    "rejects nonlocal script dependency %s without remote fetching",
    async (src) => {
      const network = vi.spyOn(globalThis, "fetch");
      await expect(page(`<script src="${src}"></script>`)).rejects.toThrow();
      expect(network).not.toHaveBeenCalled();
    },
  );
  it("rejects missing dependencies with an actionable error", async () => {
    await expect(page('<script src="missing.js"></script>')).rejects.toThrow(
      "missing",
    );
  });
  it("rejects dependency symlinks escaping the root", async () => {
    await writeFile(join(parent, "secret.js"), "SECRET");
    await symlink(join(parent, "secret.js"), join(root, "linked.js"));
    await expect(page('<script src="linked.js"></script>')).rejects.toThrow(
      "outside",
    );
  });
  it("rejects directory symlinks and cannot embed service data in the manifest", async () => {
    await mkdir(join(parent, "service"));
    await writeFile(join(parent, "service", "secret.json"), "SECRET");
    await symlink(join(parent, "service"), join(root, "data"));
    await expect(page("<p>report</p>")).rejects.toThrow("Symlinked");
  });
  it.each([
    "node:fs",
    "some-package",
    "https://example.org/module.js",
    "../../service.js",
  ])("rejects module import %s", async (spec) => {
    await expect(
      page(`<script type="module">import x from "${spec}";</script>`),
    ).rejects.toThrow("bundled safely");
  });
  it("rejects remote CSS and recursive CSS cycles explicitly", async () => {
    await file("a.css", '@import "https://example.org/a.css";');
    await expect(page('<link rel="stylesheet" href="a.css">')).rejects.toThrow(
      "bundled safely",
    );
    await file("a.css", '@import "./b.css";');
    await file("b.css", '@import "./a.css";');
    await expect(
      page('<link rel="stylesheet" href="a.css">'),
    ).rejects.toThrow();
  });
  it.each(['import("./helper.js")', "console.log(import.meta.url)"])(
    "fails clearly for unsupported module pattern %s",
    async (code) => {
      await expect(
        page(`<script type="module">${code}</script>`),
      ).rejects.toThrow("not supported");
    },
  );
  it.each([
    '<base href="/">',
    '<iframe src="other.html"></iframe>',
    '<img srcset="a.png 1x, b.png 2x">',
  ])("fails clearly for unsupported markup", async (markup) => {
    await expect(page(markup)).rejects.toThrow();
  });
  it("enforces per-file limits before reading or evaluating a large script", async () => {
    await file("large.js", Buffer.alloc(BUNDLE_RENDER_LIMITS.fileBytes + 1));
    await expect(page('<script src="large.js"></script>')).rejects.toThrow(
      "limits",
    );
  });
  it("bounds repeated dependency expansion before constructing oversized output", async () => {
    await file("large.png", Buffer.alloc(BUNDLE_RENDER_LIMITS.fileBytes));
    await expect(page('<img src="large.png">'.repeat(10))).rejects.toThrow(
      "20 MiB",
    );
  });
  it("bounds total input and unique read file counts", async () => {
    for (let i = 0; i < 4; i++)
      await file(`data${i}.txt`, Buffer.alloc(BUNDLE_RENDER_LIMITS.fileBytes));
    await expect(page("<p>report</p>")).rejects.toThrow("limits");
  });
  it("rejects remote CSS url dependencies and obscured unresolved imports", async () => {
    await file("a.css", "p{background:url(https://example.org/image.png)}");
    await expect(
      page('<link rel="stylesheet" href="a.css">'),
    ).rejects.toThrow();
    await expect(
      page(
        '<script type="module">const p=location.hash;import/*comment*/(p)</script>',
      ),
    ).rejects.toThrow();
  });
  it("bounds directory depth and accepts finite static module cycles", async () => {
    await file(
      "a.js",
      'import {b} from "./b.js"; export function a(){return b()}',
    );
    await file(
      "b.js",
      'import {a} from "./a.js"; export function b(){return 1}',
    );
    expect(
      (await page('<script type="module" src="a.js"></script>')).html,
    ).toContain('type="module"');
    await file("nested/".repeat(34) + "data.json", "{}");
    await expect(page("<p>report</p>")).rejects.toThrow("nesting");
  });
  it("bounds unique reads and rejects shared multi-entry modules", async () => {
    await expect(
      page(
        `<script type="module">let x=1</script><script type="module">let y=2</script>`,
      ),
    ).rejects.toThrow("one module entry");
    for (let i = 0; i < 256; i++) await file("f" + i + ".json", "{}");
    await expect(page("<p>report</p>")).rejects.toThrow("256-file");
  });
  it("preserves already embedded script and stylesheet data URLs", async () => {
    const { html } = await page(
      `<link rel="stylesheet" href="data:text/css;base64,cHtjb2xvcjpyZWR9"><script src="data:text/javascript;base64,Y29uc29sZS5sb2coMSk="></script>`,
    );
    expect(html).toContain("data:text/css;base64,cHtjb2xvcjpyZWR9");
    expect(html).toContain("data:text/javascript;base64,Y29uc29sZS5sb2coMSk=");
  });
  it("does not weaken a report-provided CSP policy", async () => {
    await expect(
      page(
        `<meta http-equiv="Content-Security-Policy" content="script-src none"><p>report</p>`,
      ),
    ).rejects.toThrow("own CSP");
  });
  it("escapes script-closing filenames in the generated bootstrap", async () => {
    await file("x</script><script>injected</script>.json", "{}");
    const { html } = await page("<p>report</p>");
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    expect(html).not.toContain("x</script>");
  });
  it.each([
    "percent%.html",
    "encoded%23.html",
    "encoded%3F.html",
    "encoded%25.html",
    "report%20name.html",
    "index.html#frag.html",
    "index.html?query.html",
    "nested%/page#?.html",
    "nested%23/page%25.html",
  ])("treats decoded entry %s as a literal filesystem member", async (name) => {
    await file("index.html", "<p>WRONG ENTRY</p>");
    await file("encoded#.html", "<p>WRONG ENTRY</p>");
    await file("encoded?.html", "<p>WRONG ENTRY</p>");
    await file("encoded%.html", "<p>WRONG ENTRY</p>");
    await file("report name.html", "<p>WRONG ENTRY</p>");
    const prefix = name.includes("/")
      ? name.slice(0, name.lastIndexOf("/") + 1)
      : "";
    await file(prefix + "local.css", "p{color:green}");
    await file(
      prefix + "main.js",
      `import {x} from "./helper.js";document.title=String(x);`,
    );
    await file(prefix + "helper.js", "export const x=42;");
    await file(
      name,
      `<link rel="stylesheet" href="local.css"><script type="module" src="main.js"></script><p>EXACT ENTRY</p>`,
    );
    const { html } = await renderBundleHtml({ rootDir: root, entryPath: name });
    expect(html).toContain("EXACT ENTRY");
    expect(html).not.toContain("WRONG ENTRY");
    expect(html).toContain("data:text/css");
    expect(html).toContain("document.title");
    expect(html).not.toContain(`src="main.js"`);
  });
  it.each([
    "../outside.html",
    "/outside.html",
    "bad" + String.fromCharCode(92) + "entry.html",
    "bad" + String.fromCharCode(0) + "entry.html",
  ])("keeps literal entry containment for %s", async (entryPath) => {
    await expect(
      renderBundleHtml({ rootDir: root, entryPath }),
    ).rejects.toThrow(/entry path|entry escapes/);
  });
  it("does not cache stale output when a bundle changes", async () => {
    await file("data.json", '{"version":1}');
    const first = await page("<p>report</p>");
    await file("data.json", '{"version":2}');
    const second = await renderBundleHtml({
      rootDir: root,
      entryPath: "index.html",
    });
    expect(first.html).not.toBe(second.html);
  });
  it("safely serializes adversarial filenames and embedded text", async () => {
    await file("data.json", '{"text":"</script><script>bad()</script>"}');
    const { html } = await page("<p>report</p>");
    expect(html).not.toContain("<script>bad()");
    expect(html.match(/<script/g)?.length).toBe(1);
  });
});
