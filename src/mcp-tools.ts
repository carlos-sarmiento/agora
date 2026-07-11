// The five MCP tools. Per the validation split, the zod
// shapes declare TYPES only (everything but project/name optional); the
// handlers do ALL domain validation and return machine-parseable errors.
//
// P2 scope: inline content (content_text / content_base64) and upload handles
// for single-file artifacts. kind:'bundle' is a P3 feature — it is stubbed here
// with a clean `bad_request` (see BUNDLE STUB below); P3 replaces that branch.

import { open } from 'node:fs/promises';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Config } from './config.js';
import { ArtifactError, StagedBytesGoneError, type ContentSource, type PublishInput, type Store } from './store.js';
import { Staging, StagingError } from './staging.js';
import { isZipMagic, ZipError } from './zip.js';
import { extOf, isAllowed, normalizeName, validateName, validateProject, RESERVED_PROJECT_NAMES } from './names.js';
import type { ArtifactMeta, GitOrigin } from './types.js';

export interface McpDeps {
  config: Config;
  store: Store;
  staging: Staging;
  /** Repo working tree — needed to place a claimed upload's bytes. */
  repoDir: string;
  /** Injectable clock. */
  now: () => number;
}

/** error code set (exhaustive). */
type ErrorCode =
  | 'conflict'
  | 'not_found'
  | 'invalid_name'
  | 'reserved_name'
  | 'invalid_ttl'
  | 'too_large'
  | 'forbidden_extension'
  | 'bad_handle'
  | 'not_a_zip'
  | 'zip_unsafe'
  | 'bad_request'
  | 'internal';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(payload: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

function fail(code: ErrorCode, message: string, extras?: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: code, message, ...extras }) }],
    isError: true,
  };
}

/** metadata plus its `url`, derived from config.base_url + scheme. */
function withUrl(meta: ArtifactMeta, baseUrl: string): ArtifactMeta & { url: string } {
  return { ...meta, url: `${baseUrl}/${meta.project}/${meta.name}` };
}

/** Read the first `n` bytes of a file (for the magic-byte gate on a `.bin`). */
async function readHead(path: string, n: number): Promise<Buffer> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * Validate + normalize a project/name pair. Returns the normalized pair
 * or a typed failure. `reserved_name` is distinct from `invalid_name`.
 */
function resolveNames(
  projectRaw: string,
  nameRaw: string,
): { project: string; name: string } | ToolResult {
  const project = normalizeName(projectRaw);
  const name = normalizeName(nameRaw);
  if (RESERVED_PROJECT_NAMES.has(project)) {
    return fail('reserved_name', `project name is reserved: ${project}`);
  }
  if (!validateProject(project)) {
    return fail('invalid_name', `invalid project name: ${projectRaw}`);
  }
  if (!validateName(name)) {
    return fail('invalid_name', `invalid artifact name: ${nameRaw}`);
  }
  return { project, name };
}

/** Map a store ArtifactError to a tool result; conflict carries `existing`. */
function fromArtifactError(e: ArtifactError): ToolResult {
  if (e.code === 'conflict') {
    return fail('conflict', e.message, { existing: e.existing });
  }
  // store's remaining codes (not_found, bad_request, internal) are all in the
  // set and pass through unchanged.
  return fail(e.code, e.message);
}

/**
 * Build a fresh McpServer with the five tools bound to `identity` (D47 — a new
 * instance per POST; identity captured in the closure).
 */
export function buildMcpServer(identity: string, deps: McpDeps, version: string): McpServer {
  const { config, store, staging, repoDir, now } = deps;
  const server = new McpServer({ name: 'artifacts', version });

  // ---- publish_artifact ---------------------------------------------------
  server.registerTool(
    'publish_artifact',
    {
      title: 'Publish artifact',
      description:
        "Publish a file to the Artifacts host and get a shareable URL. Provide exactly one of content_text (raw text), content_base64 (≤50MB decoded), or upload_handle (from POST {base_url}/upload — send raw bytes with your bearer token, response gives the handle). kind:'bundle' unpacks a zip as a static site served at the artifact URL. description is required on first publish. If project/name already exists you get a conflict error carrying the existing artifact's metadata — pass overwrite:true only after confirming you want to replace it. TTL defaults to 7 days, max 30.",
      inputSchema: {
        project: z.string(),
        name: z.string(),
        content_text: z.string().optional(),
        content_base64: z.string().optional(),
        upload_handle: z.string().optional(),
        kind: z.enum(['auto', 'bundle']).optional(),
        description: z.string().optional(),
        ttl_days: z.number().optional(),
        overwrite: z.boolean().optional(),
        git_origin: z
          .object({
            origin: z.string(),
            branch: z.string(),
            revision: z.string(),
            dirty: z.boolean(),
          })
          .optional(),
      },
    },
    async (args): Promise<ToolResult> => handlePublish(args),
  );

  async function handlePublish(args: {
    project: string;
    name: string;
    content_text?: string;
    content_base64?: string;
    upload_handle?: string;
    kind?: 'auto' | 'bundle';
    description?: string;
    ttl_days?: number;
    overwrite?: boolean;
    git_origin?: GitOrigin;
  }): Promise<ToolResult> {
    const names = resolveNames(args.project, args.name);
    if ('content' in names) return names; // ToolResult
    const { project, name } = names;

    // Exactly one content source (bad_request for zero/multiple).
    const sources = [args.content_text, args.content_base64, args.upload_handle].filter(
      (v) => v !== undefined,
    );
    if (sources.length !== 1) {
      return fail('bad_request', 'provide exactly one of content_text, content_base64, upload_handle');
    }

    // TTL: handler applies default + range check.
    const ttlResult = resolveTtl(args.ttl_days);
    if (typeof ttlResult !== 'number') return ttlResult;
    const ttlDays = ttlResult;

    // description: required 1–500 on create; optional on overwrite. The
    // create-vs-overwrite decision (live existing?) lives in store.publish, but
    // the length bound is validated here (bad_request > 500).
    if (args.description !== undefined && (args.description.length < 1 || args.description.length > 500)) {
      return fail('bad_request', 'description must be 1–500 characters');
    }

    const kind = args.kind ?? 'auto';

    const core: PublishCore = {
      project,
      name,
      description: args.description,
      ttlDays,
      overwrite: args.overwrite,
      gitOrigin: args.git_origin,
      kind,
    };

    // ---- kind: bundle ---------------------------------------
    // A bundle's NAME needs no extension and any extension it has is ignored by
    // the whitelist; the CONTENT must be a zip. Inline content is decoded
    // to a Buffer (magic-checked here) and handed to the store as an in-memory
    // ZipSource; an upload_handle reads the archive from its `.bin`. The store
    // runs validation FIRST, then extracts — a rejection surfaces the exact
    // ZipError code and (for staged bundles) leaves the handle claimable.
    if (kind === 'bundle') {
      if (args.upload_handle !== undefined) {
        return handlePublishBundleFromHandle(args.upload_handle, core);
      }
      const inline = resolveInlineBuffer(args);
      if ('content' in inline) return inline; // ToolResult (too_large)
      if (!isZipMagic(inline.buffer)) {
        return fail('not_a_zip', 'bundle content is not a zip (missing PK\\x03\\x04 magic)');
      }
      return publishToStore({ bundle: { buffer: inline.buffer } }, core);
    }

    // ---- kind: auto -------------------------------------------------------
    // name MUST have a whitelisted extension. Extensionless ⇒
    // forbidden_extension; unknown ext ⇒ forbidden_extension.
    const ext = extOf(name);
    if (ext === '') {
      return fail('forbidden_extension', `name needs an extension: ${name}`);
    }
    if (!isAllowed(ext, config)) {
      return fail('forbidden_extension', `extension not allowed: .${ext}`);
    }

    // Resolve content to a Buffer. Inline caps per D27; upload handle per D25.
    if (args.content_text !== undefined || args.content_base64 !== undefined) {
      const inline = resolveInlineBuffer(args);
      if ('content' in inline) return inline; // ToolResult (too_large)
      return doPublish({ ...core, content: inline.buffer });
    }
    // upload_handle: read the staged bytes, publish, consume only on success.
    return handlePublishFromHandle(args.upload_handle!, core);
  }

  /**
   * Decode the single inline content source (content_text or content_base64) to
   * a Buffer, enforcing the caps. Returns the Buffer or a `too_large`
   * ToolResult. The caller has already ensured exactly one inline source is set
   * (upload_handle is handled separately).
   */
  function resolveInlineBuffer(args: {
    content_text?: string;
    content_base64?: string;
  }): { buffer: Buffer } | ToolResult {
    if (args.content_text !== undefined) {
      const buf = Buffer.from(args.content_text, 'utf8');
      if (buf.byteLength > 10 * 1024 * 1024) {
        return fail('too_large', 'content_text exceeds 10 MB');
      }
      return { buffer: buf };
    }
    if (args.content_base64!.length > 70_000_000) {
      return fail('too_large', 'content_base64 exceeds 70,000,000 characters');
    }
    const buf = Buffer.from(args.content_base64!, 'base64');
    if (buf.byteLength > config.max_inline_mb * 1024 * 1024) {
      return fail('too_large', `decoded content exceeds ${config.max_inline_mb} MB`);
    }
    return { buffer: buf };
  }

  interface PublishCore {
    project: string;
    name: string;
    description?: string;
    ttlDays: number;
    overwrite?: boolean;
    gitOrigin?: GitOrigin;
    /** 'auto' | 'bundle' — decides the stored kind. */
    kind: 'auto' | 'bundle';
  }

  async function handlePublishFromHandle(handle: string, core: PublishCore): Promise<ToolResult> {
    // rename-claim: resolve the handle to its `.bin` (still on disk, still
    // registered), then let store.publish atomically `fs.rename` it into the
    // tree — the rename IS the claim, so a concurrent second claim of the same
    // handle fails inside publish (ENOENT ⇒ internal, but the record is dropped
    // by whoever won, so a re-issued call sees bad_handle). The handle is
    // consumed ONLY on success: on any publish error the record + `.bin`
    // stay intact (the failure path renames the `.bin` back), so it remains
    // claimable until purge.
    let claim: { binPath: string; sizeBytes: number };
    try {
      const resolved = staging.resolveForRead(handle);
      claim = { binPath: resolved.binPath, sizeBytes: resolved.record.size_bytes };
    } catch (e) {
      // N7: only an unknown/consumed handle is bad_handle. resolveForRead throws
      // exactly StagingError for that; anything else is a real fault ⇒ internal.
      if (e instanceof StagingError) return fail('bad_handle', e.message);
      return fail('internal', e instanceof Error ? e.message : String(e));
    }
    const result = await publishToStore(
      { staged: { path: claim.binPath, sizeBytes: claim.sizeBytes } },
      core,
    );
    // Consume the record only on success. The `.bin` was already renamed away
    // by store.publish, so this just clears the record + `.json` mirror.
    if (!result.isError) {
      await staging.consumeRecord(handle).catch(() => undefined);
    }
    return result;
  }

  /**
   * Publish a bundle from an upload handle. Unlike the single-file
   * rename-claim, a bundle's `.bin` is NOT moved: the store extracts it in
   * place, and on overall success we `consume` the handle (delete `.bin` +
   * record). validation runs FIRST inside the store, so any rejection
   * (not_a_zip / zip_unsafe / forbidden_extension) leaves the `.bin` and record
   * intact and the handle claimable — nothing is consumed on error.
   */
  async function handlePublishBundleFromHandle(handle: string, core: PublishCore): Promise<ToolResult> {
    let binPath: string;
    try {
      binPath = staging.resolveForRead(handle).binPath;
    } catch (e) {
      if (e instanceof StagingError) return fail('bad_handle', e.message);
      return fail('internal', e instanceof Error ? e.message : String(e));
    }

    // magic-byte gate BEFORE extraction — reads only the first 4 bytes, so
    // an empty-zip (`PK\x05\x06`) or non-zip fails `not_a_zip` without opening
    // the archive. On success the handle stays claimable (nothing consumed).
    let head: Buffer;
    try {
      head = await readHead(binPath, 4);
    } catch (e) {
      return fail('internal', e instanceof Error ? e.message : String(e));
    }
    if (!isZipMagic(head)) {
      return fail('not_a_zip', 'bundle content is not a zip (missing PK\\x03\\x04 magic)');
    }

    const result = await publishToStore({ bundle: { path: binPath } }, core);
    // Consume (delete `.bin` + `.json` + record) ONLY on success.
    if (!result.isError) {
      await staging.consume(handle).catch(() => undefined);
    }
    return result;
  }

  async function doPublish(p: PublishCore & { content: Buffer }): Promise<ToolResult> {
    return publishToStore({ content: p.content }, p);
  }

  /**
   * Shared store.publish call for inline (Buffer), staged (rename-claim), and
   * bundle (zip-extract) content sources. `kind: 'auto'` is passed as undefined
   * so store.kindFor() applies D21 (.md ⇒ markdown, every other whitelisted ext
   * ⇒ file); `kind: 'bundle'` forces the bundle kind.
   */
  async function publishToStore(source: ContentSource, core: PublishCore): Promise<ToolResult> {
    const input: PublishInput = {
      project: core.project,
      name: core.name,
      description: core.description,
      ttl_days: core.ttlDays,
      overwrite: core.overwrite,
      git_origin: core.gitOrigin,
      kind: core.kind === 'bundle' ? 'bundle' : undefined,
      ...source,
    };
    try {
      const meta = await store.publish(input, identity);
      return ok({
        url: `${config.base_url}/${meta.project}/${meta.name}`,
        project: meta.project,
        name: meta.name,
        kind: meta.kind,
        size_bytes: meta.size_bytes,
        expires_at: meta.expires_at,
      });
    } catch (e) {
      // A lost rename-claim race (staged bytes already moved) ⇒ bad_handle.
      if (e instanceof StagedBytesGoneError) return fail('bad_handle', e.message);
      // Bundle safety rejections carry their own code.
      if (e instanceof ZipError) return fail(e.code, e.message);
      if (e instanceof ArtifactError) return fromArtifactError(e);
      throw e;
    }
  }

  /** default when absent; integer in 1..max_ttl_days else invalid_ttl. */
  function resolveTtl(ttl: number | undefined): number | ToolResult {
    if (ttl === undefined) return config.default_ttl_days;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > config.max_ttl_days) {
      return fail('invalid_ttl', `ttl_days must be an integer in 1..${config.max_ttl_days}`);
    }
    return ttl;
  }

  // ---- get_artifact -------------------------------------------------------
  server.registerTool(
    'get_artifact',
    {
      title: 'Get artifact',
      description: 'Get metadata and the URL of one artifact.',
      inputSchema: { project: z.string(), name: z.string() },
    },
    async (args): Promise<ToolResult> => {
      const names = resolveNames(args.project, args.name);
      if ('content' in names) return names;
      const meta = store.get(names.project, names.name);
      if (!meta) return fail('not_found', `${names.project}/${names.name} not found`);
      return ok(withUrl(meta, config.base_url));
    },
  );

  // ---- list_artifacts -----------------------------------------------------
  server.registerTool(
    'list_artifacts',
    {
      title: 'List artifacts',
      description: 'List live artifacts, optionally filtered by project or agent (token identity).',
      inputSchema: { project: z.string().optional(), agent: z.string().optional() },
    },
    async (args): Promise<ToolResult> => {
      const projectFilter = args.project !== undefined ? normalizeName(args.project) : undefined;
      let list = store.list(); // already live-filtered + updated_at desc
      if (projectFilter !== undefined) list = list.filter((m) => m.project === projectFilter);
      if (args.agent !== undefined) list = list.filter((m) => m.agent === args.agent);
      return ok({ artifacts: list.map((m) => withUrl(m, config.base_url)) });
    },
  );

  // ---- update_expiry ------------------------------------------------------
  server.registerTool(
    'update_expiry',
    {
      title: 'Update expiry',
      description: 'Set a new expiry: now + ttl_days (max 30).',
      inputSchema: { project: z.string(), name: z.string(), ttl_days: z.number().optional() },
    },
    async (args): Promise<ToolResult> => {
      const names = resolveNames(args.project, args.name);
      if ('content' in names) return names;
      // absent/non-int/out-of-range ⇒ invalid_ttl (no default applied here).
      const ttl = args.ttl_days;
      if (ttl === undefined || !Number.isInteger(ttl) || ttl < 1 || ttl > config.max_ttl_days) {
        return fail('invalid_ttl', `ttl_days must be an integer in 1..${config.max_ttl_days}`);
      }
      try {
        const meta = await store.updateExpiry(names.project, names.name, ttl, identity);
        return ok({ project: meta.project, name: meta.name, expires_at: meta.expires_at });
      } catch (e) {
        if (e instanceof ArtifactError) return fromArtifactError(e);
        throw e;
      }
    },
  );

  // ---- delete_artifact ----------------------------------------------------
  server.registerTool(
    'delete_artifact',
    {
      title: 'Delete artifact',
      description:
        'Delete an artifact immediately. Irreversible via MCP (history remains in the backup git repo).',
      inputSchema: { project: z.string(), name: z.string() },
    },
    async (args): Promise<ToolResult> => {
      const names = resolveNames(args.project, args.name);
      if ('content' in names) return names;
      try {
        await store.remove(names.project, names.name, identity);
        return ok({ deleted: true, project: names.project, name: names.name });
      } catch (e) {
        if (e instanceof ArtifactError) return fromArtifactError(e);
        throw e;
      }
    },
  );

  // repoDir + now are threaded through McpDeps for future use (the store owns
  // bundle extraction and paths, so P3 did not need them here).
  void repoDir;
  void now;

  return server;
}
