import { randomUUID } from 'node:crypto';
import { z } from 'zod/v3';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ArtifactError } from './store.js';
import { Knowledge } from './knowledge.js';
import {
  folderSchema,
  locationSchema,
  projectSchema,
  type Location,
} from './organization.js';
import { validateName } from './names.js';
import { DAY_MS } from './duration.js';

export const organizeSchema = z.object({
  action: z.enum(['create_folder', 'move_document', 'move_folder', 'set_projects']),
  projects: z.array(projectSchema).max(100).optional(),
  id: z.string().optional(),
  project: projectSchema.optional(),
  folder: folderSchema.default(''),
  name: z.string().refine(validateName).optional(),
  source_project: projectSchema.optional(),
  source_folder: folderSchema.optional(),
});
export async function organize(
  k: Knowledge,
  args: z.infer<typeof organizeSchema>,
  identity: string,
) {
  if (args.action === 'set_projects') {
    if (!args.id || !args.projects)
      throw new ArtifactError('bad_request', 'id and projects are required');
    await k.store.setProjects(args.id, args.projects, identity);
    return { ok: true, ...await k.projectMetadata(args.id) };
  }
  const project = args.project;
  if (!project) throw new ArtifactError('bad_request', 'project is required');
  return k.store
    .organize((org) => {
      // Resolve the live collection synchronously inside the mutation mutex.
      const current = [
        ...k.store
          .list()
          .filter((m) => !m.gallery)
          .map((m) => ({
            id: `${m.project}/${m.name}`,
            project: m.project,
            folder: '',
            name: m.name,
          })),
        ...k.store.listGalleries().map((m) => ({
          id: `${m.project}/gallery/${m.name}`,
          project: m.project,
          folder: '',
          name: m.name,
        })),
      ].map((e) => ({ ...e, ...org.locations[e.id] }));
      const collides = (location: Location, id?: string) =>
        current.some(
          (e) =>
            e.id !== id &&
            e.project === location.project &&
            e.folder === location.folder &&
            e.name === location.name,
        );
      if (args.action === 'create_folder' && !args.folder)
        throw new ArtifactError('bad_request', 'Folder cannot be empty');
      if (args.action === 'move_document') {
        const existing = current.find((e) => e.id === args.id);
        if (!existing)
          throw new ArtifactError('not_found', 'Document not found');
        const location = locationSchema.parse({
          project,
          folder: args.folder,
          name: args.name ?? existing.name,
        });
        if (collides(location, existing.id))
          throw new ArtifactError(
            'conflict',
            'Destination already contains that name',
          );
        org.locations[existing.id] = location;
      } else if (args.action === 'move_folder') {
        const source = args.source_folder;
        const sourceProject = args.source_project;
        if (!source || !sourceProject || !args.folder)
          throw new ArtifactError(
            'bad_request',
            'Source and destination folders are required',
          );
        if (
          sourceProject === project &&
          (args.folder === source || args.folder.startsWith(source + '/'))
        )
          throw new ArtifactError(
            'bad_request',
            'Cannot move folder into itself',
          );
        const inside = (e: { project: string; folder: string }) =>
          e.project === sourceProject &&
          (e.folder === source || e.folder.startsWith(source + '/'));
        if (![...org.folders, ...current].some(inside))
          throw new ArtifactError('not_found', 'Folder not found');
        if (
          [...org.folders, ...current].some(
            (e) =>
              e.project === args.project &&
              (e.folder === args.folder ||
                e.folder.startsWith(args.folder + '/')),
          )
        )
          throw new ArtifactError('conflict', 'Destination folder exists');
        for (const e of current.filter(inside))
          org.locations[e.id] = {
            project,
            folder: args.folder + e.folder.slice(source.length),
            name: e.name,
          };
        org.folders = org.folders.map((e) =>
          inside(e)
            ? {
                project,
                folder: args.folder + e.folder.slice(source.length),
              }
            : e,
        );
      }
      if (
        args.folder &&
        !org.folders.some(
          (f) => f.project === args.project && f.folder === args.folder,
        )
      )
        org.folders.push({ project, folder: args.folder });
    }, identity)
    .then(() => ({ ok: true }));
}

export function registerKnowledgeTools(
  server: McpServer,
  k: Knowledge,
  identity: string,
) {
  const result = async (fn: () => Promise<unknown>) => {
    try {
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(await fn()) }],
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              error:
                error instanceof ArtifactError ? error.code : 'bad_request',
              message:
                error instanceof ArtifactError || error instanceof z.ZodError
                  ? error.message
                  : 'Operation failed',
            }),
          },
        ],
      };
    }
  };
  const pagination = {
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(100).default(50),
  };
  server.registerTool(
    'browse_knowledge',
    {
      description:
        'List projects, folders, and documents with main/additional memberships and read-only Kazi links. project and kazi_id filter main or additional memberships; combined filters intersect. Omit folder for recursive listing; empty folder lists the project root. main_project and folder always describe the real logical location; projects lists every membership. Scoped entries mark membership as main or additional. Additional members are listed at the linked project root, never its non-root folders; their folder still names their real main-project folder. IDs and viewing URLs remain stable after moves.',
      inputSchema: {
        project: projectSchema.optional(),
        kazi_id: z.string().max(64).regex(/^K[1-9][0-9]*$/).optional(),
        folder: folderSchema.optional(),
        ...pagination,
      },
    },
    (args) =>
      result(() =>
        k.browse(args.project, args.folder, args.offset, args.limit, args.kazi_id),
      ),
  );
  server.registerTool(
    'search_knowledge',
    {
      description:
        'Find documents using full-text and embedding search. project and kazi_id filter main or additional memberships; combined filters intersect. Returns excerpts and stable IDs for read_document/edit_document. main_project and folder always describe the real logical location; projects lists every membership. Scoped entries mark membership as main or additional. Additional members appear at the linked project root or in recursive searches, never its non-root folders; their folder remains their real main-project folder. Reports semantic indexing or service unavailability.',
      inputSchema: {
        query: z.string().min(1).max(2000),
        project: projectSchema.optional(),
        kazi_id: z.string().max(64).regex(/^K[1-9][0-9]*$/).optional(),
        folder: folderSchema.optional(),
        ...pagination,
      },
    },
    (args) =>
      result(() =>
        k.search(
          args.query,
          args.project,
          args.folder,
          args.limit,
          args.offset,
          args.kazi_id,
        ),
      ),
  );
  server.registerTool(
    'read_document',
    {
      description:
        'Read Markdown source or extracted text from HTML/PDF. Returns a revision for edits and explicit truncation. PDF page is one-based. Use viewing URLs for galleries and bundles. main_project and folder describe the real logical location; projects lists all memberships, not alternate folder locations.',
      inputSchema: {
        id: z.string(),
        start_line: z.number().int().min(1).default(1),
        line_count: z.number().int().min(1).max(2000).default(200),
        page: z.number().int().min(1).optional(),
        start_char: z.number().int().min(0).default(0),
      },
    },
    (args) =>
      result(() =>
        k.read(
          args.id,
          args.start_line,
          args.line_count,
          args.page,
          args.start_char,
        ),
      ),
  );
  server.registerTool(
    'write_document',
    {
      description:
        'Create Markdown directly, or replace a document after reading its revision. For small changes use edit_document. Names end in .md. An optional folder places the document during creation. Use the original project/name from the stable ID for replacement.',
      inputSchema: {
        project: projectSchema,
        folder: folderSchema.optional(),
        name: z.string().refine((n) => validateName(n) && n.endsWith('.md')),
        markdown: z.string().max(2 * 1024 * 1024),
        description: z.string().min(1).max(500),
        expected_revision: z.string().optional(),
      },
    },
    (args) =>
      result(async () => {
        if (
          !k.config.allowed_extensions.includes('md') ||
          Buffer.byteLength(args.markdown) > 2 * 1024 * 1024
        )
          throw new ArtifactError(
            'bad_request',
            'Markdown is disabled or exceeds 2 MiB',
          );
        const location = {
          project: args.project,
          folder: args.folder ?? '',
          name: args.name,
        };
        // New documents can share a display name in different folders. The stable
        // storage name is allocated separately only when the old namespace is full.
        const occupied = k.store.get(args.project, args.name);
        const storageName =
          !args.expected_revision && occupied
            ? `${randomUUID()}.md`
            : args.name;
        const meta = await k.store.publish(
          {
            project: args.project,
            name: storageName,
            location:
              !args.expected_revision || args.folder !== undefined
                ? location
                : undefined,
            content: Buffer.from(args.markdown),
            description: args.description,
            overwrite: args.expected_revision !== undefined,
            expected_revision: args.expected_revision,
            ttl_days: k.config.default_ttl / DAY_MS,
          },
          identity,
        );
        return {
          id: `${meta.project}/${meta.name}`,
          url: `${k.config.public_origin}/${meta.project}/${meta.name}`,
          revision: k.store.revision(meta, Buffer.from(args.markdown)),
        };
      }),
  );
  server.registerTool(
    'edit_document',
    {
      description:
        'Atomically apply ordered exact old_text/new_text replacements to Markdown. Each old_text must match exactly once in the evolving document. Requires the revision from read_document; stale edits fail without changes.',
      inputSchema: {
        id: z.string(),
        expected_revision: z.string().min(1),
        edits: z
          .array(
            z.object({
              old_text: z
                .string()
                .min(1)
                .max(2 * 1024 * 1024),
              new_text: z.string().max(2 * 1024 * 1024),
            }),
          )
          .min(1)
          .max(100),
      },
    },
    (args) =>
      result(async () => {
        const e = (await k.entries()).find(
          (e) => e.id === args.id && e.kind === 'markdown',
        );
        if (!e)
          throw new ArtifactError('not_found', 'Markdown document not found');
        const [project, name] = e.id.split('/') as [string, string];
        await k.store.publish(
          {
            project,
            name,
            content: Buffer.alloc(0),
            overwrite: true,
            expected_revision: args.expected_revision,
            edits: args.edits,
            ttl_days: k.config.default_ttl / DAY_MS,
          },
          identity,
        );
        return k.read(args.id, 1, 20);
      }),
  );
  server.registerTool(
    'organize_knowledge',
    {
      description:
        'Set additional project memberships with action set_projects (id + projects, existing projects only); or create optional folders, move/rename documents, or move/rename entire folders. A rename is a move with a new name or folder. Document IDs, viewing URLs, and embedded links remain unchanged. Names are unique within each folder.',
      inputSchema: organizeSchema.shape,
    },
    (args) => result(() => organize(k, args, identity)),
  );
}
