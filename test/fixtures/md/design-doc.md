# Notes service: design

A small synthetic design document used by the rendering tests. It has the
shape of a real one (sections, a decision table, code, a diagram and a task
list) and describes an imaginary service.

## Goals

- Store short notes as Markdown files in a Git repository.
- Serve each note as a rendered page with a table of contents.
- Keep every change attributable to the person or agent that made it.

## Non-goals

- Real-time collaborative editing.
- A user model: the gateway in front decides who may sign in.

## Architecture

```mermaid
flowchart LR
  client[Browser] --> proxy[Reverse proxy]
  proxy --> app[Notes service]
  app --> repo[(Git repository)]
```

The service keeps one working tree and commits each change with the caller in
the commit message.

### Storage layout

| Path                    | Contents                     |
| ----------------------- | ---------------------------- |
| `<project>/<name>.md`   | The note itself              |
| `.meta/<project>.json`  | Descriptions and expiry      |
| `.comments/<project>/`  | Review threads, one per file |

### Publishing a note

```ts
interface PublishInput {
  project: string;
  name: string;
  content: string;
  ttlDays?: number;
}

async function publish(input: PublishInput): Promise<string> {
  const path = `${input.project}/${input.name}`;
  await writeNote(path, input.content);
  return commit(`publish: ${path}`);
}
```

## Decisions

1. **Git as the database.** History, diffs and backups come for free.
2. **Render on write.** Pages are rendered once and cached, so reads are cheap.
3. **Expiry by default.** Notes expire unless marked permanent[^expiry].

[^expiry]: The default lifetime is seven days; the maximum is thirty.

> [!NOTE]
> Rendering is deterministic, so a cache miss re-renders the same HTML.

## Rollout

- [x] Storage and publishing
- [x] Rendered pages
- [ ] Review threads
- [ ] Search

## Open questions

- Should expired notes stay in history, or be removed with a rewrite?
- How large may a single note be before it is served as a download?
