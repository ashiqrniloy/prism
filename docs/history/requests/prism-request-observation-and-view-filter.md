# Prism feature request: session memory that observes linked sessions and recorded events, a filtered `memory:session:view`, and host-run recall

Package: `@arnilo/prism-memory-system` (session tier, `stm`). Written against 0.16.0.
Requested by: Clay plan 231 (build memory), from plan 225 pilot leg A (series B24–B29, 2026-12-17 to 2026-12-19).
Priority: Part A first, then Part C, then Part B. Clay can build its side of Part B without the release, but not Part A or Part C.

## Summary

Clay's AI Factory runs a build as one **conductor** session that owns the build's STM, plus many short **role sessions** it starts for each sub-task: implementer, validation author, reviewer, validator, repairer and objection arbiter. Each role session is a separate Prism agent: a native model, or a delegated CLI (Claude Code, Codex, Antigravity) through `@arnilo/prism-hosts/driver-process`.

In 0.16.0, STM observes only the session it is installed on. So the build's memory never sees what the workers and judges actually did: their tool calls, errors, dead ends and findings. It sees only the short digest the conductor is handed afterwards.

We ask for:

- **Part A, observation:**
  1. Link other sessions to a memory-owning session, so its STM observes their transcripts too, attributed to a label.
  2. Record host events that have no session (gate results, merges, retries) into the ledger.
- **Part B, filtered view:** optional arguments on `memory:session:view` (kinds, query ranking, limit, byte budget), so a host can hand a worker the part of memory that serves its task.
- **Part C, host-run recall:** a `memory:session:recall` command, so a host can serve a worker the original messages and tool output behind the `[id]`s in its memory block, read from the conductor's ledger.

Everything is additive. A session with no links, and `memory:session:view` with no arguments, must behave byte-for-byte as in 0.16.0.

## Evidence (Clay pilot, usage repository)

- **The conductor's view is thin.** After each sub-task the conductor gets one ingest turn: a result summary, changed files, the check output tail, review findings and the worker's final message (Clay caps it at 4 KiB). STM sees only that.
- **A fact was lost between sub-tasks.** In B28, sub-task T6 failed twice and ended `needs_review` on a fact T2's worker had met. T2's acceptance harness mounts `catalog.rs` without serde, so T6's JSON renderer broke T2's test. The fact lived in T2's tool activity, not in its final message, so it never reached memory and T6 never got it.
- **The memory block is noisy.** In B28 the worker "Build memory" block was 7.9 KB at T1 and 14 KB (22 observations) from T2 on, against a 16 KiB cap. About 20% was the conductor's own `request (verbatim)` entries (1.3–1.5 KB each). There were also tool errors and meta outcomes no worker needs. With Part A the ledger grows a lot, so Part B becomes necessary.
- **Cost reference (B28, 14 sub-tasks):** STM used 497,740 tokens; the conductor used 4,095,604.

## Part A: observing linked sessions and recorded events

### What 0.16.0 does (as read from the installed source)

- `session/setup.ts`: on `turn.completed` of a session with STM enabled, it runs `session.background("memory.session.observe", …)`. That is one flush over the session's branch (`flush.ts`).
- `flush.ts` / `coverage-helpers.ts`:
  - picks the unscanned eligible entries of **this** branch (`unscannedEntries`, `eligibleObservationSources`);
  - batches them (`serialize.ts` `SourceBatch`; tool calls and results stay together; redaction via `redactSecrets`);
  - calls the STM worker (`workers/stm.ts`);
  - appends records whose `sourceEntryIds` cite this branch's entries.
- `recall-tool.ts`: "a session reads only its own records and its ancestors'". Original-message lookup resolves ids on the current branch only.
- Coverage feeds compaction (`compactor.ts`, `cut.ts`): covered entries of the session's own context can be cut.

### Requested behaviour

**A1. Link a session as an observation source.**
- A command (and the matching API on the `memory.system` service), for example:
  ```ts
  await agent.commands.run("memory:session:link",
    { sessionId: "<role session id>", label: "T6 implementer" },
    { session: conductorSession });
  // → { linked: true, sources: 5 }
  ```
- The owning session's STM then also observes the linked session's entries, through the same pipeline it uses for its own branch: eligibility, batching that keeps tool calls with their results, redaction, the STM worker, habituation and relevance.
- `label`: host-supplied, bounded (≤ 64 bytes), shown in renders and attribution.
- Linking is explicit. Prism never discovers sessions on its own.
- An `unlink` (or a link with `{ active: false }`) stops observing new entries. Records already written stay.
- The link set persists with the owning session's memory state, so it survives a process restart.

**A2. Where linked entries come from.**
- Linked sessions are often created by **another Agent instance** in the same process (each delegated CLI is its own `createAgent`), sharing the host's session store.
- Please define how the memory system reads them. Either it reads through the shared store by session id, or the host passes a reader port at setup (e.g. `readEntries(sessionId, afterEntryId?)`). Clay can supply either.
- If a linked session's store is not reachable, the link reports an error. It must not silently observe nothing.

**A3. When linked entries are observed.**
- A linked session's turns fire hooks on its own agent, not the owner's, so the owner's `turn.completed` trigger is not enough.
- Please provide at least one of:
  - **(a)** an "observe now" command or API that runs one flush over the owner's branch and all linked sources (lighter than `memory:rehearse`, without a Rehearsal pass). Clay would call it when a role session's run completes.
  - **(b)** the owner's flush also picks up new linked entries on its next pass, plus (a).
- A request while a pass is in flight folds into it, as today (`skipped: "in_flight"`).

**A4. Coverage, ids and citations.**
- Coverage is tracked **per source** (a watermark per linked session), so each linked entry is observed once, also across restarts.
- A record citing a linked entry carries the source, e.g. `sourceEntryIds` plus `sourceSessionId` (or `source: { sessionId, label }`). `attribution` reflects the source label and role: a worker's assistant message is not the owner's assistant.
- `memory.recall` (the tool and Part C's command) and original-message lookup resolve a linked entry id through the link: `detail: "full"` on a record citing a linked entry returns that entry's original content read from the linked session, and `entry` with a linked entry id pages it. Only if the linked session is unreachable do they return a clear "in linked session `<label>`, unavailable" marker instead of "not found". This is required, not optional: Clay's workers open memory lines through it (Part C).
- **Linked entries never count toward the owner's own context coverage.** They must not let the owner's compaction cut the owner's entries, and they are not part of the owner's context. This is the key invariant: the conductor's context must not grow because a worker's transcript did.

**A5. Record a host event.**
- A command (and API) to put an event with no session into the same ledger:
  ```ts
  await agent.commands.run("memory:session:record",
    { kind: "result", label: "gate", text: "T6 gate failed: cargo test, tests/t2.rs: unresolved import serde_json", key: "buildlog:4812" },
    { session: conductorSession });
  // → { recorded: true } | { recorded: false, reason: "duplicate" }
  ```
- `kind` is one of `MemoryEventKind`.
- `text` is bounded (e.g. ≤ 2 KiB) and redacted with the session's secrets.
- `key` makes it idempotent: the same key is recorded once, even after a restart.
- Two possible routes; please choose:
  - the event goes **through the STM worker** like a source entry (habituation, relevance, merge with related records);
  - it is appended as a record directly, with `relevance` the host may pass.
  - The first is preferred, so related gate failures collapse into one record.

**A6. Bounds and back-pressure.**
- Per-pass and per-source byte or token budgets (configurable in the memory config, with tuning stability like the existing worker limits).
- A backlog limit. When a source is skipped or cut, it is **counted and reported**, never silently dropped.
- `memory:session:status` reports per source: label, entries observed and pending, bytes, last error, and observer lag.
- Linking and recording never block the linked session or the caller. A failing or slow observer reports through status and events, and the build continues.

**A7. Events.** The existing `OBSERVATIONS_RECORDED` / `OBSERVATIONS_DROPPED` events carry the source label, so a host can count observations per source and role.

### Not asked

- LTM / Rehearsal over linked sources. Clay runs STM only. Rehearsal may ignore linked sources, but please say which it does.
- STM on each worker session (one ledger per worker). The point is one ledger per build, owned by one session.

### Compatibility

- No links and no recorded events: flush, coverage, renders, recall and compaction behave exactly as in 0.16.0.
- Old ledgers without source fields read as "own branch".

## Part B: filtered `memory:session:view`

### What 0.16.0 does

- `session/commands.ts` `memory:session:view` takes no arguments. It renders `activeObservations(ledger)` with `renderObservationalMemory` (`render.ts`), which has an internal `maxBytes` the command does not expose.
- `recall.ts` `recallObservationalMemoryQuery` already ranks records lexically against a query.

### Requested behaviour

Optional arguments, all bounded:

```ts
await agent.commands.run("memory:session:view", {
  kinds: ["result", "change", "decision", "outcome", "error"], // include list of MemoryEventKind
  sources: ["T2 implementer", "gate"],   // optional: only records from these labels (or "own")
  query: "T6 Render pretty JSON: catalog.rs serde renderer",  // rank with the recall scoring
  limit: 40,                             // at most this many observations
  maxBytes: 8192,                        // render budget (existing renderObservationalMemory option)
}, { session: conductorSession });
// → { observations, omitted, bytes, text }
```

- **Order:** with `query`, best score first, ties by the current render order. Without `query`, the current order.
- **Result:** `omitted` counts records left out by `limit` or `maxBytes`. `bytes` is the UTF-8 size of `text`.
- **Labels:** each rendered line keeps its `[id]` and shows its source label when it is not the owner's own.
- **No arguments:** output identical to 0.16.0, byte for byte.
- **Cost:** one ledger pass plus scoring, like the recall query. No model call.
- **Redaction:** the existing render-time redaction still applies.

## Part C: host-run recall (`memory:session:recall`)

### What 0.16.0 does

- `memory.recall` is a tool only. `session/recall-tool.ts` answers from `ToolExecutionContext.session`: "a session reads only its own records and its ancestors'".
- `session/commands.ts` offers `memory:session:view`, `status` and `model`. No command reads records or originals for a named session.
- `memory:session:view` renders with `advertiseRecall: false` for hosts, so the ids it shows can't be opened by whoever receives the text.

### Why Clay needs it

Clay hands each worker a Build memory block rendered from the conductor's ledger. Each line is a compressed summary with an `[id]`. When a summary isn't enough, the worker should be able to open the original: the tool output, the error, the message the record was drawn from. The worker can't do this itself, for two reasons:

- the worker runs in its own session, often in a delegated CLI over MCP, so a `memory.recall` there would search the worker's own (empty) branch;
- Clay should not forge a tool context for the conductor session to call the tool's `execute`.

So Clay serves its own `memory_recall` tool to the worker, checks the ids against the ones the worker was shown, and asks Prism for the answer as the conductor session.

### Requested behaviour

```ts
await agent.commands.run("memory:session:recall",
  { ids: ["b812114ee734", "c03a9e771f20"], detail: "full" },   // or { entry, offset, limit }
  { session: conductorSession });
// → { text, records: [{ id, found, source? }], nextOffset? }
```

- **Arguments:** the session tier of `memory.recall` (`SESSION_RECALL_PARAMETERS`): `ids`, `detail`, `entry`, `offset`, `limit`. `query` and `cursor` are welcome but not needed.
- **Answer:** the same page text the `memory.recall` tool returns for that session, within the same page bytes (`resolveRecallPageBytes`, default 16 KiB), plus structured per-id results so the host can count found and missing ids without parsing text.
- **Linked sources:** ids and entries from linked sessions resolve as A4 requires; `records[].source` names the label.
- **Read-only:** no ledger write, no coverage change, no event other than an optional read event.
- **Redaction:** originals are redacted as the tool redacts them.
- **No model call.**
- **API:** the same on the `memory.system` service, for hosts that call it directly.

### Compatibility

- Additive. The `memory.recall` tool is unchanged; the command shares its implementation.

## Tests we would like in Prism

- **Link:** a linked session's tool call and its error result produce an observation attributed to the label, citing the linked entry id; an unlinked session is never read.
- **Once only:** each linked entry is observed exactly once across two flushes and a restart (per-source watermark).
- **Owner untouched:** linked entries never change the owner's context or compaction cut points.
- **Record:** `memory:session:record` with the same `key` twice records once; the text is redacted.
- **Bounds:** with a tiny per-source budget, `memory:session:status` reports the skipped bytes and the build-facing calls do not throw.
- **No links:** a session with no links produces the same ledger, renders and compaction as 0.16.0 for a fixed transcript.
- **View:**
  - `kinds` excludes the other kinds;
  - `maxBytes` keeps `bytes ≤ maxBytes` with `omitted > 0`;
  - `query` ranks a matching record first;
  - no arguments gives 0.16.0's text exactly.
- **Host-run recall:**
  - `memory:session:recall` with an id from the session's ledger returns the same text as the `memory.recall` tool run in that session;
  - `detail: "full"` on a record citing a linked session returns that session's original entry;
  - an unknown id is reported `found: false`, not thrown;
  - the ledger and coverage are unchanged after the call;
  - a long original pages with `entry` and `offset` within the page bytes.

## How Clay will use it (for context)

- **Linking:** when a build starts a role session, Clay links it to the conductor session with a label such as `T6 implementer`, `T6 validator` or `lane repairer`, and calls "observe now" when that session's run completes.
- **Recording:** gate and check results, merges, retries, fallbacks, objections, owner answers and restart recovery are recorded with build-log keys.
- **Workers:** they get a filtered, query-ranked view of the ledger in their prompt. Implementers and repairers can open any line in it with Clay's served `memory_recall` tool, which accepts only the ids that worker was shown, is capped per attempt, and calls `memory:session:recall` for the conductor session. Judging roles are observed but never get memory or recall.
- **Switch:** all of this sits behind Clay's `memory.observeAll` and `memory.worker.recall` switches, and Clay measures whether each adds value before keeping it (plan 231: observation in stage 1, recall in stage 2).
