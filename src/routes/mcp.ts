// POST /mcp bridge. Stateless streamable-HTTP: fresh
// McpServer + transport per POST, enableJsonResponse. The SDK writes
// the response directly to the Node `outgoing` object, so we return
// RESPONSE_ALREADY_SENT. GET/DELETE ⇒ 405 JSON-RPC.

import type { Hono, MiddlewareHandler, Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { mcpSkillResponse } from '../mcp-skills.js';
import { headerValues } from '../human-auth.js';

type Env = import('../server.js').AppEnv;

const methodNotAllowed = {
  jsonrpc: '2.0' as const,
  error: { code: -32000, message: 'Method not allowed.' },
  id: null,
};

/**
 * Cross-site guard for /mcp. Agora performs no Host check on this endpoint:
 * the credential — the bearer token or the Nebartva attestation — is what
 * it authenticates here, and reaching Agora only through the proxy (so the
 * socket peer is the proxy) is a deployment responsibility outside Agora, not
 * an MCP authorisation. So the Origin header is what stops a page on another
 * site from driving the endpoint. It runs before authentication and
 * the match is exact: no Origin header at all — every native MCP client —
 * proceeds untouched, otherwise there must be exactly one
 * Origin whose value equals the public origin byte-for-byte. A repeated
 * header, a trailing slash, `null` or anything else is 403; nothing is
 * trimmed or normalised, because a value that is not literally the configured
 * origin is not proof of being that origin.
 */
function mcpOriginGuard(expectedOrigin: () => string): MiddlewareHandler<Env> {
  return async (c, next) => {
    const raw = c.env?.incoming?.rawHeaders;
    // Read the wire list, not the merged view, so a repeated Origin is never
    // mistaken for a single acceptable value.
    const single = c.req.header('origin');
    const origins = raw === undefined ? (single === undefined ? [] : [single]) : headerValues(raw, 'origin');
    if (origins.length === 0 || (origins.length === 1 && origins[0] === expectedOrigin())) {
      return next();
    }
    return c.json({
      jsonrpc: '2.0' as const,
      error: { code: -32000, message: 'Forbidden origin.' },
      id: null,
    }, 403);
  };
}

/**
 * Register /mcp routes. `bearerAuth` guards the POST (set upstream in
 * server.ts). `buildServer(identity)` returns a fresh McpServer per request.
 * `expectedOrigin()` is Agora's own public origin, read per request so it
 * always matches the live config.
 */
export function registerMcpRoutes(
  app: Hono<Env>,
  bearerAuth: MiddlewareHandler<Env>,
  buildServer: (identity: string, context?: Context<Env>) => McpServer,
  expectedOrigin: () => string,
): void {
  app.post('/mcp', mcpOriginGuard(expectedOrigin), bodyLimit({ maxSize: 16 * 1024 * 1024 }), bearerAuth, async (c) => {
    const { incoming, outgoing } = c.env; // Node request/response, not the Hono wrapper
    let body: unknown;
    try {
      body = await c.req.json(); // parse BEFORE handleRequest
    } catch {
      return c.json({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }, 400);
    }
    const skillResponse = mcpSkillResponse(body);
    if (skillResponse !== undefined) return c.json(skillResponse);
    const server = buildServer(c.get('identity'), c); // fresh per request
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
    return RESPONSE_ALREADY_SENT; // the transport wrote the response; mandatory
  });

  app.get('/mcp', (c) => c.json(methodNotAllowed, 405));
  app.delete('/mcp', (c) => c.json(methodNotAllowed, 405));
}
