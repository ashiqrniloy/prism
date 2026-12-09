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

- [ ] Task 1: One connector argument module, one draft delegation, one draft-merge helper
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

- [ ] Task 2: Draft stores — pure transitions, store-specific load and save only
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

- [ ] Task 3: `executeApprovedMutation` split into load, approve, and run-claimed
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

- [ ] Task 4: An approved draft executes once
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 3.
      - `runClaimed` claims the idempotency record on `draft:<provider>:<draftId>@<revision>`, not on the kernel's per-call `context.idempotencyKey` (`tool-helpers.ts:310-316`; the kernel key is per tool call, `src/tools.ts:575-584`). A second call for the same draft revision gets `existing` and returns `status: "duplicate"` with the first result, or `ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN` if that outcome is unknown.
      - Before running the operation, the draft moves `approved → executing` with `expectedConcurrencyToken` set to the token read with the draft. A conflict (`ERR_PRISM_WORK_DRAFT_CONFLICT`) means another call won; the loser returns `status: "duplicate"` after reading the record, and runs nothing. `WorkDraft["status"]` gains `"executing"`.
      - The kernel key is still required (the tool is `tool_managed`) and is stored on the record as the call that executed, for audit.
      - The adapter-level `markDraft(draftId, status, concurrencyToken?)` gains an optional `expectedConcurrencyToken`, passed to the store (`types.ts:345, 367`).
      - Scenario (code-read, now a test): two `m365_mail_draft_send` calls with the same `draftId` in one tool round (kernel round concurrency 4), an approval gate that returns `true`, and an adapter whose `runOp("mail.send")` waits 50 ms. Today both send; after the task `runOp` is called once and the second result is `duplicate`.
    - Performance: One extra draft write per execution.
    - Code Quality: The claim key is built in one helper.
    - Security: A duplicate send to external recipients is prevented within a process (idempotency claim) and across sessions sharing a durable store (draft compare-and-set).
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/connectors/tool-helpers.ts:199-368`, `idempotency.ts:1-120`, `drafts.ts:601-645`, `types.ts:130-145, 230-280, 340-370`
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
      - `packages/tools/work/src/connectors/{tool-helpers,types,draft-transitions,drafts,microsoft365,google-workspace,microsoft365-http,google-workspace-http}.ts`
      - `packages/tools/work/src/connectors/__tests__/execute-once.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (and `arnilo__prism-work-tools.txt` if it lists the type); regenerate with `bun scripts/release.mjs gate --update-baseline`, record the diff and attribution in the task note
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

- [ ] Task 5: A definite failure is recorded as a failure, not as an unknown outcome
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 4.
      - `WorkToolError` gains optional `status` (HTTP status) and `retryAfterMs`. The HTTP connector (`connectors/http.ts:66-68`) sets `status` and parses `Retry-After` (seconds or HTTP date) on a non-OK response.
      - `classifiedFailure` (`tool-helpers.ts:385-394`) classifies:
        - `failed_retryable`: status `401`, `408`, `429`; `ERR_PRISM_WORK_CREDENTIAL` (as today). The draft goes back to `approved`, so the next call retries.
        - `failed_terminal`: other `4xx`; `ERR_PRISM_WORK_INPUT`, `_POLICY`, `_LIMIT` (as today); `ERR_PRISM_WORK_ARGV`, `_FORBIDDEN`, `_SPAWN`, `_VERSION`, `_CAPABILITY` (nothing reached the provider). The draft is marked `rejected` with the failure code.
        - unknown (as today): `5xx`, a network error after the request was sent, a timeout, a CLI non-zero exit (the CLI may have sent the request).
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
      - `packages/tools/work/src/connectors/{errors,http,tool-helpers}.ts`
      - `packages/tools/work/src/connectors/__tests__/failure-classes.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (additive `WorkToolError` fields); regenerate and record
      - `packages/tools/work/README.md` (failure classes), `CHANGELOG.md`
    - References:
      - `tools-work TW-6`
  - Test Cases to Write:
    - `http_429_is_retryable_and_keeps_draft` (the scenario): fails on today's `unknown`.
    - `http_400_is_terminal`, `http_503_is_unknown`, `cli_spawn_error_is_terminal`, `cli_nonzero_exit_is_unknown`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — failure classes and error fields
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: List tools page and say when they were cut; every write tool resumes a draft
  - Acceptance Criteria:
    - Functional:
      - Preconditions: Task 1 and plan 251 Task 3 (mail normalization).
      - HTTP adapters: Graph `@odata.nextLink` and Google `nextPageToken` become `nextCursor`. The cursor is the provider's page token only (Graph: the `$skiptoken` value of the next link, whose origin and path must match the request's; Google: `nextPageToken`), base64url-encoded with the tool name. A list tool accepts `cursor`; a cursor from another tool or a malformed one is `ERR_PRISM_WORK_INPUT`. No URL from the model or the provider is fetched directly.
      - CLI adapters: when a list is cut by `maxItemsPerPage`, `maxAggregateItems` or `maxPaginationPages` (`cli.ts:284-310`), the page has `truncated: true` instead of an error where the parser already has the first page.
      - `normalize*Page` (`normalize.ts:100-119`) receives and returns `nextCursor` and `truncated`.
      - One `writeToolSchema(properties, required)` helper adds `draftId` and `revision` to every connector write tool. Today share, To Do, task, and docs/sheets/slides-create schemas lack them and are `additionalProperties: false` (`m365-tools.ts:242-306`, `gws-tools.ts:216-287, 318-325, 346-353`), so each call creates a new draft.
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

- [ ] Task 7: Options that were accepted and ignored either work or are gone
  - Acceptance Criteria:
    - Functional:
      - Preconditions: Tasks 5–6 and plan 251 Task 4.
      - `maxRetries`: the HTTP connector retries a `GET` on `429` or `503` up to `maxRetries` times (default 2), waiting `Retry-After` (capped at `timeoutMs`) or 500 ms × 2^attempt with jitter. A write (`POST`, `PATCH`, `PUT`, `DELETE`) is never retried by the connector; its retry is the next tool call through the idempotency claim (Task 4). The idempotency store keeps using `maxRetries + 1` as its attempt count; the README says both.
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
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-work-tools.txt`; regenerate, then `bun scripts/retired-names.mjs --generate`; attribute in the task note
      - `docs/limits.md` (rows for the changed limits; `bun scripts/limits-inventory.mjs`)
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

- [ ] Task 8: CLI adapters — numeric version compare and a queue instead of a rejection
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 1.
      - One `compareVersions(a, b)` (numeric segment compare of `major.minor.patch`, leading `v` stripped, a pre-release tag sorts before its release) replaces the string compares at `microsoft365.ts:341` and `google-workspace.ts:402`. An unparseable CLI version fails `ERR_PRISM_WORK_VERSION` naming the value.
      - `createCliRunner.exec` (`cli.ts:252-266`) waits for a slot instead of throwing `CLI concurrency exhausted`. Waiters are FIFO, bounded by `limits.maxQueuedCalls` (new, default 32; past it the call fails `ERR_PRISM_WORK_LIMIT`), and a waiter whose signal aborts leaves the queue. The `timeoutMs` clock starts at spawn.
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

- [ ] Task 9: Model values never become CLI options
  - Acceptance Criteria:
    - Functional:
      - Preconditions: Tasks 1 and 8.
      - `buildMicrosoft365Argv` and `buildGoogleWorkspaceArgv` emit every option that carries a model value as one token `--name=value` (the form the CLI for Microsoft 365 documents for values that start with `-`). Fixed tokens (command words, `--output json`) are unchanged.
      - Enumerated values are checked in the CLI builders as the HTTP adapter does (`microsoft365-http.ts:256-259`): `bodyContentType` ∈ {`Text`, `HTML`}, and the other enumerated arguments listed in a table beside the builders (share `type`/`role`, task status).
      - `assertSafeArgv` (`cli.ts:24-34`) also refuses a token that is exactly a model value starting with `-` where the builder could not use `--name=value` (positional arguments, if any; the task note lists them).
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

- [ ] Task 10: The work worker pool — the package reader uses it, tasks have a deadline and abort, and one agent cannot close it for all
  - Acceptance Criteria:
    - Functional:
      - Precondition: plan 251 Task 5 (OOXML bounds run before any parse, inline or on the pool).
      - Built-in parsers (`createPdfParser`, `createDocxParser`, `createOoxmlParser`) carry an internal `poolFormat` mark; `createDocumentReader` offloads by parser (`parser.poolFormat !== undefined` and `shouldOffloadToPool(...)`) instead of by `options.parsers === undefined` (`document-reader/index.ts:97, 128-146`). The package's `buildReader` (`index.ts:106-165`) passes built-in parsers, so its PDF and Office extractions now offload under the same pricing rule. The Mistral OCR parser has no mark and stays in process.
      - `runInPool(task, { signal?, timeoutMs? })`: when the signal aborts or the deadline passes, the task rejects (`WorkerPoolError("worker task timed out after <n> ms")` or the abort reason) and its worker is terminated and replaced lazily, because a task cannot be stopped inside the worker. A queued task whose signal aborts leaves the queue.
      - The reader passes `input.signal` and `reader.extractTimeoutMs` (new config and `CreateDocumentReaderOptions` field, default 30,000).
      - `acquireWorkerPool()` returns a `release()`; the package acquires in `setup` and releases in `onDispose` (`index.ts:301`). The pool terminates its workers when the last holder releases. `closeWorkerPool()` stays as the explicit shutdown for tests and hosts and is documented as process-wide.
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
    - `pool_task_deadline_terminates_worker`: a test-only task kind that never returns rejects at the deadline and the next task runs on a fresh worker.
    - `aborted_queued_task_leaves_queue`.
    - `disposing_one_agent_keeps_pool_for_another` (the scenario): fails today.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field and pool lifetime
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`, `docs/limits.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: Local file reads allocate the file's size, not the cap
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
      - `CHANGELOG.md`: `## [Unreleased]`, Changed (performance)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 12: OpenAPI schemas compile in bounded time and size, and one bad operation does not drop the spec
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
      - `docs/limits.md`, `packages/tools/openapi/README.md`, `CHANGELOG.md`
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

- [ ] Task 13: OpenAPI parameters are serialized as the document says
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
      - `packages/tools/openapi/src/{execute,compile,specs,types}.ts`
      - `packages/tools/openapi/src/__tests__/serialize.test.ts`: new
      - `packages/tools/openapi/README.md`, `CHANGELOG.md`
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

- [ ] Task 14: Computer use — the session cap and the device run limits are enforced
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
      - `packages/tools/computer-use/src/__tests__/admission.test.ts` (or the existing device test)
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (additive); regenerate and record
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

- [ ] Task 15: Research — citation repairs per run, and search hits marked as such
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
      - `packages/tools/research/src/__tests__/citations.test.ts` (or the existing file)
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (additive config); regenerate and record
      - `packages/tools/research/README.md`, `CHANGELOG.md`
    - References:
      - `tools-work RS-1`; `tools-work` simplification (`noteMissing` rebuilds the set)
  - Test Cases to Write:
    - `repairs_are_counted_per_run` (the scenario): fails today.
    - `continuations_share_one_repair_budget`.
    - `require_fetched_rejects_search_only_citation`, `search_hit_marked_in_ledger_line`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — repair scope and a config field
    - Docs pages to create/edit:
      - `packages/tools/research/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 16: Work library subpaths with no tool — one XLSX reader, and `sheets`/`diagrams` kept or retired by owner decision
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
    - References:
      - REPORT §6.2 (tools-work `sheets/`, `diagrams/`, `document-extraction/`; two XLSX readers); REPORT §5 (`sheets/inference.ts:33`)
  - Test Cases to Write:
    - `xlsx_readers_share_rows`: both entry points read the same fixture through `readWorkbookRows` (spy).
    - `sheets_reader_refuses_zip_bomb`: plan 251's bomb scenario through `parseWorkbook` throws the bounds error.
    - Golden tests for `parseWorkbook` and `parseXlsxBytes` outputs unchanged.
    - Retire branch: `no_retired_name_in_live_tree`, `packaging.test.ts`, `install-smoke.test.ts` and `bun scripts/release.mjs gate` pass without the subpaths.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes on the retire branch (two subpaths removed); otherwise no
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`, `packages/tools/README.md`
      - Retire branch: `docs/peer-dependencies.md`, `docs/live-testing.md`, `docs/limits.md`, `CHANGELOG.md` (`## [Unreleased]`, Removed, with the migration line)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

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

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
