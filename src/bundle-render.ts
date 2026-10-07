// Generated views only: original bundle members are never modified. Uploaded
// JavaScript is parsed/bundled, never evaluated in the server process.
import { open, realpath, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import {
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import { build, type Plugin } from "esbuild";
import { parse, serialize, type DefaultTreeAdapterMap } from "parse5";
import { mimeFor } from "./names.js";

type Element = DefaultTreeAdapterMap["element"];
type Node = DefaultTreeAdapterMap["node"];
export class BundleRenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BundleRenderError";
  }
}
// A valid embedded icon prevents the browser UI from probing /favicon.ico
// without the opaque-origin report's authentication context. No auth exception.
export const EMBEDDED_BUNDLE_FAVICON =
  "data:image/svg+xml;base64," +
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"></svg>',
  ).toString("base64");
class MissingBundleFileError extends BundleRenderError {}
export const BUNDLE_RENDER_LIMITS = {
  fileBytes: 2 * 1024 * 1024,
  inputBytes: 8 * 1024 * 1024,
  outputBytes: 20 * 1024 * 1024,
  files: 256,
  entries: 1024,
  depth: 32,
  nodes: 20000,
  compilations: 64,
  compilerInputBytes: 16 * 1024 * 1024,
} as const;
const VIRTUAL_ROOT = "/__agora_bundle__/";
const MEDIA = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "ico",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "mp3",
  "wav",
  "mp4",
  "webm",
]);
const DATA = new Set(["json", "csv", "txt"]);

export async function renderBundleHtml(input: {
  rootDir: string;
  entryPath: string;
}): Promise<{ html: string; warnings: string[] }> {
  const root = await realpath(input.rootDir);
  if (root !== resolve(input.rootDir))
    throw new BundleRenderError("Symlinked bundle roots cannot be embedded.");
  const buffers = new Map<string, Promise<Buffer>>();
  let total = 0;
  let entries = 0;
  const within = (path: string) => path === root || path.startsWith(root + sep);
  async function load(path: string): Promise<Buffer> {
    let canonical: string;
    try {
      canonical = await realpath(path);
    } catch (error) {
      if (
        ["ENOENT", "ENOTDIR"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw new MissingBundleFileError(
          "A required bundle-local file is missing.",
        );
      throw new BundleRenderError("A required bundle-local file is missing.");
    }
    if (!within(canonical))
      throw new BundleRenderError("A dependency resolves outside this bundle.");
    const cached = buffers.get(canonical);
    if (cached) return cached;
    if (buffers.size >= BUNDLE_RENDER_LIMITS.files)
      throw new BundleRenderError(
        "Bundle view exceeds the 256-file embedding limit.",
      );
    const pending = (async () => {
      const handle = await open(
        canonical,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile())
          throw new BundleRenderError("A dependency is not an ordinary file.");
        if (
          stat.size > BUNDLE_RENDER_LIMITS.fileBytes ||
          total + stat.size > BUNDLE_RENDER_LIMITS.inputBytes
        )
          throw new BundleRenderError(
            "Bundle view exceeds embedding limits (2 MiB per file, 8 MiB total).",
          );
        // Reserve the budget before asynchronous reads. Coalesce duplicate reads
        // so parallel esbuild callbacks cannot oversubscribe files or bytes.
        total += stat.size;
        const bytes = Buffer.alloc(stat.size + 1);
        let used = 0;
        while (used < bytes.length) {
          const result = await handle.read(
            bytes,
            used,
            bytes.length - used,
            used,
          );
          if (result.bytesRead === 0) break;
          used += result.bytesRead;
        }
        if (used > stat.size)
          throw new BundleRenderError(
            "Bundle changed while reading; retry the generated view.",
          );
        return bytes.subarray(0, used);
      } finally {
        await handle.close();
      }
    })();
    buffers.set(canonical, pending);
    return pending;
  }
  function local(value: string, importer: string): string {
    if (value.includes("\\") || value.includes("\0"))
      throw new BundleRenderError("Invalid bundle dependency path.");
    const base =
      "https://bundle.invalid" +
      VIRTUAL_ROOT +
      relative(root, importer).split(sep).map(encodeURIComponent).join("/");
    let url: URL;
    try {
      url = new URL(value, base);
    } catch {
      throw new BundleRenderError("Invalid bundle dependency URL.");
    }
    if (
      url.origin !== "https://bundle.invalid" ||
      !url.pathname.startsWith(VIRTUAL_ROOT)
    )
      throw new BundleRenderError(
        "Dependencies must be relative files inside this bundle; remote and service-root dependencies are not embedded.",
      );
    let rel: string;
    try {
      rel = decodeURIComponent(url.pathname.slice(VIRTUAL_ROOT.length));
    } catch {
      throw new BundleRenderError("Invalid encoded bundle dependency path.");
    }
    if (rel.includes("\0") || rel.includes("\\"))
      throw new BundleRenderError("Invalid decoded bundle dependency path.");
    const path = resolve(root, rel);
    if (!within(path))
      throw new BundleRenderError("A dependency escapes this bundle.");
    return path;
  }
  // entryPath is an already-decoded filesystem member supplied by the route,
  // not a dependency URL. Preserve literal %, # and ? without decoding twice.
  if (
    isAbsolute(input.entryPath) ||
    input.entryPath.includes("\0") ||
    input.entryPath.includes("\\")
  )
    throw new BundleRenderError("Invalid root-relative HTML entry path.");
  const entry = resolve(root, input.entryPath);
  if (!within(entry))
    throw new BundleRenderError("The HTML entry escapes this bundle.");
  if (extname(entry).toLowerCase() !== ".html")
    throw new BundleRenderError(
      "The generated view requires an HTML entry point.",
    );
  const htmlBytes = await load(entry);
  // Charge every expanded string before adding it to the DOM. A small input
  // repeating a large dependency cannot allocate an unbounded generated tree.
  let expandedBytes = htmlBytes.length;
  function charge(value: string): string {
    expandedBytes += Buffer.byteLength(value);
    if (expandedBytes > BUNDLE_RENDER_LIMITS.outputBytes)
      throw new BundleRenderError(
        "Generated HTML exceeds the 20 MiB output limit.",
      );
    return value;
  }
  const compiled = new Map<string, string>();
  let compilerBytes = 0;
  function chargeCompiler(size: number) {
    compilerBytes += size;
    if (compilerBytes > BUNDLE_RENDER_LIMITS.compilerInputBytes)
      throw new BundleRenderError(
        "Bundle exceeds the 16 MiB aggregate compiler-input limit.",
      );
  }
  const document = parse(htmlBytes.toString("utf8"));
  const elements: Element[] = [];
  const stack: { node: Node; depth: number }[] = [{ node: document, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const current = stack.pop()!;
    if (++nodes > BUNDLE_RENDER_LIMITS.nodes || current.depth > 256)
      throw new BundleRenderError(
        "HTML is too deeply nested or complex to embed safely.",
      );
    if ("tagName" in current.node) {
      const e = current.node as Element;
      elements.push(e);
      if (e.tagName === "template")
        stack.push({
          node: (e as DefaultTreeAdapterMap["template"]).content,
          depth: current.depth + 1,
        });
    }
    if ("childNodes" in current.node)
      for (const child of current.node.childNodes)
        stack.push({ node: child, depth: current.depth + 1 });
  }
  // Traversal above is LIFO; restore document order for script/dependency work.
  elements.reverse();
  const attr = (e: Element, name: string) =>
    e.attrs.find((a) => a.name === name)?.value;
  const set = (e: Element, name: string, value: string) => {
    charge(value);
    const a = e.attrs.find((a) => a.name === name);
    if (a) a.value = value;
    else e.attrs.push({ name, value });
  };
  const remove = (e: Element, name: string) => {
    e.attrs = e.attrs.filter((a) => a.name !== name);
  };
  const text = (e: Element) =>
    e.childNodes
      .filter(
        (n): n is DefaultTreeAdapterMap["textNode"] => n.nodeName === "#text",
      )
      .map((n) => n.value)
      .join("");
  const setText = (e: Element, value: string) => {
    charge(value);
    e.childNodes = [{ nodeName: "#text", value, parentNode: e }];
  };
  const encoded = (bytes: Buffer, type: string) =>
    `data:${type};base64,${bytes.toString("base64")}`;
  async function media(value: string): Promise<string> {
    if (/^(data:|#)/i.test(value)) return value;
    const path = local(value, entry);
    const ext = extname(path).slice(1).toLowerCase();
    if (!MEDIA.has(ext))
      throw new BundleRenderError(
        "Unsupported media dependency; use a local image, font, audio or video file.",
      );
    const hash = value.includes("#") ? value.slice(value.indexOf("#")) : "";
    return encoded(await load(path), mimeFor(ext)) + hash;
  }
  async function compile(
    contents: string,
    file: string,
    css: boolean,
  ): Promise<string> {
    const key = `${css}:${file}:${createHash("sha256").update(contents).digest("hex")}`;
    const cached = compiled.get(key);
    if (cached !== undefined) return cached;
    if (compiled.size >= BUNDLE_RENDER_LIMITS.compilations)
      throw new BundleRenderError(
        "Bundle view exceeds the 64 unique stylesheet/module compilation limit.",
      );
    // These features need runtime files/origins that cannot be reconstructed
    // reliably by this bounded static view. Fail explicitly instead of guessing.
    if (!css && /\bimport\s*\(|\bimport\s*\.\s*meta\b/.test(contents))
      throw new BundleRenderError(
        "Dynamic imports and import.meta are not supported in embedded bundle views.",
      );
    chargeCompiler(Buffer.byteLength(contents));
    const plugin: Plugin = {
      name: "bundle-local-only",
      setup(ctx) {
        ctx.onResolve({ filter: /.*/ }, async (args) => {
          if (css && /^(data:|#)/i.test(args.path))
            return { path: args.path, external: true };
          if (!css && !/^\.{1,2}\//.test(args.path))
            throw new BundleRenderError(
              "JavaScript imports must be relative bundle-local paths; packages and remote imports are unsupported.",
            );
          const importer = args.importer || file;
          const path = local(args.path, importer);
          await load(path);
          return {
            path,
            namespace: "bundle",
            suffix: args.path.includes("#")
              ? args.path.slice(args.path.indexOf("#"))
              : "",
          };
        });
        ctx.onLoad({ filter: /.*/, namespace: "bundle" }, async (args) => {
          const ext = extname(args.path).slice(1).toLowerCase();
          const bytes = await load(args.path);
          chargeCompiler(bytes.length);
          if (css && MEDIA.has(ext))
            return {
              contents: bytes,
              loader: "dataurl",
              resolveDir: dirname(args.path),
            };
          if (css && ext !== "css")
            throw new BundleRenderError(
              "CSS imports must be CSS files or supported local media.",
            );
          if (!css && !["js", "mjs", "json"].includes(ext))
            throw new BundleRenderError(
              "Modules may import only local JavaScript and JSON files.",
            );
          if (
            !css &&
            /\bimport\s*\(|\bimport\s*\.\s*meta\b/.test(bytes.toString("utf8"))
          )
            throw new BundleRenderError(
              "Dynamic imports and import.meta are not supported in embedded bundle views.",
            );
          return {
            contents: bytes,
            loader: css ? "css" : ext === "json" ? "json" : "js",
            resolveDir: dirname(args.path),
          };
        });
      },
    };
    try {
      const result = await build({
        stdin: {
          contents,
          loader: css ? "css" : "js",
          resolveDir: dirname(file),
          sourcefile: file,
        },
        absWorkingDir: root,
        bundle: true,
        write: false,
        outfile: css ? "view.css" : "view.js",
        format: css ? undefined : "esm",
        target: "es2022",
        charset: "ascii",
        minifyWhitespace: true,
        logLevel: "silent",
        plugins: [plugin],
        metafile: true,
      });
      if (result.warnings.length)
        throw new BundleRenderError(
          "A dependency uses unsupported or cyclic syntax; simplify the bundle or publish standalone HTML.",
        );
      const output = result.outputFiles?.[0]?.text;
      if (
        !output ||
        Buffer.byteLength(output) > BUNDLE_RENDER_LIMITS.outputBytes
      )
        throw new BundleRenderError(
          "Generated dependency exceeds output limits.",
        );
      if (!css && /\bimport\s*\(|\bimport\s*\.\s*meta\b/.test(output))
        throw new BundleRenderError(
          "Unresolved dynamic imports and import.meta are not supported in embedded views.",
        );
      compiled.set(key, output);
      return output;
    } catch (error) {
      if (error instanceof BundleRenderError) throw error;
      // esbuild wraps plugin errors; do not expose local service paths/stacks.
      throw new BundleRenderError(
        "A stylesheet or module could not be bundled safely. Check missing/remote/outside-root imports and unsupported syntax.",
      );
    }
  }
  if (
    elements.filter(
      (e) =>
        e.tagName === "script" && attr(e, "type")?.toLowerCase() === "module",
    ).length > 1
  )
    throw new BundleRenderError(
      "Use one module entry point per report; cross-entry module state is not supported in embedded views.",
    );
  for (const e of elements) {
    if (
      e.tagName === "meta" &&
      attr(e, "http-equiv")?.trim().toLowerCase() === "content-security-policy"
    )
      throw new BundleRenderError(
        "HTML with its own CSP must use the original view; generated dependency hashes and URLs cannot preserve that policy.",
      );
    if (["base", "iframe", "object", "embed"].includes(e.tagName))
      throw new BundleRenderError(
        "Base URLs and embedded documents are unsupported in self-contained bundle views.",
      );
    if (attr(e, "srcset") !== undefined)
      throw new BundleRenderError(
        "Responsive srcset dependencies are unsupported; use a single local src image.",
      );
    if (e.tagName === "script") {
      const type = (attr(e, "type") ?? "").toLowerCase();
      const src = attr(e, "src");
      if (src && /^data:/i.test(src)) continue; // Already embedded: retain original native behavior.
      if (type === "module") {
        const path = src ? local(src, entry) : entry;
        const source = src ? (await load(path)).toString("utf8") : text(e);
        const bundled = await compile(source, path, false);
        remove(e, "src");
        remove(e, "integrity");
        remove(e, "crossorigin");
        setText(e, bundled.replace(/<\/script/gi, "<\\/script"));
      } else if (src) {
        if (
          type &&
          !["text/javascript", "application/javascript"].includes(type)
        )
          throw new BundleRenderError("Unsupported external script type.");
        const path = local(src, entry);
        if (![".js", ".mjs"].includes(extname(path).toLowerCase()))
          throw new BundleRenderError(
            "External scripts must be local JavaScript files.",
          );
        const source = await load(path);
        if (/\bdocument\s*\.\s*currentScript\b/.test(source.toString("utf8")))
          throw new BundleRenderError(
            "Scripts depending on currentScript URLs must be adapted for embedded viewing.",
          );
        // Data URLs keep native classic-script globals, ordering, async and defer
        // semantics without requesting authenticated server assets.
        set(e, "src", encoded(source, "text/javascript"));
        remove(e, "crossorigin");
        remove(e, "integrity");
      }
    }
    if (e.tagName === "link") {
      const rel = (attr(e, "rel") ?? "").toLowerCase().split(/\s+/);
      const href = attr(e, "href");
      if (href && /^data:/i.test(href)) continue; // Do not rewrite existing self-contained styles/icons.
      if (rel.includes("stylesheet") && href) {
        const path = local(href, entry);
        const css = await compile(
          (await load(path)).toString("utf8"),
          path,
          true,
        );
        set(e, "href", encoded(Buffer.from(css), "text/css"));
        remove(e, "crossorigin");
        remove(e, "integrity");
      } else if (
        rel.some((r) =>
          [
            "preload",
            "modulepreload",
            "prefetch",
            "preconnect",
            "dns-prefetch",
          ].includes(r),
        )
      ) {
        // Resource hints are redundant once dependencies are embedded.
        const parent = e.parentNode;
        if (parent && "childNodes" in parent)
          parent.childNodes = parent.childNodes.filter((n) => n !== e);
      } else if (
        rel.some((value) =>
          [
            "icon",
            "apple-touch-icon",
            "apple-touch-icon-precomposed",
            "mask-icon",
          ].includes(value),
        )
      ) {
        // Icons are cosmetic. Never fetch an app/remote icon or make its absence
        // fatal. Valid contained images retain normal embedding and hard limits.
        let icon = EMBEDDED_BUNDLE_FAVICON;
        let path: string | undefined;
        if (href && !href.startsWith("#")) {
          try {
            path = local(href, entry);
          } catch (error) {
            if (!(error instanceof BundleRenderError)) throw error;
          }
        }
        if (path) {
          const type = mimeFor(extname(path).slice(1));
          if (type.startsWith("image/")) {
            try {
              icon = encoded(await load(path), type);
            } catch (error) {
              if (!(error instanceof MissingBundleFileError)) throw error;
            }
          }
        }
        set(e, "href", icon);
        remove(e, "crossorigin");
        remove(e, "integrity");
      }
    }
    if (e.tagName === "style" && /url\s*\(|@import\b/i.test(text(e)))
      setText(
        e,
        (await compile(text(e), entry, true)).replace(
          /<\/style/gi,
          "<\\/style",
        ),
      );
    const inline = attr(e, "style");
    if (inline && /url\s*\(|@import\b/i.test(inline)) {
      const css = await compile(`a{${inline}}`, entry, true);
      set(
        e,
        "style",
        css.slice(css.indexOf("{") + 1, css.lastIndexOf("}")).trim(),
      );
    }
    if (["img", "source", "audio", "video", "image"].includes(e.tagName)) {
      for (const name of [
        "src",
        "poster",
        ...(e.tagName === "image" ? ["href"] : []),
      ]) {
        const value = attr(e, name);
        if (value) set(e, name, await media(value));
      }
    }
  }
  // Embed immutable text/data resources for the common fetch('./data.json')
  // report pattern. Directory scanning and reads share the same byte/file bounds.
  const manifest: Record<string, { body: string; type: string }> =
    Object.create(null) as Record<string, { body: string; type: string }>;
  async function scan(dir: string, depth: number): Promise<void> {
    if (depth > BUNDLE_RENDER_LIMITS.depth)
      throw new BundleRenderError(
        "Bundle directory nesting exceeds the embedding limit.",
      );
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (++entries > BUNDLE_RENDER_LIMITS.entries)
        throw new BundleRenderError(
          "Bundle has too many entries for embedded viewing.",
        );
      const path = resolve(dir, e.name);
      if (e.isSymbolicLink())
        throw new BundleRenderError(
          "Symlinked bundle members cannot be embedded.",
        );
      if (e.isDirectory()) await scan(path, depth + 1);
      else if (e.isFile() && DATA.has(extname(path).slice(1).toLowerCase()))
        manifest[relative(root, path).split(sep).join("/")] = {
          body: (await load(path)).toString("base64"),
          type: mimeFor(extname(path).slice(1).toLowerCase()),
        };
    }
  }
  await scan(root, 0);
  const data = JSON.stringify(manifest)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const rootRel =
    "../".repeat(relative(root, entry).split(sep).length - 1) || "./";
  const shim = `(() => {
const entries = JSON.parse(${JSON.stringify(data).replace(/</g, "\\u003c")});
const base = new URL(${JSON.stringify(rootRel)}, document.URL);
const map = Object.create(null);
for (const [name,value] of Object.entries(entries)) map[new URL(name.split('/').map(encodeURIComponent).join('/'),base).href] = value;
const native = window.fetch.bind(window);
window.fetch = function(resource, init) {
  let request; try { request = resource instanceof Request ? new Request(resource,init) : new Request(new URL(String(resource),document.baseURI),init); } catch(e) { return Promise.reject(e); }
  const url = new URL(request.url); url.search = ''; url.hash = '';
  if ((request.method === 'GET' || request.method === 'HEAD') && Object.prototype.hasOwnProperty.call(map,url.href)) {
    if (request.signal.aborted) return Promise.reject(request.signal.reason || new DOMException('Aborted','AbortError'));
    const item = map[url.href]; const binary = atob(item.body); const bytes = new Uint8Array(binary.length);
    for (let i=0;i<binary.length;i++) bytes[i] = binary.charCodeAt(i);
    return Promise.resolve(new Response(request.method === 'HEAD' ? null : bytes,{status:200,headers:{'Content-Type':item.type}}));
  }
  if ((request.method === 'GET' || request.method === 'HEAD') && url.origin === base.origin && url.pathname.startsWith(base.pathname)) return Promise.reject(new TypeError('This bundle data request is not embedded. Only local JSON, CSV and text GET/HEAD are supported.'));
  return native(resource,init);
};
})();`;
  const head = elements.find((e) => e.tagName === "head");
  if (!head) throw new BundleRenderError("HTML has no head element.");
  const script: Element = {
    nodeName: "script",
    tagName: "script",
    namespaceURI: head.namespaceURI,
    attrs: [{ name: "data-agora-bundle", value: "embedded-data" }],
    childNodes: [],
    parentNode: head,
  };
  setText(script, shim);
  head.childNodes.unshift(script);
  // Always keep a valid embedded fallback candidate in the actual head.
  // Removed resource hints or malformed icon metadata must not revive the
  // browser-UI probe to authenticated /favicon.ico. Later valid icons remain.
  const icon: Element = {
    nodeName: "link",
    tagName: "link",
    namespaceURI: head.namespaceURI,
    attrs: [
      { name: "rel", value: "icon" },
      { name: "href", value: EMBEDDED_BUNDLE_FAVICON },
    ],
    childNodes: [],
    parentNode: head,
  };
  head.childNodes.unshift(icon);
  const html = serialize(document);
  if (Buffer.byteLength(html) > BUNDLE_RENDER_LIMITS.outputBytes)
    throw new BundleRenderError(
      "Generated HTML exceeds the 20 MiB output limit.",
    );
  return { html, warnings: [] };
}
