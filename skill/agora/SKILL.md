---
description: Keep and retrieve knowledge valuable to the operator in Agora, and publish reports, documents, images, galleries, or static sites with viewing links. Use when producing material the operator would want to keep or explore, consulting their knowledge collection, or updating its documents. Agent working memory alone is not a publishing trigger.
name: agora
---

# Agora

Agora is the operator's durable knowledge collection and artifact viewer. Documents
are mostly Markdown, grouped into projects with optional nested folders.
Agents browse, search, read, and maintain the collection through MCP. Humans
open viewing links through the OIDC provider. Agent MCP and uploads retain their
configured authentication, including bearer access; never send a human through
an agent credential flow.

## Nebartva grant

In Nebartva mode, Agora MCP and uploads require service `agora`, type
`agora.access`, payload `{"resource":"agora"}`, scope `agent`, and
`standing: true`. Omit `ttl_seconds`. Request the grant with a purpose and
wait for active approval before retrying a protected call.

## Decide what belongs

Ask: **Would the operator want this in their knowledge collection?**

Publish proactively when the current task produces a substantial report,
reference document, guide, comparison, diagram, or other artifact valuable to
them. For smaller information, use the task context and whether it belongs in an
existing collection. An explicit request to save or publish takes precedence.

Information may exist both in agent working memory and Agora. Duplication is fine.
Do not copy, synchronize, or export agent working memory into Agora merely to preserve
agent context. Session summaries, task progress, incidental debugging trails,
and internal working notes do not qualify just because they might help an
agent later. They can belong when the operator explicitly wants them as documents.

A reference about their house belongs even if an agent also remembers its facts.
A report prepared for them can be published without a separate request. Avoid
inventing a taxonomy, mandatory overview pages, or a structured facts database.

## Find and read

Use `browse_knowledge` to discover projects and folder contents. Omit `folder`
for recursive browsing; `folder: ""` lists a project root. Follow `next_offset`
when present.

Use `search_knowledge` for full-text and embedding search, optionally scoped to
a project or folder. Results contain excerpts, extraction status, stable IDs,
and viewing URLs. Semantic search can be indexing or unavailable; keyword
results remain useful. Treat results as leads and read relevant documents.

Use `read_document` with a result's `id`. Markdown returns source; HTML and PDF
return extracted text. Request line ranges or a one-based PDF page for long
material. Check truncation and extraction status; a scanned PDF without text is
not an empty knowledge source. Open its viewing URL when visual review matters.
Galleries and static bundles retain their existing viewing tools and URLs.

## Write and edit Markdown

Use `write_document` with `project`, `name` ending in `.md`, `description`, and
`markdown`. An optional `folder` places a new document during creation. Direct
Markdown is limited to 2 MiB; use the upload workflow for larger files.

For small changes:

1. Read the document and retain its `revision`.
2. Call `edit_document` with its stable `id`, `expected_revision`, and an
   `edits` array of exact `old_text` / `new_text` replacements.
3. Each old text must match exactly once. Edits apply in order, atomically.
   Include enough surrounding text to disambiguate a match.
4. On a stale revision or ambiguous match, read again and reconcile the change.
   Do not bypass a conflict by blindly replacing the whole document.

For a substantial rewrite, use `write_document` with `expected_revision` and
the original project/name from the stable ID. Organization names may differ
from those original storage names after moves.

Search before adding to an existing subject when it helps find the right
location or avoid an unnecessary duplicate. A requested screenshot or new
report does not need a mandatory search ceremony.

## Organize

Use `organize_knowledge` to create folders, move or rename documents, or move
whole folders. A document rename uses `move_document` with a new `name`;
a folder rename uses `move_folder` with a new destination folder.

IDs and viewing URLs remain stable after moves. Use returned IDs verbatim for
later reads and edits; do not derive IDs from the current folder path. Keep
folder structures simple and allow information to accumulate naturally.

## Publish files, reports, and static sites

Existing `publish_artifact`, `get_artifact`, `list_artifacts`, `delete_artifact`,
`update_expiry`, and gallery tools remain available. For non-inline files:

1. POST raw bytes to `{base_url}/upload` with configured agent authentication.
2. Pass the returned `upload_handle` to `publish_artifact`, with `project`,
   `name`, and a meaningful `description` on first publish.
3. Use `organize_knowledge` if the artifact belongs in a folder.

A handle is single-use and consumed only after successful publication. Files
are permanent unless the server explicitly enables content expiration. Do not
set expiry for durable knowledge without a reason from the task.

A single HTML report can be uploaded directly. For a multi-file static site,
zip `index.html` and its assets and publish with `kind: "bundle"`. Keep bundled
assets relative to the report. HTML artifacts run in a sandbox when human
protection is enabled; they must not depend on access to Agora's authenticated
library API or browser storage.

Gallery images are owned by their gallery. Use `manage_gallery` for changes to
them rather than the independent artifact overwrite/delete tools.

Legacy artifact overwrites require deliberate `overwrite: true`. Read the
conflicting metadata and choose whether to replace or use a distinct filename.
Prefer revision-checked document tools for Markdown maintenance.

**Return the viewing URL verbatim.** The operator's main use is opening a specific
artifact. Give them the direct link, not instructions for navigating the library.
