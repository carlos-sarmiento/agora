// POST /upload: bearer-auth raw-body upload into staging. NO
// bodyLimit — the streaming loop counts bytes and aborts at
// max_upload_mb, deleting the partial. On success: register the handle and
// return 200 {handle, size_bytes, expires_at}. Client disconnect mid-stream ⇒
// delete partial + no record.

import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Hono, MiddlewareHandler } from 'hono';
import type { HttpBindings } from '@hono/node-server';
import type { Config } from '../config.js';
import type { Staging } from '../staging.js';
import type { StagingRecord } from '../types.js';

type Env = { Bindings: HttpBindings; Variables: { identity: string; uploadDigest?: string } };

export interface UploadDeps {
  config: Config;
  staging: Staging;
  now: () => number;
}

/** Thrown by the counting Transform when the byte total exceeds the cap (I1). */
class CapExceededError extends Error {
  constructor() {
    super('upload exceeds max_upload_mb');
    this.name = 'CapExceededError';
  }
}

export function registerUploadRoute(
  app: Hono<Env>,
  bearerAuth: MiddlewareHandler<Env>,
  deps: UploadDeps,
): void {
  const { config, staging, now } = deps;
  const maxBytes = config.max_upload_mb * 1024 * 1024;

  app.post('/upload', bearerAuth, async (c) => {
    const identity = c.get('identity');
    const handle = randomUUID();
    const binPath = staging.binPath(handle);

    const webStream = c.req.raw.body;
    if (!webStream) {
      return c.json({ error: 'bad_request', message: 'empty upload body' }, 400);
    }

    // Ensure the staging dir exists before opening the write stream.
    await mkdir(dirname(binPath), { recursive: true });

    const source = Readable.fromWeb(webStream as Parameters<typeof Readable.fromWeb>[0]);
    const sink = createWriteStream(binPath);

    // Counting pass-through: throws a typed error the instant the running total
    // exceeds the cap. Under stream.pipeline() the throw tears down the whole
    // chain cleanly (source + sink destroyed, sink fd closed) — no destroy-race
    // (I1). `size` holds the final byte count on the success path.
    const hash = createHash('sha256');
    let size = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        size += chunk.byteLength;
        if (size > maxBytes) {
          cb(new CapExceededError());
          return;
        }
        cb(null, chunk);
      },
    });

    const cleanup = async () => {
      await rm(binPath, { force: true }).catch(() => undefined);
    };

    try {
      await pipeline(source, counter, sink);
    } catch (e) {
      // pipeline() has already destroyed every stream and closed the sink fd;
      // just delete the partial.
      await cleanup();
      if (e instanceof CapExceededError) {
        return c.json({ error: 'too_large', max_mb: config.max_upload_mb }, 413);
      }
      // Client disconnect (aborted request stream) or a disk write error ⇒ no
      // record, partial deleted. Nothing useful to return to a disconnected
      // client, but keep a defined response.
      return c.json({ error: 'internal', message: 'upload failed' }, 500);
    }

    const expected = c.get('uploadDigest');
    if (expected && hash.digest('base64url') !== expected) {
      await cleanup();
      return c.json({ error: 'Upload does not match attested digest' }, 401);
    }

    const createdAt = new Date(now()).toISOString();
    const record: StagingRecord = {
      handle,
      size_bytes: size,
      agent: identity,
      created_at: createdAt,
    };
    await staging.register(record);

    const expiresAt = new Date(now() + config.staging_claim_minutes * 60_000).toISOString();
    return c.json({ handle, size_bytes: size, expires_at: expiresAt }, 200);
  });
}
