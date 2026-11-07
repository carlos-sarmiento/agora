import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { convert } from 'html-to-text';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Config } from './config.js';
import { Kazi } from './kazi.js';
import { Store, ArtifactError } from './store.js';
import { filterAdditionalProjects, type Location, type Organization } from './organization.js';

export interface Entry extends Location {
  id: string;
  url: string;
  description: string;
  updated_at: string;
  kind: string;
  main_project: string;
  additional_projects: string[];
}
export interface Extracted {
  text: string;
  pages?: string[];
  status: string;
}
const LIMIT = 32 * 1024 * 1024;
const pdfAssets = dirname(
  createRequire(import.meta.url).resolve('pdfjs-dist/package.json'),
);
export async function extract(bytes: Buffer, name: string): Promise<Extracted> {
  const ext = name.split('.').pop()?.toLowerCase();
  if (ext === 'pdf') {
    const task = getDocument({
      data: new Uint8Array(bytes),
      useSystemFonts: false,
      standardFontDataUrl: join(pdfAssets, 'standard_fonts') + '/',
      cMapUrl: join(pdfAssets, 'cmaps') + '/',
      cMapPacked: true,
    });
    try {
      const pdf = await task.promise;
      const pages: string[] = [];
      for (let i = 1; i <= Math.min(pdf.numPages, 1000); i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        pages.push(
          content.items
            .map((item) =>
              'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '',
            )
            .join(''),
        );
        page.cleanup();
        if (pages.reduce((n, p) => n + p.length, 0) > 2_000_000) break;
      }
      return {
        text: pages.join('\n\n'),
        pages,
        status:
          pages.length < pdf.numPages
            ? 'partial'
            : pages.some((p) => p.trim())
              ? 'complete'
              : 'no_text',
      };
    } finally {
      await task.destroy();
    }
  }
  if (ext === 'html')
    return {
      text: convert(bytes.toString('utf8'), {
        wordwrap: false,
        selectors: [
          { selector: 'script', format: 'skip' },
          { selector: 'style', format: 'skip' },
        ],
      }),
      status: 'complete',
    };
  if (['md', 'txt', 'csv', 'json'].includes(ext ?? ''))
    return { text: bytes.toString('utf8'), status: 'complete' };
  return { text: '', status: 'metadata_only' };
}

export class Knowledge {
  private db: DatabaseSync;
  private refreshing?: Promise<void>;
  private embedding?: Promise<void>;
  private retryAt = 0;
  readonly kazi: Kazi;
  constructor(
    readonly store: Store,
    readonly config: Config,
  ) {
    this.kazi = new Kazi(config.kazi);
    this.kazi.start();
    mkdirSync(store.cacheRoot, { recursive: true });
    this.db = new DatabaseSync(join(store.cacheRoot, 'search.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, stamp TEXT, text TEXT, status TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5(id UNINDEXED, ordinal UNINDEXED, text);
      CREATE TABLE IF NOT EXISTS vectors (key TEXT PRIMARY KEY, vector TEXT);`);
  }
  async waitForEmbeddings() {
    await this.embedding;
  }
  async close() {
    await this.kazi.close();
    await this.refreshing;
    await this.embedding;
    this.db.close();
  }
  async entries(org?: Organization): Promise<Entry[]> {
    org ??= await this.store.organization();
    const known = this.store.projectNames(org);
    return [
      ...this.store
        .list()
        .filter((m) => !m.gallery)
        .map((m) => ({
          id: `${m.project}/${m.name}`,
          project: m.project,
          folder: '',
          name: m.name,
          description: m.description,
          updated_at: m.updated_at,
          kind: m.kind,
          additional_projects: filterAdditionalProjects(m.additional_projects, known).projects,
          url: `${this.config.public_origin}/${m.project}/${m.name}`,
        })),
      ...this.store.listGalleries().map((m) => ({
        id: `${m.project}/gallery/${m.name}`,
        project: m.project,
        folder: '',
        name: m.name,
        description: m.description,
        updated_at: m.updated_at,
        kind: 'gallery',
        additional_projects: filterAdditionalProjects(m.additional_projects, known).projects,
        url: `${this.config.public_origin}/${m.project}/gallery/${m.name}`,
      })),
    ].map((e) => {
      const entry = { ...e, ...org.locations[e.id] };
      return {
        ...entry,
        main_project: entry.project,
        additional_projects: [...new Set(entry.additional_projects)].filter(
          (p) => p !== entry.project,
        ),
      };
    });
  }
  private memberships(e: Entry) {
    return [e.main_project, ...e.additional_projects];
  }
  private metadata(e: Entry) {
    return {
      main_project: e.main_project,
      projects: this.memberships(e).map((name) => ({
        name,
        kazi: this.kazi.project(name),
      })),
      kazi_status: this.kazi.status,
    };
  }
  async projectMetadata(id: string) {
    await this.kazi.ensureFresh();
    const e = (await this.entries()).find((e) => e.id === id);
    if (!e) {
      // Gallery-owned files are omitted from library browse, but remain artifacts.
      const [project, name] = id.split('/') as [string, string];
      const meta = this.store.get(project, name);
      if (!meta) throw new ArtifactError('not_found', 'Document not found');
      const org = await this.store.organization();
      const main = org.locations[id]?.project ?? project;
      return {
        main_project: main,
        projects: [...new Set([main, ...filterAdditionalProjects(meta.additional_projects, this.store.projectNames(org)).projects])].map(
          (name) => ({ name, kazi: this.kazi.project(name) }),
        ),
        kazi_status: this.kazi.status,
      };
    }
    return this.metadata(e);
  }
  /** Folder paths belong only to the main project. Linked memberships are flat. */
  private matchesScope(
    entry: Entry, project: string | undefined, mapped: string | undefined,
    kaziId: string | undefined, folder: string | undefined, recursive: boolean,
  ): boolean {
    const memberships = this.memberships(entry);
    if (project && !memberships.includes(project)) return false;
    if (kaziId !== undefined && (mapped === undefined || !memberships.includes(mapped))) return false;
    const scope = project ?? mapped;
    if (folder === undefined) return true;
    if (scope && entry.main_project !== scope) return folder === '';
    return entry.folder === folder || (recursive &&
      (folder === '' || entry.folder.startsWith(folder + '/')));
  }
  private scopedEntry(entry: Entry, project?: string) {
    const membership = project && entry.main_project !== project ? 'additional' : 'main';
    return {
      ...entry,
      main_folder: entry.folder,
      membership,
    };
  }
  async browse(
    project?: string,
    folder?: string,
    offset = 0,
    limit = 50,
    kaziId?: string,
  ) {
    await this.kazi.ensureFresh();
    const mapped = kaziId === undefined ? undefined : this.kazi.resolve(kaziId);
    const org = await this.store.organization();
    const entries = await this.entries(org);
    const scope = project ?? mapped;
    const folders = new Set<string>();
    for (const f of [...org.folders, ...entries]) {
      if (project && f.project !== project) continue;
      const parts = f.folder.split('/').filter(Boolean);
      for (let i = 1; i <= parts.length; i++)
        folders.add(`${f.project}/${parts.slice(0, i).join('/')}`);
    }
    const projects = [
      ...new Set([
        ...entries.flatMap((e) => this.memberships(e)),
        ...org.folders.map((f) => f.project),
      ]),
    ].sort();
    const selected = entries
      .filter(
        (e) =>
          this.matchesScope(e, project, mapped, kaziId, folder, false),
      )
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const directory = [...folders].sort().filter((f) => {
      const [p, ...parts] = f.split('/');
      return (
        (!project || p === project) &&
        (folder === undefined || parts.slice(0, -1).join('/') === folder)
      );
    });
    // Folder and document listings share a bounded page; projects are separate.
    const items = [
      ...(kaziId === undefined ? directory : []).map((path) => ({
        type: 'folder', path,
      })),
      ...selected.map((e) => ({ type: 'document', ...this.scopedEntry(e, scope), ...this.metadata(e) })),
    ];
    return {
      projects: projects.map((name) => ({ name, kazi: this.kazi.project(name) })),
      kazi_status: this.kazi.status,
      items: items.slice(offset, offset + limit),
      total: items.length,
      next_offset: offset + limit < items.length ? offset + limit : null,
    };
  }
  async read(
    id: string,
    startLine = 1,
    lineCount = 200,
    page?: number,
    startChar = 0,
  ) {
    await this.kazi.ensureFresh();
    const e = (await this.entries()).find((e) => e.id === id);
    if (!e) throw new ArtifactError('not_found', 'Document not found');
    const [project, name] = id.split('/') as [string, string];
    const snapshot = await this.store.snapshot(project, name, LIMIT);
    const extracted = await extract(snapshot.bytes, name);
    const text =
      page !== undefined ? extracted.pages?.[page - 1] : extracted.text;
    if (text === undefined)
      throw new ArtifactError(
        'bad_request',
        'Page does not exist or document is not a PDF',
      );
    const lines = text.split('\n');
    const selected = lines
      .slice(startLine - 1, startLine - 1 + lineCount)
      .join('\n');
    const content = selected.slice(startChar, startChar + 100_000);
    return {
      ...e,
      ...this.metadata(e),
      revision: snapshot.revision,
      content,
      start_line: startLine,
      total_lines: lines.length,
      pages: extracted.pages?.length,
      page,
      extraction: extracted.status,
      start_char: startChar,
      next_char:
        startChar + content.length < selected.length
          ? startChar + content.length
          : null,
      truncated:
        startChar + content.length < selected.length ||
        startLine - 1 + lineCount < lines.length,
      next_line:
        startChar + content.length < selected.length
          ? null
          : startLine - 1 + lineCount < lines.length
            ? startLine + lineCount
            : null,
    };
  }
  async refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.sync().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }
  private async sync() {
    const entries = await this.entries();
    const live = new Set(entries.map((e) => e.id));
    for (const row of this.db.prepare('SELECT id FROM documents').all() as {
      id: string;
    }[]) {
      if (!live.has(row.id)) {
        this.db.prepare('DELETE FROM documents WHERE id=?').run(row.id);
        this.db.prepare('DELETE FROM chunks WHERE id=?').run(row.id);
      }
    }
    for (const e of entries) {
      const stamp =
        JSON.stringify(e) +
        JSON.stringify(
          this.store.get(...(e.id.split('/') as [string, string])),
        );
      const old = this.db
        .prepare('SELECT stamp,status FROM documents WHERE id=?')
        .get(e.id) as { stamp: string; status: string } | undefined;
      if (old?.stamp === stamp && old.status !== 'extraction_failed') continue;
      let data: Extracted = { text: '', status: 'metadata_only' };
      try {
        const [p, n] = e.id.split('/') as [string, string];
        if (e.kind === 'gallery') {
          const gallery = this.store.getGallery(p, e.id.split('/')[2]!);
          data = {
            text: gallery
              ? [
                  gallery.title,
                  JSON.stringify(gallery.metadata),
                  ...gallery.images.map((i) =>
                    [
                      i.name,
                      i.caption,
                      i.alt,
                      i.group,
                      JSON.stringify(i.metadata),
                    ]
                      .filter(Boolean)
                      .join(' '),
                  ),
                ].join('\n')
              : '',
            status: 'metadata_only',
          };
        } else if (e.kind === 'static_site' || e.kind === 'bundle') {
          const bytes = await readFile(
            join(this.store.artifactAbs(p, n), 'index.html'),
          );
          if (bytes.length <= LIMIT) data = await extract(bytes, 'index.html');
        } else if (
          e.kind !== 'gallery' &&
          /\.(md|txt|csv|json|html|pdf)$/i.test(n)
        )
          data = await extract(
            (await this.store.snapshot(p, n, LIMIT)).bytes,
            n,
          );
      } catch {
        data = { text: '', status: 'extraction_failed' };
      }
      const text = data.text.slice(0, 2_000_000);
      this.db.exec('BEGIN');
      try {
        this.db
          .prepare('INSERT OR REPLACE INTO documents VALUES (?,?,?,?)')
          .run(
            e.id,
            stamp,
            text,
            data.text.length > text.length ? 'partial' : data.status,
          );
        this.db.prepare('DELETE FROM chunks WHERE id=?').run(e.id);
        const heading = `${e.name}\n${e.project}/${e.folder}\n${e.description}\n`;
        for (let at = 0, i = 0; at < Math.max(text.length, 1); at += 2400, i++)
          this.db
            .prepare('INSERT INTO chunks VALUES (?,?,?)')
            .run(e.id, i, heading + text.slice(at, at + 2800));
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
    this.startEmbeddings();
  }
  private vectorKey(text: string) {
    return createHash('sha256')
      .update(
        JSON.stringify(
          this.config.embeddings && [
            this.config.embeddings.base_url,
            this.config.embeddings.model,
          ],
        ),
      )
      .update(text)
      .digest('hex');
  }
  private async embed(input: string[]) {
    const cfg = this.config.embeddings!;
    const response = await fetch(
      `${cfg.base_url.replace(/\/$/, '')}/embeddings`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.api_key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: cfg.model, input }),
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!response.ok)
      throw new Error(`Embedding service returned ${response.status}`);
    const json = (await response.json()) as {
      data: { index: number; embedding: number[] }[];
    };
    const vectors = json.data
      ?.sort((a, b) => a.index - b.index)
      .map((d) => d.embedding);
    if (
      !vectors ||
      vectors.length !== input.length ||
      vectors.some(
        (v) =>
          !Array.isArray(v) || !v.length || v.some((x) => !Number.isFinite(x)),
      )
    )
      throw new Error('Invalid embedding response');
    return vectors;
  }
  private startEmbeddings() {
    if (!this.config.embeddings || this.embedding || Date.now() < this.retryAt)
      return;
    this.embedding = (async () => {
      const chunks = this.db.prepare('SELECT text FROM chunks').all() as {
        text: string;
      }[];
      const wanted = new Map(
        chunks.map((c) => [this.vectorKey(c.text), c.text]),
      );
      // Deleted or replaced text must not remain indefinitely in the derived cache.
      for (const row of this.db.prepare('SELECT key FROM vectors').all() as {
        key: string;
      }[])
        if (!wanted.has(row.key))
          this.db.prepare('DELETE FROM vectors WHERE key=?').run(row.key);
      const missing = [...wanted].filter(
        ([key]) =>
          !this.db.prepare('SELECT key FROM vectors WHERE key=?').get(key),
      );
      for (let i = 0; i < missing.length; i += 16) {
        const batch = missing.slice(i, i + 16);
        const vectors = await this.embed(batch.map(([, text]) => text));
        batch.forEach(([key], j) =>
          this.db
            .prepare('INSERT OR REPLACE INTO vectors VALUES (?,?)')
            .run(key, JSON.stringify(vectors[j])),
        );
      }
    })()
      .catch(() => {
        this.retryAt = Date.now() + 60000;
      })
      .finally(() => {
        this.embedding = undefined;
      });
  }
  async search(
    query: string,
    project?: string,
    folder?: string,
    limit = 20,
    offset = 0,
    kaziId?: string,
  ) {
    await this.kazi.ensureFresh();
    const mapped = kaziId === undefined ? undefined : this.kazi.resolve(kaziId);
    await this.refresh();
    const entries = (await this.entries()).filter(
      (e) => this.matchesScope(e, project, mapped, kaziId, folder, true),
    );
    const allowed = new Map(entries.map((e) => [e.id, e]));
    const terms = query.match(/[\p{L}\p{N}_-]+/gu)?.slice(0, 30) ?? [];
    const expression = terms.map((t) => '"' + t + '"').join(' OR ');
    const lexical = expression
      ? (this.db
          .prepare(
            'SELECT id, ordinal, text, bm25(chunks) AS rank FROM chunks WHERE chunks MATCH ? ORDER BY rank',
          )
          .all(expression) as { id: string; ordinal: number; text: string }[])
      : [];
    const scores = new Map<string, { score: number; text: string }>();
    let rank = 0;
    for (const c of lexical)
      if (allowed.has(c.id) && !scores.has(c.id))
        scores.set(c.id, { score: 1 / (60 + ++rank), text: c.text });
    let semantic = 'disabled';
    if (this.config.embeddings) {
      semantic = 'ready';
      try {
        const [q] = await this.embed([query]);
        const ranked: { id: string; text: string; score: number }[] = [];
        let missing = false;
        for (const c of this.db.prepare('SELECT id,text FROM chunks').all() as {
          id: string;
          text: string;
        }[]) {
          if (!allowed.has(c.id)) continue;
          const row = this.db
            .prepare('SELECT vector FROM vectors WHERE key=?')
            .get(this.vectorKey(c.text)) as { vector: string } | undefined;
          if (!row) {
            missing = true;
            continue;
          }
          const v = JSON.parse(row.vector) as number[];
          if (v.length !== q!.length) {
            missing = true;
            continue;
          }
          const dot = v.reduce((s, x, i) => s + x * q![i]!, 0);
          const norm = Math.sqrt(
            v.reduce((s, x) => s + x * x, 0) *
              q!.reduce((s, x) => s + x * x, 0),
          );
          if (norm && dot / norm > 0)
            ranked.push({ id: c.id, text: c.text, score: dot / norm });
        }
        if (missing) semantic = 'indexing';
        const seen = new Set<string>();
        rank = 0;
        for (const c of ranked.sort((a, b) => b.score - a.score))
          if (!seen.has(c.id)) {
            seen.add(c.id);
            const old = scores.get(c.id);
            scores.set(c.id, {
              score: (old?.score ?? 0) + 1 / (60 + ++rank),
              text: old?.text ?? c.text,
            });
          }
      } catch {
        semantic = 'unavailable';
      }
    }
    const sorted = [...scores].sort((a, b) => b[1].score - a[1].score);
    return {
      semantic,
      kazi_status: this.kazi.status,
      total: sorted.length,
      next_offset: offset + limit < sorted.length ? offset + limit : null,
      results: sorted.slice(offset, offset + limit).map(([id, result]) => {
        const at = Math.max(
          0,
          result.text.toLowerCase().indexOf(terms[0]?.toLowerCase() ?? '') -
            100,
        );
        const row = this.db
          .prepare('SELECT status FROM documents WHERE id=?')
          .get(id) as { status: string };
        return {
          ...this.scopedEntry(allowed.get(id)!, project ?? mapped),
          ...this.metadata(allowed.get(id)!),
          score: result.score,
          excerpt: result.text.slice(at, at + 600),
          extraction: row.status,
        };
      }),
    };
  }
}
