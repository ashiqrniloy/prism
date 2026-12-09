# Phase 20 Part C — kernel run path: session-unique tool-call ids, the `hook.error` observer loop, and large durable results

## Objectives

- Stop kernel and package state from being keyed by an id the provider may repeat. Tool-call ids come straight from the provider (`src/provider-kit/codecs/openai-chat.ts:526`, `anthropic-messages.ts:264`, `openai-responses.ts:428`), and the Ollama native wire invents `call_${index}_1` for every call that arrives without one (`packages/providers/ollama-cloud/src/native.ts:256`). The kernel then keys these by that id: the resumed `allow_once` match (`src/agent-session/session/assemble.ts:120-137`), the ask resolutions and round maps (`assemble.ts:155-219`, `src/loop/run-controller.ts:307`, `:406-407`), the durable effect key (`src/tools.ts:575-585`, `deriveToolEffectKey`), history repair (`src/agent-session/history-repair.ts:32-56`), and the gated and nested round maps (`src/agent-session/session/tool-round.ts:207`, `:336`). Probe `kernel-run/p1b.ts` case B: a provider that answers `call_0` on every turn turned one `allow_once` into three executions with no `decision.pending` (REPORT §3.4).
- Stop an async `hook.error` observer that rejects from feeding itself forever (kernel-run K2).
- Report a durable-effect tool that succeeded with a large result as a success, not as "outcome unknown" (kernel-run K3).

## Expected Outcome

- Every tool call the kernel ingests from a provider stream or an external agent has an id that is unique within its session: unique among the calls on the branch the run started from (from its newest compaction on), among the calls of the run (host input and steering included), and among the calls a resumed suspension owns. When the provider's id already meets that rule, and the run's branch does not start at a compaction checkpoint, the kernel keeps it unchanged; otherwise it assigns `call_<uuid>` and records the provider's id in the new optional `ToolCallContent.providerId`.
- Codecs put the provider's id on the wire (`providerId ?? id`) for each call and for the tool result that answers it, so request bytes are unchanged for every session whose provider ids never repeat, and the provider sees exactly the ids it issued.
- Sessions written before this plan keep working: their calls have no `providerId`, so the wire uses `id` as today, and their stored suspensions resolve by the stored `call.id`.
- A `hook.error` observer that throws or rejects never produces another `hook.error`.
- A durable-effect tool whose result exceeds the effect store's result cap returns its real result to the model; the effect record is `completed` without a stored result, and a later replay of the same effect reports `ERR_PRISM_TOOL_EFFECT_COMPLETED` ("already completed without replayable result").

This plan implements roadmap **Phase 20 Part C** (entry written by plan 241 Task 2; Phase 20 is not in `roadmap.md` until that task lands). It changes a kernel contract — the meaning of `ToolCallContent.id`, a new `providerId` field on two content types, the codec rule for wire ids, and the external-loop id rule — so **Task 1 is the phase review**. Ships in 0.15.0; this plan bumps no version and publishes nothing (plan 252 does). It runs after plan 241, which fixes kernel-run S1 (one `allow_once` consumed once, during the resume replay only) and K1 (resumes of one suspension serialized) without relying on this plan; Task 2 here must keep 241's tests green and adds the provider-id case on top. Plan 244 (governance G1, hooks-json H1/H2) needs Tasks 2 and 3; because ids are unique per session and not across sessions, plan 244 keys its state by session id plus call id. The probe scripts are in `code-reviews/2026-12-05-non-memory/probes/kernel-run/` (git-ignored); each task restates its scenario and turns the probe into a named test first.

Cost knobs: none. The id check is one `Set` lookup per call; the set is built once per run from the history the run already walks.

## Tasks

- [x] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line`:
      - (a) **Where provider call ids enter.** Each codec's tool-call and tool-call-delta producers (`openai-chat.ts:523-535`, `:570-572`; `anthropic-messages.ts:258-267`, `:311`, `:331`; `openai-responses.ts:405-450`), the Ollama native producer (`ollama-cloud/src/native.ts:195-196`, `:250-262`), the System One provider (`src/provider-kit/systemone-provider.ts`, whether it emits tool calls at all), the builtin and mock providers (`src/models/builtin.ts`, `src/mock-provider.ts`), and the kernel ingestion block in `src/agent-session/session/provider-round.ts:444-463` with `reconstructMissingToolCalls` (`src/agent-session/helpers.ts:22-29`, `src/models/events.ts:47-66`).
      - (b) **Where the wire needs the provider's id back.** Each serializer of an assistant tool call and of a tool result: `openai-chat.ts:367`, `:393`; `anthropic-messages.ts:371`, `:404`; `openai-responses.ts:284`, `:304`, `:352`; whether Responses `function_call` item ids (`fc_…`) or encrypted reasoning items reference the call id; Ollama native (`native.ts:90-98`, `:115-116`, which sends no id).
      - (c) **Every kernel consumer keyed by call id**, and for each whether it is per session, per run, or global: `resumedAsk` and `resolveAskDecisions` (`assemble.ts:120-219`), `RunController` `outstanding`/`decisions`/`gatedCalls`/`askResolutions` (`run-controller.ts:307-449`), `activeGatedRound`/`activeNestedRound`/recent-call summaries (`tool-round.ts:207`, `:336`, `:470-496`, `:540-602`), `prepareToolEffect`/`deriveToolEffectKey` and `validateResult` (`tools.ts:563-600`, `src/tool-effects.ts:53`, `:323-329`), `appendToolCallRecord` (`tools.ts:788-810`), `repairUnansweredToolCalls`, suspended-run state (`src/agent-run-state.ts:30-43`, `:290-302`), run recovery (`src/agent-session/continue.ts`), the `tool.*` and `decision.*` events, and the ledger tables (`prism_tool_calls.tool_call_id`, `packages/extensions/store-sqlite/src/ddl.ts:145-150`, `store-postgres/src/ddl.ts:153-158`: no uniqueness constraint).
      - (d) **Package and host consumers keyed by call id**, listed for plan 244 and later plans: governance (`packages/extensions/governance/src/index.ts:254`), hooks-json (`packages/extensions/hooks-json/src/compile.ts:218`, `:366-386`), context-engineering fold and attention (`packages/extensions/context-engineering/src/fold.ts`, `attention.ts`), observability timeline, delegate, the AG-UI mapper and projectors, the ACP mapper, evals trajectory.
      - (e) **External ingestion.** `RunController.ask` (`run-controller.ts:676-700`), `observe` for `tool.started`/`tool.progress`/`tool.completed`/`message` (`:585-640`, `src/loop/types.ts:40-58`), and `bridgeTools(...).invoke` → `run.executeTools` (`src/driver-kit/bridge.ts:47-52`); which id the vendor expects back on each path.
      - (f) **Host-supplied history.** Whether `AgentInput` may carry assistant tool calls from a client (`src/agent-session/helpers.ts:31-35`, remote `wire.ts:47-52`, AG-UI input); the plan leaves such ids as given (the host owns them) and the note says so.
      - (g) **Stored sessions.** That a stored `ToolCallContent` without `providerId` serializes exactly as today, that `parseAgentRunState` (`agent-run-state.ts:290-302`) accepts the extra field, and that the run-state and effect-store identifier bounds (`tool-effects.ts:36-41`, 512 bytes) hold for `call_<uuid>`.
      - (h) **Plan 241 interaction.** How 241 left `resumedAsk` and the resume claim, and that Task 2 never re-assigns an id on resume (ids come from the stored message).
      - (i) **The uniqueness source.** Where the run's starting history is walked once (`history-repair.ts:32` runs at run start and on rebuild), so the id set is built in that pass and not by a new full scan per turn (kernel-run P1 measured the per-turn scans as the dominant cost).
    - Performance: n/a — read-only.
    - Code Quality: Each finding that changes Tasks 2–5 is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: The note states which consumers would still collide across sessions under the per-session rule, so plan 244 keys them by session.
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/REPORT.md` §3.4; `areas/kernel-run.md` S1, K1, K2, K3; `areas/providers.md` P12, P13 (plan 257)
      - `docs/tools.md` (effects, interruption), `docs/events.md` (`tool.*`, `message.delta`), `docs/provider-kit.md`, `docs/loop.md`, `docs/drivers.md`
    - Options Considered:
      - Skip the review because the fix is "mint an id" — rejected: the wire mapping, deltas, external ingestion and stored sessions each need a decision before code.
    - Chosen Approach:
      - Read, write the inventory into this task's note, then confirm or re-cut Tasks 2–5.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers repairUnansweredToolCalls --depth all
      timeout 60 graft callers deriveToolEffectKey --depth all
      timeout 60 graft grep "toolCallId"
      ```
    - Files to Create/Edit:
      - `plans/243-…md`: the task note only
    - References:
      - REPORT §3.4; kernel-run S1, kernel-run K1 (plan 241), kernel-run K2, kernel-run K3; probe `kernel-run/p1b.ts`
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - **Method.** Read the tree at HEAD `86ca1fba` plus the uncommitted working tree, which includes plan 241's Tasks 2–9 (`assemble.ts`, `run-controller.ts`, `session.ts`, `persist.ts`, both codecs). Four read-only reviewers ran in parallel, one for each seam group: (a)+(b), (c)+(h)+(i), (d)+(f), and (e)+(g)+Tasks 4–5. Their load-bearing claims were re-checked at source: `provider-round.ts:444-463`, `helpers.ts:22-29`, `openai-chat.ts:228-236,520-536`, `native.ts:250-258`, `assemble.ts:374-383,415-430`, `session.ts:1284-1298,1755-1765`, `bus.ts:236-256`, `tools.ts:484-502`, `tool-effects.ts:145-165,318-362`, `governance/src/index.ts:236-262`, and `context-engineering/src/fold.ts:115-150`. Every line below is current. No repo file changed except this plan.
    - **(a) Where provider call ids enter.**
      - **Chat** (`openai-chat.ts`).
        - Merges deltas **by index**: the `tools` map at `:524-529` updates its id with `current.id = tool.id ?? current.id` (`:526`).
        - Each `tool_call_delta` forwards the **raw chunk id** (`:530-535`, id at `:532`), so continuation chunks carry `id: undefined`.
        - A missing id raises `incomplete_delta` (`:542-545`). Whole calls are emitted after the stream (`:570-572`). The same call therefore arrives as deltas **and** as a whole `tool_call`.
      - **Messages** (`anthropic-messages.ts`).
        - `tool_use` ids are keyed by block index (`:258-267`), and deltas carry the merged id (`:305-311`).
        - A missing id becomes a "dangling block" error (`:315-326`). Whole calls are emitted at `:328-333`.
      - **Responses** (`openai-responses.ts`).
        - Keyed by `output_index`; it keeps both `itemId` (`fc_…`) and `callId` (`:406-416`, `:438-449`).
        - The id used is `callId ?? itemId` (delta `:428`, final `:497-500`). `:420-423` can backfill `itemId`, so a stream with no `call_id` uses `fc_…` as the call id.
        - It never synthesizes an id (`:477-480`).
      - **Ollama native** (`ollama-cloud/src/native.ts`).
        - Emits whole calls only (`:195-197`).
        - Synthesizes `call.id ?? \`call_${index}_1\`` (`:256`), where `index` is the position in that frame's `tool_calls`. These ids repeat across frames and across turns.
      - **System One** (`systemone-provider.ts`) streams text only (`:100-103`) and rejects requests with tools (`:161-164`).
      - **Builtin** (`models/builtin.ts:28-48`) routes through the Chat codec.
      - **Mock** (`mock-provider.ts:8-22`) replays scripted ids verbatim.
      - **Every provider package** (bedrock, codex, openrouter, kilo, litellm, commandcode, hyper, opencode-go, anthropic, ollama-cloud openai route) goes through these three codecs via `RoutedProviderRoute.format`. There is no Converse or Gemini serializer.
      - **Kernel ingestion** (`provider-round.ts`).
        - Each delta is pushed to `toolDeltas` and emitted **at once** as `message.delta` with the raw id (`:448-452`).
        - Each whole call goes to `calls` and is emitted as `message.delta` (`:453-457`).
        - After the stream, `reconstructMissingToolCalls` (`helpers.ts:22-29`) adds delta-only calls. It dedupes **by comparing ids** (`seen = Set(calls.map(c => c.id))`).
        - `reconstructToolCallDeltas` (`models/events.ts:47-66`) groups deltas by `index` and never synthesizes ids.
        - There is no kernel index→id map.
    - **(b) Where the wire needs the provider's id back.**
      - The six known sites are unchanged:
        - Chat result `:367`, call `:393`
        - Messages result `:371`, call `:404`
        - Responses result `:284`, call `:302-307`
      - **Not in the plan's list:**
        - The Chat tool-result image label puts the id into user text: `` `Images returned by ${name} (${toolCallId}):` `` (`openai-chat.ts:235`).
        - The public per-message `serializeOpenAIChatMessage` (`:304-333`) and the `serializeMessage` hook (`:139`, `:216-217`) have no request context.
      - **Responses replay.**
        - `function_call` items are replayed **without** an item `id`, with `call_id` only (`:302-307`).
        - Encrypted reasoning items replay `rs_…` ids and no call id (`:338-356`).
        - `previous_response_id` is always stripped (`:169-171`).
        - So nothing on the Responses wire refers to a call except by `call_id`.
      - **Ollama native** sends no id: results send `tool_name` (`:96`) and calls send `{ function }` (`:116`). It confirms no change is needed.
      - **Shared place.** `createRoutedProvider`'s `serializeBody` (`routed-provider.ts:122-142`) does **not** cover direct callers of the exported `openAIChatBody`, `buildOpenAIChatBody`, `openAIResponsesBody` and `anthropicMessagesBody` (re-exported from `openai-compatible.ts:7-12`).
      - `provider-kit/conformance.ts:309-336` decodes wire bodies back into messages. Its `"call_1"` fallback at `:319` is unaffected, because the wire never carries a kernel-only id.
      - **Prefix-stability.**
        - `scorePrefixStability` (`prefix-stability-conformance.ts:150-180`) and `assertWirePrefixStable` (`:410-422`) run over fixtures whose ids are already unique (`:517-526`). The kernel keeps those ids and sets no `providerId`, so the bytes are unchanged.
        - A set `providerId` shows up in kernel-message JSON but is stable from turn to turn.
    - **(c) Kernel consumers keyed by call id.**
      - **Per run or per round.**
        - `resumedAsk` (`assemble.ts:124-143`): `pendingCalls` matched by `call.id` and `status === "ready"` at `:130`, legacy `pending.call.id` at `:132`, spend key `approvalId ?? call.id` at `:135`.
        - `resolveAskDecisions` (`:151-243`): result map by `call.id`, `consumedResumed` add at `:177`, new set per run at `:458`.
        - `RunController.outstanding` (`run-controller.ts:168`, set `:311`) is per run.
        - `decisions`, `gatedCalls` and `askResolutions` (`:403-405`) are per round, read at `:434-438` and again in `dispatchOne`.
        - `activeGatedRound`/`activeNestedRound` (`tool-round.ts:335-336`, `:206-207`) last per round until suspension.
        - The stall charge `byId` and the `id\0${call.id}` key (`:465-490`, which assumes "call ids never repeat" at `:483`), and the recent-call ring (`:494-498`, reset `assemble.ts:891`), are per run.
        - `beforeExecute` (`tool-round.ts:566-588`) marks the pending entry by `call.id` (`:571`, legacy `:580`).
        - **Same-turn duplicate ids** overwrite each other in all of these maps today. The second call gets the first's gate, decision and ask resolution, and only one synthetic answer.
      - **Durable effects.**
        - The key (`tools.ts:573-581` → `deriveToolEffectKey`, `tool-effects.ts:53-66`) hashes owner, `sessionId`, `runId`, `toolCallId`, `toolName` and `argumentsHash`. Records are stored under the owner (`:386-388`).
        - So a repeated id with the same arguments **in one run** replays the first call's stored result silently (`tools.ts:599` → `replayEffectResult` `:638-647`), or gives `ERR_PRISM_TOOL_EFFECT_UNKNOWN` when the first is still in flight.
        - There is no cross-run or cross-session collision.
      - **Ledger.**
        - `appendToolCallRecord` (`tools.ts:788-810`) gives each row a random PK plus `session_id`, `run_id` and `tool_call_id`.
        - The DDL (sqlite `ddl.ts:145-167`, postgres `:153-175`) has no unique constraint and no index on `tool_call_id`.
        - It cannot collide, and it cannot tell same-id calls apart.
      - **History repair and recovery.**
        - `repairUnansweredToolCalls` (`history-repair.ts:32-65`) matches answers by id. With a repeated id, an older unanswered call reads as answered.
        - `callsOwnedBySuspension` (`session.ts:1737-1747`) collects pending, legacy, nested and active-round ids.
        - `continue.ts` `unansweredTip` (`:53-70`) and `settleCall` (`:97-142`) rebuild the effect key from the stored `call.id`.
      - **Suspended state** (`agent-run-state.ts:30-46`, validated `:290-302`, `:317-330`) does not require unique ids. `agent-tool-dispatch.ts:71` takes the first match.
      - **Events.**
        - `message.delta` (blocks and deltas), `tool.started.call`, `tool.progress`/`tool.completed.toolCallId`, `decision.pending`/`decision.resolved.toolCallId` (`contracts-run-state.ts:47`) and `tool.end_run_ignored` (`run-controller.ts:195-200`).
        - Scope is whatever the subscriber covers.
      - **Rewrite.** `gateCall` builds `{ ...call, arguments: first.rewrite }` (`run-controller.ts:375`), so a rewrite cannot change `id` or `providerId`.
    - **(d) Package and host consumers** (for plan 244).
      - **Session-scoped, fine under the per-session rule.**
        - context-engineering: fold frontier `clearedToolCallIds` (`fold.ts:116-150`, in `SessionState` via `handler.ts:47-49,80,92`) and attention frontier `toolCallIds` (`attention.ts:293,446,670-697`).
        - context-files `nested.ts:91-122`.
        - observability `timeline.ts:168-213,461-488,748-750` (per projection) and `instrumentation.ts:505` (run-keyed).
        - delegate (keyed by `delegationId`; `activity.ts:57,113,119` forward child ids).
        - evals `trajectory.ts:613-636`.
        - Nested runs (`session.ts:1741-1746`).
      - **Collide across sessions** (agent-lifetime or handler-lifetime state keyed by the bare id):
        1. governance `pendingApprovals`, a `prism.state.agent` map (`governance/src/index.ts:238`, set `:260`, cleared `:266-292`);
        2. governance audit record ids `callId` and `${callId}:resolved` (`:254`, `:174-198`) in the agent-wide decision store, which throws `ERR_PRISM_POLICY_DUPLICATE` on a repeat (`policy/store.ts:62,108`). Under `audit.required` that is a deny. Unverified: if `tool.call` re-runs after a rewrite (the comment at `hooks-json/src/compile.ts:449-450`), one call appends the same id twice.
        3. hooks-json `callArguments`/`preToolUse` closure maps and the single `sessionId`/`runId` variables (`compile.ts:297-299`, `:451-469`, `:484`);
        4. AG-UI `createActivityFromToolProgressProjection`'s `last` map (`ag-ui/src/projectors.ts:136-160`), shared through handler options and never pruned;
        5. evals failure-injection `mutatingCallIds` (`evals/src/failure-injection.ts:28-48`), never cleared.
      - **Ids sent to external clients** (they would see `call_<uuid>` after a collision; `providerId` is available if one wants the vendor's):
        - hooks-json `tool_use_id` (`compile.ts:459,486`)
        - AG-UI mapper `ag-ui-mapper.ts:102,117,122,427`, `a2ui.ts:129`, `mcp.ts:59`, interrupts `handler.ts:428-454`
        - ACP `mapper.ts:57,76-78,170,183,308-313` and `serve.ts:204`
        - A2A `serve.ts:400-405`
      - **AG-UI A2UI** buffers stream deltas by `delta.id` (`a2ui.ts:201-219`). It loses Chat continuation deltas today, because they have no id. Task 2's index rewrite fixes that.
      - **Reference host.** Its mock scripts use ids that are unique within a session (`mock-seam.ts:7,14,33`; `fixtures/scripts.ts:9,17-18`; `long-session.ts:52,67`; `long-job.ts:52`; the memory scenarios). `w1` repeats only across separate sessions.
      - 164 test files assert a literal `toolCallId: "…"`.
    - **(e) External ingestion.**
      - **`observe`** (`run-controller.ts:588-650`). Per-run state is only `startedTools` (`:584`).
        - `tool.started` (`:601-613`) stores the vendor id verbatim. A duplicate overwrites it.
        - `tool.progress` with an unknown id emits `name: ""` (`:616`).
        - `tool.completed` (`:622-647`) deletes the entry.
        - `message` (`:595-599`) appends the message as-is.
      - **`ask`** (`:680-718`) builds `{ id: request.toolCallId }` (`:686`) and resolves with `consume: true` (`:710`). That uses plan 241's `resumedAsk` match, so **a driver resume depends on the vendor re-asking with the same id** (plan 241 Task 1 (g)).
      - **`bridgeTools().invoke`** (`driver-kit/bridge.ts:47-52`) passes the caller's call to `executeTools`. That path emits `tool.completed` itself; no `observe` is involved.
      - **No path sends `result.toolCallId` back to the vendor.**
        - driver-process (`transports/json-rpc.ts:39,60-70`; `driver.ts:157-159`) correlates by JSON-RPC id.
        - `examples/adapters/rpc-server.ts:152-160` returns `result.value` and may send an **empty** id (`String(call.toolCallId ?? "")`). For a durable tool, an empty id is refused by `validateText` (`tool-effects.ts:296`) → `execution_denied`.
        - The MCP server mints `randomUUID()` (`serve-tools.ts:200-205,228`).
      - **Driver conformance** (`testing/driver-conformance.ts:86-100,227-238,256-257,276,529-533`) checks event names and statuses by id. It does not check reused, unknown or empty ids.
    - **(f) Host-supplied history.**
      - `AgentInput` may be `Message | Message[]` with assistant `tool_call` blocks. `inputToMessages` (`helpers.ts:31-35`) passes them through. They are appended at `assemble.ts:419-426` (after `run.input`) and by steering (`session.ts:717,1385`).
      - The remote host accepts any message array (`remote/src/wire.ts:47-52` → `serve.ts:517,530`).
      - AG-UI validates client tool calls but forwards only the last user text (`ag-ui/src/input.ts:59-70,140-149`).
      - ACP, A2A, MCP server and channels pass text only.
      - The plan leaves host ids as given; the host owns them. They bypass the ingestion assigner.
      - **But they are appended after the run-start walk** (`rebuildHistory` is at `assemble.ts:380`, the input at `:426`), so a set built only in that walk misses them. See the Task 2 correction.
    - **(g) Stored sessions.**
      - There is no content JSON schema anywhere. `store-codecs` `persistence-schema.ts` is SQL only. SQLite and Postgres store `message` as one JSON blob (`store-codecs/src/index.ts:156-191`). JSONL `isMessage` checks only `role` and `content` (`jsonl-store.ts:659-663`). So `providerId` round-trips, and a stored call without it reads back exactly as today.
      - `prism_tool_calls` has no `providerId` column. It isn't needed: the ledger keys by kernel id.
      - `parseAgentRunState` (`agent-run-state.ts:270`, pendingCalls `:290-302`, `boundState` `:371-382`) keeps extra fields.
      - Bounds: `MAX_IDENTIFIER_BYTES` 512 for sessionId, runId and toolCallId (`tool-effects.ts:36-41,294-296`). `createId("call")` is `call_${randomUUID()}`, 41 bytes.
    - **(h) Plan 241 interaction.**
      - `resumedAsk` matches only a `ready` pending entry, and the `beforeExecute` mark spends it (`tool-round.ts:566-588`). The driver `ask` adds `consume: true`.
      - The resume claim is a `running` `run_checkpoint` with no call ids (`persist.ts:253-270`). It is appended with a forced tip check (`session.ts:823-893`, around `:1641`), and the resumed run keeps `stored.runId`.
      - Every id on the resume path comes from stored state:
        - `replayDurableNestedAndPending` (`tool-round.ts:616-656`)
        - `settleContinuationTip`
        - `decision.resolved` mapping (`session.ts:755-762`)
      - So the ingestion assigner never re-assigns on resume. Fresh provider turns after the replay are assigned as usual, which makes `resumedAsk` stricter. The tests in `resume-once.test.ts` (`:121-264`) are unaffected.
      - **The driver path is the exception.** The vendor's re-ask arrives under its own id and must reach the stored entry; see the Task 3 correction.
    - **(i) The uniqueness source.**
      - `rebuildHistory` runs once per run at `assemble.ts:380`, after `settleContinuationTip`. It goes `snapshot()` → `replaceHistory` → `repairUnansweredToolCalls`, which already visits every assistant `tool_call` block (`history-repair.ts:41-44`), so the set is built there.
      - The same path runs on mid-run compaction (`session.ts:1400`, `:1418`) and on checkout (`:1100`, `:1600`). The run's set must **grow** across those rebuilds, never be replaced.
      - `snapshot()` reads from the newest compaction on (`session.ts:1761`). Ids before it are invisible to the walk.
      - **Package state survives compaction with call ids in it:** the fold frontier `clearedToolCallIds` and the attention frontier. A new call that reused a pre-compaction id would have its fresh result folded away on the next request (`fold.ts:138-149`). The kernel cannot name packages, so it cannot seed the set from them.
    - **Corrections to Tasks 2–5:**
      - **Task 2, the id set.**
        - Assumed: the set is complete from the run-start walk, the run's ingested ids and the resumed state.
        - The code: it also appends host input and steering after the walk (`assemble.ts:426`, `session.ts:1385`), and packages keep pre-compaction ids.
        - Changes to: the set also takes the `tool_call` ids of every message the run appends; it grows across mid-run rebuilds; and **when the run's starting branch begins at a compaction checkpoint, every provider call is assigned `call_<uuid>`** (the wire still sends the provider's id, so request bytes are unchanged).
      - **Task 2, ingestion.**
        - Assumed: the assigner can run on calls and deltas as they arrive, with the rest unchanged.
        - The code: it emits `message.delta` with raw ids before the turn ends, Chat continuation deltas have no id, and `reconstructMissingToolCalls` dedupes by id.
        - Changes to: assign before each `message.delta` emit; rewrite every delta for an index to that index's assigned id; and dedupe in `reconstructMissingToolCalls` on assigned ids.
        - Same-response duplicates count as "earlier in the run" (the maps in (c) collide on them today).
      - **Task 2, codecs.**
        - Assumed: three call sites plus three result sites, and a lookup function.
        - The code: there is also the Chat image label (`:235`) and a public per-message serializer with no request context, and the exported `*Body` functions bypass `serializeBody`.
        - Changes to: one helper `toWireToolCallIds(messages)` returns the messages with each call's id and each answering result's `toolCallId` replaced by the provider id. It returns the same array when no call has a `providerId`. Each `*Body` function calls it before serializing any message.
      - **Task 3, the driver resume.**
        - Assumed: a vendor id already in the resumed suspension's state gets a new session id.
        - The code: driver resume depends on the vendor's re-ask matching the stored pending entry (`run-controller.ts:686,710`).
        - Changes to: an `ask` whose vendor id equals `providerId ?? id` of a `ready` pending entry of the resumed suspension maps to that entry's stored `call.id`. The stored call keeps the vendor id as `providerId` when they differ.
        - Also: a bridged `invoke`'s map entry is dropped when `invoke` returns (no `tool.completed` observe on that path), and an empty vendor id is always assigned.
      - **Task 4:** confirmed. The guard covers only the sync path (`session.ts:1287-1296`); the async `.catch` at `bus.ts:247-249` fires after `finally` resets the flag. Lines: `emitError` `bus.ts:123-137`, `observe` `:238-254`, guard field `session.ts:284`. There are no other users of `observingHookError`.
      - **Task 5:** confirmed.
        - Only the memory effect store exists; neither store-sqlite nor store-postgres implements `ToolEffectStore`.
        - `validateResult` checks ids **before** size (`tool-effects.ts:328` then `:352-361`), so the id normalization the task already requires is needed for the LIMIT branch to be reached at all.
        - The store throws LIMIT before `save`, so the claim stays valid.
        - LIMIT also covers "result must be JSON serializable" (`:357`); the fallback applies there too, and the tool did succeed.
        - The `complete` block is `tools.ts:492-500`. The `ToolEffectStore` contract (`contracts-protocol.ts:711-742`) says nothing about size today.
    - **Security (for plan 244):**
      - Under the per-session rule, no **kernel** consumer collides across sessions. Effect keys and ledger rows carry the session and run; the maps are per run.
      - The five package and host consumers listed in (d) still collide across sessions and must key by session id plus call id: governance `pendingApprovals`, governance audit record ids, hooks-json maps, the AG-UI progress projector and evals failure-injection.
      - Plan 244 should also check whether a rewrite re-runs `tool.call` and appends the governance audit id twice.

- [x] Task 2: Session-unique call ids at provider ingestion; the provider's id kept for the wire
  - Acceptance Criteria:
    - Functional:
      - `ToolCallContent` and `ToolCallDeltaContent` gain `readonly providerId?: string` (`src/contracts-core/content.ts:89-113`). `id` keeps its name and type; its documented meaning becomes "unique within the session; assigned by the kernel".
      - In `generateProviderTurn` (`provider-round.ts:444-463`), each `tool_call` event and each `tool_call_delta` that first names an id for its `index` passes through one id assigner. The assigner keeps the provider's id when it is not in the run's id set; otherwise it assigns `createId("call")` (`src/ids.ts:4`) and sets `providerId` to the provider's id. Every id it returns joins the set.
      - The run's id set holds:
        - every call id on the branch the run starts from, built in the pass that already walks it (`rebuildHistory` → `repairUnansweredToolCalls`, `assemble.ts:380`, Task 1 (i));
        - the `tool_call` ids of every message the run appends itself: host input after `run.input` (`assemble.ts:426`) and steering (`session.ts:1385`), Task 1 (f);
        - every id ingested earlier in the run, including earlier calls of the same response;
        - every call id the resumed suspension's state owns (`pendingCalls[].call.id`, legacy `pending.call.id`, `nestedRuns[].toolCallId`).
      - The set grows across the run's later rebuilds (mid-run compaction `session.ts:1400`, `:1418`; checkout); it is never replaced by a rebuild.
      - (Task 1 (i).) When the run's starting branch begins at a compaction checkpoint (`snapshot()` reads from the newest compaction on, `session.ts:1761`), ids before it are invisible, while package state (the context-engineering fold and attention frontiers) still holds them. In that case every provider call is assigned `call_<uuid>`, with `providerId` set. Request bytes are unchanged, because the wire sends `providerId`.
      - Deltas and whole calls agree.
        - The assigner runs **before** each `message.delta` emit (`provider-round.ts:448-457`).
        - A `tool_call_delta` for an `index` gets its id once. Every later delta for that index, including Chat continuation deltas that carry no id (`openai-chat.ts:532`), is rewritten to the same `id` and `providerId`.
        - A whole `tool_call` whose provider id matches the provider id of a delta index not yet consumed takes that index's assigned id; otherwise it is assigned as above.
        - `reconstructMissingToolCalls` (`helpers.ts:22-29`) dedupes on the assigned ids and produces calls with them.
        - `message.delta` events carry the assigned id.
      - A provider-hosted call (`authority: "provider-hosted"`) is assigned the same way and keeps `providerId`.
      - Ids are never re-assigned on resume, continue, fork, or replay: those paths read calls from the store.
      - Codecs send `call.providerId ?? call.id` for each assistant tool call (`openai-chat.ts:393`, `anthropic-messages.ts:404`, `openai-responses.ts:302-307`). For each tool result they send the `providerId ?? id` of the assistant call it answers (`openai-chat.ts:367`, `anthropic-messages.ts:371`, `openai-responses.ts:284`), and the same applies to the Chat tool-result image label (`openai-chat.ts:235`).
      - This is done by one provider-kit helper, `toWireToolCallIds(messages)`. It returns the messages with each call's id and each answering result's `toolCallId` replaced by the provider id, and the same array when no call has a `providerId`. Each exported `*Body` function (`openAIChatBody`, `buildOpenAIChatBody`, `openAIResponsesBody`, `anthropicMessagesBody`) calls it before serializing any message, not only `routed-provider.ts` `serializeBody`. The per-message `serializeOpenAIChatMessage` and the `serializeMessage` hook therefore see wire ids (Task 1 (b)).
      - A result whose call is not in the request (compacted away) sends its `toolCallId` unchanged.
      - The Ollama native wire sends no id (`native.ts:90-98`, `:115-116`) and needs no change; the review confirms it.
      - The reference host (`apps/prism-agent`) scripts unique ids on the mock provider, so its scenarios are unchanged; `bun run --filter @arnilo/prism-agent test` stays green. No retired names: `ToolCallContent.id` keeps its name.
      - With plan 241 landed, probe B (`call_0` on every turn, one `allow_once`) executes the tool once even with 241's consume-once rule disabled in a test double: the second `call_0` is a different call.
    - Performance: One `Set` lookup per ingested call; the set is built in an existing history pass, never by a new per-turn scan. Request bytes are byte-identical to today for a session whose provider ids are unique (checked by the prefix-stability conformance suite and the codec golden tests).
    - Code Quality: One assigner (`src/agent-session/tool-call-ids.ts`, new) and one wire-id helper (`src/provider-kit/tool-call-ids.ts`, new); no codec carries its own mapping. No alias for the old behavior.
    - Security: The id a hook, a resume decision, an effect key, or the ledger sees names one call in the session. `providerId` is the provider's string and is never used as a kernel key. A rewrite in `tool.call` cannot change `id` or `providerId` (`run-controller.ts:356` spreads the call and replaces only `arguments`); a test pins it.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session/provider-round.ts:444-463`; `src/agent-session/helpers.ts:18-29`; `src/models/events.ts:39-66`
      - `src/provider-kit/codecs/openai-chat.ts:361-399`, `:523-535`, `:570-572`; `anthropic-messages.ts:258-331`, `:365-404`; `openai-responses.ts:280-310`, `:405-450`
      - `src/agent-session/session/assemble.ts:120-137` (`resumedAsk`), `src/tools.ts:563-600` (effect key), `src/agent-session/history-repair.ts:32-56`
      - `src/testing/prefix-stability-conformance.ts` (request bytes stay stable)
      - Task 1's note
    - Options Considered:
      - Always assign `call_<uuid>` — rejected: about 164 test files and the reference host's scenarios assert scripted provider ids through a run (`rg -l 'toolCallId: "' --glob '**/__tests__/**'`), host protocols (AG-UI, ACP) would show a new id for every call, and it buys only cross-session uniqueness, which no kernel consumer needs (every kernel key is per session or per run, Task 1 (c)).
      - Send the kernel id on the wire for both the call and its result — rejected: request bytes change for every session (prompt-cache prefixes and recorded wire fixtures), and provider-side references to the provider's ids (Responses items) would break.
      - Carry `providerToolCallId` on every `ToolResultContent` — rejected: results are built in many places (dispatch, synthetic repair rows, rejected replays, dispose, drivers); a lookup from the request's assistant calls covers all of them in one place.
      - Make each codec unique-ify its own ids — rejected: Ollama, custom providers and future codecs would each need it; ingestion is the one place every provider passes.
    - Chosen Approach:
      - Assign at ingestion, keep the provider's id when it is already unique, map back on the wire in one helper.
    - API Notes and Examples:
      ```ts
      // turn 1: provider emits call_0 → { type: "tool_call", id: "call_0", name: "write", arguments: {...} }
      // turn 2: provider emits call_0 again
      { type: "tool_call", id: "call_6f1c…", providerId: "call_0", name: "write", arguments: { … } }
      // provider-kit, called first in every *Body function:
      const messages = toWireToolCallIds(request.messages); // same array when no call has providerId
      ```
    - Files to Create/Edit:
      - `src/contracts-core/content.ts`: `providerId` on both types, `id` doc comment
      - `src/agent-session/tool-call-ids.ts`: new assigner (per-run set, delta index map)
      - `src/agent-session/session/provider-round.ts`, `src/agent-session/helpers.ts`: use the assigner
      - `src/agent-session/history-repair.ts` or the run-start path Task 1 (i) names: build the id set in the existing pass
      - `src/agent-session/session/assemble.ts`: seed the set with the resumed state's ids
      - `src/provider-kit/tool-call-ids.ts`: new `toWireToolCallIds(messages)`; `src/provider-kit/index.ts`: export
      - `src/provider-kit/codecs/openai-chat.ts`, `anthropic-messages.ts`, `openai-responses.ts`: wire ids (these files carry uncommitted Bedrock work today; rebase on whatever has landed)
      - `src/__tests__/tool-call-ids.test.ts`: new, holding the ingestion cases and the wire-id cases for all three codecs (one file instead of one case per codec test file; the codec and prefix-stability suites run unchanged and stay green)
      - Fixtures that relied on a repeated provider id (executed): `packages/extensions/context-engineering/src/__tests__/attention-durable.test.ts`, `packages/hosts/a2a/src/__tests__/serve.test.ts`, `src/__tests__/session-tail-snapshot.test.ts`; export inventories `src/__tests__/provider-kit.test.ts`, `src/__tests__/public-export-contract.test.ts`
      - `scripts/compat-baseline/arnilo__prism.txt`: additive (`providerId?` on two types, `toWireToolCallIds`)
      - `packages/hosts/host-builder/data/api.json`: regenerate with `bun scripts/host-builder-index.mjs`
      - `docs/tools.md`, `docs/events.md`, `docs/provider-kit.md`, `CHANGELOG.md`
    - References:
      - REPORT §3.4; probe `kernel-run/p1b.ts` (case B); kernel-run S1 (fixed by plan 241; this task removes the provider-id trigger); providers P13 (Ollama ids, plan 257) and providers P12 (Chat delta merge, plan 257) stay separate fixes
  - Test Cases to Write:
    - `repeated_provider_call_id_gets_a_new_session_id` (probe B first): two turns both emit `call_0`; the second call's `id` differs and its `providerId` is `call_0`. Fails if the assigner keeps the provider id.
    - `allow_once_does_not_cover_a_later_call_with_the_same_provider_id`: probe B end to end, one execution and a second `decision.pending`. Fails if ids collide.
    - `same_turn_duplicate_provider_ids_are_two_calls`: one assistant message with two `call_0_1` calls (the Ollama shape) dispatches two calls and appends two results.
    - `unique_provider_ids_are_kept_unchanged`: a session with `c1`, `c2` keeps them and sets no `providerId`. Fails if the assigner always mints.
    - `delta_and_whole_call_share_one_assigned_id`: deltas for index 0 then the whole call carry the same assigned id.
    - `wire_sends_provider_ids_for_call_and_result` (Chat, Messages, Responses): the request body after a collision contains `call_0` for both the call and its result, never the kernel id.
    - `request_bytes_unchanged_without_collisions`: golden body for a fixture with unique ids is byte-identical to the pre-change golden.
    - `stored_session_without_provider_id_replays_unchanged`: a branch written before this plan serializes to the same body.
    - `resume_does_not_reassign_ids`: a suspended call resumes under its stored id.
    - (Added by Task 1.) `chat_continuation_deltas_carry_the_assigned_id`: Chat deltas after the first for an index (no chunk id) carry the assigned id; `message.delta` never shows the raw id after a collision.
    - (Added by Task 1.) `whole_call_after_deltas_is_not_duplicated`: Chat deltas plus the final whole call for one index yield one call.
    - (Added by Task 1.) `host_input_tool_call_ids_join_the_set`: an input message carrying an assistant call `call_1`, then a provider `call_1`, gives the provider call a new id.
    - (Added by Task 1.) `calls_after_a_compaction_are_always_assigned`: on a branch that starts at a compaction checkpoint, a provider id never seen in the snapshot still gets `call_<uuid>` with `providerId`; the request body still sends the provider id.
    - (Added by Task 1.) `chat_image_label_uses_the_wire_id`.
    - `durable_effect_runs_for_a_repeated_identical_call`: two `call_0` calls with the same arguments in one run each execute (today the second replays the first's effect record).
    - `rewrite_cannot_change_call_id`.
    - Plan 241's tests for kernel-run S1 and K1 stay green.
    - Loop conformance (`src/testing/loop-conformance.ts`) and prefix-stability conformance pass, from the default loop and from a custom loop that calls `controller.turn()`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the meaning of `ToolCallContent.id`, a new field, the codec wire rule
    - Docs pages to create/edit:
      - `docs/tools.md`: a "Tool-call ids" paragraph (unique per session, when `providerId` is set, that hosts and packages key per session)
      - `docs/events.md`: `tool.started`/`message.delta` carry the session id; `providerId` when it differs
      - `docs/provider-kit.md`: codecs send `providerId ?? id`; `toWireToolCallIds` for custom codecs
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed (security-relevant)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-06):
    - **What changed.**
      - `ToolCallContent.providerId?` and `ToolCallDeltaContent.providerId?` (`src/contracts-core/content.ts`), with the new meaning of `id` in its doc comment.
      - `src/agent-session/tool-call-ids.ts` (new): `RunToolCallIds` (the run set, `assignAllCalls()`, `pick`) and `TurnToolCallIds` (per provider turn: `delta()`, `call()`, `commit()`). A turn's ids join the run set only at `commit()`, after the stream is accepted, so a failed attempt that a retry repeats keeps its provider id. An empty provider id is always assigned. Unchanged blocks are returned as the same object, so stored JSON keeps its bytes.
      - `provider-round.ts`: every `tool_call_delta` and `tool_call` passes the turn assigner before its `message.delta`; `toolDeltas` now holds the rewritten `ToolCallDeltaContent`. `reconstructMissingToolCalls` (`helpers.ts`) dedupes on assigned ids and carries `providerId` over from the deltas (the public `reconstructToolCallDeltas` and the `ProviderEvent` delta type are unchanged).
      - The set: created in `assembleRoundContext` before `settleContinuationTip`/`rebuildHistory`, seeded with the resumed state's `pendingCalls`, legacy `pending` and `nestedRuns` ids; `repairUnansweredToolCalls` gains an optional third argument `callIds` that its existing walk feeds (`replaceHistory` passes `session.activeToolCallIds`, so mid-run compaction and checkout grow the set); `appendMessage` adds the calls of every message the run appends (host input, steering); `rebuildHistory` sets `assignAllCalls()` when the snapshot holds a compaction entry (one `some` over the snapshot's entries per rebuild); `cleanupRun` clears it. `SessionHost.activeToolCallIds` is the handle Task 3 reuses.
      - `src/provider-kit/tool-call-ids.ts` (new): `toWireToolCallIds(messages)` (exported) and the internal `withWireToolCallIds(request)`, called first in `openAIChatBody` (so `buildOpenAIChatBody`), `openAIResponsesBody` (so `buildOpenAIResponsesBody`) and `anthropicMessagesBody`; `mapMessages`, `serializeMessage`, `applyCacheControl` and the Chat image label see wire ids. No provider package serializes call ids outside these codecs (checked: no `toolCallId`/`tool_call_id`/`tool_use_id` under `packages/providers`).
      - Docs: `docs/tools.md` `### Tool-call ids`; `docs/events.md` (`message.delta`, `tool.started` rows); `docs/provider-kit.md` `### Tool-call ids on the wire` and the inventory row; `CHANGELOG.md` Unreleased (Security, behavior-changing).
    - **Fixtures that relied on a repeated id.** Three tests passed only because a provider repeated an id across runs or processes; each now scripts what it meant: the attention-durable reopened agent answers text only (its re-scripted `c1` was a new call, so the fold summarized its new result); the A2A restart test shares the provider's script position across restarts (its fresh script asked for `call-1` again after the resume, a new call that asked again); the tail-snapshot resume test asserts the stored pending id (its branch starts at a compaction, so `call-1` is assigned).
    - **Tests.** `src/__tests__/tool-call-ids.test.ts`: 19 pass (the id cases run from the default loop and from a custom loop calling `executeTools`); with the assigner disabled 11 of them fail. `request_bytes_unchanged_without_collisions` checks that `toWireToolCallIds` returns the same array without a `providerId` and that a collided branch serializes byte-identically to the branch as the provider issued it, for all three codecs; the prefix-stability and codec golden suites pass unchanged. `allow_once_does_not_cover_…` checks that the second `decision.pending` names a different `toolCallId` and the tool runs once; it does not disable plan 241's consume-once rule in a test double: both rules stop the second execution, and the different id is what this task adds.
    - **Compat baseline** (`scripts/compat-baseline/arnilo__prism.txt`, additive only): `ToolCallContent` and `ToolCallDeltaContent` gain `readonly providerId?: string`; `./provider-kit toWireToolCallIds function toWireToolCallIds(messages: readonly Message[]): readonly Message[]`. The same `--update-baseline` run also rewrote `arnilo__prism-ai.txt` (Bedrock), `-tools.txt` (plan 242) and `-extensions.txt` from other plans' uncommitted work already in the tree; none from this task. The gate's remaining items are the known plan-252 ones (`ranges` bumps, kernel and bundle budgets). `packages/hosts/host-builder/data/api.json` regenerated; `--check` fresh.
    - **For Task 3.** Reuse `session.activeToolCallIds` (`RunToolCallIds.pick(providerId, used)` plus `add`), so external ids share the run set with provider ids. **For plan 244.** No change to Task 1's list: the five cross-session consumers still key by bare id.
    - **Checks.** `bun run typecheck` clean; biome clean on every touched file. `bun test src`: 7,586 pass. The 5 failures under load (browser `mock.module` interference, `examples_demos_run_to_completion…` 60 s timeout, `validates a large argument object quickly`, `hard_deny_decision_budget`) pass in isolation. `--filter @arnilo/prism-ai` and `@arnilo/prism-agent` exit 0. In `@arnilo/prism-hosts` 3 failed and in `@arnilo/prism-extensions` 1 failed, all timing tests (Discord heartbeat, `prism_api` < 50 ms, `remote_conformance_passes_on_stdio` 10 s, `worst_case_input_scans_inside_the_budget`); they ran beside the kernel suite and pass in isolation. `docs.test.ts` 69 pass; `host-builder-index --check` fresh. Plan 241's `resume-once.test.ts` stays green.

- [x] Task 3: The same id rule for external agents
  - Acceptance Criteria:
    - Functional:
      - `RunController` keeps, per run, a map from a vendor's call id to the session id it was given. The first of `ask(request)`, `observe({ kind: "tool.started" })`, or a bridged `invoke(call)` that names a vendor id assigns the session id by Task 2's rule (same run set); later `tool.progress`/`tool.completed` activity for that vendor id uses it. The entry is dropped at `tool.completed`, so a vendor that reuses an id later in the run gets a new session id.
      - `message` activity (`run-controller.ts:591-595`) rewrites tool-call blocks and tool-result `toolCallId`s through the same map before the append. (Executed: the controller also keeps the last completed mapping per vendor id, so a `message` that reports the call or its result after `tool.completed` still matches it; a tool-call block matches a completed mapping once, so a vendor that reports calls only through messages gets a new id on each reuse.)
      - `bridgeTools(...).invoke` returns the result with the vendor's id (`toolCallId` restored), so the vendor sees its own id; `tool.*` events, hooks, and the ledger see the session id.
      - An unknown vendor id on `tool.progress`/`tool.completed` keeps today's behavior (the progress name falls back to `""`, `run-controller.ts:616`).
      - (Task 1 (e), (h).) Driver resume: an `ask` whose vendor id equals `providerId ?? id` of a `ready` pending entry of the resumed suspension maps to that entry's stored `call.id`, never to a new id, because plan 241's driver resume depends on the vendor's re-ask matching the stored entry (`run-controller.ts:686`, `:710`). When the session id differs from the vendor id, the call the kernel stores (and suspends on) carries the vendor id as `providerId`. Each stored entry is claimed once per run, so a later reuse of the vendor id is a new call. (Executed: this path applies to a vendor-side tool. For a tool registered in Prism, the kernel's resume replay runs the approved call itself and its `beforeExecute` mark spends the entry, as before this plan.)
      - A bridged `invoke`'s map entry is dropped when `invoke` returns: `executeTools` emits `tool.completed` itself, and no `observe` follows on that path.
      - An empty vendor id (`examples/adapters/rpc-server.ts:156` can send `""`) is always assigned a session id.
      - Lines today: `observe` `run-controller.ts:588-650`, `startedTools` `:584`, `ask` `:680-718`.
    - Performance: One map lookup per external activity.
    - Code Quality: The map lives in the controller's per-run state next to `startedTools`; the assigner from Task 2 is reused.
    - Security: `tool.call` gates, governance, and hooks-json see one id per external call, so a vendor's low-entropy ids cannot replay a decision.
  - Approach:
    - Documentation Reviewed:
      - `src/loop/run-controller.ts:585-700`; `src/loop/types.ts:40-90`; `src/driver-kit/bridge.ts:47-52`; `packages/hosts/driver-process/src/transports/json-rpc.ts:60-70`, `driver.ts:157`
      - Task 1 (e)
    - Options Considered:
      - Leave external ids as given — rejected: the same gates and package caches fire on them.
      - Map in each driver adapter — rejected: the controller is the one seam every driver passes, and the kernel would still need the rule for custom external loops.
    - Chosen Approach:
      - One per-run map in the controller.
    - API Notes and Examples:
      ```ts
      await run.ask({ toolCallId: "1", name: "shell", args, effects }); // gate sees id "1" (new in this run)
      run.observe({ kind: "tool.completed", toolCallId: "1", status: "finished" });
      await run.ask({ toolCallId: "1", name: "shell", args, effects }); // reused later: gate sees "call_…", providerId "1"
      ```
    - Files to Create/Edit:
      - `src/loop/run-controller.ts`, `src/driver-kit/bridge.ts`
      - `src/agent-session/tool-call-ids.ts` (`RunToolCallIds.external`), `src/agent-session/session/assemble.ts` (the `externalCallId` seam) (executed)
      - `src/__tests__/external-tool-call-ids.test.ts`: new
      - `packages/hosts/host-builder/data/api.json`, `errors.json`: regenerate (executed)
      - `docs/loop.md` (external activity), `docs/drivers.md` (tentative: only if it describes ids), `CHANGELOG.md`
    - References:
      - REPORT §3.4; Task 1 (e)
  - Test Cases to Write:
    - `external_reused_vendor_id_gets_a_new_session_id`: `ask` with id `1`, complete it, `ask` with `1` again; the second gate payload has a different id. Fails without the map.
    - `external_progress_and_completion_follow_the_mapped_id`.
    - `bridged_invoke_returns_the_vendor_id`.
    - `external_message_activity_rewrites_call_and_result_ids`.
    - (Added by Task 1.) `driver_resume_reask_matches_the_stored_call`: the first run's vendor id collides and is assigned; after `allow_once` and resume, the vendor re-asks with its own id and the call runs once without a new `decision.pending`.
    - (Added by Task 1.) `empty_vendor_id_is_assigned`.
    - Driver conformance (`src/testing/driver-conformance.ts`) and the driver-process suite pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the ids external activity is reported under
    - Docs pages to create/edit:
      - `docs/loop.md`: one paragraph on external ids
      - `docs/drivers.md`: tentative, same paragraph if the page discusses ids
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-06):
    - **What changed.**
      - `RunToolCallIds.external(vendorId, resumedCalls)` (`src/agent-session/tool-call-ids.ts`): a vendor id that names a resumed suspension's ready call (`providerId ?? id`) gets that call's stored id, claimed once per run; any other id goes through Task 2's `pick` (an empty id or one already in the run set → `call_<uuid>` with `providerId`; a branch that starts at a compaction → always assigned) and joins the set.
      - `RunControllerInternals.externalCallId?(vendorId)` (optional; absent → ids pass as given) and the exported type `ExternalCallId` (`src/loop/run-controller.ts`). `assemble.ts` implements it over `session.activeToolCallIds`' run set and the resumed state's `ready` `pendingCalls` plus legacy `pending`.
      - The controller keeps `liveIds` (vendor id → session id, from the first `ask` / `tool.started` / `message` tool-call block / bridged `invoke` until `tool.completed`) and `settledIds` (the last completed mapping per vendor id, for a `message` that arrives after completion). `startedTools` is keyed by session id. `tool.started` carries `providerId` when assigned; `tool.progress` / `tool.completed` and the `ToolResult` use the mapped id; an unknown id passes through (`name: ""`).
      - Bridged `invoke`: a kernel-internal `invokeExternalTool(controller, call, origin)` in `run-controller.ts` (a `WeakMap` beside `settlers`, not exported from `./loop`), called by `bridgeTools(...).invoke`. It runs the call under its session id, returns the result with the vendor's `toolCallId`, and settles the mapping in `finally`. A controller the kernel did not build runs `executeTools` with the id as given. No public API change; the compat gate shows no diff.
      - Docs: `docs/loop.md` Driver primitives (a "Tool-call ids" bullet), `docs/drivers.md` (`bridgeTools` paragraph), `CHANGELOG.md` Unreleased (Security, behavior-changing). `host-builder` `api.json`/`errors.json` regenerated (line shifts and Task 2's doc links); `--check` fresh.
    - **Findings.** The driver-resume re-ask only reaches the stored entry for a vendor-side tool: for a tool registered in Prism, `replayDurableNestedAndPending` executes the approved call before the loop runs, and `beforeExecute` marks the entry `dispatched`, so a re-ask is a fresh call that asks again (plan 241's behavior, unchanged). The test uses a vendor-side `shell`. **For plan 244:** governance and hooks-json now see the session id for external calls too, so the per-session-plus-call-id keying from Task 2 covers drivers; the five cross-session consumers in Task 1's list are unchanged.
    - **Tests.** `src/__tests__/external-tool-call-ids.test.ts`: 7 pass (the six listed plus `an_id_in_flight_keeps_its_session_id`); with the seam answering the vendor id unchanged, 6 of them fail. Driver primitives, run-controller, Task 2's `tool-call-ids`, `resume-once`, `loop-state`, `tool-round-settlement`, `src/driver-kit`, `src/testing` (driver conformance included): 164 pass. `external-agent-example`, `public-export-contract`, `driver-conformance`: 46 pass. `packages/hosts/driver-process` + `packages/hosts/mcp-server`: 187 pass. `docs.test.ts`: 69 pass.
    - **Checks.** `bun run typecheck` clean; biome clean on every touched file. `bun scripts/release.mjs gate`: only the known plan-252 items (`ranges` bumps, kernel and bundle budgets), no compat diff. `bun test src` (it also matches `packages/*/src`): 7,593 pass, 5 fail. Browser `mock.module` interference (2) passes in isolation. The prism-agent `host_adapter_passes_adapter_conformance` needs 5.8 s, so it fails only under bun's 5 s default; the app's `test` script runs with `--timeout=0`. Two fail in isolation too, and neither touches the changed code: the coding `leak-processes` test (200 spawns against a 5 s timeout) and the governance field-policy microbenchmark (both in packages with other plans' uncommitted work).

- [x] Task 4: A failing `hook.error` observer never raises another `hook.error`
  - Acceptance Criteria:
    - Functional:
      - In the bus's `observe` (`src/hooks/bus.ts:238-254`; `emitError` `:123-137`; Task 1), when the hook being dispatched is `hook.error`, a synchronous throw and a rejected promise from a handler are both dropped: no `emitError`, on either path.
      - Every other observe hook keeps today's behavior: a throw or rejection emits one `hook.error`.
      - The session-level re-entry guard (`observingHookError`, `src/agent-session/session.ts:284`, `:1287-1296`) is deleted; the bus rule covers the sync path it guarded and the async path it missed.
      - Scenario (probe `kernel-run/p5b.ts`): a `run.started` observer that throws, plus an async `hook.error` observer that always throws. Today the second observer is dispatched 200,000 times while a 50 ms timer never fires. After the fix it is dispatched once and the run settles.
    - Performance: Removes an unbounded event loop; no added cost.
    - Code Quality: One rule in one place; the private guard is removed, not kept beside it.
    - Security: A down telemetry sink cannot starve the event loop or flood other sessions' subscribers with `hook.error`.
  - Approach:
    - Documentation Reviewed:
      - `src/hooks/bus.ts:118-133` (`emitError`), `:240-252` (`observe`); `src/agent-session/session.ts:1248-1261`
      - `docs/hooks.md:104`, `:128-131`; `docs/events.md:77`
    - Options Considered:
      - Extend the session guard to cover the async path (hold the flag until the promise settles) — rejected: the flag is per session and time-based; a concurrent `hook.error` from another source would be dropped while it is set.
      - Report the dropped failure once as a `package.status` note — rejected: the observer is already failing on every error; a note per failure is the same flood in another channel.
    - Chosen Approach:
      - A `hook.error` handler's own failure is never reported as `hook.error`.
    - API Notes and Examples:
      ```ts
      hooks.on("hook.error", async () => { throw new Error("sink down"); }); // dropped, never re-reported
      ```
    - Files to Create/Edit:
      - `src/hooks/bus.ts`, `src/agent-session/session.ts`
      - `src/__tests__/hook-bus.test.ts`: new cases
      - `docs/hooks.md` (the observe row and the paragraph at `:128-131`), `CHANGELOG.md`
    - References:
      - kernel-run K2; probes `kernel-run/p5b.ts`, `kernel-run/p5.ts` (case f)
  - Test Cases to Write:
    - `async_hook_error_observer_rejection_does_not_loop` (probe p5b first): counts dispatches; fails with the old bus.
    - `sync_hook_error_observer_throw_is_dropped`.
    - `other_observer_rejection_still_emits_hook_error`.
    - `hook_error_observer_failure_after_run_end_does_not_fire_again` (probe p5 case f: with a 1 ms await in the handler, no dispatch after the run ends).
    - Hook catalog coverage (`src/__tests__/hook-catalog-coverage.test.ts`) stays green from the default loop and a custom loop.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a `hook.error` observer's failure is no longer reported
    - Docs pages to create/edit:
      - `docs/hooks.md`: state the rule in the observe row and the paragraph
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-06):
    - **What changed.**
      - `src/hooks/bus.ts` `observe`: when the dispatched hook is `hook.error`, the reporter passed to `emitError` is `undefined` on both the sync `catch` and the async `.catch`, so a `hook.error` observer's throw or rejection is dropped. Every other observe hook still emits one `hook.error` per failure.
      - `src/agent-session/session.ts`: the `observingHookError` field, its doc comment and the guard in `observe` are deleted; `observe` is now one call to `hooks().observe(...)`. No other user of the field existed.
      - Docs: `docs/hooks.md` (the observe row and the observe paragraph state the exception); `CHANGELOG.md` Unreleased (Fixed). `docs/events.md:77` needed no change: it describes delivery, which is unchanged. No export moved; no retired public name.
    - **Findings.** None for Task 5 or later plans. `src/hooks/bus.ts` has an import-order biome finding that is already at HEAD (not touched here).
    - **Tests.** `src/__tests__/hook-bus.test.ts`: five new cases — `sync_hook_error_observer_throw_is_dropped`, `async hook.error observer rejection is dropped by the bus`, `other_observer_rejection_still_emits_hook_error`, and in a new session-level `describe` (probes p5b and p5 case f) `async_hook_error_observer_rejection_does_not_loop` (dispatches once, the 50 ms timer fires, run `completed`) and `hook_error_observer_failure_after_run_end_does_not_fire_again`. With the bus reverted to report `hook.error` failures (session guard already removed), 4 of them fail (the async one is capped at 1,000 dispatches so it fails instead of hanging); with the fix the file and `hook-catalog-coverage.test.ts` pass 60/60.
    - **Checks.** `bun run typecheck` clean. `bun test ./src/` (kernel only): 2,399 pass, 0 fail. A broader `bun test src/__tests__/` run (it also matches `packages/*/src`) hit its 300 s timeout; its only failures were the known unrelated ones from Task 3's notes (`host_adapter_passes_adapter_conformance` under bun's 5 s default, two browser `mock.module` interference cases). Biome clean on the new tests; `bus.ts` import order as noted above. No export moved, so no compat-baseline diff and no retired-name sweep.

- [x] Task 5: A large result from a durable-effect tool is a success
  - Acceptance Criteria:
    - Functional:
      - In `dispatchToolCallInScope` (`src/tools.ts:492-500`), when `effect.store.complete({ ..., result })` throws a `ToolEffectError` with code `ERR_PRISM_TOOL_EFFECT_LIMIT`, the kernel calls `complete` again on the same claim without `result`, then returns the tool's real result, emits `tool.completed { status: "finished" }`, and appends the ledger row as for any success.
      - Any other `complete` failure, and a failure of the second `complete`, keep today's unknown-effect path (`finishUnknownEffect`).
      - Before `complete`, the result's `toolCallId` and `name` are set to the call's (`mediatedCall.id`, `mediatedCall.name`), so `validateResult` (`src/tool-effects.ts:323-330`) cannot refuse a tool that returned another id. The same normalized result is what the branch receives. `validateResult` checks ids before size (`:328`, then `:352-361`), so without this step the LIMIT branch is never reached for such a tool (Task 1).
      - `ERR_PRISM_TOOL_EFFECT_LIMIT` also covers "tool result must be JSON serializable" (`tool-effects.ts:357`); the fallback applies there too (the tool succeeded). Only the memory effect store implements `ToolEffectStore` today; the contract text (`src/contracts-protocol.ts:711-742`) gains the size-refusal sentence.
      - A replay of an effect completed without a result keeps today's answer: `ERR_PRISM_TOOL_EFFECT_COMPLETED` "tool effect already completed without replayable result" (`tools.ts:638-642`).
      - The `ToolEffectStore` contract says a store that refuses a result for size throws `ToolEffectError("ERR_PRISM_TOOL_EFFECT_LIMIT")` before writing and leaves the claim valid; the store conformance kit checks it.
      - Scenario (probe `kernel-run/p6.ts` case h): a `deploy` tool with `effect: { kind: "external_mutation", idempotency: "optional" }`, a memory effect store, and ownership `{ tenantId: "t1" }`. Called with `size: 100000` it returns 100,000 characters. Today the side effect happens and the model receives `ERR_PRISM_TOOL_EFFECT_UNKNOWN: tool effect outcome requires reconciliation`, with the record left `unknown`; the 10-character call beside it is fine. After the fix the model receives the 100,000 characters and the record is `completed`.
    - Performance: One extra store write only when the first is refused for size.
    - Code Quality: The size fallback is one branch in the existing `complete` block; no new store method.
    - Security: An oversize result is never stored past the cap; "unknown" stays reserved for a store that may or may not have written.
  - Approach:
    - Documentation Reviewed:
      - `src/tools.ts:476-560`, `:563-647`, `:666-720`; `src/tool-effects.ts:13-41`, `:148-163`, `:318-335`
      - `src/contracts-protocol.ts:711-735` (`ToolEffectStore`); `src/testing/tool-effect-store-conformance.ts`
      - `docs/tools.md:185-200` (durable effects and interruption)
    - Options Considered:
      - Store a truncated result — rejected: a replay would hand the model a cut result as if it were the real one.
      - Store a `resultRef` — rejected: the kernel has no blob store to write the result to; tool result offload is plan 276 (kernel-run K11).
      - Raise the 64 KiB cap — rejected: any cap has the same edge.
    - Chosen Approach:
      - Complete without the result on a size refusal and return the real result.
    - API Notes and Examples:
      ```ts
      try { record = await store.complete({ ...t, result }); }
      catch (error) {
        if (!(error instanceof ToolEffectError && error.code === "ERR_PRISM_TOOL_EFFECT_LIMIT")) return finishUnknownEffect(/* … */);
        record = await store.complete({ ...t }); // no result; failures here → finishUnknownEffect
      }
      ```
    - Files to Create/Edit:
      - `src/tools.ts`; `src/testing/tool-effect-store-conformance.ts` (new leg)
      - `src/__tests__/tool-effects.test.ts`: new cases
      - `docs/tools.md`, `CHANGELOG.md`
      - `scripts/compat-baseline/arnilo__prism.txt` (the conformance kit gains the `maxResultBytes` option); `packages/hosts/host-builder/data/` (regenerated index)
    - References:
      - kernel-run K3; probe `kernel-run/p6.ts` (case h)
  - Test Cases to Write:
    - `large_durable_result_is_returned_and_completed` (probe p6 h first): fails with the old catch.
    - `large_durable_result_replay_reports_completed_without_result`.
    - `store_failure_other_than_limit_stays_unknown`.
    - `second_complete_failure_stays_unknown`.
    - `durable_result_with_foreign_call_id_is_normalized`: a tool that returns `toolCallId: "other"` completes and the branch row carries the call's id.
    - Store conformance: `oversized_result_is_refused_with_limit_and_claim_survives`, run against the memory effect store.
    - Tool conformance (`src/testing/tool-conformance.ts`) passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the outcome reported for a large durable result, and the store contract for size refusals
    - Docs pages to create/edit:
      - `docs/tools.md`: the durable-effect section (large results, replay answer, store size refusal)
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-06):
    - **What changed.**
      - `src/tools.ts` `dispatchToolCallInScope`: a durable result is normalized to the call's `toolCallId` and `name` before `complete` (the returned, emitted and ledgered result is that normalized one; non-durable calls are unchanged). When `complete` throws `ToolEffectError` with `ERR_PRISM_TOOL_EFFECT_LIMIT`, the kernel calls `complete(transition(effect))` again without a result and continues the normal success path (`tool.completed { status: "finished" }`, `finished` ledger row, real result). Any other failure, and a failure of the second `complete`, still go to `finishUnknownEffect`.
      - `src/contracts-protocol.ts`: `ToolEffectStore.complete` doc states the size/serializability refusal (throw LIMIT before writing, claim stays valid).
      - `src/testing/tool-effect-store-conformance.ts`: new size-refusal leg (a result of `maxResultBytes` bytes of value, so the JSON is just over the cap, must throw `code === "ERR_PRISM_TOOL_EFFECT_LIMIT"`; then `complete` without a result on the same transition must give `completed` with no `result`). New option `maxResultBytes` (default 64 KiB, the memory store's default).
      - Docs: `docs/tools.md` new section "Large durable results" (there was no durable-effect section; the interruption section only had one bullet); `CHANGELOG.md` Unreleased, Fixed.
    - **Baseline diff (this task):** `./testing/tool-effect-store-conformance ToolEffectStoreConformanceOptions` gains `readonly maxResultBytes?: number`. No removals. The same `--update-baseline` run also picked up uncommitted changes from other work in the tree (Tasks 2–3 `providerId`/`toWireToolCallIds`, provider-kit chat options, bedrock, prism-tools, hooks-json `parseHooksConfig`); those are not this task's. Host-builder index regenerated (`api.json`, `errors.json`: doc cross-links to `docs/tools.md` and line shifts).
    - **Findings.**
      - The existing test "turns post-dispatch throws and result overflow into unknown" asserted the old K3 behavior; its overflow case was removed (now covered by the new cases) and the test renamed to "…throws and error results into unknown…".
      - The retired-name sweep (`scripts/retired-names.test.mjs`) fails on `parseHooksConfig`, re-exported by the uncommitted hooks-json work (`packages/extensions/hooks-json/src/index.ts:56`, used at `apps/prism-agent/src/host/coding.ts:8`). `no_retired_name_in_live_tree` fails with the HEAD baseline too; after the baseline regen `retired_names_are_not_live` also flags it. Not this task's: whoever owns the hooks-json change must drop the export or remove the name from `scripts/retired-names.json` with a reason.
      - Kernel size budget (`budgets.json` kernel.*) over ceiling: pre-existing, deferred to plan 252.
    - **Tests.** `src/__tests__/tool-effects.test.ts`: `large_durable_result_is_returned_and_completed` (probe p6 case h: `deploy`, `idempotency: "optional"`, ownership `{ tenantId: "t1" }`, 100,000 chars returned, record `completed` without result, event `finished`, ledger `started`/`finished`, the 10-char call beside it fine), `large_durable_result_replay_reports_completed_without_result` (tool runs once), `store_failure_other_than_limit_stays_unknown`, `second_complete_failure_stays_unknown`, `durable_result_with_foreign_call_id_is_normalized` (also an oversized foreign-id result reaches the fallback), and `oversized_result_is_refused_with_limit_and_claim_survives` (memory store with a 1 KiB cap passes the kit; a store that silently drops oversized results fails it). With the old catch and no normalization, 4 of the dispatch cases fail; with the fix the file passes 21/21.
    - **Checks.** `bun run typecheck` clean. `bun test ./src/` 2,405 pass, 0 fail (tool conformance included). `bun test src/__tests__/docs.test.ts` passes. `bun scripts/host-builder-index.mjs` regenerated. Biome clean on the changed files apart from the `src/tools.ts` import order, which is already at HEAD. `bun scripts/release.mjs gate --update-baseline`: baselines written; gate red only on the pre-existing kernel budget.

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun test --timeout=0 src/__tests__/tool-call-ids.test.ts src/__tests__/external-tool-call-ids.test.ts src/__tests__/hook-bus.test.ts src/__tests__/tool-effects.test.ts src/__tests__/history-repair.test.ts src/__tests__/openai-chat-codec.test.ts src/__tests__/openai-responses-codec.test.ts src/__tests__/anthropic-messages.test.ts src/__tests__/prefix-stability-conformance.test.ts`
- `bun run --filter @arnilo/prism-ai test`
- `bun run --filter @arnilo/prism-hosts test`
- `bun run --filter @arnilo/prism-extensions test`
- `bun run --filter @arnilo/prism-agent test`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- Tool-call ids are unique per session, not across sessions (Tasks 1 and 2). Every kernel key carries the session or the run, so the kernel is safe. Package and host state keyed by the bare id across sessions can still collide. Plan 244 fixed governance and hooks-json. The AG-UI progress projector's `last` map (`ag-ui/src/projectors.ts`) and evals failure-injection `mutatingCallIds` (`evals/src/failure-injection.ts`) still key by the bare id. Priority: P2. Recorded in plans/backlog.md.
- On a branch that starts at a compaction checkpoint, every provider call gets `call_<uuid>` (Task 2). The wire still sends the provider's id. But host protocols that forward `id` (AG-UI, ACP, A2A, hooks-json `tool_use_id`) show the kernel id for those calls, not the vendor's (Task 1 (d)). Priority: P3. Recorded in plans/backlog.md.
- A durable result over the effect store's cap is completed without a stored result (Task 5). A replay of that effect gets `ERR_PRISM_TOOL_EFFECT_COMPLETED`, not the result. Storing large results needs tool-result offload (plan 276). Priority: P3. Recorded in plans/backlog.md.
- The driver re-ask maps to the stored pending entry only for a vendor-side tool (Task 3). For a tool registered in Prism, the resume replay runs the approved call first, so a later re-ask with the vendor's id is a new call that asks again. This is plan 241's behavior, kept as is. Priority: P3. Recorded in plans/backlog.md.
- The `allow_once_does_not_cover_a_later_call_with_the_same_provider_id` test does not disable plan 241's consume-once rule in a test double, as the criteria asked (Task 2). It checks that the second `decision.pending` names a different id and that the tool runs once. Both rules stop the second run, so the test does not isolate this plan's rule. Priority: P3. Recorded in plans/backlog.md.

## Further Actions

- Key the AG-UI progress projector and evals failure-injection state by session id plus call id (Task 1 (d) and Security). No plan owns them: plan 244 fixed only governance and hooks-json (P2). Recorded in plans/backlog.md.
- Run the whole-plan Verification list (`bun run test` and `bun scripts/release.mjs gate` included) on a quiet machine. Tasks 2–5 ran only targeted suites, and their broad runs had load failures (P2). Recorded in plans/backlog.md.
- Bring the kernel and bundle size budgets back under their ceilings, add the `ranges` bumps, and rebaseline. These were red during Tasks 2, 3 and 5 (P1). Owner: plan 252.
- Fix the biome import-order finding in `src/hooks/bus.ts` and `src/tools.ts`. It is already at HEAD, and Tasks 4 and 5 left it alone (P3). Recorded in plans/backlog.md.
- Make the tests that failed under load during Tasks 2–4 load-tolerant: Discord heartbeat, `prism_api` < 50 ms, `remote_conformance_passes_on_stdio`, `worst_case_input_scans_inside_the_budget`, `validates a large argument object quickly`, `hard_deny_decision_budget`, and the prism-agent `host_adapter_passes_adapter_conformance` under bun's 5 s default. The coding `leak-processes` test (200 spawns against 5 s) failed in isolation as well (Task 3) (P3). Recorded in plans/backlog.md.
- Add reused, unknown and empty vendor ids to the driver conformance kit (`src/testing/driver-conformance.ts`). It checks none of them (Task 1 (e)), and Task 3's cases live only in `src/__tests__/external-tool-call-ids.test.ts` (P3). Recorded in plans/backlog.md.
- Stop Chat calls without `index` from merging (providers P12), and stop Ollama native from repeating `call_${index}_1` at the source (P13). Task 2 left both as separate fixes (P3). Owner: plan 257.
