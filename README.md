# Artifacts

A single Node 24 / TypeScript service that stores files behind stable URLs and
hands agents a shareable link. One process serves three surfaces:

- an **unauthenticated web layer** — dashboard at `/`, artifacts at
  `/{project}/{name}`, raw bytes via `?raw=1`;
- a **bearer-authenticated MCP endpoint** at `POST /mcp` (streamable HTTP,
  stateless, five tools);
- a **bearer-authenticated upload endpoint** at `POST /upload` that streams up
  to 1 GB into staging and returns a claim handle.

Artifacts live as files in a git working tree (`{data_dir}/artifacts`, with JSON
metadata sidecars under `.index/`); every mutation is a serialized commit,
pushed asynchronously to an optional git remote. Markdown is rendered at publish
time (markdown-it + Shiki dual themes, TOC, callouts, mermaid). An in-process
sweeper expires artifacts every 10 minutes. Configuration is one plaintext YAML
file.

Intended exposure is a trusted LAN / Tailscale network: viewing is
unauthenticated; only publishing requires a token.

## Requirements

- Node 24 (Active LTS) for a local run, or Docker.
- `git` and `openssh-client` on the host (bundled into the container image).

## Quick start (Docker)

```bash
# 1. Prepare a data volume with your config.
mkdir -p data/config
cp config.example.yaml data/config/artifacts.yaml
# edit data/config/artifacts.yaml: set base_url and a real agent token (>= 16 chars)

# 2. Build and run.
docker build -t artifacts .
docker run -d --name artifacts -p 8700:8700 -v "$PWD/data:/data" artifacts

# or with compose:
cp docker-compose.example.yaml docker-compose.yaml
docker compose up -d
```

The container reads its config from `/data/config/artifacts.yaml` by default
(`$ARTIFACTS_CONFIG` overrides the path). The `/data` volume holds the git repo,
render cache, staging area, and config, so a `docker restart` never loses
artifacts — the in-memory index is rebuilt from the sidecars on boot.

## Quick start (local)

```bash
npm ci
npm run build
ARTIFACTS_CONFIG=./data/config/artifacts.yaml npm start
# or, for development with reload:
ARTIFACTS_CONFIG=./data/config/artifacts.yaml npm run dev
```

## Configuration

One YAML file at `$ARTIFACTS_CONFIG` (default `/data/config/artifacts.yaml`),
validated with zod at boot; an invalid config prints `config error: {path}:
{issue}` to stderr and exits 1. `config.example.yaml` ships these defaults.

| Key                     | Required | Default                   | Meaning                                                                 |
| ----------------------- | -------- | ------------------------- | ----------------------------------------------------------------------- |
| `base_url`              | yes      | —                         | Public base URL; a trailing slash is stripped. Forms every artifact URL |
| `port`                  | no       | `8700`                    | Listen port                                                             |
| `data_dir`              | no       | `/data`                   | Root for `artifacts/` (repo), `cache/`, `staging/`                      |
| `default_ttl_days`      | no       | `7`                       | TTL applied when a publish omits `ttl_days`; must be `<= max_ttl_days`  |
| `max_ttl_days`          | no       | `30`                      | Upper bound for any `ttl_days` (1..30)                                  |
| `staging_claim_minutes` | no       | `30`                      | How long an unclaimed upload handle survives before purge               |
| `max_inline_mb`         | no       | `50`                      | Decoded cap for `content_base64`                                        |
| `max_upload_mb`         | no       | `1024`                    | Cap for `POST /upload` streamed bytes                                   |
| `allowed_extensions`    | no       | the 24-item list below    | Whitelist of file extensions; **replaces** the default (does not merge) |
| `git.remote`            | no       | `""` (push disabled)      | Backup remote URL (`file://`, `ssh://`, or scp-style); empty ⇒ no push  |
| `git.branch`            | no       | `master`                  | Branch used everywhere (init, push, rev-list)                           |
| `git.ssh_key_path`      | no       | `/data/config/deploy_key` | SSH key for pushing to `git.remote`                                     |
| `agents`                | yes      | —                         | ≥ 1 agent; each `{name, token}`, token ≥ 16 chars. `name` = identity    |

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

The `skill/artifacts/SKILL.md` skill teaches an agent when and how to publish.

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

Publish a markdown doc inline and get its URL:

```bash
curl -s -X POST http://localhost:8700/mcp \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{
    "jsonrpc":"2.0","id":2,"method":"tools/call",
    "params":{
      "name":"publish_artifact",
      "arguments":{
        "project":"demo","name":"hello.md",
        "content_text":"# Hello\n\nFrom the artifacts host.",
        "description":"a hello doc"
      }
    }
  }'
```

Upload a large file, then publish it by handle:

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

| Tool               | Purpose                                             |
| ------------------ | --------------------------------------------------- |
| `publish_artifact` | Publish/overwrite an artifact; returns `{url, ...}` |
| `get_artifact`     | Metadata + `url` for one artifact                   |
| `list_artifacts`   | List live artifacts, filter by `project` or `agent` |
| `update_expiry`    | Reset expiry to now + `ttl_days` (max 30)           |
| `delete_artifact`  | Delete now (history remains in the backup git repo) |

`publish_artifact` takes exactly one content argument — `content_text` (≤ 10 MB
text), `content_base64` (≤ 50 MB decoded), or `upload_handle` (from `POST
/upload`, ≤ 1 GB). `description` is required on first publish. `kind: "bundle"`
unpacks a zip into a static site served at the artifact URL.

## Health check

`GET /healthz` (no auth) returns JSON: `status`, `artifacts` (live count),
`unpushed_commits`, `push_enabled`, `staging_files`, `last_sweep_at`.

## Development

```bash
npm test         # vitest suite
npm run typecheck # tsc --noEmit (src + tests)
npm run build     # tsc -> dist/
```
