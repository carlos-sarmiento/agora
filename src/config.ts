// Config loading with zod validation.
// loadConfig(path) throws a typed ConfigError on any failure; main.ts turns
// that into `config error: {path}: {issue}` on stderr + exit 1. This module
// never prints or exits itself — it only throws.

import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod/v3';
import { NebartvaSchema } from './nebartva.js';
import { KaziSchema, readKaziToken } from './kazi.js';
import { DEFAULT_ALLOWED_EXTENSIONS } from './names.js';
import { DAY_MS, durationSchema } from './duration.js';
import { BrowserSchema } from './human-auth.js';

/** Typed error carrying the config path and the human-readable issue. */
export class ConfigError extends Error {
  readonly path: string;
  readonly issue: string;
  constructor(path: string, issue: string) {
    super(`config error: ${path}: ${issue}`);
    this.name = 'ConfigError';
    this.path = path;
    this.issue = issue;
  }
}

const AgentSchema = z
  .object({
    name: z.string().min(1),
    // Plaintext bearer token, >= 16 chars enforced.
    token: z.string().min(16),
  })
  .strict();

// A registered agent ID: the same shape as an unprefixed Nebartva agent ID.
const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// `agents` is a map keyed by the stable agent ID, so a secret
// overlay merges each agent's token by key rather than by list position. The
// legacy `[{name, token}]` list is rejected outright. The parsed config keeps
// the `[{name, token}]` shape the bearer check iterates over.
const AgentsSchema = z
  .unknown()
  .refine((value) => !Array.isArray(value), 'must be a map keyed by agent ID, not a list')
  .pipe(
    z
      .record(
        z.string().regex(AGENT_ID, 'agent IDs are lowercase letters, digits, "-" and "_" (at most 64)'),
        z.object({ token: AgentSchema.shape.token }).strict(),
      )
      .refine((agents) => Object.keys(agents).length >= 1, 'at least one agent is required'),
  )
  .transform((agents): Agent[] => Object.entries(agents).map(([name, { token }]) => ({ name, token })));

// exhaustive schema. Defaults applied by zod. ttl bounds (1..30) are on the
// CONFIG values themselves per comments — this is distinct from per-artifact
// ttl_days validation, which lives in a handler, not here.
const ConfigSchema = z
  .object({
    // Agora's own public origin: scheme and host only. Every
    // artifact, gallery and file-transfer URL is formed from it.
    public_origin: z.string().url().refine((value) => {
      const u = new URL(value);
      return ['http:', 'https:'].includes(u.protocol) && !u.username &&
        !u.password && u.pathname === '/' && !u.search && !u.hash;
    }, 'must be an HTTP(S) origin without credentials, path, query or fragment')
      .transform((value) => new URL(value).origin),
    // Agora's second own origin, the static-site content host:
    // scheme and host only. Separate hostname: browser cookies ignore ports,
    // so a different port alone is not an isolation boundary for uploaded
    // JavaScript.
    sites_public_origin: z.string().url().refine((value) => {
      const u = new URL(value);
      return ['http:', 'https:'].includes(u.protocol) && !u.username &&
        !u.password && u.pathname === '/' && !u.search && !u.hash;
    }, 'must be an HTTP(S) origin without credentials, path, query or fragment')
      .transform((value) => new URL(value).origin).optional(),
    port: z.number().int().positive().default(8700),
    data_dir: z.string().min(1).default('/data'),
    // Content retention is permanent unless operators explicitly opt into TTL
    // enforcement. Staging upload handles keep their separate short lifetime.
    content_expiration_enabled: z.boolean().default(false),
    // durations, parsed to milliseconds. Artifact TTLs are whole days
    // (publishers pass `ttl_days`), 1d..30d.
    default_ttl: durationSchema({ min: DAY_MS, max: 30 * DAY_MS, multipleOf: DAY_MS }).default('7d'),
    max_ttl: durationSchema({ min: DAY_MS, max: 30 * DAY_MS, multipleOf: DAY_MS }).default('30d'),
    staging_claim: durationSchema({ min: 1 }).default('30m'),
    max_upload_mb: z.number().int().positive().default(1024),
    // Non-empty; config REPLACES (not merges) the default whitelist.
    allowed_extensions: z
      .array(z.string().min(1))
      .min(1)
      .default([...DEFAULT_ALLOWED_EXTENSIONS]),
    git: z
      .object({
        remote: z.string().default(''),
        branch: z.string().min(1).default('master'),
        ssh_key_path: z.string().default('/data/config/deploy_key'),
      })
      .strict()
      .default({}),
    // >= 1 agent required, keyed by agent ID.
    agents: AgentsSchema,
    nebartva: NebartvaSchema.optional(),
    kazi: KaziSchema.optional(),
    // Human identity from a forward-auth gateway in front of Agora (identity
    // headers set by Authelia, Authentik, oauth2-proxy, ...). Omit for an unprotected local instance; browser
    // mutations then stay disabled. Trust is the exact proxy socket peer in
    // trusted_proxy_ips; the request Host is never an identity check.
    browser: BrowserSchema.optional(),
    embeddings: z.object({
      base_url: z.string().url().default('https://llm.example.com/v1'),
      model: z.string().min(1).default('Qwen/Qwen3-Embedding-8B'),
      api_key: z.string().min(1),
    }).strict().optional(),
  })
  .strict()
  .refine((c) => {
    if (!c.sites_public_origin) return true;
    try {
      const main = new URL(c.public_origin), content = new URL(c.sites_public_origin);
      return main.hostname !== content.hostname &&
        (main.protocol !== 'https:' || content.protocol === 'https:');
    } catch { return false; }
  }, { path: ['sites_public_origin'], message: 'must use a different hostname from public_origin and HTTPS when public_origin uses HTTPS' })
  // A default TTL above the max would make every default-TTL publish invalid.
  .refine((c) => c.default_ttl <= c.max_ttl, {
    path: ['default_ttl'],
    message: 'default_ttl must be <= max_ttl',
  });

export type Config = z.infer<typeof ConfigSchema>;
export type Agent = z.infer<typeof AgentSchema>;

/** First zod issue rendered as `path: message` (or just `message` at the root). */
function firstIssue(err: z.ZodError): string {
  const issue = err.issues[0];
  if (!issue) return 'invalid config';
  const loc = issue.path.join('.');
  return loc ? `${loc}: ${issue.message}` : issue.message;
}

/**
 * Load + validate config from `path`. Throws ConfigError on: unreadable file,
 * malformed YAML, or schema violation. Never calls process.exit — the caller
 * (main.ts) owns the exit-1 behavior.
 */
export function loadConfig(path: string): Config {
  let raw: string;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 1024 * 1024) {
        throw new Error('configuration must be a private regular file of at most 1 MiB');
      }
      raw = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new ConfigError(path, `cannot read file: ${msg}`);
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    // Parser diagnostics can contain source lines with credentials.
    throw new ConfigError(path, 'invalid YAML');
  }

  const result = ConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new ConfigError(path, firstIssue(result.error));
  }
  if (result.data.kazi) {
    try { readKaziToken(result.data.kazi.token_file); }
    catch { throw new ConfigError(path, 'kazi.token_file must be a readable non-empty regular token file (at most 16 KiB)'); }
  }
  return result.data;
}
