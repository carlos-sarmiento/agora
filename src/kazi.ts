import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { z } from 'zod/v3';
import { validateProject } from './names.js';
import { DAY_MS, SECOND_MS, durationSchema } from './duration.js';

const httpUrl = z.string().url().refine((value) => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username &&
      !url.password && !url.search && !url.hash;
  } catch { return false; }
}, 'Expected an HTTP(S) URL without credentials, query, or fragment')
  .transform((value) => value.replace(/[/]+$/, ''));
export const KaziSchema = z.object({
  base_url: httpUrl,
  token_file: z.string().min(1),
  // durations in milliseconds: refresh 1s..1d, timeout 1ms..60s.
  refresh_interval: durationSchema({ min: SECOND_MS, max: DAY_MS }).default('5m'),
  timeout: durationSchema({ min: 1, max: 60 * SECOND_MS }).default('3s'),
  web_url: httpUrl.optional(),
}).strict().transform((config) => ({ ...config, web_url: config.web_url ?? config.base_url }));
export type KaziConfig = z.infer<typeof KaziSchema>;
export type KaziStatus = 'fresh' | 'stale' | 'unavailable' | 'disabled';
const mappingSchema = z.object({
  agora_project: z.string().refine(validateProject),
  kazi_id: z.string().max(64).regex(/^K[1-9][0-9]*$/),
  name: z.string().trim().min(1).max(500),
  status: z.string().trim().min(1).max(100),
});
type Mapping = z.infer<typeof mappingSchema>;
export interface KaziProject {
  id: string;
  name: string;
  status: string;
  freshness: 'fresh' | 'stale';
}

/** Read only the directly mounted file. Never include its contents in diagnostics. */
export function readKaziToken(path: string): string {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 16384) throw new Error();
      const token = readFileSync(fd, 'utf8').trim();
      if (!token || /\s/.test(token)) throw new Error();
      return token;
    } finally { closeSync(fd); }
  } catch {
    throw new Error('kazi.token_file must be a readable non-empty regular token file (at most 16 KiB)');
  }
}

/** Ephemeral read-only projection. Kazi alone owns the mapping; nothing is persisted. */
export class Kazi {
  private readonly token?: string;
  private mappings = new Map<string, Mapping>();
  private reverse = new Map<string, string>();
  private good = false;
  private failed = false;
  private expiresAt = 0;
  private retryAt = 0;
  private inflight?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private controller?: AbortController;
  private closed = false;
  constructor(private readonly config?: KaziConfig) {
    if (config) this.token = readKaziToken(config.token_file);
  }
  get status(): KaziStatus {
    if (!this.config) return 'disabled';
    if (!this.good) return 'unavailable';
    return this.failed || Date.now() >= this.expiresAt ? 'stale' : 'fresh';
  }
  project(name: string): KaziProject | null {
    const mapping = this.mappings.get(name);
    return mapping ? { id: mapping.kazi_id, name: mapping.name, status: mapping.status,
      freshness: this.status === 'fresh' ? 'fresh' : 'stale' } : null;
  }
  resolve(id: string): string | undefined { return this.reverse.get(id); }
  start(): void {
    if (!this.config || this.timer || this.closed) return;
    void this.ensureFresh();
    // Refresh on each tick even if the previous response arrived just after the
    // timer started; checking TTL here could otherwise skip every second tick.
    this.timer = setInterval(() => { void this.refresh(); }, this.config.refresh_interval);
    this.timer.unref();
  }
  async ensureFresh(): Promise<void> {
    if (!this.config || this.closed || Date.now() < this.retryAt) return;
    if (this.good) { void this.refresh(); return; }
    await this.refresh();
  }
  refresh(): Promise<void> {
    if (!this.config || this.closed) return Promise.resolve();
    if (this.inflight) return this.inflight;
    this.inflight = this.fetchMapping().finally(() => { this.inflight = undefined; });
    return this.inflight;
  }
  private async fetchMapping(): Promise<void> {
    const config = this.config!;
    this.controller = new AbortController();
    try {
      const response = await fetch(config.base_url + '/api/v1/agora-projects', {
        headers: { Authorization: 'Bearer ' + this.token }, redirect: 'error',
        signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(config.timeout)]),
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error();
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 4 * 1024 * 1024) throw new Error();
          chunks.push(value);
        }
      } finally { await reader.cancel().catch(() => undefined); }
      const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!Array.isArray(raw) || raw.length > 10000) throw new Error();
      const mappings = new Map<string, Mapping>();
      const reverse = new Map<string, string>();
      for (const entry of raw) {
        const mapping = mappingSchema.parse(entry);
        if (mappings.has(mapping.agora_project) || reverse.has(mapping.kazi_id)) throw new Error();
        mappings.set(mapping.agora_project, mapping);
        reverse.set(mapping.kazi_id, mapping.agora_project);
      }
      this.mappings = mappings;
      this.reverse = reverse;
      this.good = true;
      this.failed = false;
      this.expiresAt = Date.now() + config.refresh_interval;
      this.retryAt = this.expiresAt;
    } catch {
      // Preserve last-good values and never log HTTP bodies, headers, or tokens.
      this.failed = true;
      this.retryAt = Date.now() + config.refresh_interval;
    } finally { this.controller = undefined; }
  }
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.controller?.abort();
    await this.inflight;
  }
}
