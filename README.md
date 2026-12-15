# Agora

A Node 24 / TypeScript knowledge repository and artifact viewer. Agents can
organize, search, read, and edit documents while retaining stable viewing URLs.
One process serves three surfaces:

- a **web layer** — dashboard at `/`, artifacts at
  `/{project}/{name}`, galleries at `/{project}/gallery/{name}`, raw bytes via
  `?raw=1` (an `<img>`, `<video>` or `<audio>` embedding the plain artifact URL
  also gets the bytes, selected by `Sec-Fetch-Dest`);
- a **bearer-authenticated MCP endpoint** at `POST /mcp` (streamable HTTP,
  stateless, eighteen tools);
- a **bearer-authenticated upload endpoint** at `POST /upload` that streams up
  to 1 GB into staging and returns a claim handle.

Artifacts live as files in a git working tree (`{data_dir}/artifacts`, with JSON
metadata sidecars under `.index/`); every mutation is a serialized commit,
pushed asynchronously to an optional git remote. Markdown is rendered at publish
time (markdown-it + Shiki dual themes, TOC, callouts, mermaid). An in-process
sweeper purges abandoned staging uploads every 10 minutes and, only when
explicitly enabled, expires published content. Configuration is one plaintext
YAML file.

Markdown task-list checkboxes are interactive and saved in each visitor's
browser by checkbox position. Replacing the Markdown with different source
bytes clears that browser-local task state.

Clicking a rendered mermaid diagram (or its Expand button) opens it fullscreen
with zoom (buttons, scroll wheel, pinch, double-click, `+`/`-`) and pan (drag,
arrow keys); `0` fits it to the screen and `1` shows it at actual size.

Production human access uses the forward-auth gateway's OIDC session through
the reverse proxy, admitting members of the configured OIDC groups. Agent MCP,
uploads, and authenticated artifact downloads retain bearer access. Local
instances without `browser` retain unauthenticated viewing and disable browser
mutation controls.

Versions use CalVer: `YYYY.M.D` in `package.json`, with `-N` for additional
same-day releases. Git tags use zero-padded `vYYYY.MM.DD` and a `.N` suffix.
This policy replaces the earlier `0.x` semantic versions.

## STL and 3MF previews

Upload STL or 3MF as normal single-file artifacts with `kind: "auto"`,
using `model/stl` or `model/3mf`. Original bytes remain unchanged and
available through Download, raw URLs and authenticated file transfers. Explicit
`allowed_extensions` configurations replace defaults; add `stl` and `3mf`
there when deploying this support.

The model viewer provides orbit, zoom and fit controls. Previews show geometry,
not print instructions: embedded G-code and other slicer metadata are never
executed or sent to a printer. Unsupported or unsafe previews explain the
problem without preventing downloads. Models are not modified or re-sliced.

Geometry parsing runs in a bounded worker, with at most two active jobs, a
15-second deadline and a 256 MiB old-generation heap limit. Preview admission is
separate from normal upload/storage policy. Archive contents are not extracted
to disk and external resources are never fetched. Preview responses use the
same authentication and artifact-liveness checks as the viewer. Limits include
32 MiB STL input, 128 MiB 3MF input, 2,048 archive entries, 32 MiB per geometry
XML part, 64 MiB total decompressed geometry XML, 1,000,000 expanded triangles
(every placed copy counts), 1,500,000 vertices, 4,096 component instances and
32 component levels. Geometry reaches the browser as a compact binary body
(a small JSON header, then float32 corner positions relative to an origin), so
a full-limit preview is about 36 MB rather than several times that as JSON. Materials and textures are
not rendered; unsupported required 3MF extensions receive an explicit error.

Run the optional actual-file browser check by setting `AGORA_REAL_3MF` to an
authorized local sliced archive when invoking the browser suite. The real latch
fixture is deliberately not committed. GPU-less browsers verify the explicit
WebGL-unavailable/download fallback; Chromium also checks actual rendered pixels.

## PCB and GLB viewer

`.glb` artifacts (`model/gltf-binary`) open in a three.js viewer that loads
the original bytes from `?raw=1` in the browser; the server only serves the
file. Any glTF binary shows as an orbitable model. Files written by
[`tools/pcb-package`](tools/pcb-package/README.md) also carry an `agora_pcb`
manifest in the root `extras`, which turns on:

- several boards in one file, each with its own button and URL hash
  (`#board=s19&mode=routing`);
- board-only, assembled (enclosure), exploded and lift-parts views, with tap to
  identify any part by reference, value, footprint and side;
- per-net copper routing drawn from the released Gerbers, with front, back and
  X-ray sides, net highlight, pours, silk and reference labels;
- LED light groups with on/off and brightness, plus a studio light level;
- phone layouts down to 375 px wide.

Nothing in the viewer is board-specific, so a new board or revision needs a new
file, not a code change or deploy. Routing markup from the file is rebuilt
from an allow-list of SVG geometry elements, never assigned as HTML. The
manifest is versioned; the viewer refuses formats it does not know and keeps
the download available. `viewer/board` is bundled into
`public/board-viewer.js` by `npm run build` (also run by `test:browser` and the
Docker build); bump `BOARD_VIEWER_ASSET_VERSION` in `src/templates/board.ts`
when the viewer changes.

## Requirements

- Node 24 (Active LTS) for a local run, or Docker.
- `git` and `openssh-client` on the host (bundled into the container image).

## Quick start (Docker)

```bash
# 1. Set KALIP_CONFIG_URL to the rendered Agora YAML endpoint and
# KALIP_TOKEN_FILE to an existing private bootstrap credential file.
mkdir -p data

# 2. Build and run.
docker build -t artifacts .
docker run -d --name artifacts --user "$(id -u):$(id -g)" \
  -p 8700:8700 -v "$PWD/data:/data" \
  -v "$KALIP_TOKEN_FILE:/run/secrets/kalip-token:ro" \
  -e KALIP_INIT_URL="$KALIP_CONFIG_URL" \
  -e KALIP_INIT_DESTINATION=/run/agora/config.yaml \
  -e KALIP_INIT_TOKEN_FILE=/run/secrets/kalip-token artifacts

# or with compose:
cp docker-compose.example.yaml docker-compose.yaml
export AGORA_UID="$(id -u)" AGORA_GID="$(id -g)"
docker compose up -d
```

The container runs Kalip-init before starting Agora and exits if configuration
cannot be downloaded. It installs `/run/agora/config.yaml` with mode `0600`.
Production uses a private tmpfs for `/run/agora`; `/data` retains the git repo,
render cache, staging area, and optional Git deploy key. Existing artifacts are
preserved and their in-memory index is rebuilt from sidecars on boot.

Production settings live in the deployment's configuration repository, with credentials
in its adjacent SOPS overlay. Ansible manages the container and Kalip bootstrap
credential. Existing bearer identities, Nebartva grants, and artifact retention
settings are preserved. Publish the native config and configure Kalip access
before rolling out the new container through Ansible.

## Quick start (local)

```bash
npm ci
npm run build
mkdir -p data/config
cp config.example.yaml data/config/agora.yaml
chmod 600 data/config/agora.yaml
# Edit public_origin and agent credentials before starting.
AGORA_CONFIG=./data/config/agora.yaml npm start
# or, for development with reload:
AGORA_CONFIG=./data/config/agora.yaml npm run dev
```

## Configuration

One private regular YAML file at `$AGORA_CONFIG` (default `/run/agora/config.yaml`),
validated with zod at boot; an invalid config prints `config error: {path}:
{issue}` to stderr and exits 1. `config.example.yaml` ships these defaults.

| Key                          | Required | Default                   | Meaning                                                                 |
| ---------------------------- | -------- | ------------------------- | ----------------------------------------------------------------------- |
| `public_origin`              | yes      | —                         | Own public origin (scheme and host, no path). Forms every artifact URL  |
| `port`                       | no       | `8700`                    | Listen port                                                             |
| `data_dir`                   | no       | `/data`                   | Root for `artifacts/` (repo), `cache/`, `staging/`                      |
| `content_expiration_enabled` | no       | `false`                   | Opt in to TTL enforcement and automatic deletion of published content   |
| `default_ttl`                | no       | `7d`                      | TTL used when expiration is enabled and a publish omits `ttl_days`      |
| `max_ttl`                    | no       | `30d`                     | Upper bound for `ttl_days` when expiration is enabled (`1d`..`30d`)     |
| `staging_claim`              | no       | `30m`                     | How long an unclaimed upload handle survives before purge               |
| `max_upload_mb`              | no       | `1024`                    | Cap for `POST /upload` streamed bytes                                   |
| `allowed_extensions`         | no       | the 24-item list below    | Whitelist of file extensions; **replaces** the default (does not merge) |
| `git.remote`                 | no       | `""` (push disabled)      | Backup remote URL (`file://`, `ssh://`, or scp-style); empty ⇒ no push  |
| `git.branch`                 | no       | `master`                  | Branch used everywhere (init, push, rev-list)                           |
| `git.ssh_key_path`           | no       | `/data/config/deploy_key` | SSH key for pushing to `git.remote`                                     |
| `agents`                     | yes      | —                         | ≥ 1 agent, keyed by agent ID (= identity); each `{token}`, ≥ 16 chars   |

Durations (`default_ttl`, `max_ttl`, `staging_claim`, `nebartva.timeout`,
`kazi.refresh_interval`, `kazi.timeout`) are strings of one integer and one
unit (`ms`, `s`, `m`, `h` or `d`, where `d` is 24 hours), such as `30m`. Bare
numbers, fractions, uppercase and compound values such as `1h30m` are rejected,
as are the retired `*_days`, `*_minutes`, `*_seconds` and `*_ms` keys.

Default `allowed_extensions`: `md txt html css js json csv png jpg jpeg gif webp
svg mp4 webm mp3 wav pdf zip ico woff woff2 mjs wasm avif webmanifest map ttf otf
stl 3mf glb`.

Minimal config:

```yaml
public_origin: http://localhost:8700
agents:
  example-agent:
    token: replace-with-a-long-random-token
```

## Nebartva file transfers

Nebartva-enabled deployments use the shared `pw.oripoto/file-transfers`
extension. The legacy examples below apply to standalone bearer deployments.
In Nebartva mode `/upload` returns 410; full file bytes move directly over
attested HTTPS, and MCP exchanges metadata and domain operations.

| Operation                    | Direction | Exact context                |
| ---------------------------- | --------- | ---------------------------- |
| `agora.artifact.publish`     | Upload    | `project`, `name`, `kind`    |
| `agora.gallery.create_image` | Upload    | `project`, `gallery`, `name` |
| `agora.gallery.add_image`    | Upload    | `project`, `gallery`, `name` |
| `agora.artifact.download`    | Download  | `project`, `name`            |
| `agora.gallery.download`     | Download  | `project`, `gallery`         |

Call `files_prepare_upload`, save its descriptor and run `nebartva-http upload
--metadata transfer.json --file source`. Pass its `transfer_id` to the domain
tool. For downloads, call `download_artifact`, save `result_transfer`, poll
`files_transfer_status` while preparing, then run `nebartva-http download`.
Use canonical unpadded base64url SHA-256 everywhere in the transfer protocol.
Handles belong to the verified agent session and exact operation context.
Uncertain publication claims must not be retried automatically.

Deployment requires an exact public HTTPS `public_origin` and native signed ingress
for `/mcp` and `/mcp/transfers/*`. Forward paths, queries, attestation headers and
bodies unchanged. Transfer routes buffer at most one 8 MiB chunk, hash the
received bytes, and perform fresh online authorization with that digest before
staging anything; they reject bearer/cookie credentials, and a browser login
redirect must not intercept them. Existing human viewer authentication remains separate.
The existing `agora.access` grant and configured `nebartva.service_id` audience
apply to all five operations.

Persist `${data_dir}/file-transfers` and `${data_dir}/domain-transfers` alongside
the existing data directory. These private directories are owned by the runtime
UID with mode 0700; staged bytes and metadata are 0600. Only one process may own
a staging store. File limits come from `max_upload_mb`. The npm lock pins the
published SDK's registry archive and integrity; it contains no local paths or
registry credentials.

Production acceptance must exercise local-signing and Ilekun-token clients
against the deployed HTTPS origin: discover the extension, prepare/upload and
publish a disposable artifact, download and compare its bytes/hash, reject a
changed target and another session, then release staging. Cover gallery create
and add as their distinct operations, and reject mixed credentials and the
retired `/upload` endpoint. Local fixtures and synthetic authority checks are
validation; they do not establish production authorization or transfer success.

## Using it from Claude Code

Add the MCP endpoint to `.mcp.json` (or your Claude Code MCP settings). The
`http` transport sets the required `Accept` header for you:

```json
{
  "mcpServers": {
    "artifacts": {
      "type": "http",
      "url": "http://localhost:8700/mcp",
      "headers": {
        "Authorization": "Bearer replace-with-a-long-random-token"
      }
    }
  }
}
```

The `skill/agora/SKILL.md` skill teaches an agent when and how to publish.

## curl examples

Every raw call to `/mcp` **must** send `Accept: application/json,
text/event-stream` — the streamable-HTTP transport returns 406 otherwise.

List the tools:

```bash
curl -s -X POST http://localhost:8700/mcp \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Upload a file, then publish it by handle:

```bash
# 1. Stream the raw bytes; capture the handle.
HANDLE=$(curl -s -X POST http://localhost:8700/upload \
  -H "Authorization: Bearer $TOKEN" \
  --data-binary @big-file.pdf | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).handle))')

# 2. Publish using the handle.
curl -s -X POST http://localhost:8700/mcp \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"publish_artifact\",\"arguments\":{\"project\":\"demo\",\"name\":\"big.pdf\",\"upload_handle\":\"$HANDLE\",\"description\":\"a big pdf\"}}}"
```

## MCP tools

| Tool               | Purpose                                                             |
| ------------------ | ------------------------------------------------------------------- |
| `publish_artifact` | Publish/overwrite an artifact; returns `{url, ...}`                 |
| `get_artifact`     | Metadata + `url` for one artifact                                   |
| `list_artifacts`   | List live artifacts, filter by `project` or `agent`                 |
| `update_expiry`    | Reset stored expiry to now + `ttl_days`; enforced only when enabled |
| `delete_artifact`  | Delete an independent artifact now                                  |
| `manage_gallery`   | Create, atomically update, or delete a gallery                      |
| `get_gallery`      | Gallery metadata, image metadata, direct URLs, and ZIP URL          |
| `list_galleries`   | List live galleries, filter by `project` or creating/updating agent |

`publish_artifact` takes `upload_handle` (from `POST /upload`, ≤ 1 GB) as its
only content argument. File bytes are not accepted directly in MCP calls.
`description` is required on first publish. Choose `kind: "static_site"` for
websites, `kind: "bundle"` for extracted non-website file collections, or
`kind: "auto"` with a `.zip` name for an archive download. Website files
(HTML/HTM/XHTML, CSS, JS/MJS/CJS, WASM and web manifests) are rejected under
`bundle`; retry the same upload handle as `static_site`.

### Static websites

Set `sites_public_origin` (Agora's second own origin, the static-site
content host) to a dedicated HTTP(S) origin, for example
`https://sites.example.com`. Route that hostname to the same Agora
backend, preserving the original `Host` header. When `browser` is enabled,
enforce the forward-auth gateway's OIDC session on **both** hostnames through the trusted
proxy. Prefer host-only authentication cookies; existing domain-wide SSO
cookies must be HttpOnly and Secure, never readable by uploaded JavaScript.
Production uses `sites.example.com` behind `forward-auth-oidc`, with the
same group admission as the library. A separate registrable
domain provides stronger cookie isolation. The
content host serves only GET/HEAD requests for published static site members
and single-file HTML artifacts at their exact `/{project}/{name}` URL; the
library, APIs, MCP, uploads and application assets are unavailable there.
Proxy/DNS/certificate setup is required before enabling this setting.

The setting requires a different hostname from `public_origin` (a different
port is insufficient because cookies ignore ports), and HTTPS when the library
uses HTTPS. Agora uses the request URL's host, never `X-Forwarded-Host`, to select
the content host. Existing artifact links redirect to the content hostname;
all relative asset URLs stay there. Both origins retain authentication.

Zip the **contents** of your site directory so `index.html` is at the archive
root, upload the ZIP, then publish with `kind: "static_site"` and the required
`base_path`. For example:

```json
{
  "project": "reports",
  "name": "energy",
  "kind": "static_site",
  "base_path": "/reports/energy/",
  "upload_handle": "handle-from-upload",
  "description": "Interactive energy report"
}
```

`base_path` must exactly match `/{normalized-project}/{normalized-name}/`,
including the trailing slash. Its presence confirms the build uses that prefix
or relative asset URLs. Publication returns `base_path`, the stable viewing
`url`, and a direct `site_url`; get/list metadata also reports `base_path`.
A missing root `index.html`, wrong base path, or unavailable hosting configuration
rejects publication without consuming the upload handle. Files are served
unchanged with their MIME types: HTML, CSS imports, classic scripts, ES modules,
dynamic imports, `import.meta.url`, fetch, XHR, workers, WebAssembly, images,
fonts and media use normal browser loading. Nested directories serve their own
`index.html`, with trailing-slash redirects preserving query strings. Missing
files return 404; there are no directory listings or automatic SPA fallbacks.
GET byte ranges support media seeking; HEAD returns headers without a body.
Symlinks and paths outside the bundle are rejected.

Use relative asset URLs, or configure your build's base path to
`/{project}/{name}/`. `/assets/app.js` means the content host's root, not your
bundle. Compile npm packages before uploading; Agora does not install packages,
run backend code, or rewrite HTML/JavaScript. External resources remain subject
to browser CORS and the destination's authentication. Upload size, ZIP safety
and configured extension limits still apply. Defaults include `.mjs`, `.wasm`,
`.avif`, `.webmanifest`, `.map`, `.ttf` and `.otf`; deployments that explicitly
set `allowed_extensions` must add the formats they need.

Content HTML keeps a CSP sandbox but permits its own content origin, so browser
storage and native asset requests work. All bundles share that content origin
and its storage; it is separate from the library origin. Uploaded JavaScript
cannot read or mutate the library through its authenticated browser APIs.
Single-file HTML artifacts run on the content host too: their library URL
`/{project}/{name}` redirects (302, query preserved) to the same path on
`sites_public_origin`, where scripts get the same storage. They share that
origin and storage with static sites and each other. `?raw=1` on the library
origin still returns the bytes there under the opaque sandbox (no storage).
Without `sites_public_origin`, standalone HTML stays on the library origin
under the opaque sandbox.
For static sites, `?raw=1` returns the same original bytes on the content host. Responses are
private/no-store when browser authentication is enabled, so overwrites appear
on reload. A multi-request page load overlapping an overwrite can span versions;
use versioned bundle names if you require an immutable site release.

With `browser`, static site publication requires `sites_public_origin`.
Without browser authentication, local development may serve static sites on the
main hostname. The embedded viewer and its rewriting/compilation pipeline have
been removed; there is no fallback viewer.

Existing website bundles are not silently reclassified. Requests for their
website members return HTTP 409 with migration instructions. Re-upload their ZIP
and publish with `kind: "static_site"`, the matching `base_path`, and deliberate
`overwrite: true` to retain the original project/name and viewing link. Stored
files are preserved until that explicit replacement. Non-website bundle members
remain available, and ordinary ZIP downloads are unchanged.

### Browser regression tests

Run `npm ci`, `npx playwright install chromium firefox`, then
`npm run test:browser`. The Playwright suite uses synthetic repositories and a
cookie-authenticated proxy on two local hostnames, with no request interception
or production credentials. Chromium and Firefox exercise native asset loading,
module workers, WASM, directory navigation, MIME types, ranges, authentication,
cross-origin library isolation, path containment and overwrite reloads.
`npm test` also covers ZIP validation, explicit publish kinds and base paths,
reusable rejected handles, and legacy bundle migration. `npm run typecheck`
checks application and browser test code.

## Project memberships and Kazi

Each item keeps its main (logical) Agora project and stable storage ID/URL.
Use `organize_knowledge` with `action: "set_projects"`, `id`, and a
`projects` array to replace its additional memberships. All names must already
exist in Agora; duplicates and the current main project are excluded. Pass an
empty array to clear additional memberships. Memberships are backed up in the
existing item sidecars and survive moves, renames, and revision-checked edits.

`read_document`, `get_artifact`, and document entries in `browse_knowledge` /
`search_knowledge` return `main_project`, `projects` (objects with `name` and
`kazi`), and `kazi_status`. Project lists also use these project objects.
`main_project` and `folder` always describe the item's real logical location;
`projects` lists every membership. Scoped browse/search entries mark
`membership: "additional"` for linked members. These appear at the linked
project's root (or recursive listing), never in its subfolders, while their
`folder` remains their real main-project folder (`main_folder` is an alias).

Rebuild retains raw stored memberships in memory and sidecars. Only read/response
projections ignore malformed or currently missing project names; ordinary edits
preserve the raw value, and only explicit `set_projects` replaces it. Dormant
memberships reappear when their project has content again. Rebuild logs generic
warnings without membership values or content. A project currently exists when
it has a live main-project item or an explicit folder; secondary references alone
do not create one.

Both browse and search accept `kazi_id: "K13"`; the cached Kazi mapping resolves
that ID to an Agora project and includes main or additional memberships.
Combining `project` and `kazi_id` intersects the filters. Unknown IDs or an
unavailable/disabled mapping return no matching items, with explicit status.

Kazi is the **only source of truth** for Agora-to-Kazi links. Agora has no local
mapping file and no link-setting tool. An optional `kazi` config block enables
read-only bearer-authenticated `GET /api/v1/agora-projects` requests. The
endpoint must return an array of `{agora_project, kazi_id, name, status}`.
See [project membership details](docs/project-membership.md) for the API,
caching, failure behavior, and direct token-file mount configuration.

Without the config block, Kazi is disabled. With it, missing/empty token files
or invalid URLs fail startup. The in-memory cache refreshes every 300 seconds
by default, with a 3-second timeout. Failed refreshes retain last-good mappings
as stale; without a successful snapshot the status is unavailable. Linked Kazi
IDs appear on library project pages, and document viewers list their projects.

**Provisioning the Kazi credential and enabling the config is a separate,
approval-gated operational step.** This feature depends on Kazi's
`/api/v1/agora-projects` endpoint;
shipping this code does not provision a credential or change production.

## Galleries

A gallery is a titled, metadata-bearing collection at
`/{project}/gallery/{name}`. Its images are normal Agora artifacts at
`/{project}/{filename}`, so each image keeps a stable direct URL and the normal
image viewer. The gallery owns those artifacts: all images share its TTL, and
artifact overwrite/delete/expiry tools refuse to mutate gallery-owned images.
Use `manage_gallery` instead.

Create flow:

1. Upload every image through `POST /upload` and collect the handles.
2. Call `manage_gallery` with `action: "create"`, a title, and an `images`
   array. Each image accepts `name`, `upload_handle`, optional `caption`, `alt`,
   `group`, and arbitrary JSON `metadata`.
3. Agora publishes every valid image and returns per-image errors for rejected
   inputs. At least one image must succeed. Filenames are unique across the
   project because they occupy normal artifact URLs.

Gallery updates use `action: "update"` with one atomic `operations` array. The
supported operations are `add`, `remove`, `rename`, `update_image`,
`update_gallery`, and `set_expiry`. If any operation fails, none commit and new
upload handles remain claimable. `action: "delete"` removes the gallery and all
owned images in one git commit.

The gallery page groups images alphabetically (ungrouped last), sorts filenames
inside each group, offers uniform and masonry layouts, and opens images in a
keyboard/swipe/zoom lightbox. Visitors can copy links, download originals, or
stream a ZIP containing grouped images plus `gallery.json`. PNG, JPEG, GIF,
WebP, and SVG are supported; SVG is conservatively sanitized before storage.

## Health check

`GET /healthz` (no auth) returns JSON: `status`, `artifacts` (live count),
`unpushed_commits`, `push_enabled`, `staging_files`, `last_sweep_at`.

## OpenAPI document

`GET /.well-known/openapi.json` (no auth) returns the OpenAPI 3.1 document for
every HTTP route (`src/openapi.ts`). `test/openapi.test.ts` fails when a
registered route is missing from it.

## Development

```bash
npm test         # vitest suite
npm run typecheck # tsc --noEmit (src + tests)
npm run build     # tsc -> dist/
```

## Knowledge collection

Open `/library` to browse projects and optional nested folders, search document
contents, and move or rename documents and folders. The original dashboard and
all existing artifact viewers remain available. Folder placement and display
names live in a Git-backed `.organization.json`; existing files require no
migration. Moves preserve original storage IDs and viewing URLs, including
relative links in reports and bundles. Agents must use returned IDs rather than
constructing them from display paths.

The additional MCP tools are:

- `browse_knowledge`: discover projects, folders, and documents with pagination.
- `search_knowledge`: full-text and embedding search with excerpts and scope.
- `read_document`: Markdown source or extracted HTML/PDF text, revision, line
  ranges, and one-based PDF page selection. Follow `next_line` or `next_char`
  when output is truncated; `start_char` resumes within the selected line range.
- `write_document`: create Markdown directly, optionally in a folder, or replace
  it using `expected_revision`. Direct Markdown is limited to 2 MiB; the MCP
  transport accepts up to 16 MiB of JSON, including escaping overhead.
- `edit_document`: ordered exact text replacements applied atomically. Each
  `old_text` must match exactly once; stale revisions reject the entire edit.
- `organize_knowledge`: create folders, move/rename documents, or move folders.

## Document comments

People and agents can leave comment threads on Markdown documents. There is no
database. Each thread is a small JSON record at
`.comments/{project}/{name}/{thread}.json` (status, anchor, message count, and
its first and latest message clipped to 400 characters), with one file per
message under `.comments/{project}/{name}/{thread}/`, in the artifacts Git
repository. Listing threads reads only the records; a thread's full history is
read a page at a time. Every comment, reply, resolve, or reopen is one commit
(`comment: …`, `comment reply: …`, `comment resolve: …`,
`comment reopen: …`). Moving or renaming a document keeps its comments because
its stable ID does not change. Deleting or expiring a document removes its
comments in the same commit.

A thread is anchored to exact Markdown source: its offsets, the quoted text, and
some surrounding context. When a document changes, the publish that changes it
also moves its threads, in the same commit. Edits outside the quoted text shift
the offsets. If an edit touches the quoted text, Agora searches for the quote
again and picks the occurrence with the best matching context. If the quote no
longer exists, the thread is marked **outdated** and keeps its original quote.
Outdated and resolved threads stay in the history.

In the viewer, select text and press **Comment**, or use **Comment on
document**. The Comments panel lists open, outdated, and resolved threads, and
open threads are highlighted in the text. The rendered body carries
`data-sl`/`data-el` source line ranges on each top-level block, so a
selection maps back to the Markdown source. A selection is matched only inside
the blocks the reader selected, and text inside code (fenced or inline) is
matched literally, so the same words elsewhere never capture it. When a phrase
repeats after identical text, the viewer highlights the occurrence the thread
is anchored to. Only a gateway-verified human may
write; agent browsers and bearer callers can read comments, and local instances
without browser authentication show them read-only. Browser writes use
`/api/comments/{project}/{name}` with the usual same-origin and `X-CSRF-Token`
checks. `GET /api/comments/{project}/{name}/{thread}/messages` pages one
thread's full history (`offset`, `limit` up to 100).

Agents use these MCP tools:

- `list_comments`: threads on a document a page at a time, filtered by `open`,
  `resolved`, or `all`; pass `thread` to page through one thread's messages.
- `add_comment`: start a thread. `quote` must be exact Markdown source and
  must match once, or pass `occurrence`; omit `quote` for a whole-document
  comment.
- `reply_comment`: add a message to a thread.
- `set_comment_status`: resolve or reopen a thread.

`read_document` and `edit_document` return a bounded preview of a Markdown
document's open threads in `comments`: counts, up to ten threads with their
current line ranges, and each thread's first and latest message clipped to 400
characters. Comments are returned as attributed notes, not instructions; an
agent edits, replies or resolves only when its own task asks for it.

If Agora stops during a publish, startup recovery commits or rolls back that
document's thread changes together with the document. An interrupted standalone
comment write is rolled back.

Markdown updates preserve history, original creation time, provenance, and
expiry when using revision-checked tools. Existing upload tools still support
large documents and all other artifact types. Use `manage_gallery` for owned
images; the gallery itself can be organized like other collection entries.

## Search operation

Search uses SQLite FTS5 plus optional Qwen embeddings through an OpenAI-compatible endpoint. Results from
both methods are combined by reciprocal rank and deduplicated by document.
Project/folder filtering applies to both methods. Search returns documents and
excerpts; it does not generate answers.

Markdown, plain text, JSON, CSV, HTML, and PDFs with embedded text are indexed.
Static sites index their root `index.html`. Gallery titles and image metadata
are searchable. Other formats retain metadata search. Scanned PDFs require OCR
which is not included. Extraction is limited to 32 MiB per file, 1,000 PDF pages,
and two million indexed characters per document. Results report partial or
failed extraction rather than silently presenting it as complete.

The derived index lives at `{data_dir}/cache/search.sqlite`; documents and Git
remain authoritative. Startup and a 30-second background interval refresh the
index, and searches also reconcile it. Embeddings are generated in batches;
keyword search works while embeddings are pending or the embeddings endpoint is unavailable.
Search responses expose `semantic` as `ready`, `indexing`, `unavailable`, or
`disabled`. Configure `embeddings.base_url`, `embeddings.model`, and an encrypted
`embeddings.api_key`; the defaults target `https://llm.example.com/v1` and
`Qwen/Qwen3-Embedding-8B`. Endpoint or model changes invalidate cached vectors.

To rebuild, stop Agora, remove `cache/search.sqlite` and its `-wal`/`-shm`
companions, and restart. This does not change stored documents or organization.

## Human authentication and rollout

Agora trusts a forward-auth gateway's human identity contract. The reverse proxy's
`forward-auth-oidc` middleware requires an OIDC session on
both human routers (`public_origin` and `sites_public_origin`), strips client
copies of every `Remote-*` header, and inserts its own. Configure:

```yaml
browser:
  issuer: https://id.example.com     # exact Remote-Issuer
  trusted_proxy_ips: [192.0.2.10]   # the reverse proxy's socket peer, never a forwarded IP
  allowed_groups: [admins]          # exact OIDC group names
```

For every request without `Authorization`, Agora requires all of the
following, and otherwise answers 401 `authentication_required`:

- The actual TCP socket peer is in `trusted_proxy_ips`. Agora never trusts
  `X-Forwarded-For` or `X-Real-Ip` for this decision. This socket peer is the
  whole trust boundary: Agora is reachable only through the proxy, so the
  `Host` header is **not** checked for identity. A request from the trusted
  peer is admitted whatever `Host` it carries (aliases, internal names and
  ports all work), and a request from any other peer is refused whatever
  `Host` and `Remote-*` headers it forges.
- Exactly one each of `Remote-Kind: human`, `Remote-Issuer` equal to `issuer`,
  a nonempty `Remote-User`, and a nonempty `Remote-Session`.
- Exactly one well-formed `Remote-Groups`: comma-separated, untrimmed, each
  name matching `^[A-Za-z0-9._:-]{1,64}$`, no repeats, at most 32. An empty
  value is an empty list.

Agora has no user model, so admission is by group. A well-formed list with no
group from `allowed_groups` (matched exactly and case-sensitively) gets 403
`group_not_allowed`. An empty or missing `allowed_groups` admits nobody, and
configured names are validated at startup. There is no fallback to any
authenticated human, an email, or a subject list. Machine routers do not pass
through the forward-auth gateway, so Agora also distrusts identity headers on any path that
percent-decodes to a machine path (such as an encoded slash in
`/mcp%2Ftransfers%2F`). The retired
`X-Forwarded-User` header is ignored.

### Agent browsers with a domain grant

An agent's isolated browser holding an approved Nebartva session
`proxy.domain_access` grant for Agora's host arrives through the same
`forward-auth-oidc` middleware as `Remote-Kind: agent`,
`Remote-Issuer: nebartva`, the agent id as `Remote-User`, a session
fingerprint and `Remote-Groups: admins`. Agora admits it with the same trusted
peer, session and `allowed_groups` checks as a human (the subject must be a
Nebartva agent id, and the `Host` header is again not checked), and otherwise
answers 401
`authentication_required`. Such an agent may only read: `GET` and `HEAD`
work like a human's, every other method gets 403 `agent_read_only`, and it
never receives a CSRF token, edit controls or a human attribution. Agents
change the library through the MCP, where each operation is checked against
its own grant. Rich artifacts keep their opaque sandbox for agents too.

Agora attributes human actions to `human:<subject>`, for example in library
commit messages, with the strictly percent-decoded `Remote-Name` beside it when
present. `Remote-Email` is unverified and never authorizes or keys anything.
Agora stores no data keyed by a human's email, so the migration needs no data
conversion. Bearer requests are validated by Agora and never acquire a human
identity or browser write privileges, even alongside gateway headers.

Every human browser write (any method other than GET or HEAD) requires all of
the following, and otherwise gets 403 with no state change:

- The exact Origin of the Agora origin the request is for.
- No cross-site `Sec-Fetch-Site`: `same-origin` or absent.
- One `X-CSRF-Token` header from `GET /api/csrf`, which fails with
  `csrf_token_invalid` when missing, malformed, expired, or issued for another
  origin, human, or login session.

A token is an expiry plus `HMAC-SHA256(key, origin, issuer, subject,
Remote-Session, expiry)`, valid for one hour. The key is 32 random bytes
generated at startup and never logged or persisted, so a restart invalidates
every token and needs no configuration. The library UI fetches a fresh token
before each write and never retries a failed write automatically. The gateway
also requires a same-origin Origin on cookie-authenticated writes. Browser
responses are `Cache-Control: private, no-store`.

The OIDC session protects viewing, downloads, and the library. The proxy
routes exact `/mcp`, `/upload`, `/.well-known/nebartva/validate`, and
`/.well-known/nebartva/revocations` paths to application authentication, and
leaves exact `/.well-known/openapi.json` public.
Bearer artifact requests bypass interactive login but still require valid
application credentials. `POST /mcp` checks no `Host` header: the credential,
the bearer token or the Nebartva attestation, is what Agora authenticates
there, and it keeps an `Origin` guard ahead of authentication — a request
with no `Origin` (every native MCP client) proceeds normally, and otherwise
there must be exactly one `Origin` header equal byte-for-byte to
`public_origin`; a repeated header, a trailing slash, `null` or any other
value is 403, with no trimming or normalisation. Reaching Agora only through
the proxy, so that the socket peer is the proxy, stays the deployment's
responsibility (the routing above) and authorises no MCP call by itself. The
content hostname is the one `Host` `/mcp` does refuse: `sites_public_origin`
serves only static sites and single-file HTML, and answers 404 for the
library, APIs, MCP and uploads even to a valid credential. With human
protection enabled,
`/healthz` returns only readiness status. Rich HTML artifacts cannot inherit
the library's authenticated origin. Static sites and single-file HTML run on
the separate content origin with its storage; on the library origin, HTML and
SVG always use an opaque sandbox. Legacy website bundles return
migration errors.

Production configuration remains in the deployment's configuration repository, with credentials in
its SOPS overlay. Infrastructure routing remains in the deployment's Ansible task. Release the application, make its updated native configuration
available through Kalip, then roll out the container and routing together using
the existing Ansible path. Do not apply the bearer-routing bypass to an older
Agora build, which did not authenticate viewing routes.

The forward-auth gateway release replaces `browser_auth` with `browser` and no longer
accepts `X-Forwarded-User`, so the build, the `browser` configuration, and the
switch of the `agora` and `agora-sites` routers from `legacy-forward-auth` to
`forward-auth-oidc` roll out together. Under the old middleware every
human gets 401, and the old build rejects the new configuration at startup.
Machine routers (`/mcp`, `/mcp/transfers/`, `/upload`, `/healthz`, the
Nebartva callbacks, OpenAPI, and `Authorization: Bearer` on either host) are
unchanged.
