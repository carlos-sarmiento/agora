# Agora

A single Node 24 / TypeScript service that stores files behind stable URLs and
hands agents a shareable link. One process serves three surfaces:

- an **unauthenticated web layer** — dashboard at `/`, artifacts at
  `/{project}/{name}`, galleries at `/{project}/gallery/{name}`, raw bytes via
  `?raw=1`;
- a **bearer-authenticated MCP endpoint** at `POST /mcp` (streamable HTTP,
  stateless, eight tools);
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

Intended exposure is a trusted LAN / Tailscale network: viewing is
unauthenticated; only publishing requires a token.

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
# Edit base_url and agent credentials before starting.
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
| `base_url`                   | yes      | —                         | Public base URL; a trailing slash is stripped. Forms every artifact URL |
| `port`                       | no       | `8700`                    | Listen port                                                             |
| `data_dir`                   | no       | `/data`                   | Root for `artifacts/` (repo), `cache/`, `staging/`                      |
| `content_expiration_enabled` | no       | `false`                   | Opt in to TTL enforcement and automatic deletion of published content   |
| `default_ttl_days`           | no       | `7`                       | TTL used when expiration is enabled and a publish omits `ttl_days`      |
| `max_ttl_days`               | no       | `30`                      | Upper bound for `ttl_days` when expiration is enabled (1..30)           |
| `staging_claim_minutes`      | no       | `30`                      | How long an unclaimed upload handle survives before purge               |
| `max_upload_mb`              | no       | `1024`                    | Cap for `POST /upload` streamed bytes                                   |
| `allowed_extensions`         | no       | the 24-item list below    | Whitelist of file extensions; **replaces** the default (does not merge) |
| `git.remote`                 | no       | `""` (push disabled)      | Backup remote URL (`file://`, `ssh://`, or scp-style); empty ⇒ no push  |
| `git.branch`                 | no       | `master`                  | Branch used everywhere (init, push, rev-list)                           |
| `git.ssh_key_path`           | no       | `/data/config/deploy_key` | SSH key for pushing to `git.remote`                                     |
| `agents`                     | yes      | —                         | ≥ 1 agent; each `{name, token}`, token ≥ 16 chars. `name` = identity    |

Default `allowed_extensions`: `md txt html css js json csv png jpg jpeg gif webp
svg mp4 webm mp3 wav pdf zip ico woff woff2`.

Minimal config:

```yaml
base_url: http://localhost:8700
agents:
  - name: example-agent
    token: replace-with-a-long-random-token
```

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
`description` is required on first publish. `kind: "bundle"` unpacks an uploaded
zip into a static site served at the artifact URL.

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

## Development

```bash
npm test         # vitest suite
npm run typecheck # tsc --noEmit (src + tests)
npm run build     # tsc -> dist/
```
