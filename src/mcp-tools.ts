import { TransferAdmissionError } from './transfer-admission.js';
import { registerMCP } from '@oripoto/nebartva-file-transfers/adapters';
import { TransferFailure } from '@oripoto/nebartva-file-transfers';
import type { AgoraTransfers, TransferRequest, ClaimedUpload, TransferInput } from './file-transfers.js';
import { registerKnowledgeTools } from './knowledge-tools.js';
import { Knowledge } from './knowledge.js';
import { advertiseMcpSkills } from './mcp-skills.js';
// Agora's artifact and gallery MCP tools. Per the validation split, the zod
// shapes declare TYPES only (everything but project/name optional); the
// handlers do ALL domain validation and return machine-parseable errors.
//
// Content arrives via an upload handle; kind:'bundle' unpacks a zip through
// the store's atomic claim path.

import { z } from 'zod/v3';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Config } from './config.js';
import {
  ArtifactError,
  GalleryError,
  StagedBytesGoneError,
  type ContentSource,
  type GalleryImageFailure,
  type GalleryStagedImage,
  type GalleryUpdateOperation,
  type PublishInput,
  type Store,
} from './store.js';
import { Staging, StagingError } from './staging.js';
import { DAY_MS } from './duration.js';
import { ZipError } from './zip.js';
import { extOf, isAllowed, normalizeName, validateName, validateProject, RESERVED_PROJECT_NAMES } from './names.js';
import type { ArtifactMeta, GalleryMeta, GitOrigin, JsonObject } from './types.js';
import { GALLERY_IMAGE_EXTS, GalleryValidationError, normalizeMetadata } from './gallery.js';
import { filterAdditionalProjects } from './organization.js';

export interface McpDeps {
  knowledge?: Knowledge;
  transfers?: AgoraTransfers;
  transferRequest?: TransferRequest;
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
  | 'bad_metadata'
  | 'invalid_image'
  | 'not_a_zip'
  | 'zip_unsafe'
  | 'bad_request'
  | 'internal';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

interface GalleryInputFailure {
  index: number;
  name: string;
  error: ErrorCode;
  message: string;
}

function ok(payload: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

function fail(code: ErrorCode, message: string, extras?: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: code, message, ...extras }) }],
    isError: true,
  };
}

/** metadata plus its `url`, derived from config.public_origin + scheme. */
async function withUrl(meta: ArtifactMeta, baseUrl: string, store: Store, known?: ReadonlySet<string>) {
  return { ...await store.responseMetadata(meta, known), ...(meta.kind === 'static_site' ? { base_path: `/${meta.project}/${meta.name}/` } : {}), url: `${baseUrl}/${meta.project}/${meta.name}` };
}

async function withGalleryUrls(gallery: GalleryMeta, baseUrl: string, store: Store, known?: ReadonlySet<string>) {
  return {
    ...await store.responseMetadata(gallery, known),
    url: `${baseUrl}/${gallery.project}/gallery/${gallery.name}`,
    zip_url: `${baseUrl}/${gallery.project}/gallery/${gallery.name}/download.zip`,
    images: gallery.images.map((image) => {
      const artifact = store.get(gallery.project, image.name);
      return {
        ...image,
        url: `${baseUrl}/${gallery.project}/${image.name}`,
        raw_url: `${baseUrl}/${gallery.project}/${image.name}?raw=1`,
        size_bytes: artifact?.size_bytes,
        content_type: artifact?.content_type,
      };
    }),
  };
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
async function fromArtifactError(e: ArtifactError, store: Store): Promise<ToolResult> {
  if (e.code === 'conflict') {
    return fail('conflict', e.message, { existing: e.existing ? await store.responseMetadata(e.existing) : undefined });
  }
  // store's remaining codes (not_found, bad_request, internal) are all in the
  // set and pass through unchanged.
  return fail(e.code, e.message);
}

/**
 * Build a fresh McpServer with the tools bound to `identity` (a new
 * instance per POST; identity captured in the closure).
 */
export function buildMcpServer(identity: string, deps: McpDeps, version: string): McpServer {
  const { config, store, staging, repoDir, now } = deps;
  const server = new McpServer({ name: 'agora', version });
  advertiseMcpSkills(server);
  const inputTransferId = (value: object): string | undefined => {
    const record = value as Record<string, unknown>;
    const id = record[deps.transfers ? 'transfer_id' : 'upload_handle'];
    return typeof id === 'string' ? id : undefined;
  };
  const uploads = new Map<string, ClaimedUpload>();
  let consumed = new Set<string>();
  let transferSignal: AbortSignal | undefined;
  let transferAdmission: (() => void) | undefined;
  if (deps.transfers && deps.transferRequest) registerMCP(server, deps.transfers.engine, { request: () => deps.transferRequest! });
  const resolveUpload = (id: string) => {
    if (!deps.transfers) { const old = staging.resolveForRead(id); return { binPath: old.binPath, sizeBytes: old.record.size_bytes, claimedPath: staging.claimedPath(id) }; }
    const upload = uploads.get(id);
    if (!upload) throw new StagingError('Upload must be claimed for this operation');
    return upload;
  };
  const consumeUpload = async (id: string) => {
    if (deps.transfers) consumed.add(id); else await staging.consume(id);
  };
  async function withUploads(inputs: TransferInput[], action: () => Promise<ToolResult>): Promise<ToolResult> {
    if (!deps.transfers) return action();
    if (!deps.transferRequest) return fail('bad_request', 'Verified Nebartva request required');
    try {
      return await deps.transfers.runUploads(deps.transferRequest, inputs, async (claimed, accepted, signal, admit) => {
        for (const [id, upload] of claimed) uploads.set(id, upload);
        consumed = accepted;
        transferSignal = signal;
        transferAdmission = admit;
        return action();
      });
    } catch (error) {
      if (error instanceof TransferFailure) return { content: [{ type: 'text', text: JSON.stringify(error.envelope()) }], isError: true };
      return fail('internal', 'File transfer operation failed; outcome may be uncertain');
    } finally { uploads.clear(); transferSignal = undefined; transferAdmission = undefined; }
  }

  if (deps.knowledge) registerKnowledgeTools(server, deps.knowledge, identity);

  if (deps.transfers && deps.transferRequest) server.registerTool('download_artifact', {
    description: 'Prepare original artifact bytes, an artifact ZIP, or a gallery ZIP for download through nebartva-http.',
    inputSchema: { project: z.string(), name: z.string(), gallery: z.boolean().optional() },
    annotations: { readOnlyHint: true },
  }, async args => {
    try { return ok({ result_transfer: await deps.transfers!.download(deps.transferRequest!, store, args.project, args.name, args.gallery) }); }
    catch (error) { if (error instanceof TransferFailure) return { content: [{ type: 'text' as const, text: JSON.stringify(error.envelope()) }], isError: true }; return fail('internal', 'Download preparation failed'); }
  });

  // ---- publish_artifact ---------------------------------------------------
  server.registerTool(
    'publish_artifact',
    {
      title: 'Publish artifact',
      description:
        "Publish a prepared transfer to Agora. Call files_prepare_upload with operation agora.artifact.publish and context {project,name,kind}, upload through nebartva-http, then pass transfer_id. kind defaults to auto; static_site requires the exact base_path /{project}/{name}/ and a website ZIP. bundle is a collection of non-website files. description is required on first publication. Existing names require deliberate overwrite:true. File bytes never enter MCP. Never automatically retry an uncertain publication." +
        (config.browser && !config.sites_public_origin
          ? " Static site publication is currently unavailable: the operator must configure sites_public_origin."
          : " Static site publication is enabled."),
      inputSchema: {
        project: z.string(),
        name: z.string(),
        ...(deps.transfers ? { transfer_id: z.string().optional() } : { upload_handle: z.string().optional() }),
        kind: z.enum(['auto', 'bundle', 'static_site']).optional(),
        base_path: z.string().optional().describe('Required for static_site: exactly /{normalized-project}/{normalized-name}/. Confirms the build uses this base path or relative URLs; leading / URLs refer to the content host root.'),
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
    async (raw: Parameters<typeof handlePublish>[0] & { upload_handle?: string }): Promise<ToolResult> => {
      const args = { ...raw, transfer_id: raw.transfer_id ?? raw.upload_handle };
      return withUploads(args.transfer_id ? [{ id: args.transfer_id, operation: 'agora.artifact.publish', context: { project: normalizeName(args.project), name: normalizeName(args.name), kind: args.kind ?? 'auto' } }] : [], () => handlePublish(args));
    },
  );

  async function handlePublish(args: {
    project: string;
    name: string;
    transfer_id?: string;
    kind?: 'auto' | 'bundle' | 'static_site';
    base_path?: string;
    description?: string;
    ttl_days?: number;
    overwrite?: boolean;
    git_origin?: GitOrigin;
  }): Promise<ToolResult> {
    const names = resolveNames(args.project, args.name);
    if ('content' in names) return names; // ToolResult
    const { project, name } = names;

    if (args.transfer_id === undefined) {
      return fail('bad_request', 'provide transfer_id from files_prepare_upload');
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
    if (kind === 'static_site') {
      const expected = `/${project}/${name}/`;
      if (args.base_path !== expected)
        return fail('bad_request', `static_site requires base_path: "${expected}". Build with this base path or relative asset URLs; leading / URLs refer to the content host root. Agora does not rewrite paths.`);
      if (config.browser && !config.sites_public_origin)
        return fail('bad_request', 'static_site is unavailable until the operator configures an authenticated sites_public_origin on a dedicated hostname. Your transfer_id is still reusable.');
    } else if (args.base_path !== undefined) {
      return fail('bad_request', 'base_path is only valid with kind: static_site');
    }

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
    // the whitelist; the CONTENT must be an uploaded zip. The store runs
    // validation FIRST, then extracts — a rejection surfaces the exact
    // ZipError code and leaves the handle claimable.
    if (kind === 'bundle' || kind === 'static_site') {
      if (args.transfer_id !== undefined) {
        return handlePublishBundleFromHandle(args.transfer_id, core);
      }
      return fail('bad_request', 'bundle content must be uploaded with transfer_id');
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

    // transfer_id: read the staged bytes, publish, consume only on success.
    return handlePublishFromHandle(args.transfer_id, core);
  }

  interface PublishCore {
    project: string;
    name: string;
    description?: string;
    ttlDays: number;
    overwrite?: boolean;
    gitOrigin?: GitOrigin;
    /** 'auto' | 'bundle' | 'static_site' — decides the stored kind. */
    kind: 'auto' | 'bundle' | 'static_site';
  }

  async function handlePublishFromHandle(handle: string, core: PublishCore): Promise<ToolResult> {
    // Shared uploads arrive here only inside an owned, operation-bound claim.
    // The store may rename the disposable domain copy; canonical transfer bytes
    // stay immutable until the shared engine confirms this operation's outcome.
    let claim: { binPath: string; sizeBytes: number };
    try {
      const resolved = resolveUpload(handle);
      claim = { binPath: resolved.binPath, sizeBytes: resolved.sizeBytes };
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
      if (deps.transfers) consumed.add(handle); else await staging.consumeRecord(handle).catch(() => undefined);
    }
    return result;
  }

  /** Publish an archive from its claimed domain copy, then confirm consumption. */
  async function handlePublishBundleFromHandle(handle: string, core: PublishCore): Promise<ToolResult> {
    // resolveForRead only confirms the handle is known and its `.bin` is still
    // on disk (bad_handle otherwise). The magic-byte gate now runs in the store
    // against the CLAIMED path so it is inside the mutex, after the atomic claim.
    try {
      resolveUpload(handle);
    } catch (e) {
      if (e instanceof StagingError) return fail('bad_handle', e.message);
      return fail('internal', e instanceof Error ? e.message : String(e));
    }

    const result = await publishToStore(
      { bundleStaged: { binPath: resolveUpload(handle).binPath, claimedPath: resolveUpload(handle).claimedPath } },
      core,
    );
    // Consume (delete the claimed bytes + `.json` + record) ONLY on success.
    if (!result.isError) {
      await consumeUpload(handle).catch(() => undefined);
    }
    return result;
  }

  /**
   * Shared store.publish call for staged (rename-claim) and bundle
   * (zip-extract) content sources. `kind: 'auto'` is passed as undefined so
   * store.kindFor() picks the kind (.md ⇒ markdown, every other whitelisted ext ⇒
   * file); `kind: 'bundle'` forces the bundle kind.
   */
  async function publishToStore(source: ContentSource, core: PublishCore): Promise<ToolResult> {
    const input: PublishInput = {
      project: core.project,
      name: core.name,
      description: core.description,
      ttl_days: core.ttlDays,
      overwrite: core.overwrite,
      git_origin: core.gitOrigin,
      kind: core.kind === 'auto' ? undefined : core.kind,
      ...source,
      transferSignal,
      transferAdmission,
    };
    try {
      const meta = await store.publish(input, identity);
      return ok({
        url: `${config.public_origin}/${meta.project}/${meta.name}`,
        project: meta.project,
        name: meta.name,
        kind: meta.kind,
        ...(meta.kind === 'static_site' ? {
          base_path: `/${meta.project}/${meta.name}/`,
          site_url: `${config.sites_public_origin ?? config.public_origin}/${meta.project}/${meta.name}/`,
        } : {}),
        size_bytes: meta.size_bytes,
        expires_at: meta.expires_at,
      });
    } catch (e) {
      // A lost rename-claim race (staged bytes already moved) ⇒ bad_handle.
      if (e instanceof StagedBytesGoneError) return fail('bad_handle', e.message);
      // Bundle safety rejections carry their own code.
      if (e instanceof ZipError) return fail(e.code, e.message);
      if (e instanceof ArtifactError) return fromArtifactError(e, store);
      throw e;
    }
  }

  /** default when absent; integer in 1..max_ttl (in days) else invalid_ttl. */
  function resolveTtl(ttl: number | undefined): number | ToolResult {
    if (ttl === undefined) return config.default_ttl / DAY_MS;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > config.max_ttl / DAY_MS) {
      return fail('invalid_ttl', `ttl_days must be an integer in 1..${config.max_ttl / DAY_MS}`);
    }
    return ttl;
  }

  // ---- get_artifact -------------------------------------------------------
  server.registerTool(
    'get_artifact',
    {
      title: 'Get artifact',
      description: 'Get metadata and the URL of one artifact. main_project names its real logical project; projects lists every membership. Additional memberships do not create alternate folder locations.',
      inputSchema: { project: z.string(), name: z.string() },
    },
    async (args): Promise<ToolResult> => {
      const names = resolveNames(args.project, args.name);
      if ('content' in names) return names;
      const meta = store.get(names.project, names.name);
      if (!meta) return fail('not_found', `${names.project}/${names.name} not found`);
      const view = await withUrl(meta, config.public_origin, store);
      return ok({ ...view,
        ...(deps.knowledge ? await deps.knowledge.projectMetadata(meta.project + '/' + meta.name) : {
          main_project: meta.project,
          projects: [...new Set([meta.project, ...filterAdditionalProjects(view.additional_projects).projects])].map((name) => ({ name, kazi: null })),
          kazi_status: 'disabled',
        }),
      });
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
      const known = store.projectNames(await store.organization());
      return ok({ artifacts: await Promise.all(list.map((m) => withUrl(m, config.public_origin, store, known))) });
    },
  );

  // ---- update_expiry ------------------------------------------------------
  server.registerTool(
    'update_expiry',
    {
      title: 'Update expiry',
      description: 'Set a stored expiry: now + ttl_days (max 30). Enforced only when content expiration is enabled.',
      inputSchema: { project: z.string(), name: z.string(), ttl_days: z.number().optional() },
    },
    async (args): Promise<ToolResult> => {
      const names = resolveNames(args.project, args.name);
      if ('content' in names) return names;
      // absent/non-int/out-of-range ⇒ invalid_ttl (no default applied here).
      const ttl = args.ttl_days;
      if (ttl === undefined || !Number.isInteger(ttl) || ttl < 1 || ttl > config.max_ttl / DAY_MS) {
        return fail('invalid_ttl', `ttl_days must be an integer in 1..${config.max_ttl / DAY_MS}`);
      }
      try {
        const meta = await store.updateExpiry(names.project, names.name, ttl, identity);
        return ok({ project: meta.project, name: meta.name, expires_at: meta.expires_at });
      } catch (e) {
        if (e instanceof ArtifactError) return fromArtifactError(e, store);
        return fail('internal', e instanceof Error ? e.message : String(e));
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
        if (e instanceof ArtifactError) return fromArtifactError(e, store);
        return fail('internal', e instanceof Error ? e.message : String(e));
      }
    },
  );

  const galleryImageSchema = z.object({
    name: z.string(),
    ...(deps.transfers ? { transfer_id: z.string() } : { upload_handle: z.string() }),
    caption: z.string().nullable().optional(),
    alt: z.string().nullable().optional(),
    group: z.string().nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  });
  const galleryOperationSchema = z.object({
    op: z.enum(['add', 'remove', 'rename', 'update_image', 'update_gallery', 'set_expiry']),
    name: z.string().optional(),
    new_name: z.string().optional(),
    ...(deps.transfers ? { transfer_id: z.string().optional() } : { upload_handle: z.string().optional() }),
    caption: z.string().nullable().optional(),
    alt: z.string().nullable().optional(),
    group: z.string().nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    title: z.string().optional(),
    description: z.string().nullable().optional(),
    ttl_days: z.number().optional(),
  });

  server.registerTool(
    'manage_gallery',
    {
      title: 'Manage gallery',
      description:
        'Create, incrementally update, or delete a gallery. Gallery images are normal Agora artifacts at /{project}/{filename}; when content expiration is enabled, their expiry is controlled by the gallery. Create accepts valid images and returns per-image errors for rejected inputs. Update takes an atomic operations array: if any operation fails, none are applied.',
      inputSchema: {
        action: z.enum(['create', 'update', 'delete']),
        project: z.string(),
        name: z.string(),
        title: z.string().optional(),
        description: z.string().optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
        ttl_days: z.number().optional(),
        images: z.array(galleryImageSchema).optional(),
        operations: z.array(galleryOperationSchema).optional(),
      },
    },
    async (raw): Promise<ToolResult> => {
      const args = { ...raw,
        images: raw.images?.map(image => ({ ...image, transfer_id: inputTransferId(image)! })),
        operations: raw.operations?.map(op => ({ ...op, transfer_id: inputTransferId(op) })),
      };
      return withUploads([
      ...(args.action === 'create' ? (args.images ?? []).map(image => ({ id: image.transfer_id, operation: 'agora.gallery.create_image', context: { project: normalizeName(args.project), gallery: normalizeName(args.name), name: normalizeName(image.name) } })) : []),
      ...(args.action === 'update' ? (args.operations ?? []).filter(op => op.op === 'add' && op.transfer_id && op.name).map(op => ({ id: op.transfer_id!, operation: 'agora.gallery.add_image', context: { project: normalizeName(args.project), gallery: normalizeName(args.name), name: normalizeName(op.name!) } })) : []),
    ], async () => {
      const names = resolveNames(args.project, args.name);
      if ('content' in names) return names;

      if (args.action === 'delete') {
        try {
          await store.removeGallery(names.project, names.name, identity);
          return ok({ deleted: true, project: names.project, name: names.name });
        } catch (error) {
          return fromGalleryError(error);
        }
      }

      if (args.action === 'create') {
        const title = boundedText(args.title, 'title', 1, 200);
        if (typeof title !== 'string') return title;
        const description = boundedOptionalText(args.description, 'description', 2_000);
        if (typeof description !== 'string') return description;
        const ttl = resolveTtl(args.ttl_days);
        if (typeof ttl !== 'number') return ttl;
        let galleryMetadata: JsonObject;
        try {
          galleryMetadata = normalizeMetadata(args.metadata);
        } catch (error) {
          return metadataFailure(error);
        }
        if (!args.images || args.images.length === 0) {
          return fail('bad_request', 'images must contain at least one upload');
        }

        const candidates: GalleryStagedImage[] = [];
        const inputFailures: Array<GalleryImageFailure | GalleryInputFailure> = [];
        for (const [index, raw] of args.images.entries()) {
          const parsed = resolveGalleryImage(raw, index);
          if ('error' in parsed) {
            inputFailures.push(parsed);
          } else {
            candidates.push(parsed);
          }
        }
        if (candidates.length === 0) {
          return fail('bad_request', 'a gallery requires at least one valid image', {
            image_errors: inputFailures,
          });
        }

        try {
          const result = await store.createGallery(
            {
              project: names.project,
              name: names.name,
              title,
              description,
              metadata: galleryMetadata,
              ttlDays: ttl,
              images: candidates,
              transferSignal,
              transferAdmission,
            },
            identity,
          );
          for (const handle of result.consumedHandles) {
            await consumeUpload(handle).catch(() => undefined);
          }
          return ok({
            gallery: await withGalleryUrls(result.gallery, config.public_origin, store),
            image_errors: [...inputFailures, ...result.failures],
          });
        } catch (error) {
          return fromGalleryError(error, { image_errors: inputFailures });
        }
      }

      if (!args.operations || args.operations.length === 0) {
        return fail('bad_request', 'operations must contain at least one operation');
      }
      const operations: GalleryUpdateOperation[] = [];
      for (const [index, raw] of args.operations.entries()) {
        const parsed = resolveGalleryOperation(raw, index);
        if ('content' in parsed) return parsed;
        operations.push(parsed);
      }
      try {
        const result = await store.updateGallery(
          { project: names.project, name: names.name, operations, transferSignal, transferAdmission },
          identity,
        );
        for (const handle of result.consumedHandles) {
          await consumeUpload(handle).catch(() => undefined);
        }
        return ok({ gallery: await withGalleryUrls(result.gallery, config.public_origin, store) });
      } catch (error) {
        return fromGalleryError(error);
      }
    });
    },
  );

  server.registerTool(
    'get_gallery',
    {
      title: 'Get gallery',
      description: 'Get one live gallery, its image metadata, direct artifact URLs, and ZIP URL.',
      inputSchema: { project: z.string(), name: z.string() },
    },
    async (args): Promise<ToolResult> => {
      const names = resolveNames(args.project, args.name);
      if ('content' in names) return names;
      const gallery = store.getGallery(names.project, names.name);
      if (!gallery) return fail('not_found', `${names.project}/${names.name} gallery not found`);
      return ok(await withGalleryUrls(gallery, config.public_origin, store));
    },
  );

  server.registerTool(
    'list_galleries',
    {
      title: 'List galleries',
      description: 'List live galleries, optionally filtered by project or creating/updating agent.',
      inputSchema: { project: z.string().optional(), agent: z.string().optional() },
    },
    async (args): Promise<ToolResult> => {
      const project = args.project === undefined ? undefined : normalizeName(args.project);
      let galleries = store.listGalleries();
      if (project !== undefined) galleries = galleries.filter((gallery) => gallery.project === project);
      if (args.agent !== undefined) {
        galleries = galleries.filter(
          (gallery) => gallery.created_by === args.agent || gallery.updated_by === args.agent,
        );
      }
      const known = store.projectNames(await store.organization());
      return ok({
        galleries: await Promise.all(galleries.map((gallery) => withGalleryUrls(gallery, config.public_origin, store, known))),
      });
    },
  );

  function boundedText(
    value: string | undefined,
    label: string,
    min: number,
    max: number,
  ): string | ToolResult {
    if (value === undefined || value.length < min || value.length > max) {
      return fail('bad_request', `${label} must be ${min}–${max} characters`);
    }
    return value;
  }

  function boundedOptionalText(
    value: string | undefined,
    label: string,
    max: number,
  ): string | ToolResult {
    if (value === undefined) return '';
    if (value.length > max) return fail('bad_request', `${label} must be at most ${max} characters`);
    return value;
  }

  function nullableField(
    value: string | null | undefined,
    label: string,
    max: number,
  ): string | null | ToolResult {
    if (value === undefined || value === null) return value ?? null;
    if (value.length > max) return fail('bad_request', `${label} must be at most ${max} characters`);
    return value;
  }

  function metadataFailure(error: unknown): ToolResult {
    if (error instanceof GalleryValidationError) return fail('bad_metadata', error.message);
    return fail('bad_metadata', error instanceof Error ? error.message : String(error));
  }

  function resolveGalleryImage(
    raw: {
      name: string;
      transfer_id: string;
      caption?: string | null;
      alt?: string | null;
      group?: string | null;
      metadata?: Record<string, unknown>;
    },
    index: number,
  ): GalleryStagedImage | GalleryInputFailure {
    const name = normalizeName(raw.name);
    if (!validateName(name)) {
      return { index, name, error: 'invalid_name', message: `invalid image name: ${raw.name}` };
    }
    const ext = extOf(name);
    if (!GALLERY_IMAGE_EXTS.has(ext) || !isAllowed(ext, config)) {
      return { index, name, error: 'invalid_image', message: `gallery image extension is not allowed: .${ext}` };
    }
    const caption = nullableField(raw.caption, 'caption', 1_000);
    if (caption && typeof caption !== 'string') return { index, name, ...JSON.parse(caption.content[0]!.text) };
    const alt = nullableField(raw.alt, 'alt', 1_000);
    if (alt && typeof alt !== 'string') return { index, name, ...JSON.parse(alt.content[0]!.text) };
    const group = nullableField(raw.group, 'group', 100);
    if (group && typeof group !== 'string') return { index, name, ...JSON.parse(group.content[0]!.text) };
    let metadata: JsonObject;
    try {
      metadata = normalizeMetadata(raw.metadata);
    } catch (error) {
      return {
        index,
        name,
        error: 'bad_metadata',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    try {
      const claimed = resolveUpload(raw.transfer_id);
      return {
        index,
        name,
        uploadHandle: raw.transfer_id,
        binPath: claimed.binPath,
        claimedPath: claimed.claimedPath,
        caption: typeof caption === 'string' ? caption : null,
        alt: typeof alt === 'string' ? alt : null,
        group: typeof group === 'string' ? group : null,
        metadata,
      };
    } catch (error) {
      return {
        index,
        name,
        error: 'bad_handle',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  function resolveGalleryOperation(
    raw: {
      op: 'add' | 'remove' | 'rename' | 'update_image' | 'update_gallery' | 'set_expiry';
      name?: string;
      new_name?: string;
      transfer_id?: string;
      caption?: string | null;
      alt?: string | null;
      group?: string | null;
      metadata?: Record<string, unknown>;
      title?: string;
      description?: string | null;
      ttl_days?: number;
    },
    index: number,
  ): GalleryUpdateOperation | ToolResult {
    if (raw.op === 'add') {
      if (raw.name === undefined || raw.transfer_id === undefined) {
        return fail('bad_request', `operation ${index}: add requires name and transfer_id`);
      }
      const resolved = resolveGalleryImage(
        {
          name: raw.name,
          transfer_id: raw.transfer_id,
          caption: raw.caption,
          alt: raw.alt,
          group: raw.group,
          metadata: raw.metadata,
        },
        index,
      );
      if (!('uploadHandle' in resolved)) {
        return fail((resolved.error as ErrorCode) ?? 'bad_request', String(resolved.message ?? 'invalid image'));
      }
      return { op: 'add', image: resolved };
    }
    if (raw.op === 'remove') {
      if (raw.name === undefined) return fail('bad_request', `operation ${index}: remove requires name`);
      const name = normalizeName(raw.name);
      if (!validateName(name)) return fail('invalid_name', `operation ${index}: invalid image name`);
      return { op: 'remove', name };
    }
    if (raw.op === 'rename') {
      if (raw.name === undefined || raw.new_name === undefined) {
        return fail('bad_request', `operation ${index}: rename requires name and new_name`);
      }
      const name = normalizeName(raw.name);
      const newName = normalizeName(raw.new_name);
      if (!validateName(name) || !validateName(newName)) {
        return fail('invalid_name', `operation ${index}: invalid image name`);
      }
      const ext = extOf(newName);
      if (!GALLERY_IMAGE_EXTS.has(ext) || !isAllowed(ext, config)) {
        return fail('invalid_image', `operation ${index}: gallery image extension is not allowed: .${ext}`);
      }
      return { op: 'rename', name, newName };
    }
    if (raw.op === 'update_image') {
      if (raw.name === undefined) return fail('bad_request', `operation ${index}: update_image requires name`);
      const name = normalizeName(raw.name);
      if (!validateName(name)) return fail('invalid_name', `operation ${index}: invalid image name`);
      const caption = raw.caption === undefined ? undefined : nullableField(raw.caption, 'caption', 1_000);
      if (caption && typeof caption !== 'string') return caption;
      const alt = raw.alt === undefined ? undefined : nullableField(raw.alt, 'alt', 1_000);
      if (alt && typeof alt !== 'string') return alt;
      const group = raw.group === undefined ? undefined : nullableField(raw.group, 'group', 100);
      if (group && typeof group !== 'string') return group;
      let metadata: JsonObject | undefined;
      try {
        metadata = raw.metadata === undefined ? undefined : normalizeMetadata(raw.metadata);
      } catch (error) {
        return metadataFailure(error);
      }
      if (caption === undefined && alt === undefined && group === undefined && metadata === undefined) {
        return fail('bad_request', `operation ${index}: update_image has no changes`);
      }
      return {
        op: 'update_image',
        name,
        caption: typeof caption === 'string' ? caption : caption === null ? null : undefined,
        alt: typeof alt === 'string' ? alt : alt === null ? null : undefined,
        group: typeof group === 'string' ? group : group === null ? null : undefined,
        metadata,
      };
    }
    if (raw.op === 'update_gallery') {
      const title = raw.title === undefined ? undefined : boundedText(raw.title, 'title', 1, 200);
      if (title !== undefined && typeof title !== 'string') return title;
      const description = raw.description === undefined
        ? undefined
        : boundedOptionalText(raw.description ?? '', 'description', 2_000);
      if (description !== undefined && typeof description !== 'string') return description;
      let metadata: JsonObject | undefined;
      try {
        metadata = raw.metadata === undefined ? undefined : normalizeMetadata(raw.metadata);
      } catch (error) {
        return metadataFailure(error);
      }
      if (title === undefined && description === undefined && metadata === undefined) {
        return fail('bad_request', `operation ${index}: update_gallery has no changes`);
      }
      return { op: 'update_gallery', title, description, metadata };
    }
    const ttl = resolveTtl(raw.ttl_days);
    if (typeof ttl !== 'number') return ttl;
    return { op: 'set_expiry', ttlDays: ttl };
  }

  function fromGalleryError(error: unknown, extras?: Record<string, unknown>): ToolResult {
    if (error instanceof TransferAdmissionError) throw error;
    if (error instanceof GalleryError) return fail(error.code, error.message, extras);
    return fail('internal', error instanceof Error ? error.message : String(error), extras);
  }

  // repoDir + now are threaded through McpDeps for future use (the store owns
  // bundle extraction and paths, so the tool handlers do not need them yet).
  void repoDir;
  void now;

  return server;
}
