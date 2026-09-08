# Nebartva access for Agora

The optional `nebartva` configuration enables signed requests for the agents
listed in `agent_ids`. Configure an HTTPS `authority_url`, this service's
`service_id`, dedicated `service_token` and `validation_token` secrets, and
`timeout_seconds` (default 5). Agent IDs must already exist in the service.

The service checks request attestations online and retains its existing
per-agent permissions. Migrated agents cannot fall back to their old bearer
credentials. Other agents retain bearer authentication.

The POST `/grants/validate` callback requires the dedicated callback credential.
It accepts only agent-scoped standing grants for `agora.access`,
with payload `{"resource":"agora"}`.
Use one standing grant across sessions and channels. Revocation is checked on
subsequent requests; authority outages fail closed.
