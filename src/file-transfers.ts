import { TransferAdmissionError, checkTransferAdmission } from './transfer-admission.js';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, rm, lstat } from 'node:fs/promises';
import { join, dirname, parse, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { ZipFile } from 'yazl';
import type { Context } from 'hono';
import {
  TransferStore, TransferFailure, type VerifiedAccess, type Operation,
  type JsonObject, type ConsumeOutcome,
} from '@oripoto/nebartva-file-transfers';
import type { Config } from './config.js';
import type { AppEnv } from './server.js';
import type { Store } from './store.js';
import { uniqueZipFolder } from './gallery.js';
import { Authorizer } from '@oripoto/nebartva-resource';
import { honoFacts } from '@oripoto/nebartva-resource/hono';
import { transferFailure, verifiedAccess } from './nebartva.js';
import { normalizeName, validateName, validateProject, RESERVED_PROJECT_NAMES, extOf, mimeFor } from './names.js';

export interface TransferRequest { context: Context<AppEnv>; verified?: VerifiedAccess }
export interface ClaimedUpload { binPath: string; claimedPath: string; sizeBytes: number }
export interface TransferInput { id: string; operation: string; context: JsonObject }
export interface DomainResult { isError?: boolean; content: { type: 'text'; text: string }[] }
// The canonical requirement stored with each transfer: Agora's one capability.
const AUTHORIZATION = { type: 'agora.access', payload: { resource: 'agora' } };

function operation(id: string, fields: string[], direction: 'upload' | 'download', maximum: number): Operation {
  const properties = Object.fromEntries(fields.map(key => [key, key === 'kind'
    ? { type: 'string', enum: ['auto', 'bundle', 'static_site'] } : { type: 'string', minLength: 1 }]));
  return { id, upload: direction === 'upload', download: direction === 'download', maxFileBytes: maximum,
    contextSchema: { type: 'object', properties, required: fields, additionalProperties: false },
    resolve(input) {
      const context: JsonObject = {};
      for (const field of fields) {
        if (typeof input[field] !== 'string') throw new TransferFailure('invalid_argument', `Missing ${field}`);
        const value = field === 'kind' ? input[field] as string : normalizeName(input[field] as string);
        if (field !== 'kind' && !(field === 'project' ? validateProject(value) && !RESERVED_PROJECT_NAMES.has(value) : validateName(value)))
          throw new TransferFailure('invalid_argument', `Invalid ${field}`);
        context[field] = value;
      }
      return { context, authorization: AUTHORIZATION };
    } };
}

export class AgoraTransfers {
  private constructor(readonly engine: TransferStore<TransferRequest>, private workspace: string) {}
  static async create(config: Config): Promise<AgoraTransfers> {
    if (!config.nebartva) throw new Error('Nebartva configuration is required for file transfers');
    const workspace = await privateWorkspace(join(config.data_dir, 'domain-transfers'));
    const maximum = config.max_upload_mb * 1024 * 1024;
    const authorizer = new Authorizer(config.nebartva);
    const engine = await TransferStore.create<TransferRequest>({
      directory: join(config.data_dir, 'file-transfers'), serviceId: config.nebartva.serviceId, origin: config.public_origin,
      limits: { maxFileBytes: maximum },
      operations: [
        operation('agora.artifact.publish', ['project', 'name', 'kind'], 'upload', maximum),
        operation('agora.gallery.create_image', ['project', 'gallery', 'name'], 'upload', maximum),
        operation('agora.gallery.add_image', ['project', 'gallery', 'name'], 'upload', maximum),
        operation('agora.artifact.download', ['project', 'name'], 'download', maximum),
        operation('agora.gallery.download', ['project', 'gallery'], 'download', maximum),
      ],
      requestSignal: request => request.context?.req?.raw?.signal,
      authority: { async authorize(request, requirement, binding) {
        // MCP middleware already spent this request's attestation online. Reuse only
        // its trusted request-local decision; transfer HTTP always authenticates anew.
        if (!binding && request.verified) return request.verified;
        if (!binding) throw new TransferFailure('unauthenticated', 'Verified Nebartva session required');
        // The binding's digest is the engine's own (computed from the received
        // chunk); the engine hashes the bytes it consumes again before committing.
        const facts = honoFacts(request.context, { bodySha256: binding.body_sha256 });
        try {
          return verifiedAccess(requirement === null
            ? await authorizer.authenticate(facts)
            : await authorizer.authorize(facts, { capability: authorizer.defaultCapability() }));
        } catch (error) { throw transferFailure(error); }
      } },
    });
    // Domain copies are disposable; shared claims remain authoritative on restart.
    // Acquire the engine ownership lock before removing old domain copies.
    try {
      for (const name of await readdir(workspace)) await rm(join(workspace, name), { recursive: true, force: true });
    } catch (error) { await engine.close(); throw error; }
    return new AgoraTransfers(engine, workspace);
  }

  async runUploads<T extends DomainResult>(request: TransferRequest, inputs: TransferInput[],
    action: (uploads: Map<string, ClaimedUpload>, consumed: Set<string>, signal: AbortSignal, admit: () => void) => Promise<T>): Promise<T> {
    if (new Set(inputs.map(input => input.id)).size !== inputs.length)
      throw new TransferFailure('invalid_argument', 'Each input transfer must be distinct');
    const uploads = new Map<string, ClaimedUpload>();
    const consumed = new Set<string>();
    const directory = await mkdtemp(join(this.workspace, 'claim-'));
    let result: T | undefined;
    let uncertain = false;
    let actionInvoked = false;
    let admissionFailure: unknown;
    const signals: AbortSignal[] = [];
    const admissions: (() => void)[] = [];
    async function callbackResult(): Promise<ConsumeOutcome> {
      if (!result || uncertain) return { outcome: 'uncertain' };
      return { outcome: 'before_effect_failure' };
    }
    const claim = async (index: number): Promise<void> => {
      if (index === inputs.length) {
        const signal = AbortSignal.any(signals);
        const admit = () => { checkTransferAdmission(signal); for (const admission of admissions) checkTransferAdmission(signal, admission); };
        try { admit(); } catch (error) { admissionFailure = error; return; }
        actionInvoked = true;
        result = await action(uploads, consumed, signal, admit);
        if (result.isError) {
          try { uncertain = JSON.parse(result.content[0]!.text).error === 'internal'; }
          catch { uncertain = true; }
        }
        return;
      }
      const input = inputs[index]!;
      let entered = false;
      let outcome: ConsumeOutcome;
      try { outcome = await this.engine.consumeUpload(request, input.id, input.operation, input.context, async reader => {
        entered = true;
        signals.push(reader.signal);
        admissions.push(reader.admit);
        const binPath = join(directory, `${index}.bin`);
        try {
          const handle = await open(binPath, 'wx', 0o600);
          try { for await (const chunk of reader.open()) { checkTransferAdmission(reader.signal); await handle.writeFile(chunk); } checkTransferAdmission(reader.signal); await handle.sync(); }
          finally { await handle.close(); }
        } catch {
          admissionFailure = new TransferFailure('unavailable', 'Unable to prepare domain staging; provider operation was not started');
          return { outcome: 'before_effect_failure' };
        }
        uploads.set(input.id, { binPath, claimedPath: join(directory, `${index}.claimed`), sizeBytes: reader.sizeBytes });
        try { await claim(index + 1); }
        catch (error) {
          // Acquiring a later claim failed before the domain action was invoked.
          if (!actionInvoked || error instanceof TransferAdmissionError) { admissionFailure = error; actionInvoked = false; return { outcome: 'before_effect_failure' }; }
          uncertain = true;
          throw error;
        }
        if (consumed.has(input.id)) return { outcome: 'succeeded' };
        if (!result) return { outcome: actionInvoked ? 'uncertain' : 'before_effect_failure' };
        return callbackResult();
      }); } catch (error) {
        if (!entered && input.operation === 'agora.gallery.create_image' && error instanceof TransferFailure &&
            ['not_found', 'transfer_not_ready', 'transfer_in_use'].includes(error.code)) {
          // Creation retains its per-image rejection behavior; no bytes are made
          // available for this input, so the domain validator reports bad_handle.
          await claim(index + 1); return;
        }
        throw error;
      }
      if (!entered || outcome.outcome === 'uncertain') uncertain = true;
    };
    try {
      await claim(0);
      if (uncertain) throw new TransferFailure('conflict', 'Publication outcome is uncertain; do not retry automatically');
      if (!result && admissionFailure) {
        if (admissionFailure instanceof TransferFailure) throw admissionFailure;
        if (admissionFailure instanceof TransferAdmissionError) throw new TransferFailure('permission_denied', 'Transfer admission failed before provider effects');
        throw new TransferFailure('unavailable', 'Unable to claim all uploads before provider effects');
      }
      if (!result) throw new TransferFailure('transfer_in_use', 'Unable to claim all input transfers; no domain result is available');
      return result;
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  async download(request: TransferRequest, store: Store, project: string, name: string, gallery = false) {
    project = normalizeName(project); name = normalizeName(name);
    const metadata = gallery ? store.getGallery(project, name) : store.get(project, name);
    if (!metadata) throw new TransferFailure('not_found', 'Artifact not found');
    const archive = gallery || ('kind' in metadata && ['bundle', 'static_site'].includes(metadata.kind));
    return this.engine.prepareDownload(request, {
      operation: gallery ? 'agora.gallery.download' : 'agora.artifact.download',
      context: gallery ? { project, gallery: name } : { project, name },
      filename: archive ? `${name}.zip` : name,
      mimeType: archive ? 'application/zip' : mimeFor(extOf(name)).split(';')[0]!,
    }, signal => snapshot(store, signal, () => {
      const current = gallery ? store.getGallery(project, name) : store.get(project, name);
      if (!current || JSON.stringify(current) !== JSON.stringify(metadata)) throw new TransferFailure('conflict', 'Artifact changed during download preparation');
      if (!archive) return createReadStream(store.artifactAbs(project, name), { signal });
      const zip = new ZipFile();
      const stream = zip.outputStream as unknown as Readable;
      const abort = () => stream.destroy(new Error('Download cancelled'));
      signal.addEventListener('abort', abort, { once: true });
      stream.once('close', () => signal.removeEventListener('abort', abort));
      void (async () => {
        if (gallery && 'images' in metadata) {
          const folders = new Map<string | null, string>();
          const usedFolders = new Set<string>();
          for (const image of metadata.images) {
            if (!store.get(project, image.name)) throw new Error('Missing gallery image');
            let folder = folders.get(image.group);
            if (folder === undefined) { folder = uniqueZipFolder(image.group ?? 'ungrouped', usedFolders); folders.set(image.group, folder); }
            zip.addFile(store.artifactAbs(project, image.name), `${folder}/${image.name}`);
          }
          zip.addBuffer(Buffer.from(JSON.stringify(metadata, null, 2) + '\n'), 'gallery.json');
        } else {
          const root = store.artifactAbs(project, name);
          const walk = async (relative: string): Promise<void> => {
            for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
              const child = relative ? `${relative}/${entry.name}` : entry.name;
              const stat = await lstat(join(root, child));
              if (stat.isSymbolicLink()) throw new Error('Symlink in artifact');
              if (entry.isDirectory()) await walk(child);
              else if (entry.isFile()) zip.addFile(join(root, child), child);
              else throw new Error('Unsupported artifact entry');
            }
          };
          await walk('');
        }
        zip.end();
      })().catch(error => stream.destroy(error));
      return stream;
    }));
  }
}

async function* snapshot(store: Store, signal: AbortSignal, source: () => AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  let acquired!: () => void;
  let release!: () => void;
  let entered = false;
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  const done = new Promise<void>(resolve => { release = resolve; });
  const lock = store.withReadSnapshot(async () => { entered = true; acquired(); await done; });
  const failed = lock.then(() => { throw new Error('Snapshot lock ended before acquisition'); });
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason ?? new Error('Download cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    await Promise.race([ready, failed, cancelled]);
    signal.throwIfAborted();
    for await (const chunk of source()) { signal.throwIfAborted(); yield chunk; }
  } finally {
    release(); signal.removeEventListener('abort', abort);
    // Cancellation must not wait behind an unrelated long mutation. Its queued
    // callback sees the released promise and exits when it eventually acquires.
    if (entered) await lock;
    else void lock.catch(() => {});
  }
}

async function privateWorkspace(path: string): Promise<string> {
  path = resolve(path);
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('Domain transfers require POSIX ownership');
  let ancestor = dirname(path);
  while (true) {
    const stat = await lstat(ancestor);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.uid !== 0 && stat.uid !== uid) ||
        ((stat.mode & 0o022) !== 0 && !((stat.mode & 0o1000) !== 0 && stat.uid === 0)))
      throw new Error('Unsafe domain transfer parent directory');
    if (ancestor === parse(ancestor).root) break;
    ancestor = dirname(ancestor);
  }
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o077) !== 0)
    throw new Error('Domain transfer workspace must be a private owned directory');
  return path;
}
