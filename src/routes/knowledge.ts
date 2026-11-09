import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppEnv } from '../server.js';
import type { Knowledge } from '../knowledge.js';
import { organize, organizeSchema } from '../knowledge-tools.js';
import { ArtifactError } from '../store.js';
import { auditLabel } from '../human-auth.js';
import { esc, layout } from '../templates/layout.js';
import { z } from 'zod/v3';
import { folderSchema, projectSchema } from '../organization.js';
import { kaziLink } from '../templates/projects.js';

export function registerKnowledgeRoutes(app: Hono<AppEnv>, k: Knowledge) {
  app.get('/library', async (c) => {
    const args = z
      .object({
        project: projectSchema.optional(),
        folder: folderSchema.optional(),
        q: z.string().max(2000).optional(),
        offset: z.coerce.number().int().min(0).default(0),
      })
      .safeParse(c.req.query());
    if (!args.success) return c.text('Invalid search or location', 400);
    const { project, folder, q, offset } = args.data;
    const browse = await k.browse(project, folder, offset, 50);
    const search = q
      ? await k.search(q, project, folder, 50, offset)
      : undefined;
    const items = search?.results ?? browse.items.filter((i) => 'id' in i);
    const link = (p: string, f?: string) =>
      '/library?' +
      new URLSearchParams({
        project: p,
        ...(f !== undefined ? { folder: f } : {}),
      });
    const crumb = `<a href="/library">All projects</a>${project ? ` / <a href="${esc(link(project, ''))}">${esc(project)}</a>` : ''}${
      folder
        ? folder
            .split('/')
            .map(
              (part, i) =>
                ` / <a href="${esc(
                  link(
                    project!,
                    folder
                      .split('/')
                      .slice(0, i + 1)
                      .join('/'),
                  ),
                )}">${esc(part)}</a>`,
            )
            .join('')
        : ''
    }`;
    const editable = c.get('human') === true;
    const linked = project ? k.kazi.project(project) : null;
    const projectLink = linked && k.config.kazi
      ? '<p class="project-memberships">Linked Kazi project: ' + kaziLink(linked,k.config.kazi.web_url) + '</p>'
      : project && k.kazi.status === 'unavailable' ? '<p role="status">Kazi links unavailable.</p>' : '';
    const body = `<div class="library"><aside><p class="library-label">KNOWLEDGE COLLECTION</p><h1>Your library</h1><p>Documents, reports, and things worth keeping.</p><nav>${browse.projects.map((p) => `<a href="${esc(link(p.name, ''))}" ${p.name === project ? 'aria-current="page"' : ''}>${esc(p.name)}</a>`).join('')}</nav><a href="/">Recent artifacts ↗</a></aside><section><p class="library-crumb">${crumb}</p>${projectLink}
      <form method="get" class="library-search"><label for="knowledge-query">Search the collection</label><input id="knowledge-query" name="q" type="search" value="${esc(q ?? '')}" placeholder="Names, details, or a description…">${project ? `<input type="hidden" name="project" value="${esc(project)}">` : ''}${folder !== undefined ? `<input type="hidden" name="folder" value="${esc(folder)}">` : ''}<button>Search</button></form>
      ${search && search.semantic !== 'ready' ? `<p role="status">${search.semantic === 'disabled' ? 'Keyword search' : search.semantic === 'indexing' ? 'Keyword search and available semantic matches; more documents are being indexed.' : 'Keyword results — semantic search is temporarily unavailable.'}</p>` : ''}
      <div class="library-folders">${
        !search
          ? browse.items
              .filter((i) => 'path' in i)
              .map((i) => {
                const path = (i as { path: string }).path;
                const [p, ...f] = path.split('/');
                return `<div><a href="${esc(link(p!, f.join('/')))}">▱ ${esc(f.join('/'))}</a>${editable ? ` <button data-folder-move="${esc(f.join('/'))}" data-project="${esc(p!)}">Move / rename</button>` : ''}</div>`;
              })
              .join('')
          : ''
      }</div>
      <div class="library-documents">${
        items
          .map((i) => {
            const e = i as {
              id: string;
              url: string;
              name: string;
              project: string;
              folder: string;
              main_project: string;
              main_folder: string;
              membership: 'main' | 'additional';
              description: string;
              excerpt?: string;
              updated_at: string;
            };
            return `<article><small>${esc(e.membership === 'additional' ? 'Linked member from ' + e.main_project + (e.main_folder ? '/' + e.main_folder : '') : e.project + '/' + e.folder)} · ${esc(e.updated_at.slice(0, 10))}</small><h2><a href="${esc(e.url)}">${esc(e.name)}</a></h2><p>${esc(e.excerpt ?? e.description)}</p>${editable ? `<button data-document-move="${esc(e.id)}" data-project="${esc(e.project)}" data-folder="${esc(e.main_folder)}" data-name="${esc(e.name)}">Move / rename</button>` : ''}</article>`;
          })
          .join('') || '<p>No documents here yet.</p>'
      }</div>
      ${(search ? search.next_offset : browse.next_offset) !== null ? `<a href="?${esc(new URLSearchParams({ ...c.req.query(), offset: String(search ? search.next_offset : browse.next_offset) }).toString())}">Next page →</a>` : ''}
      ${editable ? '<button id="create-folder">New folder</button>' : ''}<p id="organization-status" role="status"></p>
      <dialog id="organize-dialog"><form id="organize-form"><h2>Organize your library</h2><label>Project<input name="project" required></label><label>Folder<input name="folder" placeholder="Optional, e.g. rooms/kitchen"></label><label id="document-name-label">Name<input name="name"></label><div><button type="button" id="cancel-organize">Cancel</button><button>Save</button></div><p id="organize-error" role="alert"></p></form></dialog>
      </section></div>`;
    return c.html(
      layout({
        title: 'Knowledge · Agora',
        body,
        headExtra: '<script src="/assets/knowledge.js" defer></script>',
      }),
    );
  });
  app.post('/api/organization', bodyLimit({ maxSize: 16384 }), async (c) => {
    // Cookie-authenticated writes: a gateway-verified human, the exact
    // library Origin, and no cross-site Fetch Metadata.
    const fetchSite = c.req.header('sec-fetch-site');
    if (
      !c.get('human') ||
      c.req.header('origin') !== new URL(k.config.public_origin).origin ||
      (fetchSite !== undefined && fetchSite !== 'same-origin')
    )
      return c.json({ error: 'forbidden' }, 403);
    try {
      return c.json(
        await organize(
          k,
          organizeSchema.parse(await c.req.json()),
          auditLabel({ principal: c.get('identity'), name: c.get('humanName') }),
        ),
      );
    } catch (error) {
      return c.json(
        {
          error:
            error instanceof ArtifactError
              ? error.message
              : 'Invalid organization request',
        },
        error instanceof ArtifactError && error.code === 'conflict' ? 409 : 400,
      );
    }
  });
}
