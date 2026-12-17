// Browser identity from a forward-auth gateway (Authelia, Authentik,
// oauth2-proxy, ...). The gateway signs the user in and sets identity headers
// whose names are configurable (`browser.headers`). Those headers mean
// something only when they arrive from the exact trusted proxy socket peer,
// and the proxy in front of Agora must strip or overwrite client-sent copies of
// every configured header. The peer, never the Host header, is the trust
// boundary: Agora is reachable only through the proxy, so a Host comparison
// adds failures (aliases, internal names, ports) without adding trust.
//
// Agora has no user model: every admitted human may use the whole library.
// Admission is therefore by configured group (`browser.allowed_groups`), and an
// empty list admits nobody. The audit principal is `human:<user>`. Agents never
// use this path; they authenticate to the MCP with Nebartva attestations.

import { z } from 'zod/v3';

/** Group-name grammar shared by the header parser and the config check. */
export const GROUP_NAME = /^[A-Za-z0-9._:-]{1,64}$/;
/** At most this many groups are accepted from the gateway. */
export const MAX_GROUPS = 32;
const MAX_NAME_BYTES = 256;
const MAX_EMAIL_BYTES = 254;
const MAX_GROUPS_BYTES = 4096;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
/** Characters that may separate groups in the groups header. */
export const GROUP_SEPARATORS = [',', '|', ';', ' '] as const;

// The user and groups headers are required, so they cannot be "none".
const headerName = (fallback: string) => z.string().regex(HEADER_NAME, 'must be an HTTP header name')
  .refine((name) => name.toLowerCase() !== 'none', 'cannot be none').default(fallback);
// Email and name may be switched off with "none".
const optionalHeaderName = (fallback: string) =>
  z.union([z.literal('none'), z.string().regex(HEADER_NAME, 'must be an HTTP header name or none')]).default(fallback);

export const BrowserHeadersSchema = z.object({
  user: headerName('Remote-User'),
  email: optionalHeaderName('Remote-Email'),
  name: optionalHeaderName('Remote-Name'),
  groups: headerName('Remote-Groups'),
  group_separator: z.enum(GROUP_SEPARATORS).default(','),
}).strict();

export const BrowserSchema = z.object({
  // Exact socket addresses of the trusted reverse proxy. Never a forwarded IP.
  trusted_proxy_ips: z.array(z.string().min(1)).min(1),
  // Exact, case-sensitive group names. Empty or missing admits nobody.
  allowed_groups: z.array(z.string().regex(GROUP_NAME,
    'must match ^[A-Za-z0-9._:-]{1,64}$')).default([]),
  // Optional; each unset name takes its default.
  headers: BrowserHeadersSchema.optional(),
}).strict();

export type BrowserHeaders = z.infer<typeof BrowserHeadersSchema>;
/** Browser settings; `headers` and each of its fields fall back to the defaults. */
export type BrowserConfig = Omit<z.infer<typeof BrowserSchema>, 'headers'> & { headers?: Partial<BrowserHeaders> };

export const DEFAULT_HEADERS: BrowserHeaders = {
  user: 'Remote-User', email: 'Remote-Email', name: 'Remote-Name', groups: 'Remote-Groups', group_separator: ',',
};

export interface HumanIdentity {
  /** Audit and attribution principal: `human:<subject>`. */
  principal: string;
  /** The gateway's user header value. */
  subject: string;
  groups: string[];
  /** Decoded display name; display text only, escape when rendering. */
  name?: string;
  /** Unverified email; an audit label only, never authorize or key on it. */
  email?: string;
}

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

/** Every value of a header (case-insensitive name), in order, from Node's raw header list. */
export function headerValues(rawHeaders: readonly string[], name: string): string[] {
  const wanted = name.toLowerCase();
  const values: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i]!.toLowerCase() === wanted) values.push(rawHeaders[i + 1]!);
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

/** The configured header names, with defaults for every unset one. */
export function resolveHeaders(headers: Partial<BrowserHeaders> | undefined): BrowserHeaders {
  return { ...DEFAULT_HEADERS, ...headers };
}

/**
 * Parses the groups header. Returns undefined when it breaks the gateway
 * contract: absent or repeated, over 4096 bytes, more than 32 names, or a
 * name outside the grammar. Entries are trimmed and duplicates dropped; an
 * empty or blank value is an empty list.
 */
export function parseGroups(rawHeaders: readonly string[], name: string = DEFAULT_HEADERS.groups,
  separator: string = DEFAULT_HEADERS.group_separator): string[] | undefined {
  const values = headerValues(rawHeaders, name);
  if (values.length !== 1) return undefined;
  const value = values[0]!;
  if (value.length > MAX_GROUPS_BYTES) return undefined;
  if (value.trim() === '') return [];
  const entries = value.split(separator);
  if (entries.length > MAX_GROUPS) return undefined;
  const groups: string[] = [];
  for (const entry of entries) {
    const group = entry.trim();
    if (!GROUP_NAME.test(group)) return undefined;
    if (!groups.includes(group)) groups.push(group);
  }
  return groups;
}

/**
 * The display name: plain UTF-8 ("Alice Smith") or percent-encoded, decoded
 * only when it contains `%`, as gateways differ. A value that does not decode
 * is kept as sent. Absent when repeated, over 256 bytes, not valid UTF-8,
 * empty, padded with whitespace, or containing control or format characters.
 */
export function displayName(rawHeaders: readonly string[], name: string = DEFAULT_HEADERS.name): string | undefined {
  const value = single(rawHeaders, name);
  // Node hands header bytes over as latin1, one character per byte.
  if (value === undefined || value.length > MAX_NAME_BYTES) return undefined;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(value, 'latin1'));
  } catch { return undefined; }
  if (text.includes('%')) {
    try { text = decodeURIComponent(text); } catch { /* not percent-encoded: keep as sent */ }
  }
  if (text === '' || text !== text.trim() || /[\p{Cc}\p{Cf}]/u.test(text)) return undefined;
  return text;
}

function auditEmail(rawHeaders: readonly string[], name: string): string | undefined {
  const value = single(rawHeaders, name);
  if (value === undefined || value.length > MAX_EMAIL_BYTES) return undefined;
  return /^[\x21-\x2b\x2d-\x3f\x41-\x7e]+@[\x21-\x2b\x2d-\x3f\x41-\x7e]+$/.test(value) ? value : undefined;
}

/**
 * Verifies a gateway-asserted human for one request. The only trust boundary
 * is the exact proxy socket peer; the Host header is not checked.
 */
export function authenticateHuman(
  config: BrowserConfig,
  request: HumanRequest,
): HumanAuthResult {
  const raw = request.rawHeaders;
  const peer = socketPeer(request.peer);
  if (!raw || !peer || !config.trusted_proxy_ips.includes(peer)) return UNAUTHENTICATED;
  const headers = resolveHeaders(config.headers);

  // Visible ASCII only: the principal is written into audit records.
  const subject = single(raw, headers.user);
  if (!subject || !/^[\x21-\x7e]{1,256}$/.test(subject)) return UNAUTHENTICATED;

  // A broken groups header is a gateway contract violation, not a missing
  // group: it must not tell an allowed human that they are not allowed.
  const groups = parseGroups(raw, headers.groups, headers.group_separator);
  if (groups === undefined) return UNAUTHENTICATED;
  if (!groups.some((group) => config.allowed_groups.includes(group))) {
    return { ok: false, status: 403, error: 'group_not_allowed' };
  }

  const identity: HumanIdentity = { principal: `human:${subject}`, subject, groups };
  if (headers.name !== 'none') {
    const name = displayName(raw, headers.name);
    if (name !== undefined) identity.name = name;
  }
  if (headers.email !== 'none') {
    const email = auditEmail(raw, headers.email);
    if (email !== undefined) identity.email = email;
  }
  return { ok: true, identity };
}

/** `human:<subject>` with the display name beside it, for audit records. */
export function auditLabel(identity: Pick<HumanIdentity, 'principal' | 'name'>): string {
  return identity.name ? `${identity.principal} (${identity.name})` : identity.principal;
}
