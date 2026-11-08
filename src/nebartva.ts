import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod/v3';
import type { VerifiedAccess } from '@oripoto/nebartva-file-transfers';
import type { Context } from 'hono';
import { SECOND_MS, durationSchema } from './duration.js';
import type { AppEnv } from './server.js';

export const NebartvaSchema = z.object({
  authority_url: z.string().url().refine((s) => {
    const u = new URL(s);
    return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash;
  }),
  service_id: z.literal('agora'),
  service_token: z.string().min(32),
  validation_token: z.string().min(32),
  // duration in milliseconds, 1ms..30s.
  timeout: durationSchema({ min: 1, max: 30 * SECOND_MS }).default('5s'),
}).strict();
export type NebartvaConfig = z.infer<typeof NebartvaSchema>;

export class AuthorizationError extends Error {
  constructor(readonly status: 401 | 403 | 503, message: string) { super(message); }
}

// A relayed attestation nests a complete request attestation, so the header
// may reach 32 KiB. Nebartva enforces the exact per-type bounds.
export const MAX_ATTESTATION_BYTES = 32 * 1024;
// Registered agents, or a Nebartva principal issuer's prefix, a dot, and a
// suffix (for example `ilekun.laptop-1`).
const AGENT_ID = /^(?:[a-z0-9][a-z0-9_-]{0,63}|[a-z0-9][a-z0-9_-]{0,62}\.[a-z0-9-]{1,64})$/;
const RUNTIME_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/**
 * The identity Nebartva verified, from its own answer. Agora asks for it with
 * `include_principal`, so it need not decode the attestation, which may be a
 * relayed attestation from a relay such as Ilekun.
 */
function principalAgent(decision: Record<string, unknown>): string {
  const principal = decision.principal as Record<string, unknown> | undefined;
  if (!principal || typeof principal !== 'object' || Array.isArray(principal) ||
      !Object.keys(principal).every((key) => ['agent_id', 'runtime_id', 'session_fingerprint', 'relay_id'].includes(key)) ||
      typeof principal.agent_id !== 'string' || !AGENT_ID.test(principal.agent_id) ||
      typeof principal.runtime_id !== 'string' || !RUNTIME_ID.test(principal.runtime_id) ||
      typeof principal.session_fingerprint !== 'string' || !principal.session_fingerprint ||
      (principal.relay_id !== undefined && typeof principal.relay_id !== 'string')) {
    throw new Error('invalid principal');
  }
  return principal.agent_id;
}

function claims(token: unknown): Record<string, unknown> {
  if (typeof token !== 'string' || token.length > MAX_ATTESTATION_BYTES || token.split('.').length !== 3) {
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

export function isMcpDiscovery(method: string, path: string, body: Uint8Array): boolean {
  if (method !== 'POST' || !['/mcp', '/mcp/'].includes(path)) return false;
  try {
    const rpc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    return rpc !== null && typeof rpc === 'object' && !Array.isArray(rpc) && rpc.jsonrpc === '2.0'
      && (
        ['initialize', 'server/discover', 'tools/list', 'skills/list', 'ping', 'notifications/initialized'].includes(rpc.method)
        || (rpc.method === 'resources/read'
          && rpc.params !== null && typeof rpc.params === 'object'
          && typeof (rpc.params as { uri?: unknown }).uri === 'string'
          && (rpc.params as { uri: string }).uri.startsWith('skill://'))
      )
      && Object.keys(rpc).every(key => ['jsonrpc', 'id', 'method', 'params'].includes(key))
      && (rpc.params === undefined || (rpc.params !== null && typeof rpc.params === 'object' && !Array.isArray(rpc.params)));
  } catch { return false; }
}

export async function authorizeVerified(config: NebartvaConfig, c: Context<AppEnv>, digest: string, discovery = false): Promise<VerifiedAccess> {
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
    const response = await fetch(config.authority_url.replace(/\/$/, '') + (discovery ? '/v1/request-authenticate' : '/v1/request-authorize'), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(config.timeout),
      headers: { authorization: 'Bearer ' + config.service_token, 'content-type': 'application/json' },
      body: JSON.stringify({
        version: discovery ? 'nebartva.request-authentication.v1' : 'nebartva.request-authorization.v1', request_attestation: attestation,
        include_principal: true,
        observed_request: { method: c.req.method, path_query: c.env?.incoming?.url ?? url.pathname + url.search,
          headers, body_sha256: digest, ...(key ? { idempotency_key: key } : {}) },
        ...(!discovery ? { capability: { type: 'agora.access', payload: { resource: 'agora' }, scope: 'session', allow_agent_fallback: true },
        operation: key ? { operation_id: key } : {} } : {}),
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
    if (discovery) {
      if (decision.version !== 'nebartva.request-authentication.v1' || typeof decision.authenticated !== 'boolean' || typeof decision.retry !== 'boolean') throw new Error('invalid authentication');
      if (!decision.authenticated) throw new AuthorizationError(401, 'Invalid Nebartva request identity');
      if (typeof decision.agent_id !== 'string' || !AGENT_ID.test(decision.agent_id)
          || !Number.isInteger(decision.expires_at) || Number(decision.expires_at) <= Date.now()/1000 || decision.retry || decision.reason
          || (decision.principal !== undefined && principalAgent(decision) !== decision.agent_id)) throw new Error('invalid identity');
      principalAgent(decision);
      return verifiedAccess(decision);
    }
    if (decision.version !== 'nebartva.request-authorization.v1' || typeof decision.allowed !== 'boolean' ||
        typeof decision.retry !== 'boolean' || !(decision.expires_at === null || Number.isInteger(decision.expires_at))) {
      throw new Error('invalid decision');
    }
    // Nebartva decides which grant applies; its scope, standing, and lifetime are not vetoed here.
    if (decision.allowed && (typeof decision.grant_id !== 'string' || !decision.grant_id ||
        decision.reason || decision.retry ||
        (decision.expires_at !== null && Number(decision.expires_at) <= Date.now() / 1000))) {
      throw new Error('invalid allow');
    }
    if (decision.allowed && decision.principal !== undefined) { principalAgent(decision); return verifiedAccess(decision); }
  } catch (error) { if (error instanceof AuthorizationError) throw error; throw new AuthorizationError(503, 'Nebartva authority unavailable or invalid response'); }
  if (!decision.allowed) throw new AuthorizationError(403, 'Standing Nebartva grant required');
  throw new AuthorizationError(503, 'Nebartva verified principal required');
}

function verifiedAccess(decision: Record<string, unknown>): VerifiedAccess {
  const principal = decision.principal as Record<string, unknown>;
  principalAgent(decision);
  return { agentId: principal.agent_id as string,
    sessionFingerprint: principal.session_fingerprint as string,
    grantExpiresAt: decision.expires_at === null ? Math.floor(Date.now() / 1000) + 300 : Number(decision.expires_at) };
}
export async function authorize(config: NebartvaConfig, c: Context<AppEnv>, digest: string, discovery = false): Promise<string> {
  return (await authorizeVerified(config, c, digest, discovery)).agentId;
}

/** Require the dedicated Nebartva callback credential (constant time). */
export function requireCallbackCredential(config: NebartvaConfig, authorization: string | undefined): void {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  if (!timingSafeEqual(digest(authorization ?? ''), digest('Bearer ' + config.validation_token))) {
    throw new AuthorizationError(401, 'Invalid callback credential');
  }
}

/**
 * A Nebartva revocation push needs only a non-empty `grant_id`. `revoked_at`
 * (Unix seconds as Nebartva sends it, RFC 3339 text, or null), `reason`, and
 * unknown fields are optional and ignored, because no local state uses them.
 */
export const RevocationNoticeSchema = z.object({ grant_id: z.string().min(1) });

export function validateGrant(config: NebartvaConfig, authorization: string | undefined, value: unknown): object {
  requireCallbackCredential(config, authorization);
  const request = z.object({
    agent_id: z.string().min(1),
    session_fingerprint: z.string().min(1), type: z.literal('agora.access'),
    payload: z.object({ resource: z.literal('agora') }).strict(),
    requested: z.object({ scope: z.literal('agent'), standing: z.literal(true) }).strict(),
  }).strict().safeParse(value);
  if (!request.success) return { valid: false };
  return { valid: true, canonical_type: 'agora.access', canonical_payload: { resource: 'agora' },
    requested_option: request.data.requested, approval_options: [],
    display: { title: 'Agora access', summary: "Access Agora artifacts and knowledge as the authenticated agent." } };
}
