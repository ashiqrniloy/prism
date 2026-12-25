# @arnilo/prism-extensions/store-jsonl

One JSONL file per session under a directory, as the `store` slot: session entries survive a process
restart without a database.

## Install

```bash
prism add @arnilo/prism-extensions/store-jsonl
```

```jsonc
// manifest entry, with every config field that has no default
{
  "name": "@arnilo/prism-extensions/store-jsonl",
  "version": "^0.13.0",
  "integrity": "sha512-…",
  "config": { "dir": ".prism/sessions" }
}
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `dir` | `string` | none (required) | Directory holding the session files. A relative path resolves against the process cwd. Missing `dir` fails the package load with a field-naming error. Host or user scope only. |
| `maxCachedSessions` | positive safe integer | 64 | Maximum parsed sessions and their entry IDs retained in memory. The least recently used session is evicted first. Host or user scope only. |
| `queryLimits` | `object` | kernel defaults | Store query limits: `maxListLimit` (100), `maxSearchLimit` (100), `maxSearchQueryBytes`, `maxSearchCursorBytes`, `searchSnippetBytes` (512), `ftsCandidates` (1,000). Host-only; a list or search page above the store's limit is refused. |

## What it changes

Claims the `store` slot with `createJsonlSessionStore({ dir })`. Every session id gets its own file:
`<dir>/<sessionId>.jsonl`, one `SessionEntry` per line. The kernel appends through the slot, so
`suspended_run` records, `package_state` snapshots, titles, and labels all land in the file and are
read back on the next process.

Tool results the kernel stores in full (the `toolResults` capability) are files beside the session:
`<dir>/<sessionId>.results/<32 hex digits>.json`, one per result, with the session file's mode. Back up or move
that directory together with the session file.

Named exports: `createJsonlSessionStore`, `readJsonlSessionEntries`, `JsonlSessionStoreError`,
`JSONL_FILE_READS`/`JSONL_BYTES_READ` (test-only counters), `jsonlStore({ dir })` (the instance
shorthand), and the default package definition.

Exact-retry dedup (`idempotencyKey` with the same `expectedParentId`) is persisted in
`<dir>/.idempotency.json` after the entry is written and the file size is verified.

## Capabilities

`slot:store` — the package provides the agent's session store and asks for nothing else. It registers
no tools, skills, commands, providers, hooks, or services, and writes no session state of its own.

`putToolResult` and `readToolResult` are implemented, so the store has the `toolResults` capability. Both check the
ownership scope against every entry of the session, not only the sampled lines.

`listSessions`, `deleteSession`, and `searchSessions` are implemented, so `agent.sessions.list()`,
`.delete()`, and `.search()` are available. It does **not** declare `listSuspended`: there is no persisted
session index, so `listSessions({ suspended: true })` (and `agent.sessions.list({ suspended: true })`)
throws `UnsupportedStoreCapabilityError("listSuspended")` rather than sampling two lines and guessing. The
store declares `tipCheck` (plan 230 Task 2): a `tip: true`
append whose parent already has a tip-checked child fails with `SessionAppendConflictError`. The mark is a
store-private `_prismLinear` field on the line, stripped on read and kept across a reopen. The check is
serialized by the instance's append chain, so it holds within one store instance only and does not
coordinate two processes writing the same directory. `appendMany` (plan 230 Task 5) writes the session's
whole new file beside it and renames it into place, so a reader or a crash sees the old file or the new one,
never part of the batch; `session.fork()` uses it. `mergeSessionMetadata` is not implemented: the title is
read from `metadata.title` on a session's entries.

## Cost, security, and failure behavior

Cost per call:

- `append` costs one `stat` before and one after its line when this instance last read or wrote the file:
  the parse is cached under the file's `(size, mtimeMs)`, so append cost does not grow with the session.
  A file changed by another process or instance (size or mtime differs) is read and parsed again
  (O(session length)). `appendMany` reads the file once and rewrites it (write-temp-and-rename).
- `list(sessionId)` checks the session's file and parses it when the cache is cold or stale.
  `get(id)` uses the cache's entry ID index to check one session file for a resident, valid ID.
  Cold, evicted, and stale IDs fall back to a directory scan that repopulates the cache as it reads.
  Use directory-wide unique entry IDs when calling `get(id)`. For records that reuse IDs across
  sessions, use `list(sessionId)` to select the intended session explicitly.
- `listSessions` reads the directory plus the **first and last line** of each session file (two chunk
  reads per file) — never the transcript. `messageCount` therefore counts the sampled message entries
  (0–2), and the scope filter and title come from those same two lines.
- `searchSessions` reads and parses the whole directory (O(corpus) per query, no index), then applies
  the kernel's linear matcher so JSONL and memory results are identical.
- `deleteSession` removes one file and the session's results directory (`false` for an absent session or one
  outside the scope). It waits for writes already queued on this instance.
- `putToolResult` writes one file per result (write-temp-and-rename). `readToolResult` reads that whole file. Both
  use the session's cached parse for the owner check, and parse the session file when the cache is cold.

Fail-closed behavior:

- A session id outside `[A-Za-z0-9][A-Za-z0-9._-]{0,127}` (a path separator, `..`, an absolute path)
  throws `JsonlSessionStoreError` with code `invalid_session_id`, before any filesystem call.
- A torn last line (not newline-terminated and not JSON, the remains of a crash mid-write) is repaired on
  the next `append` or `appendMany`: the fragment is appended to `<sessionId>.jsonl.torn` with the session
  file's mode, the session is truncated to its last complete line, and one `warn` (session id and byte
  count, never the fragment) goes to `logger`. Reads never write; `listSessions` and `deleteSession` use the
  last complete line, and `deleteSession` also removes the sidecar.
- Any other line that does not parse stays quarantined: reads skip it, and `append` refuses to touch the
  file (`JsonlSessionStoreError` code `corrupt_session_file`, `Invalid JSONL at line N`) so a corrupt
  session never silently gains entries. The store does not guess at mid-file corruption.
- `listSessions` and `deleteSession` apply the ownership scope from the sampled first and last lines;
  a session whose stamps do not match is invisible and cannot be deleted.
- A tool result ref that is not `prism-result:` and 32 lowercase hex digits never reaches a path: `readToolResult`
  returns `undefined` and `putToolResult` throws. An unknown ref, another session's ref, and a session outside the
  scope also read as `undefined`. A second put of a ref in the same session throws and keeps the first body.
- `deleteSession` removes the results before the session file, so a crash in between leaves a session with missing
  results, never results without a session.
- `append` checks `SessionAppendOptions.signal` when its turn in the instance's queue comes and again right
  before the line is written. An aborted append rejects with the signal's reason and writes no entry. A torn
  last line it found before the second check stays repaired.
- A corrupt or missing `.idempotency.json` costs dedup only; it never blocks an append.
- If the entry write fails before it lands, the same idempotency key can be retried. A crash or
  key-file write failure after the entry lands can leave the entry without a durable key. A retry
  after reopening then fails the tip or duplicate-entry-ID check.
- Multiple processes (or two store instances) writing the same directory can still race; the store is
  single-process by design. Use a database-backed store for multi-writer or multi-tenant hosts.

## Example

```ts
import { createAgent } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import jsonlStore, { createJsonlSessionStore } from "@arnilo/prism-extensions/store-jsonl";

const agent = await createAgent({
  model: { provider: "mock", model: "demo" },
  packages: [mockProvider(), jsonlStore({ dir: ".prism/sessions" })],
  slots: { store: "@arnilo/prism-extensions/store-jsonl" },
});

const session = await agent.session({ id: "s1", create: true });
await session.send("hello");
await session.close();

// The next process reads the same file.
const summary = await createJsonlSessionStore({ dir: ".prism/sessions" }).listSessions({ limit: 10 });
console.log(summary.items[0]?.sessionId, summary.items[0]?.leafId);
```

- Session links (`SessionOptions.parent` / `actor`) are the first line of a session's file, so `listSessions` finds them in its two-line sample and filters on `agentId`, `parentSessionId`, `workflowRunId`, `delegationId`, `actorKind`, and `actorAgent` without a full read; `searchSessions` applies the same filters through the kernel's linear matcher. Files written before links existed list with absent links.
