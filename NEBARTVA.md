# Nebartva access for Agora

The optional `nebartva` configuration enables signed requests for any agent
approved by the authority. It is the standard Nebartva configuration block: an HTTPS
`authority_url`, `service_id` (always `agora`), the `service_token` and
`validation_token` secrets (or `service_token_file` and
`validation_token_file`, absolute paths read once at startup), and `timeout` (a
duration string such as `5s`, default `5s`, at most `30s`). Agora has no agent
allowlist and does not require Nebartva agents to appear in its local
bearer-credential registry.

Agora uses the shared
[`@oripoto/nebartva-resource`](https://github.com/carlos-sarmiento/nebartva/blob/main/typescript/resource/README.md)
package for configuration, per-request authorization, discovery
classification, and both grant callbacks. Only the `agora.access` validation
policy and the mapping to the file-transfer engine live in `src/nebartva.ts`.

The service checks request attestations and grants online. The authenticated
agent remains the owner of its artifacts. Separately configured bearer
credentials retain their existing authentication path; remove obsolete tokens
from configuration when migrating their owners to Nebartva. A signed request
that fails authorization never falls back to bearer authentication, and a
signed request that also carries `Authorization`, `Cookie`, or `Agent-Session`
is refused with 401.

The POST `/.well-known/nebartva/validate` callback requires the dedicated
callback credential. It accepts only agent-scoped standing grants for
`agora.access`, with payload `{"resource":"agora"}`. Refusals carry a
rejection code: `capability_invalid` for another type or payload,
`scope_unsupported` for a session grant, and `request_invalid` for a finite
grant or a malformed request.

The POST `/.well-known/nebartva/revocations` callback accepts Nebartva's
revocation push (at most 16 KiB) with the same callback credential and answers
`204 No Content`. Only a non-empty `grant_id` is required; `revoked_at` (Unix
seconds, RFC 3339 text, or null), `reason`, and unknown fields are ignored.
Agora keeps no local grant state, so the push needs no further action. A
missing or wrong credential receives 401; malformed JSON, a non-object body, or
a missing or empty `grant_id` receives 400; other methods receive 405.
Use one standing grant across sessions and channels. Revocation is checked on
subsequent requests; authority outages fail closed.

Each protected request asks the authority for `agora.access` at session scope.
Session asks fall back to the agent's grants at the authority, so the
session's grant or the agent's standing or time-limited grant applies. Agora
requires the allow's scope to be `session` or `agent` and refuses denials and
malformed or already-expired allows. A denial answers 403 with
`{"error":"grant_required","service":"agora","type":"agora.access",
"payload":{"resource":"agora"},"reason":...}` so the agent can request the
exact grant.
An exact replay of an attestation already used answers 401 with the category
`replay_detected` (on a transfer request, the transfer `unauthenticated`
error); sign a fresh request instead of retrying it.

After authentication alone, without a grant, agents may call only MCP setup
and schema discovery on `/mcp`: `initialize`, the 2026-07-28 protocol's
`server/discover` probe, `tools/list`, `skills/list`, `ping`,
`notifications/initialized`, and `resources/read` of `skill://` URIs. Tool
calls, uploads, and every other request require an applicable grant.

Every check sets `include_principal`, and Agora takes the acting agent only
from the verified `principal` in Nebartva's answer; it never decodes the
attestation. An answer without a valid principal fails closed.
`Nebartva-Request` may also carry a relayed attestation, up to 32 KiB, which a
Nebartva relay such as Ilekun sends after rewriting an agent's request; the
artifacts belong to the original agent. A file-transfer `PUT` carries at most
one 8 MiB chunk, so Agora buffers it, authorizes the digest of the bytes it
received, and the transfer engine hashes the bytes again before staging them.
The listener accepts request headers up to 64 KiB. Agent IDs may be Nebartva
principal-issuer IDs such as `ilekun.laptop-1`.
