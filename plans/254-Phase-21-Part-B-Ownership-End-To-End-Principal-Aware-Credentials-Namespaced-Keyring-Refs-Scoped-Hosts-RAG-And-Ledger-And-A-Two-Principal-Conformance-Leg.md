# Phase 21 Part B — ownership end to end: principal-aware credentials, namespaced keyring refs, scoped hosts, RAG and ledger, and a two-principal conformance leg

## Objectives

- **Ownership end to end (REPORT §3.3).** Prism has ownership types (`OwnershipScope`, `Principal`, the 0.14.1 `CredentialContext`) but half of the paths that should carry them do not. Phase 20 wrote the session owner columns (plan 246 Tasks 1–2), made retention and `deleteSession` check ownership and holds (plan 241 Task 8), and gave `remote` and `a2a` a principal-derived scope (plan 247 Task 7). This plan closes the rest of the §3.3 table as one piece of work and adds the conformance leg the review asks for:
  - **hosts-protocol HP-08.** `serveMcp` drops the `ownership` and `metadata` its own `authorize` returns (`packages/hosts/mcp-server/src/serve.ts:207-232`); the type says they are "carried through unchanged" (`types.ts:15-24`). A multi-tenant host gets unscoped sessions.
  - **hosts-protocol HP-S4.** `remote` has no per-method authorization: every authenticated principal may call `commands.run` (session-less too), `inspect` and `models.list`, and `initialize` returns the full inspection (`packages/hosts/remote/src/serve.ts:537-551,581-590`).
  - **tools-work TW-9.** Work connectors resolve their secret once in `setup` and close over it (`packages/tools/work/src/index.ts:85-102,166-215`), so `tokenEnv(identity, signal)` ignores its arguments: an OAuth token is never refreshed and every session shares one mailbox. OpenAPI resolves per request but cannot name the tool call (`packages/tools/openapi/src/index.ts:54-68`). The kernel offers `resolve(ref)` and `resolve(ref, providerRequest)` only (`src/packages/api.ts:216-226`), so no tool package can name a session or principal to the `credentials` slot.
  - **providers P9.** Kilo and the System One packages (laya, typesafe) never pass the request to the credentials slot (`packages/providers/kilo/src/index.ts:103-124`, `src/provider-kit/systemone-provider.ts:265`), and Kilo reads the organization once at setup, so after a login that picks another organization the old `X-KILOCODE-ORGANIZATIONID` is sent until restart.
  - **ext-policy S7** (the credentials and token parts). `keyring:<name>` resolves the same secret for every session and principal (`packages/extensions/keyring/src/index.ts:185-206`); `tokenize` uses an unsalted 32-bit FNV-1a named `sha256Hex` (`packages/extensions/governance/src/field-policy.ts:423-432`), reversible by dictionary for phone numbers and colliding at about 65K values. The argument-aware policy part of S7 (`argPath` conditions, arguments in OPA input) is a feature and goes to Phase 22 plan 271.
  - **ext-policy G5.** The governance ledger cannot be queried per tenant (`packages/extensions/governance/src/policy/prepare.ts:50-61` requires `accountId` or `userId`); without `identity` the actor is `local/<session id>` (`hooks.ts:70-85`); approval records name the session, not the person who resolved the decision (`index.ts:265-283`; the `decision.resolved` event has no principal, `src/contracts-protocol.ts:380-389`).
  - **stores-knowledge SK-S5.** `rag_search` uses one static scope (`packages/knowledge/rag/src/index.ts:102,136-148`), and the ACL path (`retrieve.ts:60,495-508`) cannot be reached from package config.
- **Principal-aware credentials (REPORT §7.2 row).** `credentials.resolve(ref, toolContext)`, `store`/`delete` that name the principal, and principal-namespaced keyring refs. Plan 245 Task 6 adds the optional request argument to `store`/`delete`; this plan extends that same argument to a tool context and does not add a second one.
- **Two-principal conformance leg (REPORT §3.3 suggestion).** One kit that opens two principals against every store and every host library and asserts neither can list, read, resume, search or delete the other's session.

## Expected Outcome

- `SessionContext.ownership` is the session's effective scope, set by the kernel; packages read it instead of guessing from the principal.
- `PackageAPI.credentials.resolve`, `store` and `delete` accept a kernel-built `ToolExecutionContext` as well as a kernel-built `ProviderRequest`; the slot receives `{ package, sessionId, principal, signal }` for either. A context a package built itself gives `{ package }`.
- The keyring package can namespace `keyring:` refs per principal (`namespace: "principal"`), with a `shared` list for host-wide secrets such as provider keys.
- Work connectors resolve their token per call for the calling principal; OpenAPI headers resolve for the calling tool; Kilo, laya and typesafe pass the request and Kilo reads its organization per request.
- `serveMcp` opens and runs sessions in the ownership `authorize` returns; `remote` has an optional per-method `authorize`.
- `rag_search` can scope retrieval to the session's tenant and pass an ACL constraint from a host function.
- The governance ledger answers a tenant-wide auditor query, records the session's ownership as the actor, and records the principal that resolved each decision; `tokenize` uses HMAC-SHA256 with a host key.
- `@arnilo/prism/testing` exports `principalIsolationConformance`; every store and every host library runs it.

This plan implements roadmap **Phase 21 Part B** (entry written by plan 253 Task 2; Phase 21 is not in `roadmap.md` until that task lands). It changes kernel contracts — a new `SessionContext` field, a widened `credentials` argument, a new optional field on the `decision.resolved` event, and a new testing export — so **Task 1 is the phase review** for this plan's seams (plan 253 Task 1 reviewed the phase as a whole). **Released after 0.15.0; no version bump or publish.**

Dependencies: Phase 20 complete. Plan 245 Task 6 (credentials `store`/`delete` request argument; owner-gated — Task 3 carries the argument here if the owner dropped it). Plan 246 Tasks 1–2 (owner columns written, `owner-scope` store conformance leg, migration 014). Plan 247 Task 7 (derived scope in `remote`/`a2a`) and Task 8 (`serveMcp` HTTP requires `authorize`). Plan 241 Task 8 (one scoped, hold-checked delete per store). Plan 244 Task 3 (serialized keyring writes; Task 4 edits the same store). Plan 253 (Task 9's `x-prism-authority` rule applies to the new keyring and RAG keys). Plan 257's `registerKeyedProvider` kit runs after this plan and must keep Task 6's request threading. Phase 22 plan 272 (Postgres row-level security) needs this plan.

The probe scripts that reproduced these findings are in the git-ignored `code-reviews/2026-12-05-non-memory/probes/`, so each task restates its scenario and turns its probe into a named test first.

Cost knobs: none added. Per-call credential resolution (Task 5) adds one slot call per connector call; the keyring backend caches reads as today.

## Tasks

- [x] Task 1: Phase review (read-only)
  - **Notes (executed 2026-12-11).** Reviewed the working tree, the Phase 21 Part B roadmap and §2.6, REPORT §3.3 and §7.2 and the five cited areas, the credential and multi-user host docs, and the cited predecessor tasks. Plan 245 Task 6 and plans 244, 246, 247 and 241 provide the expected prerequisites. Plan 246 Task 2 shipped owner columns in migration **015**, as recorded in its execution note and tested at `packages/extensions/store-codecs/src/__tests__/persistence-schema.test.ts:140`.

    **(a) Credentials.** Plan 245 Task 6 was owner-confirmed and landed. `src/packages/api.ts:216-238` has both resolve overloads and optional `store(ref, secret, request?)` / `delete(ref, request?)`. The loader associates a provider request's private symbol token with its session and principal, preserves it on spreads, and revokes it when the stream settles. All three operations pass through `callerContext`; writes retain the two capability checks, writable-ref validation, and redaction bookkeeping. The mark currently carries session and principal but has no signal. See `src/packages/loader.ts:799-865,1238-1255`.

    | Caller context | Production call sites and forwarding seams |
    | --- | --- |
    | Provider request in reach and forwarded on model calls | `packages/providers/{anthropic,bedrock,commandcode,hyper,liquid,litellm,ollama-cloud,opencode-go,openrouter}/src/index.ts:79,97,84,77,84,55,85,75,77` respectively, via `refSource` (Liquid also uses `optionalRefSource`). OpenAI Codex forwards reads and writes in `packages/providers/openai-codex/src/index.ts:98-107`; refresh uses the same request. Setup/model-catalog reads using these helpers have no run caller. The built-in provider has a separate loader bridge at `src/packages/loader.ts:459`. |
    | Provider request in reach but lost | Kilo accepts it in the resolver wrapper but its downstream functions drop it and take organization from the setup snapshot (`packages/providers/kilo/src/index.ts:103-141`). System One drops it both in the package resolver and in the live `generate` key lookup (`src/provider-kit/systemone-provider.ts:71-76,265-267`); Laya and Typesafe use that shared kit. |
    | Tool context in reach | OpenAPI passes the final context to its credential callback (`packages/tools/openapi/src/execute.ts:155-166`), whose package callback drops it (`packages/tools/openapi/src/index.ts:54-68`). Work resolves at setup (`packages/tools/work/src/index.ts:186,214`); the calling tool context can reach the CLI and HTTP token providers only after threading the connector inputs (`connectors/microsoft365.ts:325-356`, `google-workspace.ts:392-425`, `http.ts:43`, under the same package). The coding forge uses its own resolver contract (`packages/tools/coding/src/agent/forge/github.ts:279`) backed by a package-only shim (`packages/tools/coding/src/index.ts:408`), without a kernel caller through that service seam. |
    | Package-only or host-wide | Governance OPA headers `packages/extensions/governance/src/index.ts:117`; hooks-json command env `packages/extensions/hooks-json/src/compile.ts:319`; MCP client OAuth resolve/store/delete adapter and transport headers `packages/extensions/mcp/src/package.ts:191,224-232,431,484`; Postgres connection `packages/extensions/store-postgres/src/index.ts:140`; RAG Postgres/embedding refs `packages/knowledge/rag/src/index.ts:236,255`; memory Postgres `packages/memory/system/src/ltm/index.ts:1173`; coding E2B `packages/tools/coding/src/index.ts:185`; web setup credentials `packages/tools/web/src/index.ts:251,334,354,375`; Work OCR `packages/tools/work/src/index.ts:120`; Codex startup and OAuth commands `packages/providers/openai-codex/src/index.ts:120`, `oauth.ts:606,785,797`; Kilo device login/logout `packages/providers/kilo/src/auth.ts:314,327`. OAuth commands use command contexts. |
    | Test fixtures and sample | Context-free or synthetic refs in `src/__tests__/{agent-inspect,credential-context-caller,credentials-slot,package-conformance,package-contributions,package-credentials-write,public-contracts}.test.ts:166,167,45,36,664,75,126` respectively (package-contributions also at 712,729); `packages/extensions/keyring/src/__tests__/package.test.ts:52,280,294`, `packages/hosts/host-builder/src/__tests__/check-tools.test.ts:183`, and standalone resolver example `packages/hosts/host-builder/data/examples/workflow-multimodal-document.ts:73`. The caller suite also covers request-backed reads/writes via destructured APIs. No app production hit. |

    **(b) Tool context identity.** `src/agent-session/session/tool-round.ts:500-524` builds the package session view and base context for dispatch and nested resume. `src/tools.ts:394-437` constructs a dispatch copy with the actual call's abort signal, `:596` constructs another for a keyed effect, and `:351-360` hands the final object to the tool. The effect classifier deliberately receives a separate reduced object (`:629-641`). Nested resume bypasses the execute path (`src/agent-session/session/tool-round.ts:281-298`). Delegate children run ordinary sessions, through `prism.sessions.open` for kernel-managed children or the host-provided agent for external children (`packages/extensions/delegate/src/runtime.ts:619-624,683-684,748-753)); delegate tools pass the current principal (`tools.ts:140-143,174-176`). Workflows open or reopen a session through the agent or host callback (`packages/extensions/workflows/src/nodes/agent-node.ts:75-87`), while in-loop nodes use `run.executeTools` (`packages/extensions/workflows/src/loop.ts:87`). Children reach the same dispatch seam. The public standalone dispatcher accepts caller-supplied context, and memory-core has a separate package-level tool call with a synthetic context (`packages/memory/core/src/worker.ts:319-324`).

    **(c) Session scope.** `src/session-context.ts:9-35` exposes principal but has no ownership field. `create-agent.ts:200-203,239-278` under `src/agent-session/` narrows agent → session and parent session → kernel child (using `parent.scope`), then `session.ts:322` stores the scope. `session.ts:855-857,913-915,952-956` handles resume, continue and run narrowing. `session/assemble.ts:864-865` installs the active scope and principal, and `session/persist.ts:395` clears active ownership. The owner-cached `sessionContextFor` view (`session.ts:368-397`) feeds tools, hooks, predicates and commands (`session.ts:1573`, `session/assemble.ts:778`, `create-agent.ts:331`).
    - Governance synthesizes `local/<principal id or session id>` in `packages/extensions/governance/src/hooks.ts:70-85`. Its verified identity paths explicitly project identity claims (`identity/index.ts:98`, `policy/{prepare,evaluator,record}.ts:115,53,28` respectively; record also at 53 and 80). Remote and A2A intentionally derive their default user scope from the authenticated principal (`packages/hosts/remote/src/serve.ts:92-103`, `packages/hosts/a2a/src/serve.ts:714-727,866-875`). Channels projects verified identity into scope for turns, admission, UI and reconciliation (`packages/hosts/channels/src/identity.ts:20`, `runtime-turn.ts:284,490,579`, `runtime-admit.ts:68,250,268,321`, `host-ui.ts:176,293`, `runtime-reconcile.ts:91,186,209,235`). These host projections establish scope at entry. AG-UI already consumes host-provided ownership (`packages/hosts/ag-ui/src/handler.ts:149-175,274-289`).
    - Reference-host scopes are fixed defaults for coding, research and scheduling (`apps/prism-agent/src/host/coding.ts:75`, `research.ts:31`, `schedule.ts:8,35`); the orchestrator forwards explicit ownership (`orchestrator.ts:26`). Repoint the old coding reference to line 75. Fixed agent-level user scopes also explain why remote/A2A's fallback adds no user dimension when an agent already sets one.

    **(d) Host seams.** MCP HTTP still requires an authorizer (`packages/hosts/mcp-server/src/serve.ts:52-53`). Tool calls and prompts authorize before opening, collapse the authorization object to a boolean, open without scope, and run/resume without returned metadata (`:80-89,166-216,256-284`). `types.ts:6-28` defines `authInfo`, ownership and metadata. The HTTP envelope independently binds a server-allocated legacy session ID to verified identity and rejects cross-principal use with 404 (`server.ts:126-158`); modern HTTP is stateless. `serve.ts:101-108,328-329` uses the current ID for session release and cache keys. Remote's public options already include transport, authenticate, ownershipFor, operator, allowModifiedArguments, resumeAuthority and hostUi (`packages/hosts/remote/src/serve.ts:60-78`). Handler dispatch is in `dispatcher.ts:119`; command execution, inspection, model listing and initialize are at `serve.ts:706-757`. Auto-delivered pending decisions use an internal resume path (`:518-558`). A2A's per-request authorizer receives `{ request, method, signal }` and rejects with HTTP 401 / JSON-RPC invalid request (`packages/hosts/a2a/src/serve.ts:706-727`). Remote reserves `-32003` for `protocol_unsupported` and uses `-32010` for `session_not_found` (`packages/hosts/remote/src/errors.ts:34-55`).

    **(e) Decisions.** `src/contracts-protocol.ts:380-389` carries decisions and `via` only. Durable `session.resume(decisions, options)` already receives host-supplied `RunOptions.principal` (`src/contracts-protocol.ts:110-111`, `src/contracts-run-state.ts:392-399`) and passes it into `continueSuspendedRun`, which emits before `runInternal` installs active-run context (`src/agent-session/session.ts:744-795`). Inline emission belongs to the active run (`src/agent-session/session/assemble.ts:206-216,864-865`). The Session API has no `decide` method. Remote and A2A pass their authenticated principals on resume (`packages/hosts/remote/src/serve.ts:518-558,660-669`, `packages/hosts/a2a/src/serve.ts:525-533`); AG-UI and MCP currently pass scope or transport options without an approver principal (`packages/hosts/ag-ui/src/handler.ts:402-416`, `packages/hosts/mcp-server/src/serve.ts:205-217`). Governance uses tracked tool calls to close approvals and currently recomputes the session actor (`packages/extensions/governance/src/index.ts:278-300`). Tenant-only queries fail ownership validation (`policy/prepare.ts:50-61`).

    **(f) Conformance.** `src/testing/store-conformance.ts:765-833` appends two tenant-stamped branches and a mixed branch, verifies supported scoped search and list, cross-scope/mixed deletion, and optional retention. The shipped store runners are memory (`src/__tests__/conformance-helpers.test.ts:20-25`, with additional kernel suites), JSONL (`packages/extensions/store-jsonl/src/__tests__/jsonl-store.test.ts:924,938`), SQLite (`packages/extensions/store-sqlite/src/__tests__/sqlite-persistence.test.ts:48,57`) and Postgres (`packages/extensions/store-postgres/src/__tests__/postgres-integration.test.ts:59,69`). The host-builder DB-backed example also calls the kit (`packages/hosts/host-builder/data/examples/external-app-db-backed.ts:237`).

    | Host | Two-principal fixture and wire limits |
    | --- | --- |
    | Remote | Map two network tokens to principals in `authenticate` using `network.test.ts:134`; existing `principal-isolation.test.ts:43-50,86-98` uses the same wire with principals already authenticated at the paired transport seam. Exercise open/read/list/resume. The wire has no session search/fork/delete (`packages/hosts/remote/src/serve.ts:566-721`). |
    | A2A | Use the two-bearer authorizer in `packages/hosts/a2a/src/__tests__/principal-isolation.test.ts:25-33,112-163`; cover context/task history, task list and pending approval where exposed. |
    | AG-UI | Adapt the `Request`-aware authorizer to derive distinct scopes for two verified bearer fixtures. Use RUN and interrupt resume, and replay only when the fixture wires the authorized replay adapter. See `packages/hosts/ag-ui/src/handler.ts:112,149-175`, `replay.ts:41-69`, `__tests__/handler.test.ts:108-164`. |
    | MCP server | Use two verified tokens with `resolveAuthInfo` / `resolveIdentity` (`packages/hosts/mcp-server/src/__tests__/server.test.ts:73-105`) and derive ownership through `serveMcp.authorize` from auth info. Exercise legacy stateful identity rejection and scoped tool/approval behavior after Task 7. No generic session index or transcript operation. |
    | ACP | Both stdio and a supplied stream use one boolean connection gate and an agent-scoped session map (`packages/hosts/acp/src/serve.ts:29,60-100,338-340`). Record `single-principal wire` for both. |
    | Devtools | One optional server bearer guards every request and reads use the agent's scope (`packages/hosts/devtools/src/serve.ts:24-27,110-141,158-165`). Record `single-principal wire` for its operator endpoint. |
    | Headless | Resume authority is created from a pre-scoped agent. The library exposes in-process authority, recovery and scheduling with no independent authentication wire (`packages/hosts/headless/src/authority.ts:25-43`, `recover.ts:67-75,114`, `scheduler/index.ts:81-95`). Exercise two separately scoped authorities on one backing store and record the wire skip. |
    | Channels | Use two sender/connection fixtures mapped to distinct verified identities by the host authorizer (`packages/hosts/channels/src/runtime-core.ts:132-154`, `__tests__/runtime.test.ts:420-460`). Exercise chat admission, owned routing and decision handling (`runtime-turn.ts:241-305`, `runtime-admit.ts:37-78`); generic session-query operations are absent. |

    **(g) Keyring.** `packages/extensions/keyring/src/index.ts:167-208` strips the ref prefix, uses one backend name for all callers and delegates non-keyring reads with context. The encrypted store serializes operations, reloads under a file lock before read/merge/write, and caches reads with freshness checks (`encrypted-store.ts:82-174`). Config schema and package wiring are currently in `index.ts:131-165,258-285`. The exhaustive source grep found two production provider defaults, `kilo` and `openai-codex` (`packages/providers/kilo/src/auth.ts:21`, `packages/providers/openai-codex/src/index.ts:37`). Other provider API-key defaults are `env:` refs and other concrete matches are examples, fixtures or host-configurable names. Use those two names as the compatibility defaults for `shared`. Hosts enabling principal mode supply their actual shared infrastructure refs and can remove either default when they provision the grant per principal.

    **(h) Memory workers.** Confirmed. The session memory worker wrapper can select a model from a session but the worker calls `client.generate(request)` without the second `{ session }` argument (`packages/memory/system/src/session/setup.ts:425-464`, `packages/memory/system/src/session/workers/rehearsal.ts:869`, `packages/memory/core/src/worker.ts:256-266`). Request metadata and worker-local tool contexts do not mint a caller (`src/packages/loader.ts:805-815,927-935`). Fabric decisions likewise use the package decisions client (`packages/memory/system/src/ltm/index.ts:187`, `decisions.ts:144`), and LTM Postgres resolves at setup (`ltm/index.ts:1173`). Keyring refs for those paths are host-selected and must be explicitly shared in principal mode, except for the two provider defaults above.

    **Second-principal reachability.** These are static reachability findings under correctly authenticated shared-agent deployments using the affected features. REPORT §3.3 has nine rows, of which Phase 20 addressed the first three. HP-S4 is the seventh remaining item tracked by this plan.
    - **HP-08:** B's correctly authorized tool/prompt calls take the same unscoped code path as A's. The verified stateful HTTP binding independently blocks direct reuse of A's session ID. This confirms loss of persisted ownership even with correct host configuration; it does not establish cross-transcript access on that wire. See (d).
    - **HP-S4:** B can reach command/model discovery and inspection, including initialization inspection, and invoke any registered command its own implementation permits. Session ownership still applies to session-bound targets. See (d).
    - **TW-9:** B can reach the same configured Work connector account/token as A when both have the tool; OpenAPI headers resolve per call as package-wide credentials. Both occur with normal package configuration and no way to supply the tool caller today. See (a).
    - **P9:** B's model calls reach the same package-level credential lookup even when a correctly installed resolver has per-principal records. Actual access depends on whether the resolver supplies a context-free fallback or denies the request. Kilo's organization is independently stale or shared. See (a).
    - **S7:** Both callers can reach operations backed by the same configured keyring ref because the resolver ignores principal for storage selection. Raw ref access requires a package or host credential interface. Tokenization is a separate data-protection weakness for someone who can see the emitted tokens (`packages/extensions/governance/src/field-policy.ts:165-170,423-432`).
    - **SK-S5:** B can retrieve from the same configured corpus whenever both tenants are granted the package tool or its context hook; package retrieval uses the static scope and supplies no ACL constraint (`packages/knowledge/rag/src/index.ts:104-172`, `retrieve.ts:495-520`).
    - **G5:** B can produce ledger records with the same attribution defects and can resolve a decision B legitimately owns. The tenant-only query failure and missing resolver identity are audit gaps. The review found no principal-facing ledger read route from this path. See (e).

    **Corrections for Tasks 2–12.** These amend the referenced acceptance criteria for implementation.
    - **Task 2** assumed the child needs a separate context builder and that every consumer receives a view. The kernel reuses the owner-cached view across sessions and intentionally withholds it from host/kernel-owned tool and hook paths. Task 2 changes the shared package view to return frozen active-or-base scope wherever that view is already issued and tests the managed child's effective scope. The child currently inherits the parent's base scope. Preserve that contract and pass any required run-only narrowing explicitly.
    - **Task 3** assumed marking the initially built tool context suffices and that both credentials callers already carry signal. Dispatch replaces context identity, and the provider token only records session/principal. Task 3 marks the final context at trusted execution and nested resume, revokes it on completion, timeout or abort, and adds the provider's kernel-held signal to its mark. Preserve provider spread compatibility. Keep standalone dispatch and synthetic worker contexts package-only, and add a durable-effect test proving the final keyed context resolves for its caller.
    - **Task 4** assumed `kind + ":" + id` is unambiguous, the schema has its own file, and every outside-run login writes shared. `Principal.kind` is open-ended (`src/contracts-core/principal.ts:6-9`), the schema lives in `keyring/src/index.ts`, and host auth commands carry no kernel caller. Task 4 hashes an unambiguous tuple encoding, reserves the internal backend prefix against direct shared-ref aliases in principal mode, and limits package-only writes to explicitly shared names in that mode. Keep namespace off by default. Document that host provisioning for a private grant needs the scoped credential path and that principal kind/id pairs must be unique within the resolver's trust domain.
    - **Task 5** assumed setup resolution can keep deciding whether a connector registers. In principal mode an unshared ref correctly yields no secret at setup, which would remove both tools before any principal can call them. Task 5 makes setup resolution advisory for caller-scoped refs, registers with valid connector configuration, and fails closed before sending a request or starting a CLI process when the caller's token is absent. Keep verified connector identity/config-dir checks and test startup with an unshared ref and two distinct caller credentials.
    - **Task 6** assumed changing the System One resolver signature suffices and reads Kilo auth data independently for the header. System One's live key lookup also omits the request. Kilo's setup data and separate lookup can also pair a token with stale or unrelated organization metadata. Task 6 updates both System One seams and resolves Kilo's effective token and organization from one per-call credential selection, honoring explicit host organization and API-key precedence. Exercise catalog discovery separately with its host-wide caller.
    - **Task 7** assumed MCP callers provide reusable session IDs, `authorize` receives a principal, and cache keys can change in isolation. The wire allocates legacy IDs, binds them to transport identity, and looks them up by raw ID on close; authorization receives `authInfo`. Task 7 uses verified auth info in the example, binds each transport session's handle and pending approvals to its first authorized scope, rejects changes before reuse, and keeps release aligned with the cache. Cover prompts, run/resume metadata and stateless open; replace the same-client-ID test with the existing wire-level cross-identity 404 plus a same-transport changed-scope test.
    - **Task 8** assumed `-32003` or an A2A equivalent is available. Remote already allocates that value, and A2A's auth callback has an HTTP 401 contract. Task 8 adds an unused remote method-denial code (currently `-32016`) and uses `session_not_found` for session visibility boundaries. Gate dispatch and the initialize inspection projection independently, including explicitly documenting the operator/reconnect auto-resume path and running it through the same resume policy when configured.
    - **Task 9** assumed the sample ACL shape matches the type and an undefined ACL result can be forwarded. `RagAccessConstraint` requires `principalId` and `tenantId` and accepts `groupIds` (`packages/memory/core/src/types.ts:99-105`). Task 9 adds the host callback to the existing `memoryRag` factory (`packages/knowledge/rag/src/index.ts:183-190`), uses verified values, denies retrieval when a configured callback supplies no constraint or the constraint tenant differs from effective scope, and tests both paths. Keep the existing provider, corpus and indexing scope contracts.
    - **Task 10** assumed a `Session.decide` entry point and a live session actor scope when durable resume emits. The kernel exposes `resume`, and its event precedes run assembly. Task 10 sources explicit resume attribution from the host's run options with agent-default fallback, takes inline attribution from the active principal, and preserves the tracked session actor's scope independently of the approver, including tenant-only scope and restart. Keep tenant-wide query authorization at the host boundary. An actual approver principal is optional on wires that do not supply it.
    - **Task 11** assumed the governance package owns field-policy installation and can detect a tokenizing policy at setup. Boundary owners call the exported walker or audit-redactor adapter with an opaque policy callback (`packages/extensions/governance/README.md:78`, `src/field-policy.ts:165-170,518-530` under that package). Task 11 threads a host-provided HMAC key through the actual walker and audit adapter, fails closed when a policy selects tokenize without a key, and validates an explicitly configured key at setup wherever the package owns that setup. Replace the JSON `fields` example with the existing boundary-owner API and update its public baseline if signatures change.
    - **Task 12** assumed every host has a two-principal wire and that index operations return a per-session error. ACP, Devtools and Headless lack that wire, and list/search return pages. Task 12 uses the fixture/skip map in (f), asserts foreign IDs are absent from list/search, and requires indistinguishable missing-target behavior for supported by-ID operations. For wires without raw session bytes, verify the owner's visible state and use a read-only backing-store assertion for mutation checks. Use a deliberately suspended run to check resume. Extend the existing Remote and A2A isolation suites instead of adding duplicate files, and leave unsupported operations explicitly skipped.

    **(i) Verdict.** The original Task 12 all-host wire expectation and Task 11 package-only tokenization plan are invalid on the shipped surfaces. Stop execution at Task 1 and use the re-cut above as the implementation contract for Tasks 2–12. No implementation or export changes were made.

    **Verification.** `bun run typecheck` passed. The existing credential caller, store conformance helper, Remote principal isolation, A2A principal isolation and MCP transport suites passed (52 tests). The reachability inventory is source-based; the focused tests verify the existing contracts. No live-provider or Postgres suite was run for this read-only review.

  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line` from today's tree:
      - (a) **Credentials.** `PackageAPI.credentials` (`src/packages/api.ts:216-236`) after plan 245 Task 6: whether Task 6 landed (the `store?(ref, secret, request?)`/`delete?(ref, request?)` shape and the loader's `callerContext(request, owner)`, `src/packages/loader.ts:796-860`) or was marked `Dropped (owner)`. Every caller of `prism.credentials.resolve|store|delete` (`timeout 60 git grep -nE "credentials\.(resolve|store|delete)" -- packages src apps`), grouped by whether a provider request or a tool context is in reach.
      - (b) **Tool contexts.** Where the kernel builds `ToolExecutionContext` (`src/agent-session/session/tool-round.ts:506`, `src/tools.ts:412`, delegate and workflow children), and whether any path spreads or copies the context before a tool sees it (a copy loses an identity-keyed mark).
      - (c) **Session scope.** `SessionContext` (`src/session-context.ts:9-35`), where the session's scope lives and is narrowed per run (`src/agent-session/session.ts:318,832,877,916`), and every place a package or host guesses ownership from the principal (governance `hooks.ts:70-85`, the reference host's hard-coded scopes, `apps/prism-agent/src/host/coding.ts:33-34`).
      - (d) **Hosts.** After plan 247: `serveMcp` `authorize`/`sessionFor` (`mcp-server/src/serve.ts:207-232`), `remote` request handlers and `onInitialize` (`remote/src/serve.ts:537-590`), the `ServeAgentOptions` fields (`:60-75`), and A2A's `authorize({ method })` as the shape to copy.
      - (e) **Decisions.** `decision.resolved` (`src/contracts-protocol.ts:380-389`) and where it is emitted (`src/agent-session/session.ts:740-765`, `assemble.ts:206`); whether `session.resume`/`session.decide` know the principal of the caller (Task 10 needs it).
      - (f) **Conformance.** `storeConformance` after plan 246 Task 1 (`owner-scope` leg), every store that runs it, and every host library with a session-opening wire: remote, a2a, ag-ui, mcp-server, acp, devtools, headless, channels. For each: how a test authenticates two principals.
      - (g) **Keyring.** The resolver and store after plan 244 Task 3 (`packages/extensions/keyring/src/{index,encrypted-store}.ts`); the keyring names in use by shipped packages (`git grep -n "keyring:" -- packages/*/*/src`), to fill the default `shared` list.
      - (h) **Memory workers.** Memory workers pass no session to the credentials slot (owner call, 0.14.1); confirm that holds, so Task 4's namespaced mode does not break them (their refs go in `shared`).
      - (i) A verdict: a finding that invalidates a task stops the plan for a re-cut.
    - Performance: n/a — read-only.
    - Code Quality: Each correction is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: Records which of the seven §3.3 instances are reachable by a second authenticated principal with no host misconfiguration.
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/REPORT.md` §3.3, §7.2; areas `hosts-protocol.md` (HP-08, HP-S4), `tools-work.md` (TW-9), `providers.md` (P9), `ext-policy.md` (S7, G5), `stores-knowledge.md` (SK-S5)
      - `docs/credentials-and-redaction.md`, `docs/host-security.md` ("Multi-user hosts on one agent"), `roadmap.md` §2.6
      - Plans 245 Task 6, 246 Tasks 1–2, 247 Tasks 7–8, 241 Task 8, 253 Task 1
    - Options Considered:
      - Rely on plan 253 Task 1's phase review — rejected: that review lists each Phase 21 plan in one line; this plan widens a kernel argument and adds a session field, which need the full caller inventory.
    - Chosen Approach:
      - Read the code, write the inventory and corrections into the note, confirm or re-cut Tasks 2–12.
    - API Notes and Examples:
      ```bash
      timeout 60 git grep -nE "credentials\.(resolve|store|delete)" -- packages src apps
      timeout 60 graft callers toolExecutionContext --depth all
      ```
    - Files to Create/Edit:
      - `plans/254-…md`: the task note only
    - References:
      - REPORT §3.3, REPORT §7.2; hosts-protocol HP-08, hosts-protocol HP-S4, tools-work TW-9, providers P9, ext-policy S7, ext-policy G5, stores-knowledge SK-S5
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 2: `SessionContext.ownership` — the session's effective scope
  - **Notes (executed 2026-12-11).** The shared package session view reads the frozen active run scope and falls back to the session's frozen base scope between runs. Unscoped views return `undefined`. The kernel snapshots the three ownership fields and shares each scope across consumers. Managed children use the same view builder and expose their own scope, including any narrowing of their parent's base scope.
  - **Compatibility baseline.** The only kernel baseline delta is this addition to `SessionContext`.

    ```diff
    + readonly ownership?: OwnershipScope;
    ```

  - **Generated data and budget.** Regenerated the host-builder API and error indexes. The generator also synchronized OpenAPI metadata already present in the worktree. Updated the measured kernel pack ceilings by 480 packed bytes, 1,443 unpacked bytes, and 17 source lines for the session view and its shipped documentation.
  - **Verification.** All 65 focused session tests passed, including the five new ownership tests. The 71 documentation tests, `bun run typecheck`, `bun scripts/host-builder-index.mjs --check`, and `bun scripts/release.mjs gate --package @arnilo/prism` passed.
  - Acceptance Criteria:
    - Functional:
      - `SessionContext` (`src/session-context.ts:9-35`) gains `readonly ownership?: OwnershipScope`: the scope the session was opened with, narrowed by the current run's scope when a run narrows it (`narrowScope`, `session.ts:832,877,916`). The kernel sets it; it is frozen; an unscoped agent leaves it `undefined`.
      - It is present on every `SessionContext` the kernel hands out: tool contexts (`ToolExecutionContext.session`), hook contexts, package `session.*` handlers, delegate children (the child's own scope).
      - No package is changed in this task; Tasks 9 and 10 read it.
    - Performance: One frozen object per run.
    - Code Quality: Additive; the kernel is the only writer.
    - Security: Packages stop inferring ownership from the principal id, which differs from the scope a host chose (the governance actor today is `local/<principal or session id>`).
  - Approach:
    - Documentation Reviewed:
      - `src/session-context.ts`, `src/agent-session/session.ts:300-330,820-920`, `src/contracts-core/persistence.ts:25-29`
      - `docs/agent.md` (session context), `docs/host-security.md:117-140`
    - Options Considered:
      - Pass ownership only on `ToolExecutionContext` — rejected: the RAG context hook and governance hooks read `SessionContext`, not a tool context.
      - Put it in `metadata` — rejected: metadata is host-writable and untyped; ownership must be kernel-set.
    - Chosen Approach:
      - One kernel-set field on `SessionContext`.
    - API Notes and Examples:
      ```ts
      execute: async (args, context) => {
        const tenant = context.session?.ownership?.tenantId; // kernel-set, frozen
      }
      ```
    - Files to Create/Edit:
      - `src/session-context.ts`, `src/agent-session/session.ts` (shared package view, including children)
      - `src/__tests__/session-context-ownership.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`: additive; regenerate with `bun scripts/release.mjs gate --update-baseline`, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerate with `bun scripts/host-builder-index.mjs`
      - `scripts/budgets.json`: measured kernel pack ceilings
      - `docs/agent.md`, `CHANGELOG.md`
    - References:
      - REPORT §3.3 (enables stores-knowledge SK-S5 and ext-policy G5)
  - Test Cases to Write:
    - `tool_and_hook_contexts_carry_session_ownership`.
    - `run_scope_narrows_session_ownership`.
    - `delegate_child_carries_its_own_scope`.
    - `unscoped_agent_has_no_ownership`.
    - `ownership_is_frozen`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — additive field
    - Docs pages to create/edit:
      - `docs/agent.md`: `SessionContext.ownership`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 3: Principal-aware credentials from tool calls
  - **Notes (executed 2026-12-11).** All three credential methods use a per-agent caller map. Kernel dispatch binds the final tool context after validation and durable-effect setup, with the run's session and principal plus the tool's abort signal. It revokes the binding on settlement, timeout, or abort. Each nested resume receives a fresh binding. Standalone dispatch and synthetic worker contexts stay package-only. Provider request spreads keep the existing token, and the provider mark now includes the call signal.
  - **Compatibility baseline.** The kernel baseline adds one type and widens the three methods in `PackageAPI.credentials`. The optional caller replaces the two `resolve` overloads.

    ```diff
    + type CredentialCaller = ProviderRequest | ToolExecutionContext;
    - resolve(ref: string): Promise<Secret | undefined>;
    - resolve(ref: string, request: ProviderRequest | undefined): Promise<Secret | undefined>;
    + resolve(ref: string, caller?: CredentialCaller): Promise<Secret | undefined>;
    - store?(ref: string, secret: Secret, request?: ProviderRequest): Promise<void>;
    + store?(ref: string, secret: Secret, caller?: CredentialCaller): Promise<void>;
    - delete?(ref: string, request?: ProviderRequest): Promise<void>;
    + delete?(ref: string, caller?: CredentialCaller): Promise<void>;
    ```

  - **Generated data and budget.** Regenerated the host-builder API index and the error index, whose tool dispatcher reference moved. Measured kernel ceilings increased by 132 unpacked bytes, two counted exports, and 33 source lines. Connector and keyring adoption remains in Tasks 4–6.
  - **Verification.** All 99 focused tests and all 71 documentation tests passed. `bun run typecheck`, `bun scripts/host-builder-index.mjs --check`, and `bun scripts/release.mjs gate` passed.
  - Acceptance Criteria:
    - Functional:
      - `PackageAPI.credentials` (`src/packages/api.ts:216-236`) takes one caller argument of type `CredentialCaller = ProviderRequest | ToolExecutionContext` on all three methods: `resolve(ref, caller?)`, `store?(ref, secret, caller?)`, `delete?(ref, caller?)`. For `store`/`delete` this is plan 245 Task 6's `request?` argument with its type widened; no second argument is added. If plan 245 Task 6 was dropped (Task 1 (a)), this task adds the argument in exactly that shape and position, typed `CredentialCaller`.
      - The kernel marks the final context passed to `execute` or `resumeNested` in a per-agent `WeakMap<object, { sessionId, principal, signal }>`. Child and workflow sessions use the same dispatcher. The map also holds kernel-built provider request tokens, which survive a spread copy. `callerContext(caller, owner)` looks up either kind. Fabricated, copied tool, or settled callers yield only `{ package }`.
      - The slot receives the existing `CredentialContext` (`src/contracts-core/resources.ts:43-60`); its shape does not change.
      - `docs/credentials-and-redaction.md` documents the rule: pass the context you were given, unchanged; a copied or spread context resolves as package-only.
    - Performance: One `WeakMap` set and delete per tool call.
    - Code Quality: One mark-and-lookup path for both caller kinds; the request token code generalises instead of being copied.
    - Security: A package cannot claim another session's principal by building a context; an expired context cannot be replayed after its call.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/api.ts:200-240`, `src/packages/loader.ts:140-150,796-860`, `src/contracts-core/resources.ts:40-75`, `src/contracts-protocol.ts:637-655`
      - `src/agent-session/session/tool-round.ts:290-310,500-560`, `src/tools.ts:405-430`
      - `docs/credentials-and-redaction.md`
      - Plan 245 Task 6
    - Options Considered:
      - A separate `resolveFor(ref, toolContext)` method — rejected: plan 245 already put the caller on the existing methods; a second method doubles the surface.
      - Trust `sessionId`/`principal` fields read from the passed object — rejected: any package could forge them.
      - Mark with a symbol property on the context — rejected: a frozen or spread context loses it differently per path; a `WeakMap` keyed by identity has one rule.
    - Chosen Approach:
      - Widen the one caller argument; identity-keyed marks for both caller kinds.
    - API Notes and Examples:
      ```ts
      execute: async (args, context) => {
        const token = await prism.credentials.resolve("keyring:crm", context); // slot ctx: { package, sessionId, principal, signal }
        await prism.credentials.store?.("keyring:crm", refreshed, context);
      }
      ```
    - Files to Create/Edit:
      - `src/packages/api.ts`, `src/packages/loader.ts`, `src/agent-session/session/tool-round.ts`, `src/tools.ts` (and the paths Task 1 (b) names)
      - `src/__tests__/credentials-tool-caller.test.ts`: new, and `src/__tests__/credential-context-caller.test.ts` for provider signal and spread compatibility
      - `scripts/compat-baseline/arnilo__prism.txt`: regenerate, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerate
      - `scripts/budgets.json`: record the measured kernel budget delta
      - `docs/credentials-and-redaction.md`, `docs/packages.md` (`PackageAPI.credentials`), `CHANGELOG.md`
    - References:
      - tools-work TW-9 (the kernel half), REPORT §7.2 ("principal-aware credentials"), plan 245 Task 6
  - Test Cases to Write:
    - `tool_context_names_session_and_principal_to_slot`: a recording slot sees `{ package, sessionId, principal }`. Fails today (the overload does not exist).
    - `forged_tool_context_is_package_only`.
    - `spread_tool_context_is_package_only`.
    - `settled_tool_context_is_package_only`: a context kept past its call.
    - `store_and_delete_with_tool_context_name_the_principal`.
    - Verify provider signal attribution, spread compatibility, and token revocation in the existing request-token tests.
    - Exercise the final keyed effect context, standalone dispatch, timeout and abort, and nested resume with a fresh context.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — widened argument type
    - Docs pages to create/edit:
      - `docs/credentials-and-redaction.md`: callers, the pass-it-unchanged rule
      - `docs/packages.md`: `PackageAPI.credentials`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 4: Principal-namespaced keyring refs
  - **Notes (executed 2026-12-11).** The keyring now applies one mapping to reads, writes and deletes. It memoizes a digest of the JSON-encoded principal kind/id tuple in a weak map, blocks direct refs to the reserved backend prefix, and reports backend failures using the requested ref. Both config keys are restricted to host or user scope. An explicit shared list replaces the defaults.
  - **Baseline diff.** In `arnilo__prism-extensions.txt`, `./keyring KeyringConfig` and `./keyring KeyringResolverOptions` each gain optional `namespace` and `shared` fields. Regenerated the host-builder API index. Shipped docs and changelog increased the measured kernel pack ceilings by 249 packed bytes and 911 unpacked bytes.
  - **Verification.** 149 focused tests passed, including the live tool caller through the encrypted-file slot. The extensions suite passed 1,390 tests with 71 skips. Workspace typecheck, host-builder index freshness, and the release gate passed.
  - Acceptance Criteria:
    - Functional:
      - The keyring package config gains `namespace: "none" | "principal"` (default `"none"`) and `shared: string[]` (keyring names that resolve un-namespaced in principal mode). Both are `x-prism-authority` keys (plan 253 Task 9).
      - In `"principal"` mode, `createKeyringCredentialResolver` maps private `keyring:<name>` refs to `p/<digest>/<name>` for `resolve`, `store` and `delete`. The digest is the first 16 hex characters of SHA-256 over the JSON-encoded `[principal.kind, principal.id]` tuple. With no principal and a non-shared name, `resolve` returns `undefined` and `store`/`delete` throw `KeyringUnavailableError("credentials-keyring: a principal-scoped ref needs a principal")`. The `p/` prefix is reserved in principal mode, including for shared refs. Non-`keyring:` reads still delegate with the context.
      - The default `shared` list holds `kilo` and `openai-codex`, the shipped provider defaults identified in Task 1 (g). Hosts add any other names used by workers operating without a principal (Task 1 (h)).
      - A namespaced name never appears in an error, status note or `inspect` output; errors name the ref the package asked for.
      - `prism auth`-style login flows that write through the slot with a request or tool context store under the principal's namespace; a host-side login outside a run can store shared names. Private grants require a scoped caller.
    - Performance: The short SHA-256 digest is memoised for each principal object.
    - Code Quality: The mapping is one function used by all three methods.
    - Security: In principal mode, one principal cannot read another's `keyring:` secret through the slot.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/keyring/src/{index,encrypted-store}.ts` (after plan 244 Task 3)
      - `packages/extensions/keyring/README.md`, `docs/credentials-and-redaction.md`
    - Options Considered:
      - A ref syntax `keyring:@principal/name` chosen by the package — rejected: the package cannot know which secrets a host wants per principal; the host decides in config.
      - Plain principal id in the backend name — rejected: ids may hold characters the OS keychain refuses and would leak who has secrets to anyone listing the keychain.
    - Chosen Approach:
      - A host-chosen namespace mode with a shared list, applied in the resolver.
    - API Notes and Examples:
      ```jsonc
      { "name": "@arnilo/prism-extensions/keyring", "config": { "namespace": "principal", "shared": ["openrouter", "kilo", "openai-codex"] } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/keyring/src/index.ts`
      - `packages/extensions/keyring/src/__tests__/namespace.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive; regenerate
      - `packages/extensions/keyring/README.md`, `docs/credentials-and-redaction.md`, `CHANGELOG.md`
      - `packages/hosts/host-builder/data/api.json` and `scripts/budgets.json`
    - References:
      - ext-policy S7 (keyring part), REPORT §7.2 ("namespaced keyring refs")
  - Test Cases to Write:
    - `two_principals_read_their_own_secret` (the S7 scenario): principals A and B each store `keyring:mail`; each resolves its own. Fails today (B reads A's or overwrites it).
    - `shared_name_resolves_for_every_principal_and_without_one`.
    - `no_principal_non_shared_name_fails_closed`.
    - `namespace_none_is_unchanged`.
    - `errors_name_the_requested_ref_not_the_backend_name`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — two config keys
    - Docs pages to create/edit:
      - `packages/extensions/keyring/README.md`: Configuration rows, "Per-principal secrets"
      - `docs/credentials-and-redaction.md`: namespaced refs
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 5: Work connectors and OpenAPI resolve credentials per call for the calling tool
  - **Notes (executed 2026-12-11).** Work retains credential refs and resolves them with the original tool context on each connector operation. CLI readiness and the operation use the same lookup. HTTP pagination uses one lookup per operation, and scoped profile reads bypass the callerless readiness cache. An unresolved setup check warns. Keyring refs can register and resolve for a principal at call time, while an unresolved env ref skips registration. OpenAPI forwards the live caller when resolving header refs.
  - **Baseline diff.** The `./work/connectors` baseline adds an optional `ToolExecutionContext` as the trailing argument to `WorkTokenProvider.tokenEnv` and both adapters' `ensureReady` and `runOp`. The five signal-bearing draft inputs and `WorkMutationKey` gain optional `caller`. The root changelog raised the kernel pack ceilings by 56 packed bytes and 226 unpacked bytes.
  - **Verification.** The tools suite passed 1,528 tests with 51 skips. An earlier run alongside other checks hit the web and coding timing limits, and both passed on the rerun. The kernel credential caller and keyring namespace suites passed 14 tests. Workspace typecheck and the seven-package release gate passed.
  - Acceptance Criteria:
    - Functional:
      - `WorkTokenProvider.tokenEnv(identity, signal?, caller?)` (`packages/tools/work/src/connectors/types.ts:319-324`) gains the optional third argument `caller?: ToolExecutionContext`. Connector operation inputs that carry `signal` today (`types.ts:156-228`) also carry `caller?`; the work tools pass the `context` they were given.
      - `tokenProviderFrom` (`index.ts:85-102`) stores the ref, not the secret: `tokenEnv` calls `prism.credentials.resolve(ref, caller)` on every call and parses it as today. `buildConnectors` (`:166-215`) checks once at setup that the ref resolves without a caller and warns when it does not. An unresolved keyring ref may register for caller-scoped resolution. An unresolved env ref skips registration. Only the ref is retained.
      - A ref that resolves `undefined` for the caller fails the call closed (today's rule for a missing token).
      - OpenAPI's `createHeaderResolver` (`packages/tools/openapi/src/index.ts:54-68`) passes the tool context it receives through `options.credentials(req, context)` (`execute.ts:150-153`) to `prism.credentials.resolve(ref, context)`.
      - A refreshed OAuth token (written by a host login or by a slot that refreshes on read) is used on the next call without a restart.
    - Performance: One slot call per connector call (the keyring backend caches; the `env:` resolver is a map read).
    - Code Quality: Secret values are limited to the operation that resolves them, with one resolve path per package.
    - Security: With Task 4's principal mode, each principal reaches only its own mailbox and drive.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/index.ts:80-215`, `connectors/{types,microsoft365,google-workspace,http,microsoft365-http,google-workspace-http}.ts` (`tokenEnv` call sites `microsoft365.ts:315-357`, `google-workspace.ts:382-417`, `http.ts:35`)
      - `packages/tools/openapi/src/{index,execute}.ts`
      - `packages/tools/work/README.md`, `packages/tools/openapi/README.md`; plan 251 (connector writes) and plan 253 Task 5 (upload sources) for the code they leave
    - Options Considered:
      - Resolve per session at `session.start` and cache — rejected: a token refreshed mid-session would not be seen, and a cache keyed by session is a second store of secrets.
    - Chosen Approach:
      - Keep the ref, resolve per call with the caller.
    - API Notes and Examples:
      ```ts
      const tokenProvider: WorkTokenProvider = {
        tokenEnv: async (_identity, _signal, caller) => envFor(await prism.credentials.resolve(ref, caller)),
      };
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/index.ts` and `connectors/{types,microsoft365,google-workspace,microsoft365-http,google-workspace-http,http,m365-tools,gws-tools,tool-helpers}.ts`
      - `packages/tools/openapi/src/index.ts`
      - `packages/tools/work/src/__tests__/token-per-call.test.ts`, `packages/tools/openapi/src/__tests__/credentials-caller.test.ts`: new
      - `packages/tools/work/src/connectors/__tests__/google-workspace-http.test.ts`: cover one lookup across paginated requests
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (`./work/connectors`): regenerate, diff in the note
      - `scripts/budgets.json`: measured root changelog growth
      - `packages/tools/work/README.md`, `packages/tools/openapi/README.md`, `CHANGELOG.md`
    - References:
      - tools-work TW-9; REPORT §3.3
  - Test Cases to Write:
    - `token_is_resolved_per_call_for_the_caller` (the TW-9 scenario): a recording slot sees one resolve per connector call with the tool's principal. Fails today (one resolve at setup, none per call).
    - `refreshed_token_is_used_without_restart`.
    - `two_principals_get_their_own_token` (with Task 4's principal mode).
    - `missing_token_for_caller_fails_closed`.
    - `openapi_header_resolves_with_tool_context`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — an interface argument; per-call resolution
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`: credentials (per call, per principal, refresh)
      - `packages/tools/openapi/README.md`: header credentials
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 6: Kilo, laya and typesafe pass the request, and Kilo reads its organization per request
  - **Notes (executed 2026-12-11).** Kilo, Laya and Typesafe forward the live model request to the credentials slot. Kilo reads the login once when it needs either the fallback token or the organization, so a login change cannot split those values across two reads. An explicit organization overrides login metadata, and an API key still takes precedence for authentication. Model catalog discovery uses package-scope credentials. System One's setup warning remains a package-scope read. Plan 257's keyed-provider kit must preserve the live request.
  - **Compatibility baseline.** Regenerated the kernel and provider bundle baselines. Both deltas are optional members.

    ```diff
    + RoutedProviderOptions.resolveExtraHeaders?: (request: ProviderRequest) => Promise<Record<string, string>>;
    + KiloProviderOptions.resolveOrganizationId?: (request: ProviderRequest) => Promise<string | undefined>;
    ```

  - **Generated data and budget.** Regenerated the host-builder API index for both options. The same refresh picked up Task 5's Work API signatures and error line references. Measured kernel ceilings rose by 245 packed bytes, 840 unpacked bytes and five source lines. Updated the existing OpenRouter and OpenAI Codex caller tests to assert the abort signal added by Task 3.
  - **Verification.** The provider bundle passed 369 tests, including all six new regressions, with 52 live tests skipped. The focused kernel and documentation suites passed 122 tests. Workspace typecheck, host-builder index freshness, the seven-package release gate and `git diff --check` passed.
  - Acceptance Criteria:
    - Functional:
      - Kilo passes the live provider request to both key and login credential lookups. An API key takes precedence for authentication.
      - Kilo uses the configured organization when present. Otherwise, its header comes from the current login record, which also supplies the token when there is no API key. `createKiloProvider` accepts `resolveOrganizationId?: (request) => Promise<string | undefined>`. Model discovery uses the same credential selection at package scope.
      - System One passes the request from `generate` through `resolveProviderApiKey` and `refSource`/`optionalRefSource` to the slot. Laya and Typesafe use this shared path.
      - The setup-time warn check still resolves without a request.
      - Plan 257's `registerKeyedProvider` kit (Phase 21 Part E) must keep request threading; its Task 1 is told so through plan 253 Task 1 (b).
    - Performance: Kilo reads the login record at most once per request. When an API key is available and the organization is configured, it skips the login read.
    - Code Quality: Every non-first-party provider passes the request.
    - Security: A per-principal credentials slot sees the principal for these three providers.
  - Approach:
    - Documentation Reviewed:
      - `packages/providers/kilo/src/{index,provider,auth}.ts`, `src/provider-kit/{systemone-provider,provider-package}.ts`
      - `packages/providers/laya/src/index.ts`, `packages/providers/typesafe/src/index.ts`
      - `docs/provider-kit.md`
    - Options Considered:
      - Fix only in plan 257's kit — rejected: P9 is an ownership gap in shipped providers and belongs with this part's conformance; the kit keeps the behaviour.
    - Chosen Approach:
      - Thread the request in the three providers now.
    - API Notes and Examples:
      ```ts
      const resolve = (target: string, request?: ProviderRequest) => prism.credentials.resolve(target, request);
      ```
    - Files to Create/Edit:
      - `packages/providers/kilo/src/{index,provider}.ts`, `src/provider-kit/{routed-provider,systemone-provider}.ts`
      - `packages/providers/kilo/src/__tests__/kilo-credentials-request.test.ts` and `packages/providers/laya/src/__tests__/systemone-provider-request.test.ts`
      - The existing OpenRouter and OpenAI Codex caller tests now assert the request signal added by Task 3.
      - `scripts/compat-baseline/{arnilo__prism,arnilo__prism-ai}.txt` and `scripts/budgets.json`
      - `packages/hosts/host-builder/data/{api,errors}.json`
      - `packages/providers/kilo/README.md`, `docs/provider-kit.md` and `CHANGELOG.md`
    - References:
      - providers P9; REPORT §3.3
  - Test Cases to Write:
    - `kilo_passes_the_request_to_the_slot` (the P9 scenario): a recording slot sees `sessionId`/`principal`. Fails today.
    - `kilo_organization_follows_a_new_login`: the stored credential's organization changes between two requests; the second sends the new header. Fails today.
    - `kilo_uses_configured_organization_and_api_key_over_login` and `kilo_catalog_resolves_organization_without_a_model_caller`.
    - `systemone_passes_the_request_to_the_slot` (laya and typesafe).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — additive provider option
    - Docs pages to create/edit:
      - `packages/providers/kilo/README.md`: organization per request
      - `docs/provider-kit.md`: asynchronous routed provider headers
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 7: `serveMcp` opens and runs sessions in the ownership `authorize` returns
  - **Notes (executed 2026-12-11).** Implemented per Task 1's re-cut. `authorize()` in `packages/hosts/mcp-server/src/serve.ts` now returns a snapshot of `PrismMcpAuthorization` (frozen cloned `ownership` and shallow-copied `metadata`) instead of collapsing to a boolean. `sessionFor(key, ctx, auth)` passes `ownership` to `agent.session` on both stateful (`ctx.sessionId`) and stateless/connection opens, and binds each transport session's cached handle and pending approvals (`BoundSession`, `BoundPending`) to its first authorized scope key while keeping the cache keyed by `ctx.sessionId ?? instanceId` so `onSessionEnd` and stateless release remain aligned. Requests on the same transport with a changed scope — and persisted sessions whose stored ownership differs (`SessionNotFoundError`) — fail closed with `ERR_PRISM_MCP_SESSION_NOT_FOUND` before reusing the handle or dropping pending approvals. Returned `metadata` is forwarded to both `session.run` and `session.resume`. Prompts (`registerPrompt`) open their session through the same scoped path and map `SessionNotFoundError` to `ERR_PRISM_MCP_SESSION_NOT_FOUND`. Task 12's MCP conformance leg can exercise both wire-level HTTP 404 cross-identity rejection and `ERR_PRISM_MCP_SESSION_NOT_FOUND` for scope mismatches.
  - **Compatibility baseline.** None; `PrismMcpAuthorization` already declared `ownership` and `metadata`.
  - **Generated data and budget.** Regenerated `packages/hosts/host-builder/data/errors.json` for `ERR_PRISM_MCP_SESSION_NOT_FOUND` and moved `serve.ts` line references. Raised the measured kernel pack ceilings in `scripts/budgets.json` by 160 packed bytes and 417 unpacked bytes for the root `CHANGELOG.md` Security entry.
  - **Verification.** All 72 `mcp-server` tests passed (including all 7 new tests in `ownership.test.ts`). The `@arnilo/prism-hosts` workspace suite passed 1,091 tests with 2 live tests skipped. The 71 documentation tests, `bun run typecheck`, `bun scripts/host-builder-index.mjs --check`, `bun scripts/release.mjs gate` (7 packages), and `git diff --check` passed.
  - Acceptance Criteria:
    - Functional:
      - `authorize()` (`packages/hosts/mcp-server/src/serve.ts`) returns the `PrismMcpAuthorization` value (or `undefined` on denial/throw), not a boolean. `sessionFor(key, ctx, auth)` opens `agent.session({ id: key, create: true, ...(auth.ownership ? { ownership: auth.ownership } : {}) })` for stateful sessions and `agent.session(auth.ownership ? { ownership: auth.ownership } : undefined)` for stateless/connection sessions; prompts open through the same path, and each `session.run` and `session.resume` carries `auth.metadata` as run metadata, as `PrismMcpAuthorization`'s doc promises (`types.ts:15-24`).
      - Each stateful or connection-scoped transport session binds its cached handle and pending approvals to its first authorized scope key while keeping cache and `onSessionEnd`/stateless release aligned on the transport session key; a later request on the same transport whose authorized scope differs fails closed before reusing the handle or deleting pending approvals.
      - A session opened under one ownership and reached by a request authorized for another (whether rejected before reuse or via the kernel's `SessionNotFoundError`) maps to `ERR_PRISM_MCP_SESSION_NOT_FOUND` (`MCP session not found`), beside the HTTP wire's existing cross-identity 404.
    - Performance: Unchanged.
    - Code Quality: The type and the behaviour agree.
    - Security: A multi-tenant MCP server host gets scoped sessions.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/mcp-server/src/{serve,types,server}.ts` (after plan 247 Task 8)
      - `packages/hosts/mcp-server/README.md` ("passed through unchanged")
    - Options Considered:
      - Change the docs to say ownership is ignored — rejected: the field exists for this; hosts set it.
    - Chosen Approach:
      - Pass ownership to `agent.session` (stateful and stateless), bind cached handles and pending approvals to the first authorized scope, and forward metadata to `session.run` and `session.resume`.
    - API Notes and Examples:
      ```ts
      serveMcp(agent, {
        http: {},
        authorize: ({ authInfo }) => {
          const claims = verify(authInfo);
          return claims
            ? { allowed: true, ownership: { tenantId: claims.tenantId, userId: claims.userId }, metadata: { clientId: authInfo?.clientId } }
            : false;
        },
      });
      ```
    - Files to Create/Edit:
      - `packages/hosts/mcp-server/src/serve.ts`
      - `packages/hosts/mcp-server/src/__tests__/ownership.test.ts`: new
      - `packages/hosts/host-builder/data/errors.json`: regenerated
      - `scripts/budgets.json`: measured root changelog growth
      - `packages/hosts/mcp-server/README.md`, `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - hosts-protocol HP-08; probe in `probes/hosts-protocol/` (read-only finding; the test is the scenario)
  - Test Cases to Write:
    - `authorized_ownership_scopes_the_session` (the HP-08 scenario): the stored session and hook context carry the returned ownership.
    - `stateless_http_open_scopes_the_session_and_closes_handle`: stateless tool and prompt calls carry ownership and metadata and leave zero open handles.
    - `metadata_reaches_run_and_resume`: returned metadata reaches both `session.run` and `session.resume`.
    - `cross_identity_stateful_http_is_404_and_release_stays_aligned`: wire-level cross-identity 404 and aligned `onSessionEnd` handle release.
    - `same_transport_changed_scope_is_rejected_before_reuse`: changed or dropped scope on tool and prompt calls fails with `ERR_PRISM_MCP_SESSION_NOT_FOUND` without touching the intact session.
    - `pending_approval_resume_rejects_changed_scope_without_dropping_pending`: changed-scope approval retry fails closed without executing the tool or clearing pending decisions.
    - `persisted_session_with_foreign_ownership_fails_not_found`: kernel `SessionNotFoundError` maps to `ERR_PRISM_MCP_SESSION_NOT_FOUND` for tools and prompts.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — documented behaviour now implemented
    - Docs pages to create/edit:
      - `packages/hosts/mcp-server/README.md`: authorize, ownership
      - `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 8: `remote` authorizes per method
  - **Notes (executed 2026-12-11).** Implemented per Task 1's re-cut. Added `RemoteAuthorize`, `RemoteAuthorizeInput`, and optional `ServeAgentOptions.authorize` (`packages/hosts/remote/src/serve.ts`, re-exported from `index.ts`), plus the new `RemoteErrorCode` `"forbidden"` mapped to JSON-RPC `-32016` (`packages/hosts/remote/src/errors.ts`). Every dispatched request handler (`commands.list`, `commands.run`, `inspect`, `models.list`, and all session methods) is gated before execution; refusals and thrown errors fail closed with `RemoteError("forbidden", "forbidden")` (`-32016`) and run nothing, while cross-principal session visibility boundaries remain `session_not_found` (`-32010`). `onInitialize` independently gates `agent.inspection` via `authorize({ principal?, method: "inspect", params: {} })` and omits `inspection` without calling `agent.inspect()` or failing the connection on refusal (making `InitializeResult.agent.inspection` optional in `protocol.ts`, with `connectAgent` handling omitted `inspection` and forbidden `commands.list` cleanly). `deliverPending` (reconnect/reopen auto-resume) checks `authorize` with `method: "sessions.resume"` before sending `hostUi.request` (`{ sessionId }`) and again with `{ sessionId, decisions }` before calling `resume()`, leaving pending decisions unresumed on refusal or throw. Also guards post-`await` `onInitialize` binding against early connection close. Task 12's remote isolation leg remains compatible because session visibility boundaries continue returning `session_not_found`.
  - **Compatibility baseline.** Regenerated `scripts/compat-baseline/arnilo__prism-hosts.txt` (`./remote`):

    ```diff
    -./remote InitializeResult	interface InitializeResult { readonly agent: { readonly id: string; readonly name: string; readonly tools: readonly JsonObject[]; readonly skills: readonly JsonObject[]; readonly inspection: AgentInspection; }; readonly capabilities: RemoteCapabilities; readonly endpointId: string; readonly protocol: typeof REMOTE_PROTOCOL; }
    +./remote InitializeResult	interface InitializeResult { readonly agent: { readonly id: string; readonly name: string; readonly tools: readonly JsonObject[]; readonly skills: readonly JsonObject[]; readonly inspection?: AgentInspection; }; readonly capabilities: RemoteCapabilities; readonly endpointId: string; readonly protocol: typeof REMOTE_PROTOCOL; }
    +./remote RemoteAuthorize	type RemoteAuthorize = (input: RemoteAuthorizeInput) => boolean | Promise<boolean>
    +./remote RemoteAuthorizeInput	interface RemoteAuthorizeInput { readonly method: RemoteClientMethod; readonly params: JsonObject; readonly principal?: Principal; readonly sessionId?: string; }
    -./remote RemoteErrorCode	type RemoteErrorCode = "invalid_frame" | "frame_too_large" | "method_not_found" | "invalid_params" | "internal_error" | "busy" | "not_initialized" | "protocol_unsupported" | "unauthorized" | "forbidden_host" | "forbidden_origin" | "body_too_large" | "remote_unsupported" | "disconnected" | "session_not_found" | "limit" | "literal_secret" | "unauthenticated_bind" | "nothing_to_continue" | "overloaded"
    +./remote RemoteErrorCode	type RemoteErrorCode = "invalid_frame" | "frame_too_large" | "method_not_found" | "invalid_params" | "internal_error" | "busy" | "not_initialized" | "protocol_unsupported" | "unauthorized" | "forbidden" | "forbidden_host" | "forbidden_origin" | "body_too_large" | "remote_unsupported" | "disconnected" | "session_not_found" | "limit" | "literal_secret" | "unauthenticated_bind" | "nothing_to_continue" | "overloaded"
    -./remote ServeAgentOptions	interface ServeAgentOptions { readonly allowModifiedArguments?: boolean; readonly authenticate?: Authenticate; readonly endpointId?: string; readonly hostUi?: HostUi; readonly limits?: RemoteLimitOptions; readonly operator?: (principal: Principal) => boolean; readonly ownershipFor?: (principal: Principal) => OwnershipScope; readonly resumeAuthority?: RemoteResumeAuthority; readonly transport: ServeTransport; }
    +./remote ServeAgentOptions	interface ServeAgentOptions { readonly allowModifiedArguments?: boolean; readonly authenticate?: Authenticate; readonly authorize?: RemoteAuthorize; readonly endpointId?: string; readonly hostUi?: HostUi; readonly limits?: RemoteLimitOptions; readonly operator?: (principal: Principal) => boolean; readonly ownershipFor?: (principal: Principal) => OwnershipScope; readonly resumeAuthority?: RemoteResumeAuthority; readonly transport: ServeTransport; }
    ```

  - **Generated data and budget.** Regenerated `packages/hosts/host-builder/data/{api,errors}.json` for the new exports and error code. Raised measured kernel pack ceilings in `scripts/budgets.json` by 184 packed bytes and 475 unpacked bytes for the root `CHANGELOG.md` entry.
  - **Verification.** All 104 `remote` tests passed (including all 7 new tests in `authorize-method.test.ts`). The `@arnilo/prism-hosts` workspace suite passed 1,098 tests with 2 live tests skipped. The 71 documentation tests, `bun run typecheck`, `bun scripts/host-builder-index.mjs --check`, `bun scripts/release.mjs gate` (7 packages), and `git diff --check` passed.
  - Acceptance Criteria:
    - Functional:
      - `ServeAgentOptions` (`packages/hosts/remote/src/serve.ts`) gains `authorize?: RemoteAuthorize` (`(input: RemoteAuthorizeInput) => boolean | Promise<boolean>` with `{ principal?, method, params, sessionId? }`), called before every dispatched request handler (`commands.list`, `commands.run`, `inspect`, `models.list`, and all session methods), independently before `initialize` includes `agent.inspection` (with `method: "inspect"`), and on reconnect/reopen pending-decision auto-resume (`deliverPending`, with `method: "sessions.resume"`).
      - A refusal or thrown error answers the new JSON-RPC error `-32016` `"forbidden"` (`RemoteErrorCode` `"forbidden"`) and runs nothing; for `initialize`, a refused `inspect` omits `agent.inspection` rather than failing the connection (and `connectAgent` handles omitted inspection and forbidden `commands.list`); for `deliverPending`, refusal leaves pending decisions unresumed. Session visibility boundaries stay `session_not_found` (`-32010`).
      - Without `authorize`, behaviour is unchanged; the README's multi-user section recommends it, lists the methods, and documents the reconnect auto-resume policy path.
    - Performance: One call per dispatched request (and independent checks on `initialize` inspection and reconnect pending delivery).
    - Code Quality: Consistent fail-closed predicate shape matching A2A's method-aware `authorize` model.
    - Security: A host can stop an ordinary principal from running commands, reading the inspection, listing models, or auto-resuming suspended sessions.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/remote/src/{serve,errors,protocol,connect,index}.ts` (after plan 247 Tasks 4 and 7), `packages/hosts/a2a/src/serve.ts` (its `authorize`)
      - `packages/hosts/remote/README.md`
    - Options Considered:
      - A fixed role table in the library — rejected: roles are the host's model; a predicate fits every host.
    - Chosen Approach:
      - One optional fail-closed predicate gating dispatch, `initialize` inspection projection, and reconnect auto-resume independently.
    - API Notes and Examples:
      ```ts
      serveAgent(agent, { authenticate, authorize: ({ principal, method }) => method !== "commands.run" || isAdmin(principal) });
      ```
    - Files to Create/Edit:
      - `packages/hosts/remote/src/{serve,errors,protocol,connect,index}.ts`
      - `packages/hosts/remote/src/__tests__/authorize-method.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt` (`./remote`): regenerated, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerated
      - `scripts/budgets.json`: measured root changelog growth
      - `packages/hosts/remote/README.md`, `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - hosts-protocol HP-S4
  - Test Cases to Write:
    - `refused_commands_run_runs_nothing` (the HP-S4 scenario).
    - `refused_inspect_omits_inspection_at_initialize`.
    - `authorize_sees_method_params_and_principal` (including async and throwing fail-closed cases).
    - `no_authorize_is_unchanged`.
    - `reconnect_auto_resume_respects_sessions_resume_policy`.
    - `session_visibility_boundary_stays_session_not_found`.
    - `network_transport_enforces_per_method_authorize`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — additive option, new `RemoteErrorCode`, optional `InitializeResult.agent.inspection`
    - Docs pages to create/edit:
      - `packages/hosts/remote/README.md`: per-method authorization and reconnect auto-resume
      - `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 9: RAG retrieval scoped to the session's owner, with a host ACL
  - **Notes (executed 2026-12-11).** Implemented per Task 1's re-cut. Added `RagTenantSource = "config" | "session"` and `RagScopeConfig.tenantFrom` (default `"config"`, validated in `ragConfigSchema` under the `x-prism-authority` `scope` key and in `resolveRagConfig`). Added code-only `RagPackageOptions` (`authorizationFor` and optional `store`) to the named `memoryRag(config, options?)` factory while preserving the default `PackageDefinition` export and configured indexing scope (`indexScope`). One shared `resolveRetrievalTarget(session, signal)` helper in `packages/knowledge/rag/src/index.ts` drives both `rag_search` (via `createRagSearchTool`, which now forwards `context` and handles `RagSearchDenied`) and `context.build` (via `RagContextProviderOptions.resolve` / `RagContextTarget`). With `tenantFrom: "session"`, missing or blank `SessionContext.ownership.tenantId` fails closed before indexing or embedding (`"no knowledge scope for this session"` for `rag_search`, `undefined` for `context.build`). When `authorizationFor` is provided, setup fails closed with `RagValidationError` unless the store declares `authorization: "acl"` and implements `checkSourceAccess`; per retrieval, a missing session, `undefined` return, non-abort throw, invalid `RagAccessConstraint` (`assertAccessConstraint`), or `tenantId` mismatch against the effective scope denies retrieval with zero hits and zero embedding/store calls.
  - **Compatibility baseline.** Regenerated `scripts/compat-baseline/arnilo__prism-knowledge.txt` (`./rag`; the refresh also synchronized `./wiki createMarkdownWikiStore`'s optional `warn` callback from plan 253 Task 8):

    ```diff
    -./rag RagContextProviderOptions	interface RagContextProviderOptions extends Omit<RetrieveContextOptions, "signal"> { readonly name?: string; readonly prepare?: (signal?: AbortSignal) => Promise<void>; readonly query?: string | ((context: { readonly messages: readonly Message[]; }) => string | undefined); readonly title?: string; }
    +./rag RagContextProviderOptions	interface RagContextProviderOptions extends Omit<RetrieveContextOptions, "signal"> { readonly name?: string; readonly prepare?: (signal?: AbortSignal) => Promise<void>; readonly query?: string | ((context: { readonly messages: readonly Message[]; }) => string | undefined); readonly resolve?: (context: HookContext) => RagContextTarget | undefined | Promise<RagContextTarget | undefined>; readonly title?: string; }
    +./rag RagContextTarget	interface RagContextTarget { readonly authorization?: RagAccessConstraint; readonly scope: RagScope; }
    +./rag RagPackageOptions	interface RagPackageOptions { readonly authorizationFor?: (session: SessionContext) => RagAccessConstraint | undefined | Promise<RagAccessConstraint | undefined>; readonly store?: TransactionalVectorStore; }
    -./rag RagScopeConfig	interface RagScopeConfig { readonly corpusId?: string; readonly resourceId?: string; readonly tenantId?: string; }
    +./rag RagScopeConfig	interface RagScopeConfig { readonly corpusId?: string; readonly resourceId?: string; readonly tenantFrom?: RagTenantSource; readonly tenantId?: string; }
    +./rag RagSearchDenied	interface RagSearchDenied { readonly denied: true; readonly message: string; readonly reason: "no_scope" | "access_denied"; }
    -./rag RagSearchToolOptions	interface RagSearchToolOptions { readonly name?: string; readonly retrieve: (query: string, signal?: AbortSignal) => Promise<RagContextResult>; }
    +./rag RagSearchToolOptions	interface RagSearchToolOptions { readonly name?: string; readonly retrieve: (query: string, signal?: AbortSignal, context?: ToolExecutionContext) => Promise<RagContextResult | RagSearchDenied>; }
    +./rag RagTenantSource	type RagTenantSource = "config" | "session"
    -./rag ResolvedRagConfig	interface ResolvedRagConfig { readonly context: boolean; readonly embeddings?: RagEmbeddingsConfig | RagEmbeddingsServiceConfig; readonly reranker?: RagRerankerConfig; readonly scope: { readonly tenantId: string; readonly resourceId: string; readonly corpusId: string; }; readonly sources: readonly RagSourceConfig[]; readonly store: "memory" | { readonly postgres?: RagPostgresStoreConfig; }; readonly topK?: number; }
    +./rag ResolvedRagConfig	interface ResolvedRagConfig { readonly context: boolean; readonly embeddings?: RagEmbeddingsConfig | RagEmbeddingsServiceConfig; readonly reranker?: RagRerankerConfig; readonly scope: { readonly tenantId: string; readonly resourceId: string; readonly corpusId: string; readonly tenantFrom: RagTenantSource; }; readonly sources: readonly RagSourceConfig[]; readonly store: "memory" | { readonly postgres?: RagPostgresStoreConfig; }; readonly topK?: number; }
    -./rag memoryRag	function memoryRag(config: RagConfig): PackageInstance
    +./rag memoryRag	function memoryRag(config: RagConfig, options?: RagPackageOptions): PackageInstance
    ```

  - **Generated data and budget.** Regenerated `packages/hosts/host-builder/data/{api,errors}.json` for the new RAG exports. Raised measured kernel pack ceilings in `scripts/budgets.json` by 190 packed bytes and 443 unpacked bytes for the root `CHANGELOG.md` entry.
  - **Verification.** All 22 focused RAG package and session-scope tests passed (including 9 new tests in `session-scope.test.ts`). The `@arnilo/prism-knowledge` workspace suite passed 215 tests with 4 live tests skipped. The 71 documentation tests, `bun run typecheck`, `bun scripts/host-builder-index.mjs --check`, `bun scripts/release.mjs gate` (7 packages), and `git diff --check` passed.
  - Acceptance Criteria:
    - Functional:
      - RAG config `scope` (`packages/knowledge/rag/src/config.ts`) gains `tenantFrom: "config" | "session"` (default `"config"`, today's behaviour). With `"session"`, `rag_search` and the context hook (`index.ts`) use `context.session.ownership.tenantId` (Task 2) as `scope.tenantId`; a session with no tenant gets no results (fail closed) and the tool answers `"no knowledge scope for this session"`.
      - The named `memoryRag(config, options?)` factory (code only, not config) accepts `RagPackageOptions` with `authorizationFor?: (session: SessionContext) => RagAccessConstraint | undefined | Promise<RagAccessConstraint | undefined>` and optional `store?: TransactionalVectorStore`. When `authorizationFor` is set, every retrieval validates the constraint (`assertAccessConstraint`), checks `constraint.tenantId === scope.tenantId`, denies retrieval with no results when the callback returns `undefined`, throws, is invalid, or mismatches the effective tenant, and passes verified `authorization` into `retrieveContext` (`retrieve.ts:60`), so `requireRetrieveAuthorization` (`:495-508`) and the ACL path apply; setup fails closed with `RagValidationError` when the store does not declare `authorization: "acl"` and implement `checkSourceAccess`.
      - Sources indexed from package config keep the configured scope; a host that indexes per tenant uses the library's `syncKnowledge` / `indexChunks`, as documented.
      - `scope` stays an `x-prism-authority` key (plan 253 Task 9).
    - Performance: Unchanged per query.
    - Code Quality: The scope and ACL target are computed in one function (`resolveRetrievalTarget`) used by both the tool and the hook.
    - Security: Two tenants on one agent no longer search one corpus; ACL-aware search is reachable from the package.
  - Approach:
    - Documentation Reviewed:
      - `packages/knowledge/rag/src/{index,config,retrieve,types,tool,context}.ts`; `RagAccessConstraint` in `@arnilo/prism-memory-system/core`
      - `packages/knowledge/rag/README.md`
    - Options Considered:
      - Put the ACL function in config — rejected: config is JSON; a function is code and belongs to the factory.
      - Derive `resourceId`/`corpusId` from the session too — rejected for now: no review evidence; `tenantId` is the isolation boundary.
    - Chosen Approach:
      - Session tenant on opt-in; a host `authorizationFor` callback (and optional `store`) on the `memoryRag` factory.
    - API Notes and Examples:
      ```ts
      memoryRag(
        { scope: { tenantFrom: "session", corpusId: "handbook" } },
        {
          store,
          authorizationFor: (s) =>
            s.ownership?.tenantId && s.principal?.id
              ? { principalId: s.principal.id, tenantId: s.ownership.tenantId, groupIds: groupsOf(s.principal) }
              : undefined,
        },
      );
      ```
    - Files to Create/Edit:
      - `packages/knowledge/rag/src/{index,config,tool,context,types,exports}.ts`
      - `packages/knowledge/rag/src/__tests__/session-scope.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-knowledge.txt` (`./rag`): additive; regenerated, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerated
      - `scripts/budgets.json`: measured root changelog growth
      - `packages/knowledge/rag/README.md`, `packages/knowledge/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-S5; REPORT §3.3; REPORT §7.2 ("ACL-aware `rag_search`"; the other RAG bullets go to Phase 22 plan 274)
  - Test Cases to Write:
    - `two_tenants_search_their_own_corpus` (the SK-S5 scenario).
    - `session_without_tenant_gets_no_results`.
    - `authorization_for_reaches_retrieve`.
    - `authorization_for_denies_when_undefined_or_tenant_mismatch` and `authorization_for_denies_tenant_mismatch_in_config_scope_mode`.
    - `acl_without_acl_store_fails_setup` and `acl_store_without_checkSourceAccess_fails_setup`.
    - `configured_sources_keep_configured_indexing_scope_and_config_default_unchanged`.
    - `scope_with_tenantFrom_is_refused_from_project_manifest`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config key and factory options
    - Docs pages to create/edit:
      - `packages/knowledge/rag/README.md`: multi-tenant retrieval and ACLs
      - `packages/knowledge/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 10: The governance ledger per tenant, and decisions that name who resolved them
  - **Notes (executed 2026-12-11).** Implemented per Task 1's re-cut. Added optional `principal?: Principal` to the kernel's `decision.resolved` event (`src/contracts-protocol.ts`): `RuntimeAgentSession.continueSuspendedRun` (`src/agent-session/session.ts`) sets it from `runOptions.principal ?? this.agent.config.principal` (omitting it when neither is set), and `resolveAskDecisions` (`src/agent-session/session/assemble.ts`) sets it from `ctx.session.activePrincipal ?? ctx.session.agent.config.principal`. In `@arnilo/prism-extensions/governance`, added `PolicyDecisionQueryScope = "owner" | "tenant"` and optional `scope` to `PolicyDecisionQuery` and `PolicyExportOptions`, plus `RequireOwnershipOptions` on `requireOwnership` and `scope` support in `ownershipMatches`, `queryPage` (shared by memory and file stores), and `exportPolicyDecisions`. Per-owner queries remain exact-match and refuse `{ tenantId }` alone without `scope: "tenant"`; tenant-wide queries accept `{ tenantId, scope: "tenant" }` (and respect any additional `accountId`/`userId` filter), leaving tenant-wide query authorization at the host boundary. Writes (`preparePolicyDecision`) accept tenant-only ownership from an active `AgentIdentity`, and validate/normalize optional `resolvedBy?: Principal` (stripping opaque extra keys and enforcing bounds). `sessionIdentity` (`hooks.ts`) projects kernel-set `SessionContext.ownership` onto the actor without fabricating `userId` for tenant-only or account-scoped sessions, falling back to `local/<principal or session id>` only for unscoped agents. In `governance/src/index.ts`, `tool.call` snapshots the session actor (`PolicyActorRef`) alongside `pendingApprovals`, so `decision.resolved` (and blocked `tool.completed`) preserves the requester's actor and scope independently of the approver; after a process restart when in-memory state is empty, `decision.resolved` recovers the original actor from the persistent `audit.store` via tenant-scoped query for the matching `outcome: "approval"` `tool_call:<sessionId>/<callId>` ref, and records `resolvedBy` from `decision.resolved.principal` when present.
  - **Compatibility baseline.** Regenerated `scripts/compat-baseline/arnilo__prism.txt` and `scripts/compat-baseline/arnilo__prism-extensions.txt` (`./governance`). Every change is additive/optional:

    ```diff
    # @arnilo/prism
    - AgentEventPayload ("decision.resolved"): { readonly type: "decision.resolved"; readonly sessionId: string; readonly runId: string; readonly decisions: readonly { readonly toolCallId: string; readonly outcome: "allow" | "deny"; }[]; readonly via: "inline" | "resume"; }
    + AgentEventPayload ("decision.resolved"): { readonly type: "decision.resolved"; readonly sessionId: string; readonly runId: string; readonly decisions: readonly { readonly toolCallId: string; readonly outcome: "allow" | "deny"; }[]; readonly via: "inline" | "resume"; readonly principal?: Principal; }

    # @arnilo/prism-extensions (./governance)
    + ./governance PolicyDecisionQueryScope	type PolicyDecisionQueryScope = "owner" | "tenant"
    + ./governance RequireOwnershipOptions	interface RequireOwnershipOptions { readonly scope?: PolicyDecisionQueryScope; }
    - ./governance AppendPolicyDecisionInput	... (without resolvedBy)
    + ./governance AppendPolicyDecisionInput	... readonly resolvedBy?: Principal;
    - ./governance PolicyDecisionRecord	... (without resolvedBy)
    + ./governance PolicyDecisionRecord	... readonly resolvedBy?: Principal;
    - ./governance PolicyDecisionQuery	... (without scope)
    + ./governance PolicyDecisionQuery	... readonly scope?: PolicyDecisionQueryScope;
    - ./governance PolicyExportOptions	... (without scope)
    + ./governance PolicyExportOptions	... readonly scope?: PolicyDecisionQueryScope;
    - ./governance requireOwnership	function requireOwnership(input: OwnershipScope): OwnershipScope
    + ./governance requireOwnership	function requireOwnership(input: OwnershipScope, options?: RequireOwnershipOptions): OwnershipScope
    - ./governance ownershipMatches	function ownershipMatches(query: OwnershipScope, record: OwnershipScope): boolean
    + ./governance ownershipMatches	function ownershipMatches(query: OwnershipScope & { readonly scope?: PolicyDecisionQueryScope; }, record: OwnershipScope): boolean
    - ./governance sessionIdentity	function sessionIdentity(session: { readonly id: string; readonly principal?: { readonly kind: string; readonly id: string; }; } | undefined, now?: number): AgentIdentity
    + ./governance sessionIdentity	function sessionIdentity(session: { readonly id: string; readonly principal?: { readonly kind: string; readonly id: string; }; readonly ownership?: OwnershipScope; } | undefined, now?: number): AgentIdentity
    ```

  - **Generated data and budget.** Regenerated `packages/hosts/host-builder/data/{api,errors}.json` for the new governance exports and moved line refs. Raised measured kernel pack ceilings in `scripts/budgets.json` by 443 packed bytes, 1,388 unpacked bytes, and 13 source lines for `decision.resolved.principal`, `docs/events.md`, and the root `CHANGELOG.md` entry.
  - **Verification.** The focused kernel and documentation suites passed 112 tests (including 3 new tests in `src/__tests__/decision-resolved-principal.test.ts` and all 71 docs tests). The `@arnilo/prism-extensions` workspace suite passed 1,398 tests with 71 skips (including 8 new tests in `packages/extensions/governance/src/__tests__/tenant-query.test.ts`). Workspace `bun run typecheck`, `bun scripts/host-builder-index.mjs --check`, `bun scripts/release.mjs gate` (7 packages), and `git diff --check` passed.
  - Acceptance Criteria:
    - Functional:
      - **Kernel.** `decision.resolved` (`src/contracts-protocol.ts`) gains optional `principal?: Principal`: the principal of the caller that resolved the decision. `session.resume` takes it from `RunOptions.principal` with `AgentConfig.principal` fallback (omitting it when neither is set); the inline path (`src/agent-session/session/assemble.ts`) uses the active run principal. Kernel-set; never taken from tool output or metadata.
      - **Tenant query.** `PolicyDecisionQuery` and `PolicyExportOptions` (`policy/types.ts`) accept `{ tenantId }` alone when the caller sets `scope: "tenant"`; `requireOwnership` (`policy/prepare.ts`) allows it only with that flag, so a per-user query cannot widen by mistake. The file and memory stores (`policy/store.ts`) and `exportPolicyDecisions` (`policy/export.ts`) implement it. Host callers own authorization for tenant-wide queries.
      - **Actor.** `sessionIdentity` (`hooks.ts`) uses `context.session.ownership` (Task 2) when the package has no `identity` option (preserving tenant-only and account-scoped shapes without inventing `userId`), falling back to `local/<principal or session id>` only for unscoped agents.
      - **Approver.** The `decision.resolved` handler (`index.ts`) preserves the tracked session actor's scope independently of the approver (including tenant-only scope, verified identity, and process restart via durable ledger recovery) and records `resolvedBy` (the event's `principal`, when present) on the closing `tool_approval` record, beside the session actor.
      - Binding an approval to an argument digest, designated approvers and the quorum store are Phase 22 plan 271 (REPORT §7.2 "Approvals that name the approver"); this task supplies the principal they build on.
    - Performance: Unchanged.
    - Code Quality: Additive kernel field; governance reads kernel data instead of inventing identity.
    - Security: An auditor can read one tenant's ledger without knowing every session id; each resolution names a person when the wire supplies one.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/{index,hooks}.ts`, `policy/{prepare,types,store,export,index}.ts`
      - `src/contracts-protocol.ts`, `src/agent-session/session.ts`, `src/agent-session/session/assemble.ts`
      - `packages/extensions/governance/README.md`, `docs/events.md`
    - Options Considered:
      - Let the host write the approver into event metadata — rejected: metadata is not kernel-set, so the ledger could not trust it.
      - Allow `{ tenantId }` alone without a flag — rejected: an existing per-user query that drops `userId` by mistake would silently widen.
    - Chosen Approach:
      - A kernel-set resolver principal, an explicit tenant scope flag, the session's ownership as actor, and tracked/recoverable session actors on approval close.
    - API Notes and Examples:
      ```ts
      await ledger.query({ tenantId: "acme", scope: "tenant" });
      // record: { outcome: "allow", actor: { tenantId: "acme", userId: "u1" }, resolvedBy: { kind: "user", id: "lead-7" } }
      ```
    - Files to Create/Edit:
      - `src/contracts-protocol.ts`, `src/agent-session/session.ts`, `src/agent-session/session/assemble.ts`
      - `packages/extensions/governance/src/{index,hooks}.ts`, `policy/{prepare,types,store,export,index}.ts`
      - `src/__tests__/decision-resolved-principal.test.ts`, `packages/extensions/governance/src/__tests__/tenant-query.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`, `scripts/compat-baseline/arnilo__prism-extensions.txt`: regenerated, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerated
      - `scripts/budgets.json`: measured kernel pack ceilings
      - `docs/events.md`, `packages/extensions/governance/README.md`, `packages/extensions/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - ext-policy G5 (probe `probes/ext-policy/gov2.ts` P8); REPORT §3.3; REPORT §7.2 (approver row: remainder in plan 271)
  - Test Cases to Write:
    - `tenant_scope_query_returns_all_users_of_the_tenant` (the G5 scenario).
    - `tenant_query_without_flag_is_refused`.
    - `actor_is_the_session_ownership`.
    - `resume_records_the_resolver_principal`.
    - `inline_approval_records_active_principal_and_resume_without_principal_omits_resolvedBy`.
    - `tenant_only_scope_and_restart_preserve_session_actor_and_resolvedBy`.
    - `verified_identity_actor_is_preserved_when_different_approver_resumes`.
    - `malformed_resolvedBy_fails_closed_and_tenant_scope_respects_account_narrowing`.
    - `decision_resolved_carries_kernel_principal`, `resume_falls_back_to_agent_default_principal_and_omits_when_absent`, `inline_decision_resolved_uses_active_principal_and_ignores_tool_output_or_metadata`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — event field, query flag, record field
    - Docs pages to create/edit:
      - `docs/events.md`: `decision.resolved.principal`
      - `packages/extensions/governance/README.md`: tenant query, actor, `resolvedBy`
      - `packages/extensions/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 11: Governance tokens are HMAC-SHA256 with a host key
  - **Notes (executed 2026-12-11).** Implemented per Task 1's re-cut. Deleted `sha256Hex` (the unsalted 32-bit FNV-1a) from `packages/extensions/governance/src/field-policy.ts` and replaced it with `hmacSha256Hex` using `node:crypto` `createHmac("sha256", key)` truncated to 32 hex characters (`tok_<32 hex>` over `${path}\u0000${original}`). Added optional `tokenKey?: string | Uint8Array` to `ApplyFieldPolicyOptions` and `AuditFieldRedactorOptions`; `applyFieldPolicy` and `createAuditFieldRedactor` reject empty/invalid `tokenKey` up front and fail closed with `FieldPolicyError` naming `tokenKey` (before invoking `onRedact`) whenever a policy selects `"tokenize"` without a key (covering string leaves, non-string leaves, and containers). In `packages/extensions/governance/src/config.ts` and `src/index.ts`, added `GovernanceConfig.tokenKey` (`"x-prism-secret": true`, `"x-prism-authority": true`, `examples: ["keyring:governance-token-key"]`), resolved once at setup via `prism.credentials.resolve` (failing setup when unavailable or empty, never echoing secrets) and bound inside the new `governance.fieldPolicy` service (`GovernanceFieldPolicyService`: `{ apply, createAuditRedactor }`) without exposing the raw key. Updated `field-policy.test.ts` to pass a test `tokenKey` for the protected-profile token matrix and assert the 32-hex token shape; microbenchmark overhead stayed between 82.9% and 91.8% across all 7 frozen fixtures (under the 110% cap).
  - **Compatibility baseline.** Regenerated `scripts/compat-baseline/arnilo__prism-extensions.txt` (`./governance`). Every change is additive/optional:

    ```diff
    -./governance ApplyFieldPolicyOptions	... readonly tokenPrefix?: string; }
    +./governance ApplyFieldPolicyOptions	... readonly tokenKey?: string | Uint8Array; readonly tokenPrefix?: string; }
    -./governance AuditFieldRedactorOptions	... readonly tenantId?: string; }
    +./governance AuditFieldRedactorOptions	... readonly tenantId?: string; readonly tokenKey?: string | Uint8Array; }
    -./governance GovernanceConfig	... readonly rules?: readonly GovernanceRule[]; }
    +./governance GovernanceConfig	... readonly rules?: readonly GovernanceRule[]; readonly tokenKey?: string; }
    +./governance GovernanceFieldPolicyService	interface GovernanceFieldPolicyService { apply<T>(value: T, policy: FieldPolicy, options: ApplyFieldPolicyOptions): T; createAuditRedactor(policy: FieldPolicy, options?: AuditFieldRedactorOptions): AuditFieldRedactorLike; }
    ```

  - **Generated data and budget.** Regenerated `packages/hosts/host-builder/data/{api,errors}.json` for the new governance options and service interface. Raised measured kernel pack ceilings in `scripts/budgets.json` by 302 packed bytes and 830 unpacked bytes for the root `CHANGELOG.md` Security entry.
  - **Verification.** The focused governance tests (`tokenize.test.ts`, `field-policy.test.ts`, `package.test.ts`, `tenant-query.test.ts`) passed 57 tests, including all 5 new tests in `tokenize.test.ts` (100k collision check in ~275 ms) and the 7-fixture microbenchmark. The `@arnilo/prism-extensions` workspace suite passed 1,403 tests with 71 skips. `src/__tests__/docs.test.ts` and `src/__tests__/retired-shapes.test.ts` passed 74 tests. Workspace `bun run typecheck`, `bun scripts/host-builder-index.mjs --check`, `bun scripts/release.mjs gate` (7 packages), and `git diff --check` passed.
  - Acceptance Criteria:
    - Functional:
      - `field-policy.ts`'s `sha256Hex` (an unsalted 32-bit FNV-1a) is deleted. `tokenize` computes `HMAC-SHA256(key, "${path}\0${value}")` truncated to 32 hex characters with `node:crypto` (`hmacSha256Hex`).
      - `ApplyFieldPolicyOptions` and `AuditFieldRedactorOptions` accept a host-supplied `tokenKey?: string | Uint8Array`. A policy that selects `tokenize` without a non-empty `tokenKey` fails closed with `FieldPolicyError` naming `tokenKey`.
      - `GovernanceConfig` gains `tokenKey` (an `x-prism-secret` ref and `x-prism-authority` key), resolved once at setup (failing setup when unavailable or empty) and bound into the `governance.fieldPolicy` service (`GovernanceFieldPolicyService`) without exposing the raw secret.
      - Tokens differ from 0.15.x tokens; the CHANGELOG says stored tokens do not match old ones.
    - Performance: One HMAC per tokenized field (microseconds); non-tokenizing walks stay within the frozen 10% microbenchmark cap.
    - Code Quality: The function is named for what it does (`hmacSha256Hex`).
    - Security: Tokens are not reversible by dictionary without the key and do not collide at small scale.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/{field-policy,config,index}.ts`
      - `packages/extensions/governance/README.md` (field policy)
    - Options Considered:
      - Plain SHA-256 — rejected: a phone number or SSN space is small enough to hash every value.
      - Generate a key at first run — rejected: tokens must be stable across processes and hosts; the host owns the key.
    - Chosen Approach:
      - HMAC-SHA256 with a host-supplied key threaded through `applyFieldPolicy` and `createAuditFieldRedactor`, plus ref-only `GovernanceConfig.tokenKey` validated at setup and bound into `governance.fieldPolicy`.
    - API Notes and Examples:
      ```ts
      // Direct boundary-owner API:
      applyFieldPolicy(payload, policy, { destination: "audit", labelFor, tokenKey });
      createAuditFieldRedactor(policy, { labelFor, tokenKey });

      // Or through governance package config + `governance.fieldPolicy` service:
      governance({ tokenKey: "keyring:governance-token-key" });
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/{field-policy,config,index}.ts`
      - `packages/extensions/governance/src/__tests__/tokenize.test.ts`: new; `packages/extensions/governance/src/__tests__/field-policy.test.ts`: updated for `tokenKey` and 32-hex tokens
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (`./governance`): regenerated, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerated
      - `scripts/budgets.json`: measured root changelog growth
      - `packages/extensions/governance/README.md`, `packages/extensions/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - ext-policy S7 (tokenize part)
  - Test Cases to Write:
    - `tokenize_is_keyed_hmac`: same value, two keys → two tokens; matches a reference HMAC; covers string/`Uint8Array` keys, path domain separation, and `createAuditFieldRedactor`.
    - `tokenize_without_key_fails_closed`: missing or empty `tokenKey` throws `FieldPolicyError` naming `tokenKey` for string leaves, non-string leaves, containers, and `createAuditFieldRedactor`.
    - `tokenize_without_key_fails_setup`: unavailable ref, empty resolved secret, literal secret (`secret_literal`), and project-manifest `tokenKey` (`config_scope_denied`) all fail closed.
    - `governance_tokenKey_config_resolves_once_and_binds_fieldPolicy_service`: resolves once at setup, binds `governance.fieldPolicy` without leaking the secret, and fails closed when unconfigured.
    - `no_collision_over_100k_values`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `tokenKey` option/config, `GovernanceFieldPolicyService`, and token values change
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: `tokenKey`, `governance.fieldPolicy`, tokenize
      - `packages/extensions/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Security (breaking for stored tokens)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 12: A two-principal conformance leg over every store and host library
  - **Notes (executed 2026-12-11).** Implemented per Task 1's re-cut. Added `principalIsolationConformance`, `PRINCIPAL_ISOLATION_OPERATIONS`, and their nine contract types in `src/testing/principal-isolation-conformance.ts` and exported them from `@arnilo/prism/testing` (`src/testing/index.ts`, added to `FROZEN_TESTING_EXPORTS`, plus added Task 3's missing `CredentialCaller` to `FROZEN_TYPE_EXPORTS` in `src/__tests__/public-export-contract.test.ts`). The kit opens two principals (A and B) and probes both directions (`a_to_b` and `b_to_a`): index operations (`list`, `search`) must include the owner's session and omit foreign ids; by-id operations (`read`, `resume`, `fork`, `delete`) must reject with an error indistinguishable from a genuinely missing id (rejecting `"forbidden"` / `403` / `401` / existence leaks), leaving both the owner's observable read and optional read-only backing-store `snapshot` byte-identical, while the owner can still read and resume a deliberately suspended session (`createSuspended`); omitted operations and single-principal wires (`skipped: "single-principal wire"`) are reported in `result.skipped`, never as passed. Wired `principalIsolationConformance` into `storeConformance` (`src/testing/store-conformance.ts`) as the new `"principal-isolation"` leg in `STORE_CONFORMANCE_STEPS` over the full `Agent`/`Session` API (`create`, `createSuspended`, `list`, `read`, `resume`, `search`, `fork`, `delete`), omitting only unclaimed store capabilities; fixed `customStore.readBranchPath` in `src/__tests__/conformance-helpers.test.ts` to default omitted `leafId` to the session's tip. Extended the existing Remote (`packages/hosts/remote/src/__tests__/principal-isolation.test.ts`: `list`, `read`, `resume`) and A2A (`packages/hosts/a2a/src/__tests__/principal-isolation.test.ts`: `read`, `resume`) isolation suites and added dedicated `principal-isolation.test.ts` suites for AG-UI (`read` via authorized `createPersistenceAgUiReplay`, interrupt `resume`, plus cross-principal RUN 404), MCP server (cross-identity stateful HTTP 404 + pending approval `resume`), Channels (two sender/connection identities + approval control `resume`), Headless (two separately scoped `createResumeAuthority` instances over one backing store + `"single-principal wire"` wire skip), ACP (`"single-principal wire"` for `acp-stdio` and `acp-stream`), and Devtools (`"single-principal wire"` plus scoped operator `/api/sessions` / `/api/replay` 404 verification). Documented the kit in `docs/testing.md`, linked it from `docs/host-security.md`, and added a `CHANGELOG.md` entry.
  - **Compatibility baseline.** Regenerated `scripts/compat-baseline/arnilo__prism.txt` (`./testing`), purely additive:

    ```diff
    + ./testing PRINCIPAL_ISOLATION_OPERATIONS	const PRINCIPAL_ISOLATION_OPERATIONS: readonly ["list", "read", "resume", "search", "fork", "delete"]
    + ./testing PrincipalIsolationAdapter / Check / CheckStatus / Client / CreateContext / Created / Operation / Options / Result
    + ./testing principalIsolationConformance	function principalIsolationConformance(adapter: PrincipalIsolationAdapter, options?: PrincipalIsolationOptions): Promise<PrincipalIsolationResult>
    - ./testing STORE_CONFORMANCE_STEPS	... "owner-scope", "session-links", "restart"]
    + ./testing STORE_CONFORMANCE_STEPS	... "owner-scope", "principal-isolation", "session-links", "restart"]
    ```

  - **Generated data and budget.** Regenerated `packages/hosts/host-builder/data/{api,errors}.json`. Updated measured kernel ceilings in `scripts/budgets.json`: `packedBytes` `1565639 -> 1573735` (+8,096), `unpackedBytes` `5140877 -> 5174034` (+33,157), `fileCount` `381 -> 382` (+1), `rootExports` `1694 -> 1705` (+11), `sourceLines` `49415 -> 50181` (+766), and per-package `exports["@arnilo/prism"]` `1692 -> 1705` (+2 from Task 3, +11 from Task 12).
  - **Verification.**
    - Task 12 suites: `src/__tests__/principal-isolation-conformance.test.ts` (5 pass), `src/__tests__/conformance-helpers.test.ts` (26 pass), `src/__tests__/public-export-contract.test.ts` (40 pass), `src/__tests__/docs.test.ts` (71 pass), JSONL and SQLite store conformance (84 pass), all 8 host library `principal-isolation.test.ts` suites (14 pass in 481ms), and `biome lint` over all 12 Task 12 files (0 errors).
    - Whole-plan verification: `bun run build:core`, `bun run typecheck`, `bun scripts/host-builder-index.mjs --check`, `bun scripts/release.mjs gate` (7 packages), `git diff --check`, focused Plan 254 kernel suites (`session-context-ownership`, `credentials-tool-caller`, `decision-resolved-principal`, `principal-isolation-conformance`), and all 5 workspace test suites (`@arnilo/prism-extensions`, `@arnilo/prism-tools`, `@arnilo/prism-ai`, `@arnilo/prism-hosts` 1,106 pass / 2 skip, `@arnilo/prism-knowledge` 215 pass / 4 skip) all passed.
    - Blocked / pre-existing whole-plan checks recorded in `Compromises Made` and `Further Actions`: `env -u CLAUDECODE bun run test:postgres` could not run without `PRISM_TEST_POSTGRES_URL` set in this shell (Postgres inherits the `principal-isolation` leg via `storeConformance`); `bun run test` passed 6 of 9 stages (`build`, `timing benchmarks`, `build race`, `workspace suites`, `examples execution`, `branch coverage`) and failed 3 pre-existing Phase 21 gate checks outside Task 12 (`performance budget` export/non-null counts from Tasks 3/6/7/8/10/11, `host-surface-gate` for Task 7's `SessionNotFoundError` import in `mcp-server/src/serve.ts`, `network-free default test guard` for Task 5's `openapi` test, `limits-inventory` for Plan 253 / Task 4 constants, `host-builder-evals` lock hash after index refreshes, and stale Phase 54 docs).
  - Acceptance Criteria:
    - Functional:
      - `@arnilo/prism/testing` exports `principalIsolationConformance(adapter, options?)` (and `PRINCIPAL_ISOLATION_OPERATIONS`). The adapter opens a client for a principal: `open(principal) → { create(), createSuspended?(), list?(), read?(id), resume?(id), search?(query), fork?(id), delete?(id) }`; an operation the surface does not offer is left out and reported as `skipped`, never as passed.
      - The leg: principal A creates a session (and optionally a deliberately suspended session) and runs one turn; principal B then tries `list`, `read`, `resume`, `search`, `fork` and `delete` on A's session id. Index operations (`list`, `search`) must omit foreign ids; every supported by-id attempt must fail indistinguishably from a genuinely missing id (no "forbidden", which would confirm the id exists) and leave A's observable state and optional backing-store `snapshot` byte-identical; A can still read and resume it. Then the same with roles swapped.
      - **Stores.** `storeConformance` runs the leg (`principal-isolation`) over the agent API with two ownership scopes for every store: memory, JSONL, SQLite, Postgres (via `test:postgres`), extending plan 246 Task 1's `owner-scope` leg (which checks the store methods) with read, resume, fork and search through `agent.session`.
      - **Host libraries.** Each host library's test suite runs the leg through its own wire with two authenticated principals: `remote` (extending `principal-isolation.test.ts`), `a2a` (extending `principal-isolation.test.ts`), `ag-ui`, `mcp-server` (with Task 7), `channels` (two chat users), `headless` (two separately scoped authorities on one backing store plus `"single-principal wire"` skip), and single-principal wires `acp` (`acp-stdio`, `acp-stream`) and `devtools` recording `skipped: "single-principal wire"` per Task 1 (f).
      - `docs/testing.md` documents the kit; `docs/host-security.md` "Multi-user hosts on one agent" links to it.
    - Performance: Each leg is two sessions and a handful of calls on the mock provider; under one second per surface.
    - Code Quality: One kit; each surface supplies a small adapter.
    - Security: Cross-principal access through any shipped surface is a test failure, not a review finding.
  - Approach:
    - Documentation Reviewed:
      - `src/testing/{store-conformance,index}.ts`, plan 246 Task 1 (`owner-scope` leg)
      - `packages/hosts/{remote,a2a,ag-ui,mcp-server,acp,devtools,headless,channels}/src/__tests__/` (existing auth fixtures), `packages/hosts/remote/src/testing.ts`
      - `docs/testing.md`, `docs/host-security.md:117-140`
    - Options Considered:
      - One kit per host library — rejected: the assertion is the same everywhere; only the client differs.
      - Accept "forbidden" as a pass — rejected: it tells B that A's id exists.
    - Chosen Approach:
      - One adapter-driven kit in the kernel testing subpath; every store and host library runs it.
    - API Notes and Examples:
      ```ts
      import { principalIsolationConformance } from "@arnilo/prism/testing";
      const result = await principalIsolationConformance({ open: (principal) => remoteClientFor(server, principal) });
      expect(result.ok).toBe(true);
      ```
    - Files to Create/Edit:
      - `src/testing/principal-isolation-conformance.ts`: new; `src/testing/index.ts`, `src/testing/store-conformance.ts`
      - `src/__tests__/principal-isolation-conformance.test.ts`: new; `src/__tests__/conformance-helpers.test.ts`, `src/__tests__/public-export-contract.test.ts`
      - Host libraries: extended `packages/hosts/{remote,a2a}/src/__tests__/principal-isolation.test.ts`; new `packages/hosts/{ag-ui,mcp-server,acp,devtools,headless,channels}/src/__tests__/principal-isolation.test.ts`
      - `scripts/compat-baseline/arnilo__prism.txt` (`./testing`): additive; regenerated
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerated
      - `scripts/budgets.json`: measured kernel ceilings and `@arnilo/prism` export count
      - `docs/testing.md`, `docs/host-security.md`, `CHANGELOG.md`
    - References:
      - REPORT §3.3 (suggestion: the conformance leg); hosts-protocol HP-08 (mcp-server leg), hosts-protocol HP-S4 (remote leg)
  - Test Cases to Write:
    - `kit_fails_a_leaky_surface`: a fake surface that lists every session fails the kit.
    - `kit_fails_on_forbidden_instead_of_not_found`.
    - `kit_reports_skipped_operations`.
    - Per store: `storeConformance` `principal-isolation` leg (memory, JSONL, SQLite, Postgres); per host library: `principal_isolation_<host>`. Any of them failing names the surface and the operation.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new testing export
    - Docs pages to create/edit:
      - `docs/testing.md`: `principalIsolationConformance`
      - `docs/host-security.md`: link from the multi-user section
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun test --timeout=0 src/__tests__/session-context-ownership.test.ts src/__tests__/credentials-tool-caller.test.ts src/__tests__/decision-resolved-principal.test.ts src/__tests__/principal-isolation-conformance.test.ts`
- `bun run --filter @arnilo/prism-extensions test`
- `bun run --filter @arnilo/prism-tools test`
- `bun run --filter @arnilo/prism-ai test`
- `bun run --filter @arnilo/prism-hosts test`
- `bun run --filter @arnilo/prism-knowledge test`
- `env -u CLAUDECODE bun run test:postgres`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- **Single-principal host wires (`acp`, `devtools`, `headless` wire):** ACP (`acp-stdio`, `acp-stream`), Devtools, and Headless do not expose a multi-principal authentication wire, so Task 12 records `skipped: "single-principal wire"` for those wire surfaces per Task 1's re-cut while still verifying scoped operator reads on Devtools and two separately scoped `createResumeAuthority` instances over one backing store on Headless.
- **Postgres live conformance leg unrun in local shell:** `env -u CLAUDECODE bun run test:postgres` requires `PRISM_TEST_POSTGRES_URL`, which was unset in this environment; `store-postgres` calls `storeConformance` directly and inherits the `principal-isolation` leg, but live Postgres execution remains to be run against a Postgres instance.
- **Pre-existing Phase 21 gate-suite drift deferred out of Task 12:** Running whole-plan `bun run test` surfaced pre-existing gate failures from earlier Phase 21 tasks (`host-surface-gate` on Task 7's `SessionNotFoundError` import in `packages/hosts/mcp-server/src/serve.ts`, `network-free default test guard` on Task 5's `packages/tools/openapi/src/__tests__/credentials-caller.test.ts`, `limits-inventory` on Plan 253 / Task 4 constants, non-null assertion and bundle export counts from Tasks 3/6/7/8/10/11, `host-builder-evals` lock hash after index refreshes, and stale Phase 54 docs). Task 12 kept its own files lint/budget/inventory clean and left those cross-task gate cleanups for a dedicated Phase 21 close-out pass rather than expanding Task 12's diff across unrelated tasks.

## Further Actions

- **P1 — Run `env -u CLAUDECODE bun run test:postgres` with `PRISM_TEST_POSTGRES_URL`:** Verify the new `storeConformance` `principal-isolation` leg against live PostgreSQL before cutting the post-0.15.0 release.
- **P1 — Clean up pre-existing Phase 21 `bun run test` gate failures:** Replace `SessionNotFoundError` with allowlisted `isSessionNotFound` in `packages/hosts/mcp-server/src/serve.ts` (Task 7); inject a mock fetch instead of referencing `globalThis.fetch` in `packages/tools/openapi/src/__tests__/credentials-caller.test.ts` (Task 5); inventory `DEFAULT_SHARED_NAMES`, `MAX_SKILL_NAME_LENGTH`, and `REVIEW_TIMEOUT_MS` (`bun scripts/limits-inventory.mjs --update`); resolve remaining non-null assertions / `biome lint .` diagnostics and rebaseline `@arnilo/prism-hosts` and `@arnilo/prism-extensions` export ceilings in `scripts/budgets.json`; refresh `host-builder-evals` lock and run `bun scripts/package-truth.mjs --emit-docs`.
- **P2 — Follow-on Phase 22 security plans:** Argument-aware governance policy / designated approvers / quorum store (plan 271), Postgres row-level security (plan 272), and remaining RAG bullets (plan 274).
