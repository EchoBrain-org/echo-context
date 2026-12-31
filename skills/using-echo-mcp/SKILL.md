---
name: using-echo-mcp
description: Retrieve prior work and decisions from the read-only ECHO context server. Record founder-live calls in the live version's dogfooding journal.
---

# Use ECHO MCP

The `echo` MCP server holds what was said and done in Codex, Claude Code, Cursor, Granola and Git on this machine. Use it to recover prior work and decisions. Its tool descriptions say how each tool is called and continued. The `echo-memory` server is a separate, write-capable product.

Pick the tools the question needs and stop when the evidence answers it. Cite the source of what you report, and say when clipping, an unread page or a freshness limit affects the answer.

A long turn is stored as several segments that share one logical turn ID. A turn that changed in place is stored once per version; the highest `source_generation` in its metadata is the latest read.

## Founder-live journal

On the founder's machine, calls to the live runtime are recorded. If `~/.local/share/echo-context/state/dogfooding-journals.json` does not exist, skip this section. Otherwise, before the first ECHO call of a user turn, run the installed helper with `<actor>` set to `codex` or `claude`:

```sh
node ~/.local/share/echo-context/tools/journal-client.mjs resolve --actor <actor>
```

- `ready`: proceed.
- `disabled`: proceed without recording, unless the user requires recording; then say it is disabled and make no ECHO call.
- `needs_confirmation`: show the founder its `prompt` word for word. Only if the founder answers yes, run `create --journal-dir <path>` with a folder inside that release's accepted evidence, asking for the path if unknown, then `resolve` again.
- An error: report it and make no ECHO call.

After the last call, pipe one JSON object to `append --actor <actor>`. Its fields are non-empty strings: `timestamp` with an offset, `trigger`, `query_inputs`, `returned`, `sources`, `verdict` and `note`, and optionally `conjecture`. `verdict` starts with `right`, `partial` or `wrong`, then the reason; an incomplete, empty or failed retrieval is `partial`. Summarize without secrets or raw payloads.

The call is recorded when append returns `status: "appended"`. If it does not, follow what the helper says, check the shard's tail for the entry before retrying, and if recording still fails, report that the ECHO call was not recorded.
