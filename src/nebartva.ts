// Agora's Nebartva integration on the shared @oripoto/nebartva-resource
// package: the configuration block, the agora.access validation
// policy, and the mapping from the package's verified principal to the
// file-transfer engine's VerifiedAccess. Request authorization, discovery
// classification, and the grant callbacks all live in the package.
import { z } from 'zod/v3';
import { CHUNK_SIZE_BYTES, TransferFailure, sha256, type VerifiedAccess } from '@oripoto/nebartva-file-transfers';
import {
  isResourceError, loadConfig, standingAccessPolicy, type ResourceConfig, type Verified,
} from '@oripoto/nebartva-resource';
import { bufferHonoBody } from '@oripoto/nebartva-resource/hono';
import type { Context } from 'hono';

/**
 * The `nebartva` block (authority_url, service_id, service_token or
 * service_token_file, validation_token or validation_token_file, duration
 * timeout), validated by the package. Agora's service ID is always `agora`.
 */
export const NebartvaSchema = z.unknown().transform((value, ctx): ResourceConfig => {
  let config: ResourceConfig;
  try { config = loadConfig(value); }
  catch (error) {
    // Package messages never contain a secret.
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: isResourceError(error) ? error.message : 'invalid Nebartva configuration' });
    return z.NEVER;
  }
  if (config.serviceId !== 'agora') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['service_id'], message: 'must be agora' });
    return z.NEVER;
  }
  return config;
});

/** Agents may hold only an agent-scoped standing `agora.access` grant. */
export const agoraValidationPolicy = standingAccessPolicy('agora',
  'Access Agora artifacts and knowledge as the authenticated agent.', 'Agora access');

/** How long a standing allow stays usable for one request's transfer admission. */
const STANDING_ADMISSION_SECONDS = 300;

/** The engine's view of a verified request: always the authority's principal. */
export function verifiedAccess(verified: Verified, now = Date.now()): VerifiedAccess {
  return {
    agentId: verified.agentId,
    sessionFingerprint: verified.principal.sessionFingerprint,
    grantExpiresAt: verified.expiresAt ?? Math.floor(now / 1000) + STANDING_ADMISSION_SECONDS,
  };
}

/** Map a package denial onto the file-transfer engine's error codes. */
export function transferFailure(error: unknown): unknown {
  if (!isResourceError(error)) return error;
  if (error.category === 'request_too_large') return new TransferFailure('too_large', 'Transfer requests carry at most one chunk');
  if (error.status === 400) return new TransferFailure('invalid_argument', 'Invalid transfer request');
  if (error.status === 401) return new TransferFailure('unauthenticated', 'Verified Nebartva request required');
  if (error.status === 403) return new TransferFailure('permission_denied', 'Nebartva grant required');
  return new TransferFailure('unavailable', 'Nebartva authority unavailable');
}

/**
 * The body digest of a transfer PUT, computed from the received bytes. A
 * request carries at most one 8 MiB chunk, so it is buffered, hashed, and
 * replayed to the engine, which hashes the bytes it consumes again. Nothing
 * is read from the attestation.
 */
export async function receivedBodyDigest(c: Context): Promise<string> {
  try { return sha256(await bufferHonoBody(c, CHUNK_SIZE_BYTES)); }
  catch (error) { throw transferFailure(error); }
}
