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

The POST `/.well-known/nebartva/validate` callback requires the dedicated
callback credential. It accepts only agent-scoped standing grants for
`agora.access`, with payload `{"resource":"agora"}`. The legacy POST
`/grants/validate` path serves the same callback until Nebartva registrations
move to the well-known path.

The POST `/.well-known/nebartva/revocations` callback accepts Nebartva's
revocation push (at most 16 KiB) with the same callback credential and answers
`204 No Content`. Only a non-empty `grant_id` is required; `revoked_at` (Unix
seconds, RFC 3339 text, or null), `reason`, and unknown fields are ignored.
Agora keeps no local grant state, so the push needs no further action. A
missing or wrong credential receives 401; malformed JSON, a non-object body, or
a missing or empty `grant_id` receives 400; other methods receive 405.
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

Every check sets `include_principal`, and Agora takes the acting agent from
the verified `principal` in Nebartva's answer. Only an authority that predates
`include_principal` omits it; Agora then reads the actor from the attestation
Nebartva just verified, including the inbound attestation nested in a relayed
one. A malformed `principal` fails closed. `Nebartva-Request` may also carry a
relayed attestation, up to 32 KiB, which a Nebartva
relay such as Ilekun sends after rewriting an agent's request; the artifacts
belong to the original agent. Uploads still read the signed body digest from
the token's outer `request` binding before streaming, which Nebartva then
verifies. The listener accepts request headers up to 64 KiB. Agent IDs may be
Nebartva principal-issuer IDs such as `ilekun.laptop-1`.
