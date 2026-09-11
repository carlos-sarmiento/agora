import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const extension = 'io.modelcontextprotocol/skills';
const uri = 'skill://agora/SKILL.md';
const content = readFileSync(new URL('../skill/agora/SKILL.md', import.meta.url));
const frontmatter = {
  name: 'agora',
  description:
    'Keep and retrieve knowledge valuable to the operator in Agora, and publish reports, documents, images, galleries, or static sites with viewing links. Use when producing material the operator would want to keep or explore, consulting his knowledge collection, or updating its documents. Agent working memory alone is not a publishing trigger.',
};
const manifest = {
  uri,
  frontmatter,
  resources: [{
    uri,
    digest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
    size: content.byteLength,
  }],
};

export function advertiseMcpSkills(server: McpServer): void {
  server.server.registerCapabilities({
    resources: { listChanged: false },
    extensions: { [extension]: {} },
  });
}

export function mcpSkillResponse(body: unknown): object | undefined {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const request = body as { id?: unknown; method?: unknown; params?: unknown };
  if (request.method === 'skills/list') {
    return {
      jsonrpc: '2.0', id: request.id ?? null,
      result: { resultType: 'complete', skills: [manifest] },
    };
  }
  if (request.method === 'resources/read'
    && request.params !== null && typeof request.params === 'object'
    && (request.params as { uri?: unknown }).uri === uri) {
    return {
      jsonrpc: '2.0', id: request.id ?? null,
      result: { contents: [{ uri, mimeType: 'text/markdown', text: content.toString('utf8') }] },
    };
  }
  return undefined;
}
