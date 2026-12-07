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

- [ ] Task 1: Phase review (read-only)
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

- [ ] Task 2: `SessionContext.ownership` — the session's effective scope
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
      - `src/session-context.ts`, `src/agent-session/session.ts` (and the child-session builder; Task 1 names it)
      - `src/__tests__/session-context-ownership.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`: additive; regenerate with `bun scripts/release.mjs gate --update-baseline`, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate with `bun scripts/host-builder-index.mjs`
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

- [ ] Task 3: Principal-aware credentials from tool calls
  - Acceptance Criteria:
    - Functional:
      - `PackageAPI.credentials` (`src/packages/api.ts:216-236`) takes one caller argument of type `CredentialCaller = ProviderRequest | ToolExecutionContext` on all three methods: `resolve(ref, caller?)`, `store?(ref, secret, caller?)`, `delete?(ref, caller?)`. For `store`/`delete` this is plan 245 Task 6's `request?` argument with its type widened; no second argument is added. If plan 245 Task 6 was dropped (Task 1 (a)), this task adds the argument in exactly that shape and position, typed `CredentialCaller`.
      - The kernel marks every `ToolExecutionContext` it builds (`tool-round.ts:506`, `tools.ts:412`, child and workflow paths from Task 1 (b)) in a `WeakMap<object, { sessionId, principal, signal }>`, as it marks kernel-built provider requests today (`loader.ts:796-830`), and drops the entry when the call settles. `callerContext(caller, owner)` looks up either kind; a caller the kernel did not build, or one whose call has settled, yields `{ package }` only.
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
      - `src/__tests__/credentials-tool-caller.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`: regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/credentials-and-redaction.md`, `docs/packages.md` (`PackageAPI.credentials`), `CHANGELOG.md`
    - References:
      - tools-work TW-9 (the kernel half), REPORT §7.2 ("principal-aware credentials"), plan 245 Task 6
  - Test Cases to Write:
    - `tool_context_names_session_and_principal_to_slot`: a recording slot sees `{ package, sessionId, principal }`. Fails today (the overload does not exist).
    - `forged_tool_context_is_package_only`.
    - `spread_tool_context_is_package_only`.
    - `settled_tool_context_is_package_only`: a context kept past its call.
    - `store_and_delete_with_tool_context_name_the_principal`.
    - `provider_request_path_unchanged`: the existing request-token tests stay green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — widened argument type
    - Docs pages to create/edit:
      - `docs/credentials-and-redaction.md`: callers, the pass-it-unchanged rule
      - `docs/packages.md`: `PackageAPI.credentials`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: Principal-namespaced keyring refs
  - Acceptance Criteria:
    - Functional:
      - The keyring package config gains `namespace: "none" | "principal"` (default `"none"`, today's behavior; an owner decision recorded in Task 1 may change the default) and `shared: string[]` (keyring names that resolve un-namespaced in principal mode). Both are `x-prism-authority` keys (plan 253 Task 9).
      - In `"principal"` mode, `createKeyringCredentialResolver` (`packages/extensions/keyring/src/index.ts:185-206`) maps `keyring:<name>` to the backend name `p/<sha256(principal.kind + ":" + principal.id) first 16 hex>/<name>` for `resolve`, `store` and `delete` when `ctx.principal` is set and `<name>` is not in `shared`. With no principal and a non-shared name, `resolve` returns `undefined` and `store`/`delete` throw `KeyringUnavailableError("credentials-keyring: a principal-scoped ref needs a principal")`. Non-`keyring:` refs still delegate with the context.
      - The default `shared` list holds the keyring refs that shipped provider packages use by default (Task 1 (g)), so provider keys and memory workers (no session, Task 1 (h)) keep working.
      - A namespaced name never appears in an error, status note or `inspect` output; errors name the ref the package asked for.
      - `prism auth`-style login flows that write through the slot with a request or tool context store under the principal's namespace; a host-side login outside a run stores shared, as today.
    - Performance: One SHA-256 over a short string per resolve, memoised per principal.
    - Code Quality: The mapping is one function used by all three methods.
    - Security: In principal mode, one principal cannot read another's `keyring:` secret through the slot.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/keyring/src/{index,encrypted-store,config}.ts` (after plan 244 Task 3)
      - `packages/extensions/keyring/README.md`, `docs/credentials-and-redaction.md`
    - Options Considered:
      - A ref syntax `keyring:@principal/name` chosen by the package — rejected: the package cannot know which secrets a host wants per principal; the host decides in config.
      - Plain principal id in the backend name — rejected: ids may hold characters the OS keychain refuses and would leak who has secrets to anyone listing the keychain.
    - Chosen Approach:
      - A host-chosen namespace mode with a shared list, applied in the resolver.
    - API Notes and Examples:
      ```jsonc
      { "name": "@arnilo/prism-extensions/keyring", "config": { "namespace": "principal", "shared": ["openrouter", "kilo"] } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/keyring/src/{index,config}.ts`
      - `packages/extensions/keyring/src/__tests__/namespace.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive; regenerate
      - `packages/extensions/keyring/README.md`, `docs/credentials-and-redaction.md`, `CHANGELOG.md`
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

- [ ] Task 5: Work connectors and OpenAPI resolve credentials per call for the calling tool
  - Acceptance Criteria:
    - Functional:
      - `WorkTokenProvider.tokenEnv(identity, signal?, caller?)` (`packages/tools/work/src/connectors/types.ts:319-324`) gains the optional third argument `caller?: ToolExecutionContext`. Connector operation inputs that carry `signal` today (`types.ts:156-228`) also carry `caller?`; the work tools pass the `context` they were given.
      - `tokenProviderFrom` (`index.ts:85-102`) stores the ref, not the secret: `tokenEnv` calls `prism.credentials.resolve(ref, caller)` on every call and parses it as today. `buildConnectors` (`:166-215`) checks once at setup that the ref resolves without a caller and emits the existing `warn` note when it does not; it no longer keeps the value.
      - A ref that resolves `undefined` for the caller fails the call closed (today's rule for a missing token).
      - OpenAPI's `createHeaderResolver` (`packages/tools/openapi/src/index.ts:54-68`) passes the tool context it receives through `options.credentials(req, context)` (`execute.ts:150-153`) to `prism.credentials.resolve(ref, context)`.
      - A refreshed OAuth token (written by a host login or by a slot that refreshes on read) is used on the next call without a restart.
    - Performance: One slot call per connector call (the keyring backend caches; the `env:` resolver is a map read).
    - Code Quality: No secret value held in a closure; one resolve path per package.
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
      - `packages/tools/work/src/{index,tools/*}.ts`, `connectors/{types,microsoft365,google-workspace,http}.ts`
      - `packages/tools/openapi/src/index.ts`
      - `packages/tools/work/src/__tests__/token-per-call.test.ts`, `packages/tools/openapi/src/__tests__/credentials-caller.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (`./work` `WorkTokenProvider`): regenerate, diff in the note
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

- [ ] Task 6: Kilo, laya and typesafe pass the request, and Kilo reads its organization per request
  - Acceptance Criteria:
    - Functional:
      - Kilo (`packages/providers/kilo/src/index.ts:103-124`): `keyValue(request)`, `resolveApiKey(request)` and the credential read pass the request to `prism.credentials.resolve`; `createKiloProvider`'s `resolveApiKey` already receives the request (`provider.ts:162`).
      - Kilo's organization header is resolved per request: `prism.config.organizationId` when set, else `storedOrganization(await resolve(credentialRef, request))`. `createKiloProvider` takes `resolveOrganizationId?: (request) => Promise<string | undefined>` beside the static `organizationId` (`provider.ts:218`). After a login that picks another organization, the next request sends the new one.
      - `systemone-provider.ts:265`: `resolve` takes the request and `refSource`/`optionalRefSource` pass it (`provider-package.ts:107-138` already supports a request through `SECRET_SOURCE_FOR_REQUEST`); laya and typesafe inherit it.
      - The setup-time warn check still resolves without a request.
      - Plan 257's `registerKeyedProvider` kit (Phase 21 Part E) must keep request threading; its Task 1 is told so through plan 253 Task 1 (b).
    - Performance: Kilo: one extra slot read per request for the organization when `organizationId` is not configured (keyring cached).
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
      - `packages/providers/kilo/src/{index,provider}.ts`, `src/provider-kit/systemone-provider.ts`
      - `packages/providers/kilo/src/__tests__/kilo-credentials-request.test.ts`, `src/__tests__/systemone-provider-request.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-ai.txt` (`./kilo` `createKiloProvider` option): additive; regenerate
      - `packages/providers/kilo/README.md`, `CHANGELOG.md`
    - References:
      - providers P9; REPORT §3.3
  - Test Cases to Write:
    - `kilo_passes_the_request_to_the_slot` (the P9 scenario): a recording slot sees `sessionId`/`principal`. Fails today.
    - `kilo_organization_follows_a_new_login`: the stored credential's organization changes between two requests; the second sends the new header. Fails today.
    - `systemone_passes_the_request_to_the_slot` (laya and typesafe).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — additive provider option
    - Docs pages to create/edit:
      - `packages/providers/kilo/README.md`: organization per request
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: `serveMcp` opens and runs sessions in the ownership `authorize` returns
  - Acceptance Criteria:
    - Functional:
      - `authorize()` (`packages/hosts/mcp-server/src/serve.ts:207-224`) returns the `PrismMcpAuthorization` value, not a boolean. `sessionFor(key, ctx, auth)` (`:226-232`) opens `agent.session({ id: key, create: true, ...(auth.ownership ? { ownership: auth.ownership } : {}) })` and each `session.run` carries `auth.metadata` as run metadata, as `PrismMcpAuthorization`'s doc promises (`types.ts:15-24`).
      - The stateful session key includes the ownership (`principalKeyOf`-style key from plan 247), so two tenants that send the same client session id do not share a session.
      - A session opened under one ownership and reached by a request authorized for another fails with the kernel's `SessionNotFoundError`, mapped to the existing not-found JSON-RPC error.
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
      - Pass ownership to `agent.session` and metadata to `session.run`.
    - API Notes and Examples:
      ```ts
      serveMcp(agent, { authorize: async ({ principal }) => ({ allowed: true, ownership: { tenantId: orgOf(principal), userId: principal.id } }) });
      ```
    - Files to Create/Edit:
      - `packages/hosts/mcp-server/src/serve.ts`
      - `packages/hosts/mcp-server/src/__tests__/ownership.test.ts`: new
      - `packages/hosts/mcp-server/README.md`, `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - hosts-protocol HP-08; probe in `probes/hosts-protocol/` (read-only finding; the test is the scenario)
  - Test Cases to Write:
    - `authorized_ownership_scopes_the_session` (the HP-08 scenario): the stored session carries the returned ownership. Fails today (unscoped).
    - `metadata_reaches_the_run`.
    - `same_client_session_id_for_two_tenants_is_two_sessions`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — documented behaviour now implemented
    - Docs pages to create/edit:
      - `packages/hosts/mcp-server/README.md`: authorize, ownership
      - `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: `remote` authorizes per method
  - Acceptance Criteria:
    - Functional:
      - `ServeAgentOptions` (`packages/hosts/remote/src/serve.ts:60-75`) gains `authorize?: (input: { principal, method, params, sessionId? }) => boolean | Promise<boolean>`, called before every request handler (`:537-551`: `commands.list`, `commands.run`, `inspect`, `models.list`, and the session methods) and before `initialize` includes `inspection` (`:581-590`).
      - A refusal answers the JSON-RPC error `-32003` "forbidden" (or the code A2A uses for the same case; Task 1 (d) confirms) and runs nothing; for `initialize`, a refused `inspect` omits `inspection` rather than failing the connection.
      - Without `authorize`, behaviour is unchanged; the README's multi-user section recommends it and lists the methods.
    - Performance: One call per request.
    - Code Quality: Same shape as A2A's `authorize({ method })`.
    - Security: A host can stop an ordinary principal from running commands, reading the inspection or listing models.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/remote/src/serve.ts:55-100,530-600` (after plan 247 Tasks 4 and 7), `packages/hosts/a2a/src/` (its `authorize`)
      - `packages/hosts/remote/README.md`
    - Options Considered:
      - A fixed role table in the library — rejected: roles are the host's model; a predicate fits every host.
    - Chosen Approach:
      - One optional predicate called per method.
    - API Notes and Examples:
      ```ts
      serveAgent(agent, { authenticate, authorize: ({ principal, method }) => method !== "commands.run" || isAdmin(principal) });
      ```
    - Files to Create/Edit:
      - `packages/hosts/remote/src/serve.ts`, `src/types.ts` (if separate)
      - `packages/hosts/remote/src/__tests__/authorize-method.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt` (`./remote`): additive; regenerate
      - `packages/hosts/remote/README.md`, `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - hosts-protocol HP-S4
  - Test Cases to Write:
    - `refused_commands_run_runs_nothing` (the HP-S4 scenario). Fails today (no hook).
    - `refused_inspect_omits_inspection_at_initialize`.
    - `authorize_sees_method_params_and_principal`.
    - `no_authorize_is_unchanged`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — additive option
    - Docs pages to create/edit:
      - `packages/hosts/remote/README.md`: per-method authorization
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: RAG retrieval scoped to the session's owner, with a host ACL
  - Acceptance Criteria:
    - Functional:
      - RAG config `scope` (`packages/knowledge/rag/src/config.ts:39-43`) gains `tenantFrom: "config" | "session"` (default `"config"`, today's behaviour). With `"session"`, `rag_search` and the context hook (`index.ts:102,136-148`) use `context.session.ownership.tenantId` (Task 2) as `scope.tenantId`; a session with no tenant gets no results (fail closed) and the tool answers "no knowledge scope for this session".
      - The package factory (code only, not config) gains `authorizationFor?: (session: SessionContext) => RagAccessConstraint | undefined`. When set, every retrieval passes `authorization` (`retrieve.ts:60`), so `requireRetrieveAuthorization` (`:495-508`) and the ACL path apply; the package fails setup with a clear error when the configured store does not declare `authorization: "acl"`.
      - Sources indexed from package config keep the configured scope; a host that indexes per tenant uses the library's `syncKnowledge`, as documented.
      - `scope` is an `x-prism-authority` key (plan 253 Task 9).
    - Performance: Unchanged per query.
    - Code Quality: The scope is computed in one function used by the tool and the hook.
    - Security: Two tenants on one agent no longer search one corpus; ACL-aware search is reachable from the package.
  - Approach:
    - Documentation Reviewed:
      - `packages/knowledge/rag/src/{index,config,retrieve,types}.ts`; `RagAccessConstraint` in `@arnilo/prism-memory-system/core`
      - `packages/knowledge/rag/README.md`
    - Options Considered:
      - Put the ACL function in config — rejected: config is JSON; a function is code and belongs to the factory.
      - Derive `resourceId`/`corpusId` from the session too — rejected for now: no review evidence; `tenantId` is the isolation boundary.
    - Chosen Approach:
      - Session tenant on opt-in; a host function for ACL constraints.
    - API Notes and Examples:
      ```ts
      rag({ scope: { tenantFrom: "session", corpusId: "handbook" } }, { authorizationFor: (s) => ({ tenantId: s.ownership?.tenantId, groups: groupsOf(s.principal) }) });
      ```
    - Files to Create/Edit:
      - `packages/knowledge/rag/src/{index,config}.ts`
      - `packages/knowledge/rag/src/__tests__/session-scope.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-knowledge.txt` (`./rag`): additive; regenerate
      - `packages/knowledge/rag/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-S5; REPORT §3.3; REPORT §7.2 ("ACL-aware `rag_search`"; the other RAG bullets go to Phase 22 plan 274)
  - Test Cases to Write:
    - `two_tenants_search_their_own_corpus` (the SK-S5 scenario). Fails today (one static scope).
    - `session_without_tenant_gets_no_results`.
    - `authorization_for_reaches_retrieve`.
    - `acl_without_acl_store_fails_setup`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config key and a factory option
    - Docs pages to create/edit:
      - `packages/knowledge/rag/README.md`: multi-tenant retrieval
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 10: The governance ledger per tenant, and decisions that name who resolved them
  - Acceptance Criteria:
    - Functional:
      - **Kernel.** `decision.resolved` (`src/contracts-protocol.ts:380-389`) gains optional `principal?: Principal`: the principal of the caller that resolved the decision. `session.resume`/`decide` take it from the run options' principal (or the session's principal when the host passes none); the inline path (`assemble.ts:206`) uses the session principal. Kernel-set; never taken from tool output.
      - **Tenant query.** `PolicyDecisionQuery` (`policy/types.ts:71,83`) accepts `{ tenantId }` alone when the caller sets `scope: "tenant"`; `requireOwnership` (`policy/prepare.ts:50-61`) allows it only with that flag, so a per-user query cannot widen by mistake. The file and memory stores (`policy/store.ts:67,115`) implement it.
      - **Actor.** `sessionIdentity` (`hooks.ts:70-85`) uses `context.session.ownership` (Task 2) when the package has no `identity` option, falling back to today's `local/<principal or session id>` only for unscoped agents.
      - **Approver.** The `decision.resolved` handler (`index.ts:265-283`) records `resolvedBy` (the event's `principal`) on the approval record, beside the session actor.
      - Binding an approval to an argument digest, designated approvers and the quorum store are Phase 22 plan 271 (REPORT §7.2 "Approvals that name the approver"); this task supplies the principal they build on.
    - Performance: Unchanged.
    - Code Quality: Additive kernel field; governance reads kernel data instead of inventing identity.
    - Security: An auditor can read one tenant's ledger without knowing every session id; each resolution names a person.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/{index,hooks}.ts`, `policy/{prepare,types,store}.ts`
      - `src/contracts-protocol.ts:375-395`, `src/agent-session/session.ts:735-770`, `src/agent-session/assemble.ts:200-210`
      - `packages/extensions/governance/README.md`, `docs/events.md`
    - Options Considered:
      - Let the host write the approver into event metadata — rejected: metadata is not kernel-set, so the ledger could not trust it.
      - Allow `{ tenantId }` alone without a flag — rejected: an existing per-user query that drops `userId` by mistake would silently widen.
    - Chosen Approach:
      - A kernel-set resolver principal, an explicit tenant scope flag, and the session's ownership as actor.
    - API Notes and Examples:
      ```ts
      await ledger.query({ tenantId: "acme", scope: "tenant" });
      // record: { outcome: "allow", actor: { tenantId: "acme", userId: "u1" }, resolvedBy: { kind: "user", id: "lead-7" } }
      ```
    - Files to Create/Edit:
      - `src/contracts-protocol.ts`, `src/agent-session/session.ts`, `src/agent-session/assemble.ts`
      - `packages/extensions/governance/src/{index,hooks}.ts`, `policy/{prepare,types,store}.ts`
      - `src/__tests__/decision-resolved-principal.test.ts`, `packages/extensions/governance/src/__tests__/tenant-query.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-extensions.txt`: regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/events.md`, `packages/extensions/governance/README.md`, `CHANGELOG.md`
    - References:
      - ext-policy G5 (probe `probes/ext-policy/gov2.ts` P8); REPORT §3.3; REPORT §7.2 (approver row: remainder in plan 271)
  - Test Cases to Write:
    - `tenant_scope_query_returns_all_users_of_the_tenant` (the G5 scenario). Fails today (`accountId or userId required`).
    - `tenant_query_without_flag_is_refused`.
    - `actor_is_the_session_ownership`.
    - `resume_records_the_resolver_principal`. Fails today (actor is the session).
    - `decision_resolved_carries_kernel_principal`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — event field, query flag, record field
    - Docs pages to create/edit:
      - `docs/events.md`: `decision.resolved.principal`
      - `packages/extensions/governance/README.md`: tenant query, actor, `resolvedBy`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: Governance tokens are HMAC-SHA256 with a host key
  - Acceptance Criteria:
    - Functional:
      - `field-policy.ts`'s `sha256Hex` (`:423-432`, an unsalted 32-bit FNV-1a) is deleted. `tokenize` (`:170`) computes `HMAC-SHA256(key, value)` truncated to 32 hex characters with `node:crypto`.
      - The key comes from a governance config key `tokenKey` (an `x-prism-secret` ref, and an `x-prism-authority` key), resolved once at setup. A field policy that uses `tokenize` with no `tokenKey` fails setup with the existing config error naming the key.
      - Tokens differ from 0.15.x tokens; the CHANGELOG says stored tokens do not match old ones.
    - Performance: One HMAC per tokenized field (microseconds).
    - Code Quality: The function is named for what it does.
    - Security: Tokens are not reversible by dictionary without the key and do not collide at small scale.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/{field-policy,config}.ts`
      - `packages/extensions/governance/README.md` (field policy)
    - Options Considered:
      - Plain SHA-256 — rejected: a phone number or SSN space is small enough to hash every value.
      - Generate a key at first run — rejected: tokens must be stable across processes and hosts; the host owns the key.
    - Chosen Approach:
      - HMAC with a host-supplied key ref.
    - API Notes and Examples:
      ```jsonc
      { "tokenKey": "keyring:governance-token-key", "fields": [{ "path": "phone", "action": "tokenize" }] }
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/{field-policy,config,index}.ts`
      - `packages/extensions/governance/src/__tests__/tokenize.test.ts`: new
      - `packages/extensions/governance/README.md`, `CHANGELOG.md`
    - References:
      - ext-policy S7 (tokenize part)
  - Test Cases to Write:
    - `tokenize_is_keyed_hmac`: same value, two keys → two tokens; matches a reference HMAC. Fails today.
    - `tokenize_without_key_fails_setup`.
    - `no_collision_over_100k_values`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a required key for `tokenize`; token values change
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: `tokenKey`, tokenize
      - `CHANGELOG.md`: `## [Unreleased]`, Security (breaking for stored tokens)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 12: A two-principal conformance leg over every store and host library
  - Acceptance Criteria:
    - Functional:
      - `@arnilo/prism/testing` exports `principalIsolationConformance(adapter, options?)`. The adapter opens a client for a principal: `open(principal) → { create(), list(), read(id), resume(id), search?(query), fork?(id), delete?(id) }`; an operation the surface does not offer is left out and reported as `skipped`, never as passed.
      - The leg: principal A creates a session and runs one turn; principal B then tries list, read, resume, search, fork and delete on A's session id. Every attempt must fail with the surface's not-found error (no "forbidden", which would confirm the id exists) and leave A's session byte-identical; A can still read and resume it. Then the same with roles swapped.
      - **Stores.** `storeConformance` runs the leg over the agent API with two ownership scopes for every store: memory, JSONL, SQLite, Postgres (via `test:postgres`), extending plan 246 Task 1's `owner-scope` leg (which checks the store methods) with read, resume, fork and search through `agent.session`.
      - **Host libraries.** Each host library's test suite runs the leg through its own wire with two authenticated principals: `remote`, `a2a`, `ag-ui`, `mcp-server` (with Task 7), `acp`, `devtools`, `headless`, `channels` (two chat users). Task 1 (f) records how each authenticates; a host whose wire has no principal (stdio ACP for one user) records `skipped: "single-principal wire"` with its reason in the test.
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
      - `src/__tests__/principal-isolation-conformance.test.ts`: new (the kit against a deliberately leaky fake surface)
      - Each host library: `packages/hosts/<name>/src/__tests__/principal-isolation.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt` (`./testing`): additive; regenerate
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/testing.md`, `docs/host-security.md`, `CHANGELOG.md`
    - References:
      - REPORT §3.3 (suggestion: the conformance leg); hosts-protocol HP-08 (mcp-server leg), hosts-protocol HP-S4 (remote leg)
  - Test Cases to Write:
    - `kit_fails_a_leaky_surface`: a fake surface that lists every session fails the kit.
    - `kit_fails_on_forbidden_instead_of_not_found`.
    - `kit_reports_skipped_operations`.
    - Per store: `principal_isolation_<store>`; per host library: `principal_isolation_<host>`. Any of them failing names the surface and the operation.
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

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
