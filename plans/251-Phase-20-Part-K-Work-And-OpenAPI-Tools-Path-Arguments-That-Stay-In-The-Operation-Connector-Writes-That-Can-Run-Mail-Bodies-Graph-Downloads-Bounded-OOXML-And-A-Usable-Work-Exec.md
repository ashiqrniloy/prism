# Phase 20 Part K — work and OpenAPI tools: path arguments that stay in the operation, connector writes that can run, mail bodies, Graph downloads, bounded OOXML, and a usable `work_exec`

## Objectives

- Stop OpenAPI path arguments from leaving the allow-listed operation. `buildRequestUrl` (`packages/tools/openapi/src/execute.ts:22-46`) substitutes `encodeURIComponent(value)` into the template, which leaves `.` and `..` intact, and `new URL` then resolves them: with only `GET /repos/{owner}/{repo}/{leaf}` allow-listed, `{ owner: "..", repo: "admin", leaf: "users" }` sent `GET https://api.example.com/v1/admin/users` with the host's `Authorization: Bearer` header (tools-work OA-S1).
- Make connector write tools either work or not be offered. The package passes connectors to `createWorkTools` with no approval gate, idempotency store or recipient policy (`packages/tools/work/src/index.ts:223-227, 280-291`), and the config has no field for them, so every write tool returns `pending_approval` forever, denies every recipient, or throws "approved mutation requires core idempotency key and store" (`connectors/tool-helpers.ts:177-184, 295-314`) (tools-work TW-1).
- Return the mail a model asked for. `normalizeMailMessage` (`connectors/normalize.ts:16-38`) keeps subject, preview and sender only: a Graph message's `body.content` and `toRecipients` are dropped, and a Gmail message (sender and subject in `payload.headers`) normalises to no subject and no sender (tools-work TW-3).
- Make `m365_file_get` work with the default fetch. Graph answers `/drive/items/{id}/content` with a 302 to a pre-authenticated URL; `pinnedFetch` rejects every redirect (`src/pinned-fetch.ts:77-80`) and the connector flattens it to "Connector request failed" (`connectors/http.ts:66-67`) (tools-work TW-4).
- Bound OOXML before it is inflated. A 265 KB xlsx with a 256 MB sheet part parsed (+274 MB RSS, 1.9 s); a 96 KB xlsx with 3 million cells blocked the event loop 3.5 s and used +400 MB before `maxCells` rejected it (`documents/parse.ts:194-219`, `documents/translate/xlsx.ts:78-79`, `document-reader/parsers.ts:111-119, 153-171`) (tools-work TW-S1).
- Make `work_exec` usable by the skills that depend on it. It returns `{ exitCode, untrusted }` only (`sandbox/composition.ts:204-205`), passes no `onData`, `signal` or `timeout`, the image lacks the pdf skill's libraries (`sandbox/Dockerfile:19-22`), and nothing tells the model where the skill scripts are (tools-work TW-2).

## Expected Outcome

- An OpenAPI path argument that is empty, `.` or `..` is refused before any request, and a built URL whose path is not the template's path under the server's base path is refused. No request leaves with the host's credentials for a path the allow-list did not name.
- `toolsWork` registers a connector write tool only when the host provides what it needs: the `work.idempotency` service, and the `work.approval` or `work.drafts` service; mail send and file share also need `work.recipients`. Otherwise it registers the read tools and writes one `info` status note naming the missing services. With the services, a draft is created, the host approves it, and the next call performs the write once.
- `m365_mail_get` and `gws_mail_get` return `to`, `cc`, `subject`, `from` and a bounded plain-text `body` (HTML converted to text), all inside the untrusted envelope.
- The Graph HTTP adapter's `file.get` follows one redirect to an allow-listed download host, without the `Authorization` header, through the pinned fetch; any other redirect fails with an error that says so.
- Every OOXML parse (Office tools, the reader service, `office_parse`) first checks the ZIP central directory (entry count, declared sizes, compression ratio, ZIP64), then inflates each part under a byte ceiling and counts cells, paragraphs and slides before the library parse. Both probe files are refused in milliseconds with a `DocumentsCapError` that names the limit.
- `work_exec` returns its bounded output, forwards the run's abort, has a timeout, and is marked untrusted; the image has the pdf skill's libraries; each work skill tells the model where its scripts are.

This plan implements roadmap **Phase 20 Part K** (the Phase 20 entry is written by plan 241 Task 2; it is not in `roadmap.md` until that task runs). Ships in 0.15.0; this plan bumps no version and publishes nothing (plan 252 does). It changes the `@arnilo/prism-tools/work` and `@arnilo/prism-tools/openapi` subpaths: new service names, config keys and limits inside them. It changes no kernel contract and creates or moves no package, so **there is no phase review task**. No dependency on another Phase 20 plan; plan 252 (the fast-xml-parser advisory) touches the same package's peers and is independent. The remaining tools-work findings are in plan 253 (tools-work TW-S2, TW-S3, OA-S3) and plan 265 (TW-5–TW-8, TW-10, OA-1, CU-1, RS-1, TW-S4, OA-S2, TW-P1, TW-P2, TW-C1, TW-C2); connector writes through kernel approvals are plan 274 (Phase 22). Every assumption below was read on 2026-12-05 at `86ca1fba` plus the uncommitted tree; the probe scripts named in References are in the git-ignored `code-reviews/2026-12-05-non-memory/probes/tools-work/` folder, so each scenario is restated in full and each defect task turns its probe into a named test first.

Shared worker decision (REPORT §3.7, with plan 250): there is no shared worker-with-deadline helper, and Task 5 does not move OOXML parsing into a worker. Plan 127 moved OOXML parsing into the work package's worker pool and reverted it, because the result is an object graph whose structured clone costs more than the parse (`docs/_evidence/phase127-bun-concurrency.md` §9 "three rows reverted", §12.2). Task 5 bounds the input before the parse instead, so a hostile file is refused before it costs memory or time, and the largest file the caps admit (500,000 cells by default) parses in the time the current code takes for that many cells. Plan 250 Task 9 adds a web-local conversion worker (string in, string out). Deadlines and abort on the work package's pool are plan 265 (tools-work TW-P1).

Code-reality findings recorded while drafting (2026-12-05):

- The package registers the Microsoft 365 and Google **CLI** adapters (`index.ts:189-218`), and the M365 CLI adapter refuses `file.get` ("file.get requires the Microsoft 365 HTTP adapter", `connectors/microsoft365.ts:288`). TW-4 therefore affects hosts that build `createMicrosoft365HttpAdapter` by hand, not the package entry. Task 4 fixes the HTTP adapter.
- Connector write tools declare `effect: { kind: "external_mutation", idempotency: "tool_managed" }` (`connectors/tools.ts:7`). The kernel then requires agent `ownership` and throws `ERR_PRISM_TOOL_EFFECT_CONFLICT` ("ownership is required for a durable tool effect", `src/tools.ts:573`) without it, so these tools also fail on an agent with no `ownership`. Task 2 documents the requirement; it does not change the kernel.
- `assertExternalAllowed` (`tool-helpers.ts:177-184`) treats every address as external and denies all of them when no policy is set, so mail send cannot succeed without `externalRecipients` even for internal addresses. Task 2 keeps the default deny and makes the policy a required service for the recipient tools.
- The pdf skill's optional OCR path uses PyMuPDF (`vendor/hermes-agent/skills/productivity/pdf/SKILL.md:19`), which is AGPL-3.0 licensed. Task 6 does not install it; the skill already falls back when it is missing.

Owner decisions this plan needs: (1) Task 2's approach for 0.15.0, registering connector writes only when the host provides the services, rather than waiting for plan 274's kernel-approval bridge; (2) Task 5's defaults `maxUncompressedBytes` 64 MiB and `maxCompressionRatio` 200; (3) Task 6's image additions (`pypdf`, `reportlab`, `pdfplumber`, `pypdfium2`; PyMuPDF excluded for its license); (4) Task 4's default download hosts (`*.sharepoint.com`, `*.1drv.com`).

Cost knobs: Task 5 adds `maxUncompressedBytes` and `maxCompressionRatio` to the document caps; Task 3 adds `maxMailBodyBytes` to the connector limits; Task 6 adds `work.maxOutputBytes` and `work.timeoutMs`. Task 5's verify-inflate pass costs one extra inflate of each part (the task note records it for the largest fixture). No other knob changes cost.

## Tasks

- [x] Task 1: OpenAPI path arguments cannot leave the operation's path
  - Acceptance Criteria:
    - Functional:
      - `buildRequestUrl` refuses a path parameter whose string form is `""`, `"."` or `".."` with `OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", "path parameter <name> must not be empty or a dot segment")`, before credentials are resolved or any request is made.
      - After building, it checks the URL: `url.pathname` starts with the server's base path (`new URL(server).pathname` without trailing slashes) followed by `/`, and has the same number of `/`-separated segments as base path plus template path. Otherwise it throws the same error code with "request path does not match the operation template". This holds for every method, including `DELETE` and `PUT`.
      - Encoded values stay encoded: `"admin/users"` is sent as `admin%2Fusers` in one segment, as today.
    - Performance: two string checks per call.
    - Code Quality: the check lives in `buildRequestUrl`; no new error code (the existing union in `openapi/src/errors.ts:1-7` is public).
    - Security: the host's credential headers and query are attached only after the path check passes.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/openapi/src/execute.ts:22-66` (URL, headers), `openapi/src/errors.ts:1-16`
      - WHATWG URL path parsing: single-dot and double-dot segments are removed; `encodeURIComponent` does not encode `.`
    - Options Considered:
      - Encode dots as `%2E` — rejected: the URL parser and many servers treat `%2e%2e` as a dot segment.
      - Only the final-path check — rejected: an explicit refusal of dot segments gives the model a clear error; the path check stays as defense in depth for templates.
    - Chosen Approach:
      - Refuse empty and dot-segment values, then check the built path's prefix and segment count.
    - API Notes and Examples:
      ```ts
      await tool.execute({ owner: "..", repo: "admin", leaf: "users" }, ctx);
      // error: ERR_PRISM_OPENAPI_SCHEMA_BOUNDS "path parameter owner must not be empty or a dot segment"; no fetch
      ```
    - Files to Create/Edit:
      - `packages/tools/openapi/src/execute.ts`
      - `packages/tools/openapi/src/__tests__/openapi-tools.test.ts`
      - `packages/tools/openapi/README.md` ("Cost, security, and failure behavior"), `CHANGELOG.md`
    - References:
      - tools-work OA-S1; probe `probes/tools-work/openapi-probe.ts` (traversal cases)
  - Test Cases to Write:
    - `dot_segment_path_argument_is_refused` (the probe): document with `/repos/{owner}/{repo}/{leaf}` (operation `getLeaf`, allow-listed) and `/admin/users` (not allow-listed), server `https://api.example.com/v1`, credentials `Authorization: Bearer SECRET`; `{ owner: "..", repo: "admin", leaf: "users" }` returns the error and the fetch stub records no request. Fails today (`GET …/v1/admin/users` with the bearer header).
    - `double_dot_cannot_leave_the_base_path`: `/repos/{owner}/{repo}` with `{ owner: "..", repo: ".." }` is refused (today `GET https://api.example.com/`).
    - `empty_path_argument_is_refused`.
    - `slash_in_a_value_stays_one_segment`: `repo: "admin/users"` sends `…/repos/a/admin%2Fusers`.
    - `delete_with_dot_segment_is_refused`.
    - `ordinary_values_are_unchanged`: the existing request tests pass unchanged.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — some argument values are now refused
    - Docs pages to create/edit:
      - `packages/tools/openapi/README.md`: "Cost, security, and failure behavior" (path argument rule)
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-09):
    - `buildRequestUrl` (`packages/tools/openapi/src/execute.ts`) now takes no credential query and returns a `URL`. It refuses `""`, `"."` and `".."` path values, then checks that `url.pathname` starts with the server base path plus `/` and has the segment count of base path plus template path. `executeOpenApiOperation` builds the URL first, then calls the credential resolver and adds its query to the checked URL, so a refused call never reaches the resolver (the test counts resolver calls). The host `policy` check still runs before both, as before.
    - Tests: a new `describe` block in `openapi-tools.test.ts` with the six named cases (the traversal document has `getLeaf`, `getRepo`, `deleteRepo`, and a non-allow-listed `/admin/users`). `slash_in_a_value_stays_one_segment` also pins `"..."` (allowed) and `"%2e%2e"` (sent as `%252e%252e`, one segment). Against the old `execute.ts`, the four refusal tests fail; with the change, all 30 openapi tests pass.
    - Checks: `bun run typecheck` exit 0; `bun run --filter @arnilo/prism-tools test` 1448 pass / 0 fail; `src/__tests__/docs.test.ts` 69 pass. No export, error code or config changed: no baseline diff and no retired-name sweep.
    - Docs: README "Cost, security, and failure behavior" (path argument rule); CHANGELOG `## [Unreleased]` entry in the file's "Security, behavior-changing" bullet style (the Unreleased section uses tagged bullets, not `### Security` subsections).
    - No finding affects later tasks.

- [x] Task 2: Connector write tools are registered only when the host provides approval, idempotency and recipient policy
  - Acceptance Criteria:
    - Functional:
      - At setup the package consumes four services, as it consumes `work.sandbox` today (`index.ts:276`): `work.approval` (`WorkApprovalGate`), `work.idempotency` (`IdempotencyStore`), `work.recipients` (`ExternalRecipientPolicy`) and `work.drafts` (`WorkDraftStore`). It passes them to both registration paths (`createWorkComposition` at `:280-287` and `createWorkTools` at `:291`) and passes `work.drafts` to both CLI adapters as `draftStore`.
      - A tool in `WORK_MUTATING_TOOL_NAMES` (`connectors/tools.ts:11-31`) is registered only when `work.idempotency` is present and either `work.approval` or `work.drafts` is present. `m365_mail_draft_send`, `gws_mail_draft_send`, `m365_file_draft_share` and `gws_file_draft_share` also need `work.recipients`. Read tools register as today.
      - When any write tool is left out, setup writes one `info` note: `work: connector write tools need the host services <missing list>; registering read tools only` (with the dropped tool count).
      - `createWorkTools` (the library function) is unchanged: a host that builds the tool list by hand keeps today's behavior.
      - The README states that connector write tools also need agent `ownership` (the kernel derives their idempotency key from it).
    - Performance: n/a — setup only.
    - Code Quality: one `writeToolRequirements(name)` table beside `WORK_MUTATING_TOOL_NAMES`, used by the package and by a coverage test that every mutating tool has a row.
    - Security: no write tool is offered that cannot complete; the default recipient policy stays deny-all; approval stays a host decision.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/index.ts:166-302`; `connectors/tools.ts:1-42`; `connectors/tool-helpers.ts:177-184, 188-360`; `connectors/types.ts:292-302, 383-397` (`WorkApprovalGate`, `ExternalRecipientPolicy`, `WorkToolsOptions`); `connectors/idempotency.ts:18` (`createMemoryIdempotencyStore`); `connectors/drafts.ts:117-121, 315-322`; `connectors/microsoft365.ts:268-305`
      - `docs/packages.md:132` (`services.provide / consume / require`)
      - `src/tools.ts:563-612` (`prepareToolEffect`: `tool_managed` needs ownership and supplies `context.idempotencyKey`)
    - Options Considered:
      - Bridge connector writes to kernel approvals now — rejected for 0.15.0: that is plan 274 (Phase 22), which needs the approval package's argument binding.
      - Config fields for approval and recipients (for example a recipient allow-list in JSON) — rejected: approval is a host decision with host state; a static list cannot express it, and a JSON allow-list would be a second policy language.
      - Keep registering and fail at call time — rejected: that is the defect; the model sees tools that can never succeed.
    - Chosen Approach:
      - Host services, consumed at setup, gate registration of each write tool; one note names what is missing.
    - API Notes and Examples:
      ```ts
      // a host package listed before toolsWork
      prism.services.provide("work.idempotency", createMemoryIdempotencyStore());
      prism.services.provide("work.approval", { isApproved: (draft) => approvals.has(draft.draftId) });
      prism.services.provide("work.recipients", { allow: (address) => address.endsWith("@corp.example") });
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/index.ts`, `packages/tools/work/src/connectors/tools.ts`
      - `packages/tools/work/src/__tests__/package.test.ts`, `packages/tools/work/src/connectors/__tests__/work-tools.test.ts`
      - `examples/enterprise-work-connectors.ts` (tentative: if it uses the package entry, show the services)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-work-tools.txt` (regenerated if the requirement table is exported)
      - `packages/tools/work/README.md` (tool table, "Capabilities", services), `CHANGELOG.md`
    - References:
      - tools-work TW-1; probe `probes/tools-work/fs-probe.ts` (package-path wiring section); plan 274 (kernel-approval bridge)
  - Test Cases to Write:
    - `no_services_registers_read_tools_only` (the probe): `toolsWork({ root, connectors: { microsoft365: … } })` with a fake runner and no services registers `m365_mail_list`/`m365_mail_get` and no `*_draft_*` tool, and writes the info note. Fails today: the write tools register, `m365_mail_draft_send` to `alice@corp.example` throws `ERR_PRISM_WORK_POLICY External recipient denied`, and `m365_calendar_draft_add` returns `pending_approval` on every call.
    - `approved_mail_send_runs_once_with_services`: with the four services and agent `ownership`, the first call returns `pending_approval` with a `draftId`; after the host approves the payload (the gate approves by `payloadDigest`), a call through the kernel sends once (the fake binary logs one `outlook mail send`); a repeat with the same idempotency key replays the stored result. (Amended at execution: a repeat that names an executed `draftId` is refused with `ERR_PRISM_WORK_DRAFT_EXECUTED` before the idempotency store is read, so the replay leg uses an undrafted call.)
    - `recipient_tools_need_the_recipient_policy`: with idempotency and approval only, calendar and to-do writes register; mail send and share do not.
    - `drafts_service_reaches_the_cli_adapter`: a host draft store marked `approved` out of band is honored.
    - `every_mutating_tool_has_a_requirement_row`.
  - Notes (executed 2026-12-09):
    - `connectors/tools.ts` gains `writeToolRequirements(name)` over `WORK_MUTATING_TOOL_NAMES`: every write needs `work.idempotency` and `work.approval_or_drafts` (met by `work.approval` or `work.drafts`); the four mail-send and file-share tools also need `work.recipients`. It is not exported from the `./work` index, so no compat-baseline change.
    - `index.ts` setup consumes `work.approval`, `work.idempotency`, `work.recipients` and `work.drafts`; `buildConnectors` passes `work.drafts` to both CLI adapters as `draftStore` and adds `approval`, `idempotencyStore` and `externalRecipients` to the connector options, so both registration paths (`createWorkComposition` and `createWorkTools`) get them. `dropUnservedWriteTools` filters the final tool list and writes one `info` note: `work: connector write tools need the host services <list>; registering read tools only (<n> write tools dropped)`, or `registering the write tools they allow` when only the recipient tools drop. `createWorkTools` is unchanged.
    - Tests: all five in a new `describe` in `src/__tests__/package.test.ts` (not `work-tools.test.ts`: they exercise the package entry). They use a fake `m365` shell script that logs argv and answers JSON, a host package that provides the services and keeps `prism.tools.list()` (the `agent.tools` listing carries no `execute`), and `allowedOps` with `todo.add` (to-do ops are outside `DEFAULT_M365_OPS`). With the filter and the `draftStore` wiring removed, `no_services_registers_read_tools_only`, `recipient_tools_need_the_recipient_policy` and `drafts_service_reaches_the_cli_adapter` fail; with them, 12/12 pass.
    - Docs: README tool table splits connector reads and writes, new "Host services for connector writes" subsection (service table, `info` note, agent `ownership` requirement, example); module header; CHANGELOG `## [Unreleased]` "Changed, behavior-changing" bullet. `examples/enterprise-work-connectors.ts` builds its tools with `createWorkTools`, so it is unchanged.
    - Checks: `bun run typecheck` exit 0; `bun run --filter @arnilo/prism-tools test` 1453 pass / 0 fail; `src/__tests__/docs.test.ts` 69 pass; `host-builder-index.mjs --check` fresh; biome clean on the changed files. `release.mjs gate` shows no compat-baseline finding; its reds are the pending version bumps and bundle/kernel budgets already handed to plan 252. No retired name: no sweep.
    - Finding for later work: a repeated call that names an already executed `draftId` is refused before the idempotency store is read (`tool-helpers.ts` checks draft status first), so a retry after a crash between `markDraft("executed")` and `store.complete` returns an error, not the stored result. Not in this plan's scope; candidate for plan 265 or plan 274.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — which tools the package registers; four service names
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`: tool table (connectors row), a "Services" subsection, the ownership requirement
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 3: Mail read tools return recipients, subject, sender and a bounded body
  - Acceptance Criteria:
    - Functional:
      - `WorkMailMessage` gains `cc?: readonly string[]`, `body?: string` and `bodyTruncated?: boolean`.
      - Graph: `to` and `cc` from `toRecipients`/`ccRecipients[].emailAddress.address`; `body` from `body.content`, converted to text when `body.contentType` is `html`.
      - Gmail: `subject`, `from`, `to`, `cc` and `receivedAt` (`Date` header, else `internalDate`) from `payload.headers` (case-insensitive names); `body` from the first `text/plain` part found depth-first in `payload` (base64url-decoded), else the first `text/html` part converted to text.
      - HTML-to-text is linear: tags removed, `<br>`, `</p>`, `</div>`, `</li>` and `</tr>` become line breaks, entities decoded, whitespace collapsed, `<script>`/`<style>` content dropped.
      - `body` is cut at `limits.maxMailBodyBytes` (default 65,536) on a UTF-8 boundary with `bodyTruncated: true`. List tools return no body (the page stays small); `*_mail_get` returns it.
      - The Gmail CLI `mail.get` argv (`connectors/google-workspace.ts:164-173`) asks for `format: "full"` and fields `id,threadId,snippet,internalDate,labelIds,payload(mimeType,headers,body/data,parts)`.
    - Performance: one linear pass over the body; bounded by `maxResponseBytes` (2 MiB) on input and `maxMailBodyBytes` on output.
    - Code Quality: the text conversion is a small function in `connectors/normalize.ts`; the work package does not import the web subpath.
    - Security: the body is page-like untrusted content and stays in the result the kernel wraps (`tool-helpers.ts:165-168` marks it `untrusted_external`).
  - Approach:
    - Documentation Reviewed:
      - `connectors/normalize.ts:16-38, 100-105`; `connectors/types.ts:77-86`; `connectors/m365-tools.ts:31-38`, `connectors/gws-tools.ts:31-38`; `connectors/google-workspace.ts:150-174`; `connectors/google-workspace-http.ts:92-95`; `connectors/microsoft365-http.ts:79-82`; `connectors/limits.ts:4-20`
      - Microsoft Graph `message` resource (`body { contentType, content }`, `toRecipients`, `ccRecipients`); Gmail `users.messages.get` (`format=full`, `payload.headers`, `parts[].body.data` base64url)
    - Options Considered:
      - Ask Graph for text bodies with `Prefer: outlook.body-content-type="text"` — rejected as the only path: the CLI adapter cannot set the header; the converter is needed anyway for Gmail HTML-only mail. The HTTP adapter adds the header as well, so Graph does the conversion when it can.
      - Return raw HTML — rejected: tags inflate the model's input and carry hidden text.
    - Chosen Approach:
      - Normalise both providers' fields, decode Gmail parts, convert HTML linearly, bound the body.
    - API Notes and Examples:
      ```ts
      normalizeMailMessage("google-workspace", gmailMessage);
      // { subject: "Q4", from: "a@x", to: ["b@x"], body: "FULL", receivedAt: "…", untrusted: true, … }
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/connectors/normalize.ts`, `types.ts`, `limits.ts`, `google-workspace.ts`, `microsoft365-http.ts` (the `Prefer` header)
      - `packages/tools/work/src/connectors/__tests__/work-tools.test.ts`, `google-workspace-http.test.ts`, `microsoft365-http.test.ts`
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-work-tools.txt` (regenerated)
      - `scripts/limits-inventory.json`, `docs/limits.md` (`bun scripts/limits-inventory.mjs --update --emit-docs`)
      - `packages/tools/work/README.md`, `CHANGELOG.md`
    - References:
      - tools-work TW-3; probe `probes/tools-work/fs-probe.ts` (normalize section)
  - Test Cases to Write:
    - `graph_message_keeps_body_and_recipients` (the probe): `{ id: "1", subject: "Q4", bodyPreview: "prev", body: { contentType: "text", content: "FULL BODY TEXT" }, from: { emailAddress: { address: "a@x" } }, toRecipients: [{ emailAddress: { address: "b@x" } }] }` normalises to `body: "FULL BODY TEXT"`, `to: ["b@x"]`. Fails today (`{ subject, preview, from }` only).
    - `gmail_message_reads_headers_and_body` (the probe): `{ id: "1", snippet: "prev", internalDate: "1700000000000", payload: { headers: [{ name: "Subject", value: "Q4" }, { name: "From", value: "a@x" }], body: { data: "RlVMTA" } } }` gives `subject: "Q4"`, `from: "a@x"`, `body: "FULL"`. Fails today.
    - `gmail_multipart_prefers_text_plain`.
    - `html_body_is_converted_to_text_and_drops_scripts`.
    - `body_is_truncated_at_the_limit_on_a_utf8_boundary`.
    - `list_results_carry_no_body`.
    - `gmail_get_argv_requests_full_payload`.
  - Notes (executed 2026-12-09):
    - `connectors/normalize.ts`: `normalizeMailMessage(provider, raw, citationId?, options?: NormalizeMailOptions)` (`{ body?: boolean; maxBodyBytes?: number }`, exported as a type from `./work/connectors`). Recipients come from string arrays, Graph `toRecipients`/`ccRecipients[].emailAddress.address`, or the Gmail `To`/`Cc` headers (comma split); Gmail `subject`/`from`/`date` headers are read case-insensitively, first occurrence wins; `receivedAt` is `receivedDateTime`, else the `Date` header, else `internalDate` converted to ISO time (a change from the raw millisecond string). The Gmail part walk is iterative (no recursion depth); a part with no `mimeType` and no `parts` counts as `text/plain` (the probe's payload). `htmlToText` is internal: it also drops `<head>`, `<title>` and `<template>` content (hidden text), finds closing tags with a case-insensitive regex from the current index (not `toLowerCase()` indices, which shift on some Unicode), and collapses whitespace after tag removal. The default cap reuses `DEFAULT_WORK_LIMITS.maxMailBodyBytes` (a separate constant was flagged `unlisted` by the limits inventory).
    - `normalizeMailPage` passes `{ body: false }`; the two `*_mail_get` tools pass `resolveWorkLimits(options.limits).maxMailBodyBytes` (the `WorkToolsOptions.limits`, as the file tools do). `limits.ts` gains `maxMailBodyBytes: 64 * 1024`. The Gmail CLI argv adds `format: "full"` and fields `id,threadId,snippet,internalDate,labelIds,payload(mimeType,headers,body/data,parts)`; the Gmail HTTP adapter needed no change (the API default format is `full`). The Graph HTTP `mail.get` sends `prefer: outlook.body-content-type="text"`.
    - Tests: a `describe("mail bodies and recipients (plan 251 Task 3)")` in `work-tools.test.ts` with the seven named cases plus Graph HTML, Gmail header case / `Date` precedence, Gmail HTML-only, a linear-time hostile-HTML case and a tool-level `maxMailBodyBytes` case; one case each in `microsoft365-http.test.ts` (the `Prefer` header, body and recipients through `m365_mail_get`) and `google-workspace-http.test.ts` (headers and `text/plain` over `text/html` through `gws_mail_get`). With the old `normalize.ts`, 13 of them fail; with the change, the connector suites pass 74/74.
    - Baseline diff (`release.mjs gate --update-baseline`, `arnilo__prism-tools.txt` only, my rows only): `+ ./work/connectors NormalizeMailOptions`; `WorkLimits` gains `maxMailBodyBytes?`; `WorkMailMessage` gains `body?`, `bodyTruncated?`, `cc?`; `normalizeMailMessage` gains `options?: NormalizeMailOptions`. The legacy `arnilo__prism-work-tools.txt` is not written by the gate and is unchanged. No removals.
    - Limits inventory: no finding for the work package; the `DEFAULT_WORK_LIMITS` row's default text is cut before the new key, so `scripts/limits-inventory.json` and `docs/limits.md` are unchanged (no `--update --emit-docs`, which would also rewrite other plans' rows).
    - Checks: `bun run typecheck` exit 0; `bun run --filter @arnilo/prism-tools test` green except the load-flaky `hard_deny_decision_budget` timing test, which passes alone; `src/__tests__/docs.test.ts` 69 pass; biome clean on `connectors/`. `host-builder-index.mjs --check` was stale from other uncommitted work (api.json signatures in hosts/kernel); regenerated. Release-gate reds are the pending version bumps and bundle/kernel budgets already handed to plan 252. No retired name: no sweep.
    - Docs: README "What it registers" (what mail tools return, `maxMailBodyBytes`, the `Prefer` header); CHANGELOG `## [Unreleased]` "Fixed" bullet.
    - No finding affects later tasks.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `WorkMailMessage` fields; a limit
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`: connectors section (what mail tools return; `maxMailBodyBytes`)
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 4: Graph file downloads follow one redirect to an allow-listed host without credentials
  - Acceptance Criteria:
    - Functional:
      - The connector HTTP request gains `followRedirect?: { readonly hosts: readonly string[] }`. Only `file.get` in `microsoft365-http.ts:108-114` sets it.
      - With it, the first request uses the pinned building blocks from `@arnilo/prism/net` (`resolvePinnedAddress`, `requestPinned`) so a 3xx is returned, not thrown. On 301/302/303/307/308 with a `location` header: the location must be absolute `https:` with no userinfo, and its hostname must equal or end with `.` + an entry of `hosts`; then one `pinnedFetch` to it with no `Authorization` header and the same `maxResponseBytes`. A second redirect, a non-https location or a host outside the list fails with `WorkToolError("ERR_PRISM_WORK_HTTP", "Connector download redirect refused (<reason>)")`.
      - `createMicrosoft365HttpAdapter` takes `downloadHosts?: readonly string[]`, default `["sharepoint.com", "1drv.com"]` (owner decision).
      - The catch at `connectors/http.ts:66-67` keeps the generic message but adds the cause's error code when it is a `MediaContentError` (`redirect`, `ssrf_denied`, `fetch_timeout`), so a refused redirect is not reported as a plain failure.
    - Performance: one extra request only when Graph redirects.
    - Code Quality: the redirect path is one function in `connectors/http.ts`; other ops keep `pinnedFetch` unchanged.
    - Security: the bearer token is never sent to the download host; the hop is SSRF-checked and pinned like the first request; one hop only.
  - Approach:
    - Documentation Reviewed:
      - `connectors/http.ts:31-110`; `connectors/microsoft365-http.ts:105-114`; `src/pinned-fetch.ts:60-90` (3xx throws `MediaContentError("redirect")`); `src/net/index.ts:1-21` (`requestPinned`/`resolvePinnedAddress` are "for callers that must follow redirects themselves")
      - Microsoft Graph "Download driveItem content": `GET /drive/items/{id}/content` returns `302 Found` with a pre-authenticated download URL in `Location`
    - Options Considered:
      - Call `/drive/items/{id}?select=@microsoft.graph.downloadUrl` and fetch that URL — rejected: two Graph calls per download, and the property is documented as short-lived and not guaranteed in `select`.
      - Allow redirects in `pinnedFetch` generally — rejected: a kernel behavior change for one connector; every other caller relies on "redirects are not allowed".
    - Chosen Approach:
      - Manual single hop to an allow-listed host, without the token, through the pinned primitives.
    - API Notes and Examples:
      ```ts
      createMicrosoft365HttpAdapter({ …, downloadHosts: ["sharepoint.com", "1drv.com"] });
      // file.get: GET graph …/content -> 302 https://contoso.sharepoint.com/…?tempauth=… -> bytes
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/connectors/http.ts` (request option), `microsoft365-http.ts` (adapter options live here, not in `types.ts`)
      - `packages/tools/work/src/connectors/__tests__/microsoft365-http.test.ts`
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-work-tools.txt` (regenerated)
      - `packages/tools/work/README.md`, `CHANGELOG.md`
    - References:
      - tools-work TW-4; scenario: `m365_file_get` against Graph, whose `/content` endpoint answers 302, fails with "Connector request failed" because `pinnedFetch` rejects every redirect (the repo's tests use a fetch stub that never redirects)
  - Test Cases to Write:
    - `graph_content_redirect_is_followed_without_the_token` (the scenario): a stub transport answers the Graph URL with `302 location: https://contoso.sharepoint.com/dl?tempauth=x`, then serves bytes there; `file.get` returns the bytes, and the second request has no `authorization` header. Fails today ("Connector request failed").
    - `redirect_to_an_unlisted_host_is_refused`.
    - `http_location_is_refused`.
    - `second_redirect_is_refused`.
    - `download_hop_is_ssrf_checked`: a location on an allow-listed host that the stub resolver maps to `10.0.0.5` is refused by the pinned fetch.
    - `other_ops_still_reject_redirects`.
  - Notes (executed 2026-12-09):
    - `connectors/http.ts`: the internal `WorkHttpRequest` gains `followRedirect?: { hosts }`, and the client options gain `resolver?: MediaHostnameResolver`. `fetchFollowingOneRedirect` sends the first request through `resolvePinnedAddress` + `requestPinned` (so a 3xx comes back), and on 301/302/303/307/308 checks the `location` (absolute after resolving against the request URL, `https:`, no userinfo, hostname equal to or ending in `.` + a `hosts` entry, case- and trailing-dot-insensitive; the fragment is dropped), then sends one `GET` to it with the request headers minus `authorization`, no body, SSRF-checked and pinned the same way and bounded by `boundResponse` plus the existing `readBytes` cap. Other 3xx, a missing/invalid location, a second 3xx, a non-https location or an unlisted host throw `WorkToolError("ERR_PRISM_WORK_HTTP", "Connector download redirect refused (<reason>)")`. With a host `fetch` (the test seam), that fetch carries both hops with `redirect: "manual"`; the hop's address is still checked with `resolvePinnedAddress` first, the Graph request is not (today's host-fetch behavior). The catch keeps `WorkToolError` and appends the `MediaContentError` code for `redirect`, `ssrf_denied` and `fetch_timeout`.
    - `microsoft365-http.ts`: `Microsoft365HttpAdapterOptions` gains `downloadHosts?` (validated: non-empty strings; default `["sharepoint.com", "1drv.com"]` in the internal `GRAPH_DOWNLOAD_HOSTS`, not named `DEFAULT_*` because the limits inventory flags such constants as unlisted limits) and `resolver?` (added beyond the plan text: the SSRF test needs a stub resolver, and hosts with their own DNS need it). Only `file.get` sets `followRedirect`.
    - Tests: a new `describe` in `microsoft365-http.test.ts` with the six named cases plus a suffix-lookalike host (`evilsharepoint.com`), a `downloadHosts` override, and a default-fetch case pinning the `(ssrf_denied)` error text. Against the old `http.ts`, 8 of the 9 fail (`other_ops_still_reject_redirects` passes on both, as intended); with the change 17/17 pass.
    - Baseline diff (`release.mjs gate --update-baseline`; `arnilo__prism-tools.txt` compared with a pre-run copy, one row): `Microsoft365HttpAdapterOptions` gains `downloadHosts?: readonly string[]` and `resolver?: MediaHostnameResolver`. No removals. The run also rewrote the `prism`, `hosts`, `extensions`, `ai`, `memory-system` and `knowledge` baseline files; their working-tree diffs against HEAD are other plans' uncommitted rows (247/248/250 and others), not this task's.
    - Checks: `bun run typecheck` exit 0; `bun run --filter @arnilo/prism-tools test` 1476 pass / 0 fail (a first run had one load-flaky failure that did not repeat); `src/__tests__/docs.test.ts` 69 pass; biome clean on the changed files; `limits-inventory.mjs` no `tools/work` finding (other packages' findings are pre-existing); `host-builder-index.mjs` was stale (api.json, errors.json) and regenerated. Release-gate reds are the pending version bumps and kernel budgets already handed to plan 252. No retired name: no sweep.
    - Docs: README "What it registers" (Graph downloads, `downloadHosts`, `resolver`, error texts); CHANGELOG `## [Unreleased]` "Fixed" bullet.
    - No finding affects later tasks.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — HTTP adapter option; `file.get` works
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`: connectors section (Graph downloads, `downloadHosts`)
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 5: OOXML is bounded before and during inflate
  - Acceptance Criteria:
    - Functional:
      - New `documents/zip-bounds.ts` exports `assertOoxmlBounds(bytes, kind, caps)`, called by `importDocument` (`documents/parse.ts:194`, after `validateByteCap`) and by the reader's DOCX parser before `mammoth.extractRawText` (`document-reader/parsers.ts:111-113`). The reader's XLSX/PPTX parser (`:153-171`) reaches it through `parseDocument`.
      - Central directory check (no inflate; reuses the walk in `documents/fidelity.ts:51-81`): refuse ZIP64 (`entries === 0xffff` or offset `0xffffffff`), more than the existing 8,192 entries, a sum of declared uncompressed sizes over `caps.maxUncompressedBytes` (default 64 MiB), and an entry over 1 MiB declared whose uncompressed/compressed ratio exceeds `caps.maxCompressionRatio` (default 200).
      - Verify pass: each `.xml` part the parser reads (`word/document.xml`, `xl/worksheets/*.xml`, `xl/sharedStrings.xml`, `ppt/slides/*.xml`) is inflated with `inflateRawSync(raw, { maxOutputLength: declared })`; a part that inflates past its declared size, or a running total past `maxUncompressedBytes`, is refused. On the inflated text a linear count runs: `<c ` / `<c>` start tags in worksheet parts against `maxCells`, `<w:p ` / `<w:p>` against `maxBlocks`, slide parts against `maxSlides`. The inflated buffers are dropped before the library parse.
      - Every refusal throws `DocumentsCapError` naming the limit and the part, for example `document part xl/worksheets/sheet1.xml declares 268435456 bytes, exceeding maxUncompressedBytes (67108864)`.
      - `ResolvedDocumentCaps` (`documents/caps.ts`) gains the two caps; `resolveCap` validates them as it does the others (the host value is the cap, plan 239).
    - Performance: the central-directory check is O(entries). The verify pass inflates each read part once more; the task note records its time and peak RSS on the largest golden fixture and on a 500,000-cell sheet (budget: under 25% of the parse time). Both probe files are refused in under 100 ms.
    - Code Quality: one module; the central-directory reader is shared with `fidelity.ts` (extract `readCentralDirectory` there and use it in both), not copied.
    - Security: a ZIP bomb or a cell bomb costs at most `maxUncompressedBytes` of transient memory and one linear scan, then fails closed before any DOM or model is built.
  - Approach:
    - Documentation Reviewed:
      - `documents/parse.ts:177-240`; `documents/caps.ts:1-80`; `documents/fidelity.ts:1-120`; `documents/translate/xlsx.ts:78-110` (and the docx/pptx translators); `document-reader/parsers.ts:100-171`
      - Node `zlib.inflateRawSync` `maxOutputLength` option (Bun implements it); ZIP APPNOTE central directory header (offsets 20 compressed size, 24 uncompressed size)
      - `docs/_evidence/phase127-bun-concurrency.md` §9, §12.2 (OOXML offload reverted)
    - Options Considered:
      - Parse in a worker with a deadline — rejected: plan 127 measured the OOXML result clone as a loss and reverted it; a deadline also does not cap memory. See the header's shared worker decision.
      - Trust declared sizes only — rejected: they are attacker-written; the verify pass catches a part that inflates past its declared size.
      - Patch the `@office-open/*` libraries to stream with limits — rejected: third-party code; out of scope.
    - Chosen Approach:
      - Central-directory limits, a bounded verify inflate with linear element counts, then the unchanged library parse.
    - API Notes and Examples:
      ```ts
      await parseDocument(bomb, { kind: "sheet" });
      // DocumentsCapError: document part xl/worksheets/sheet1.xml declares 268435456 bytes, exceeding maxUncompressedBytes (67108864)
      await parseDocument(cellBomb, { kind: "sheet" });
      // DocumentsCapError: worksheet xl/worksheets/sheet1.xml has more than 500000 cells (maxCells)
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/documents/zip-bounds.ts` (new), `documents/fidelity.ts` (extract `readCentralDirectory`), `documents/parse.ts`, `documents/caps.ts`, `document-reader/parsers.ts`
      - `packages/tools/work/src/documents/__tests__/parse.test.ts` (and a `zip-bounds.test.ts`), `packages/tools/work/src/document-reader/__tests__/office-parsers.test.ts`
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-work-tools.txt` (regenerated: `DocumentCaps`)
      - `scripts/limits-inventory.json`, `docs/limits.md` (`--update --emit-docs`)
      - `packages/tools/work/README.md`, `CHANGELOG.md`
    - References:
      - tools-work TW-S1; REPORT §3.7; probe `probes/tools-work/bomb.ts`
  - Test Cases to Write:
    - `zip_bomb_sheet_is_refused_before_inflate` (the probe, `comment` mode): take `fixtures/xlsx/minimal.xlsx`, replace `xl/worksheets/sheet1.xml` with the same XML plus a 256 MiB run of spaces inside a comment before `<sheetData`, re-zip at deflate level 9 (about 265 KB); `parseDocument(bomb, { kind: "sheet" })` throws `DocumentsCapError` naming `maxUncompressedBytes` in under 100 ms and RSS grows under 10 MiB. Fails today (parses: +274 MB RSS, 1.9 s).
    - `cell_bomb_is_refused_before_the_library_parse` (the probe, `cells` mode): 3,000 rows of 1,000 `<c><v>1</v></c>` cells (about 96 KB zipped); throws naming `maxCells` in under 500 ms. Fails today (3.5 s blocked, +400 MB, then `maxCells`). (Amended at execution: with the default caps the probe file is refused first by `maxCompressionRatio` — 48 MB from ~100 KB — in under 100 ms; the test asserts that, then raises `maxCompressionRatio` and asserts the `maxCells` refusal in under 500 ms.)
    - `lying_declared_size_is_caught_by_the_verify_pass`: a part whose central-directory size says 1 KiB but inflates to 2 MiB is refused.
    - `zip64_is_refused`.
    - `high_ratio_entry_is_refused`.
    - `docx_reader_path_is_bounded`: the reader's DOCX parser refuses a bomb before calling mammoth.
    - `golden_fixtures_still_parse`: every fixture under `packages/tools/work/fixtures` parses with the default caps, unchanged output.
  - Notes (executed 2026-12-09):
    - `documents/fidelity.ts`: `readCentralDirectory(bytes)` extracted (name, method, compressed and uncompressed size, local header offset; `declaredEntries`; `zip64` also set by a per-entry `0xffffffff` size or offset); `listZipEntryNames` uses it. `HARD_ZIP_ENTRIES` is exported from the module. `documents/index.ts` now lists the fidelity exports by name instead of `export *`, so `readCentralDirectory`, `ZipCentralEntry` and `HARD_ZIP_ENTRIES` stay internal (no public-surface growth).
    - New `documents/zip-bounds.ts`: `assertOoxmlBounds(bytes, kind, caps)` and `countStartTags(xml, tag)` (internal, not in the `./work/documents` index). Central-directory pass: ZIP64, `declaredEntries > 8,192`, a part or the running total over `maxUncompressedBytes`, a part over 1 MiB (`RATIO_EXEMPT_BYTES`) whose declared size exceeds `compressed × maxCompressionRatio`. Verify pass over the read parts (`word/document.xml`; `xl/worksheets/*.xml` and `xl/sharedStrings.xml`; `ppt/slides/*.xml`), one part at a time: stored parts must match their declared size, deflated parts go through `inflateRawSync(raw, { maxOutputLength: declared })` (Bun throws `ERR_BUFFER_TOO_LARGE`, a `RangeError`) and must inflate to exactly the declared size; corrupt data or another method is a `DocumentsParseError`. Counts: `<c` start tags (followed by whitespace, `>` or `/`, so `<col`/`<cols` are not cells) summed across worksheets against `maxCells`; slide parts against `maxSlides` (checked before inflating the extra slide).
    - Deviation: `<w:p` paragraphs are counted against `maxBlocks + maxCells`, not `maxBlocks`. Paragraphs inside table cells are not model blocks, so a docx with a large table would otherwise be refused where it parses today. Messages use the existing `exceeding <cap> cap (N)` wording (the old `enforces element caps on parsed model` test matches `exceeding maxSlides cap`, and the pre-check now fires first), for example `worksheet xl/worksheets/sheet1.xml takes the workbook past 500000 cells, exceeding maxCells cap (500000)`; the byte refusals read as planned (`document part xl/worksheets/sheet1.xml declares 268436369 bytes, exceeding maxUncompressedBytes (67108864)`).
    - Wiring: `importDocument` calls it after `validateByteCap`; the reader's DOCX parser lazily imports `zip-bounds`/`caps` and calls it before mammoth with the default caps (`maxBytes` set to the input size). Prerequisite added beyond the plan text: `createDocumentReader` now revives `DocumentsCapError` and `DocumentsParseError` from its worker pool (`reviveWorkerTaskError`), because a bomb over 64 KiB is priced onto the pool and came back as a generic `WorkerTaskError`.
    - `caps.ts`: `DEFAULT_MAX_UNCOMPRESSED_BYTES` (64 MiB) and `DEFAULT_MAX_COMPRESSION_RATIO` (200), `DocumentCaps`/`ResolvedDocumentCaps` fields, validated by `resolveCap` (host value is the cap). Not added to the package config (no other document cap is there either).
    - Tests: new `documents/__tests__/zip-bounds.test.ts` with the seven named cases plus `too_many_entries_are_refused`, `uncompressed_total_and_caps_are_host_set` and `start_tag_count_matches_only_the_element`; the probes are rebuilt from `fixtures/xlsx/minimal.xlsx` with an in-test deflating ZIP writer, the 256 MiB comment built from sync-flushed 1 MiB deflate segments (the test never holds 256 MiB; the bomb is about 265 KB). `docx_reader_path_is_bounded` covers an 80 MiB comment bomb and a 520,000-paragraph part through `createDocxParser().extract`. One reader test in `office-parsers.test.ts` sends a size-lying xlsx through `createDocumentReader` inline and, padded to 4 MiB, through the worker pool. With the two `assertOoxmlBounds` calls removed, 9 of the 11 fail (the counter and golden-fixture tests pass on both, as intended); with them, 11/11. The bomb is refused in about 25 ms with no measurable RSS growth.
    - Cost (scratch bench, Bun, loaded host): largest golden fixture `financial.xlsx` (5.5 KB) bounds 0.18 ms vs parse 53 ms (0.3%); generated 500,000-cell sheet (3.4 MB) bounds 34 ms vs parse 288 ms (11.9%, under the 25% budget), transient RSS of the verify pass about +66 MiB before GC (one worksheet part inflated) against +188 MiB for the parse.
    - Baseline diff (`release.mjs gate --update-baseline`, `arnilo__prism-tools.txt`, compared with a pre-run copy): `+ ./work/documents DEFAULT_MAX_COMPRESSION_RATIO`, `+ ./work/documents DEFAULT_MAX_UNCOMPRESSED_BYTES`; `DocumentCaps` gains `maxCompressionRatio?`, `maxUncompressedBytes?`; `ResolvedDocumentCaps` gains both. No removals; no other baseline file changed status.
    - Limits inventory: three rows added by hand to `scripts/limits-inventory.json` (`DEFAULT_MAX_COMPRESSION_RATIO`, `DEFAULT_MAX_UNCOMPRESSED_BYTES` policy; `RATIO_EXEMPT_BYTES` format) and the `HARD_ZIP_ENTRIES` reason updated (it now also refuses). `docs/limits.md` got exactly the generator's rows for these (checked against an `--emit-docs` copy, which was then discarded because it also reverts other plans' hand edits) plus the count lines. No `tools/work` finding remains.
    - Checks: `bun run typecheck` exit 0; `bun run --filter @arnilo/prism-tools test` 1487 pass / 0 fail; `src/__tests__/docs.test.ts` 69 pass; biome clean on the changed files; `host-builder-index.mjs` was stale (api.json, includes other plans' uncommitted rows) and regenerated, `--check` fresh. Release-gate reds are the bundle and kernel budgets already handed to plan 252. No retired name: no sweep.
    - Docs: README "Security and cost" (OOXML bounds bullet; the README has no "Cost, security, and failure behavior" heading); CHANGELOG `## [Unreleased]` "Security, behavior-changing" bullet.
    - No finding affects Task 6.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — two document caps; earlier refusals
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`: "Cost, security, and failure behavior" (OOXML bounds)
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 6: `work_exec` returns bounded output, honors abort and a timeout, and the skills can run
  - Acceptance Criteria:
    - Functional:
      - `workExecTool` (`sandbox/composition.ts:176-212`) passes `signal: context.signal`, `timeout: work.timeoutMs` (default 120,000) and an `onData` that keeps the first `work.maxOutputBytes` (default 65,536) bytes of combined output. The result is `{ value: { exitCode, truncated }, content: [{ type: "text", text: <output, UTF-8 decoded, invalid bytes replaced> }], metadata: { trust: "untrusted_external" } }`. A non-zero exit is a normal result (the model reads the exit code); a timeout or abort is an error result naming which.
      - Config gains `work.maxOutputBytes` and `work.timeoutMs` (positive safe integers, host value is the cap).
      - `sandbox/Dockerfile` installs `pypdf`, `reportlab`, `pdfplumber` and `pypdfium2` at pinned versions (versions chosen at execution and recorded in the Dockerfile comment); PyMuPDF is not installed (AGPL), and the image comment says the pdf skill's OCR fast path is therefore unavailable.
      - `loadWorkSkills` prepends one line to each skill's instructions: "Scripts for this skill are in <skillsRoot>/skills/productivity/<name>/scripts; run them with work_exec, for example { file: \"python3\", args: [\"<path>/scripts/<script>.py\", …] }." `skillsRoot` defaults to `/opt/prism-work/skills` (the Dockerfile's `COPY` target) and is set by config `work.skillsRoot` for hosts with their own image. The vendored bytes stay unchanged (`vendor-lock.json`).
    - Performance: output capture is bounded; chunks past the cap are counted and dropped.
    - Code Quality: one capture helper; the tool and the composition share `WorkSandboxExecFileRequest` as today.
    - Security: output is untrusted (sandbox processes read workspace files) and goes through the kernel envelope; abort reaches the sandbox process.
  - Approach:
    - Documentation Reviewed:
      - `sandbox/composition.ts:49-66, 153-212`; `sandbox/Dockerfile`; `skills/load.ts:1-50`; `vendor/hermes-agent/skills/productivity/pdf/SKILL.md:17-36, 71-76` (pypdf, reportlab, pdfplumber; optional pypdfium2; PyMuPDF for OCR); the xlsx skill's "print JSON" scripts
      - `packages/tools/work/src/config.ts:49-62, 102` (`work` config); `packages/tools/coding/src/security/sandbox.ts:10-21` (`timeout`, `signal`, `onData` on the duck-typed sandbox)
      - `plans/backlog.md` "Give tools-work a host-provided sandbox and filesystem instead of a local root" (related; not folded in: it is about the file tools' root, not `work_exec` output)
    - Options Considered:
      - Separate stdout and stderr — rejected: the duck-typed `WorkSandbox.execFile` reports one `onData` stream; adding a second needs every host sandbox to change.
      - Keep the last bytes instead of the first — rejected: the skill scripts print one JSON object; its start is what the model needs, and `truncated` says more existed.
      - Edit the vendored SKILL.md files — rejected: they are pinned by `vendor-lock.json`.
    - Chosen Approach:
      - Bounded combined output, signal and timeout forwarded, untrusted marking; image dependencies; a preamble line added in code.
    - API Notes and Examples:
      ```ts
      // work_exec { file: "python3", args: ["/opt/prism-work/skills/skills/productivity/xlsx/scripts/inspect.py", "/workspace/a.xlsx"] }
      // -> value { exitCode: 0, truncated: false }, text '{"sheets": …}' inside the untrusted envelope
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/sandbox/composition.ts`, `packages/tools/work/src/config.ts`, `packages/tools/work/src/index.ts`, `packages/tools/work/src/skills/load.ts`
      - `packages/tools/work/sandbox/Dockerfile`
      - `packages/tools/work/src/sandbox/__tests__/composition.test.ts`, `packages/tools/work/src/sandbox/__tests__/pdf-libraries.gated.test.ts` (new), `packages/tools/work/src/skills/__tests__/load.test.ts`, `packages/tools/work/src/__tests__/package.test.ts`
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (regenerated: config type)
      - `scripts/limits-inventory.json`, `docs/limits.md` (three rows)
      - `packages/tools/work/README.md`, `CHANGELOG.md`
    - References:
      - tools-work TW-2; backlog "Give tools-work a host-provided sandbox and filesystem instead of a local root"; scenario: the xlsx skill tells the model to run a script that prints JSON; `work_exec` returns `{ exitCode: 0, untrusted: true }` and the JSON never reaches the model
  - Test Cases to Write:
    - `work_exec_returns_output` (the scenario): a fake sandbox whose `execFile` calls `onData` with `{"sheets":1}` and exits 0; the result text is `{"sheets":1}` and the result is marked untrusted. Fails today (exit code only).
    - `output_is_capped_and_flagged`: 100 KiB of output with `maxOutputBytes: 1024` returns 1,024 bytes and `truncated: true`.
    - `abort_reaches_the_sandbox`: the fake sees `request.signal` abort when the run aborts.
    - `timeout_is_passed_and_reported`: the fake receives `timeout: 120000`; a fake timeout gives an error result naming the timeout.
    - `skills_name_their_script_root`: each loaded skill's instructions start with the script-root line; `work.skillsRoot: "/srv/skills"` changes it.
    - `pdf_skill_imports_resolve_in_the_image` (gated, `PRISM_TEST_WORK_SANDBOX=1`): in the built image, `python3 -c "import pypdf, reportlab, pdfplumber, pypdfium2"` exits 0.
  - Notes (executed 2026-12-09):
    - `sandbox/composition.ts`: `WorkCompositionOptions.exec?: WorkExecOptions` (`maxOutputBytes`, `timeoutMs`; validated positive safe integers, else `WorkSandboxError`), defaults `DEFAULT_WORK_EXEC_MAX_OUTPUT_BYTES` (65,536) and `DEFAULT_WORK_EXEC_TIMEOUT_MS` (120,000), both exported from `./work/sandbox`. One capture helper (`createOutputCapture`, module-internal) keeps the first `maxOutputBytes` bytes of `onData` chunks and counts the rest; the text is decoded with a non-fatal `TextDecoder` (invalid bytes become U+FFFD). `work_exec` passes `signal` (`AbortSignal.any` of the run's signal and a tool-owned deadline), `timeout` and `onData`, and returns `value: { exitCode, truncated }`, the output as one text block and `metadata: { trust: "untrusted_external" }` (the old `untrusted: true` value field is gone). A non-zero exit is a normal result. Beyond the plan text: the tool enforces the timeout itself (its own deadline aborts the signal) because a duck-typed sandbox may ignore `timeout`; an error is reported as `work_exec aborted[: <cause>]` when the run's signal aborted, else `work_exec timed out after <n>ms[: <cause>]` when the deadline fired or the sandbox error reads as a timeout (`timed out` / `timeout`, as the Docker CLI and E2B sandboxes word it).
    - Config `work.maxOutputBytes`, `work.timeoutMs` (schema `integer`, 1 … `MAX_SAFE_INTEGER`) and `work.skillsRoot` (string, `^/`); `index.ts` passes the first two to `createWorkComposition({ exec })` and the third to `loadWorkSkills`.
    - `skills/load.ts`: `LoadWorkSkillsOptions.skillsRoot` (default `DEFAULT_WORK_SKILLS_ROOT` = `/opt/prism-work/skills`, trailing slashes trimmed, relative refused) and exported `workSkillScriptLine(name, skillsRoot?)`. Each skill's instructions start with `Scripts for this skill are in <root>/skills/productivity/<name>/scripts; run them with work_exec, for example { file: "python3", args: ["<that dir>/<name>_read.py", …] }.` The example names a real read script per skill (`docx_read.py`, `xlsx_read.py`, `pptx_read.py`, `pdf_read.py`); a test checks they exist in the vendored tree. Vendored bytes unchanged.
    - `sandbox/Dockerfile`: `pypdf==7.3.1` (BSD-3-Clause), `reportlab==5.1.3` (BSD), `pdfplumber==0.11.11` (MIT), `pypdfium2==5.15.2` (BSD-3-Clause / Apache-2.0), the latest on PyPI on 2026-12-09, with a comment that PyMuPDF (AGPL-3.0) is not installed and the OCR fast path (`extract_pymupdf.py`) is unavailable.
    - Tests: `composition.test.ts` gains a `describe` with the four named cases plus `non_zero_exit_is_a_normal_result`, `invalid_utf8_is_replaced`, `tool_enforces_the_timeout_when_the_sandbox_ignores_it` and `refuses_non_integer_bounds`; `load.test.ts` gains `skills_name_their_script_root` (default root, `/srv/skills/`, relative refused) and `example_scripts_exist_in_the_vendored_tree`; `package.test.ts` gains `work_config_bounds_reach_work_exec_and_skills` (config `maxOutputBytes: 10`, `timeoutMs: 5000`, `skillsRoot: "/srv/skills"` through the package entry). The gated case lives in a new `sandbox/__tests__/pdf-libraries.gated.test.ts`: it always rebuilds `prism-work-sandbox:test` (the other gated files only build when the tag is missing, so a cached pre-Task-6 image would lack the libraries), imports the four libraries as uid 65532, checks `import fitz` fails, and checks the pdf script path the preamble names exists. Run with `PRISM_TEST_WORK_SANDBOX=1 PRISM_TEST_DOCKER_BIN=/usr/bin/podman` (no Docker daemon on this host): 1 pass (158 s, mostly the build). The old `work_exec` returned no content and passed no `signal`/`timeout`/`onData`, so the output, cap, abort and timeout cases cannot pass against it (checked by reading, not by reverting).
    - Baseline diff (`release.mjs gate --update-baseline`, `arnilo__prism-tools.txt`, compared with a pre-run copy): `+ ./work/sandbox DEFAULT_WORK_EXEC_MAX_OUTPUT_BYTES`, `+ ./work/sandbox DEFAULT_WORK_EXEC_TIMEOUT_MS`, `+ ./work/sandbox WorkExecOptions`, `+ ./work/skills DEFAULT_WORK_SKILLS_ROOT`, `+ ./work/skills workSkillScriptLine`; `ToolsWorkConfig.work` gains `maxOutputBytes?`, `timeoutMs?`, `skillsRoot?`; `WorkCompositionOptions` gains `exec?`; `LoadWorkSkillsOptions` gains `skillsRoot?`. No removals.
    - Limits inventory: three rows added by hand (`DEFAULT_WORK_EXEC_MAX_OUTPUT_BYTES`, `DEFAULT_WORK_EXEC_TIMEOUT_MS` policy; `DEFAULT_WORK_SKILLS_ROOT` format, not a limit); `docs/limits.md` got exactly the generator's three rows and counts (checked against an `--emit-docs` copy, then discarded, as in Task 5). No `tools/work` finding.
    - Checks: `bun run typecheck` exit 0; `bun run --filter @arnilo/prism-tools test` green except the load-flaky `hard_deny_decision_budget` and `conversion_does_not_block_the_event_loop` timing tests, which pass alone; work suite 328 pass / 0 fail; `src/__tests__/docs.test.ts` 69 pass; biome clean on the changed files; `host-builder-index.mjs` was stale (api.json) and regenerated, `--check` fresh. Release-gate reds are the pending version bumps and kernel budgets already handed to plan 252. No retired name (the dropped `value.untrusted` field is not an export): no sweep.
    - Docs: README "What it registers" (`work_exec` result, abort/timeout, script-root line, image libraries and PyMuPDF), config table (three keys); CHANGELOG `## [Unreleased]` "Fixed, behavior-changing" bullet.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `work_exec` result shape; three config keys; image contents
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`: tool table (`work_exec` result), config table (`work.maxOutputBytes`, `work.timeoutMs`, `work.skillsRoot`), skills paragraph (script root, PyMuPDF not in the image)
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-tools test`
- `env PRISM_TEST_WORK_SANDBOX=1 bun test --timeout=0 packages/tools/work/src/sandbox/__tests__/` (needs Docker and the built image)
- `bun run --filter @arnilo/prism-agent test`
- `bun scripts/limits-inventory.mjs` (no findings)
- `bun scripts/host-builder-index.mjs --check` (regenerate if the changed types are listed)
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun scripts/retired-names.mjs --generate` and `bun test scripts/retired-names.test.mjs`
- `bun run test`
- `bun scripts/release.mjs gate`

Verification run (2026-12-09, after Task 6, uncommitted tree shared with plans 241–250 and the memory track):

- `bun run build:core` exit 0; `bun run typecheck` exit 0; `bun run --filter @arnilo/prism-agent test` exit 0.
- `bun run --filter @arnilo/prism-tools test`: green except the load-flaky `hard_deny_decision_budget` and `conversion_does_not_block_the_event_loop` timing tests, which pass alone (work suite 328 / 0).
- `PRISM_TEST_WORK_SANDBOX=1 PRISM_TEST_DOCKER_BIN=/usr/bin/podman bun test --timeout=0 packages/tools/work/src/sandbox/__tests__/pdf-libraries.gated.test.ts` 1 pass (no Docker daemon on this host; podman builds the image). The two older gated files were not re-run.
- `bun scripts/limits-inventory.mjs`: no `tools/work` or `tools/openapi` finding; the 48 findings are other plans' rows (memory-system, coding protected paths, e2b, guardrail packs, provider-kit, openai-codex).
- `bun scripts/host-builder-index.mjs --check` fresh (regenerated); `src/__tests__/docs.test.ts` 69 pass.
- `bun scripts/retired-names.mjs --generate` added plan 250 rows (`classifyHost`, `DEFAULT_IDLE_RUN_TTL_MS`); `scripts/retired-names.test.mjs` red on one hit, `validateState` in `packages/extensions/workflows/README.md:68` (plan 249's), none from this plan.
- `bun run test` exit 1: every workspace suite 0 fail; the root suite's reds (limits inventory, biome lint, host surface allow-list, export-count/tarball/non-null budgets, live matrix, package-truth evidence, retired names, host-builder budget and eval criteria) are other plans' uncommitted rows or the version and kernel-budget items handed to plan 252; biome lint is clean on `packages/tools/work` and `packages/tools/openapi`.
- `bun scripts/release.mjs gate` exit 1: pending version bumps and kernel budgets (plan 252); no compat-baseline finding.

## Compromises Made

- Task 2: connector writes are gated on four host services (`work.idempotency`, `work.approval`/`work.drafts`, `work.recipients`), not on kernel approvals; the kernel-approval bridge is plan 274 (Phase 22). Connector write tools still also need agent `ownership`.
- Task 4: with a host-supplied `fetch` (the test seam), the first Graph request is not address-pinned (today's host-fetch behavior); only the redirect hop is resolved and checked.
- Task 5: `<w:p` paragraphs are counted against `maxBlocks + maxCells`, not `maxBlocks`, so tables keep parsing; the verify pass inflates each read part once more (11.9% of parse time on a 500,000-cell sheet, about +66 MiB transient).
- Task 6: `work_exec` returns combined stdout/stderr, first bytes only (the duck-typed sandbox has one `onData` stream); PyMuPDF is not in the image (AGPL), so the pdf skill's OCR fast path is unavailable there; `WORK_SANDBOX_IMAGE` remains a placeholder digest that the host pins.

## Further Actions

- P2 — Retry after a crash between `markDraft("executed")` and `store.complete` returns `ERR_PRISM_WORK_DRAFT_EXECUTED` instead of the stored result (`connectors/tool-helpers.ts` checks draft status before the idempotency store). Candidate for plan 265 or plan 274.
- P3 — Separate stdout and stderr in `work_exec` if host sandboxes gain a second stream; today a script's stderr noise can push its JSON past `maxOutputBytes`.
- P3 — The older gated sandbox tests (`legacy-convert`, `recalc-render`) build `prism-work-sandbox:test` only when the tag is missing, so they can run against a stale image; share one always-build helper with `pdf-libraries.gated.test.ts`.
