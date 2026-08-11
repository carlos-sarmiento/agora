# Kitchen Sink

A synthetic fixture (labeled) exercising every renderer construct: headings,
emphasis, links, lists, tables, footnotes, task lists, all five callouts,
mermaid, and code fences across several languages.

## Text formatting

This paragraph has **bold**, *italic*, `inline code`, and a
[link](https://example.com). Autolinked: <https://example.org>.

Typographer smart quotes -- "like these" -- and an em dash.

## Lists

- First item
- Second item
  - Nested item
- Third item

1. Ordered one
2. Ordered two

## Task list

- [ ] An unchecked task
- [x] A checked task

## Table

| Column A | Column B |
| -------- | -------- |
| a1       | b1       |
| a2       | b2       |

## Blockquote

> An ordinary blockquote, not a callout.

## Callouts

> [!NOTE]
> A note callout with **bold** inside.

> [!TIP]
> A tip callout.

> [!IMPORTANT]
> An important callout.

> [!WARNING]
> A warning callout.

> [!CAUTION]
> A caution callout.

## Footnotes

Here is a claim needing a citation.[^src]

[^src]: The footnote body text.

## Code fences

```ts
const greeting: string = "hello";
console.log(greeting);
```

```python
def greet(name: str) -> str:
    return f"hello {name}"
```

```bash
echo "hello from bash"
```

```json
{ "key": "value", "n": 1 }
```

```zork
XYZZY is not a real language, so this fence falls back to plain text.
```

A fence whose body contains a triple-backtick line:

````markdown
```
this inner fence is literal content
```
````

## Diagram

```mermaid
graph TD
  A[Start] --> B{Choice}
  B -->|yes| C[Do thing]
  B -->|no| D[Skip]
```

## Closing

That is the whole kitchen sink.
