import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Context } from 'hono';
import type { AppEnv } from './server.js';

export const NebartvaSchema = z.object({
  authority_url: z.string().url().refine((s) => {
    const u = new URL(s);
    return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash;
  }),
  service_id: z.literal('agora'),
  service_token: z.string().min(32),
  validation_token: z.string().min(32),
  agent_ids: z.array(z.string().min(1)).min(1),
  timeout_seconds: z.number().positive().max(30).default(5),
}).strict();
export type NebartvaConfig = z.infer<typeof NebartvaSchema>;

export class AuthorizationError extends Error {
  constructor(readonly status: 401 | 403 | 503, message: string) { super(message); }
}

function claims(token: unknown): Record<string, unknown> {
  if (typeof token !== 'string' || token.length > 16384 || token.split('.').length !== 3) {
    throw new Error('invalid assertion');
  }
  const value: unknown = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid claims');
  return value as Record<string, unknown>;
}

export function signedDigest(attestation: string): string {
  const request = claims(attestation).request as Record<string, unknown> | undefined;
  const digest = request?.body_sha256;
  if (typeof digest !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(digest) ||
      Buffer.from(digest, 'base64url').toString('base64url') !== digest) {
    throw new AuthorizationError(401, 'Invalid request digest');
  }
  return digest;
}

export function uniqueHeader(c: Context<AppEnv>, name: string): string | undefined {
  const raw = c.env?.incoming?.rawHeaders;
  if (raw) {
    let count = 0;
    for (let i = 0; i < raw.length; i += 2) if (raw[i]!.toLowerCase() === name) count++;
    if (count > 1) throw new AuthorizationError(401, 'Duplicate authentication header');
  }
  const value = c.req.header(name);
  if (value !== undefined && (!value || value !== value.trim())) {
    throw new AuthorizationError(401, 'Invalid authentication header');
  }
  return value;
}

export async function authorize(config: NebartvaConfig, c: Context<AppEnv>, digest: string): Promise<string> {
  const attestation = uniqueHeader(c, 'nebartva-request');
  if (!attestation) throw new AuthorizationError(401, 'Nebartva attestation required');
  const headers: Record<string, string> = {};
  for (const name of ['content-type', 'idempotency-key']) {
    const value = uniqueHeader(c, name);
    if (value !== undefined) headers[name] = value;
  }
  const url = new URL(c.req.url);
  const key = headers['idempotency-key'];
  let decision: Record<string, unknown>;
  try {
    const response = await fetch(config.authority_url.replace(/\/$/, '') + '/v1/request-authorize', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(config.timeout_seconds * 1000),
      headers: { authorization: 'Bearer ' + config.service_token, 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 'nebartva.request-authorization.v1', request_attestation: attestation,
        observed_request: { method: c.req.method, path_query: c.env?.incoming?.url ?? url.pathname + url.search,
          headers, body_sha256: digest, ...(key ? { idempotency_key: key } : {}) },
        capability: { type: 'agora.access', payload: { resource: 'agora' }, scope: 'agent' },
        operation: key ? { operation_id: key } : {},
      }),
    });
    if (!response.ok || !response.body) throw new Error('authority failed');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 65536) throw new Error('oversized decision');
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
    decision = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    if (decision.version !== 'nebartva.request-authorization.v1' || typeof decision.allowed !== 'boolean' ||
        typeof decision.retry !== 'boolean' || !(decision.expires_at === null || Number.isInteger(decision.expires_at))) {
      throw new Error('invalid decision');
    }
    if (decision.allowed && (typeof decision.grant_id !== 'string' || !decision.grant_id ||
        decision.scope !== 'agent' || decision.reason || decision.retry ||
        (decision.expires_at !== null && Number(decision.expires_at) <= Date.now() / 1000))) {
      throw new Error('invalid allow');
    }
  } catch { throw new AuthorizationError(503, 'Nebartva authority unavailable or invalid response'); }
  if (!decision.allowed) throw new AuthorizationError(403, 'Standing Nebartva grant required');
  try {
    const outer = claims(attestation);
    const inner = claims(outer.assertion);
    if (outer.version !== 'nebartva.request-attestation.v1' || outer.aud !== 'agora' ||
        inner.version !== 'nebartva.local-session.v1' || inner.aud !== 'nebartva-local-signer' ||
        typeof inner.agent_id !== 'string' || !config.agent_ids.includes(inner.agent_id)) throw new Error('invalid actor');
    return inner.agent_id;
  } catch { throw new AuthorizationError(401, 'Invalid Nebartva agent identity'); }
}

export function validateGrant(config: NebartvaConfig, authorization: string | undefined, value: unknown): object {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  if (!timingSafeEqual(digest(authorization ?? ''), digest('Bearer ' + config.validation_token))) {
    throw new AuthorizationError(401, 'Invalid callback credential');
  }
  const request = z.object({
    agent_id: z.string().refine((s) => config.agent_ids.includes(s)),
    session_fingerprint: z.string().min(1), type: z.literal('agora.access'),
    payload: z.object({ resource: z.literal('agora') }).strict(),
    requested: z.object({ scope: z.literal('agent'), standing: z.literal(true) }).strict(),
  }).strict().safeParse(value);
  if (!request.success) return { valid: false };
  return { valid: true, canonical_type: 'agora.access', canonical_payload: { resource: 'agora' },
    requested_option: request.data.requested, approval_options: [],
    display: { title: 'Agora access', summary: "Upload and publish artifacts using the agent's existing Agora permissions." } };
}
