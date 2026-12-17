// Shared domain types. Config is defined by the zod schema in config.ts and
// re-exported here so callers have one types entry point.

export type { Config, Agent } from './config.js';

/** Stored artifact kind (exhaustive). */
export type ArtifactKind = 'markdown' | 'file' | 'bundle' | 'static_site';

/**
 * Git provenance recorded on publish. `null` when the agent didn't
 * supply one.
 */
export interface GitOrigin {
  origin: string;
  branch: string;
  revision: string;
  dirty: boolean;
}

/** A gallery owns normal Agora artifacts while exposing them as a collection. */
export interface GalleryOwner {
  project: string;
  name: string;
}

export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

/**
 * Artifact metadata sidecar (exact schema). Persisted pretty-printed
 * (2-space JSON) at `{repo}/.index/{project}/{name}.json`. `schema` is always 1.
 */
export interface ArtifactMeta {
  /** Raw stored memberships, preserved for round trips; project before reading. */
  additional_projects?: unknown;
  /** Derived viewer labels; never change storage identity or URLs. */
  display_name?: string;
  display_path?: string;
  schema: 1;
  project: string;
  name: string;
  kind: ArtifactKind;
  /** 1–500 chars. */
  description: string;
  /** = token identity, server-derived (never client-supplied). */
  agent: string;
  /** content type; static sites use `text/html; charset=utf-8`. */
  content_type: string;
  /** file: byte size; bundle: sum of extracted files. */
  size_bytes: number;
  /** ISO 8601 (`new Date(now).toISOString()`). */
  created_at: string;
  updated_at: string;
  expires_at: string;
  git_origin: GitOrigin | null;
  /** Present only for artifacts whose lifecycle is controlled by a gallery. */
  gallery?: GalleryOwner;
}

export interface GalleryImage {
  name: string;
  caption: string | null;
  alt: string | null;
  group: string | null;
  metadata: JsonObject;
}

/** Persisted at `.galleries/{project}/{name}.json`. */
export interface GalleryMeta {
  additional_projects?: unknown;
  schema: 1;
  project: string;
  name: string;
  title: string;
  description: string;
  metadata: JsonObject;
  images: GalleryImage[];
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

/**
 * In-memory + on-disk staging record. Mirrored at
 * `/data/staging/{handle}.json`; bytes at `/data/staging/{handle}.bin`.
 */
export interface StagingRecord {
  handle: string;
  size_bytes: number;
  /** = token identity of the uploader. */
  agent: string;
  /** ISO 8601. */
  created_at: string;
}
