# Nebartva access for Agora

The optional `nebartva` configuration enables signed requests for any agent
approved by the authority. Configure an HTTPS `authority_url`, this service's
`service_id`, dedicated `service_token` and `validation_token` secrets, and
`timeout_seconds` (default 5). Agora has no agent allowlist and does not require
Nebartva agents to appear in its local bearer-credential registry.

The service checks request attestations and grants online. The authenticated
agent remains the owner of its artifacts. Separately configured bearer
credentials retain their existing authentication path; remove obsolete tokens
from configuration when migrating their owners to Nebartva. A signed request
that fails authorization never falls back to bearer authentication.

The POST `/grants/validate` callback requires the dedicated callback credential.
It accepts only agent-scoped standing grants for `agora.access`,
with payload `{"resource":"agora"}`.
Use one standing grant across sessions and channels. Revocation is checked on
subsequent requests; authority outages fail closed.

After authentication alone, without a grant, agents may call only MCP setup
and schema discovery on `/mcp`: `initialize`, the 2026-07-28 protocol's
`server/discover` probe, `tools/list`, `skills/list`, `ping`,
`notifications/initialized`, and `resources/read` of `skill://` URIs. Tool
calls, uploads, and every other request require the standing grant.
