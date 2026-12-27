# Phase 21 Part M — work, OpenAPI, computer use and research: drafts that execute once, honest failures, pages and queues, bounded schemas, device sessions, and per-run repairs

## Objectives

- Give the connector code one argument-helper module, one draft delegation, and one "merge arguments over an existing draft" helper (REPORT §6.1 connector helpers); split the draft stores into pure transitions (`tools-work TW-C2`) and `executeApprovedMutation` into named steps (`tools-work TW-C1`).
- Execute an approved draft at most once, even when two calls or two sessions use the same draft (`tools-work TW-7`), and record a definite provider failure as a failure, not as "unknown outcome" (`tools-work TW-6`).
- Let list tools page and say when results were cut, and let every write tool resume a draft (`tools-work TW-5`); make the accepted-and-ignored options work or remove them (`tools-work TW-10`).
- Compare CLI versions numerically and queue CLI calls instead of rejecting them (`tools-work TW-8`); stop model values from becoming CLI options (`tools-work TW-S4`).
- Run the package-built reader's extraction on the worker pool, give pool tasks a deadline and abort, and stop one agent from closing the pool for all (`tools-work TW-P1`); read local files without allocating the cap (`tools-work TW-P2`).
- Compile OpenAPI schemas in bounded time and size, keep a recursive schema from dropping the whole spec (`tools-work OA-S2`), and serialize array and object parameters as the document says (`tools-work OA-1`).
- Enforce the computer-use session cap and the run limits it accepts (`tools-work CU-1`).
- Count research citation repairs per run (`tools-work RS-1`).
- Settle the work subpaths no tool uses, and leave one XLSX reader (REPORT §6.2).

## Expected Outcome

- Two concurrent `m365_mail_draft_send` calls on one approved draft send one message; the second returns `status: "duplicate"`.
- A Graph `429` on `sendMail` leaves the draft approved and retryable; a `400` marks the mutation failed; only a timeout or `5xx` after the request was sent is "unknown".
- `m365_mail_list` returns `nextCursor` when Graph has more, and accepts it back; a CLI list cut by `maxAggregateItems` returns `truncated: true`. Every write tool accepts `draftId` and `revision`.
- `minVersion: "9.0.0"` accepts CLI `v10.2.0`; four parallel CLI calls with `maxConcurrency: 2` all succeed.
- `bodyContentType: "--attachment=/home/agent/.ssh/id_rsa"` is refused before any process starts.
- A 281 KiB PDF read through the package's `work.reader` no longer blocks the event loop for about 300 ms; a stuck extraction fails at its deadline and does not hold a worker.
- The 2.3 KB OpenAPI document that compiled to a 149 MB schema in 13 s fails one operation in milliseconds with a named limit; a recursive `Node.children` schema compiles; `tags: ["x","y"]` is sent as `tags=x&tags=y`.
- A second session that calls a computer-use tool while `maxConcurrentSessions: 1` is held is refused.
- With `maxRepairs: 1`, every run in a session gets its own repair.

This plan implements roadmap **Phase 21 Part M** (entry written by plan 253 Task 2; Phase 21 does not exist in `roadmap.md` until that task lands). It is released after 0.15.0; no version bump or publish. It changes the `@arnilo/prism-tools` subpaths `./work` (and its library subpaths), `./openapi`, `./computer-use` and `./research`. It adds no kernel contract, hook, slot or `PackageAPI` member, and creates or moves no package, so **there is no phase review task**. Dependencies: plan **251** (Tasks 1–6: OpenAPI path arguments in `execute.ts`, write-tool registration in `work/src/index.ts`, mail normalization in `normalize.ts`, the Graph download redirect in `microsoft365-http.ts`, OOXML bounds, `work_exec`), plan **253** (one contained path resolver: `tools/local-filesystem.ts`, `connectors/file-bytes.ts`, the upload schemas; and `tools-work OA-S3` in OpenAPI `specs.ts`/`execute.ts`), plan **254** (`WorkTokenProvider.tokenEnv` gains the tool context) and plan **252** Task 2 (fast-xml-parser, a peer of `./work/diagrams`) must be in the tree before the task that edits the same file; each task names its precondition. Not in this plan: `tools-work TW-1–TW-4, TW-S1, OA-S1` (plan 251), `TW-S2, TW-S3, OA-S3` (plan 253), `TW-9` (plan 254); connector writes through kernel approvals, mutation audit, dry-run and outbound DLP (plan 274); OpenAPI 3.0.x and `securitySchemes` (plan 270). The review's probes are in a git-ignored folder, so every scenario is restated below and each defect task turns its probe into a named test first.

Code-reality findings recorded while drafting (2026-12-05, at `86ca1fba` plus the uncommitted tree):

- `document-extraction/` is not dead: it is the `createDocumentIngest` adapter for RAG ingestion and is checked by `scripts/post-publish-smoke.mjs:158-161` and `scripts/document-ingestion-packed.test.mjs`. Task 16 keeps it. `sheets/` and `diagrams/` have no tool and no in-package caller, but are published subpaths imported by `scripts/fixtures/e2e-full-surface-journey.mjs:566-569`, and `diagrams` has a live test (`work/drawio-live`, `docs/live-testing.md:77`).
- `limits.maxRefs` in OpenAPI is counted along one path, not per schema (`compile.ts:150-160` passes `state.refs` down by value), so it never stops fan-out; that is why the probe document compiled to 149 MB.
- `maxRetries` is not entirely ignored: the idempotency store uses it as its attempt count (`connectors/idempotency.ts:15`). No HTTP request is retried.
- The CLI for Microsoft 365 documents `--option=value` as the way to pass a value that starts with `-` (context7 `/pnp/cli-microsoft365`, "Values starting with a dash"); Task 9 uses that form.
- Computer-use approval "from the kernel decision for the call" needs a field the kernel's `ToolExecutionContext` does not have (`src/contracts-protocol.ts:637-654`). The tools already declare external effects, so the approval package asks per call; Task 14 documents that and does not add a kernel field.

Owner decisions this plan needs: (1) Task 16 — retire the `./work/sheets` and `./work/diagrams` subpaths, or keep them as documented libraries (the plan's default is keep, with one XLSX reader); (2) Task 7 — reads retry on `429`/`503` up to `maxRetries` (default 2) honoring `Retry-After`, writes never retry; (3) Task 1 — an empty string in an optional argument means "absent" in every connector; (4) Task 15 — `requireFetched` defaults to `false` (a search hit stays citable, as today).

Cost knobs: Task 7 adds up to `maxRetries` (default 2) HTTP retries per connector read on `429`/`503`; writes are never retried. Task 10 moves PDF and Office text extraction to the existing two-worker pool (CPU moves off the event loop; no extra work) and adds `reader.extractTimeoutMs` (default 30,000). Task 14 adds `device.limits.sessionIdleMs` (default 300,000). No task adds a model call.

## Tasks

- [x] Task 1: One connector argument module, one draft delegation, one draft-merge helper
  - Acceptance Criteria:
    - Functional:
      - Preconditions: plans 251 (Tasks 2–4), 253 and 254 are in the tree (they edit the same connector files).
      - New `connectors/args.ts` holds `reqString`, `optString`, `asRecord` and `optInteger`. Rule: a required string must be a non-empty string; an optional string that is `undefined` or `""` is absent; any other non-string is `ERR_PRISM_WORK_INPUT`. The six local copies are deleted: `microsoft365.ts:36-48`, `google-workspace.ts:36`, `microsoft365-http.ts:400-412`, `google-workspace-http.ts:358`, `tool-helpers.ts:24-35`, `file-bytes.ts:136` (`requiredString`). Today `tool-helpers.ts`'s `optString` accepts `""` and the adapters reject it, so `cc: ""` passes the tool and fails in the adapter.
      - New `draftMethods(store, identity, provider, assertAllowed)` returns the five draft methods (`createDraft`, `getDraft`, `updateDraft`, `approveDraft`, `markDraft`) and `selectDraftStore(options)` picks the store; the four adapters use both (`microsoft365.ts:298-306, 363-400` and the three siblings).
      - New `mergeDraftArgs(args, existing, fields)` (in `tool-helpers.ts`) replaces the mail and calendar draft blocks (`m365-tools.ts:58-92, 135-164`, `gws-tools.ts:58-87, 127-153`): each tool declares its field list and required fields; the helper reads `draftId`, loads the draft, merges, checks required fields and returns the payload.
      - `pushTool` (`tool-helpers.ts:396`) is deleted; callers use `tools.push`.
      - No other behavior change: every connector suite passes; the one changed rule (`""` is absent) has its own test.
    - Performance: Unchanged.
    - Code Quality: About 120 fewer lines in the tool files; one definition per helper.
    - Security: Required-field checks run in one place, before the recipient policy, as today.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/connectors/{microsoft365,google-workspace,microsoft365-http,google-workspace-http,tool-helpers,file-bytes,m365-tools,gws-tools}.ts` (the lines above)
      - REPORT §6.1 (connector helpers row); `areas/tools-work.md` simplification list
    - Options Considered:
      - Keep the per-file helpers and fix only the `""` rule — rejected: six copies drift again.
      - Reject `""` everywhere — rejected: models send `""` for optional fields they mean to leave out; treating it as absent is what the tool-level helper did, and it is an owner call recorded in the header.
    - Chosen Approach:
      - One module, one delegation, one merge helper.
    - API Notes and Examples:
      ```ts
      const payload = await mergeDraftArgs(args, adapter, { fields: ["to", "subject", "bodyContents", "cc", "bcc", "bodyContentType"], required: ["to", "subject", "bodyContents"] });
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/connectors/args.ts` (new) and the eight files above
      - `packages/tools/work/src/connectors/__tests__/args.test.ts`: new
    - References:
      - REPORT §6.1 (connector helpers); `tools-work` simplification (`reqString`/`optString`/`asRecord` in six files; draft-store delegation in four adapters; mail and calendar merge blocks; `pushTool`)
  - Test Cases to Write:
    - `optional_empty_string_is_absent_everywhere`: `cc: ""` reaches no adapter as `""`; fails on today's tool-level helper.
    - `required_empty_string_is_refused`.
    - `merge_draft_args_keeps_existing_fields`.
    - The connector suites pass unmodified otherwise.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the `""` rule
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-18):
    - Preconditions checked: plans 251 (Tasks 1–6), 253 and 254 are all checked off.
    - New `connectors/args.ts`: `reqString`, `optString` (`undefined`/`""` → absent, other non-string → `ERR_PRISM_WORK_INPUT` "`<key>` must be a string"), `optInteger(args, key, maximum?)` (a decimal string from 1 to `maximum`; it replaces the bodies of `boundedInteger` in `google-workspace-http.ts` and `boundedPageSize` in `microsoft365-http.ts`, which keep their names as thin wrappers), and `asRecord`. The local copies were deleted from `microsoft365.ts`, `google-workspace.ts`, `microsoft365-http.ts`, `google-workspace-http.ts`, `tool-helpers.ts`, `file-bytes.ts` (`requiredString`) and also `normalize.ts` (a seventh `asRecord` the plan did not list). `google-workspace.ts` keeps `reqText`/`optObject`/`positiveInteger`: they have one caller file and different rules (a required string that may be empty, an object, a number).
    - `selectDraftStore(options)` and `draftMethods(store, identity, provider, assertAllowed)` live at the end of `drafts.ts`, which Task 2 restructures. They are not exported from `connectors/index.ts`, so no export or baseline change. The four adapters now use `const draftStore = selectDraftStore(options)` and `...draftMethods(draftStore, options.identity, "<provider>", assertAllowed)`.
    - `mergeDraftArgs(args, adapter, { fields, required })` in `tool-helpers.ts` takes a field from the arguments when present, else from the draft when it is a non-empty string. It carries `draftId` and `revision` through. The plan text said `mergeDraftArgs(args, existing, fields)`; the code takes the adapter and loads the draft itself, as in the plan's API example. `splitAddresses` became a private helper behind the new `draftRecipients(payload)` (`to`/`cc`/`bcc`). The two mail tools call it after the merge, so required-field checks still run before the recipient policy. Payload key order changed, but the digest uses `canonicalJson`, so stored drafts still match.
    - `pushTool` deleted; `m365-tools.ts`/`gws-tools.ts` call `tools.push`.
    - Lines: the eleven connector files went from 4,019 to 3,811 lines (−208), including the new `args.ts`.
    - Test: `__tests__/args.test.ts` (3 cases). In `optional_empty_string_is_absent_everywhere`, only the `buildMicrosoft365Argv("mail.list", { folderName: "" })` assertion fails on the old code. At the tool level, the old mail/calendar blocks already dropped a falsy optional field through their truthiness spreads.
    - Checks: `bun test work openapi` in `packages/tools` 421 pass / 12 skip / 0 fail; `@arnilo/prism-tools` typecheck clean; biome clean. Whole-repo `bun run typecheck` reports errors in `packages/extensions` (`governance/src/policy/opa.ts` and the untracked `store-sqlite/src/driver.ts` from other in-progress work, and `fetch.preconnect` in `mcp/transport.ts` from bun-types). This task touched none of those files. `release.mjs gate` stops on release evidence (coverage artifact, `PRISM_TEST_POSTGRES_URL`), not on exports. No public export moved, so the baseline is unchanged. No retired-name sweep: no public name was retired.
    - For Task 2: `drafts.ts` now also holds `selectDraftStore`/`draftMethods`. Keep them with the stores or move them into `draft-transitions.ts`; the four adapters import them from `./drafts.js`.

- [x] Task 2: Draft stores — pure transitions, store-specific load and save only
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 1.
      - New pure functions in `connectors/draft-transitions.ts`: `createDraftValue`, `updateDraftValue`, `approveDraftValue`, `markDraftValue`. Each takes the current draft (or none) and the input, runs the identity, revision, concurrency-token, status and approval checks, and returns the next draft or throws the same `WorkToolError` codes as today.
      - `createMemoryWorkDraftStore` (`drafts.ts:121-312`) and `createCheckpointWorkDraftStore` (`:322-645`) keep only load, save, compare-and-set and body storage, and call the transitions. Today they repeat the checks in two copies.
    - Performance: Unchanged.
    - Code Quality: `drafts.ts` drops by about 200 lines; both stores pass one shared conformance table.
    - Security: The checks cannot differ between the ephemeral and durable store.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/connectors/drafts.ts` (whole file), `types.ts:130-215`
    - Options Considered:
      - A base class — rejected: the memory store is sync and the checkpoint store async; pure functions serve both.
    - Chosen Approach:
      - Pure transitions; stores own persistence.
    - API Notes and Examples:
      ```ts
      const next = markDraftValue(current, { status: "executed", identityKey, expectedConcurrencyToken }, now);
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/connectors/draft-transitions.ts` (new), `drafts.ts`
      - `packages/tools/work/src/connectors/draft-methods.ts` (new, internal): `selectDraftStore`/`draftMethods` moved out of the published `./work/connectors/drafts` subpath; the four adapters import from it
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerated (error sites moved)
      - `packages/tools/work/src/connectors/__tests__/draft-store-conformance.test.ts`: new, run against both stores
    - References:
      - `tools-work TW-C2`
  - Test Cases to Write:
    - `draft_store_conformance` (both stores): create, update with stale revision, approve with a mismatched digest, mark with a stale token, mark executed — same codes from both.
    - Existing draft tests pass unmodified.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — internal structure
    - Docs pages to create/edit:
      - none — no behavior change
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-18):
    - New `connectors/draft-transitions.ts`: `createDraftValue(current, input & { draftId }, mode, now?)`, `updateDraftValue`, `approveDraftValue`, `markDraftValue` (each `(current, input, now?)`), plus `readDraftValue(current, identity)` for `getDraft` and `beginDraftCall(input)` (identity active, signal not aborted). Shared private checks: `requireOwnedDraft` (not found → `ERR_PRISM_WORK_DRAFT`, other identity → `ERR_PRISM_WORK_IDENTITY`) and `assertConcurrencyToken`. `approveDraftValue` returns `current` itself on an idempotent re-approval, and both stores skip the save when `next === current`. The pure helpers `canonicalJson`, `computePayloadDigest`, `extractDraftRecipients` and `validateApproval` moved there too, which avoids an import cycle. `drafts.ts` re-exports them because `./work/connectors/drafts` is a published subpath; `tool-helpers.ts` imports from `draft-transitions.js`. Error codes and messages are unchanged.
    - `drafts.ts` keeps only persistence. The memory store is a `Map<key, WorkDraft>` with `find(draftId)` and `save` (the unused `checkpointVersion` is gone). The checkpoint store has `load`, a compare-and-set `save(identity, key, expectedVersion, draft, conflictMessage)`, `assertPayloadSize` (`maxRequestBytes`) and `putBody` (the body ref uses the next draft's revision). Order is preserved: transition checks run first, then the size limit, then the body put, then the save. The durable create still detects an existing id by the `expectedVersion: 0` save, not by a load. `drafts.ts` went from 695 to 236 lines; with `draft-transitions.ts` (240) and `draft-methods.ts` (57) the three files total 533 (−162).
    - Task 1 correction: `selectDraftStore`/`draftMethods` were added to `drafts.ts`, the published `./work/connectors/drafts` subpath, so they leaked as public exports (`host-builder/data/api.json` listed them; the compat baseline did not). They now live in the internal `connectors/draft-methods.ts`, and the four adapters import from there. The subpath matches the baseline again (10 names); no baseline change.
    - One store-specific difference stays, and it is persistence, not a transition. The checkpoint store loads under the caller's ownership scope (tenant/account/user), so a draft owned by another user reads as `ERR_PRISM_WORK_DRAFT` (not found). The memory store finds it and refuses it with `ERR_PRISM_WORK_IDENTITY`. The conformance test checks the identity transition with a same-scope other principal, which both stores refuse with `ERR_PRISM_WORK_IDENTITY`.
    - Test: `__tests__/draft-store-conformance.test.ts` (`draft_store_conformance`, both stores): create; duplicate id; other identity; unknown draft; stale revision; good update; approve with mismatched digest and stale revision; approve, plus re-approve as a no-op; mark with stale token; mark executed; update/approve of an executed draft; approve of a rejected draft. Existing `drafts.test.ts` unmodified and passing.
    - Checks: `bun test work openapi` in `packages/tools` 423 pass / 12 skip / 0 fail. One run under host load (63 s against 14 s) had 2 timeouts; clean on rerun. `@arnilo/prism-tools` typecheck clean; biome clean on `connectors/`. `bun scripts/host-builder-index.mjs` regenerated `api.json`/`errors.json`: error sites moved to `draft-transitions.ts`, store summaries added. The regen also picked up other in-progress memory work (`MemorySleepSemanticizeConfig`). `--check` is fresh. `scripts/host-builder-index.test.mjs` has 2 failures from before this task: the freshness test times out at 5 s under load, and `hosts.packedBytes` is over budget (handed to 252). No export moved, so no baseline update and no retired-name sweep.

- [x] Task 3: `executeApprovedMutation` split into load, approve, and run-claimed
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 2.
      - `executeApprovedMutation` (`tool-helpers.ts:188-368`, cognitive complexity 97) becomes `loadOrCreateDraft` (lookup, identity, revision, merge, recipient policy, update or create), `obtainApproval` (the two approval modes and `approveDraft`/`markDraft`) and `runClaimed` (claim, run, mark, complete, failure path). The function calls the three and keeps its signature.
      - No behavior change: every connector suite passes unmodified.
    - Performance: Unchanged.
    - Code Quality: No function in `tool-helpers.ts` above cognitive complexity 25 (Biome on the file).
    - Security: Order unchanged: recipient policy before approval, approval before claim.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/connectors/tool-helpers.ts:185-398`; REPORT §5 (`executeApprovedMutation` row)
    - Options Considered:
      - Fix Tasks 4–5 inside the current function — rejected: both changes sit in the claim and failure paths, which are easier to change and test as one step.
    - Chosen Approach:
      - Three named steps.
    - API Notes and Examples:
      ```ts
      const draft = await loadOrCreateDraft(options, adapter, op, payload);
      const approved = await obtainApproval(options, adapter, op, draft);
      return approved.status === "approved" ? runClaimed(options, adapter, op, approved, context) : pending(approved);
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/connectors/tool-helpers.ts`
    - References:
      - `tools-work TW-C1`
  - Test Cases to Write:
    - Connector suites pass unmodified; a test that had to change is a behavior change and is named in the task note.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — internal structure
    - Docs pages to create/edit:
      - none — no behavior change
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-18):
    - `executeApprovedMutation` now has five lines: `loadOrCreateDraft` → `obtainApproval` → `runClaimed`, or `pendingApproval(draft)`. Its signature is unchanged. Private helpers: `assertDraftUsable` (identity, revision, `executed`/`unknown` status), `assertDraftRecipientsAllowed` (the recipient policy, run on a new draft and on a changed merged payload only, as before) and `recordClaimFailure` (classified failure → `store.fail`, else `markUnknown` plus a best-effort `markDraft(…, "unknown")`). This is the step Task 5 changes.
    - `obtainApproval` returns `{ draft, approved }`, not the plan sketch's `approved.status === "approved"` check. The old code returned `pending_approval` with the draft as `approveDraft`/`markDraft` left it, even when that draft was not approved, and the pair keeps that result. Without `options.approval`, a draft that is already approved still counts as approved. With `options.approval`, a `false` decision leaves it pending, as before.
    - `runClaimed` keeps the old order and calls: re-validate the stored approval, `assertIdentityActive`, require the key and store, `store.begin` on the per-call `context.idempotencyKey` (Task 4 changes this), `markDraft(approved)`, `runOp`, `markDraft(executed)`, `store.complete`. The claim transition input is built once as a `WorkMutationTransitionInput`.
    - The `x instanceof Promise ? await x : x` pairs became a plain `await`. The adapter draft methods return `T | Promise<T>`, so the values are the same, and a sync memory store now yields one microtask per call. No test depends on that timing.
    - Complexity: Biome `noExcessiveCognitiveComplexity` (off in `biome.json`) run on the file with max 25 through a scratch config: HEAD reports 97 for `executeApprovedMutation`; the new file reports nothing. The file is now 432 lines; it grew by the doc comments and the step signatures.
    - Checks: `bun test work openapi` in `packages/tools` 423 pass / 12 skip / 0 fail, the same count as Task 2, with no test edited. `@arnilo/prism-tools` `tsc --noEmit` clean; biome check clean; `host-builder-index.mjs --check` fresh (`executeApprovedMutation`'s error codes did not move file). No export moved, so no baseline change and no sweep.

- [x] Task 4: An approved draft executes once
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 3.
      - `runClaimed` claims the idempotency record on `draft:<provider>:<draftId>@<revision>`, not on the kernel's per-call `context.idempotencyKey` (`tool-helpers.ts:310-316`; the kernel key is per tool call, `src/tools.ts:575-584`). A second call for the same draft revision gets `existing` and returns `status: "duplicate"` with the first result, or `ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN` if that outcome is unknown.
      - Before running the operation, the draft moves `approved → executing` with `expectedConcurrencyToken` set to the token read with the draft. A conflict (`ERR_PRISM_WORK_DRAFT_CONFLICT`) means another call won; the loser returns `status: "duplicate"` after reading the record, and runs nothing. `WorkDraft["status"]` gains `"executing"`.
      - The kernel key is still required (the tool is `tool_managed`) and is stored on the record as the call that executed, for audit.
      - The adapter-level `markDraft(draftId, status, concurrencyToken?)` gains an optional `expectedConcurrencyToken`, passed to the store (`types.ts:345, 367`; the shared adapter method is `draftMethods` in `draft-methods.ts` since Task 2).
      - Scenario (code-read, now a test): two `m365_mail_draft_send` calls with the same `draftId` in one tool round (kernel round concurrency 4), an approval gate that returns `true`, and an adapter whose `runOp("mail.send")` waits 50 ms. Today both send; after the task `runOp` is called once and the second result is `duplicate`.
      - (Added at execution.) A call without `draftId` creates its draft under an id derived from the kernel key (`call_<sha256(identity, op, key)>`), so a replay of the same call finds its own draft and returns `duplicate` instead of creating and sending a second draft. Without this, moving the claim off the kernel key would have turned a replayed send into a second send.
    - Performance: One extra draft write per execution.
    - Code Quality: The claim key is built in one helper.
    - Security: A duplicate send to external recipients is prevented within a process (idempotency claim) and across sessions sharing a durable store (draft compare-and-set).
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/connectors/tool-helpers.ts:199-368`, `idempotency.ts:1-120`, `draft-transitions.ts` (`markDraftValue`) and the checkpoint store's `markDraft` in `drafts.ts` (moved by Task 2), `types.ts:130-145, 230-280, 340-370`
      - `src/tools.ts:563-612`
    - Options Considered:
      - Keep the per-call key and only add the compare-and-set — rejected: the memory draft store is per process; the idempotency claim covers the in-process race even when the draft store has no tokens.
      - Lock the draft for the session — rejected: a durable draft is resumed by another session by design.
    - Chosen Approach:
      - Claim on the draft revision; compare-and-set to `executing`.
    - API Notes and Examples:
      ```ts
      // second call on the same approved draft
      { draftId: "d_1", status: "duplicate", untrusted: true }
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/connectors/{tool-helpers,types,draft-transitions,drafts,draft-methods,microsoft365,google-workspace,microsoft365-http,google-workspace-http}.ts`
      - `packages/tools/work/src/connectors/{idempotency,draft-methods}.ts` (as executed: `callKey` on the record; `markDraft` passes `expectedConcurrencyToken`). The four adapter files needed no edit: they spread `draftMethods`.
      - `packages/tools/work/src/connectors/__tests__/execute-once.test.ts`: new; `__tests__/recording-idempotency.ts`: new test helper (captures claimed keys); `draft-store-conformance.test.ts`: an `executing` case; `work-tools.test.ts`, `drafts.test.ts`: four tests that read the record under the kernel key now read it under the draft key (named in the note)
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (`arnilo__prism-work-tools.txt` does not list the types); regenerate, record the diff and attribution in the task note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerated
      - `packages/tools/work/README.md` (draft lifecycle), `CHANGELOG.md`
    - References:
      - `tools-work TW-7`
  - Test Cases to Write:
    - `two_calls_on_one_approved_draft_execute_once` (the scenario): fails on today's per-call key.
    - `two_sessions_on_one_durable_draft_execute_once`: checkpoint store, two adapters; one `runOp`.
    - `duplicate_returns_first_result`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a draft status and the duplicate result
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-18):
    - `runClaimed` claims `draftClaimKey(provider, draftId, revision)` = `draft:<provider>:<draftId>@<revision>` (one private helper in `tool-helpers.ts`) and passes the kernel key as `callKey`, which the memory store records (bounded 2 KiB) on `WorkMutationRecord.callKey`. The kernel key is still required. After the claim, `markDraft(draftId, "executing", undefined, approved.concurrencyToken)` is the compare-and-set; a `ERR_PRISM_WORK_DRAFT_CONFLICT` there marks this call's own claim `failed_terminal` (code `ERR_PRISM_WORK_DRAFT_CONFLICT`) and returns `{ draftId, status: "duplicate", untrusted: true }`, with nothing run. Any other error there marks the claim `failed_retryable` and rethrows. The old `markDraft(approved)` before the run is gone.
    - Transitions (`draft-transitions.ts`): `markDraftValue` moves a draft to `executing` only from `approved` (else `ERR_PRISM_WORK_DRAFT_CONFLICT`), so a second mover loses even with the token it read. `updateDraftValue` and `approveDraftValue` refuse an `executing` draft with `ERR_PRISM_WORK_DRAFT_CONFLICT`. Both stores get these through the shared transitions; the conformance table gained an `executing` case.
    - Duplicates: a begin that finds the claim `in_progress` returns `duplicate` with the draft id (before: "mutation is not available for replay"); `completed` returns the first result; `unknown` throws `ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN`. A call that loads an `executing` or `executed` draft runs nothing and reads the claim record of that revision (`replayDraftRun`): the first result as `duplicate`, `ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN` for an unknown outcome, else `duplicate` with the draft id only (another session ran it; its result is in that session's idempotency store). Behavior change: an executed draft passed again by `draftId` returned `ERR_PRISM_WORK_DRAFT_EXECUTED`; it now returns `duplicate`. The store transitions still throw `ERR_PRISM_WORK_DRAFT_EXECUTED`.
    - Races found while testing the two-session case: (1) both sessions approve the same pending draft and the checkpoint save rejects one; (2) the retried approve lands after the winner moved the draft to `executing`. `approveOnce` retries `obtainApproval` up to twice on `ERR_PRISM_WORK_DRAFT_CONFLICT` after re-reading the draft: a running draft is replayed as `duplicate`, the same revision and digest is approved again, anything else rethrows. `runClaimed` stays outside the retry, so a conflict after the operation ran can never re-enter approval. Two simultaneous replays of one call that both create the derived-id draft: the loser of the create uses the winner's draft.
    - Derived draft id (added at execution, see Functional): the `claims before dispatch` test replays one call while the first is in the runner; with the derived id the replay finds its own draft and gets `duplicate`. The test now waits until the first call is inside the runner (one microtask let the replay win the whole race and block).
    - For Task 5: on a classified failure `recordClaimFailure` already puts the draft back to `approved` (best effort), because the draft is now `executing` during the run and a retry needs it approved. Task 5 adds the `rejected` mark for terminal failures there. The failure helpers moved: `recordClaimFailure` and `classifiedFailure` are at `tool-helpers.ts:505` and `:543`.
    - Tests changed (all read the record under the kernel key, or expected the old race result): `work-tools.test.ts` `claims before dispatch…` (replay now `duplicate`), `marks ambiguous connector failures unknown…` and `requires a configured store…` (record read under the draft key, `callKey` asserted); `drafts.test.ts` `Requirement 8 & 9` (same, and the second call matches `/requires reconciliation/`: it now stops at the `unknown` draft). New: `execute-once.test.ts` (`two_calls_on_one_approved_draft_execute_once`, which by code-read sends twice before this task: two kernel keys, two claims — not run against the old code; `two_sessions_on_one_durable_draft_execute_once`, two checkpoint draft-store instances over one checkpoint store and separate idempotency stores; `duplicate_returns_first_result`, by `draftId` and by replaying the first call), 5/5 stable runs.
    - Baseline diff (`arnilo__prism-tools.txt`, all this task, `./work/connectors`): `GoogleWorkspaceAdapter` and `Microsoft365Adapter` (`markDraft` gains `expectedConcurrencyToken?`), `WorkDraft` (`status` gains `"executing"`), `WorkMutationBeginInput` and `WorkMutationRecord` (`callKey?`). No removal. Written with `runGates({ packageName: "@arnilo/prism-tools", updateBaseline: true, skipTarball: true })` from a scratch script: `release.mjs gate --update-baseline` stops at the release-evidence precheck (anthropic/bedrock coverage artifact, `PRISM_TEST_POSTGRES_URL`) before it writes anything. No name added, removed or retired, so no sweep.
    - Checks: `bun test work openapi` in `packages/tools` 428 pass / 12 skip / 0 fail (Task 3: 423; +5 new). `@arnilo/prism-tools` `tsc --noEmit` clean; biome clean on `connectors/`. `host-builder-index.mjs` regenerated, `--check` fresh. Root `bun run typecheck`: every workspace clean except `@arnilo/prism-extensions`, whose errors are all Bun's `typeof fetch` `preconnect` property in files this task did not touch (mcp, governance, store-sqlite, rag, web).

- [x] Task 5: A definite failure is recorded as a failure, not as an unknown outcome
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 4.
      - `WorkToolError` gains optional `status` (HTTP status) and `retryAfterMs`. The HTTP connector (`connectors/http.ts:66-68`) sets `status` and parses `Retry-After` (seconds or HTTP date) on a non-OK response.
      - `classifiedFailure` (`tool-helpers.ts:543`, after Task 4) classifies:
        - `failed_retryable`: status `401`, `408`, `429`; `ERR_PRISM_WORK_CREDENTIAL` (as today). The draft goes back to `approved`, so the next call retries (Task 4 already does this for every classified failure in `recordClaimFailure`, since the draft is `executing` during the run).
        - `failed_terminal`: other `4xx`; `ERR_PRISM_WORK_INPUT`, `_POLICY`, `_LIMIT` (as today); `ERR_PRISM_WORK_ARGV`, `_FORBIDDEN`, `_SPAWN`, `_VERSION`, `_CAPABILITY` (nothing reached the provider). The draft is marked `rejected` with the failure code.
        - unknown (as today): `5xx`, a network error after the request was sent, a timeout, a CLI non-zero exit (the CLI may have sent the request).
        - (Added at execution.) An over-limit answer to an OK response is unknown too: the HTTP connector puts the response status (2xx) on that `ERR_PRISM_WORK_LIMIT`, so the status rule, not the code rule, classifies it. The provider had accepted the write; "the draft was not sent" would have been false.
      - The tool error the model sees names the class: `Connector request failed (429); retry later` or `Connector request failed (400); the draft was not sent`.
      - Scenario (code-read, now a test): an HTTP adapter whose fetch returns `429` with `Retry-After: 2` on `sendMail`. Today the draft becomes `unknown` and every retry throws `ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN`; after the task the draft is `approved`, the record is `failed_retryable`, and the next call sends.
    - Performance: n/a.
    - Code Quality: One classification table.
    - Security: An ambiguous outcome stays unknown, so a message is never sent twice because of a guess.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/connectors/{http,errors,tool-helpers,idempotency}.ts`; `cli.ts:200-265`
    - Options Considered:
      - Treat every non-zero CLI exit as terminal — rejected: the CLI can exit non-zero after the request reached the provider.
    - Chosen Approach:
      - Carry the status; classify by what is known to have reached the provider.
    - API Notes and Examples:
      ```ts
      new WorkToolError("ERR_PRISM_WORK_HTTP", "Connector request failed (429); retry later", { status: 429, retryAfterMs: 2000 });
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/connectors/{errors,http,tool-helpers,index}.ts` (as executed: `index.ts` exports the new `WorkToolErrorDetails` type)
      - `packages/tools/work/src/connectors/__tests__/failure-classes.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (additive `WorkToolError` fields); regenerate and record
      - `packages/hosts/host-builder/data/api.json`: regenerated
      - `packages/tools/work/README.md` (failure classes), `CHANGELOG.md`
    - References:
      - `tools-work TW-6`
  - Test Cases to Write:
    - `http_429_is_retryable_and_keeps_draft` (the scenario): fails on today's `unknown`.
    - `http_400_is_terminal`, `http_503_is_unknown`, `cli_spawn_error_is_terminal`, `cli_nonzero_exit_is_unknown`.
    - (Added at execution.) An oversize answer to an OK send carries the status; `parseRetryAfter` reads seconds and HTTP dates.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — failure classes and error fields
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-19):
    - `WorkToolError(code, message, details?)`: optional `status` and `retryAfterMs` (`declare` fields, so an error without them has no `undefined` own properties); new type `WorkToolErrorDetails`, exported from `./work/connectors`. `http.ts` sets `status` and `retryAfterMs` on a non-OK response; `parseRetryAfter(value, now)` (module-private to the package, exported from `http.ts` for the test) reads delay-seconds or an HTTP date (a past date is 0).
    - `tool-helpers.ts`: one table, `RETRYABLE_CODES` / `TERMINAL_CODES` / `RETRYABLE_STATUSES`, read by `classifiedFailure`. An error with a `status` is classified by the status alone (`401`/`408`/`429` retryable, other `4xx` terminal, else unknown); without one, by the code. `recordClaimFailure` now returns the error to throw: retryable → `store.fail` + draft back to `approved`; terminal → `store.fail` + draft `rejected`; both rethrow a new `WorkToolError` with the same code, status and `retryAfterMs` and the message suffix `; retry later` / `; the draft was not sent`. Unknown is unchanged (`markUnknown`, draft `unknown`, original error).
    - "Marked `rejected` with the failure code": `WorkDraft` has no failure field, and adding one would be a further API change, so the code is on the claim record (`failure.code`) and in the thrown error; the draft only changes status. A rejected draft is not sent again (`approveDraftValue` throws `ERR_PRISM_WORK_DRAFT_REJECTED`); changing its arguments makes a new `pending_approval` revision, which can then be approved and sent.
    - The 429 scenario test fails on the old code by code-read: `ERR_PRISM_WORK_HTTP` had no class, so it went to `markUnknown` and the draft to `unknown`. It was not run against the old code.
    - For Task 7: read retries can use `WorkToolError.retryAfterMs` / `parseRetryAfter` from `http.ts`. For Task 8: `_LIMIT` is terminal and now rejects the draft, so a queue-full error from the new CLI queue must not be `ERR_PRISM_WORK_LIMIT` (Task 8 amended). Left as is (Further Actions): CLI output-limit errors (`stdout`/`stderr` caps, `parseCliJson` limits) are `ERR_PRISM_WORK_LIMIT` after the process ran, so they are classified terminal ("the draft was not sent") although the CLI may have sent; it was terminal before this task too, so a resend never happens, but the message can be wrong.
    - Checks: `bun test work openapi` in `packages/tools` 435 pass / 12 skip / 0 fail (Task 4: 428; +7 new, no existing test edited). `@arnilo/prism-tools` `tsc --noEmit` clean; biome clean on `connectors/`. Root `bun run typecheck`: only `@arnilo/prism-extensions` errors, all in files this task did not touch (store-sqlite, mcp, governance, rag, web, provider-kit).
    - Baseline diff (`arnilo__prism-tools.txt`, all this task, `./work/connectors`): `WorkToolError` (constructor gains `details?: WorkToolErrorDetails`; `readonly retryAfterMs?`, `readonly status?`) and the new `WorkToolErrorDetails` interface. No removal. Written with `runGates({ release: loadRelease(root), updateBaseline: true, skipTarball: true, packageName: "@arnilo/prism-tools" })` from a scratch script (it then stops at the version-range check, as no version was passed; the baseline is written first). No name retired, so no sweep.
    - `host-builder-index.mjs` regenerated, `--check` fresh. The regenerated `api.json` also picked up `MemorySleepProceduresConfig` / `MemorySleepTriggersConfig` and the wider Sleep `jobs` union, which were already stale from other uncommitted memory-system work.

- [x] Task 6: List tools page and say when they were cut; every write tool resumes a draft
  - Acceptance Criteria:
    - Functional:
      - Preconditions: Task 1 and plan 251 Task 3 (mail normalization).
      - HTTP adapters: Graph `@odata.nextLink` and Google `nextPageToken` become `nextCursor`. The cursor is the provider's page token only (Graph: the `$skiptoken` value of the next link, whose origin and path must match the request's; Google: `nextPageToken`), base64url-encoded with the tool name. A list tool accepts `cursor`; a cursor from another tool or a malformed one is `ERR_PRISM_WORK_INPUT`. No URL from the model or the provider is fetched directly.
      - CLI adapters: when a list is cut by `maxItemsPerPage`, `maxAggregateItems` or `maxPaginationPages` (`cli.ts:284-310`), the page has `truncated: true` instead of an error where the parser already has the first page.
      - `normalize*Page` (`normalize.ts:100-119`) receives and returns `nextCursor` and `truncated`.
      - One `writeToolSchema(properties)` helper adds `draftId` and `revision` to every connector write tool (as executed: no field is required by the schema, since a resume passes only `draftId`; `requireUnlessDraft(args, required)` checks the required fields of a call without `draftId`). Today share, To Do, task, and docs/sheets/slides-create schemas lack them and are `additionalProperties: false` (`m365-tools.ts:242-306`, `gws-tools.ts:216-287, 318-325, 346-353`), so each call creates a new draft.
      - The model-facing `idempotencyKey` argument is removed from every draft schema (it is stripped at `tool-helpers.ts:197` and never used; the kernel supplies the key).
      - Scenario (code-read): a Graph mail list returning 50 items and `@odata.nextLink`; today the model sees 50 items and no sign of more. After the task the result has `nextCursor`, and `m365_mail_list { cursor }` returns the next page.
    - Performance: n/a — the model asks for more pages explicitly.
    - Code Quality: One cursor codec; one write-schema helper.
    - Security: The cursor carries a token, not a URL; the adapter rebuilds the URL on the allowed origin.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/connectors/{normalize,microsoft365-http,google-workspace-http,cli,m365-tools,gws-tools,tool-helpers}.ts`; `types.ts:111-116` (`WorkPage`)
    - Options Considered:
      - Return the next link as the cursor — rejected: a model-supplied URL would be fetched with the connector token.
      - Fetch all pages up to the caps — rejected: costs requests and context the model may not need.
    - Chosen Approach:
      - Opaque token cursors on HTTP; `truncated` on CLI; one write schema.
    - API Notes and Examples:
      ```ts
      // m365_mail_list -> { items: [...50], nextCursor: "bTM2NV9tYWlsX2xpc3Q6…", untrusted: true }
      // m365_mail_list { cursor: "bTM2NV9tYWlsX2xpc3Q6…" } -> next page
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/connectors/{normalize,microsoft365-http,google-workspace-http,cli,m365-tools,gws-tools,tool-helpers}.ts`, `connectors/cursor.ts` (new)
      - `packages/tools/work/src/connectors/__tests__/pagination.test.ts`: new; existing tool-schema tests
      - (As executed.) `connectors/{microsoft365,google-workspace,index}.ts` (CLI caps, `pageToken`, the `WorkPageInfo` export); `__tests__/{google-workspace-http,work-tools}.test.ts` (the `pageAll` result shape)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: regenerated (the `normalize*Page` signatures and `WorkPageInfo`)
      - `packages/hosts/host-builder/data/` if the tool schemas are indexed (`bun scripts/host-builder-index.mjs --check`)
      - `packages/tools/work/README.md` (paging, draft resume), `CHANGELOG.md`
    - References:
      - `tools-work TW-5`; `tools-work TW-10` (the ignored `idempotencyKey` argument)
  - Test Cases to Write:
    - `graph_list_returns_and_accepts_cursor` (the scenario): fails today (no cursor).
    - `cursor_from_other_tool_is_refused`, `next_link_on_other_origin_is_refused`.
    - `cli_list_cut_by_cap_is_truncated`.
    - `every_write_tool_accepts_draft_id_and_revision`: iterates `WORK_MUTATING_TOOL_NAMES`.
    - `no_write_tool_offers_idempotency_key`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — tool schemas and list results
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added and Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-19):
    - Cursor (`connectors/cursor.ts`, new): `encodeCursor(tool, token)` = base64url of `<tool>:<token>`; `decodeCursor(tool, cursor)` refuses a non-string, empty, over 8,192-character or non-base64url cursor, another tool's prefix, an empty token or one with NUL, all `ERR_PRISM_WORK_INPUT`. Internal (not exported from `./work/connectors`).
    - Tool layer (`tool-helpers.ts`): `listToolSchema(properties, required?)` adds `cursor`; `listArgs` decodes `cursor` into the adapter argument `pageToken` and drops a `pageToken` the model passed directly; `listPageInfo` turns the adapter result's `nextPageToken` into `nextCursor` and carries its `truncated`; `listResult(adapter, op, tool, args, context, normalize)` runs a list tool in one call (all nine list tools use it; `gws_file_list` no longer flattens pages itself). `writeToolSchema(properties)` and `requireUnlessDraft(args, required)` as in Functional; all 19 write tools use them. The defensive strip of an `idempotencyKey` argument in `loadOrCreateDraft` stays, for hosts that turn argument validation off.
    - Adapters: the Graph HTTP adapter's list ops (mail, calendar/calendarView, files, To Do, Planner) go through `graphPage`, which replaces `@odata.nextLink` with `nextPageToken`. Graph pages mail with `$skip`, not `$skiptoken`, so the token is `t:<$skiptoken>` or `n:<$skip digits>`; a next link on another origin or path, with userinfo, or with neither is not followed and the page gets `truncated: true`. `setPageToken` puts the token back as `$skiptoken`/`$skip` (anything else `ERR_PRISM_WORK_INPUT`). The Google HTTP adapter sends `pageToken` on mail, calendar and task lists; Drive `listFiles` starts at it and returns `{ files, nextPageToken?, truncated? }` (was a raw page, or an array of pages with `pageAll`); a page over `maxItemsPerPage` or files past `maxAggregateItems` are cut with `truncated: true` instead of `ERR_PRISM_WORK_LIMIT`, and reaching `maxPaginationPages` with pages left returns the token as a cursor. The gws CLI passes `pageToken` in `--params` for its four lists (so a token the CLI returns, e.g. from `tasks list`, round-trips), caps a single list at `maxItemsPerPage` (`capCliList`, new in `cli.ts`), and reads `--page-all` through `parseCliNdjsonPages` (new; lines past `maxPaginationPages` dropped, `truncated`) and `cliFilePages` (each page cut to `maxItemsPerPage`, the whole to `maxAggregateItems`). `parseCliNdjson` keeps its throwing behavior. The m365 CLI caps a list at `maxAggregateItems` (the CLI fetches every page itself) and refuses `pageToken` with `ERR_PRISM_WORK_CAPABILITY` (it has no cursor).
    - Deviation: the plan put a `maxItemsPerPage` cut for every list in the tool layer. That cut a `pageAll` aggregate (default 200) to 50 and read the tool's limits, not the adapter's, so the caps live in the adapters instead.
    - Tests changed: `google-workspace-http.test.ts` `paginates Drive…` and `work-tools.test.ts` `createGoogleWorkspaceCliAdapter…` now read the `{ files }` shape. New `pagination.test.ts` (11): the five named tests plus `carries a $skiptoken…`, `a model-supplied pageToken is dropped`, `google lists return and accept nextPageToken…`, `a write tool that had no draftId resumes its pending draft` (`m365_todo_draft_add`: `pending_approval`, then `{ draftId, revision }` executes with one POST), `a write call without a draft still needs its required fields`. `graph_list_returns_and_accepts_cursor` fails on the old code by code-read (no cursor); not run against it.
    - Checks: `bun test work openapi` in `packages/tools` 444 pass / 12 skip / 2 fail; the two failures were the document-reader timing tests (`envelope: a max-page document…`, `a plain Uint8Array extracts…`) timing out at 5 s with host load average 50–64; both pass on a rerun of that file, and this task did not touch `document-reader/`. `@arnilo/prism-tools` `tsc --noEmit` clean; biome clean on `connectors/`. Root `bun run typecheck`: only the `@arnilo/prism-extensions` errors noted in Tasks 4–5, none in work files.
    - Baseline diff (`arnilo__prism-tools.txt`, all this task, `./work/connectors`): `normalizeCalendarPage`, `normalizeFilePage`, `normalizeMailPage`, `normalizeTaskPage` take `info?: WorkPageInfo` instead of `nextCursor?: string` (breaking for a caller that passed a cursor string; no in-repo caller did); new `WorkPageInfo` interface. No removal. Written as in Task 5 (`runGates` from a scratch script, stopped at the version-range check after writing). The legacy `arnilo__prism-work-tools.txt` still lists the old signatures; it was not updated by Tasks 4–5 either (no gate reads it for this package). No name retired, so no sweep.
    - `host-builder-index.mjs` regenerated, `--check` fresh. The regeneration also picked up entries that were already stale from other uncommitted work (channels, browser, web search).

- [x] Task 7: Options that were accepted and ignored either work or are gone
  - Acceptance Criteria:
    - Functional:
      - Preconditions: Tasks 5–6 and plan 251 Task 4.
      - `maxRetries`: the HTTP connector retries a `GET` on `429` or `503` up to `maxRetries` times (default 2), waiting `Retry-After` (capped at `timeoutMs`) or 500 ms × 2^attempt with jitter. (Task 5 added `parseRetryAfter` in `http.ts` and `WorkToolError.retryAfterMs`; reuse them.) A write (`POST`, `PATCH`, `PUT`, `DELETE`) is never retried by the connector; its retry is the next tool call through the idempotency claim (Task 4). The idempotency store keeps using `maxRetries + 1` as its attempt count; the README says both.
      - `maxIdempotencyKeyBytes`: `idempotency.begin` refuses a key over the limit with `ERR_PRISM_WORK_LIMIT` (today unused).
      - `maxAttachmentBytes`: no connector sends attachments, so the field is deleted from `WorkLimits` and the defaults, with a baseline regeneration and the retired-names sweep.
      - HTTP adapters from package config: `connectors.microsoft365.transport` and `connectors.google.transport` (`"cli"` default, or `"http"`) select `createMicrosoft365HttpAdapter` / `createGoogleWorkspaceHttpAdapter`, built with the same credential (`tokenProviderFrom`, `index.ts:85-102`). With `"http"`, `m365_file_get` and `gws_file_get` are reachable from config.
      - README: the reader section says the `work.reader` service exists only when `reader` is set (for example `reader: {}`), and that `reader.formats` then defaults to all four (`README.md:39`; `index.ts:106-107`).
    - Performance: At most `maxRetries` extra requests per read, only on `429`/`503`.
    - Code Quality: No limit field without a reader.
    - Security: Writes are never retried blindly.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/connectors/{limits,types,http,idempotency}.ts`; `work/src/index.ts:80-110, 166-230`; `work/src/config.ts:11-30, 100-115`; `work/README.md:30-60`
    - Options Considered:
      - Delete `maxRetries` too — rejected: Graph and Google rate-limit reads routinely; a bounded retry with `Retry-After` is what the option promised.
      - Keep `maxAttachmentBytes` for a future attachment tool — rejected: a limit that bounds nothing misleads hosts; the attachment feature (plan 274's area) adds its own.
    - Chosen Approach:
      - Implement retries for reads and the key limit; delete the attachment limit; expose the HTTP transport; fix the README.
    - API Notes and Examples:
      ```jsonc
      { "connectors": { "microsoft365": { "credential": "env:M365_TOKEN", "transport": "http" } } }
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/connectors/{limits,types,http,idempotency}.ts`, `work/src/{index,config}.ts`
      - `packages/tools/work/src/connectors/__tests__/http.test.ts`, `work/src/__tests__/package.test.ts`
      - (As executed.) `connectors/tool-helpers.ts` (the key limit and the attempt count at the claim, `runClaimed`)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-work-tools.txt`; regenerate, then `bun scripts/retired-names.mjs --generate`; attribute in the task note
      - `docs/limits.md` (rows for the changed limits; `bun scripts/limits-inventory.mjs`), `scripts/limits-inventory.json` (hand-edited)
      - `packages/hosts/host-builder/data/{api,errors}.json` (regenerated)
      - `packages/tools/work/README.md`, `CHANGELOG.md`
    - References:
      - `tools-work TW-10`
  - Test Cases to Write:
    - `read_retries_on_429_with_retry_after`: two `429`s then `200`; three requests, waits honor the header; fails today (one request).
    - `write_is_never_retried_by_connector`.
    - `idempotency_key_over_limit_is_refused`.
    - `http_transport_from_config_registers_file_get`.
    - `no_retired_name_in_live_tree` passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — config keys, a removed limit, retry behavior
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`, `docs/limits.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added, Changed, Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-19):
    - `maxRetries` (`connectors/http.ts`): the per-operation client that `createWorkHttpClient` returns retries a request whose method is `GET` (the default) when it fails with a `WorkToolError` whose `status` is `429` or `503`, up to `limits.maxRetries` times. The wait is `retryAfterMs` (Task 5) or 500 ms × 2^attempt scaled into [½, 1) by `random()`, capped at `limits.timeoutMs`; it is abortable, and an aborted signal stops the loop. Any other method sends once. The page requests of one operation still share one token resolution. Two internal options, `sleep` and `random`, are test seams on the unexported `WorkHttpClientOptions`; the adapters do not expose them. The CLI adapters do not retry (no status to read).
    - Attempt count: `runClaimed` (`tool-helpers.ts`) now passes `maxAttempts: limits.maxRetries + 1` to `store.begin`, from the tools' `options.limits`. Before, the store's own default (`DEFAULT_WORK_LIMITS.maxRetries + 1`) always applied, so a host-set `maxRetries` did not reach it. The store default is unchanged.
    - `maxIdempotencyKeyBytes`: checked in `runClaimed` before `store.begin`, on both the claim key (`draft:<provider>:<draftId>@<revision>`) and the kernel call key, so it holds for any host store; over the limit is `ERR_PRISM_WORK_LIMIT` "Idempotency key exceeds maxIdempotencyKeyBytes" and nothing is claimed or sent. The memory store's own 2 KiB key bound (`validateKey`) stays as its input check. Deviation from the plan text ("`idempotency.begin` refuses"): the store interface carries no limits, so the check sits at the one call site. The kernel key is 85 bytes (`prism:tool-effect:v1:<sha256 hex>`), under the 256 default.
    - `maxAttachmentBytes` deleted from `WorkLimits` and `DEFAULT_WORK_LIMITS`; no reader anywhere in `packages/tools/work`. The channels `ChannelLimits.maxAttachmentBytes` is a different field and stays.
    - Transport: `ToolsWorkConnectorConfig.transport?: "cli" | "http"` (schema enum, no schema `default`: a default made the config resolver create an absent `google` object and fail its required `credential`, breaking every connector test; absent means CLI). With `"http"` setup builds `createMicrosoft365HttpAdapter` / `createGoogleWorkspaceHttpAdapter` with `tokenProviderFrom(...)`, `accessEnvVar` `M365_ACCESSTOKEN` / `GOOGLE_ACCESS_TOKEN` (the names `tokenProviderFrom` already puts a plain value under; one `ACCESS_ENV_VAR` table now serves both), `allowedOps`, the drafts service and the root filesystem; it needs `identity` but no `binary` or `configDir`. The HTTP adapters' default ops already include `file.get`, so `m365_file_get` / `gws_file_get` register.
    - README: the reader sentence and a `reader` config row say the service exists only when `reader` is set (`{}` is enough) and `formats` then defaults to all four; the connector section documents `transport`, the read retry, the write rule, the attempt count and the key limit; the config table gains `connectors.*.transport`.
    - Tests: new `connectors/__tests__/http.test.ts` (7): `read_retries_on_429_with_retry_after` (two `429` with `Retry-After: 3` then `200`: three requests, waits `[3000, 3000]`; one request on the old code by code-read, not run against it), the jittered backoff and the `timeoutMs` cap, a read stopping after `maxRetries` with the status kept, no retry on `500`, `write_is_never_retried_by_connector` (`POST`/`PATCH`/`PUT`/`DELETE`, one request each, no wait), `idempotency_key_over_limit_is_refused` (`m365_mail_draft_send` with limit 32: `ERR_PRISM_WORK_LIMIT`, no send) and a key within the default limit executing once. `package.test.ts`: `http_transport_from_config_registers_file_get` (both providers with `transport: "http"` and no binary register `*_file_get`; the CLI default does not register `m365_file_get`).
    - Checks: `bun test work/src/connectors work/src/__tests__` in `packages/tools` 146 pass / 0 fail. The whole `bun test work` run was 415 pass / 3 fail: the two document-reader timing tests Task 6 names and `cell_bomb_is_refused_before_the_library_parse`, at load average 47; `zip-bounds.test.ts` passes alone, and the reader envelope test still fails alone under that load (12.5 s at `--timeout=30000`); this task did not touch `document-reader/` or `documents/`. `@arnilo/prism-tools` `tsc --noEmit` clean; biome clean on the changed files. Root `bun run typecheck`: only the `@arnilo/prism-extensions` errors noted in Tasks 4–5, none in work files.
    - Baseline diff (`arnilo__prism-tools.txt`, this task): `./work ToolsWorkConnectorConfig` gains `readonly transport?: "cli" | "http"`; `./work/connectors WorkLimits` loses `readonly maxAttachmentBytes?: number` (the removal). Written as in Task 5 (`runGates` from a scratch script, `packageName: "@arnilo/prism-tools"`, stopped at the version-range check after writing; only that file changed). The regeneration also rewrote rows from other uncommitted work (`./browser` and others) that the file did not yet match; those are not this task's. The legacy `arnilo__prism-work-tools.txt` was not updated, as in Tasks 4–6 (no gate reads it for this package).
    - Sweep: `bun scripts/retired-names.mjs --generate` changed nothing (the sweep tracks exports, error codes, flags and tool names; a `WorkLimits` field is none of them). `git grep maxAttachmentBytes` outside channels finds no work use. `bun scripts/retired-names.mjs` / `retired-names.test.mjs` `no_retired_name_in_live_tree` fail on one hit, `packages/hosts/channels/README.md:258 operationId`, from other uncommitted channels work, not this plan.
    - Limits inventory (hand-edited, as `--update` reseeds everything): `DEFAULT_WORK_LIMITS` default string updated in `scripts/limits-inventory.json` and `docs/limits.md`; new `format` rows `RETRY_BASE_MS` (this task) and `MAX_CURSOR_LENGTH` (Task 6 left it unlisted). `bun scripts/limits-inventory.mjs` reports no `tools/work` finding; its other findings predate this task.
    - `host-builder-index.mjs` regenerated (`api.json`: `transport` added, `maxAttachmentBytes` removed; `errors.json`: an `http.ts` line number), `--check` fresh.

- [x] Task 8: CLI adapters — numeric version compare and a queue instead of a rejection
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 1.
      - One `compareVersions(a, b)` (numeric segment compare of `major.minor.patch`, leading `v` stripped, a pre-release tag sorts before its release) replaces the string compares at `microsoft365.ts:341` and `google-workspace.ts:402`. An unparseable CLI version fails `ERR_PRISM_WORK_VERSION` naming the value.
      - `createCliRunner.exec` (`cli.ts:252-266`) waits for a slot instead of throwing `CLI concurrency exhausted`. Waiters are FIFO, bounded by `limits.maxQueuedCalls` (new, default 32; past it the call fails `ERR_PRISM_WORK_LIMIT`), and a waiter whose signal aborts leaves the queue. The `timeoutMs` clock starts at spawn.
      - (Amended by Task 5, 2026-12-19.) Since Task 5, `ERR_PRISM_WORK_LIMIT` is a terminal failure that marks a write's draft `rejected`. A full queue is transient and nothing was spawned, so its error must classify as retryable: give it its own code (for example `ERR_PRISM_WORK_BUSY`) and add that code to `RETRYABLE_CODES` in `tool-helpers.ts`, with a test that a queue-full write leaves the draft `approved`.
      - Probe (`tools-work TW-8`): with `minVersion: "9.0.0"` and a CLI reporting `v10.2.0`, `ensureReady` succeeds (today `ERR_PRISM_WORK_VERSION`); four parallel `runOp` calls with `maxConcurrency: 2` all return `ok` (today `ok | ok | CLI concurrency exhausted | CLI concurrency exhausted`).
    - Performance: Calls past the cap wait instead of failing; at most `maxConcurrency` processes run.
    - Code Quality: One version helper; one semaphore.
    - Security: The process cap is unchanged; the queue is bounded.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/connectors/{cli,microsoft365,google-workspace,limits}.ts`
    - Options Considered:
      - A semver dependency — rejected: three numeric segments need no package.
      - Raise `maxConcurrency` to the kernel round size — rejected: the cap protects the host; the queue removes the false failure.
    - Chosen Approach:
      - Numeric compare; bounded FIFO queue.
    - API Notes and Examples:
      ```ts
      compareVersions("v10.2.0", "9.0.0") // 1
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/connectors/{cli,microsoft365,google-workspace,limits,types}.ts`
      - `packages/tools/work/src/connectors/__tests__/cli.test.ts`
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (additive limit); regenerate and record
      - `docs/limits.md`, `packages/tools/work/README.md`, `CHANGELOG.md`
      - (As executed.) `connectors/tool-helpers.ts` (`ERR_PRISM_WORK_BUSY` in `RETRYABLE_CODES`), `connectors/__tests__/failure-classes.test.ts`, `packages/hosts/host-builder/data/{api,errors}.json` (regenerated); `docs/limits.md` unchanged (see notes)
    - References:
      - `tools-work TW-8`
  - Test Cases to Write:
    - `cli_version_ten_satisfies_nine` (probe): fails on today's string compare.
    - `cli_calls_past_cap_queue` (probe): fails on today's rejection.
    - `cli_queue_is_bounded`, `aborted_waiter_leaves_queue`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a limit and queueing behavior
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`, `docs/limits.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-19):
    - Version (`connectors/cli.ts`): `compareVersions(a, b)` returns `-1 | 0 | 1` from a numeric compare of `major.minor.patch`. It strips a leading `v`, ignores `+build`, sorts a pre-release before its release, and compares pre-release identifiers as SemVer does (numeric ones numerically and below alphanumeric ones). It reads the last whitespace-separated token, so `gws 0.22.5` parses as well as `"v10.2.0"`. A value that is not `major.minor.patch` (for example `10.2` or `nightly`) fails `ERR_PRISM_WORK_VERSION` "Unparseable CLI version: \"…\"", quoting the value cut to 64 chars. `assertMinVersion(version, minVersion)` replaces the two string compares in `microsoft365.ts` and `google-workspace.ts`. It parses only when `minVersion` is set, so a host without `minVersion` is unaffected by an odd version string. Both helpers are module exports of `cli.ts` and are not re-exported from `connectors/index.ts`, so the public surface is unchanged.
    - Queue (`createCliRunner`): `acquire` / `release` around `execImpl`. A free slot is taken at once. Past `maxConcurrency` the call waits in a FIFO array of grant callbacks, and `release` hands the slot straight to the next waiter (`active` is not decremented), so no later caller can jump the queue. Past `maxQueuedCalls` (new `WorkLimits` field, default 32) the call fails `ERR_PRISM_WORK_BUSY` "CLI call queue is full (maxQueuedCalls N)". A waiter whose `runOpts.signal` aborts is spliced out and fails `ERR_PRISM_WORK_ABORTED`, and an already-aborted call never queues. The `AbortSignal.timeout(timeoutMs)` is created after the slot is acquired, so the clock starts at spawn. `maxConcurrency: 0` fails every call `ERR_PRISM_WORK_LIMIT` "no process may run" (before this task it also failed, with "concurrency exhausted"); without that check a call would wait forever. With `maxQueuedCalls: 0` the runner rejects past the cap as before, but with the retryable code.
    - Classification (the Task 5 amendment): `ERR_PRISM_WORK_BUSY` was added to `RETRYABLE_CODES` in `tool-helpers.ts`. A queue-full write leaves the draft `approved` and the claim `failed_retryable`. The test is `cli_queue_full_write_is_retryable_and_keeps_draft` in `failure-classes.test.ts`: a real runner with `maxConcurrency: 1, maxQueuedCalls: 0` and one held call. The adapter's version check is the call refused there, and it runs inside the claim.
    - Tests: the new `connectors/__tests__/cli.test.ts` has 9 tests. `compareVersions` cases; the unparseable value named; `cli_version_ten_satisfies_nine` (probe, through `createMicrosoft365CliAdapter.ensureReady`, plus `11.0.0` still refusing `v10.2.0`); `cli_calls_past_cap_queue` (probe: four parallel `runOp("mail.list")` with `maxConcurrency: 2` all fulfil, peak 2); FIFO order with one timeout signal per spawn; `cli_queue_is_bounded`; `aborted_waiter_leaves_queue` (its place is reused, and the next call runs after the holder); already-aborted plus `maxConcurrency: 0`; and a failing call that hands its slot on. The probes fail on the old code by code-read, not by a run against it (`"10.2.0" < "9.0.0"` is true as strings; the old runner threw at `active >= maxConcurrency`).
    - Checks: `bun test work/src/connectors work/src/__tests__` in `packages/tools` gave 156 pass / 0 fail. `bun test work` gave 426 pass / 2 fail, the document-reader timing tests Tasks 6–7 name (5 s timeouts at load average 41–47; this task did not touch `document-reader/`). `@arnilo/prism-tools` `tsc --noEmit` is clean. Biome is clean on `connectors/`. Root `bun run typecheck` shows only the `@arnilo/prism-extensions` errors from Tasks 4–7, none in work files.
    - Baseline diff (`arnilo__prism-tools.txt`, this task): `./work/connectors WorkLimits` gains `readonly maxQueuedCalls?: number` (additive). It was hand-edited into the one row in sorted member order instead of regenerated, so the other uncommitted rows the Task 7 regeneration swept stay as they were. No removals. The legacy `arnilo__prism-work-tools.txt` is not updated, as in Tasks 4–7.
    - Sweep: no name, code or flag was retired (`ERR_PRISM_WORK_BUSY` is new), so the sweep has nothing new to cover. `bun scripts/retired-names.mjs` still reports only the one hit Task 7 recorded (`packages/hosts/channels/README.md:258 operationId`, from other uncommitted channels work).
    - Limits: `bun scripts/limits-inventory.mjs` reports no `tools/work` finding. The `DEFAULT_WORK_LIMITS` default string in `docs/limits.md` and `scripts/limits-inventory.json` is cut at 160 chars, before `maxConcurrency`, so adding `maxQueuedCalls` changes neither file. The README connector section documents the queue, `maxQueuedCalls`, `ERR_PRISM_WORK_BUSY`, abort and the spawn-time clock, and the numeric `minVersion` compare. `CHANGELOG.md` gains an `[Unreleased]` Fixed entry.
    - `host-builder-index.mjs` was regenerated: `api.json` has `maxQueuedCalls`; `errors.json` has `ERR_PRISM_WORK_BUSY`, `ERR_PRISM_WORK_VERSION` now first seen in `cli.ts`, and moved line numbers. `--check` reports fresh. In `scripts/host-builder-index.test.mjs`, the freshness tests pass with `--timeout=120000` (they time out at the default under this load). The tarball-budget test fails on 1,084,703 vs limit 1,071,693 bytes. That growth comes from the uncommitted tree; it was already recorded as pre-existing and handed to plan 252. This task adds under 1 KB.
    - For Task 9: argv is still built in `buildMicrosoft365Argv` / `buildGoogleWorkspaceArgv` and checked by `assertSafeArgv` before `runner.exec`. The queue sits inside `exec` after `assertSafeArgv`, so a refused argv never takes a queue place.

- [x] Task 9: Model values never become CLI options
  - Acceptance Criteria:
    - Functional:
      - Preconditions: Tasks 1 and 8.
      - `buildMicrosoft365Argv` and `buildGoogleWorkspaceArgv` emit every option that carries a model value as one token `--name=value` (the form the CLI for Microsoft 365 documents for values that start with `-`). Fixed tokens (command words, `--output json`) are unchanged.
      - Enumerated values are checked in the CLI builders as the HTTP adapter does (`microsoft365-http.ts:256-259`): `bodyContentType` ∈ {`Text`, `HTML`}, and the other enumerated arguments listed in a table beside the builders (share `type`/`role`, task status).
      - `assertSafeArgv` (`cli.ts:24-34`) also refuses a token that is exactly a model value starting with `-` where the builder could not use `--name=value` (positional arguments, if any; the task note lists them).
      - (As executed, 2026-12-19.) Neither builder has a positional model argument. The only builder that cannot use `--name=value` is gws, so the refusal sits in the gws builder's `opt` helper, which knows which tokens are model values. `assertSafeArgv` sees only the argv and cannot tell a value from an option, so it is unchanged. Both adapters now build and check the argv before the token and version steps, so a refused value starts no process, not even `version`.
      - The gws `--params` JSON path is unchanged (values inside JSON are not options).
      - Scenario: `m365_mail_draft_send { to: "a@example.com", subject: "s", bodyContents: "b", bodyContentType: "--attachment=/home/agent/.ssh/id_rsa" }` fails `ERR_PRISM_WORK_INPUT` before any process starts; `bodyContents: "- item one"` is sent as `--bodyContents=- item one`.
      - Unverified assumption: the gws CLI (clap) accepts `--name=value` for every option the builder uses. The gated live test (`PRISM_LIVE_GWS=1`) runs `gws gmail +send --to=… --subject=-x …` against a test account; until it passes, the gws builder keeps separate tokens and refuses `-`-prefixed values, and the task note says which path shipped.
    - Performance: n/a.
    - Code Quality: One `opt(name, value)` token helper per builder.
    - Security: A model value cannot add a CLI option, such as an attachment of a host file.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/connectors/microsoft365.ts:56-266`, `google-workspace.ts:150-300`, `cli.ts:1-40`, `microsoft365-http.ts:250-275`
      - context7 `/pnp/cli-microsoft365` "Using CLI > Values starting with a dash (-)": `m365 planner task get --id=-9rMKQooUjZdxgv1qQVZYABEuw`
    - Options Considered:
      - Refuse every value starting with `-` — rejected: a mail body or subject may start with `-`; refusing would break real messages.
      - Insert `--` before values — rejected: `--` ends option parsing for the remaining argv, which the builders interleave with options.
    - Chosen Approach:
      - `--name=value` tokens plus enum checks.
    - API Notes and Examples:
      ```ts
      ["outlook", "mail", "send", "--output", "json", "--to=a@example.com", "--subject=s", "--bodyContents=- item one", "--bodyContentType=Text"]
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/connectors/{microsoft365,google-workspace,cli}.ts`
      - `packages/tools/work/src/connectors/__tests__/argv.test.ts` (or the existing builder tests); a gated `live.test.ts` case for gws
      - `CHANGELOG.md`
      - (As executed.) `connectors/__tests__/gws-live.test.ts` (the gated leg), `scripts/live-matrix.json` (`work/gws-argv-live`), `scripts/live.env.example`, `docs/live-testing.md` (regenerated), `packages/tools/work/README.md`; the argv-shape pins in `__tests__/{work-tools,drafts,upload-source,args}.test.ts`; `packages/hosts/host-builder/data/*` (regenerated)
    - References:
      - `tools-work TW-S4`
  - Test Cases to Write:
    - `enum_value_starting_with_dash_is_refused` (the scenario): fails today (becomes another option).
    - `model_values_are_single_name_value_tokens`: for every builder op, no model value is its own argv token.
    - `body_starting_with_dash_is_sent`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — stricter input
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-19):
    - m365 (`microsoft365.ts`): `opt(name, value)` returns one `--name=value` token. Every model value in `buildMicrosoft365Argv` goes through it, including the upload `filePath` (the private copy path) and the defaults (`--folderName=inbox`, `--calendarName=Calendar`). Fixed tokens are unchanged (`--output json`, `--status completed`, `--percentComplete 100`). Two small helpers removed repeated blocks: `userOpts` (`--userName` / `--userId`, at most one) and `todoListOpt` (`--listName` / `--listId`, exactly one). `M365_CLI_ENUMS` beside the builder lists `bodyContentType` (`Text`/`HTML`) and the share `type` (`view`/`edit`). `enumArg` checks them with the HTTP adapter's message: "bodyContentType must be Text or HTML". Before this task the CLI path passed `bodyContentType` through unchecked. The share `scope` keeps its own check, because `anonymous` is a policy error, not an input error.
    - gws (`google-workspace.ts`): no `gws` binary or test account is on this machine, so the live leg did not run. The gws builder keeps separate tokens, as the task says for that case. Its `opt(name, value)` returns `["--name", value]` and refuses a value that starts with `-` (`ERR_PRISM_WORK_INPUT` `subject must not start with "-"`). The model values outside JSON are the `+send` fields (`to`, `subject`, `body`, `cc`, `bcc`, `from`) and the `--upload` path. Everything else is inside `--params` / `--json` JSON and is unchanged. A Gmail subject or body that starts with `-` is refused on the gws CLI path until the live leg passes; the gws HTTP adapter is unaffected. Task status (`completed`) is a fixed value; gws share `type` / `role` were already checked.
    - Order: `runCli` in both CLI adapters now builds the argv and runs `assertSafeArgv` before `tokenEnv` and `checkVersion`. The scenario therefore starts no process at all. Before, the `version` process ran first. Through `executeApprovedMutation`, the refusal is a terminal failure (Task 5): the error reads "bodyContentType must be Text or HTML; the draft was not sent". The draft is still saved with the bad value when it is created unapproved, because no draft-time validation hook exists; the value fails at execution.
    - Live leg: `work/gws-argv-live` (`connectors/__tests__/gws-live.test.ts`) needs `PRISM_LIVE_GWS=1`, `PRISM_LIVE_GWS_BIN` and `PRISM_LIVE_GWS_TO`. It runs `gws gmail +send --to=… --subject=-x… --body=- item one` (one send to the test mailbox) and expects exit 0. It is in `scripts/live-matrix.json` and `live.env.example`, and `docs/live-testing.md` is regenerated. It skips here. Switching gws to `--name=value` once it passes → Further Actions.
    - Tests: the new `connectors/__tests__/argv.test.ts` has 3 tests. `enum_value_starting_with_dash_is_refused` is the scenario through `m365_mail_draft_send`: `ERR_PRISM_WORK_INPUT`, zero spawns, plus `text` and a dashed share `type` refused. `body_starting_with_dash_is_sent` checks the exact argv from the plan's example. `model_values_are_single_name_value_tokens`: for every m365 op except `version`/`file.get`, each free argument set to `--evil-<key>=/home/agent/.ssh/id_rsa` appears only as `--<key>=<value>`, and no token starts with `--evil-`. For 14 gws ops (the `*.update` ops are left out; their values are JSON only), the same values are refused (only `mail.send` and `file.add`) or stay inside JSON. The scenario fails on the old code by code-read, not by a run against it: `bodyContentType` was pushed as its own token after `--bodyContentType`, so the old argv held `--bodyContentType --attachment=…`. Existing pins moved to the new form: `work-tools.test.ts` (m365 shapes), `drafts.test.ts` (subject read from `--subject=`), `upload-source.test.ts` (fake runner reads `--filePath=` or `--upload <path>`) and `args.test.ts` (`--folderName=inbox`; absent-field check by prefix).
    - Checks: `bun test work` in `packages/tools` gave 431 pass / 0 fail. `@arnilo/prism-tools` `tsc --noEmit` is clean, and Biome is clean on `connectors/`. Root `bun run typecheck` has 22 errors, all in `@arnilo/prism-extensions` (other uncommitted work, as in Tasks 4–8), none in work files. `scripts/live-matrix.test.mjs` and `scripts/live-doc-check.test.mjs` pass. `scripts/e2e-coverage.test.mjs` has 2 failures from other uncommitted work: the unannotated `@arnilo/prism-hosts|./kit` and a missing `tools/coding/.../approval.test.ts`. Neither is from this task.
    - Baseline: no export moved or was added (`opt`, `enumArg`, `M365_CLI_ENUMS` and the helpers are module-private), so there is no baseline diff. Sweep: nothing was retired. `bun scripts/retired-names.mjs` still reports only the `packages/hosts/channels/README.md:258 operationId` hit recorded in Task 7. `host-builder-index.mjs` was regenerated because line numbers moved, and `--check` reports fresh.
    - Docs: a `CHANGELOG.md` `[Unreleased]` Security entry (behavior-changing); the work README connector section explains the argv form, the enum checks and the gws refusal.

- [x] Task 10: The work worker pool — the package reader uses it, tasks have a deadline and abort, and one agent cannot close it for all
  - Acceptance Criteria:
    - Functional:
      - Precondition: plan 251 Task 5 (OOXML bounds run before any parse, inline or on the pool).
      - Built-in parsers (`createPdfParser`, `createDocxParser`, `createOoxmlParser`) carry an internal `poolFormat` mark; `createDocumentReader` offloads by parser (`parser.poolFormat !== undefined` and `shouldOffloadToPool(...)`) instead of by `options.parsers === undefined` (`document-reader/index.ts:97, 128-146`). The package's `buildReader` (`index.ts:106-165`) passes built-in parsers, so its PDF and Office extractions now offload under the same pricing rule. The Mistral OCR parser has no mark and stays in process.
      - (As executed, 2026-12-19.) The mark is a module-private `WeakMap<DocumentParser, string>` in `document-reader/parsers.ts`, read through `poolFormatOf(parser)`; it is not a `poolFormat` field. A field would change the public `DocumentParser` type, and a host parser could set it to have the worker run a different, built-in parser in its place. The reader tests `poolFormatOf(parser) !== undefined`.
      - `runInPool(task, { signal?, timeoutMs? })`: when the signal aborts or the deadline passes, the task rejects (`WorkerPoolError("worker task timed out after <n> ms")` or the abort reason) and its worker is terminated and replaced lazily, because a task cannot be stopped inside the worker. A queued task whose signal aborts leaves the queue.
      - The reader passes `input.signal` and `reader.extractTimeoutMs` (new config and `CreateDocumentReaderOptions` field, default 30,000).
      - `acquireWorkerPool()` returns a `release()`; the package acquires in `setup` and releases in `onDispose` (`index.ts:301`). (As executed: `release()` is async and idempotent; the package calls `prism.onDispose(acquireWorkerPool())` at the end of `setup`, where the old `closeWorkerPool` dispose hook was, so a setup that throws earlier holds nothing.) The pool terminates its workers when the last holder releases. `closeWorkerPool()` stays as the explicit shutdown for tests and hosts and is documented as process-wide.
      - Scenario (code-read): two agents with `toolsWork({ reader: {} })`; agent A is disposed while agent B extracts a PDF on the pool; B's extraction completes (today it rejects `worker pool is closed`).
    - Performance: With the package reader, the 281 KiB PDF fixture's extraction blocks the event loop for at most the pool's measured tick gap (about 5 ms p50, `docs/_evidence/phase127-bun-concurrency.md` §9) instead of about 250–380 ms; the task note records both numbers on this host.
    - Code Quality: Offload is decided per parser in one place; no new pool.
    - Security: The worker env allow-list is unchanged; a stuck parse cannot hold a worker past its deadline.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/runtime/worker-pool.ts` (whole file), `runtime/worker-pool-entry.ts`, `document-reader/index.ts:85-170`, `work/src/index.ts:104-165, 290-302`
      - `docs/_evidence/phase127-bun-concurrency.md` §3, §9 (PDF kept on the pool, three rows reverted), §12.2–§12.3 (the pricing rule)
      - `plans/251-…md` header (shared worker decision; deadlines and abort assigned here) and `plans/250-…md` header
    - Options Considered:
      - Offload every parse — rejected: plan 127 measured result clones of object graphs as a loss; the existing pricing rule decides per call.
      - Cancel inside the worker — rejected: the parsers do not take a signal; terminating the worker is the only bound.
    - Chosen Approach:
      - Per-parser offload, deadline and abort with worker replacement, reference-counted lifetime.
    - API Notes and Examples:
      ```ts
      await runInPool({ kind: "document.extract", payload }, { signal: input.signal, timeoutMs: 30_000 });
      const release = acquireWorkerPool(); prism.onDispose(release);
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/runtime/worker-pool.ts`, `document-reader/{index,parsers}.ts`, `work/src/{index,config}.ts`
      - `packages/tools/work/src/runtime/__tests__/worker-pool.test.ts`, `document-reader/__tests__/reader.test.ts` (or the existing files)
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (additive options and `acquireWorkerPool` if exported); regenerate and record
      - `docs/limits.md`, `packages/tools/work/README.md`, `CHANGELOG.md`
    - References:
      - `tools-work TW-P1`; REPORT §3.7 (shared worker decision, with plans 250 and 251)
  - Test Cases to Write:
    - `package_reader_offloads_pdf`: `workerPoolStats().completed` increments for a package-built reader; fails today.
    - `pool_task_deadline_terminates_worker`: a test-only task kind that never returns rejects at the deadline and the next task runs on a fresh worker. (As executed: the existing `probe.spin` handler with a 30 s synchronous spin plays the stuck task; no new handler.)
    - `aborted_queued_task_leaves_queue`.
    - `disposing_one_agent_keeps_pool_for_another` (the scenario): fails today.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field and pool lifetime
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`, `docs/limits.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-19):
    - Pool (`runtime/worker-pool.ts`): `runInPool(task, { signal?, timeoutMs? })` (new type `WorkerPoolRunOptions`). At the deadline the task rejects with `WorkerPoolError("worker task timed out after <n> ms")`; on abort it rejects with the signal's reason if that is an Error, otherwise `WorkerPoolError("worker task aborted")`. A queued task is spliced out of the queue (counted in `failed`). An in-flight task goes through `dropSlot(..., { terminate: true })`: the worker is terminated and the next task spawns a fresh one, through the same lazy path as a crash. An already-aborted signal rejects before dispatch and spawns nothing. A `timeoutMs` that is not positive is refused with `RangeError`. The timer and the abort listener are cleared on every settle path (reply, crash, close, clone failure). The deadline counts from the call, queue time included. `acquireWorkerPool()` keeps a holder count. The last holder's `release()` calls `closeWorkerPool()`. A pool nobody holds still runs tasks: a host that calls `createDocumentReader` directly, with no package, still offloads, and idle workers are unref'd. `closeWorkerPool()` is now documented as the process-wide shutdown.
    - Reader (`document-reader/index.ts`): `usesDefaultParsers` is gone. The reader offloads when `poolFormatOf(parser) !== undefined` and `shouldOffloadToPool(...)`, and sends the marked format to the worker. It passes `input.signal` and `extractTimeoutMs` (new `CreateDocumentReaderOptions` field, a positive integer checked by `validateCap`, default `DEFAULT_DOCUMENT_EXTRACT_TIMEOUT_MS = 30_000`, a new export). An in-process parse (a host parser, or Mistral OCR, which has its own `timeoutMs`) is not bounded by it. Package: the new `reader.extractTimeoutMs` config (`integer`, minimum 1) is passed through `buildReader`. `buildReader` already passed the built-in factories, which now carry the mark, so the package reader offloads with no other change.
    - Performance (this host, load average ~33, Bun 1.4.5, the 281 KiB 1,000-page `thousand-page.pdf`, package-built reader, 5 warm extractions, 5 ms interval probe including the final gap): inline (the old behavior, mark ignored), the loop was blocked 3,237–5,862 ms per extraction. On the pool, the largest gap was 15–113 ms (p50 0.3–0.4 ms). The inline figure is about 10× the evidence's 250–380 ms because of host load; the pool's largest gap is above the evidence's 5 ms p50 tick gap, because under this load it includes the settle and GC. Both were measured from a temporary script in the package (deleted).
    - Tests: `worker-pool.test.ts` has `pool_task_deadline_terminates_worker` (rejects at 200 ms, `workers` back to 0, and two tasks then run at once), `aborted_queued_task_leaves_queue` (rejects with the given reason, `queued` back to 0, no worker terminated), an in-flight-abort and already-aborted case, and a holder-count case (`the pool closes only when its last holder releases`, with an idempotent second release). `package.test.ts` has `package_reader_offloads_pdf` (`workerPoolStats().completed` +1) and `disposing_one_agent_keeps_pool_for_another` (the scenario: B's PDF extraction is in flight, A is disposed, B gets 1,000 pages, and B's dispose leaves 0 workers). `offload.test.ts` adds a host-supplied PDF parser case (it runs in process on a 281 KiB buffer, with no pool completion) and the `extractTimeoutMs: 0` refusal. Both package tests were run against the old behavior and failed: offload disabled → "the extraction ran on the worker pool"; the old `onDispose(closeWorkerPool)` → `WorkerPoolError: worker pool is closed`. The existing `tools_work_disposes_worker_pool` passes unchanged (a single holder still closes the pool). The PDF tests have a 30 s timeout, and the existing offload test now does too. Under load average ~55, Bun's 5 s default timed out the PDF extracts in `document-reader/__tests__/index.test.ts` (`envelope…`, `a plain Uint8Array…`) once. That run also failed two pool-count tests in `worker-pool.test.ts`, which ran while the timed-out tasks were still busy. The next two runs were green. This is a load flake, not this task (Further Actions).
    - Checks: `bun test work` in `packages/tools` gave 438 pass / 0 fail (twice). `@arnilo/prism-tools` `tsc --noEmit` is clean, and Biome is clean on the touched files. Root `bun run typecheck` has 22 errors, all in `@arnilo/prism-extensions` (other uncommitted work, the same count as in Task 9), none in work files. `scripts/limits-inventory.test.mjs`: the `docs/limits.md` freshness test passes; 4 tests fail on the tree-vs-inventory check from other uncommitted work (removed telegram/approval/loader constants, workflows literal fallbacks), none from work files.
    - Baseline diff (`arnilo__prism-tools.txt`, all this task; additive, no removal): `./work ToolsWorkReaderConfig` gains `readonly extractTimeoutMs?: number`; `./work/document-reader CreateDocumentReaderOptions` gains `readonly extractTimeoutMs?: number`; new row `./work/document-reader DEFAULT_DOCUMENT_EXTRACT_TIMEOUT_MS const = 30000`. `acquireWorkerPool` and `WorkerPoolRunOptions` are not exported (`runtime/` is not a subpath). The baseline was written with `runGates({ release: loadRelease(root), updateBaseline: true, skipTarball: true, packageName: "@arnilo/prism-tools" })` from a scratch script, as in Task 6 (`runGates` is in `scripts/release-gates.mjs`). Sweep: nothing retired.
    - Limits: a `DEFAULT_DOCUMENT_EXTRACT_TIMEOUT_MS` row (policy, 30,000) was added by hand to `scripts/limits-inventory.json`. Trap: `bun scripts/limits-inventory.mjs --emit-docs --dry-run` ignores `--dry-run` and rewrote `docs/limits.md` from the inventory. That page is pure output of the JSON: at HEAD, a worktree emit equals the committed page. So every row in step with the inventory came out the same, and the page now matches the inventory exactly (the freshness test passes). Any row someone had hand-edited out of step with the inventory was replaced by the inventory's version; no copy of the page from before the emit exists to compare.
    - Docs: work README (`reader.extractTimeoutMs` row; pool lifetime and per-parser offload); `docs/limits.md` (the row above); `CHANGELOG.md` `[Unreleased]` Fixed. `host-builder-index.mjs` regenerated (moved lines; `--check` fresh; it also picked up other uncommitted changes to `data/`).

- [x] Task 11: Local file reads allocate the file's size, not the cap
  - Acceptance Criteria:
    - Functional:
      - Precondition: plan 253 (it changes path containment in the same file).
      - `createLocalWorkFilesystem().readFile` (`tools/local-filesystem.ts:13-24`) calls `handle.stat()`; a size over `maxBytes` fails before any allocation; otherwise it allocates `size + 1` (at most `maxBytes + 1`) and reads in a loop until end of file, failing if the bytes read pass `maxBytes` (a file that grows during the read). Today it zero-fills `maxBytes + 1` bytes (32 MiB by default) for every read and assumes one `read()` returns the whole file.
    - Performance: A 4 KiB file read allocates about 4 KiB instead of 32 MiB (task note records `process.memoryUsage().arrayBuffers` before and after 100 reads).
    - Code Quality: One loop; same error text.
    - Security: The cap still holds for files that grow while read.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/tools/local-filesystem.ts`; `tools/filesystem.ts`
    - Options Considered:
      - `readFile` with a size check first — rejected: the file can grow between stat and read; the loop enforces the cap on bytes read.
    - Chosen Approach:
      - Stat, allocate the size, loop with the cap.
    - API Notes and Examples:
      ```ts
      const { size } = await handle.stat(); if (size > options.maxBytes) throw new Error(`file exceeds the ${options.maxBytes} byte cap`);
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/tools/local-filesystem.ts`
      - `packages/tools/work/src/tools/__tests__/local-filesystem.test.ts`
    - References:
      - `tools-work TW-P2`
  - Test Cases to Write:
    - `small_read_allocates_file_size`: fails on today's allocation (spy on `Buffer.alloc` or measure).
    - `growing_file_over_cap_fails`, `short_reads_are_looped` (a handle stub returning 1 KiB per read).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — same results, less memory
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Performance (as executed; the section has a Performance heading)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-19):
    - Precondition: plan 253 is done (Tasks 1–15 checked). Its uncommitted change to this file (`O_NOFOLLOW` open flags, `rootKind: "host"`) is kept as is.
    - `tools/local-filesystem.ts`: `readFile` opens the handle and calls the new module-level `readCapped(handle, maxBytes)`, which needs only `stat()` and `read()` (the `CappedReadHandle` interface, so the tests can pass a stub handle). It stats the handle; a size over the cap throws `file exceeds the <n> byte cap` before any allocation. Otherwise it allocates `size + 1` and reads in one loop until `read()` returns 0. If the buffer fills (the file grew after the stat), it doubles the buffer up to `maxBytes + 1` and keeps reading; once `maxBytes + 1` bytes have been read it throws the same error. The error text is unchanged. `readCapped` and `CappedReadHandle` are exported from the module but not from `./work` (`index.ts` re-exports only `createLocalWorkFilesystem`, and `tools/` is not a subpath), so the compat baseline does not change.
    - Performance (this host, Bun 1.4.5): 100 reads of a 4 KiB file with `maxBytes` 32 MiB, results kept. `process.memoryUsage().arrayBuffers` went from 0 to 3,355,452,900 bytes with the old code (each result was a view on a 32 MiB buffer), and from 0 to 419,300 bytes with the new code (about 4.1 KiB a read). Measured with a temporary script in the package, then deleted.
    - Tests (new `tools/__tests__/local-filesystem.test.ts`, 7 tests): `small_read_allocates_file_size` (a spy on `Buffer.alloc`; the largest allocation is at most 4,097 bytes), `oversize_file_fails_before_allocation` (no `Buffer.alloc` call), `short_reads_are_looped` (a stub returning 1 KiB per read; 11 reads), `growing_file_over_cap_fails` and `growing_file_under_cap_reads_whole` (a stub that appends bytes after its first read), plus at-the-cap and empty-file cases. With the old body put back, `small_read_allocates_file_size` and `oversize_file_fails_before_allocation` failed; the other five passed, because the three stub cases call the new `readCapped` directly and the at-the-cap and empty-file cases also held under the old code.
    - Checks: `bun test work` in `packages/tools`: 454 tests, 0 fail. `@arnilo/prism-tools` `tsc --noEmit` is clean, and Biome is clean on both files. Baseline: no change (nothing public moved). Sweep: nothing retired. Limits inventory: no new constant.
    - Docs: `CHANGELOG.md` `[Unreleased]`: the entry went under the existing `### Performance` heading rather than Changed, since the section already has one and the behavior is unchanged. No README or docs page describes the read allocation.

- [x] Task 12: OpenAPI schemas compile in bounded time and size, and one bad operation does not drop the spec
  - Acceptance Criteria:
    - Functional:
      - Preconditions: plan 251 Task 1 and plan 253 (OpenAPI `execute.ts`/`specs.ts`).
      - `resolveSchema` (`compile.ts:140-179`) memoizes each resolved `$ref` per operation and shares one counter object per operation for refs and emitted schema bytes. `maxRefs` counts every resolution in the operation (today it counts along one path, so fan-out is not counted). New `limits.maxSchemaBytes` (default 262,144) bounds the serialized parameter schema of one operation; past it the operation fails `ERR_PRISM_OPENAPI_SCHEMA_BOUNDS` naming the limit.
      - A `$ref` already on the current resolution stack (a recursive schema) is emitted as `{ "description": "recursive <ref>; any value of that shape" }` (an open schema) instead of throwing `maxSchemaDepth`. Depth past `maxSchemaDepth` without recursion still fails.
      - `compileOpenApiDocument` gains `onOperationError?: (operationId, error) => void`. With it, an operation that fails to compile is skipped and reported; without it, the first error throws (today's library behavior). The package passes a handler that writes one `warn` note per skipped operation and registers the rest; a spec with no compiled operation is skipped as today (`index.ts:106-108`).
      - Probe (`openapi-probe.ts`, OA-S2), restated: a document whose `components.schemas` are `S0 … S{L-1}`, each `{ type: "object", properties: { p0 … p3: { $ref: S{i+1} } } }` with the last level's properties `{ type: "string" }`, one operation `POST /x` (`postX`) with request body `$ref: S0`. With L = 11 (2.3 KB document) today's compile produces a 149 MB parameter schema in 13 s; after the task `postX` fails `maxSchemaBytes` in under 100 ms. A second document with `Node: { type: "object", properties: { name: { type: "string" }, children: { type: "array", items: { $ref: Node } } } }`, operations `getOk` (`GET /ok`) and `postNode` (`POST /n`, body `$ref: Node`): today both are skipped (`maxSchemaDepth`); after the task both compile and `children.items` is the open recursive schema.
    - Performance: Compile time is linear in the emitted schema size, bounded by `maxSchemaBytes`.
    - Code Quality: One per-operation resolver state.
    - Security: A hostile or careless document cannot stall startup or fill memory.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/openapi/src/{compile,limits,index,tools}.ts`
      - OpenAPI 3.1 Schema Object (JSON Schema 2020-12 `$ref`); provider tool-schema support for `$defs` (not relied on)
    - Options Considered:
      - Keep `$defs` with local `$ref`s in the tool schema — rejected: several providers' tool schemas reject or ignore `$ref` (the kernel's provider codecs pass schemas through); an inlined, bounded schema works everywhere.
      - Raise `maxSchemaDepth` — rejected: does not bound fan-out.
    - Chosen Approach:
      - Memoize, count per operation, cap bytes, open schema at recursion, skip per operation.
    - API Notes and Examples:
      ```ts
      createOpenApiTools({ document, operations, server, limits: { maxSchemaBytes: 131_072 }, onOperationError: (id, e) => log(id, e) });
      ```
    - Files to Create/Edit:
      - `packages/tools/openapi/src/{compile,limits,index,tools,types}.ts`
      - `packages/tools/openapi/src/__tests__/compile-bounds.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-openapi-tools.txt` (additive); regenerate and record
      - `packages/tools/openapi/README.md`, `CHANGELOG.md` (as executed: `docs/limits.md` is generated and unchanged, see the note)
      - `packages/tools/openapi/src/__tests__/openapi-tools.test.ts` (as executed: the cycle case now expects the open schema)
      - `packages/hosts/host-builder/data/{api,errors}.json` (as executed: regenerated)
    - References:
      - `tools-work OA-S2`; probe `probes/tools-work/openapi-probe.ts` (`blowup`, recursive `Node`)
  - Test Cases to Write:
    - `fan_out_refs_are_bounded` (probe, L = 11): fails today (149 MB, 13 s).
    - `recursive_schema_compiles_open` (probe `Node`): fails today (both operations skipped).
    - `bad_operation_skipped_others_registered`: the package registers `getOk` when `postNode` is made to fail another way.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a limit, a callback, recursion handling
    - Docs pages to create/edit:
      - `packages/tools/openapi/README.md`, `docs/limits.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-19):
    - Preconditions: plan 251 Task 1 and plan 253 are in the tree (their uncommitted edits to `execute.ts`, `specs.ts`, `config.ts`, `index.ts` and the tests are kept as is).
    - `compile.ts`: one `SchemaResolver` per operation (`createSchemaResolver(doc, limits)` in `compileOperation`), shared by every parameter schema and the request body. It holds `refs` and `bytes` counters, a `memo` of resolved `$ref` → `{ schema, bytes, height }`, and a `stack` of the refs on the current resolution path. `resolveSchema(value, resolver, depth)` returns the same triple; `resolveRef` counts every `$ref` (memo hits included) against `maxRefs`, returns the open schema `{ description: "recursive <ref>; any value of that shape" }` for a ref on the stack, and on a memo hit adds the memo's bytes and checks `depth + height` against `maxSchemaDepth` (a reused subtree is depth-checked where it is placed). Bytes are counted exactly as `JSON.stringify` emits them (keys, colons, commas, brackets), so the running count fails a fan-out as soon as it passes `maxSchemaBytes`; a last exact check on the serialized `parameters` object (wrapper included) makes the cap exact. Memo hits reuse the same object, so `parameters` can be a DAG; nothing mutates compiled schemas (Task 13 must not either).
    - `limits.ts`/`config.ts`: `maxSchemaBytes` (default `256 * 1024`, placed last in `DEFAULT_OPENAPI_LIMITS` so the truncated `docs/limits.md`/inventory default string does not change). `types.ts`/`tools.ts`: `onOperationError?: (operationId, error) => void` passed through to `compileOpenApiDocument`, which skips and reports a failing `compileOperation` (an unknown operationId and a tool-name collision still throw). `index.ts`: the package's callback writes `openapi: spec <id> operation <operationId> skipped: <reason>`; a spec that then has no tool writes `openapi: spec <id> skipped: no operation compiled` and is skipped (the existing "matched no operations" note stays for an empty selection).
    - Probe timings (this host): the L = 11 fan-out failed `maxSchemaBytes` in 2.2 ms (before: 1.8 s for the compile and 8.9 s through the package on this host, against the review's 13 s). `recursive_schema_compiles_open` registers both `getOk` and `postNode`.
    - Behavior change found while executing: a pure alias cycle (`A: { $ref: A }`) was rejected before; under the recursion rule it now compiles to the open schema. The existing `openapi-tools.test.ts` case "rejects hostile schemas" was renamed and its cycle assertion now checks the open schema; the depth, ref-count, external and unresolvable cases are unchanged and still fail closed. The `maxSchemaDepth` message lost "(cycle or ...)" since cycles no longer reach it.
    - Tests (new `src/__tests__/compile-bounds.test.ts`, 11 tests): `fan_out_refs_are_bounded` (probe L = 11, under 100 ms), `fan_out_under_the_byte_cap_compiles_and_shares_resolutions`, `max_schema_bytes_is_exact_on_the_serialized_parameters` (passes at the exact size, fails at size − 1), `max_refs_counts_every_resolution_in_the_operation` (L = 3: 9 refs; old rule counted 3), `recursive_schema_compiles_open`, `deep_non_recursive_schema_still_fails_max_schema_depth`, `memoized_ref_reused_deeper_is_depth_checked`, `on_operation_error_skips_and_reports`, `without_on_operation_error_the_first_error_throws`, `bad_operation_skipped_others_registered` (`postNode` made to fail with a cookie parameter; `tree_getOk` registers and the note names `postNode`), `spec_with_no_compiled_operation_is_skipped`. On the old code 10 of 11 failed (`deep_non_recursive...` held before too).
    - Checks: `bun test openapi` in `packages/tools`: 47 pass, 0 fail. `@arnilo/prism-tools` `tsc --noEmit` clean for `openapi/`; Biome clean on `openapi/src`. `bun test packages/hosts/host-builder`: 82 pass. `limits-inventory.mjs` has no openapi finding (its other findings are from other in-progress work). Script tests that name OpenAPI: the failures are the legacy 0.2.x/0.7.0 freeze suites (paths such as `packages/prism-credentials-node` no longer exist) and `phase54-package-map` (only its `Generated:` timestamp differs); none touches this change.
    - Baseline diff (`arnilo__prism-tools.txt`, this task, additive, no removal): `./openapi OpenApiLimits` gains `readonly maxSchemaBytes?: number`; `./openapi ResolvedOpenApiLimits` gains `readonly maxSchemaBytes: number`; `./openapi OpenApiToolsOptions` gains `readonly onOperationError?: (operationId: string, error: unknown) => void`. Hand-edited into the three rows in sorted member order (as in Task 8), then checked with `runGates({ packageName: "@arnilo/prism-tools", version: "0.15.0", skipTarball: true })` from a scratch script: no additive or breaking diff remains. `arnilo__prism-openapi-tools.txt` lists only re-export statements (no members), so it does not change. `host-builder-index.mjs` regenerated `api.json` (the three interfaces) and `errors.json` (the `ERR_PRISM_OPENAPI_SCHEMA_BOUNDS` sample message); no other row moved, and nothing pins their hashes.
    - Docs: `packages/tools/openapi/README.md` (the `limits` row, the per-operation skip note, the bounded-schema and per-operation-failure bullets); `CHANGELOG.md` `[Unreleased]` Security. `docs/limits.md` is generated from the inventory ("do not hand-edit") and its `DEFAULT_OPENAPI_LIMITS` default string is truncated before the new field, so it does not change; the README carries the default. Sweep: nothing retired.

- [x] Task 13: OpenAPI parameters are serialized as the document says
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 12.
      - `CompiledParameter` keeps `style` and `explode` (defaults per OpenAPI 3.1: query `form`/`true`, path and header `simple`/`false`).
      - Supported and serialized in `buildRequestUrl`/`buildHeaders` (`execute.ts:22-60`):
        - query `form`: arrays `explode: true` → `tags=x&tags=y`; `false` → `tags=x,y`; objects `explode: true` → one pair per property (`a=1&b=2`); `false` → `filter=a,1,b,2`.
        - query `deepObject` (objects of primitives): `filter[a]=1`.
        - query `spaceDelimited` / `pipeDelimited` (arrays, `explode: false`).
        - path and header `simple`: arrays `x,y`; objects `explode: false` → `a,1,b,2`, `true` → `a=1,b=2`.
        - primitives as today.
      - Any other `style`, or `deepObject` with nested values, fails the operation at compile time (`ERR_PRISM_OPENAPI_SCHEMA_BOUNDS`, skipped through Task 12's callback) instead of sending `[object Object]`.
      - Two small fixes in the same files: `exclude` applies after `include` (`specs.ts:82-86`, today ignored when `include` is set), and `isHttpUrl` (`specs.ts:12`) accepts `https:` only unless the host sets `allowHttp: true` for a local spec source (check against plan 253's `OA-S3` change first; if 253 already did it, skip).
      - Probe (`openapi-probe.ts`, OA-1), restated: operation `GET /repos/{owner}/{repo}` with query `tags` (`type: array`, items string) and `filter` (`type: object`), called with `{ owner: "a", repo: "b", tags: ["x", "y"], filter: { a: 1 } }`. Today the URL is `…/repos/a/b?tags=x%2Cy&filter=%5Bobject+Object%5D`; after the task it is `…/repos/a/b?tags=x&tags=y&a=1`.
    - Performance: n/a.
    - Code Quality: One `serializeParameter(param, value)` table.
    - Security: Path values still go through plan 251 Task 1's segment checks after serialization.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/openapi/src/{execute,compile,specs}.ts`
      - OpenAPI 3.1.0 §4.8.12.4 "Style Values" and the style examples table
    - Options Considered:
      - Support every style — rejected: `matrix` and `label` path styles are rare; refusing them at compile time is safe and visible.
    - Chosen Approach:
      - The common styles; refuse the rest per operation.
    - API Notes and Examples:
      ```ts
      serializeParameter({ name: "tags", in: "query", style: "form", explode: true }, ["x", "y"]) // [["tags","x"],["tags","y"]]
      ```
    - Files to Create/Edit:
      - `packages/tools/openapi/src/{execute,compile,specs,config}.ts` (as executed: `config.ts` for `allowHttp`; `types.ts` unchanged)
      - `packages/tools/openapi/src/__tests__/serialize.test.ts`: new
      - `packages/tools/openapi/README.md`, `CHANGELOG.md`
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (as executed: additive `allowHttp`), `packages/hosts/host-builder/data/api.json` (as executed: regenerated)
    - References:
      - `tools-work OA-1`; probe `probes/tools-work/openapi-probe.ts` (tags, filter); `tools-work` simplification (OpenAPI `exclude` ignored with `include`; `isHttpUrl` accepts `http:`)
  - Test Cases to Write:
    - `array_query_explodes_by_default` and `object_query_form_explode` (probe): fail today.
    - `deep_object_query`, `simple_path_array`, `unsupported_style_skips_operation`.
    - `exclude_applies_with_include`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — request encoding
    - Docs pages to create/edit:
      - `packages/tools/openapi/README.md`: supported styles
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-19):
    - Precondition: Task 12 is in the tree (uncommitted, kept as is).
    - `compile.ts`: `CompiledParameter` gains `location`, `style` (`ParameterStyle`: `form | spaceDelimited | pipeDelimited | deepObject | simple`) and `explode`; `pathParams` is now `CompiledParameter[]` in template order (was names; `CompiledOperation` is internal, so no export moved). `parameterStyle()` resolves the OpenAPI 3.1 defaults (query `form`/`true`, path and header `simple`/`false`) and fails the operation (`ERR_PRISM_OPENAPI_SCHEMA_BOUNDS`, so Task 12's `onOperationError` skips it) for: a style not in the location's table (`matrix`, `label`, `form` in a header, ...), a non-boolean `explode`, `explode: true` on `spaceDelimited`/`pipeDelimited`, `explode: false` on `deepObject`, and a `deepObject` schema whose `properties`/`items`/`additionalProperties` are object or array schemas. `deepObject` with `explode` absent is accepted as exploded (its only defined form). Compiled schemas are not mutated.
    - `execute.ts`: one `serializeParameter(param, value)` table returning `[name, value]` pairs. Query and path names and values come back percent-encoded (`encodeURIComponent`) with the style's delimiters literal (`,`, `|`, `[`, `]`, `=`, `%20` for `spaceDelimited`), so `["x,1","y"]` non-exploded is `tags=x%2C1,y`; header values come back raw. Nested array items or object properties throw before any request (no more `[object Object]`). An empty exploded `form` array sends `tags=` (the spec's empty-array row). `buildRequestUrl` appends the encoded pairs to the raw query, and path values keep the empty/dot-segment and segment-count checks after serialization. Finding: `URLSearchParams.set` re-serializes the whole query as form-urlencoded (turning literal `,` `|` `[` `]` into `%2C` `%7C` `%5B` `%5D`), so the credential `query` and the pagination `pageParam`/`pageSizeParam` now go through a raw `setQueryParam` (replaces a key by decoded name, appends at the end). `allowReserved` is not supported (reserved characters are always encoded); noted in the README.
    - `specs.ts`/`config.ts`: `selectOperations` applies `exclude` after `include`. Plan 253 (OA-S3) had not touched `isHttpUrl`; the pinned fetch already refused `http:` (no `allowLoopback` passed), so an `http:` source failed with a pinned-fetch message and no opt-in. Now an `http:` source fails `ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS` "source must be https: (set allowHttp ...)" unless the new `specs[].allowHttp: true` is set, which passes `allowLoopback: true` to pinned fetch (a non-loopback `http:` host is still refused there). `isHttpUrl` is gone.
    - Tests (new `src/__tests__/serialize.test.ts`, 13 tests): `array_query_explodes_by_default` (probe: `…/repos/a/b?tags=x&tags=y&a=1`; before `?tags=x%2Cy&filter=%5Bobject+Object%5D`), `object_query_form_explode`, `array_query_form_without_explode_keeps_the_delimiter_literal`, `deep_object_query`, `delimited_query_arrays`, `simple_path_array` (array and exploded object), `simple_header_values`, `nested_values_are_refused_before_any_request`, `serialize_parameter_table`, `unsupported_style_skips_operation` (six refusals through `onOperationError`), `credential_and_pagination_query_keep_literal_delimiters`, `exclude_applies_with_include`, `http_source_needs_allow_http_and_a_loopback_host` (local `node:http` server on 127.0.0.1).
    - Checks: `bun test packages/tools/openapi`: 60 pass, 0 fail. `@arnilo/prism-tools` `tsc --noEmit` clean for `openapi/`; Biome clean on `openapi/src`. `bun test packages/hosts/host-builder`: 82 pass. `retired-names.mjs`: 2 hits, both outside this task (`packages/hosts/channels/README.md` `operationId`, `packages/tools/work/README.md` `closeWorkerPool`).
    - Baseline diff (`arnilo__prism-tools.txt`, additive, no removal): `./openapi ToolsOpenapiSpecConfig` gains `readonly allowHttp?: boolean`. Hand-edited in sorted member order, then checked with `runGates({ packageName: "@arnilo/prism-tools", version: "0.15.0", skipTarball: true })` from a scratch script: no OpenAPI diff remains. `host-builder-index.mjs` regenerated `api.json` (the `allowHttp` member and the `selectOperations` summary; nothing else moved against the pre-run copy). `errors.json` unchanged (no new code).
    - Docs: `packages/tools/openapi/README.md` (`allowHttp` row, `source` and `exclude` rows, the parameter-style table); `CHANGELOG.md` `[Unreleased]` Fixed. `docs/limits.md` unchanged (no limit). Sweep: nothing retired.

- [x] Task 14: Computer use — the session cap and the device run limits are enforced
  - Acceptance Criteria:
    - Functional:
      - `createComputerUseLinuxTools` (`computer-use/src/create.ts:55-160`) keeps a holder map: a session that calls a device tool becomes a holder; a session that is not a holder is refused `ERR_PRISM_DEVICE_SESSIONS` when holders reach `device.limits.maxConcurrentSessions`. Today `activeSessions: 0` is hard-coded (`:64`, `:136-139`), so the cap never denies.
      - A holder is released by `release(sessionId)` (new on the returned handle), which the package calls on `session.closed`, or after `device.limits.sessionIdleMs` (new, default 300,000) without a device call.
      - Device run limits: `runLimits.maxToolCalls` caps device calls per run, and `runLimits.maxWallTimeMs` caps the time from a run's first device call; past either, the call fails `ERR_PRISM_DEVICE_RUN_LIMIT` naming the axis. Other axes set in `runLimits` are noted once (`info`: "computer-use: runLimits.<axis> is enforced by the agent run, not by the device") and still checked for presence as today.
      - Approval stays the static `approved` flag (documented). The README says that per-call approval comes from the approval package, which asks per call because these tools declare external effects; with it, set `approved: true`.
      - Scenario (code-read): `maxConcurrentSessions: 1`; session A calls `screenshot`; session B calls `click`; B is refused with `ERR_PRISM_DEVICE_SESSIONS` (today both drive the desktop, interleaved). After A closes, B succeeds.
    - Performance: One map lookup per call.
    - Code Quality: Admission reads live counts in one place (`assertDeviceAdmit`).
    - Security: Two sessions cannot drive one desktop past the host's cap.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/computer-use/src/{create,devices,config,index}.ts`, `README.md`
      - `src/contracts-core/run-limits.ts:11-40`; `src/contracts-protocol.ts:637-654` (no approval field in the tool context)
    - Options Considered:
      - Count only mutating calls toward holding the device — rejected: a screenshot from another session leaks what the first session is doing.
      - Take approval from the kernel decision for the call — rejected here: the tool context has no such field; adding one is a kernel contract change outside this plan (see the header).
    - Chosen Approach:
      - Holders with release on close or idle; per-run device call and time caps.
    - API Notes and Examples:
      ```jsonc
      { "device": { "enabled": true, "sandbox": "vm-1", "limits": { "maxConcurrentSessions": 1, "sessionIdleMs": 120000 } }, "runLimits": { "maxToolCalls": 200, "maxWallTimeMs": 600000 } }
      ```
    - Files to Create/Edit:
      - `packages/tools/computer-use/src/{create,devices,config,index}.ts`
      - `packages/tools/computer-use/src/__tests__/admission.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (as executed: additive members plus four changed shapes, recorded in the notes); regenerate and record
      - `scripts/limits-inventory.json` (as executed: one hand-added row), `packages/hosts/host-builder/data/{api,errors}.json` (as executed: regenerated)
      - `docs/limits.md`, `packages/tools/computer-use/README.md`, `CHANGELOG.md`
    - References:
      - `tools-work CU-1`
  - Test Cases to Write:
    - `second_session_refused_at_cap` (the scenario): fails today.
    - `holder_released_on_session_close`, `holder_released_after_idle`.
    - `device_calls_capped_per_run`, `device_wall_time_capped_per_run`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — admission and a limit
    - Docs pages to create/edit:
      - `packages/tools/computer-use/README.md`, `docs/limits.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-19):
    - `devices.ts`: new `DEFAULT_DEVICE_SESSION_IDLE_MS = 300_000`. `DeviceStreamLimits`, `DevicePolicyOptions` and `ResolvedDevicePolicy` gain `sessionIdleMs`, which `validateCap` checks as a positive safe integer. New code `ERR_PRISM_DEVICE_RUN_LIMIT`; the existing `ERR_PRISM_DEVICE_RUN_LIMITS` still means "no shared RunLimits". `DeviceAdmitRequest` gains optional `run: { calls, elapsedMs }`. `assertDeviceAdmit` stays the one place that reads the live counts. With `run` given, it refuses when `calls >= runLimits.maxToolCalls` or `elapsedMs > runLimits.maxWallTimeMs` (number axes only; `null` or absent does not cap), and the message names the axis. `activeSessions` now means seats held by *other* sessions. The conformance fixture is unchanged.
    - `create.ts`: a `holders` map, `sessionId → { runId, calls, runStartedAt, lastUsedAt, inFlight }`. Admission now runs in `execute` before the mutation queue, for reads and mutations alike, so a refused session fails at once instead of waiting behind the mutex. Admission and the seat claim are one synchronous step, so two concurrent first calls cannot both pass. Idle seats are freed lazily at the next admission: another session's seat goes when `now - lastUsedAt >= sessionIdleMs` and `inFlight === 0`. A long call keeps its seat, and `lastUsedAt` is refreshed when it settles. The holder map never exceeds the cap, so the sweep stays small. A new `runId` in a holding session resets that holder's count and clock in place: the same object, so the in-flight count stays right. New on the handle: `release(sessionId)`. New option: `now` (clock seam). `executeRemote` lost its `kind` parameter and its own admission call.
    - `index.ts`/`config.ts`: the package registers `prism.hooks.on("session.closed", (event) => desktop.release(event.sessionId), { id: "device-seat" })`. Setup writes one `info` note per `runLimits` axis other than `maxToolCalls`/`maxWallTimeMs` that is set: "computer-use: runLimits.<axis> is enforced by the agent run, not by the device". The config schema and `ToolsComputerUseDeviceConfig.limits` gain `sessionIdleMs`. `approved` docs say it is static and that per-call approval comes from the approval package. No kernel field added.
    - Tests: new `src/__tests__/admission.test.ts`, 9 tests. `second_session_refused_at_cap` (the scenario: B's `click` and `screenshot` are refused while A holds; after `release("A")`, B drives; A is then refused), `cap_counts_other_sessions_only`, `holder_released_on_session_close` (through `createAgent`: two sessions, B refused while A is open, admitted after `a.close()`; also checks the `info` note for `maxTurns` and no note for `maxToolCalls`), `holder_released_after_idle` (fails at 119,999 ms, frees at 120,000), `idle_default_is_five_minutes`, `device_calls_capped_per_run` (a new run resets), `device_wall_time_capped_per_run`, `null_axes_do_not_cap`. Before the task, `activeSessions: 0` was hard-coded, so B was admitted (code-read; the HEAD factory has no `release`/`now` to drive the test).
    - Checks: `bun test packages/tools/computer-use`: 40 pass, 1 skip (live), 0 fail. `@arnilo/prism-tools` `tsc --noEmit` clean. Biome clean on the changed files; the import-order findings in `create.ts`, `devices.ts`, `create.test.ts` and `devices.test.ts` were there before (imports not touched). `bun test packages/hosts/host-builder`: 82 pass. `scripts/{packaging-current,phase24-truth,bundles}.test.mjs`: 46 pass. `retired-names.mjs`: the same 2 hits as Task 13 (`channels/README.md` `operationId`, `work/README.md` `closeWorkerPool`), not this task.
    - Baseline diff (`arnilo__prism-tools.txt`, `runGates({ updateBaseline, packageName: "@arnilo/prism-tools", skipTarball: true })` from a scratch script; only `./computer-use` rows moved, 0 removals). Added: `DEFAULT_DEVICE_SESSION_IDLE_MS`. Additive members: `ComputerUseLinuxToolsOptions.now?`, `DeviceAdmitRequest.run?`, `DevicePolicyOptions.sessionIdleMs?`, `DeviceStreamLimits.sessionIdleMs?`. The gate reports four **changed** shapes; as in plan 262, the regenerated baseline records them. They are: `ComputerUseLinuxTools` (+ required `release(sessionId)`, which breaks only a host that implements the handle itself); `DevicePolicyErrorCode` (+ `"ERR_PRISM_DEVICE_RUN_LIMIT"`); `ResolvedDevicePolicy` (+ required `sessionIdleMs`, which breaks only a hand-built policy literal, since `resolveDevicePolicy` fills it); `ToolsComputerUseDeviceConfig` (nested `limits.sessionIdleMs?`). The release bump (after 0.15.0) must carry these as a documented change (`--allow-break` with a migration note), or `release.mjs gate` stops on them.
    - Host-builder: `host-builder-index.mjs` regenerated `api.json` (the members above) and `errors.json` (new `ERR_PRISM_DEVICE_RUN_LIMIT`; line numbers moved for the other device codes). The same run also rewrote `examples.json` and `data/examples/*` from the `examples/*.ts` edits already uncommitted in the tree (other plans' work, not this task). They were left regenerated because they match their sources.
    - Limits: `DEFAULT_DEVICE_SESSION_IDLE_MS` was hand-added to `scripts/limits-inventory.json` and to the `docs/limits.md` policy table. `--update` was not run because it would also rewrite other plans' rows. `limits-inventory.mjs` shows no computer-use finding. Its other 108 findings, and the 4 red `limits-inventory.test.mjs` tests, come from other uncommitted work (`MAX_STATUS_NOTES`, workflows `bytes ?? 4`, ...).
    - Docs: `packages/tools/computer-use/README.md` (one row per `device.limits` field, `approved` and `runLimits` rows, an admission section with the example, and a security bullet); `CHANGELOG.md` `[Unreleased]` Security. Sweep: nothing retired.

- [x] Task 15: Research — citation repairs per run, and search hits marked as such
  - Acceptance Criteria:
    - Functional:
      - `ResearchState` gains `repairsRunId`. In the `run.end` handler (`research/src/index.ts:79-95`), when `context.runId !== state.repairsRunId`, `repairs` resets to 0 and `repairsRunId` is set before `citationDecision` (`check.ts:33-48`). A run's continuations keep the same run id, so `maxRepairs` still bounds one run.
      - Ledger entries record `via: "search" | "fetch" | "rag"` from the tool that produced them (`ledger.ts:72-90`). The ledger line marks search hits (`S3 (search result)`). New config `requireFetched` (default `false`): when `true`, citing a search-only id counts as unresolved.
      - `noteMissing` (`index.ts:39-47`) runs its check once per agent, also when nothing is missing (today it rebuilds the tool-name set on every tool result when nothing is missing).
      - `cite`'s `quote` stays accepted and unstored, as the README states (`README.md:35`).
      - Scenario (code-read): `maxRepairs: 1`; run 1 ends with an unresolved citation and spends its repair, then passes; run 2 in the same session ends with an unresolved citation. Today run 2 goes straight to `failed`; after the task run 2 gets one repair.
    - Performance: One fewer set build per tool result.
    - Code Quality: Repair state is scoped by run id in one place.
    - Security: n/a — answer quality.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/research/src/{index,check,ledger,config}.ts`, `README.md`
      - `src/hooks/types.ts:141-152` (`RunEndPayload.continuations`)
    - Options Considered:
      - Reset on `continuations === 0` — rejected: the run id is the direct key; a continuation count of 0 also occurs at the end of a run without repairs.
      - Make `requireFetched` default `true` — rejected as a default change; it is an owner call (header).
    - Chosen Approach:
      - Per-run repairs; marked search hits with an opt-in rule.
    - API Notes and Examples:
      ```ts
      toolsResearch({ sourceTools: ["web_search", "web_extract"], maxRepairs: 1, requireFetched: true });
      ```
    - Files to Create/Edit:
      - `packages/tools/research/src/{index,check,ledger,config}.ts`
      - `packages/tools/research/src/__tests__/{check,ledger,helpers}.test.ts` (as executed: the existing files; `helpers.ts` gains a `web_search` fixture and a `limits` option)
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (as executed: unchanged; `ToolsResearchConfig` is not exported, so no row moved)
      - `packages/tools/research/README.md`, `CHANGELOG.md`
    - References:
      - `tools-work RS-1`; `tools-work` simplification (`noteMissing` rebuilds the set)
  - Test Cases to Write:
    - `repairs_are_counted_per_run` (the scenario): fails today.
    - `continuations_share_one_repair_budget`.
    - `require_fetched_rejects_search_only_citation`, `search_hit_marked_in_ledger_line`.
    - As executed, also: `require_fetched_accepts_search_hit_after_fetch`, `require_fetched_cite_refuses_search_only_source`, `search_hit_citable_by_default`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — repair scope and a config field
    - Docs pages to create/edit:
      - `packages/tools/research/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-19):
    - `check.ts`: `citationDecision(previous, unresolved, { runId, maxRepairs, requireFetched })` is the one place repair state is scoped. When `previous.repairsRunId !== runId` it starts from `repairs: 0, repairsRunId: runId`. The `run.end` handler passes `payload.runId` (`RunEndPayload.runId`; continuations keep it). The repair branch now also sets `verdict: "pending"`, so a second run that is mid-repair no longer shows the first run's `passed`. With `requireFetched`, the repair reason adds "A search result must be fetched before it is cited." `unresolvedIds` takes `{ requireCitations, requireFetched }`, and new `citableIds` leaves search-only entries out when `requireFetched` is set.
    - `ledger.ts`: `LedgerEntry.via?: "search" | "fetch" | "rag"` (new type `LedgerVia`, set by `viaOf(tool)`: `web_search` → `search`, `rag_search` → `rag`, any other source tool → `fetch`). An entry with no `via` (session state written before this task) reads as `fetch`, so old ledgers stay citable. `ResearchState.repairsRunId?`. `recordSources` now **upgrades** an existing search-only entry when a fetch tool returns the same URL: same id, `via`/`tool`/`toolCallId`/`fetchedAt` from the fetch, and the entry is returned in `added`, so the result gets `ledger: S<n>` (unmarked). Without this, `requireFetched` would refuse a source the model did fetch, because the URL already had an id. Upgrades also go through when the ledger is capped (only new entries stop at `maxSources`). `ledgerLine` writes `ledger: S<n> (search result)` for search-only entries.
    - `index.ts`: `noteMissing` sets `missingChecked` (renamed from `missingNoted`) before it builds the tool-name set, so the set is built once per agent, whether or not a tool is missing. `cite` also refuses a search-only id under `requireFetched`, with the new error code `unfetched_source` ("source S<n> is a search result; fetch it before citing"). Without this, `cite` would hand out a marker that the check then rejects. The plan text did not name this step; it was added in execution. `quote` stays accepted and unstored. The `cite` description now says "is not in the ledger" instead of "was not fetched".
    - `config.ts`: `requireFetched` (boolean, default `false`, the owner default in the header) in the interface and the schema.
    - Tests: `check.test.ts` adds `repairs_are_counted_per_run` (the scenario: run 2 gets its own repair turn, 4 turns total; failed before the fix, which spent 3 turns and returned `failed`), `continuations_share_one_repair_budget` (`maxRepairs: 2`, `maxContinuations: 5`: 3 turns then `failed`; this passes at HEAD too and guards against resetting on each continuation), `require_fetched_rejects_search_only_citation`, `require_fetched_accepts_search_hit_after_fetch`, `require_fetched_cite_refuses_search_only_source` and `search_hit_citable_by_default`. `ledger.test.ts` adds `search_hit_marked_in_ledger_line` (the line text and `via` in package state). Before the fix, 4 of the new tests failed; after it, `bun test packages/tools/research` gives 20 pass, 0 fail. The "set built once" change has no test: the tool-list call cannot be observed from outside the package.
    - Checks: `packages/tools` `tsc --noEmit` clean; Biome clean on `packages/tools/research` (one `useIterableCallbackReturn` finding in the new code fixed). `bun test packages/hosts/host-builder`: 82 pass. `scripts/{packaging-current,phase24-truth,bundles}.test.mjs`: 46 pass. The release gate for `@arnilo/prism-tools` (`runGates({ independent, skipTarball, packageName })` from a scratch script) passes with no diff: `./research` exports only `default` and `toolsResearch`, and `ToolsResearchConfig` is not exported, so there is **no baseline change**. Host-builder data needs no regeneration (it does not index research config or codes). `retired-names.mjs`: the same 2 hits as Tasks 13–14 (`channels/README.md` `operationId`, `work/README.md` `closeWorkerPool`), not this task. Sweep: nothing retired; `missingNoted` was private agent state.
    - Docs: `packages/tools/research/README.md` (a `requireFetched` row, `cite`'s `unfetched_source`, the marked ledger line and the upgrade on fetch, `via` in session state, and repairs per run under Cost); `CHANGELOG.md` `[Unreleased]` Fixed.
    - Not changed: the README says `maxRepairs` above 3 and `maxSources` above 5000 are rejected, but the schema has only minimums (`config.ts`). This predates the task; it is listed in Further Actions.

- [x] Task 16: Work library subpaths with no tool — one XLSX reader, and `sheets`/`diagrams` kept or retired by owner decision
  - Coordinator note (2026-12-05): plan 274 Task 5 builds a `sheet_read` tool on `./work/sheets`. If 274 is kept, `sheets` is no longer tool-less and the retire branch applies to `diagrams` only.
  - Acceptance Criteria:
    - Functional:
      - Preconditions: plan 251 Task 5 (OOXML bounds) and plan 252 Task 2 (fast-xml-parser upgrade). Ask the owner first (header decision 1) and record the answer in the task note.
      - Both branches:
        - `document-extraction/` is kept: it is the RAG ingest adapter (`createDocumentIngest`, `document-extraction/index.ts:484`), covered by `scripts/post-publish-smoke.mjs` and `scripts/document-ingestion-packed.test.mjs`. The work README says what it is for.
        - One XLSX reader: `sheets/xlsx.ts` (`parseWorkbook`, about 390 lines, `@office-open/xlsx` `parseXlsx` with its own text walk) and `documents/translate/xlsx.ts` (`parseXlsxBytes`, `parseWorkbookSync`) share one bounded row reader, `readWorkbookRows(bytes, caps)` in `documents/translate/xlsx.ts`, which runs plan 251's `assertOoxmlBounds` first. `parseXlsxBytes` maps its rows to `SheetModel`; `parseWorkbook` (if kept) applies its typed inference to the same rows. The task note records golden outputs before and after for the sheets fixtures.
      - Keep branch (default): `./work/sheets` and `./work/diagrams` stay as documented libraries; the work README lists each library subpath with "no tool uses it; for hosts that call it directly". `sheets/inference.ts:33` (cognitive complexity 198) is split into per-type detectors with the same output (golden test).
      - Retire branch: `./work/sheets` and `./work/diagrams` are removed: `packages/tools/package.json` exports and files (`:26-27`, `:49`, `:54`), `scripts/bundles.json` rows (`:160-164`, `:190-194`), `scripts/e2e-coverage.json` rows (`:992`, `:1022`), the e2e journey imports (`scripts/fixtures/e2e-full-surface-journey.mjs:566-569`), `scripts/package-truth.mjs:269`, the `work/drawio-live` row in `docs/live-testing.md` and `scripts/live-matrix.json`, `docs/peer-dependencies.md` rows (`:33-36`), `packages/tools/README.md:19`, `work/README.md:60`, `docs/limits.md` rows, the host-builder data, and the compat baselines (`arnilo__prism-sheets.txt`, `arnilo__prism-diagrams.txt`, and the subpath sections of `arnilo__prism-tools.txt`). Then `bun scripts/retired-names.mjs --generate` and a migration note in `CHANGELOG.md`. Peers used only by those subpaths are dropped from `peerDependencies` if nothing else imports them (check each with `git grep`).
    - Performance: n/a.
    - Code Quality: One XLSX row reader; no library subpath without a stated purpose.
    - Security: The `sheets` reader gains plan 251's pre-inflate bounds through the shared reader.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/sheets/*.ts`, `diagrams/index.ts`, `document-extraction/index.ts`, `documents/translate/xlsx.ts`
      - `packages/tools/package.json:20-60`, `scripts/bundles.json:140-200`, `scripts/e2e-coverage.json:930-1030`, `scripts/fixtures/e2e-full-surface-journey.mjs:560-575`, `scripts/post-publish-smoke.mjs:150-165`, `docs/peer-dependencies.md:30-60`, `docs/live-testing.md:77`
      - REPORT §5 (`sheets/inference.ts:33` row), §6.2
    - Options Considered:
      - Delete all three subpaths, as REPORT §6.2 lists them — rejected for `document-extraction` (it has a consumer path and release smoke checks); for `sheets` and `diagrams` it is the retire branch, left to the owner because they are published subpaths.
      - Add a `sheet_read` tool over `sheets/` — rejected here: a new tool is feature work (the review's feature list), not a cleanup.
    - Chosen Approach:
      - One shared bounded XLSX row reader; owner decides keep or retire.
    - API Notes and Examples:
      ```ts
      const rows = readWorkbookRows(bytes, caps); // bounded by assertOoxmlBounds, then @office-open/xlsx
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/documents/translate/xlsx.ts`, `sheets/{xlsx,inference}.ts`
      - `packages/tools/work/src/sheets/__tests__/`, `documents/__tests__/` (golden outputs)
      - Retire branch only: the files listed in Functional
      - `packages/tools/work/README.md`, `packages/tools/README.md`, `CHANGELOG.md`
      - As executed (keep branch): `documents/parse.ts` (the sheet bounds move into the reader), `sheets/types.ts` (`SheetsCaps` gains the two bounds caps), new `documents/__tests__/zip-fixtures.ts` (the ZIP builders moved out of `zip-bounds.test.ts`), new `sheets/__tests__/xlsx-readers.test.ts` and `sheets/__tests__/golden/xlsx-readers.json`, `scripts/compat-baseline/arnilo__prism-tools.txt` (one additive row), `packages/hosts/host-builder/data/api.json`, and plan 274 Task 5 (amended)
    - References:
      - REPORT §6.2 (tools-work `sheets/`, `diagrams/`, `document-extraction/`; two XLSX readers); REPORT §5 (`sheets/inference.ts:33`)
  - Test Cases to Write:
    - `xlsx_readers_share_rows`: both entry points read the same fixture through `readWorkbookRows` (spy).
    - `sheets_reader_refuses_zip_bomb`: plan 251's bomb scenario through `parseWorkbook` throws the bounds error.
    - Golden tests for `parseWorkbook` and `parseXlsxBytes` outputs unchanged.
    - As executed: `golden_outputs_unchanged` (one pinned file for both readers plus CSV inference), `sheets_bounds_caps_are_host_set`; `xlsx_readers_share_rows` is behavioral, not a spy (see the note).
    - Retire branch: `no_retired_name_in_live_tree`, `packaging.test.ts`, `install-smoke.test.ts` and `bun scripts/release.mjs gate` pass without the subpaths.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes on the retire branch (two subpaths removed); otherwise no
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`, `packages/tools/README.md`
      - Retire branch: `docs/peer-dependencies.md`, `docs/live-testing.md`, `docs/limits.md`, `CHANGELOG.md` (`## [Unreleased]`, Removed, with the migration line)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-19):
    - **Owner decision (header decision 1), 2026-12-19: keep both.** `./work/sheets` and `./work/diagrams` stay as documented libraries, the keep branch. No subpath, export, bundle row, e2e import or live row was removed, so there is no retired name and no migration note. Plan 274 Task 5's `sheet_read` keeps `sheets` in use.
    - Preconditions: plan 251 Task 5 (`assertOoxmlBounds`, `documents/zip-bounds.ts:109`) and plan 252 Task 2 are in the tree.
    - **One reader.** New in `documents/translate/xlsx.ts`: `readWorkbookRows(bytes, caps, limits?)`. It runs `assertOoxmlBounds(bytes, "sheet", caps)`, then `parseXlsx`. It reads each worksheet's cells **untyped** (`RawXlsxCell`: `t`, `s`, `<f>` text, `<v>` text, `<is>` text), with rows indexed by the `r` column and `null` in gaps. It also returns sheet names from the workbook relationships, shared strings, date-style indices, `<cols>` widths and the first sheet view's pane. Optional `limits` (`maxSheets`/`maxRows`/`maxColumns` and a `fail` factory) keeps `parseWorkbook`'s cap checks and messages where they were: before rows are walked, and per cell. A parse failure is `DocumentsParseError("failed to parse XLSX archive structure: …")`.
      - `parseWorkbook` (`sheets/xlsx.ts`) keeps its typing as `parseRawCell` over the same text. Its errors map to `SheetsCapError`/`SheetsParseError` with the same message. A bad bounds cap is `SheetsValidationError`.
      - `parseXlsxBytes(bytes, caps)` maps the raw cells to the document model with the library's typing: numeric text becomes a number, `t="str"` numeric text a number, errors `null`, booleans `"1"`. The text was not built on the library's `parseWorkbookSync`, for two reasons: that path coerces `"0.10"` to `0.1` (decimal-safety would be lost for `parseWorkbook`), and `parseWorkbookFromXlsx` is not exported, so it cannot reuse a parsed document.
      - `importDocument` no longer calls `assertOoxmlBounds` itself for `kind: "sheet"` (the reader does), and rethrows `DocumentsCapError` from inside its parse `try`. Doc and deck are unchanged. The fidelity report still runs first; it reads only the central directory.
    - **Bounds for `parseWorkbook`.** The document caps are derived from the sheets caps: `maxBytes`, `maxSheets`, and `maxCells = maxSheets × maxRows × maxColumns`. That product keeps every workbook `parseWorkbook` accepted before; the 500,000 `maxCells` default would have refused large sheets that it accepted. `maxUncompressedBytes` and `maxCompressionRatio` default as in `DocumentCaps`. `SheetsCaps` gains both as optional fields, so a host can raise them; `ResolvedSheetsCaps` is unchanged. Before, plan 251's 300 KiB bomb (a 256 MiB worksheet) went into `parseXlsx` unbounded (code-read). Now it is `SheetsCapError` "document part xl/worksheets/sheet1.xml declares 2684… bytes, exceeding maxUncompressedBytes (67108864)".
    - **Golden before/after** (scratch corpus: `financial.xlsx`, `minimal.xlsx`, `golden/golden.xlsx`, a generated multi-sheet workbook with decimals, formulas, booleans, widths and panes, a `generateXlsxBytes` model, and a hand-built edge workbook with rich text, sparse `r`, `t="str"`/`e`/`d`/`inlineStr`/`b`, `<v/>`, 16- and 20-digit integers, `0.10`, date styles 14/164, shared formulas, a bad shared index, empty rows, and rId-mapped sheet names).
      - `parseWorkbook`: identical on every input.
      - `parseXlsxBytes`: identical on every fixture and generated workbook. On the hand-built workbook, three intended differences, each a defect of the library parse:
        - a rich-text shared string read as `"[object Object]"` and is now `"rich text"`;
        - cells after a gap shifted left (`C1` landed in column B, `F5` in E) and now keep their column, with `null` in the gap;
        - `<v/>` read as `0` and is now `null`.
      - The committed golden (`sheets/__tests__/golden/xlsx-readers.json`, regenerated only with `PRISM_REGEN_XLSX_GOLDEN=1`) equals the after-capture on all six workbook entries. It also pins `parseCsv` rows, schema and warnings for five CSV fixtures.
    - **`inference.ts` split.** The 198-complexity `inferAndTransformRows` is now:
      - per-type detectors (`detectCellType`, `detectStringType`) under `collectStats`;
      - `deduceColumn` (with `dominantType`);
      - per-type transforms (`toDecimal`, `toInteger`, `toBoolean`, `toDateLike`, `toText`) picked once per column by `transformerFor`.
      - Same output: 4,009 cases (5 CSV fixtures plus 4,000 seeded random grids over 28 cell shapes, header names including money names, window 2 and `maxWarnings` 1 variants), compared deep-equal against the HEAD file, with 0 diffs (scratch harness). The golden file guards it from now on.
    - **Tests** (new `sheets/__tests__/xlsx-readers.test.ts`, 4 tests):
      - `golden_outputs_unchanged`;
      - `xlsx_readers_share_rows`: the same edge workbook gives the same column positions, rich text and sheet names through both entry points. Before the task, `parseXlsxBytes` put `C1` in column B. A spy was not used: `parseXlsxBytes` calls `readWorkbookRows` inside its own module, so an ESM spy cannot see the call;
      - `sheets_reader_refuses_zip_bomb`: `SheetsCapError` with the bounds message through `parseWorkbook`, and `DocumentsCapError` through `parseXlsxBytes`;
      - `sheets_bounds_caps_are_host_set`: `maxUncompressedBytes: 512` refuses `minimal.xlsx`, `maxCompressionRatio: 0` is `SheetsValidationError`, and a lying declared size is refused.
      - The ZIP builders (`zipDeflate`, `unzip`, `deflatedPadding`, `replacePart`, `sheetBomb`, `cellBomb`, `minimalXlsx`) moved from `zip-bounds.test.ts` to `documents/__tests__/zip-fixtures.ts`, so both suites use plan 251's bomb.
    - Checks:
      - `bun test packages/tools/work`: 411 pass, 0 fail (9 skip).
      - `packages/tools` `tsc --noEmit`: clean. Biome: clean on `sheets/` and `documents/`.
      - `bun test packages/hosts/host-builder`: 82 pass.
      - `scripts/{packaging-current,phase24-truth,bundles}.test.mjs`: 46 pass. A first run beside a parallel `tsc` failed 2 under load; the rerun was clean.
      - `limits-inventory.mjs`: no `sheets`/`documents` finding; no new constant.
      - `retired-names.mjs`: the same 2 hits as Tasks 13–15 (`channels/README.md` `operationId`, `work/README.md` `closeWorkerPool`), not this task; nothing retired.
      - `src/__tests__/docs.test.ts`: 69 pass, 2 fail, both from other plans' uncommitted work: `docs/limits.md` carries plan 262's "plan 262" row text, and the examples emit fails outside `work`. Neither file was touched here.
    - Baseline diff (`arnilo__prism-tools.txt`, `runGates({ independent, skipTarball, packageName: "@arnilo/prism-tools", updateBaseline })` from a scratch script, because the CLI stops at unrelated release evidence). 1 row changed, 0 removals: `./work/sheets SheetsCaps` gains `maxCompressionRatio?`/`maxUncompressedBytes?`, reported as **additive**. `readWorkbookRows` is not exported from any subpath index, so it has no row. `arnilo__prism-sheets.txt` (the former-name baseline) is unchanged. `host-builder-index.mjs` regenerated `api.json`, one line (`SheetsCaps`).
    - Docs:
      - `packages/tools/work/README.md`: a table of the three tool-less subpaths, each "no tool uses it; for hosts that call it directly", with its purpose (`document-extraction` named as the RAG ingest adapter); the one-reader paragraph; `parseWorkbook` in the OOXML-bounds bullet, with its caps.
      - `packages/tools/README.md`: one sentence on the tool-less subpaths.
      - `CHANGELOG.md` `[Unreleased]`: Security (sheets bounds) and Fixed (the three `parseXlsxBytes` cell defects).
      - `docs/peer-dependencies.md`, `docs/live-testing.md` and `docs/limits.md` are unchanged (keep branch).
    - For later tasks: plan 274 Task 5 is amended. `parseWorkbook` now runs the bounds itself, so `sheet_read` adds no separate `assertOoxmlBounds` call.

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-tools test`
- `bun run --filter @arnilo/prism-agent test`
- `bun scripts/limits-inventory.mjs` (no findings)
- `bun scripts/host-builder-index.mjs --check` (regenerate `packages/hosts/host-builder/data/` if stale)
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun scripts/retired-names.mjs --generate`, then `bun test --timeout=0 scripts/retired-names.test.mjs`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- Owner decision (Task 16): keep `./work/sheets` and `./work/diagrams` as documented libraries rather than retiring them; `./work/document-extraction` stays because it has consumers and smoke checks.
- Owner decisions recorded in the header: an empty string in an optional connector argument means absent; read retries cover `429`/`503` up to `maxRetries` while writes are never retried; `requireFetched` defaults to `false`.
- CLI output-limit errors (`stdout`/`stderr` caps and `parseCliJson`/`parseCliNdjson` limits) remain `ERR_PRISM_WORK_LIMIT` raised after the process ran, so they classify as terminal even though the CLI may have sent the write.
- The `gws` CLI adapter keeps `--name value` and refuses `-`-prefixed values until the gated `work/gws-argv-live` leg verifies `--name=value`.
- `packages/tools/research/README.md` documents rejection above `maxRepairs: 3` and `maxSources: 5000`, but the schema only sets minimums; left unchanged. `parseXlsxBytes` still reads numeric text as a JavaScript number, so 20-digit integers can lose precision in the document model.

## Further Actions

- (Medium, from Task 5) CLI output-limit errors raised after a process ran should carry a post-spawn marker (as HTTP connector errors do) so a write draft becomes `unknown`, not terminal "the draft was not sent".
- (Low, from Task 9) Run the gated `work/gws-argv-live` leg against a throwaway Google test account; if it passes, switch the gws builder's `opt` to one `--name=value` token and drop its refusal of `-`-prefixed values.
- (Low, from Task 9) Add an adapter `validate(op, args)` hook that runs the argv builder before a write draft is saved, refusing drafts whose arguments can only fail at execution.
- (Low, from Task 10) Give the PDF-extract tests in `document-reader/__tests__/index.test.ts` an explicit timeout (or close the pool before count assertions) so load does not leave pool tasks that fail `worker-pool.test.ts` count checks.
- (Low, from Task 10) Make `scripts/limits-inventory.mjs --emit-docs --dry-run` print a diff or reject unknown flags instead of writing `docs/limits.md`.
- (Low, from Task 15) Add `maximum: 3` / `maximum: 5000` to `toolsResearchConfigSchema` with rejection tests, or correct the research README to match the schema.
- (Low, from Task 15) Mark other host search tools besides `web_search` as `via: "search"`, for example through a `searchTools` config list (default `["web_search"]`).
- (Low, from Task 16) Preserve precision for numeric text in `parseXlsxBytes` (for example via `DecimalCellValue`) so 20-digit integers survive document-model round trips.
- (From Task 5, priority medium.) CLI output-limit errors (`stdout`/`stderr` caps in `createCliRunner`, the `parseCliJson`/`parseCliNdjson` limits) are `ERR_PRISM_WORK_LIMIT` raised after the process ran, so a write that hits one is classified terminal and told "the draft was not sent" although the CLI may have sent it. No resend happens (terminal, as before Task 5), but the draft should be `unknown`: raise those with a post-spawn marker (as the HTTP connector does with the response status) so they classify as unknown.
- (From Task 9, priority low.) Run the gated `work/gws-argv-live` leg (`PRISM_LIVE_GWS=1`, `PRISM_LIVE_GWS_BIN`, `PRISM_LIVE_GWS_TO`) against a throwaway Google test account. If it passes, switch the gws builder's `opt` to one `--name=value` token, as m365 does, and drop its refusal of `-`-prefixed values. Until then a Gmail subject or body that starts with `-` cannot be sent through the gws CLI adapter (the gws HTTP adapter can send it).
- (From Task 9, priority low.) A write draft is saved with argument values that fail only at execution (for example a bad `bodyContentType`), because the adapters have no draft-time validation hook. An adapter `validate(op, args)` that runs the argv builder before the draft is saved would refuse such a draft before it is created.
- (From Task 10, priority low.) The PDF-extract tests in `document-reader/__tests__/index.test.ts` run under Bun's 5 s default timeout. At load average ~55 they time out (a 1,000-page extract took 3–6 s inline on this host), and the pool tasks they leave in flight then fail the count assertions in `runtime/__tests__/worker-pool.test.ts`. Give those tests an explicit timeout, as `offload.test.ts` and the package PDF tests now have, or have the pool tests call `closeWorkerPool()` before they count.
- (From Task 10, priority low.) `--emit-docs --dry-run` in `scripts/limits-inventory.mjs` ignores `--dry-run` and writes `docs/limits.md`. Either honor the flag (print a diff) or refuse unknown flags, so a check cannot overwrite hand edits.
- (From Task 15, priority low.) `packages/tools/research/README.md` says `maxRepairs` above 3 and `maxSources` above 5000 are rejected, but `toolsResearchConfigSchema` sets only minimums. Add `maximum: 3` / `maximum: 5000` with a rejection test, or correct the README. This was not changed in Task 15 because it is a separate behavior change.
- (From Task 15, priority low.) Only `web_search` is marked `via: "search"`. A host search tool under another name (for example an MCP search tool listed in `sourceTools`) is recorded as `fetch`. If hosts need it, add a `searchTools` config list (default `["web_search"]`).
- (From Task 16, priority low.) `parseXlsxBytes` still reads numeric text as a JS number, as the library did, so a 20-digit integer (`12345678901234567890`) loses precision in the document model (`parseWorkbook` keeps it as a decimal). The document model's `DecimalCellValue` could carry it. That is a model-behavior change for `office_*` round trips, so it was not made here.
