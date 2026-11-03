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

Each protected request asks the authority for `agora.access` at session scope
with agent fallback. Nebartva decides whether the session's grant or the
agent's standing or time-limited grant applies, and Agora honors its allow
decision. Agora refuses only denials and malformed or already-expired allows.

After authentication alone, without a grant, agents may call only MCP setup
and schema discovery on `/mcp`: `initialize`, the 2026-07-28 protocol's
`server/discover` probe, `tools/list`, `skills/list`, `ping`,
`notifications/initialized`, and `resources/read` of `skill://` URIs. Tool
calls, uploads, and every other request require an applicable grant.

`Nebartva-Request` may also carry a relayed attestation, up to 32 KiB. A
Nebartva relay such as Ilekun sends one after rewriting an agent's request.
After Nebartva allows it, Agora takes the agent from the inbound attestation it
nests, so the artifacts belong to the original agent. The listener accepts
request headers up to 64 KiB for this reason. Agent IDs may be Nebartva
principal-issuer IDs such as `ilekun.laptop-1`.
