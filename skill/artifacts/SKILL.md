---
name: artifacts
description: Publish a file, doc, image, or static site to the Artifacts host and get back a shareable URL to hand to the human. Use whenever you produce or are handed content the human will want to open, read, or link — a rendered markdown doc, a report, a diagram, a screenshot, a data file, or a folder of HTML. Triggers on "publish this", "share this", "give me a link to…", "put this somewhere I can open it", "host this", "read this doc" moments, or any time you'd otherwise paste a wall of content the human would rather click.
---

# artifacts

The Artifacts host stores files behind stable URLs. Markdown is rendered (Shiki
highlighting, TOC, callouts, mermaid); images/video/audio get viewers; a zip can
be unpacked into a browsable static site. You talk to it over MCP (five tools)
plus one raw HTTP upload endpoint for big files. Everything is bearer-token
authenticated; viewing is unauthenticated on the LAN.

**The output that matters is the URL.** After publishing, report the returned
`url` to the human verbatim — do not paraphrase, shorten, or rewrite it.

## When to publish

Publish the moment content crosses the "the human will want to open this"
line, instead of pasting it into chat:

- You wrote or were handed a markdown doc, report, design note, or README.
- You generated a diagram, chart, screenshot, or other image.
- You produced a data file (JSON, CSV, log) worth keeping or linking.
- You built HTML/CSS/JS output, or a folder of them — publish as a bundle.
- The human said "read this doc / here's the file" and the natural response is
  a link back, not a paste.

If it's a one-line answer, just answer. Publish when there's an artifact.

## The five MCP tools

| Tool               | Purpose                                              |
| ------------------ | ---------------------------------------------------- |
| `publish_artifact` | Create/overwrite an artifact; returns its `url`      |
| `get_artifact`     | Fetch one artifact's metadata + `url`                |
| `list_artifacts`   | List live artifacts (filter by `project` or `agent`) |
| `update_expiry`    | Reset expiry to now + `ttl_days`                     |
| `delete_artifact`  | Delete immediately (backup git history keeps it)     |

`publish_artifact` takes `project` and `name` (the URL is
`{base_url}/{project}/{name}`, both lowercased), a required `description` on
first publish, and exactly one content argument (below).

## The three content modes — pick by size and origin

Provide **exactly one** of these. Sending zero or more than one is a
`bad_request`.

| Mode             | Use when                                      | Limit             |
| ---------------- | --------------------------------------------- | ----------------- |
| `content_text`   | The content is text you already have in hand  | 10 MB (UTF-8)     |
| `content_base64` | Small binary (an image, a small pdf) in hand  | 50 MB **decoded** |
| `upload_handle`  | Anything large, or bytes on disk you'd stream | 1 GB              |

**`content_text`** — the default for markdown, code, JSON, CSV, plain text.
Pass the raw string.

**`content_base64`** — for binary content you already hold: base64-encode it
and pass the string. Keep it under 50 MB decoded; above that, upload.

**`upload_handle`** — for large or on-disk files. Two steps:

1. `POST {base_url}/upload` with the raw bytes as the request body and your
   bearer token. The response is `{"handle": "...", "size_bytes": N,
   "expires_at": "..."}`.
2. Call `publish_artifact` with `upload_handle` set to that handle. The handle
   is single-use and consumed only on a successful publish (a publish error
   leaves it claimable until it expires, default 30 min).

```bash
# Step 1: stream the bytes, capture the handle.
curl -s -X POST "$BASE_URL/upload" \
  -H "Authorization: Bearer $TOKEN" \
  --data-binary @big-file.pdf
# => {"handle":"6f1c…","size_bytes":1048576,"expires_at":"…"}
```

Then `publish_artifact{ project, name, upload_handle: "6f1c…", description }`.

## Allowed file types

The `name`'s extension must be on the server's whitelist, which defaults to `md
txt html css js json csv png jpg jpeg gif webp svg mp4 webm mp3 wav pdf zip ico
woff woff2` — a file whose extension is not allowed (e.g. `.py`, `.yaml`,
`.toml`, `.sh`) is rejected with `forbidden_extension` unless the server config
enables it. If you need to publish such a file, give it a `.txt` name (it will
render in the code viewer) or ask the human to add the extension to the config.

## Bundles (static sites)

Zip a folder of `index.html` + assets, upload it, and publish with
`kind: "bundle"`. The zip is unpacked and served at the artifact URL — visiting
`/{project}/{name}` serves `index.html`, and subpaths serve their files. Use
this for multi-file HTML output, generated reports with assets, or small sites.
A single `.html` file does not need a bundle — publish it as a normal artifact.

## Conflict etiquette

If `project/name` already exists, `publish_artifact` returns a `conflict` error
carrying the existing artifact's full metadata under `existing`. Do not blindly
retry with `overwrite: true`. Instead:

1. **Read `existing`** — check its `description`, `agent`, `updated_at`. Is it
   yours? Is it stale? Is it something you'd clobber by accident?
2. **Then choose deliberately:** either pick a different `name` (append a suffix,
   use a more specific slug), or pass `overwrite: true` because you genuinely
   mean to replace that content. Overwrite preserves `created_at` and, if you
   omit `description`, keeps the previous one.

## TTL guidance

Artifacts expire and are then removed. `ttl_days` defaults to **7** and maxes at
**30**. Leave it at the default unless the human asks for longer — do not
proactively extend. If the human wants something kept around, pass a larger
`ttl_days` (≤ 30) at publish time, or call `update_expiry` later to reset the
clock. Values outside 1..30 are rejected (`invalid_ttl`), not clamped.

## Git provenance

When the content came from a git repository, attach a `git_origin` object to
`publish_artifact` so the dashboard shows where it originated. Gather it from the
repo the content came from:

```bash
git remote get-url origin      # => git_origin.origin
git branch --show-current      # => git_origin.branch
git rev-parse --short HEAD      # => git_origin.revision
git status --porcelain         # non-empty output => git_origin.dirty: true
```

Pass `git_origin: { origin, branch, revision, dirty }` (all four fields). Skip
it entirely when the content is not from a repo.

## Talking to /mcp with raw curl

If you call the MCP endpoint directly instead of through a configured MCP
client, **you must send both Accept types** — the streamable-HTTP transport
returns a 406 otherwise:

```bash
curl -s -X POST "$BASE_URL/mcp" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

`Accept: application/json, text/event-stream` is mandatory on every `/mcp`
request. A normal MCP client (e.g. a `.mcp.json` HTTP server entry) sets this
for you.
