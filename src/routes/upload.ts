// POST /upload: bearer-auth raw-body upload into staging. NO
// bodyLimit — the streaming loop counts bytes and aborts at
// max_upload_mb, deleting the partial. On success: register the handle and
// return 200 {handle, size_bytes, expires_at}. Client disconnect mid-stream ⇒
// delete partial + no record.

import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Hono, MiddlewareHandler } from 'hono';
import type { HttpBindings } from '@hono/node-server';
import type { Config } from '../config.js';
import type { Staging } from '../staging.js';
import type { StagingRecord } from '../types.js';

type Env = { Bindings: HttpBindings; Variables: { identity: string } };

export interface UploadDeps {
  config: Config;
  staging: Staging;
  now: () => number;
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

    let size = 0;
    let aborted: 'too_large' | 'disconnect' | 'error' | null = null;

    const cleanup = async () => {
      await rm(binPath, { force: true }).catch(() => undefined);
    };

    try {
      await new Promise<void>((resolve, reject) => {
        source.on('data', (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > maxBytes) {
            aborted = 'too_large';
            source.destroy();
            sink.destroy();
            reject(new Error('too_large'));
          }
        });
        // Client disconnect: node-server aborts the request stream ⇒ 'aborted'
        // or premature 'close'/'error' before 'end'. Treat as disconnect.
        source.on('aborted', () => {
          if (!aborted) aborted = 'disconnect';
          sink.destroy();
          reject(new Error('disconnect'));
        });
        source.on('error', (e) => {
          if (!aborted) aborted = 'error';
          sink.destroy();
          reject(e);
        });
        sink.on('error', (e) => {
          if (!aborted) aborted = 'error';
          reject(e);
        });
        sink.on('finish', () => resolve());
        source.pipe(sink);
      });
    } catch {
      await cleanup();
      if (aborted === 'too_large') {
        return c.json({ error: 'too_large', max_mb: config.max_upload_mb }, 413);
      }
      // disconnect / stream error ⇒ no record, partial deleted. Nothing to
      // return to a disconnected client, but keep a defined response.
      return c.json({ error: 'internal', message: 'upload failed' }, 500);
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
