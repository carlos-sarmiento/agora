// Forward-auth gateway human identity (contract sections "Trusted identity and
// browser writes" and "Human groups and display name"). The reverse proxy's
// forward-auth-oidc middleware verifies the OIDC session, strips
// client copies of every Remote-* header and inserts its own. Those headers
// mean something only when they arrive from the exact trusted proxy socket
// peer, for one of Agora's own hostnames.
//
// Agora has no user model: every admitted human may use the whole library.
// Admission is therefore by configured OIDC group (`browser.allowed_groups`),
// and an empty list admits nobody. The audit principal is `human:<subject>`.

import { z } from 'zod/v3';

/** OIDC group-name grammar shared by the gateway and the config check. */
export const GROUP_NAME = /^[A-Za-z0-9._:-]{1,64}$/;
/** The gateway forwards at most this many groups. */
export const MAX_GROUPS = 32;
const MAX_NAME_BYTES = 256;
const MAX_EMAIL_BYTES = 254;

export const BrowserSchema = z.object({
  // Exact Remote-Issuer value, for example https://id.example.com.
  issuer: z.string().url(),
  // Exact socket addresses of the trusted reverse proxy. Never a forwarded IP.
  trusted_proxy_ips: z.array(z.string().min(1)).min(1),
  // Exact, case-sensitive OIDC group names. Empty or missing admits nobody.
  allowed_groups: z.array(z.string().regex(GROUP_NAME,
    'must match ^[A-Za-z0-9._:-]{1,64}$')).default([]),
}).strict();

export type BrowserConfig = z.infer<typeof BrowserSchema>;

export interface HumanIdentity {
  /** Audit and attribution principal: `human:<subject>`. */
  principal: string;
  subject: string;
  /** Opaque session fingerprint; an identifier, never a credential. */
  session: string;
  groups: string[];
  /** Strictly decoded Remote-Name; display text only, escape when rendering. */
  name?: string;
  /** Unverified Remote-Email; an audit label only, never authorize or key on it. */
  email?: string;
}

/**
 * An agent the forward-auth gateway admitted with an approved Nebartva session
 * `proxy.domain_access` grant for this host (the agent's isolated browser).
 * Kind `agent`, issuer `nebartva`, subject = the agent id. Never a human: it
 * gets no CSRF binding and no browser writes.
 */
export interface AgentIdentity {
  /** Audit principal: the plain agent id, as on Agora's MCP surface. */
  principal: string;
  agentId: string;
  /** Opaque fingerprint of the agent session; an identifier, never a credential. */
  session: string;
  groups: string[];
}

/** The forward-auth gateway's fixed issuer for agents admitted by a Nebartva domain grant. */
export const GRANT_ISSUER = 'nebartva';
/** Nebartva agent id grammar. */
const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type BrowserIdentity =
  | ({ kind: 'human' } & HumanIdentity)
  | ({ kind: 'agent' } & AgentIdentity);

export type HumanAuthResult =
  | { ok: true; identity: HumanIdentity }
  | { ok: false; status: 401; error: 'authentication_required' }
  | { ok: false; status: 403; error: 'group_not_allowed' };

const UNAUTHENTICATED = { ok: false, status: 401, error: 'authentication_required' } as const;

export interface HumanRequest {
  /** The actual TCP peer address of the connection (never X-Forwarded-For). */
  peer: string | undefined;
  /** Node's raw header list: alternating names and values, duplicates kept. */
  rawHeaders: readonly string[] | undefined;
}

/** Every value of a header, in order, from Node's raw header list. */
export function headerValues(rawHeaders: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i]!.toLowerCase() === name) values.push(rawHeaders[i + 1]!);
  }
  return values;
}

function single(rawHeaders: readonly string[], name: string): string | undefined {
  const values = headerValues(rawHeaders, name);
  return values.length === 1 ? values[0] : undefined;
}

/** Normalizes an IPv4-mapped IPv6 socket address to its IPv4 form. */
export function socketPeer(address: string | undefined): string | undefined {
  return address?.replace(/^::ffff:/, '');
}

/**
 * Parses Remote-Groups strictly. Returns undefined when the header breaks the
 * gateway contract: absent or repeated, an empty entry, a name outside the
 * grammar, a repeated name, or more than 32 names. An empty value is an empty
 * list. Entries are not trimmed and the sort order is not relied on.
 */
export function parseGroups(rawHeaders: readonly string[]): string[] | undefined {
  const values = headerValues(rawHeaders, 'remote-groups');
  if (values.length !== 1) return undefined;
  const value = values[0]!;
  if (value === '') return [];
  const groups = value.split(',');
  if (groups.length > MAX_GROUPS) return undefined;
  const seen = new Set<string>();
  for (const group of groups) {
    if (!GROUP_NAME.test(group) || seen.has(group)) return undefined;
    seen.add(group);
  }
  return groups;
}

/**
 * Strict percent-decoding of Remote-Name (`+` is not a space). Absent when
 * repeated, over 256 bytes, badly encoded, not valid UTF-8, empty, or
 * containing control characters.
 */
export function displayName(rawHeaders: readonly string[]): string | undefined {
  const value = single(rawHeaders, 'remote-name');
  if (value === undefined || Buffer.byteLength(value, 'latin1') > MAX_NAME_BYTES) return undefined;
  if (!/^(?:[\x21-\x24\x26-\x7e]|%[0-9A-Fa-f]{2})+$/.test(value)) return undefined;
  let name: string;
  try { name = decodeURIComponent(value); } catch { return undefined; }
  if (name === '' || /\p{Cc}/u.test(name)) return undefined;
  return name;
}

function auditEmail(rawHeaders: readonly string[]): string | undefined {
  const value = single(rawHeaders, 'remote-email');
  if (value === undefined || value.length > MAX_EMAIL_BYTES) return undefined;
  return /^[\x21-\x2b\x2d-\x3f\x41-\x7e]+@[\x21-\x2b\x2d-\x3f\x41-\x7e]+$/.test(value) ? value : undefined;
}

/**
 * Verifies a gateway-asserted human for one request. `hosts` are Agora's own
 * hostnames (`host[:port]`, lowercase) that may carry a human identity.
 */
export function authenticateHuman(
  config: BrowserConfig,
  hosts: readonly string[],
  request: HumanRequest,
): HumanAuthResult {
  const raw = request.rawHeaders;
  const peer = socketPeer(request.peer);
  if (!raw || !peer || !config.trusted_proxy_ips.includes(peer)) return UNAUTHENTICATED;

  const host = single(raw, 'host');
  if (host === undefined || !hosts.includes(host.toLowerCase())) return UNAUTHENTICATED;

  const kind = single(raw, 'remote-kind');
  const issuer = single(raw, 'remote-issuer');
  const subject = single(raw, 'remote-user');
  const session = single(raw, 'remote-session');
  if (kind !== 'human' || issuer !== config.issuer) return UNAUTHENTICATED;
  // Visible ASCII only: the principal is written into audit records.
  if (!subject || !/^[\x21-\x7e]{1,256}$/.test(subject)) return UNAUTHENTICATED;
  if (!session || !/^[\x21-\x7e]{1,512}$/.test(session)) return UNAUTHENTICATED;

  // A broken Remote-Groups is a gateway contract violation, not a missing
  // group: it must not tell an allowed human that they are not allowed.
  const groups = parseGroups(raw);
  if (groups === undefined) return UNAUTHENTICATED;
  if (!groups.some((group) => config.allowed_groups.includes(group))) {
    return { ok: false, status: 403, error: 'group_not_allowed' };
  }

  const identity: HumanIdentity = { principal: `human:${subject}`, subject, session, groups };
  const name = displayName(raw);
  if (name !== undefined) identity.name = name;
  const email = auditEmail(raw);
  if (email !== undefined) identity.email = email;
  return { ok: true, identity };
}

export type BrowserAuthResult =
  | { ok: true; identity: BrowserIdentity }
  | { ok: false; status: 401; error: 'authentication_required' }
  | { ok: false; status: 403; error: 'group_not_allowed' };

/**
 * Verifies a gateway-asserted browser caller: an OIDC-authenticated human, or an agent
 * whose isolated browser holds an approved Nebartva domain grant. Both need
 * the trusted proxy peer, one of Agora's own hosts, a session fingerprint and
 * a group from `allowed_groups`. The caller decides what an agent may do.
 */
export function authenticateBrowser(
  config: BrowserConfig,
  hosts: readonly string[],
  request: HumanRequest,
): BrowserAuthResult {
  const raw = request.rawHeaders;
  if (!raw || single(raw, 'remote-kind') !== 'agent') {
    const result = authenticateHuman(config, hosts, request);
    return result.ok ? { ok: true, identity: { kind: 'human', ...result.identity } } : result;
  }
  const peer = socketPeer(request.peer);
  if (!peer || !config.trusted_proxy_ips.includes(peer)) return UNAUTHENTICATED;
  const host = single(raw, 'host');
  if (host === undefined || !hosts.includes(host.toLowerCase())) return UNAUTHENTICATED;
  if (single(raw, 'remote-issuer') !== GRANT_ISSUER) return UNAUTHENTICATED;
  const agentId = single(raw, 'remote-user');
  const session = single(raw, 'remote-session');
  if (!agentId || !AGENT_ID.test(agentId)) return UNAUTHENTICATED;
  if (!session || !/^[\x21-\x7e]{1,512}$/.test(session)) return UNAUTHENTICATED;
  const groups = parseGroups(raw);
  if (groups === undefined) return UNAUTHENTICATED;
  if (!groups.some((group) => config.allowed_groups.includes(group))) {
    return { ok: false, status: 403, error: 'group_not_allowed' };
  }
  return { ok: true, identity: { kind: 'agent', principal: agentId, agentId, session, groups } };
}

/** `human:<subject>` with the display name beside it, for audit records. */
export function auditLabel(identity: Pick<HumanIdentity, 'principal' | 'name'>): string {
  return identity.name ? `${identity.principal} (${identity.name})` : identity.principal;
}
