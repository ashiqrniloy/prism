# Phase 21 Part G — policy and integration packages: run and model rules that do not crash, OPA on a private host, reference stores that survive concurrency and torn writes, hooks that hold their limits, and smaller setup closures

## Objectives

- Stop `hooks.runInput` and `hooks.modelRequest` from failing every run when an inline rule names `effects`, and stop tool-only rule fields from matching a run id or a model id (`ext-policy G3`).
- Let package-config OPA reach a sidecar or cluster-internal endpoint the host names, map an SSRF refusal to a named deny with an audit record, resolve OPA headers per evaluation, and send them through the pinned fetch (`ext-policy G4`).
- Keep the reference approval store and the file ledger correct under concurrency and a torn write, and stop the file ledger from sorting the whole ledger per page (`ext-policy G6`, `P1` governance part).
- Honor OPA's `expiresAt` with a bounded decision cache (`ext-policy P2`).
- Make the `hooks-json` command timeout bound the turn, kill the whole process group, and follow the run's abort (`ext-policy H3`).
- Give `hooks-json` a fail-closed option, a private spill directory, an environment allow-list, and a deny that survives a long output (`ext-policy S5`).
- Make `hooks-json` compatible with Claude/Codex hooks files: a correct `stop_hook_active`, tool-name aliases, a warning for a matcher that matches nothing (`ext-policy H4`, REPORT §7.3 hooks-json row), and matchers compiled once (`ext-policy P1` hooks-json part).
- Stop one failed MCP OAuth record write from poisoning every later write, and stop a stray request from cancelling a loopback sign-in (`ext-policy M1`, `S8` OAuth part).
- Close the smaller keyring crypto points, and fold the two keyring stores into one body (`ext-policy S8` keyring part, simplification).
- Export suspended runs as suspended, not as errors, and stop the timeline from throwing past `maxSteps` (`ext-policy O1`, `C2`).
- Split the three setup closures and functions the review named as too tangled (`ext-policy C1`, `C2`, `C3`), and delete the duplicated and dead code the review listed for these packages.

## Expected Outcome

- `governance({ rules: [{ effects: ["write"], outcome: "deny" }], hooks: { runInput: true } })` runs. A rule applies to tool calls unless it says `on: "run"` or `on: "model"`.
- `governance({ opa: { url: "http://127.0.0.1:8181", ssrf: { allowedHostnames: ["127.0.0.1"] } } })` evaluates against the local OPA; without the allow-list the call is denied with `ERR_PRISM_OPA_SSRF_DENIED` and a ledger record.
- A reject and an approve racing on one approval request leave a record that reflects both decisions in order; the veto is not lost. A torn last line in the file ledger is moved aside and appends continue.
- A hook with `timeout: 1` that starts a background child returns after about one second, and no child process is left. A `PreToolUse` handler with `onFailure: "block"` that times out denies the call.
- A Claude `hooks.json` with `matcher: "Bash"` runs on `shell` calls; a Stop hook sees `stop_hook_active: true` only on a continuation that a Stop hook caused.
- A keychain timeout during one OAuth save does not stop the next save from being written.
- An approval flow does not raise the agent span error rate.

This plan implements roadmap **Phase 21 Part G** (entry written by plan 253 Task 2; Phase 21 does not exist in `roadmap.md` until that task lands). It is released after 0.15.0; no version bump or publish. It changes package behavior, package config, and package exports only: no kernel contract, no new package, no package move, so **there is no phase review task**. Dependencies: plan **241** (Task 5 moves `allowCommands`/`env` out of the `hooks-json` config; Task 7 rewrites the audit exporter's paging) must be in the tree before Tasks 5–8; plan **244** (Task 1 changes governance record ids; Task 2 makes `hooks-json` state per session and leaves the empty `configured(...)` blocks and `_name` to this plan; Task 3 serializes keyring writes and leaves the nine-method store body to this plan; Tasks 4–5 rewrite guardrail-packs `compile.ts`/`content.ts`) must be in the tree before Tasks 1, 3, 6–8, 10 and 13; plan **243** (session-unique tool-call ids) before Task 4. Plan **253** writes the rule "authority-granting fields come only from host or user scope"; Task 2's `opa.ssrf` and Task 7's `inheritEnv` are authority-granting, and each task follows that rule if 253 has landed (otherwise `inheritEnv` is a factory option, as below, and `opa.ssrf` is package config with a README warning). Not in this plan: `ext-policy G1, H1, H2, K1, S2, S3, S4` (plan 244), `S1, G2` (plan 241), `S6` (plan 253), `G5, S7` (plan 254), and the feature bullets (plans 271, 273, 274). `G6`'s "chain at append" is the tamper-evident ledger in plan 272. The review's probes are in a git-ignored folder, so every scenario is restated below and each defect task turns its probe into a named test first.

Cost knobs: Task 4 adds no OPA request; it removes requests while an OPA decision is fresh (bounded memory, 1,024 entries by default). Task 3 adds one rename per torn tail (rare). No new model calls.

## Tasks

- [ ] Task 1: Governance rules apply to the hook they name
  - Acceptance Criteria:
    - Functional:
      - `GovernanceRule` gains `on?: "tool" | "run" | "model"` (default `"tool"`). The inline evaluator (`createRuleEvaluator`, `packages/extensions/governance/src/hooks.ts:45-61`) considers a rule only when its `on` equals the request's kind: `tool` for `tool.call` requests, `run` for `action: "run.input"`, `model` for `action: "model.request"`.
      - `tools`, `effects`, and `scopes` are tool fields. A rule with `on: "run"` or `on: "model"` that sets any of them fails `createAgent` with `config_invalid` naming the rule index and the field. `principalKinds` and `principalIds` apply to every kind.
      - `matchesFields` reads `context.effects` only for tool requests; a run or model request carries `{ principalKind, principalId }` context (today it carries none, `index.ts:298-303`, `:312-317`, so `context.effects.includes` throws).
      - A `model` rule may set `models: string[]` (matched against `request.model.model`, the field `resource.id` holds today); a `run` rule has no subject field.
      - `default` applies per kind as today: with `default: "deny"`, a run needs an allowing `on: "run"` rule (README states this; before, only a catch-all tool rule could admit a run, and it also allowed every tool).
      - Probe `gov1.ts` P4: `rules: [{ effects: ["write"], outcome: "deny" }]`, `hooks: { runInput: true, modelRequest: true }`, `default: "allow"`, a mock provider that calls `read_file`. The run completes and `read_file` executes (today every run fails with `undefined is not an object (evaluating 'context.effects.includes')`).
    - Performance: One string comparison per rule per evaluation.
    - Code Quality: One `ruleApplies(rule, kind)` check; no second evaluator.
    - Security: A tool rule can no longer allow or deny a run by accident; `default: "deny"` still denies a run with no `run` rule.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/hooks.ts:12-61` (`GovernanceCallContext`, `matchesFields`, `createRuleEvaluator`), `:97-110` (`toolCallRequest`)
      - `packages/extensions/governance/src/index.ts:296-322` (run and model requests without `context`)
      - `packages/extensions/governance/src/config.ts:20-33` (`GovernanceRule`), `:120-140` (rule schema)
      - `packages/extensions/governance/README.md` (rules, `hooks`)
    - Options Considered:
      - Skip tool-only fields for non-tool requests and keep matching the rest (the review's minimal fix) — rejected: a rule with only `principalIds` would still allow every run and every tool at once, which is the same overreach.
      - Separate `runRules` and `modelRules` arrays — rejected: two more top-level fields for what one selector expresses; first-match order across kinds would be lost.
    - Chosen Approach:
      - A per-rule `on` selector with load-time validation of fields that cannot apply.
    - API Notes and Examples:
      ```jsonc
      { "default": "deny", "hooks": { "runInput": true },
        "rules": [ { "on": "run", "principalKinds": ["user"], "outcome": "allow" },
                   { "effects": ["write"], "outcome": "approval" } ] }
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/hooks.ts`, `config.ts` (type and schema), `index.ts` (request contexts)
      - `packages/extensions/governance/src/__tests__/rule-kinds.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: `GovernanceRule` gains `on?`, `models?` (additive); regenerate with `bun scripts/release.mjs gate --update-baseline`, record the diff in the task note
      - `packages/extensions/governance/README.md`, `CHANGELOG.md`
    - References:
      - `ext-policy G3`; probe `probes/ext-policy/gov1.ts` (P4)
  - Test Cases to Write:
    - `run_input_with_effects_rule_does_not_crash` (probe P4): fails on today's code with the `context.effects` TypeError.
    - `tool_rule_does_not_admit_a_run`: `default: "deny"`, one tool rule `{ tools: ["read_file"], outcome: "allow" }`, `runInput: true` → the run is rejected; fails on today's code, where `tools` is matched against the run id only by accident.
    - `run_rule_admits_a_run_and_not_a_tool`, `model_rule_matches_model_id`.
    - `run_rule_with_tool_field_fails_the_load`: `{ on: "run", effects: ["write"] }` → `config_invalid` at `/rules/0/effects`.
    - Package conformance for governance passes; `examples/governance-deny.ts` and `examples/enterprise-policy-audit.ts` run under `examples_demos_run_to_completion_and_emit_no_secret`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a rule field and rule scope
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: the rules table (`on`, `models`), the run/model hooks paragraph
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: OPA on a host-named private endpoint, a named SSRF deny, and headers that rotate
  - Acceptance Criteria:
    - Functional:
      - `GovernanceOpaConfig` gains `ssrf?: { allowedHostnames?: string[]; allowedCidrs?: string[] }` (each at most 32 entries), passed to `createOpaPolicyEvaluator({ ssrf })` as the kernel `SsrfPolicy` (`src/media-types.ts:14-29`). `denyPrivateHosts` is not exposed: a host names the endpoint it trusts, it does not switch the check off.
      - An SSRF refusal (`MediaContentError` from `assertSsrfAllowedUrl` at `policy/opa.ts:190` or from `pinnedFetch`) becomes `PolicyError` code `ERR_PRISM_OPA_SSRF_DENIED` inside `callOpa`, so `handleFailure` (`opa.ts:348-354`) maps it to `{ outcome: "deny", reason: "ERR_PRISM_OPA_SSRF_DENIED: OPA endpoint host is not allowed" }` and the governance wrapper writes a ledger record. Today it is rethrown, the tool call is denied "policy evaluation failed", and no record is written.
      - OPA headers are resolved through `prism.credentials.resolve` on each evaluation instead of once at setup (`index.ts:109-121`, `:127`). An unresolvable header ref denies the call with `ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE` and a record; the ref name appears in the reason, never a value.
      - The header-injecting fetch wraps the pinned fetch. Today, with `headers` set, `buildEvaluator` passes the global `fetch` (`index.ts:133-137`), so the request skips DNS pinning (`opa.ts:231-240`); found while verifying this finding, not in the review.
      - Probe `gov2.ts` P5: an OPA stub on `http://127.0.0.1:<port>` returning `{ result: true }`. Without `ssrf`, the evaluation returns a deny with the named code (today it throws `MediaContentError: host 127.0.0.1 is not allowed`). With `ssrf: { allowedHostnames: ["127.0.0.1"] }` it returns `allow`.
    - Performance: One credentials resolve per evaluation (the credentials slot's own caching applies); no extra request.
    - Code Quality: The SSRF mapping lives in `opa.ts` beside the other transport codes; `OPA_FAILURE_CODES` in `index.ts` gains the new code.
    - Security: The allow-list is exact hosts or CIDRs named by the host; metadata names stay denied (`src/media-types.ts:89-98`). OPA header values never appear in errors, events, or records. `opa.ssrf` grants network reach, so it follows plan 253's host-or-user-scope rule when that has landed.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/index.ts:103-149` (`opaDecisionUrl`, `resolveHeaders`, `buildEvaluator`)
      - `packages/extensions/governance/src/policy/opa.ts:63-70` (`OpaFetchError`), `:180-218` (`callOpa`), `:221-306` (`createOpaPolicyEvaluator`, `pinnedEvaluateFetch`), `:308-354` (`retryingCall`, `handleFailure`)
      - `src/media-types.ts:14-29`, `:62-106` (`SsrfPolicy`, `assertSsrfAllowedUrl`)
      - `packages/extensions/governance/src/config.ts:35-45`, `:149-164`
    - Options Considered:
      - `opa.allowPrivateNetwork: true` (the review's first suggestion) — rejected: it opens every private address to the configured URL's DNS answers; an exact host or CIDR list does not.
      - Let the host inject `fetch` through config — rejected: config is JSON; a host that needs a custom fetch already uses `createOpaPolicyEvaluator` directly.
      - Cache resolved headers for a TTL — rejected: the credentials slot is the cache owner; a second cache would hide a rotation.
    - Chosen Approach:
      - Exact allow-list passed to the existing SSRF policy, a named deny, per-evaluation header resolution over the pinned fetch.
    - API Notes and Examples:
      ```jsonc
      { "opa": { "url": "http://opa.policy.svc.cluster.local:8181", "path": "v1/data/prism/allow",
                 "ssrf": { "allowedHostnames": ["opa.policy.svc.cluster.local"] },
                 "headers": { "authorization": { "ref": "env:OPA_TOKEN", "prefix": "Bearer " } } } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/index.ts`, `config.ts`, `policy/opa.ts`
      - `packages/extensions/governance/src/policy/__tests__/opa.test.ts`, `src/__tests__/package.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive `GovernanceOpaConfig.ssrf`); regenerate and record the diff
      - `packages/extensions/governance/README.md`, `CHANGELOG.md`
    - References:
      - `ext-policy G4`; probe `probes/ext-policy/gov2.ts` (P5); REPORT §3.2 (plan 253 rule)
  - Test Cases to Write:
    - `opa_loopback_without_allow_list_is_a_named_deny` (probe P5): fails on today's code, which throws `MediaContentError`.
    - `opa_loopback_with_allowed_hostname_evaluates`.
    - `opa_ssrf_deny_writes_a_ledger_record`: with `audit`, the record's reason carries the code.
    - `opa_headers_resolve_per_evaluation`: a credential changed between two calls is sent on the second; fails on the setup-time resolve.
    - `opa_headers_use_pinned_fetch`: a hostname that resolves to a private address is refused with headers set; fails on today's global `fetch`.
    - `opa_unresolvable_header_ref_denies_without_value`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field, a deny code, header resolution
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: the `opa` table (`ssrf`), failure codes, header rotation
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed (Security note for the pinned fetch)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: Reference approval store and file ledger survive concurrency, torn writes, and large ledgers
  - Acceptance Criteria:
    - Functional:
      - Memory approval store (`policy/approvals.ts:585-608`): `decide`, `revoke`, and `consume` re-read the record after `prepareApprovalDecision`'s `await` and apply the transition only when the record's `revision` still equals the one they prepared from; otherwise they prepare again from the current record (at most 8 attempts, then `ERR_PRISM_POLICY_CONFLICT`). Probe `gov2.ts` P7: a `reject` by alice and an `approve` by bob race on one request with quorum 1 and an authority whose `resolveRoles` waits 5 ms. The final record holds both decisions in the order they were applied and its status follows the first applied decision's rule (a reject is terminal); today both calls succeed, the final status is `approved`, and the reject is gone.
      - File ledger (`policy/store.ts:79-120`):
        - A torn tail (a last line that does not parse and is not newline-terminated) is moved to `<path>.torn` (appended), the file is truncated to its last complete line, one `warn` goes to the store's `onWarning` option (count of bytes, never the fragment), and the append continues. A line that does not parse in the middle of the file still fails the load with `ERR_PRISM_POLICY_LEDGER_CORRUPT` naming the line number. Probe `gov2.ts` P9: after a torn second line, the next append succeeds (today every append throws `SyntaxError`, and with required audit every tool call is denied).
        - The file is created `0600` and its directory `0700`; an existing file with group or other bits gets a `warn` once.
        - Appends in one process run one at a time; the README says the file ledger is single-process (a multi-process ledger is plan 272's SQLite/Postgres backend).
        - Records are kept in append order per ownership key (`tenantId` + `accountId`/`userId`), with an id → position map. `query` walks only that owner's list; a cursor is resolved by the map. Today every page filters and sorts the whole ledger (`store.ts:28-48`). Ordering stays `createdAt` then `id`; appends whose `createdAt` is older than the owner's last record are inserted in place.
      - The memory ledger uses the same per-owner index.
    - Performance: `query` is O(page + log n) per owner instead of O(n log n) over all owners; one extra rename only when a torn tail exists.
    - Code Quality: One `ownerIndex` shared by both ledger stores; one `tornTail(text)` helper. The approval store's retry is one loop around the existing prepare/transition pair.
    - Security: A veto is never lost; the ledger file is private; a torn tail no longer turns required audit into a denial of every call.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/policy/approvals.ts:551-669` (memory store)
      - `packages/extensions/governance/src/policy/store.ts` (whole file), `policy/prepare.ts:150-162` (`requireOwnership`, `ownershipMatches`)
      - `plans/246-…md` Task 6 (the JSONL session store's torn-tail repair: same rule, separate package, so no shared import)
    - Options Considered:
      - A per-record mutex in the memory approval store — rejected: the authority call is the await that opens the race, and holding a lock across a host callback can deadlock a host that calls back into the store.
      - Skip a torn line silently on load — rejected: the fragment may be the only copy of a decision; the sidecar keeps it for an operator.
      - A cross-process file lock — rejected: the reference ledger is a single-process adapter by design; plan 272 adds database backends.
    - Chosen Approach:
      - Compare-and-set with re-prepare; torn-tail repair with a sidecar; private file modes; a per-owner index.
    - API Notes and Examples:
      ```ts
      createFilePolicyDecisionStore({ path, onWarning: (w) => log.warn(w.code) }); // w.code: "ledger_torn_tail" | "ledger_mode"
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/policy/approvals.ts`, `policy/store.ts`, `policy/errors.ts` (codes), `policy/types.ts` (`onWarning` option)
      - `packages/extensions/governance/src/policy/__tests__/approvals.test.ts`, `policy/__tests__/policy.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive `onWarning`); regenerate and record the diff
      - `packages/extensions/governance/README.md`, `CHANGELOG.md`
    - References:
      - `ext-policy G6`, `ext-policy P1` (governance store part); probe `probes/ext-policy/gov2.ts` (P7, P9)
  - Test Cases to Write:
    - `approval_concurrent_reject_and_approve_keeps_both` (probe P7): fails on today's store.
    - `approval_conflict_after_eight_attempts_is_named`.
    - `file_ledger_torn_tail_is_moved_aside` (probe P9): fails on today's `JSON.parse` throw.
    - `file_ledger_corrupt_middle_line_fails_with_line_number`.
    - `file_ledger_is_0600` (skipped on win32, counted by the skip manifest).
    - `ledger_query_reads_only_the_owner`: 10,000 records over 100 owners; a page for one owner touches at most that owner's records (instrumented index), and ordering equals today's sort.
    - The existing `policy.test.ts` and `approvals.test.ts` suites pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — store options, error codes, file modes
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: reference stores ("Cost, security, and failure behavior")
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: OPA decisions are cached while OPA says they are fresh
  - Acceptance Criteria:
    - Functional:
      - Precondition: plan 243 (session-unique call ids) is in the tree; the cache key does not use call ids.
      - When the mapped decision carries `expiresAt` (already parsed by `defaultOpaMapDecision`, `opa.ts:94-130`, and unused), the evaluator caches it under the canonical JSON of the OPA input document until `expiresAt` or `opa.cacheMaxAgeMs` (default 60,000), whichever is earlier. A decision without `expiresAt` is not cached.
      - The cache holds at most `opa.cacheMaxEntries` entries (default 1,024; `0` disables caching); past it, the least recently used entry is dropped.
      - A cache hit still goes through governance's audit append; the record carries the evidence ref `opa_cache:hit`.
      - A failure or a `deny` produced by `handleFailure` is never cached.
    - Performance: A fresh decision costs a map lookup and one canonical-JSON serialization instead of an HTTP round trip.
    - Code Quality: The cache lives in `createOpaPolicyEvaluator`, so a host using the library gets it too; the key is the input document after `mapInput`, so a custom `mapInput` is respected.
    - Security: A cached decision never outlives OPA's own `expiresAt`; the input document holds no arguments (the default `mapInput` sends none, `opa.ts:72-87`), so the key carries no payload.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/policy/opa.ts:72-130`, `:221-306`
      - `packages/extensions/governance/src/policy/canonical.ts` (canonical JSON)
      - `packages/extensions/governance/src/policy/types.ts` (`PolicyEvaluateResult.expiresAt`)
    - Options Considered:
      - Batch the calls of one round into one OPA request — rejected: the kernel gates calls one by one through `tool.call`; batching would need a kernel change for a package optimisation.
      - Cache every allow for a fixed TTL — rejected: a policy author who did not set `expiresAt` did not consent to staleness.
    - Chosen Approach:
      - Cache only what OPA marks fresh, bounded, with each hit still audited.
    - API Notes and Examples:
      ```jsonc
      { "opa": { "url": "https://opa:8181", "cacheMaxEntries": 2048, "cacheMaxAgeMs": 30000 } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/policy/opa.ts`, `index.ts`, `config.ts`
      - `packages/extensions/governance/src/policy/__tests__/opa.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive options); regenerate and record the diff
      - `packages/extensions/governance/README.md` (cost and staleness of the cache), `CHANGELOG.md`
    - References:
      - `ext-policy P2`; REPORT §4 (Governance OPA row)
  - Test Cases to Write:
    - `opa_fresh_decision_is_served_from_cache`: two evaluations with equal input before `expiresAt` make one HTTP request; fails on today's code (two).
    - `opa_decision_without_expiry_is_not_cached`, `opa_cache_respects_max_age`, `opa_cache_is_bounded`, `opa_failure_is_not_cached`.
    - `opa_cache_hit_is_audited`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — two config fields, fewer OPA requests
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Audit export — the verifier pins its hash, and `exportNext` is split along its seams
  - Acceptance Criteria:
    - Functional:
      - Precondition: plan 241 Task 7 (`ext-policy G2`, the held tail and `pageOffset`) is in the tree.
      - `verifyAuditBatch` takes `signatureAlgorithm` from its input (default `"sha256"`), not from the artifact (`audit-export.ts:613`, `artifact.signature.algorithm ?? "sha256"`). An artifact that names a different algorithm fails with `signature algorithm mismatch`.
      - `exportNext` (`audit-export.ts:378-485`) becomes a sequence of named steps with unchanged behavior: `readPage` (source read, held tail, `pageOffset`), `buildBatch` (records, sequence, chain, byte and record cuts), `signAndWrite` (signature, WORM write and ack check), `deliver` (SIEM), `commitCursor`. Each is a module-level function with its own tests; `exportNext` reads top to bottom.
    - Performance: Unchanged.
    - Code Quality: No behavior change in the split; the existing `audit-export.test.ts` passes unmodified apart from the verifier case.
    - Security: An attacker who can rewrite an artifact cannot downgrade the hash the verifier uses.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/policy/audit-export.ts:61-111`, `:272-485`, `:560-695`
      - `plans/241-…md` Task 7
    - Options Considered:
      - Leave `exportNext` whole after 241 — rejected: G2 lived in its seams (REPORT §5); a split lets each seam be tested alone.
      - Accept a list of allowed algorithms in the verifier — rejected: one signer, one algorithm; a list invites the downgrade back.
    - Chosen Approach:
      - Pin the hash in the verifier input; split by step.
    - API Notes and Examples:
      ```ts
      verifyAuditBatch({ artifactBytes, publicKey, signatureAlgorithm: "sha256" });
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/policy/audit-export.ts`
      - `packages/extensions/governance/src/policy/__tests__/audit-export.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive input field); regenerate and record the diff
      - `packages/extensions/governance/README.md` (verifier input), `CHANGELOG.md`
    - References:
      - `ext-policy S8` (audit-export part), `ext-policy C3`; plan 241 Task 7
  - Test Cases to Write:
    - `verifier_rejects_artifact_naming_another_hash`: an artifact signed with `sha512` and labelled so fails under the default input; fails on today's code, which follows the artifact.
    - `read_page_holds_the_tail`, `build_batch_cuts_on_bytes_and_records`, `commit_cursor_only_after_ack`: one test per extracted step.
    - The existing audit-export suite passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — verifier input
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: Governance cleanup — one validator, no deprecated exports, no unused parameters
  - Acceptance Criteria:
    - Functional:
      - The three byte/text validators (`policy/prepare.ts:40-48` `utf8Bytes`/`requireNonEmpty`, `policy/approvals.ts:544-549` `text`, `identity/index.ts:307` `byteLength`) become one `boundedText(value, label, maxBytes, codes)` in `policy/limits.ts`. Each caller keeps its own error codes (prepare: `VALIDATION` for empty, `BOUNDS` for size; approvals: `VALIDATION` for both); tests pin them.
      - `governancePackage` (`index.ts:353-358`) and `GovernanceEvaluation` (`hooks.ts:87-95`), both marked deprecated "removed at the next breaking cut", are deleted. `closeApproval`'s unused `_context` parameter (`index.ts:184`) is removed. The duplicated comment at `field-policy.ts:144-147` is removed.
      - The retirement sweep: `bun scripts/retired-names.mjs --generate` picks up `governancePackage`; `scripts/retired-names.test.mjs` passes.
    - Performance: n/a — no runtime change.
    - Code Quality: One validator; no aliases for the removed exports.
    - Security: n/a — validation rules and codes are unchanged.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/policy/prepare.ts:36-48`, `policy/approvals.ts:520-549`, `identity/index.ts:300-312`, `field-policy.ts:140-150`, `index.ts:174-204`, `:350-358`, `hooks.ts:87-95`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt:436` (`./governance governancePackage`)
      - `docs/_evidence/dead-export-verification-2026-09-03.md` (the deprecation record)
    - Options Considered:
      - Keep the deprecated exports until a later cut — rejected: they are marked for removal at the next breaking cut, and Phase 21 ships after 0.15.0 with no version bump of its own. If the owner rules that the next release after 0.15.0 is not a breaking cut, this task keeps the two exports and does only the validator, comment, and parameter changes; the executor asks before deleting.
    - Chosen Approach:
      - Merge validators with per-caller codes; delete the dead exports with a baseline regeneration and a sweep.
    - API Notes and Examples:
      ```ts
      boundedText(value, "approval tenant", max, { empty: "ERR_PRISM_POLICY_VALIDATION", size: "ERR_PRISM_POLICY_VALIDATION" });
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/policy/{limits,prepare,approvals}.ts`, `identity/index.ts`, `field-policy.ts`, `index.ts`, `hooks.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: removes `./governance governancePackage`; regenerate with `bun scripts/release.mjs gate --update-baseline` and attribute the removal to this plan in the task note
      - `scripts/retired-names.json` via `bun scripts/retired-names.mjs --generate`
      - `packages/hosts/host-builder/data/api.json` regenerated with `bun scripts/host-builder-index.mjs` if it lists `governancePackage`
      - `CHANGELOG.md` (Removed)
    - References:
      - `ext-policy` simplification items (governance bullet)
  - Test Cases to Write:
    - `bounded_text_keeps_caller_codes`: one case per former validator.
    - `no_retired_name_in_live_tree` (`scripts/retired-names.test.mjs`) passes with `governancePackage` in the sweep.
    - The governance suites pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — two deprecated exports removed
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Removed
      - `packages/extensions/governance/README.md`: only if it names `governancePackage` (grep at execution)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: hooks-json command handlers — the timeout bounds the turn, the whole group is killed, and the run's abort reaches the hook
  - Acceptance Criteria:
    - Functional:
      - `runCommandHandler` (`handlers/command.ts:169-238`) spawns with `detached: true` on POSIX, so the hook leads its own process group. On timeout it sends `SIGKILL` to the group (`process.kill(-pid, "SIGKILL")`) and resolves at once with `timedOut: true`; it does not wait for `close`. Today it kills only the direct child and resolves on `close`, which waits for every process holding the pipes.
      - `CommandHandlerOptions` gains `signal?: AbortSignal`. The compiler passes the hook context's signal (`HookContext.signal`, available on `tool.call`, `tool.result`, `run.input`, `run.end`). On abort the group is killed and the outcome is `failed` with reason `aborted`; no decision is taken from a partial output.
      - On Windows (`detached` does not create a group), the handler kills the child with `taskkill /T /F /PID` when available, else the child only, and the README says so.
      - Probe `hk1.ts`: `{ command: "bash", args: ["-c", "sleep 6 & wait"], timeout: 1 }` returns in under 1,500 ms with `timedOut: true`, and no `sleep` process remains (today it returns after 6,020 ms).
      - The default `timeout` stays 600 s (Claude/Codex convention, `DEFAULT_HANDLER_TIMEOUT_SECONDS`); kernel-wide hook time limits are plan 276 (`kernel-run K8`).
    - Performance: The timer bounds the wait; no extra process.
    - Code Quality: One `killTree(child, signal)` local helper; the package keeps no dependency on `@arnilo/prism-tools` (the coding package has the same pattern at `packages/tools/coding/src/agent/shell.ts:198`).
    - Security: A hook cannot hold a turn past its timeout by forking; an aborted run leaves no hook processes.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/hooks-json/src/handlers/command.ts:41-57`, `:168-238`
      - `packages/extensions/hooks-json/src/compile.ts:236-245` (`invoke`)
      - `src/hooks/types.ts:27-43` (`HookContext.signal`)
      - `packages/tools/coding/src/agent/shell.ts:190-200`, `packages/hosts/driver-process/src/abort.ts:20-70` (process-group kill precedents)
    - Options Considered:
      - Resolve on the timer but keep killing only the child — rejected: grandchildren survive and keep running with the parent's environment.
      - Lower the default timeout — rejected: the 600 s default matches the files this package reads; the host sets `timeout` per handler.
    - Chosen Approach:
      - Process group, resolve on the timer, abort-aware.
    - API Notes and Examples:
      ```ts
      await runCommandHandler(handler, input, { cwd, env, signal: context.signal });
      ```
    - Files to Create/Edit:
      - `packages/extensions/hooks-json/src/handlers/command.ts`, `compile.ts`
      - `packages/extensions/hooks-json/src/__tests__/command-timeout.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive `signal`); regenerate and record the diff
      - `packages/extensions/hooks-json/README.md`, `CHANGELOG.md`
    - References:
      - `ext-policy H3`; probe `probes/ext-policy/hk1.ts`; plan 276 (`kernel-run K8`)
  - Test Cases to Write:
    - `hook_timeout_returns_on_the_timer` (probe hk1): fails on today's code (about 6 s).
    - `hook_timeout_kills_grandchildren`: the background `sleep`'s pid (written to a temp file by the hook) is gone after return.
    - `hook_abort_kills_the_group_and_takes_no_decision`: a `PreToolUse` hook that prints a deny after 2 s, aborted at 100 ms, produces no deny and no process.
    - The existing `compile.test.ts` and `package.test.ts` pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — timeout and abort semantics
    - Docs pages to create/edit:
      - `packages/extensions/hooks-json/README.md`: the `timeout` sentence and "Cost, security, and failure behavior"
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: hooks-json — fail closed on request, a private spill directory, an environment allow-list, and a long deny that still denies
  - Acceptance Criteria:
    - Functional:
      - Preconditions: plan 241 Task 5 (trust fields are factory options) and plan 244 Task 2 (per-session state) are in the tree.
      - Handlers gain `onFailure?: "continue" | "block"` (default `"continue"`, the Claude/Codex behavior). With `"block"`, a handler that times out, cannot spawn, exits with a code other than 0 or 2, or whose output is truncated, blocks: a `PreToolUse` call is denied (`hooks-json denied: <handler> failed (<reason>)`), a `UserPromptSubmit` run is rejected, a `PostToolUse` result is withheld, a `Stop` hook continues the run once with the failure as the reason. Today every failure is a warning and the call passes (`compile.ts:274-282`).
      - Output truncation is a failure (`reason: output exceeded maxOutputChars`), not an empty decision. Today a deny printed longer than `maxOutputChars` is cut, fails to parse, and reads as "no opinion" (`command.ts:210-215`, `:113-128`).
      - The spill directory for oversized `additionalContext` is created once per agent with `mkdtemp(<tmpdir>/prism-hooks-)` at mode `0700`; each spilled file is written `0600` with `wx`. It is removed on `prism.onDispose`. `hookOutputDir` (a factory option, `compile.ts:53`) still overrides it; the package then creates the directory `0700` if missing and refuses a directory that is group- or world-writable or a symlink (load fails naming the option). Today the default is the fixed `<tmpdir>/hook_outputs`, created with default modes and pre-creatable by another local user (`async-queue.ts:24-37`).
      - Command hooks get a base environment, not the whole parent environment (`command.ts:201`): `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TZ`, `TERM`, `TMPDIR`, `PWD`, plus the factory `env` (plan 241 Task 5). A new factory option `inheritEnv?: "all" | readonly string[]` adds names or restores the old behavior; it is a factory option (host code), never file config.
    - Performance: One `mkdtemp` per agent; the environment is built once at setup.
    - Code Quality: `emptyOutcome` is defined once (today in `handlers/command.ts:55` and `handlers/mcp.ts:76`); the failure-to-decision mapping is one function used by every event.
    - Security: A hook that fails can be made to fail closed; spilled hook output is private to the agent's user; a hook receives no parent secret unless the host names it.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/hooks-json/src/compile.ts:47-70` (`HooksJsonOptions`), `:247-311` (`runHandlers`), `:417-437` (`Stop`)
      - `packages/extensions/hooks-json/src/handlers/command.ts:55-57`, `:113-159`, `:197-215`; `handlers/mcp.ts:70-80`
      - `packages/extensions/hooks-json/src/async-queue.ts` (whole file); `src/packages/api.ts:272` (`onDispose`)
      - `plans/241-…md` Task 5 (factory-only trust fields)
    - Options Considered:
      - Make `"block"` the default for `PreToolUse` — rejected as a silent default change for files written for Claude and Codex, which continue on a non-blocking error; recorded as an owner question in the task note before execution (the README states the choice either way).
      - Keep inheriting the whole environment and document it — rejected: the review's fix; a hook that needs a variable names it in `inheritEnv` or `env`.
      - Put `inheritEnv` in config — rejected: it grants a file the parent's secrets, the S1 class plan 241 closed.
    - Chosen Approach:
      - Opt-in fail-closed per handler, truncation as failure, a private per-agent directory, a base environment with a host-only widening.
    - API Notes and Examples:
      ```jsonc
      { "PreToolUse": [{ "matcher": "shell", "hooks": [{ "type": "command", "command": "./scripts/policy.sh", "onFailure": "block" }] }] }
      ```
      ```ts
      hooksJson({ config, allowCommands, env, inheritEnv: ["GIT_DIR", "SSH_AUTH_SOCK"] });
      ```
    - Files to Create/Edit:
      - `packages/extensions/hooks-json/src/{compile,schema,index,async-queue}.ts`, `handlers/{command,mcp}.ts`
      - `packages/extensions/hooks-json/src/__tests__/failure-policy.test.ts`: new; `schema.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (`onFailure`, `inheritEnv`; `defaultHookOutputDir` changes meaning: kept as a function returning the per-agent directory, or removed if no caller remains — `graft callers defaultHookOutputDir --depth all` at execution; a removal goes through `retired-names`)
      - `examples/hooks-json.ts` only if it relies on an inherited variable (run it under the examples gate)
      - `packages/extensions/hooks-json/README.md`, `docs/migration.md` (post-0.15.0 section: base environment), `CHANGELOG.md`
    - References:
      - `ext-policy S5`; REPORT §3.8 (fail-open defaults); `ext-policy` simplification (`emptyOutcome` duplicated)
  - Test Cases to Write:
    - `pre_tool_use_timeout_passes_by_default`: guards the compatible default.
    - `pre_tool_use_timeout_blocks_with_on_failure_block`: fails on today's code.
    - `truncated_deny_is_a_failure`: a deny JSON longer than `maxOutputChars` blocks with `onFailure: "block"` and warns without it; fails on today's silent pass.
    - `spill_directory_is_private_and_per_agent`: mode `0700`, files `0600`, two agents get two directories, the directory is gone after `dispose`.
    - `host_output_dir_that_is_world_writable_fails_the_load`.
    - `hook_env_excludes_unlisted_parent_variables`: `SECRET_TOKEN` in the parent is absent in the hook; present with `inheritEnv: ["SECRET_TOKEN"]`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a handler field, a factory option, environment and spill behavior
    - Docs pages to create/edit:
      - `packages/extensions/hooks-json/README.md`
      - `docs/migration.md`: the hook environment change
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: hooks-json — Claude/Codex compatibility: `stop_hook_active`, tool-name aliases, a warning for a matcher that matches nothing, and matchers compiled once
  - Acceptance Criteria:
    - Functional:
      - The `Stop` input sets `stop_hook_active: payload.continuations > 0` and `turn: payload.turn` (`RunEndPayload`, `src/hooks/types.ts:141-152`). Today it sends `history.length > 0` for both meanings (`compile.ts:425`), so the flag is true on every Stop and a hook that follows the convention ("exit early when already continuing") never blocks. Claude Code's hooks reference defines the field as "true when Claude Code is already continuing as a result of a stop hook" (code.claude.com/docs/en/hooks, Stop hook input, read 2026-12-05).
      - Matching uses an alias table: a call to a Prism tool is matched against its name and its Claude name — `shell`↔`Bash`, `read`↔`Read`, `write`↔`Write`, `edit`↔`Edit` and `MultiEdit`, `glob`↔`Glob`, `grep`↔`Grep`, `web_fetch`↔`WebFetch`, `web_search`↔`WebSearch`, `delegate`↔`Task`. `matcher: "Write|Edit"` matches `write` and `edit` calls.
      - On the first `run.started`, each literal matcher alternative that equals neither a registered tool name (`prism.tools.list()`) nor an alias gets one `matcher_matches_nothing` warning naming it. Regex matchers are not checked.
      - `tool_input` keys stay Prism's (`path`, not `file_path`); the README says so next to the alias table, because a Claude hook that reads `.tool_input.file_path` sees nothing.
      - Matchers are compiled once at setup into the definition objects; `runHandlers` no longer calls `compileMatcher` per event (`compile.ts:260`).
      - The empty `if (configured("PreToolUse")) {}` and `if (configured("PostToolUse")) {}` blocks (`compile.ts:313-319`) and the unused `_name` (`:217`) are deleted.
    - Performance: Matcher compilation moves from per event to per load.
    - Code Quality: The alias table is data in `matchers.ts` with one test per row.
    - Security: A hooks file written for Claude no longer silently guards nothing; the warning names the dead matcher.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/hooks-json/src/compile.ts:203-262`, `:313-330`, `:363-437`; `src/matchers.ts`
      - `src/hooks/types.ts:141-152` (`RunEndPayload.continuations`, `turn`)
      - Claude Code hooks reference and hooks guide via Context7 `/websites/code_claude` (matchers `Edit|Write`, Stop `stop_hook_active`), read 2026-12-05
      - Tool names: `packages/tools/coding/src/agent/{shell,read,write,edit,glob,grep}.ts`, `packages/tools/web/src` (`web_fetch`, `web_search`), `packages/extensions/delegate/src/tools.ts` (`delegate`)
    - Options Considered:
      - Rename matchers in the file at load (rewrite `Bash` to `shell`) — rejected: a regex matcher cannot be rewritten safely; matching against both names covers literals and regexes.
      - Map `tool_input` keys to Claude's names — rejected for this task: the coding tools' argument shapes differ beyond renames (`edit` takes an edit list); recorded in Further Actions if a user asks.
    - Chosen Approach:
      - Correct flag from the kernel's counter, alias matching, a dead-matcher warning, compile once.
    - API Notes and Examples:
      ```jsonc
      { "PreToolUse": [{ "matcher": "Write|Edit", "hooks": [{ "type": "command", "command": "./scripts/check-path.sh" }] }] } // runs on write and edit
      ```
    - Files to Create/Edit:
      - `packages/extensions/hooks-json/src/{compile,matchers}.ts`
      - `packages/extensions/hooks-json/src/__tests__/compat.test.ts`: new
      - `packages/extensions/hooks-json/README.md`, `CHANGELOG.md`
    - References:
      - `ext-policy H4`; REPORT §7.3 (hooks-json row: aliases, `onFailure: "block"` in Task 8, `stop_hook_active`); `ext-policy P1` (hooks-json matcher part); `ext-policy` simplification (`configured(...)` blocks, `_name`, left by plan 244 Task 2)
  - Test Cases to Write:
    - `stop_hook_active_false_on_first_stop_true_on_continuation`: a Stop hook that blocks unless `stop_hook_active` is true blocks once, then the run ends; fails on today's code (the flag is always true, so the hook never blocks).
    - `claude_matcher_bash_runs_on_shell`, `claude_matcher_write_edit_runs_on_write_and_edit`.
    - `matcher_that_matches_nothing_warns_once`.
    - `matchers_compiled_once`: `compileMatcher` is called once per definition across ten events (spy).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — matcher semantics and the Stop input
    - Docs pages to create/edit:
      - `packages/extensions/hooks-json/README.md`: the alias table, `tool_input` key note, `stop_hook_active`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 10: MCP OAuth — one failed write does not poison the next, and a stray request does not cancel sign-in
  - Acceptance Criteria:
    - Functional:
      - `loadMcpOAuthSessionState` (`packages/extensions/mcp/src/oauth-state.ts:72-110`) chains each write on `writes.catch(() => undefined)`, so a rejected `slot.store` fails only its own `save`. The rejected save still rejects its caller, and the package notes a `warn` naming the server and `ERR_PRISM_MCP_OAUTH_TOKEN_STORE`, never a token. `clear("all")` follows the same rule.
      - The loopback callback listener (`oauth-callback.ts:117-136`) answers a request whose `state` does not match, or that arrives before sign-in started, with `400` and keeps listening; only a request with the expected `state` (or an `error` with the expected `state`) settles the sign-in.
      - Backlog: the executor removes the entries "Loopback OAuth callback listener for `/mcp login`" and "MCP OAuth tokens through the credentials slot" from `plans/backlog.md` (both implemented: `oauth-callback.ts`, `oauth-state.ts`, `package.ts:191-239`; the review found them stale) and names them in the task note.
    - Performance: n/a — one promise chain per state.
    - Code Quality: No change to the record format.
    - Security: A refreshed rotating token is stored even after an earlier keychain failure; a local page cannot cancel a sign-in on the reused port.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/mcp/src/oauth-state.ts:60-115`, `oauth-callback.ts:95-145`, `package.ts:191-239`, `:280-380`
      - `plans/backlog.md:83-90`, `:724-730`
    - Options Considered:
      - Retry a failed write — rejected: the next save carries the newer record anyway; a retry loop on a locked keychain adds latency to every refresh.
    - Chosen Approach:
      - Isolate failures in the write chain; ignore mismatched callbacks.
    - API Notes and Examples:
      ```ts
      writes = writes.catch(() => undefined).then(() => slot.store(ref, mcpOAuthRecordToSecret(candidate)));
      ```
    - Files to Create/Edit:
      - `packages/extensions/mcp/src/oauth-state.ts`, `oauth-callback.ts`
      - `packages/extensions/mcp/src/__tests__/oauth-package.test.ts`, `auth.test.ts`
      - `plans/backlog.md` (two stale entries removed, named in the note)
      - `packages/extensions/mcp/README.md` (callback behavior), `CHANGELOG.md`
    - References:
      - `ext-policy M1`, `ext-policy S8` (OAuth callback part)
  - Test Cases to Write:
    - `oauth_write_failure_does_not_poison_later_writes`: the slot rejects the first `store`, accepts the second; the second `saveTokens` lands; fails on today's chain.
    - `oauth_callback_ignores_wrong_state_and_keeps_listening`: a request with a wrong `state` gets 400, then the right one completes sign-in; fails on today's single-shot listener.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — failure isolation and callback behavior
    - Docs pages to create/edit:
      - `packages/extensions/mcp/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: Keyring — crypto details and one store body
  - Acceptance Criteria:
    - Functional:
      - Precondition: plan 244 Task 3 (serialized writes, lock file, reload-and-merge) is in the tree.
      - `encryptWithHostKms` (`kms.ts:32-56`) zeroes the DEK in a `finally`, so a throwing `wrapKey` leaves no key in memory.
      - Both envelopes bind associated data: the passphrase vault binds `"prism-keyring-vault:v2"` plus the KDF parameters; the KMS envelope binds `"prism-keyring-kms:v2"` plus the wrapped DEK. The envelope `version` becomes 2. A version-1 file still decrypts and is rewritten as version 2 on the next write; a version-2 ciphertext moved into another envelope fails with `CredentialDecryptError`.
      - `DEFAULT_SCRYPT_N` becomes `131072` (2^17, OWASP 2024 guidance); `MIN_SCRYPT_N` stays 16,384 so stored vaults keep opening. The memory ceiling (`DEFAULT_MAX_SCRYPT_MEMORY_BYTES`, 256 MiB) covers N=2^17, r=8 (128 MiB).
      - `atomicWriteFile` (`file-io.ts:19-36`) fsyncs the temporary file before the rename and the directory after it (POSIX).
      - `encrypted-store.ts` and `file-store.ts` share one vault-backed store body over a `{ load, persist }` pair; the nine methods (`resolve` … `flush`) exist once.
    - Performance: Key derivation takes about four times longer per unlock and per write at the new N (measured and recorded in the task note); one fsync pair per write.
    - Code Quality: One store body; no change to the public store types.
    - Security: No key material survives a failed wrap; a ciphertext cannot be swapped between envelopes; a crash after rename leaves a durable file.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/keyring/src/kms.ts` (whole file), `envelope.ts:1-160`, `types.ts:1-10`, `limits.ts:1-35`, `file-io.ts:15-60`, `encrypted-store.ts:72-150`, `file-store.ts:56-135`
      - OWASP Password Storage Cheat Sheet (scrypt N=2^17, r=8, p=1), read 2026-12-05
    - Options Considered:
      - Raise `MIN_SCRYPT_N` too — rejected: every vault written before would fail to open.
      - Add AAD without a version bump — rejected: a reader cannot tell which rule applies.
    - Chosen Approach:
      - Versioned envelopes with AAD, upgrade on write; stronger default KDF; durable writes; one store body.
    - API Notes and Examples:
      ```ts
      { version: 2, algorithm: "aes-256-gcm", aad: "prism-keyring-vault:v2", kdf: { algorithm: "scrypt", N: 131072, r: 8, p: 1, … } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/keyring/src/{kms,envelope,types,file-io,encrypted-store,file-store}.ts`; `vault-store.ts` (new, the shared body; tentative name)
      - `packages/extensions/keyring/src/__tests__/envelope-v2.test.ts`: new; `credentials-node.test.ts`, `file-store.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (`DEFAULT_SCRYPT_N` value, `KMS_ENVELOPE_VERSION`, `ENVELOPE_VERSION` literal types); regenerate and record the diff
      - `packages/extensions/keyring/README.md`, `CHANGELOG.md`
    - References:
      - `ext-policy S8` (keyring part); `ext-policy` simplification (keyring nine-method body, left by plan 244 Task 3)
  - Test Cases to Write:
    - `kms_dek_zeroed_when_wrap_throws`: a `wrapKey` that throws; the DEK buffer handed to it is all zeros afterwards; fails on today's code.
    - `vault_v1_opens_and_upgrades_on_write`, `swapped_ciphertext_fails_aad`.
    - `default_scrypt_n_is_2_17`, `stored_vault_with_2_15_still_opens`.
    - `atomic_write_fsyncs_before_rename` (spy on `fsyncSync`).
    - The existing keyring suites pass over the shared body.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — envelope version, default KDF cost
    - Docs pages to create/edit:
      - `packages/extensions/keyring/README.md`: envelope format, KDF default and its unlock cost
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 12: Observability — a suspended run is not an error, `finish_reasons` is an array, and the timeline truncates
  - Acceptance Criteria:
    - Functional:
      - On `run.suspended`, the agent span ends with status `ok` and attribute `prism.run.suspended: true`; its open children end `ok` with `prism.run.suspended: true`. The agent duration sample is recorded with `prism.run.outcome: "suspended"`. On `decision.resolved`, nothing is ended (the resumed run opens its own span). Today both events end every span with `error` and drop the duration (`instrumentation.ts:422-428`, `finishWhere` at `:334-336`).
      - `gen_ai.response.finish_reasons` is set as a string array (`[stopReason]`), as the OpenTelemetry GenAI semantic conventions define it (`:463`).
      - Timeline: past `maxSteps` (default 1,000), steps are no longer added and the timeline records `truncated: true` and a `droppedSteps` count; it does not throw `ERR_PRISM_TIMELINE_BOUNDS` (`timeline.ts:228-235`).
      - `handleAgentEvent` (`instrumentation.ts:380-600`) is split into one handler per event family (run, turn, tool, decision) in a lookup table; no behavior change beyond the points above.
    - Performance: Unchanged.
    - Code Quality: The switch becomes a table; `finishWhere` takes the status.
    - Security: n/a — no new attributes carry content.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/observability/src/instrumentation.ts:320-470`, `timeline.ts:200-240`, `timeline-types.ts`
      - OpenTelemetry GenAI semantic conventions (`gen_ai.response.finish_reasons`: string[]), read 2026-12-05
      - `plans/backlog.md:2046` ("Timeline: project `metadata.outcome` for guardrail records", not folded in: a different field)
    - Options Considered:
      - Keep the span open across a suspension — rejected: a suspension can last days; an open span is never exported.
      - Keep throwing past `maxSteps` and raise the default — rejected: a long run still fails its instrumentation.
    - Chosen Approach:
      - End `ok` with a suspended attribute; truncate with a count; table dispatch.
    - API Notes and Examples:
      ```ts
      span.setAttribute("prism.run.suspended", true); span.setStatus("ok");
      ```
    - Files to Create/Edit:
      - `packages/extensions/observability/src/instrumentation.ts`, `timeline.ts`, `timeline-types.ts` (`truncated`, `droppedSteps`)
      - `packages/extensions/observability/src/__tests__/instrumentation.test.ts`, `timeline.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive timeline fields); regenerate and record the diff
      - `packages/extensions/observability/README.md`, `CHANGELOG.md`
    - References:
      - `ext-policy O1`, `ext-policy C2`
  - Test Cases to Write:
    - `suspended_run_span_is_ok_with_attribute`: fails on today's `error` status.
    - `suspended_run_records_duration`.
    - `finish_reasons_is_an_array`.
    - `timeline_past_max_steps_truncates`: 1,200 steps with `maxSteps: 1000` → 1,000 steps, `droppedSteps: 200`; fails on today's throw.
    - `examples/observability.ts` runs under the examples gate.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — span status for suspensions, timeline bound behavior
    - Docs pages to create/edit:
      - `packages/extensions/observability/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 13: MCP package setup split into trust, sign-in, and reconnect units
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 10 is in the tree.
      - The `setup` closure in `packages/extensions/mcp/src/package.ts:153-770` becomes three modules with explicit inputs: `trust-resolution.ts` (fingerprint, trust prompt, credentials), `connect.ts` (connect once, OAuth sign-in, background sign-in, `finishSignIn`), `reconnect.ts` (the reconnect controller, `onConnectionLost`, backoff). `setup` wires them and registers commands and `onDispose`.
      - No behavior change: every existing MCP suite passes unmodified.
    - Performance: Unchanged.
    - Code Quality: Each unit is under 250 lines and is constructed with the state it needs; no unit reaches into another's closure.
    - Security: n/a — trust and credential paths are moved, not changed.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/mcp/src/package.ts` (whole file; `setup` at `:153`, `prepareOAuth` `:238`, `signIn` `:280`, `connectServer` `:396`, `reconnectServer` `:644`, `onConnectionLost` `:691`)
    - Options Considered:
      - Leave it — rejected: the review rated it the hardest file in the area to change, and plan 274's MCP features (per-server allow/deny, digest pinning) land in it.
    - Chosen Approach:
      - Split by lifecycle stage, tests unchanged.
    - API Notes and Examples:
      ```ts
      const trust = createTrustResolution({ prism, config }); const connect = createConnector({ prism, trust }); const reconnect = createReconnector({ connect });
      ```
    - Files to Create/Edit:
      - `packages/extensions/mcp/src/package.ts`; new `trust-resolution.ts`, `connect.ts`, `reconnect.ts` (names tentative)
    - References:
      - `ext-policy C1`
  - Test Cases to Write:
    - The full `bun run --filter @arnilo/prism-extensions test` MCP suites (`package`, `oauth-package`, `reconnect`, `call-timeout`, `connected-apps`) pass unmodified; any test that had to change is a behavior change and is named in the task note.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — internal structure only
    - Docs pages to create/edit:
      - none — no public surface or behavior changes
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 14: guardrail-packs — no per-call rebuild, one pattern bound, and a `tripwire` comment that says what happens
  - Acceptance Criteria:
    - Functional:
      - Preconditions: plan 244 Tasks 4 and 5 (detectors, normalization, scan bounds) are in the tree.
      - The `tool.call` handler (`index.ts:153-158`) rebuilds pack guardrails only when the session's pack state changed: guardrails are memoized per session on the identity of the persisted state value, and dropped on `session.closed`.
      - `MAX_PATTERN_BYTES` and the pattern compile live once (today `compile.ts:30`, `:232-236` and `content.ts:34`, `:133-137`).
      - `contracts.ts:62-66` says a `tripwire` on `tool_call` denies the call, as the hook bus does (`index.ts:181`, backlog "A `tool.call` deny is scoped to a call, not a run", which stays open).
    - Performance: No guardrail construction on a call whose session state is unchanged.
    - Code Quality: One compile path for patterns.
    - Security: n/a — decisions are unchanged; a test pins them.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/guardrail-packs/src/index.ts:140-190`, `compile.ts:26-31`, `:230-240`, `content.ts:30-40`, `:130-140`, `contracts.ts:55-70`
      - `plans/backlog.md:179-186`
    - Options Considered:
      - Memoize by session id only — rejected: an observer can change the pack state mid-session; the state value identity changes with it.
    - Chosen Approach:
      - Memoize on state identity; one pattern module; correct the comment.
    - API Notes and Examples:
      ```ts
      const guards = memo.get(session.id)?.state === state ? memo.get(session.id)!.guards : rebuild(state);
      ```
    - Files to Create/Edit:
      - `packages/extensions/guardrail-packs/src/{index,compile,content,contracts}.ts`; `patterns.ts` (new, tentative)
      - `packages/extensions/guardrail-packs/src/__tests__/package.test.ts`
    - References:
      - `ext-policy P1` (guardrail-packs part); `ext-policy` simplification (guardrail-packs bullet)
  - Test Cases to Write:
    - `guardrails_not_rebuilt_when_state_unchanged`: ten calls build once (spy on `packGuardrails`); fails on today's per-call rebuild.
    - `guardrails_rebuilt_after_observer_state_change`.
    - The existing guardrail-packs suites pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — the `tripwire` doc comment is corrected to match current behavior
    - Docs pages to create/edit:
      - none — the README already describes a call-scoped deny (check at execution; edit if it says otherwise)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-extensions test`
- `bun run --filter @arnilo/prism-agent test`
- `bun run security:threat-suites`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun scripts/host-builder-index.mjs --check` (regenerate `packages/hosts/host-builder/data/` if stale)
- `bun scripts/retired-names.mjs --generate`, then `bun test --timeout=0 scripts/retired-names.test.mjs`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
