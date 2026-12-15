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
- A reject and an approve racing on one approval request: the first to land is kept and the second is refused (`approval revision is stale`), never written over it; the veto is not lost. A torn last line in the file ledger is moved aside and appends continue.
- A hook with `timeout: 1` that starts a background child returns after about one second, and no child process is left. A `PreToolUse` handler with `onFailure: "block"` that times out denies the call.
- A Claude `hooks.json` with `matcher: "Bash"` runs on `shell` calls; a Stop hook sees `stop_hook_active: true` only on a continuation that a Stop hook caused.
- A keychain timeout during one OAuth save does not stop the next save from being written.
- An approval flow does not raise the agent span error rate.

This plan implements roadmap **Phase 21 Part G** (entry written by plan 253 Task 2; Phase 21 does not exist in `roadmap.md` until that task lands). It is released after 0.15.0; no version bump or publish. It changes package behavior, package config, and package exports only: no kernel contract, no new package, no package move, so **there is no phase review task**. Dependencies: plan **241** (Task 5 moves `allowCommands`/`env` out of the `hooks-json` config; Task 7 rewrites the audit exporter's paging) must be in the tree before Tasks 5–8; plan **244** (Task 1 changes governance record ids; Task 2 makes `hooks-json` state per session and leaves the empty `configured(...)` blocks and `_name` to this plan; Task 3 serializes keyring writes and leaves the nine-method store body to this plan; Tasks 4–5 rewrite guardrail-packs `compile.ts`/`content.ts`) must be in the tree before Tasks 1, 3, 6–8, 10 and 13; plan **243** (session-unique tool-call ids) before Task 4. Plan **253** writes the rule "authority-granting fields come only from host or user scope"; Task 2's `opa.ssrf` and Task 7's `inheritEnv` are authority-granting, and each task follows that rule if 253 has landed (otherwise `inheritEnv` is a factory option, as below, and `opa.ssrf` is package config with a README warning). Not in this plan: `ext-policy G1, H1, H2, K1, S2, S3, S4` (plan 244), `S1, G2` (plan 241), `S6` (plan 253), `G5, S7` (plan 254), and the feature bullets (plans 271, 273, 274). `G6`'s "chain at append" is the tamper-evident ledger in plan 272. The review's probes are in a git-ignored folder, so every scenario is restated below and each defect task turns its probe into a named test first.

Cost knobs: Task 4 adds no OPA request; it removes requests while an OPA decision is fresh (bounded memory, 1,024 entries by default). Task 3 adds one rename per torn tail (rare). No new model calls.

## Tasks

- [x] Task 1: Governance rules apply to the hook they name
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
  - Notes (executed 2026-12-14):
    - What changed: `config.ts` adds `GovernanceRuleKind`, `GovernanceRule.on?` / `models?` (schema too) and `invalidRuleField(rules)` (internal, not exported), which `setup` turns into `PackageLoadError("config_invalid", …, { path: "/rules/<i>/<field>" })` before anything else. It also refuses `models` on a rule that is not `on: "model"` (the plan said "a run rule has no subject field"; the check makes that a load error rather than a rule that never matches). `hooks.ts`: one `ruleApplies(rule, kind)` in `createRuleEvaluator` and `requiredScopes`; the request kind comes from `resource.kind` (`run` / `model`, everything else `tool`), not from `action`; `models` is matched against `resource.id`; `GovernanceCallContext.effects` is optional and read with `?.`. `index.ts`: run and model requests carry `principalContext(context)` (`{ principalKind?, principalId? }` from `context.session?.principal`, the same source the tool path uses — a session without a principal has neither, so a `principalIds` run rule does not match it).
    - Tests: `src/__tests__/rule-kinds.test.ts` (12 tests). 8 failed before the fix, including probe P4 with the `context.effects` TypeError. `tool_rule_does_not_admit_a_run` as written passed on the old code too (the run id never equals `read_file`), so the test file adds `catch_all_tool_rule_does_not_admit_a_run` (`rules: [{ outcome: "allow" }]`), which failed on the old code. The existing `governance_run_input_opt_in_rejects` still passes unchanged. Governance suite 163/163 (the field-policy microbenchmark hits the 5 s timeout under host load average ~12–15 and passes with `--timeout=0`; it does not touch rules). `examples_demos_run_to_completion_and_emit_no_secret` and all of `src/__tests__/docs.test.ts` pass; package conformance passes; `bun run typecheck` is clean.
    - Baseline diff (`arnilo__prism-extensions.txt`, additive plus one widening): `GovernanceRule` gains `models?` and `on?`; new `GovernanceRuleKind`; `GovernanceCallContext.effects` becomes optional. `--update-baseline` also rewrote six other baseline files with rows from other uncommitted work in the tree (and flagged pre-existing kernel budget growth); those were restored to HEAD and only the three governance rows kept.
    - Host-builder index regenerated (`bun scripts/host-builder-index.mjs`): `api.json` changes only in the governance rows and `errors.json` only in governance line numbers. `scripts/host-builder-evals/` has 8 failures (`host_builder_eval_criteria_preregistered` lock mismatch and others), and the same 8 fail with the data from before this task, so they are pre-existing and not caused by this task.
    - Docs: README configuration table (`rules[].on`, tool fields, `models`, principal fields) and the run/model paragraph with the example; root `CHANGELOG.md` Fixed; `packages/extensions/CHANGELOG.md` Unreleased.
    - Sweep: none (no retired name).
    - Later tasks: Task 2 (OPA) is unaffected; OPA receives the run/model `context` as the inline evaluator does. Task 6's validator consolidation should keep `invalidRuleField` (the schema cannot express the cross-field check).

- [x] Task 2: OPA on a host-named private endpoint, a named SSRF deny, and headers that rotate
  - Acceptance Criteria:
    - Functional:
      - `GovernanceOpaConfig` gains `ssrf?: { allowedHostnames?: string[]; allowedCidrs?: string[] }` (each at most 32 entries), passed to `createOpaPolicyEvaluator({ ssrf })` as the kernel `SsrfPolicy` (`src/media-types.ts:14-29`). `denyPrivateHosts` is not exposed: a host names the endpoint it trusts, it does not switch the check off.
      - An SSRF refusal (`MediaContentError` from `assertSsrfAllowedUrl` at `policy/opa.ts:190` or from `pinnedFetch`) becomes `PolicyError` code `ERR_PRISM_OPA_SSRF_DENIED` inside `callOpa`, so `handleFailure` (`opa.ts:348-354`) maps it to `{ outcome: "deny", reason: "ERR_PRISM_OPA_SSRF_DENIED: OPA endpoint host is not allowed" }` and the governance wrapper writes a ledger record. Today it is rethrown, the tool call is denied "policy evaluation failed", and no record is written.
      - OPA headers are resolved through `prism.credentials.resolve` on each evaluation instead of once at setup (`index.ts:109-121`, `:127`). An unresolvable header ref denies the call with `ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE` and a record; the ref name appears in the reason, never a value.
      - Headers ride on the pinned fetch. Today, with `headers` set, `buildEvaluator` passes the global `fetch` (`index.ts:133-137`), so the request skips DNS pinning (`opa.ts:231-240`); found while verifying this finding, not in the review. (Executed as `OpaPolicyEvaluatorOptions.headers`, a per-evaluation resolver the adapter merges into its own default pinned fetch, so the package passes no `fetch` at all; see the notes.)
      - A loopback endpoint named in `ssrf` (a sidecar) is reached over plaintext `http:` through `pinnedFetch`'s `allowLoopback`, and must resolve to loopback. Any other endpoint needs `https:` (`pinnedFetch` has no plaintext option for a non-loopback host), and a hostname whose DNS answer is private also needs that range in `allowedCidrs`, because `pinnedFetch` checks every resolved address without the hostname list (`src/pinned-fetch.ts:111-117`). A metadata name in `allowedHostnames` fails `createAgent` with `config_invalid` (the kernel allow-list returns before its metadata-name check, `src/media-types.ts:80-86`).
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
      { "opa": { "url": "https://opa.policy.svc.cluster.local:8181", "path": "v1/data/prism/allow",
                 "ssrf": { "allowedHostnames": ["opa.policy.svc.cluster.local"], "allowedCidrs": ["10.0.0.0/8"] },
                 "headers": { "authorization": { "ref": "env:OPA_TOKEN", "prefix": "Bearer " } } } }
      // a sidecar: { "opa": { "url": "http://127.0.0.1:8181", "ssrf": { "allowedHostnames": ["127.0.0.1"] } } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/index.ts`, `config.ts`, `policy/opa.ts`
      - `packages/extensions/governance/src/policy/__tests__/opa.test.ts`, `src/__tests__/opa-endpoint.test.ts` (new, instead of `package.test.ts`), `src/__tests__/opa-stub.ts` (new loopback OPA stub over `node:http`)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive `GovernanceOpaConfig.ssrf`, `GovernanceOpaSsrfConfig`, `OpaPolicyEvaluatorOptions.headers`); regenerate and record the diff
      - `packages/extensions/governance/README.md`, `CHANGELOG.md`
    - References:
      - `ext-policy G4`; probe `probes/ext-policy/gov2.ts` (P5); REPORT §3.2 (plan 253 rule)
  - Test Cases to Write:
    - `opa_loopback_without_allow_list_is_a_named_deny` (probe P5): fails on today's code, which throws `MediaContentError`.
    - `opa_loopback_with_allowed_hostname_evaluates`.
    - `opa_ssrf_deny_writes_a_ledger_record`: with `audit`, the record's reason carries the code.
    - `opa_headers_resolve_per_evaluation`: a credential changed between two calls is sent on the second; fails on the setup-time resolve.
    - `opa_headers_use_pinned_fetch`: with headers set, the request reaches the loopback stub with the header while a spy on the global `fetch` sees zero calls; fails on today's global `fetch`. (Executed this way: a test hostname that resolves to a private address needs real DNS.)
    - `opa_unresolvable_header_ref_denies_without_value`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field, a deny code, header resolution
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: the `opa` table (`ssrf`), failure codes, header rotation
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed (Security note for the pinned fetch)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-14):
    - What changed: `policy/opa.ts` maps an SSRF refusal (`MediaContentError` `ssrf_denied` / `unsupported_url_scheme`, from the URL precheck or from `pinnedFetch`) to `PolicyError` `ERR_PRISM_OPA_SSRF_DENIED` ("OPA endpoint host is not allowed") inside `callOpa`. A redirect, a failed lookup, or a timeout from the pinned fetch stays `ERR_PRISM_OPA_TRANSPORT` / `ERR_PRISM_OPA_TIMEOUT`, so a DNS failure is not reported as an SSRF deny. New option `OpaPolicyEvaluatorOptions.headers?: (request) => Record<string, string> | Promise<…>`, resolved once per evaluation (outside the retry loop) and merged into the request headers. A `PolicyError` from it keeps its message; any other throw is reported as "OPA headers could not be resolved", without its message. Both become `ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE`, and `handleFailure` returns `OPA credential unavailable: <detail>`. The default pinned fetch passes `allowLoopback` when the URL host is loopback and `ssrf` lists anything (`callOpa` has already checked the URL against the list). `index.ts`: `buildEvaluator` is synchronous, passes `opa.ssrf`, and passes `headers: () => resolveHeaders(…)`, which throws a `PolicyError` naming the header and its ref. The global-`fetch` wrapper is gone. `OPA_FAILURE_CODES` gains both codes, and `opaFailureCode` also matches `<reason>: <detail>`. `config.ts`: `GovernanceOpaConfig.ssrf` / `GovernanceOpaSsrfConfig` with a schema (each list at most 32), and `invalidOpaSsrfEntry` (internal), which `setup` turns into `config_invalid` at `/opa/ssrf/allowedHostnames/<i>` for a metadata name (`metadata`, `metadata.google.internal`, `instance-data`, `169.254.169.254`, `fd00:ec2::254`; case, brackets and a trailing dot ignored). `opa.ssrf` sits under `opa`, which is already `x-prism-authority` (plan 253 has landed), so it is host or user scope only with no extra marker.
    - Deviation: the plan said "the header-injecting fetch wraps the pinned fetch". A wrapper would need either `pinnedFetch` re-imported into the package with the adapter's options duplicated, or a per-evaluation evaluator. A header resolver on the adapter keeps one pinned path, gives library hosts the same rotation, and lets a resolver failure become a named deny rather than a transport error.
    - Tests: `policy/__tests__/opa.test.ts` (adapter, 6 new + the old SSRF test rewritten: a named deny under `deny`, the `PolicyError` under `escalate`, zero calls). All 7 fail on the `opa.ts` from HEAD (checked by swapping the file). `src/__tests__/opa-endpoint.test.ts` (package, 7): the five plan tests plus `opa_ssrf_metadata_hostname_fails_the_load` and `opa_ssrf_allow_list_is_bounded`. These go through `createAgent` with a real loopback stub (`src/__tests__/opa-stub.ts`, `node:http`, since the extensions typecheck has no Bun globals) and a `credentials` slot that rotates the token. The unresolvable-ref test also checks that a resolved sibling header's canary never appears in refusals, ledger records, or events. Governance suite 176 pass, 0 fail (`--timeout=0`; the field-policy microbenchmark times out at 5 s under host load, as noted in Task 1). `src/__tests__/docs.test.ts` passes. `bun run typecheck` is clean. biome is clean on every file this task touched; the other governance files carry pre-existing import-order and format findings, left alone.
    - Baseline diff (`arnilo__prism-extensions.txt`, additive): `GovernanceOpaConfig` gains `ssrf?: GovernanceOpaSsrfConfig`; new `GovernanceOpaSsrfConfig { allowedCidrs?; allowedHostnames? }`; `OpaPolicyEvaluatorOptions` gains `headers?`. As in Task 1, `--update-baseline` also rewrote six other baseline files and other extensions rows with uncommitted work from other plans, and exited on the pre-existing kernel budget growth. Those files were restored, and only these three rows were kept.
    - Host-builder index regenerated (`bun scripts/host-builder-index.mjs`): `errors.json` now lists both new codes and `api.json` lists `GovernanceOpaSsrfConfig`.
    - Docs: README `opa` row, new `opa.ssrf` row, `opa.headers` rotation, the createAgent-failure list, failure codes paragraph (replaces "SSRF denials surface `MediaContentError`"), cost line. Root `CHANGELOG.md` Fixed + Security (pinned fetch), `packages/extensions/CHANGELOG.md` Unreleased.
    - Unrelated red seen: `scripts/phase11-freeze.test.mjs` "placement" fails because `@arnilo/prism-credentials-node` no longer exists in `packages/`. It predates this task.
    - Sweep: none (no retired name).
    - Later tasks: Task 4's cache sits in `evaluate` where headers are now resolved (after `mapInput`, before `retryingCall`). Put the cache lookup before `resolveRequestHeaders`, so a fresh hit costs no credentials resolve. A revoked credential then only takes effect at `expiresAt`, which the README must say. The README line "The package keeps no decision cache" is Task 4's to change. A plaintext `http:` endpoint on a non-loopback cluster host is not reachable: `pinnedFetch` has no such option and this plan changes no kernel contract. It is recorded under Further Actions.

- [x] Task 3: Reference approval store and file ledger survive concurrency, torn writes, and large ledgers
  - Acceptance Criteria:
    - Functional:
      - Memory approval store (`policy/approvals.ts:585-608`): `decide`, `revoke`, and `consume` re-read the record after `prepareApprovalDecision`'s `await` and apply the transition only when the record's `revision` still equals the one they prepared from; otherwise they prepare again from the current record (at most 8 attempts, then `ERR_PRISM_POLICY_CONFLICT`). Probe `gov2.ts` P7: a `reject` by alice and an `approve` by bob race on one request with quorum 1 and an authority whose `resolveRoles` waits 5 ms. The first decision to land is kept and the second call fails with `approval revision is stale` (its `expectedRevision` names the record it prepared from); today both calls succeed, the final status is `approved`, and the reject is gone. (Executed: the original text "the final record holds both decisions" cannot hold. Both deciders pass `expectedRevision: 1`, and with quorum 1 either decision ends `pending`, so the second fails `requireUnchanged` / `requirePending`, as it would sequentially. Only `decide` awaits, so `revoke` and `consume`, which prepare synchronously, cannot race in the memory store and are unchanged.)
      - File ledger (`policy/store.ts:79-120`):
        - A torn tail (a last line that does not parse and is not newline-terminated) is moved to `<path>.torn` (appended), the file is truncated to its last complete line, one `warn` goes to the store's `onWarning` option (count of bytes, never the fragment), and the append continues. A line that does not parse in the middle of the file still fails the load with `ERR_PRISM_POLICY_LEDGER_CORRUPT` naming the line number. Probe `gov2.ts` P9: after a torn second line, the next append succeeds (today every append throws `SyntaxError`, and with required audit every tool call is denied).
        - The file is created `0600` and its directory `0700`; an existing file with group or other bits gets a `warn` once.
        - Appends in one process run one at a time; the README says the file ledger is single-process (a multi-process ledger is plan 272's SQLite/Postgres backend).
        - Records are kept in append order per ownership key (`tenantId` + `accountId`/`userId`), with an id → position map. `query` walks only that owner's list; a cursor is resolved by the map. (Executed: the cursor is found by binary search on (`createdAt`, `id`) with an id → record map, since positions shift on an in-place insert. A `scope: "tenant"` query merges only that tenant's owner lists.) Today every page filters and sorts the whole ledger (`store.ts:28-48`). Ordering stays `createdAt` then `id`; appends whose `createdAt` is older than the owner's last record are inserted in place.
      - The memory ledger uses the same per-owner index.
    - Performance: `query` is O(page + log n) per owner instead of O(n log n) over all owners when no `policyId` / `policyVersion` / `outcome` filter is set; with a filter it is one pass over that owner's records (`total` needs the count). A torn tail costs one sidecar append and one truncate, once.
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
      - `packages/extensions/governance/src/policy/approvals.ts`, `policy/store.ts`, `policy/ledger-index.ts` (new, internal: `createLedgerIndex`), `policy/types.ts` (`PolicyLedgerWarning`), `src/audit.ts` + `src/index.ts` (`createAudit(config, { onWarning })` → `prism.log.warn`). `policy/errors.ts` needs no change: codes are strings on `PolicyError`.
      - `packages/extensions/governance/src/policy/__tests__/approvals.test.ts`, `policy/__tests__/ledger.test.ts` (new, instead of `policy.test.ts`)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive `onWarning`); regenerate and record the diff
      - `packages/extensions/governance/README.md`, `CHANGELOG.md`
    - References:
      - `ext-policy G6`, `ext-policy P1` (governance store part); probe `probes/ext-policy/gov2.ts` (P7, P9)
  - Test Cases to Write:
    - `approval_concurrent_reject_and_approve_keeps_both` (probe P7): fails on today's store.
    - ~~`approval_conflict_after_eight_attempts_is_named`~~: dropped. The re-prepare from a changed record always throws first (`requireUnchanged` precedes the authority call), so the public API cannot reach the eighth attempt; the bound stays as a guard.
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
  - Notes (executed 2026-12-14):
    - What changed: `createMemoryApprovalStore` `decide` is one loop (at most 8 attempts, `MAX_DECIDE_ATTEMPTS`) around prepare → apply. It applies only when `records.get(key)` is still the record it prepared from, and otherwise prepares again from the current record, which throws `approval revision is stale` / `not pending`. `ERR_PRISM_POLICY_CONFLICT` after 8 is a guard only (see the dropped test). New internal `policy/ledger-index.ts` `createLedgerIndex()` (per-owner sorted lists, id → record map, tenant → owners set; an append in order is a push, an older `createdAt` is a binary-search splice; owner queries walk one list, cursors by binary search, `scope: "tenant"` merges and sorts only that tenant's lists). Both ledger stores use it, and the old `queryPage` / `matchesQuery` / `pageLimit` in `store.ts` are gone. File ledger: `tornTail(text)` helper; load is shared by concurrent callers (one read) and retried after a failure; a torn tail is appended to `<path>.torn` (`0600`), the file is truncated, and a `ledger_torn_tail` warning carries `bytes`, never the fragment. A terminated line that does not parse raises `ERR_PRISM_POLICY_LEDGER_CORRUPT` "policy ledger line N is not valid JSON". An unterminated last line that does parse is a complete record: the next append writes a newline first. Appends go through a promise queue; queries wait only for the load. `mkdir(dir, { recursive, mode: 0o700 })` runs once per store, and `appendFile` uses `mode: 0o600`. An existing file with `mode & 0o077` gets one `ledger_mode` warning per load (skipped on win32). `onWarning` sink throws are swallowed. `createAudit(config, options?)` gains `CreateAuditOptions.onWarning`, and the package passes `prism.log.warn("governance audit ledger: …", { code, bytes })`. A duplicate id in a ledger file now fails the load as `ERR_PRISM_POLICY_DUPLICATE` (before, the last copy won). This store never writes one.
    - Tests: `approvals.test.ts` `approval_concurrent_reject_and_approve_keeps_both` (both orders). New `ledger.test.ts`: `file_ledger_torn_tail_is_moved_aside`, `file_ledger_corrupt_middle_line_fails_with_line_number`, an unterminated complete last line, concurrent appends (25 + one duplicate), `file_ledger_is_0600` (`it.skipIf(win32)`, the keyring `keyring_lock_file_is_0600` precedent: no manifest entry), `ledger_query_reads_only_the_owner` (10,000 shuffled records over 100 owners in a Proxy-instrumented `createLedgerIndex`; a filtered owner page touches only that owner's records; asc/desc pages and cursors equal the old whole-ledger sort; a foreign cursor is `ERR_PRISM_POLICY_CURSOR`; a tenant query sees all 10,000). All 6 store/approval tests fail on HEAD `store.ts` / `approvals.ts` (checked by swapping the files). Governance suite 183 pass, 2 skip, 0 fail (`--timeout=0`). `src/__tests__/docs.test.ts` 71/71. host-builder 82/82. `bun run typecheck` is clean. biome is clean on every touched file.
    - Finding (pre-existing race, not fixed here): `decision.resolved` is an observer event the kernel does not await (`src/agent-session/session/resume.ts:53`), so governance's closing `tool_approval` append can finish after `session.resume()` drains and `agent.dispose()` returns. Plan 254's `tenant_only_scope_and_restart_preserve_session_actor_and_resolvedBy` (untracked `tenant-query.test.ts`) reads the file right after dispose and wins that race by about 0.1 ms. A first cut of this task, with queries queued behind appends and a `mkdir` per append, lost it every time. With queries waiting only for the load and `mkdir` once, it passed 5/5 runs. The race is recorded under Further Actions.
    - Baseline diff (`arnilo__prism-extensions.txt`, additive): new `CreateAuditOptions { onWarning? }`, new `PolicyLedgerWarning { bytes?; code: "ledger_torn_tail" | "ledger_mode"; message }`, `FilePolicyDecisionStoreOptions` gains `onWarning?`, `createAudit(config, options?: CreateAuditOptions)`. As in Tasks 1–2, `--update-baseline` also rewrote six other baseline files and other extensions rows with uncommitted work from other plans, and exited on the pre-existing kernel budget growth. Those were restored, and only these four rows were kept.
    - Host-builder index regenerated: `errors.json` gains `ERR_PRISM_POLICY_CONFLICT` and `ERR_PRISM_POLICY_LEDGER_CORRUPT`, and the cursor/duplicate codes now point at `ledger-index.ts`; `api.json` lists the new types.
    - Docs: README new "Reference stores" subsection (file ledger single-process, modes, torn tail, corrupt line, warnings → `prism.log.warn`, per-owner index, approval race) and a Performance sentence. Root `CHANGELOG.md` Fixed and `packages/extensions/CHANGELOG.md` Unreleased.
    - Unrelated red seen: `scripts/retired-names.test.mjs` (8 hits in docs/examples from other plans' uncommitted work, none in governance). `scripts/phase11-freeze.test.mjs` placement, as noted in Task 2.
    - Sweep: none (no retired name).
    - Later tasks: none affected. Task 6 ("one validator") may want `ledger-index.ts`'s `pageLimit` and the approval store's `pageLimit` as one helper; they differ in bound and code today.

- [x] Task 4: OPA decisions are cached while OPA says they are fresh
  - Acceptance Criteria:
    - Functional:
      - Precondition: plan 243 (session-unique call ids) is in the tree; the cache key does not use call ids.
      - When the mapped decision carries `expiresAt` (already parsed by `defaultOpaMapDecision`, `opa.ts:94-130`, and unused), the evaluator caches it under the canonical JSON of the OPA input document until `expiresAt` or `opa.cacheMaxAgeMs` (default 60,000), whichever is earlier. A decision without `expiresAt` is not cached.
      - The cache holds at most `opa.cacheMaxEntries` entries (default 1,024; `0` disables caching); past it, the least recently used entry is dropped.
      - A cache hit still goes through governance's audit append; the record carries the evidence ref `opa_cache:hit`.
      - A failure or a `deny` produced by `handleFailure` is never cached.
    - Performance: A fresh decision costs a map lookup and one canonical-JSON serialization instead of an HTTP round trip.
    - Code Quality: The cache lives in `createOpaPolicyEvaluator`, so a host using the library gets it too; the key is the input document after `mapInput`, so a custom `mapInput` is respected. The lookup comes before the per-evaluation `headers` resolve (Task 2), so a hit costs no credentials resolve; the README says a revoked OPA credential takes effect at `expiresAt` for cached decisions.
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
  - Notes (executed 2026-12-14):
    - What changed: `policy/opa.ts` gains `OpaPolicyEvaluatorOptions.cacheMaxEntries?` (default 1,024, `0` off) and `cacheMaxAgeMs?` (default 60,000). Both are validated like the other host-set limits (`ERR_PRISM_POLICY_LIMITS` for a negative or non-integer value, and no upper cap, per plan 239). `createDecisionCache` is a `Map` used as an LRU: a hit is re-inserted, and past `maxEntries` the oldest key is dropped. An entry stores `until = min(Date.parse(expiresAt), now + maxAgeMs)`, so it is never stored when that is not in the future (an already expired or unparsable `expiresAt`). An expired entry is deleted when it is looked up. The key is `canonicalJson` of the document after `mapInput` and `assertNoUnrestrictedPayload`. If the document is not canonical JSON (an `undefined` value from a custom `mapInput`), the decision is simply not cached. The lookup comes before the body build, the size check and `resolveRequestHeaders`, so a hit makes no credentials resolve and no request. `cache.set` runs only on the success path, after `requirePolicyVersion`, `mapDecision` and the redactor. Every `handleFailure` return comes earlier, so a failure deny is never cached, and neither is a version mismatch. The stored result is frozen (a shallow copy, with a frozen `evidenceRefs` copy). A hit returns the decision with `opa_cache:hit` prepended to `evidenceRefs` (deduplicated, sliced to `maxEvidenceRefs`), so governance's `evaluateWithAudit` records it beside the `tool_call:` ref. `config.ts`: `GovernanceOpaConfig.cacheMaxEntries?` / `cacheMaxAgeMs?`, schema `integer, minimum 0`. `index.ts` `buildEvaluator` passes both through.
    - Trap: a JSON-schema `default` on a field under `opa` makes config resolution create `opa: {}` for every config without `opa`, which then fails `/opa/url is required` (38 package tests went red). The defaults therefore live in the adapter only, and the schema carries none.
    - Tests: `policy/__tests__/opa.test.ts`, new describe "OPA decision cache (plan 259 Task 4)" (6): `opa_fresh_decision_is_served_from_cache` (also checks one headers resolve and that a different resource is a miss), `opa_decision_without_expiry_is_not_cached`, `opa_cache_respects_max_age and OPA's own expiresAt` (a 20 ms max age, a 30 ms `expiresAt`, and a past `expiresAt`), `opa_cache_is_bounded` (LRU order, `0` off, a negative value rejected), `opa_failure_is_not_cached` (5xx, a parse failure, a version mismatch), `opa_cache_hit_is_audited` (`evaluateAndAppend`: the first record has no refs, the second has `["opa_cache:hit"]`). `src/__tests__/opa-endpoint.test.ts` (+2): `opa_cache_hit_is_audited (package config)` (`createAgent` against the loopback stub: two tool calls make one OPA request and one credential resolve, and two ledger records, where the hit carries both `opa_cache:hit` and `tool_call:`), and `opa cache fields are validated at load`. With the cache forced off, the 5 positive tests fail and the 2 negative ones pass, as expected. Governance suite 191 pass, 0 fail (`--timeout=0`). `bun run typecheck` is clean. biome is clean on `opa.ts`, `config.ts`, and both test files. `index.ts` still has one format finding at the Task 3 `onWarning` line (`index.ts:559`), which predates this task and was left alone.
    - Baseline diff (`arnilo__prism-extensions.txt`, additive): `GovernanceOpaConfig` gains `cacheMaxAgeMs?: number; cacheMaxEntries?: number`, and `OpaPolicyEvaluatorOptions` gains the same two. As in Tasks 1 and 2, `--update-baseline` also rewrote other baseline files and rows with uncommitted work from other plans, and exited on the pre-existing kernel budget growth. The whole directory was restored from a backup, and only these two rows were applied.
    - Host-builder index regenerated (`bun scripts/host-builder-index.mjs`).
    - Docs: the README `opa` row, new `opa.cacheMaxEntries` and `opa.cacheMaxAgeMs` rows, and the cost paragraph (replaces "The package keeps no decision cache"). It now says that a policy change or a revoked OPA credential takes effect at `expiresAt` for a cached decision, and that `cacheMaxEntries: 0` asks OPA every time. Root `CHANGELOG.md` Changed and `packages/extensions/CHANGELOG.md` Unreleased are updated.
    - Unrelated red seen: in `src/__tests__/docs.test.ts`, `examples_demos_run_to_completion_and_emit_no_secret` times out because `examples/mcp-oauth.ts` never exits. That demo does not use governance, and other plans have uncommitted MCP changes in the tree. The other 70 docs tests pass.
    - Sweep: none (no retired name).
    - Later tasks: none affected. The cache is per evaluator instance and in memory, so each agent and each process has its own. A shared cache across instances was not asked for.

- [x] Task 5: Audit export — the verifier pins its hash, and `exportNext` is split along its seams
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
  - Notes (executed 2026-12-14):
    - Precondition: plan 241 Task 7 (the held tail, `pageOffset`, the fail-closed restart) was already in the committed `audit-export.ts`, so the split starts from it.
    - What changed (`policy/audit-export.ts`): `VerifyAuditBatchInput` gains `signatureAlgorithm?: string` (default `"sha256"`). Step 2 of the verifier now fails with `signature algorithm mismatch: the artifact names …, the verifier expects …` unless `artifact.signature.algorithm` equals it. An artifact with no algorithm also fails, because the exporter always writes one. The signature is then checked under the pinned value, never the artifact's. `createAuditExporter`'s closure is now five module-level steps: `readPage` (cursor load, `pageOffset` check, held or stale page, fail-closed restart, returns `AuditPageRead` with the items after the offset and the budgets to build with), `buildBatch` (unchanged logic; it now takes `AuditBatchBudgets` and `redact` as arguments and returns `firstSequence` / `lastSequence` / `nextDigest`, so callers stop indexing `records`), `signAndWrite` (signer check, artifact, WORM write, ack check), `deliver` (SIEM; returns the status and the bounded pending list), and `commitCursor` (CAS save; a raced save drops the held page; a cut page keeps its tail held without budgets). Held-page state is the explicit `AuditHeldPages` map passed in. `exportNext` now reads top to bottom: read, build (an empty or no-fit page returns early and keeps a non-empty page held), hold with budgets, sign and write, deliver, commit. `retryPendingSiem` is unchanged. The step functions and their types (`AuditHeldPage(s)`, `AuditBatchBudgets`, `AuditPageRead`, `AuditBuiltBatch`, `AuditRecordEnvelope`, now exported so the step signatures declare) are module exports for tests only. `policy/index.ts` lists its exports by name and does not re-export them, so the public API gains only the one input field.
    - Tests (`policy/__tests__/audit-export.test.ts`): the 19 existing cases pass unmodified. Contrary to the plan, the verifier case needed no change: its RSA signer writes the default `sha256`. New describe "audit export verifier pins its hash (plan 259 Task 5)": `verifier_rejects_artifact_naming_another_hash` (a `sha512` signer's artifact fails under the default input with the mismatch error, and passes with `signatureAlgorithm: "sha512"`; on the old code it passed by default) and `a relabelled artifact cannot choose the hash` (relabelled `sha1`, and the label removed). New describe "exportNext steps (plan 259 Task 5)": `read_page_holds_the_tail` (restart offset skip, held page not re-read with its own budgets, a stale token dropped, a negative offset rejected), `build_batch_cuts_on_bytes_and_records` (record cut, byte cut, `maxRecords: 0` and empty give `undefined`, an oversized record gives `ERR_PRISM_POLICY_AUDIT_CAP`, a stable batch id), `commit_cursor_only_after_ack` (a mis-ack stops `signAndWrite` before any save; a commit keeps the cut page's token and offset and holds the tail; a raced save drops the held page), and `deliver_keeps_a_bounded_replay_list` (added beyond the plan, since `deliver` is a step too). Audit-export suite 25 pass. Governance suite 197 pass, 0 fail (`--timeout=0`). `bun run typecheck` is clean. biome is clean on both files.
    - Baseline diff (`arnilo__prism-extensions.txt`, additive, applied by hand as in Tasks 1, 2 and 4): `./governance VerifyAuditBatchInput` gains `readonly signatureAlgorithm?: string`. The gate shows no difference on any audit-export row. Its other reds come from other plans' uncommitted work.
    - Host-builder index regenerated; host-builder suite 82 pass. `scripts/dead-exports.mjs` flags none of the new module exports.
    - Docs: governance README gains a `verifyAuditBatch` paragraph (inputs, the pinned hash, the mismatch error, a non-default signer passing the same value). Root `CHANGELOG.md` Security and `packages/extensions/CHANGELOG.md` Unreleased are updated.
    - Sweep: none (no retired name).
    - Later tasks: none affected.

- [x] Task 6: Governance cleanup — one validator, no deprecated exports, no unused parameters
  - Acceptance Criteria:
    - Functional:
      - The three byte/text validators (`policy/prepare.ts:40-48` `utf8Bytes`/`requireNonEmpty`, `policy/approvals.ts:544-549` `text`, `identity/index.ts:307` `byteLength`) become one `boundedText(value, label, maxBytes, codes)` in `policy/limits.ts`. Each caller keeps its own error codes (prepare: `VALIDATION` for empty, `BOUNDS` for size; approvals: `VALIDATION` for both); tests pin them.
      - `governancePackage` (`index.ts:353-358`) and `GovernanceEvaluation` (`hooks.ts:87-95`), both marked deprecated "removed at the next breaking cut", are deleted. `closeApproval`'s unused `_context` parameter (`index.ts:184`) is removed (already gone at execution, see Notes). The duplicated comment at `field-policy.ts:144-147` is removed.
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
  - Notes (executed 2026-12-14):
    - Owner call (asked as the task requires): delete both deprecated exports.
    - What changed: `policy/limits.ts` gains `utf8Bytes(value)` (a string's UTF-8 bytes, or a non-string's JSON) and `boundedText(value, label, maxBytes, { empty, size })` (`<label> required` / `<label> exceeds N bytes`). `policy/prepare.ts` drops its private `utf8Bytes`; `requireNonEmpty` calls `boundedText` with `{ VALIDATION, BOUNDS }`. `policy/approvals.ts` `text` calls `boundedText` with `{ VALIDATION, VALIDATION }`. `identity/index.ts` drops `byteLength` and uses the shared `utf8Bytes`. Identity throws `IdentityError` with its own reasons, not `PolicyError`, so it shares the byte count only, not `boundedText`. Codes are unchanged. One message change: approval text errors said `<label> is invalid` and now say `<label> required` or `<label> exceeds N bytes`. No test pinned the old text. `governancePackage` (`index.ts`) and `GovernanceEvaluation` (`hooks.ts`) are deleted with no alias. The duplicated two-line comment in `field-policy.ts` `checkLimits` is removed. `closeApproval`'s `_context` was already gone at HEAD: `context` is now used for the evidence ref, so there was nothing to remove. The plan's line numbers were stale (for example `index.ts:574`, `hooks.ts:129`).
    - Tests: new `policy/__tests__/bounded-text.test.ts`, with 4 `bounded_text_keeps_caller_codes` cases: the shared check counts bytes, not characters, and throws the codes it is given; prepare gives VALIDATION for empty and BOUNDS for size; approvals give VALIDATION for both; identity gives `tenant_too_large` for a tenant that fits by characters but not by bytes. Governance suite: 201 pass, 2 skip (live OPA), 0 fail (`--timeout=0`). `bun run typecheck` is clean. biome is clean on the touched lines (`index.ts:559` and `prepare.ts:201` have format diffs from other uncommitted work). Host-builder suite: 82 pass.
    - Baseline diff (`arnilo__prism-extensions.txt`, applied by hand as in Tasks 1–5): removes `./governance governancePackage` (plan 259 Task 6). `GovernanceEvaluation` had no row. The gate shows no `governancePackage` row. Its governance reds (`ownershipMatches`, `requireOwnership`, `sessionIdentity`) and its kernel budget reds come from other plans' uncommitted work.
    - Sweep: `bun scripts/retired-names.mjs --generate` adds `governancePackage` (from `@arnilo/prism-extensions`). It also drops `assertPathInsideRoots`, `createAllTools`, `hasShellMetacharacters` and `isPathInsideReal`, which other uncommitted work had put back on the list although they are still exported. `retired_names_are_not_live` fails without that drop. `retired-names.test.mjs`: 6 pass, 1 fail. The one failure, `no_retired_name_in_live_tree`, has 8 hits, all of them new kernel exports from other plans that are not in the kernel baseline yet: `registerKeyedProvider` (257), `resolveContainedPath`/`createContainedPathResolver`/`requireContainedPath` (253), `principalIsolationConformance`, `signalProcessGroupLadder`. It has no governance hit. It clears when the kernel baseline is regenerated (plan 252-style release gate).
    - `packages/hosts/host-builder/data/api.json` regenerated, so it no longer lists `governancePackage`. The README never named either export.
    - Docs: root `CHANGELOG.md` Unreleased → Removed, and `packages/extensions/CHANGELOG.md` Unreleased. `docs/_evidence/dead-export-verification-2026-09-03.md` is left as is (frozen evidence).
    - Later tasks: none affected.

- [x] Task 7: hooks-json command handlers — the timeout bounds the turn, the whole group is killed, and the run's abort reaches the hook
  - Acceptance Criteria:
    - Functional:
      - `runCommandHandler` (`handlers/command.ts:169-238`) spawns with `detached: true` on POSIX, so the hook leads its own process group. On timeout it sends `SIGKILL` to the group (`process.kill(-pid, "SIGKILL")`) and resolves at once with `timedOut: true`; it does not wait for `close`. Today it kills only the direct child and resolves on `close`, which waits for every process holding the pipes.
      - `CommandHandlerOptions` gains `signal?: AbortSignal`. The compiler passes the hook context's signal (`HookContext.signal`). On abort the group is killed and the outcome is `failed` with reason `aborted`; no decision is taken from a partial output.
      - Prerequisite found at execution: the kernel declared `HookContext.signal` but never set it. The hook bus's dispatch identity (`HookDispatchIdentity`, internal) now carries `signal`, `decide` takes the same optional identity as `transform`/`around`, and the run sets the run's signal on `run.input`, `tool.call`, `tool.result` and `run.end`. `session.opened` runs outside a run and gets none.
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
      - Kernel prerequisite: `src/hooks/{types,bus}.ts`, `src/loop/run-controller.ts`, `src/agent-session/session/assemble.ts`; `src/__tests__/hook-context-signal.test.ts`: new; `docs/hooks.md`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive `signal`); regenerate and record the diff
      - `packages/extensions/hooks-json/README.md`, `CHANGELOG.md`
    - References:
      - `ext-policy H3`; probe `probes/ext-policy/hk1.ts`; plan 276 (`kernel-run K8`)
  - Test Cases to Write:
    - `hook_timeout_returns_on_the_timer` (probe hk1): fails on today's code (about 6 s).
    - `hook_timeout_kills_grandchildren`: the background `sleep`'s pid (written to a temp file by the hook) is gone after return.
    - `hook_abort_kills_the_group_and_takes_no_decision`: a `PreToolUse` hook that prints a deny after 2 s, aborted at 100 ms, produces no deny and no process.
    - `run_scoped_hooks_see_the_run_signal` (kernel): `run.input`, `tool.call`, `tool.result` and `run.end` see an `AbortSignal`.
    - The existing `compile.test.ts` and `package.test.ts` pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — timeout and abort semantics
    - Docs pages to create/edit:
      - `packages/extensions/hooks-json/README.md`: the `timeout` sentence and "Cost, security, and failure behavior"
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-14):
    - What changed: `runCommandHandler` spawns with `detached: true` on POSIX (`windowsHide` on all). A local `killTree(child)` sends `SIGKILL` to `-pid`, falling back to the child. On Windows it runs `taskkill /T /F /PID`, falling back to `child.kill`. The timer and the abort both call one `stop(outcome)`: kill the tree, destroy the stdout/stderr streams, and resolve at once without waiting for `close`. A timeout resolves `{ timedOut: true, exitCode: null }`. An abort resolves `{ failed: true, reason: "aborted" }`, and `blocked` is never set from partial output. An already-aborted signal spawns nothing. In `compile.ts`, `runHandlers` and `invoke` take the signal, and the five seams pass `context.signal`. Async handlers get it too, so an aborted run kills them. The compiler maps the abort to the existing `handler_failed` warning: no decision, and the call proceeds to the kernel's own abort handling. Default `timeout` stays 600 s.
    - Finding (kernel prerequisite): the kernel's `HookContext.signal` was declared in `src/hooks/types.ts` but never filled. `contextFor` in `bus.ts` set only `sessionId`/`runId`, so the plan's "available on `tool.call` …" was false. I fixed it here as a small, noted prerequisite, so this task is no longer package-only. The internal `HookDispatchIdentity { sessionId?, runId?, signal? }` replaces the three inline identity types. `HookBus.decide` gains the optional `identity`. The run controller passes `{ signal: internals.signal }` to both `tool.call` decides, the `tool.result` transform and the `run.end` decide. `assemble.ts` passes `controller.signal` to `run.input`. `HookBus` and `HookDispatchIdentity` are not public exports, so there is no kernel baseline row. `HookContext` itself is unchanged. `docs/hooks.md` documents which hooks carry the signal. Any package that reads `context.signal` (none did before) now gets it.
    - Tests: new `hooks-json/src/__tests__/command-timeout.test.ts` (POSIX only, `describe.skipIf`) has 5 cases: `hook_timeout_returns_on_the_timer` (probe hk1, about 1,005 ms), `hook_timeout_kills_grandchildren` (the background `sleep` pid, read from a temp file, is gone), `hook_abort_kills_the_group_and_takes_no_decision` (about 150 ms, no deny, `sleep` gone), an already-aborted signal, and an agent-level case where `session.run(..., { signal })` aborted at 100 ms ends the PreToolUse hook (`handler_failed`/`aborted`, `sleep` gone). That last case timed out at 5 s before the kernel fix, which is how the finding surfaced. New kernel `src/__tests__/hook-context-signal.test.ts`: `run_scoped_hooks_see_the_run_signal`. hooks-json suite: 52 pass. Kernel `./src/`: 2,728 pass, 2 fail, both from other uncommitted work (`host_libraries_import_only_allowlisted_kernel_names` on `mcp-server/serve.ts` `SessionNotFoundError`; `network-free-guard` on `tools/openapi/.../credentials-caller.test.ts`). Host-builder: 82 pass. `bun run typecheck` is clean. biome is clean on the touched files (`bus.ts`/`types.ts` got an import reorder).
    - Baseline diff (`arnilo__prism-extensions.txt`, by hand as in Tasks 1–6): `./hooks-json CommandHandlerOptions` gains `readonly signal?: AbortSignal;` (additive). No kernel row. The gate shows no hooks-json or `HookContext` row. Its other compat and kernel-budget reds come from other plans' uncommitted work.
    - `packages/hosts/host-builder/data/api.json` regenerated (`CommandHandlerOptions` lists `signal`). The regeneration also picks up other uncommitted work's surface.
    - Sweep: none (nothing retired).
    - Docs: hooks-json README (`timeout` sentence, plus a Security paragraph on process groups, abort and Windows), `docs/hooks.md` (`HookContext.signal`), root `CHANGELOG.md` Unreleased → Fixed (kernel + hooks-json), `packages/extensions/CHANGELOG.md` Unreleased.
    - Later tasks: Task 8's `onFailure: "block"` gets an `aborted` outcome from a hook killed on abort. The kernel already stops an aborted run, so a deny there is harmless but redundant; Task 8 may treat `aborted` as not-a-failure. Task 8 also adds the base environment to the same `spawn` call; keep `detached`/`windowsHide`.

- [x] Task 8: hooks-json — fail closed on request, a private spill directory, an environment allow-list, and a long deny that still denies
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
  - Notes (executed 2026-12-14):
    - Owner question (open, not blocking): should `PreToolUse` default to `onFailure: "block"`? I shipped the plan's chosen default, `"continue"` (Claude/Codex behavior), and the README states it. Changing the default later is one line in `failureBlock` plus the README and a migration note.
    - What changed: `schema.ts` adds `HookFailurePolicy` and `onFailure?` on both handler types (JSON schema `enum`, and the parser). `onFailure: "block"` on an `async: true` handler fails the load: an async handler has already returned and cannot block. That check runs in `parseHooksConfig`, so it surfaces as a setup `PackageLoadError` whose message names the handler, not as `config_invalid`. In `compile.ts`, one `failureBlock(handler, label, outcome)` maps a failure to a block. `runHandlers` calls it for every event after the existing warning. The four seams already turn `blocked` into deny, reject, withhold or continue, so no seam changed except `Stop`. There, a block that came only from failures (`HandlerRunResult.failureOnly`) continues once per run, tracked in a per-session `failureContinued` set of run ids, bounded at 128. Without that, a Stop hook that always fails would continue up to `maxContinuations`. An `aborted` outcome is not a failure (Task 7's finding). `command.ts`: stdout over `maxOutputChars` sets `truncated`, and on close any exit other than 2 resolves `failed` with `output exceeded maxOutputChars`. Exit 2 still blocks. Truncated stderr is still only cut. `emptyOutcome` is exported from `command.ts` (it is not a package export). `mcp.ts` and `withTimeout` use it, so it is defined once. `hookBaseEnv(inheritEnv)` builds the base environment; on Windows it adds `SystemRoot`, `windir`, `PATHEXT`, `COMSPEC`, `TEMP`, `TMP`, `USERPROFILE`, `APPDATA` and `LOCALAPPDATA`, without which most programs fail to start. `CommandHandlerOptions.baseEnv` carries it. Compile builds it once at setup. Standalone `runCommandHandler` builds the default per call. `async-queue.ts`: `privateSpillDir()` calls `mkdtemp(<tmpdir>/prism-hooks-)` on the first spill, not at setup, so an agent that never spills creates no directory. `prism.onDispose` removes it. `hostSpillDir(dir)` does `mkdir` with `recursive` and mode 0700, then `lstat`, and refuses a symlink, a non-directory or `mode & 0o022`. Its error becomes a `config_invalid` `PackageLoadError` naming `hookOutputDir`. Spill files are `hook-output-<uuid>.txt`, written `0600` with `wx`. The uuid replaces the old per-queue counter, which could collide between two sessions sharing the directory. `createContextQueue(limitTokens, outputDir: string | SpillDir)` no longer creates a string directory itself. `defaultHookOutputDir` is removed (no caller remained; `graft grep`). The unused `_name` in `compileHooks` is gone too, because its line was replaced. Task 9 no longer needs to delete it.
    - Tests: new `failure-policy.test.ts`, 9 cases: `pre_tool_use_timeout_passes_by_default`, `pre_tool_use_timeout_blocks_with_on_failure_block`, `truncated_deny_is_a_failure` (warns without `block`, denies with it), a `UserPromptSubmit` reject, a `PostToolUse` withhold, a `Stop` that continues once (2 provider requests, `completed`), `spill_directory_is_private_and_per_agent` (POSIX), `host_output_dir_that_is_world_writable_fails_the_load` (a fresh directory is created 0700 and kept after dispose; a 0777 directory and a symlink both fail), and `hook_env_excludes_unlisted_parent_variables` (absent by default, present with `inheritEnv: ["SECRET_TOKEN"]` and with `"all"`). `schema.test.ts` adds an `onFailure` validation case. The `session-state.test.ts` fake `PackageAPI` gains `onDispose`. hooks-json suite: 62 pass. `bun run typecheck` is clean. biome is clean on the touched files. The import-order notes in `package.test.ts`/`schema.test.ts` predate this task. `examples/hooks-json.ts` runs unchanged (`node` resolves through `PATH`).
    - Baseline diff (`arnilo__prism-extensions.txt`, by hand as in Tasks 1–7): `CommandHandlerOptions` + `baseEnv?`; `CommandHookHandler`/`McpToolHookHandler` + `onFailure?: HookFailurePolicy`; + `HookFailurePolicy`; `HooksJsonOptions` + `inheritEnv?`; + `SpillDir`; `createContextQueue` `outputDir?: string` → `outputDir: string | SpillDir` (narrowed, attributed to this task); − `defaultHookOutputDir` (removed, attributed to this task). The gate shows no hooks-json row. Its other compat and kernel-budget reds come from other uncommitted work.
    - Sweep: `retired-names --generate` added only `defaultHookOutputDir` (from `@arnilo/prism-extensions` and `@arnilo/prism-hooks`). The sweep has no hit for it. It has 8 hits in total, all kernel/provider-kit/testing/driver-kit exports from other uncommitted plans (`registerKeyedProvider`, `resolveContainedPath`, `principalIsolationConformance`, `signalProcessGroupLadder`, …), and they were there before this task.
    - `packages/hosts/host-builder/data/api.json` regenerated (`--check` fresh).
    - Docs: hooks-json README (new "Failure behavior" section; the Security section covers the base environment, `inheritEnv` and the spill directory; the factory-argument list adds `inheritEnv` and `hookOutputDir`), `docs/migration.md` "0.15.x → next release" (base environment, spill directory, `defaultHookOutputDir`), root `CHANGELOG.md` Unreleased → Security, and `packages/extensions/CHANGELOG.md` Unreleased.

- [x] Task 9: hooks-json — Claude/Codex compatibility: `stop_hook_active`, tool-name aliases, a warning for a matcher that matches nothing, and matchers compiled once
  - Acceptance Criteria:
    - Functional:
      - The `Stop` input sets `stop_hook_active: payload.continuations > 0` and `turn: payload.turn` (`RunEndPayload`, `src/hooks/types.ts:141-152`). Today it sends `history.length > 0` for both meanings (`compile.ts:425`), so the flag is true on every Stop and a hook that follows the convention ("exit early when already continuing") never blocks. Claude Code's hooks reference defines the field as "true when Claude Code is already continuing as a result of a stop hook" (code.claude.com/docs/en/hooks, Stop hook input, read 2026-12-05).
      - Matching uses an alias table: a call to a Prism tool is matched against its name and its Claude name — `shell`↔`Bash`, `read`↔`Read`, `write`↔`Write`, `edit`↔`Edit` and `MultiEdit`, `glob`↔`Glob`, `grep`↔`Grep`, `web_fetch`↔`WebFetch`, `web_search`↔`WebSearch`, `delegate`↔`Task`. `matcher: "Write|Edit"` matches `write` and `edit` calls.
      - On the first `run.started`, each literal `PreToolUse`/`PostToolUse` matcher alternative that equals neither a registered tool name (`prism.tools.list()`) nor an alias of a registered tool gets one `matcher_matches_nothing` warning naming it (amended at execution: an alias counts only when its Prism tool is registered, so `Bash` on an agent without `shell` warns — it guards nothing there either). Regex matchers are not checked.
      - `tool_input` keys stay Prism's (`path`, not `file_path`); the README says so next to the alias table, because a Claude hook that reads `.tool_input.file_path` sees nothing.
      - Matchers are compiled once at setup into the definition objects; `runHandlers` no longer calls `compileMatcher` per event (`compile.ts:260`).
      - The empty `if (configured("PreToolUse")) {}` and `if (configured("PostToolUse")) {}` blocks (`compile.ts:313-319`) are deleted. (The unused `_name` was already removed by Task 8.)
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
  - Notes (executed 2026-12-14):
    - What changed: `matchers.ts` gains `CLAUDE_TOOL_ALIASES` (the plan's nine rows as data), `toolMatchNames(name)` (the Prism name, then its aliases; `Object.hasOwn`, so `constructor` is not looked up on the prototype), and `literalAlternatives(matcher)`, which `compileMatcher` now reuses. None of the three is a package export (`index.ts` still exports only `compileMatcher`). `compile.ts`: matchers compile once at setup into a per-event `compiled` list of `{ definition, matches }`; `runHandlers` reads it. `PreToolUse`/`PostToolUse` pass `toolMatchNames(name)` as candidates, so literal and regex matchers both see the alias. `tool_name`/`tool_input` are unchanged. A `run.started` observer (registered only when a tool event is configured) checks once per agent: the known set is every `prism.tools.list()` name plus that tool's aliases, and each unknown literal alternative warns once through the existing `warn(..., once)` (key `matcher_matches_nothing:<name>`). `HooksWarning.code` gains `matcher_matches_nothing`. `Stop` sends `stop_hook_active: payload.continuations > 0, turn: payload.turn`. The two empty `configured(...)` blocks are deleted.
    - Finding (for test authors): the kernel stops a run that repeats the same tool call with the same arguments after a few turns. A ten-call fixture needs distinct arguments per call (`matchers_compiled_once` uses `<n>.txt`).
    - Tests: new `compat.test.ts`, 18 cases: `stop_hook_active_false_on_first_stop_true_on_continuation` (2 provider requests, the reason names `turn 1`; on the old code the flag was always true, so the hook never blocked), `claude_matcher_bash_runs_on_shell`, `claude_matcher_write_edit_runs_on_write_and_edit` (`read` still runs), `claude_regex_matcher_matches_an_alias` (PostToolUse withholds `edit`), `matcher_that_matches_nothing_warns_once` (two runs, one warning for `NotebookEdit` across both events; `Write` with `write` registered and the regex pass), `matchers_compiled_once` (`spyOn` on the matchers namespace: 2 compiles at load, still 2 after ten tool calls), one test per alias row, a row-set pin, and an unaliased name. hooks-json suite: 80 pass. Whole `packages/extensions`: 1,483 pass, 1 fail. The failure is the governance `field-policy.test.ts` microbenchmark, which also fails alone; it belongs to other uncommitted governance work, and governance does not touch hooks-json. `bun run typecheck` is clean.
    - Baseline diff (`arnilo__prism-extensions.txt`, by hand as in Tasks 1–8): `HooksWarning.code` + `"matcher_matches_nothing"`. The gate shows no hooks-json row; its other compat reds (governance, delegate, model-router) come from other uncommitted work.
    - Sweep: nothing retired; not run.
    - `packages/hosts/host-builder/data/api.json` regenerated (`--check` fresh).
    - Docs: hooks-json README (new "Claude and Codex files" section: alias table, the `tool_input` key note, the dead-matcher warning, `stop_hook_active`), root `CHANGELOG.md` Unreleased → Fixed, `packages/extensions/CHANGELOG.md` Unreleased.
    - `biome check --write` on `hooks-json/src` also re-sorted the imports in `package.test.ts` and `schema.test.ts` (the order notes Task 8 recorded as already there). Formatting only.

- [x] Task 10: MCP OAuth — one failed write does not poison the next, and a stray request does not cancel sign-in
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
      - `packages/extensions/mcp/src/oauth-state.ts`, `oauth-callback.ts`, `package.ts` (the warn note, server id into `prepareOAuth`)
      - `packages/extensions/mcp/src/__tests__/oauth-package.test.ts` (`auth.test.ts` not needed; see the note)
      - `plans/backlog.md` (two stale entries removed, named in the note)
      - `packages/extensions/mcp/README.md` (callback behavior), `CHANGELOG.md`, `packages/extensions/CHANGELOG.md`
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
  - Notes (executed 2026-12-14):
    - What changed: `oauth-state.ts`: writes and `clear("all")` go through one `chain(write)` helper that runs `writes.catch(() => undefined).then(write)`, so a rejected `slot.store`/`slot.delete` rejects only its own caller. `loadMcpOAuthSessionState` takes an optional third argument `onWriteError` (called once per failed write; no error passed). `package.ts`: `prepareOAuth` now takes the server id and passes an `onWriteError` that notes `warn` `MCP server "<id>": ERR_PRISM_MCP_OAUTH_TOKEN_STORE: the OAuth record could not be written`. The slot's error message is not echoed, because a store's message may carry anything. `oauth-callback.ts`: a request to the callback path whose `state` does not match, or that arrives before `expect()`, gets `400` and the listener keeps waiting. Only the expected `state` (a code or an `error`) answers `200`, resolves with the query, and closes. Origin and path are already ours, so the listener resolves `url.searchParams` directly and no longer calls `callbackParamsFromUrl`. The `paste` path still uses it. Record format unchanged. Neither module is a package export, so there is no baseline diff and no `api.json` change.
    - Tests (`oauth-package.test.ts`): `callback_rejects_a_wrong_state` is replaced by `oauth_callback_ignores_wrong_state_and_keeps_listening` (end to end: a forged-state fetch gets 400, then the real one gets 200, the server connects, and there is exactly one `authorization_code` exchange). Three new tests: `oauth_callback_before_sign_in_started_is_refused_and_listening_continues` (listener level: early 400, wrong 400, then an `error` with the right state settles); `oauth_write_failure_does_not_poison_later_writes` (the first store rejects and the second lands; `clear("all")` then deletes; one `onWriteError`); `oauth_write_failure_notes_a_warning_without_the_token` (the store always throws with a token-shaped message; the warn notes name `"tracker"` and the code, never the token). Against the old `oauth-state.ts`/`oauth-callback.ts`, the first three fail. The warning test needs the `package.ts` wiring. MCP suite: 145 pass, 0 fail. `bun run typecheck`: the extensions workspace is clean. The task's files are kept in `oauth-package.test.ts` only, and `auth.test.ts` is untouched: the listener and state are package-level, and `auth.test.ts` covers the SDK provider.
    - Backlog: removed "Loopback OAuth callback listener for `/mcp login`" (plan 138) and "MCP OAuth tokens through the credentials slot" (plan 159) from `plans/backlog.md`. Both are implemented (`oauth-callback.ts`, `oauth-state.ts`, `package.ts` `credentialSlot`/`prepareOAuth`).
    - Sweep: nothing retired; not run.
    - `biome check` on the touched files reports only the `package.ts` import order. That order is already at HEAD, so it was left as is.
    - Docs: `packages/extensions/mcp/README.md` OAuth section (listener behavior, write-failure isolation), root `CHANGELOG.md` Unreleased → Fixed, `packages/extensions/CHANGELOG.md` Unreleased.

- [x] Task 11: Keyring — crypto details and one store body
  - Acceptance Criteria:
    - Functional:
      - Precondition: plan 244 Task 3 (serialized writes, lock file, reload-and-merge) is in the tree.
      - `encryptWithHostKms` (`kms.ts:32-56`) zeroes the DEK in a `finally`, so a throwing `wrapKey` leaves no key in memory.
      - Both envelopes bind associated data: the passphrase vault binds `"prism-keyring-vault:v2"` plus the KDF parameters; the KMS envelope binds `"prism-keyring-kms:v2"` plus the wrapped DEK. The envelope `version` becomes 2. A version-1 file still decrypts and is rewritten as version 2 on the next write; a version-2 ciphertext moved into another envelope fails with `CredentialDecryptError`.
      - `DEFAULT_SCRYPT_N` becomes `131072` (2^17, OWASP 2024 guidance); `MIN_SCRYPT_N` stays 16,384 so stored vaults keep opening. The memory ceiling (`DEFAULT_MAX_SCRYPT_MEMORY_BYTES`, 256 MiB) covers N=2^17, r=8 (128 MiB).
      - `atomicWriteFile` (`file-io.ts:19-36`) fsyncs the temporary file before the rename and the directory after it (POSIX).
      - `encrypted-store.ts` and `file-store.ts` share one vault-backed store body over a `{ load, persist }` pair; the nine methods (`resolve` … `flush`) exist once.
    - Performance: Key derivation takes longer per unlock and per write at the new N (about 2.8× measured on the execution machine; recorded in the task note); one fsync pair per write.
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
      { version: 2, kdf: { algorithm: "scrypt", N: 131072, r: 8, p: 1, salt, keyLength: 32 }, cipher: { algorithm: "aes-256-gcm", iv }, ciphertext }
      // AAD (not stored; the version says which rule applies): "prism-keyring-vault:v2" ␀ scrypt ␀ N ␀ r ␀ p ␀ keyLength ␀ salt
      ```
    - Files to Create/Edit:
      - `packages/extensions/keyring/src/{kms,envelope,types,file-io,encrypted-store,file-store}.ts`; `vault-store.ts` (new, the shared body)
      - `packages/extensions/keyring/src/__tests__/envelope-v2.test.ts`: new; `credentials-node.test.ts`, `namespace.test.ts`, `packages/tools/work/src/__tests__/token-per-call.test.ts` (test-only scrypt N; `file-store.test.ts` needed no change)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (`DEFAULT_SCRYPT_N` value, `KMS_ENVELOPE_VERSION`, `ENVELOPE_VERSION` literal types, the two envelope `version` fields); applied by hand and recorded
      - `scripts/limits-inventory.json`, `docs/limits.md` (`DEFAULT_SCRYPT_N` row), `packages/hosts/host-builder/data/api.json` (regenerated)
      - `packages/extensions/keyring/README.md`, `CHANGELOG.md`, `packages/extensions/CHANGELOG.md`
    - References:
      - `ext-policy S8` (keyring part); `ext-policy` simplification (keyring nine-method body, left by plan 244 Task 3)
  - Test Cases to Write:
    - `kms_dek_zeroed_when_wrap_throws`: a `wrapKey` that throws; the DEK buffer handed to it is all zeros afterwards; fails on today's code.
    - `vault_v1_opens_and_upgrades_on_write`, `swapped_ciphertext_fails_aad`, `kms_v1_envelope_still_decrypts`.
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
  - Notes (executed 2026-12-14):
    - Precondition held: plan 244 Task 3's lock file and reload-and-merge are in the tree (`file-io.ts` `withFileLock`/`withFileLockSync`, `fileStamp`).
    - What changed: `kms.ts`: `encryptWithHostKms` wraps the DEK first (the wrapped DEK is part of the associated data), then encrypts; `zero(dek)` runs in a `finally`, so a throwing or timed-out `wrapKey` leaves the buffer it was handed all zeros. `KMS_ENVELOPE_VERSION` is 2 with AAD `"prism-keyring-kms:v2" ␀ <wrappedDek base64>`. `envelope.ts`/`types.ts`: `ENVELOPE_VERSION` is 2 with AAD `"prism-keyring-vault:v2" ␀ scrypt ␀ N ␀ r ␀ p ␀ keyLength ␀ salt`. Both readers accept version 1 (no AAD) and 2; `KmsEnvelope.version` and `EncryptedEnvelope.version` widen to `typeof …_VERSION | 1`. The AAD string is not stored in the envelope (the plan's example showed an `aad` field): the version already says which rule applies, so the envelope keys are unchanged and the exact-keys check stays. `DEFAULT_SCRYPT_N` = 131,072; `MIN_SCRYPT_N` stays 16,384; 2^17·r=8 needs 128 MiB, inside the 256 MiB default ceiling and the N·r·p work bound. `file-io.ts` `atomicWriteFile`: open `wx` with the mode, write all bytes, `fsync`, close, chmod, rename, then fsync the directory (POSIX only; `EINVAL`/`ENOTSUP`/`EISDIR`/`EPERM` from a directory fsync are ignored because the rename has landed). `fsyncSync` is called through the `node:fs` default export, because Bun's `spyOn` does not see named-import calls (checked in a scratch test).
    - One store body: new `vault-store.ts` `createVaultStoreBody<Async>(backend)` holds the vault, the stamp, refresh-on-change, `read`/`write` and the eleven store methods once (the nine credential/OAuth methods plus `reload`/`flush`). A backend gives `path`, `load` (decoded vault or `undefined`), `persist`, `lock` and `serialize`; a small `then` helper runs the same code over plain values (file store, sync) or promises (encrypted store). `encrypted-store.ts` and `file-store.ts` now only build their backend (decrypt/encrypt + `withFileLock` + a promise queue; parse + `credential_file_corrupt` + `withFileLockSync` + identity). No public store type changed; `vault-store.ts` is not exported. A version-1 vault is upgraded by the next write because `persist` always encrypts version 2.
    - Performance (measured with `scryptSync`, median of 5, this machine): N=2^15 194 ms, N=2^17 539 ms per derivation, about 2.8× (the plan expected about 4×; recorded in the README and CHANGELOG). One derivation runs per write, at open, and on a read after another writer changed the file.
    - Tests: new `envelope-v2.test.ts` with `kms_dek_zeroed_when_wrap_throws`, `vault_v1_opens_and_upgrades_on_write`, `swapped_ciphertext_fails_aad` (a vault v2 relabelled as v1; a KMS ciphertext moved under a second wrapping of the same DEK; a KMS v2 relabelled as v1), `kms_v1_envelope_still_decrypts`, `default_scrypt_n_is_2_17`, `stored_vault_with_2_15_still_opens`, `atomic_write_fsyncs_before_rename` (spy records that the target does not exist at the first fsync and does at the second). Run against the HEAD versions of the six files in a temporary copy: the five defect tests fail, and the two compatibility tests pass on both. The malformed-envelope case `version: 2` became `version: 3`. Store-behavior tests that used the default N timed out at 5 s under the 2.8× cost: `credentials-node.test.ts` (one `TEST_SCRYPT = { N: 16_384 }`), `namespace.test.ts` and `packages/tools/work/src/__tests__/token-per-call.test.ts` now pass a test-only N; the default is covered by the two new default-N tests. Keyring suite: 67 pass, 0 fail (6 files); work `token-per-call.test.ts` 2 pass; `bun run typecheck` clean.
    - Baseline diff (`arnilo__prism-extensions.txt`, applied by hand as in Tasks 1–10): `./keyring DEFAULT_SCRYPT_N` 32768 → 131072; `ENVELOPE_VERSION: 1` → `2`; `KMS_ENVELOPE_VERSION: 1` → `2`; `EncryptedEnvelope.version` and `KmsEnvelope.version` `typeof X` → `typeof X | 1` (all attributed to this task). The gate shows no keyring row; its other compat and kernel-budget reds come from other uncommitted work. The legacy `arnilo__prism-credentials-node.txt` is not gated and was left as is.
    - Limits: `scripts/limits-inventory.json` and `docs/limits.md` `DEFAULT_SCRYPT_N` default → 131,072, and the reason now names the real option (`createEncryptedCredentialStore({ scrypt })`, was `{ kdf }`). `bun scripts/limits-inventory.mjs` has no keyring finding; it lists 7 unlisted names from other work, two of them from this plan's Task 4 (`opa.ts` `DEFAULT_CACHE_MAX_AGE_MS`, `DEFAULT_CACHE_MAX_ENTRIES`) and one from governance `approvals.ts` `MAX_DECIDE_ATTEMPTS` (Task 3), so `limits-inventory.test.mjs` is red (3 fail) outside this task. Left for the whole-plan verification.
    - Host-builder index regenerated (`bun scripts/host-builder-index.mjs`): `api.json` keyring rows show the new values and summaries (the regeneration also carries other uncommitted work, as in Tasks 1–6).
    - Sweep: nothing retired; not run.
    - `biome check` on keyring `src`: the touched files are formatted; the remaining organize-imports findings (`credentials-node.test.ts`, `package.test.ts`, `index.ts`, `kms.ts`, `vault.ts`) are at HEAD and were left.
    - Docs: keyring README Behaviour (envelope format, KDF cost, durable writes), root `CHANGELOG.md` Unreleased → Security (behavior-changing: a 0.15.x reader cannot open a version-2 file), `packages/extensions/CHANGELOG.md` Unreleased.

- [x] Task 12: Observability — a suspended run is not an error, `finish_reasons` is an array, and the timeline truncates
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
      - `packages/extensions/observability/src/workflow-instrumentation.ts` (`finishWhere` callers pass the status), `index.ts` (exports `PrismAttributeValue`)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (timeline fields, `PrismAttributeValue`, `PrismSpan`, `RecordedSpan`, `SpanTracker`); applied by hand and recorded
      - `packages/hosts/host-builder/data/api.json` (regenerated)
      - `packages/extensions/observability/README.md`, `CHANGELOG.md`, `packages/extensions/CHANGELOG.md`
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
  - Notes (executed 2026-12-14):
    - What changed: `instrumentation.ts` `handleAgentEvent` is a lookup over four handler tables (run, turn, tool, decision) plus `package.event`; it sets `currentOrigin` and runs the handler inside `safe` (unhandled types return before either). `run.suspended` calls `finishWhere(runId, "ok", undefined, { "prism.run.suspended": true })` and `endRun(runId, "suspended")`, which records `gen_ai.invoke_agent.duration` with `prism.run.outcome: "suspended"` (a completed run's sample is unchanged, no outcome label). The decision table is empty: `decision.resolved` ends nothing (`run.suspended` already cleared the start time). `finish` takes optional `attributes` set before the status; `finishWhere(predicate, status, message?, attributes?)`. `turn.completed` sets `gen_ai.response.finish_reasons` to `[String(stopReason)]`.
    - Array attributes needed a wider span type: new exported `PrismAttributeValue = string | number | boolean | readonly string[]`; `PrismSpan.setAttribute` and `RecordedSpan.attributes` take it, `policyAttrs` is generic over it (an array reports `kind: "array"` to the field policy), and `wrapOpenTelemetryApi` copies an array before handing it to the OTel span (OTel's `AttributeValue` array is mutable). A host's own `PrismSpan` must now accept a string array (CHANGELOG says so). `addEvent` and `startSpan` attributes stay scalar.
    - `workflow-instrumentation.ts`: both `finishWhere` calls pass `"error"`; `workflow_suspended` still ends its spans `error` (the plan scoped only `run.suspended`) → Further Actions. `attachSession` detach passes `"error"` too (unchanged behavior).
    - Timeline: `FoldState.droppedSteps`; `addStep` past `maxSteps` counts the step and returns it unkept (callers still fill it, it is never projected); both snapshot builders (agent and workflow) add `truncated: true` and `droppedSteps` only when something was dropped. `ExecutionTimeline` gains `truncated?: true` and `droppedSteps?: number`; the `maxSteps` doc no longer says "fails closed … hard 10,000" (no hard cap existed). `ERR_PRISM_TIMELINE_BOUNDS` stays for an invalid `maxSteps`/`maxStepIoBytes`.
    - Tests: `suspended_run_span_is_ok_with_attribute` (agent, chat and tool spans all `ok` with the attribute; `decision.resolved` changes nothing), `suspended_run_records_duration`, `finish_reasons_is_an_array` in `instrumentation.test.ts`; `timeline_past_max_steps_truncates` (1,200 steps → 1,000 kept, `droppedSteps: 200`; a short timeline has neither field) replaces the `1001st step fails closed` test in `timeline.test.ts`. Run against the HEAD source files swapped in: all four fail; restored: observability 84 pass, 0 fail (11 files). `examples/observability.ts` runs; `scripts/examples-execution.test.mjs` 3 pass (45 examples spawned). `bun run typecheck` clean.
    - Baseline diff (`arnilo__prism-extensions.txt`, applied by hand: `--update-baseline` was run against a backup, the five observability rows copied in, every other baseline file restored): `./observability ExecutionTimeline` + `droppedSteps?`, `truncated?`; `PrismAttributeValue` added; `PrismSpan.setAttribute` value → `PrismAttributeValue`; `RecordedSpan.attributes` → `Record<string, PrismAttributeValue>`; `SpanTracker.finish` + `attributes?`, `finishWhere(predicate, status, message?, attributes?)` (all attributed to this task). The gate shows no observability row afterwards; its other compat and kernel-budget reds come from other uncommitted work.
    - Host-builder index regenerated (`bun scripts/host-builder-index.mjs`); it also carries other uncommitted work, as in Tasks 1–11.
    - `biome check --write` on the package `src` also reorders imports in ten untouched files; those were restored to HEAD, and the three touched files keep their HEAD import order (the organize-imports findings on `timeline.ts`, `workflow-instrumentation.ts`, `timeline.test.ts` are at HEAD).
    - Sweep: nothing retired; not run. Limits: `DEFAULT_MAX_STEPS` row unchanged (same default, same knob).
    - Docs: observability README "Spans and metrics" (suspension, `finish_reasons`, `PrismAttributeValue`, truncation), root `CHANGELOG.md` Unreleased → Fixed, `packages/extensions/CHANGELOG.md` Unreleased.

- [x] Task 13: MCP package setup split into trust, sign-in, and reconnect units
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 10 is in the tree.
      - The `setup` closure in `packages/extensions/mcp/src/package.ts:153-770` becomes four modules with explicit inputs: `trust-resolution.ts` (enabled/allow, fingerprint, trust prompt, credentials → transport config), `sign-in.ts` (OAuth helpers, `prepareOAuth`, the interactive `signIn`, the credentials slot, loopback listeners), `connect.ts` (connect once, OAuth connect, background sign-in, `finishSignIn`, mark connected/failed), `reconnect.ts` (the reconnect controller, `onConnectionLost`, backoff). `setup` wires them and registers commands and `onDispose`. (Executed with four, not three: OAuth sign-in inside `connect.ts` put it past 250 lines.)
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
  - Notes (executed 2026-12-14):
    - `packages/extensions/mcp/src/package.ts` 776 → 186 lines: config validation, wiring, commands, `onDispose`. New units, each built from what it needs and nothing else: `trust-resolution.ts` (125; `createTrustResolution(prism)` → `resolve(entry)` returns the transport config or `undefined` with the entry's state already set; owns the trusted-fingerprint sets), `sign-in.ts` (220; `createSignIn(prism)` → `credentialSlot`, `prepareOAuth`, `signIn`, `closeListeners`; also exports `oauthOf`, `McpAuthRequiredError`, `McpSignInDeferred`, `OAuthAttempt`), `connect.ts` (236; `createConnector({ prism, trust, signIn, disposal, onConnectionLost })` → `connect`, `cancelBackgroundSignIn`, `settled`; exports `mcpServerTimeouts`), `reconnect.ts` (130; `createReconnector({ prism, connector, disposal })` → `reconnect`, `onConnectionLost`, `cancelPending`, `closeEntryBridge`, `settled`). The one cycle (a bridge drop in `connect` starts a reconnect) is a callback `setup` passes in; no unit reads another's closure.
    - Dispose still snapshots background sign-ins and reconnect loops in the same tick (`Promise.all([connector.settled(), reconnector.settled()])`).
    - Tests: no test file changed. MCP suites 145/145 (`bun test mcp/src` in `packages/extensions`). `bun run typecheck` clean. `bun run --filter @arnilo/prism-extensions test`: only reds are guardrail-packs `detectors_scan_linear_time` and `worst_case_input_scans_inside_the_budget`, absolute-time bounds failing at host load average ~45; `detectors.test.ts` passes alone; neither touches MCP.
    - Limits inventory: `DEFAULT_CONNECT_TIMEOUT_MS` → `connect.ts`, `DEFAULT_RECONNECT` → `reconnect.ts`, hand-edited in `scripts/limits-inventory.json` and `docs/limits.md` (no `--update`/`--emit-docs`, which clobber others' rows). No MCP finding left. Finding for whole-plan verification: the gate is red on 7 unlisted constants from other work, 3 from this plan (`governance` `MAX_DECIDE_ATTEMPTS` (Task 3), `DEFAULT_CACHE_MAX_AGE_MS`, `DEFAULT_CACHE_MAX_ENTRIES` (Task 4)); classify them before `bun run test`.
    - Host-builder index regenerated: `packages/hosts/host-builder/data/errors.json` moves `ERR_PRISM_MCP_OAUTH_SSRF` from `package.ts:103` to `sign-in.ts:75` (and the content hash); `--check` fresh. `src/__tests__/docs.test.ts` 71/71.
    - No exports moved (`index.ts` untouched), so no baseline change; nothing retired, no sweep.

- [x] Task 14: guardrail-packs — no per-call rebuild, one pattern bound, and a `tripwire` comment that says what happens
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
    - `guardrails_not_rebuilt_when_state_unchanged`: ten calls build once (spy on `ruleGuardrail`, which `packGuardrails` calls once per rule; `packGuardrails` is module-local); fails on today's per-call rebuild.
    - `guardrails_rebuilt_after_observer_state_change`.
    - The existing guardrail-packs suites pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — the `tripwire` doc comment is corrected to match current behavior
    - Docs pages to create/edit:
      - none — the README already describes a call-scoped deny (check at execution; edit if it says otherwise)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-14):
    - `index.ts`: the `tool.call` handler gets its guardrails from a per-session memo (`Map<sessionId, { persisted, guards }>`) keyed on the identity of `packsState.get(session)`. The kernel's session state returns the stored value itself (`SessionStateStore.read`, `src/session/state.ts:161`), so an unchanged state is the same object and an observer's `set` stores a new one. A `session.closed` observer (`id: "guardrail-packs-memo"`) drops the entry. Finding: a `deny` predicate that mutates `context.state` (documented read-only) now keeps the mutation in process until the next state change; before, each call parsed a fresh copy. No built-in pack mutates it.
    - New `patterns.ts`: `MAX_PATTERN_BYTES` and `compilePattern(where, pattern, global)`; `compile.ts` (`compileRulePattern` removed) and `content.ts` (`patternMatcher` removed) call it. Error texts and flags unchanged (`tool_call` strips `g`/`y`; content adds `g`).
    - `contracts.ts`: `tripwire` on `tool_call` "denies the call as `deny` does (the hook bus scopes a `tool.call` deny to the call; the run goes on) and records the decision as `tripwire`". The backlog item "A `tool.call` deny is scoped to a call, not a run" stays open. The README table already said "Refuses the call; the run goes on"; its Hooks paragraph now names the memo and the `session.closed` observer.
    - Tests: `guardrails_not_rebuilt_when_state_unchanged` (10 builds → 1; failed at 10 before the change) and `guardrails_rebuilt_after_observer_state_change` (validation-respect: write allowed, failed `run_tests`, two writes denied, passing `run_tests` in a second run, write allowed) in `package.test.ts`, with a `scriptedProvider` helper. An inline pack cannot carry a `deny` predicate through package config (`config_invalid`: functions are not JSON), so the spy test uses `validation-respect`. One existing test changed, as a named behavior change: `no_hook_is_registered_for_an_unused_stage` now expects `{ "tool.call": 1, "session.closed": 1 }` for `destructive-commands`. guardrail-packs 62/62; `bun run typecheck` clean; biome clean on the package `src`; `src/__tests__/docs.test.ts` 71/71; host-builder index fresh.
    - Limits inventory: the two `MAX_PATTERN_BYTES` rows (`compile.ts`, `content.ts`) become one `patterns.ts` row, hand-edited in `scripts/limits-inventory.json` and `docs/limits.md`. `--emit-docs` reproduces `docs/limits.md` byte for byte. `scripts/limits-inventory.test.mjs` still has 4 reds, all from the 7 unlisted constants Task 13 recorded; no guardrail-packs finding.
    - No exports moved (`index.ts` exports untouched), so no baseline change. Nothing retired, no sweep. `packages/extensions/CHANGELOG.md` Unreleased has a Task 14 line.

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
- (Task 2, low) Plaintext `http:` to a host-named non-loopback OPA endpoint (an in-cluster service without TLS) needs a kernel `pinnedFetch` option such as `allowPlaintextHosts`. Today only a loopback sidecar may use `http:`. This is a kernel contract change, so it is out of scope for this plan. Raise it only if a host asks.
- (Task 3, medium) The kernel emits `decision.resolved` without awaiting observer handlers (`src/agent-session/session/resume.ts:53`), so governance's closing `tool_approval` ledger append can finish after `resume()` drains and `dispose()` returns, and a process that exits there loses the record. Plan 254's `tenant-query.test.ts` restart test depends on winning that race. Fix: either the kernel awaits `decision.resolved` observers before the resumed run starts (or tracks in-flight observer work and drains it in `dispose`), or governance writes the closing record from an awaited hook. Needs a kernel decision, so it goes to the backlog.
- (Task 12, low) `workflow_suspended` still ends the workflow span and its open children with `error` (`workflow-instrumentation.ts`), so a workflow waiting on a `humanGate` raises the workflow error rate the way `run.suspended` did for agents. Same fix as Task 12: end `ok` with `prism.workflow.suspended: true` and record the duration with an outcome label. Left out because the task scoped agent runs only.
