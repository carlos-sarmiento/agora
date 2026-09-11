// POST /mcp bridge (§5.8, rev-3-corrected). Stateless streamable-HTTP: fresh
// McpServer + transport per POST, enableJsonResponse. The SDK writes
// the response directly to the Node `outgoing` object, so we return
// RESPONSE_ALREADY_SENT. GET/DELETE ⇒ 405 JSON-RPC.

import type { Hono, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import type { HttpBindings } from '@hono/node-server';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { mcpSkillResponse } from '../mcp-skills.js';

type Env = { Bindings: HttpBindings; Variables: { identity: string } };

const methodNotAllowed = {
  jsonrpc: '2.0' as const,
  error: { code: -32000, message: 'Method not allowed.' },
  id: null,
};

/**
 * Register /mcp routes. `bearerAuth` guards the POST (set upstream in
 * server.ts). `buildServer(identity)` returns a fresh McpServer per request.
 */
export function registerMcpRoutes(
  app: Hono<Env>,
  bearerAuth: MiddlewareHandler<Env>,
  buildServer: (identity: string) => McpServer,
): void {
  app.post('/mcp', bodyLimit({ maxSize: 16 * 1024 * 1024 }), bearerAuth, async (c) => {
    const { incoming, outgoing } = c.env; // R7
    let body: unknown;
    try {
      body = await c.req.json(); // parse BEFORE handleRequest
    } catch {
      return c.json({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }, 400);
    }
    const skillResponse = mcpSkillResponse(body);
    if (skillResponse !== undefined) return c.json(skillResponse);
    const server = buildServer(c.get('identity')); // fresh per request
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    // Registered BEFORE handleRequest: with enableJsonResponse the response
    // finishes inside handleRequest and 'close' may already have fired by the
    // line after it (leak otherwise).
    outgoing.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(incoming, outgoing, body);
    return RESPONSE_ALREADY_SENT; // R7 — mandatory
  });

  app.get('/mcp', (c) => c.json(methodNotAllowed, 405));
  app.delete('/mcp', (c) => c.json(methodNotAllowed, 405));
}
