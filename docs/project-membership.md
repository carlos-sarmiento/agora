# Project memberships and read-only Kazi links

Agora stores document memberships; Kazi owns the links between projects.

## Authority and persistence

An Agora item has one main project: its current logical organization location.
The stable storage ID and viewing URL do not change when it moves or is renamed.
Additional memberships are stored as `additional_projects` in the item's existing
artifact or gallery sidecar. They are committed and backed up with content; the
SQLite index is disposable and never owns memberships or Kazi mappings.
Overwriting a live document preserves memberships. Reclaiming an expired item
name creates a new item without its predecessor's memberships.

Kazi alone owns the one-to-one mapping between Agora project names and Kazi
projects. Agora never persists Kazi IDs or links and offers no mapping setter.
Membership names can be changed independently; change a project's Kazi link in
Kazi, not Agora.

## Optional membership recovery

Additional memberships are secondary metadata. Rebuild retains their raw stored
value in the item index, including dormant or malformed values, and warns without
logging membership values or content. Valid artifacts, galleries, and their images
remain indexed. Invalid names and names without a live primary item or explicit
folder are filtered only in read/response projections and query filtering.

Reading or rebuilding never rewrites sidecars or creates a cleanup commit.
Ordinary content, label, rename, move, gallery-image, and expiry edits round-trip
the raw memberships unchanged. Only an explicit `set_projects` replaces them
with its strictly validated new list. A membership hidden while its target is
temporarily empty or missing reappears when that project has content again,
without needing another rebuild. Primary content/schema validation is unchanged.

## Agent API

Replace additional memberships with the existing organization tool:

```json
{"action":"set_projects","id":"home/reference.md","projects":["garden","house"]}
```

Every name must be an existing Agora project, represented by a live item's main
project or an explicit folder. Secondary references alone do not create projects.
Names follow normal project-name rules. The operation deduplicates names and
excludes the current main project.
An empty array clears extras. Missing IDs, missing project arrays, invalid names,
or nonexistent projects fail without partial changes. The list is limited to 100
names; concurrent mutations use the existing Git publication mutex and rollback.

`read_document`, `get_artifact`, and document entries in browse/search return:

```json
{
  "main_project": "home",
  "projects": [
    {"name":"home","kazi":null},
    {"name":"garden","kazi":{"id":"K13","name":"Garden planning","status":"active","freshness":"fresh"}}
  ],
  "kazi_status": "fresh"
}
```

Browse's top-level project list uses the same `{name, kazi}` objects. Unlinked
projects have `kazi: null`, even when the upstream mapping is healthy.

Both `browse_knowledge` and `search_knowledge` accept `kazi_id: "K13"`. Resolution
uses the current cached mapping, then matches an item's main **or** additional
projects. The existing `project` filter also matches either kind. Combined filters
intersect. Pagination is applied after filtering. Unknown IDs, disabled mapping,
or a mapping that has never loaded yield no matching items with `kazi_status`
explaining availability. Last-good stale mappings remain usable for filtering.

Folder paths are scoped to an item's main project, never its additional projects.
In a scoped project listing, additional members appear flat at that project's
root (request `folder: ""`) or recursive listings (omitted folder), never in a
non-root folder of that project. A same-named folder in another main project
does not match. This also applies when `kazi_id` supplies the project scope; if
both filters are supplied, the explicit `project` owns the folder scope.

Browse/search entries include `membership: "main" | "additional"`, `main_project`,
and `main_folder`. `main_project` and `folder` always retain the real logical
location, even for linked members shown at a selected project's root.
`main_folder` is an alias of
that real folder for display and moves. `membership: "additional"` signals the
flat linked view; it does not change any location fields. Search retains
its existing recursive folder-prefix behavior for main-project members. Linked
members still appear at the scoped root and are excluded from non-root searches.

## Configuration and endpoint dependency

```yaml
kazi:
  base_url: https://kazi.example.test
  token_file: /run/secrets/agora-kazi-token
  refresh_seconds: 300
  timeout_ms: 3000
  web_url: https://kazi.example.test
```

Omit the block to disable integration. If present, `base_url` and `token_file` are
required. `web_url` defaults to `base_url`; URLs must be HTTP(S), without embedded
credentials, query strings, or fragments. Private network addresses are supported.
Refresh intervals are 1–86400 seconds; timeouts are 1–60000 milliseconds.

Mount the token file directly and read-only. Startup rejects missing, empty,
non-regular, symbolic-link, oversized (over 16 KiB), or whitespace-containing
tokens. A trailing newline is allowed. The token is read at startup, kept only in
memory, and is never returned or logged. Credential changes require a separately
authorized service restart.

Agora sends only `GET {base_url}/api/v1/agora-projects` with bearer authorization.
Kazi must supply a JSON array of `{agora_project, kazi_id, name, status}`. Unknown
fields are ignored. Invalid entries or duplicate Agora names/Kazi IDs reject the
entire snapshot rather than partially replacing good data. Responses are bounded
to 4 MiB and 10000 entries; redirects are not followed. Both headers and the full
body share the configured timeout.

The endpoint is supplied by Kazi.
**Provisioning Agora's Kazi credential, mounting it, and enabling the configuration
are separate approval-gated operations.** This PR does not create credentials,
change production configuration, deploy, or restart services.

## Freshness and UI

The process holds an in-memory snapshot. Background refresh and lazy metadata
reads share one in-flight request. A first read may wait up to the bounded timeout;
later reads keep serving last-good data while a refresh runs. Failures back off
until the refresh interval, avoiding an upstream request for every metadata read.

- `disabled`: no Kazi configuration; all project links are null.
- `unavailable`: configured, but no successful snapshot yet.
- `fresh`: the last complete valid snapshot is within its TTL.
- `stale`: the snapshot expired or the latest refresh failed; last-good links
  remain available, with each linked project's `freshness` also set to `stale`.

Library project pages show the linked Kazi ID and name, pointing to
`{web_url}/projects/K13`. Document viewers list main and additional projects,
including their linked Kazi projects. Stale links are labeled, while unavailable
links do not prevent browsing or reading local knowledge. Raw artifact responses
and bundle rendering are unchanged.
