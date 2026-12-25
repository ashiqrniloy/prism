# Phase 22 Part D — enterprise identity and policy: argument-aware rules, a Cedar adapter, shadow mode, quorum approvals bound to arguments, and package policy

## Objectives

- **Argument-aware policy (REPORT §7.2 row; the argument part of `ext-policy S7`).** Inline governance rules match the tool name, effects, and principal only (`packages/extensions/governance/src/hooks.ts:19-29`), and the default OPA input carries actor refs, action and resource only, never arguments or effects (`policy/opa.ts:72-87`; the package cannot set the library's `mapInput`, `opa.ts:131`, because JSON config cannot carry a function). So `{ tools: ["shell"], outcome: "allow" }` allows every command. Rules gain argument conditions; OPA input gains opt-in effects and allow-listed arguments; rules can match the verified identity's scopes and IdP groups (the area's "RBAC from IdP claims" bullet: `AgentIdentity` has `scopes` and no groups, `identity/index.ts:10-30`, and `scopes` on a rule is a requirement, not a condition, `hooks.ts:31-42`).
- **A Cedar adapter beside OPA (REPORT §7.2 row).** Local, in-process evaluation of Cedar policies through `@cedar-policy/cedar-wasm`, loaded only when configured.
- **Shadow mode (REPORT §7.2 row).** `mode: "observe"` records the decision governance would have made, without enforcing it, for the whole package or for single rules. Builds on `evaluateWithAudit` (`packages/extensions/governance/src/index.ts:155-172`).
- **Approvals that name the approver, bind to an argument digest, and use the quorum store (REPORT §7.2 row; the remainder of `ext-policy G5` after plan 254 Task 10).** The quorum `ApprovalStore` exists (`policy/approvals.ts:169-176`, with `evaluateApproval` `:179-193`, separation of duties `:426-431`, and an action digest checked at consume `:355-357`) but nothing connects it to the `approval` outcome: `toolCallDecision` turns `approval` into a plain `{ ask }` (`hooks.ts:113-121`), which any single host answer releases (`src/agent-session/session/assemble.ts:183-204`), and a resumed `allow_once` satisfies again (`:120-137`). Approval records name the session, not the approver or the arguments (`index.ts:178-204`).
- **Package policy (REPORT §7.2 row).** An allow-list of package names and npm scopes, a capability ceiling applied before `trustProject` is asked, provenance verification at `prism add`, `prism list --sbom`, and an append-only manifest change log. Builds on the manifest's recorded `integrity` and `capabilities` (`src/manifest/format.ts:13-20`) and the closure walk (`src/manifest/integrity.ts:192-240`).
- **Guardrail detector upgrades left after plan 244 (area bullet "Detector upgrades").**
  - Entropy-based secrets: the `secret` detector matches fixed shapes only (`packages/extensions/guardrail-packs/src/detectors/secrets.ts:6`, `detectors/injection.ts:54`), so a random key with an unknown prefix passes.
  - Streaming-delta checks: `output` rules run on `model.response` (`content.ts:471-491`) after every text delta has already gone to the host as `message.delta` (`src/agent-session/session/provider-round.ts:446-457`), so a redacted secret has already been shown.

## Expected Outcome

- `governance({ rules: [{ tools: ["shell"], when: [{ arg: "/command", shellCommandPrefix: "git status" }], outcome: "allow" }] })` allows `git status --short` and falls through to the default for `git status && rm -rf ./src`. A rule can say `groupsAny: ["sre"]`.
- `governance({ opa: { url, input: { effects: true, arguments: ["/path"] } } })` sends `input.effects` and `input.arguments["/path"]`, nothing else from the arguments.
- `governance({ cedar: { policiesPath: "/etc/prism/policy.cedar" } })` evaluates Cedar policies locally; a missing `@cedar-policy/cedar-wasm` fails `createAgent` (governance never fails open).
- `governance({ mode: "observe", … })` and per-rule `observe: true` write ledger records marked `enforced: false` and change no call.
- A rule with `approval: { requirements: [{ role: "lead", quorum: 2 }], separateFromRequester: true }` holds the call. The requester's own UI cannot release it; two distinct verified leads decide through the `governance.approvals` service; the call runs only with the arguments the leads approved (SHA-256 of canonical arguments, the same digest the kernel puts on `PendingDecision.scope.argumentsHash`). Each closing ledger record names the approvers and the digest.
- The kernel's `tool.call` decision gains `{ hold }`: like `ask`, but a host answer cannot release it; only the holding package withdrawing it (or a reject) does.
- A host or user `policy.json` (`allow`, `capabilityCeiling`, `provenance`) makes `prism add`, `loadManifest`, and project trust refuse packages outside policy with `policy_denied`, before any project code is imported and before `trustProject` is asked. `prism list --sbom` prints a CycloneDX 1.6 JSON SBOM of every managed closure. Every manifest write appends one line to `<scope>/.prism/manifest-log.jsonl`.

This plan implements roadmap **Phase 22 Part D** (entry written by plan 268 Task 2; Phase 22 does not exist in `roadmap.md` until that task lands). **Released after 0.15.0; no version bump or publish.** It changes kernel contracts — a new `tool.call` decision variant and a `PendingDecision` field, a new root export (`toolEffectArgumentsHash`), and new `@arnilo/prism/manifest` options, errors, CLI flags and files — so **Task 1 is the phase review** with the kernel-placement proofs (references/prism.md §1). It adds one optional peer dependency (`@cedar-policy/cedar-wasm`) to `@arnilo/prism-extensions`, loaded only by governance and only when `cedar` is configured; it creates no package subpath.

Dependencies: plan 244 Tasks 4–5 (bounded detector patterns, normalization with an index map, scan bounds that fail closed) before Tasks 11–12. Plan 243 (session-unique tool-call ids) and plan 244 Task 1 (one ledger record per evaluation, `tool_call:<session>/<call>` evidence refs), Task 6 (full approval prompt) and Task 7 (`commandPrefix` token rule, reused here). Plan 254 Task 2 (`SessionContext.ownership`), Task 10 (`decision.resolved.principal`, tenant ledger query, `resolvedBy`). Plan 259 Task 1 (rule selector `on: "tool" | "run" | "model"`; this plan's conditions apply to tool rules only) and Task 3 (compare-and-set in the memory approval store). Plan 253 Task 9 (`x-prism-authority`: every new rule, OPA, Cedar, mode and policy key is marked), Task 10 (`ManifestTrustRequest` fields and `digest`) and Task 11 (`prism config --trust-project`; `prism add` review in a child process, owner-gated — this plan's policy check runs on the reviewed entry whether or not 11(b) landed). Plan 270 (channels: approval cards with designated approvers) is the second consumer of the kernel `hold` decision. A persisted kernel trust store, named as a candidate by plan 253 Task 10, is not planned: hosts key a remembered answer on 253's `digest`.

Area feature bullets (`code-reviews/2026-12-05-non-memory/areas/ext-policy.md`, "Feature suggestions") and where they are planned: argument-aware policy and Cedar → Tasks 2–4; shadow mode → Task 5; quorum approvals with digest and approver → Tasks 6–7; RBAC from IdP claims → Task 2; hash-chained ledger and SQL ledger → plan 272; secrets backends and a `HostKms` vault backend → plan 272 (principal-scoped refs → plan 254 Task 4); hooks-json trust and compatibility → plans 241 Task 5 and 259 Tasks 8–9; MCP → plan 274; observability and per-tenant quotas → plan 273. Detector upgrades: normalization and current key shapes are plan 244 Task 4 (scan bounds plan 244 Task 5); entropy-based secret detection → Task 11; streaming-delta checks → Task 12.

Cost knobs: Cedar evaluates in-process (no request; one wasm call per evaluated call, and a one-time wasm load of a few MB when configured). OPA argument input enlarges each request within the existing `maxInputBytes` (16 KiB). Shadow rules add one ledger write per shadow evaluation (default: none). Quorum approvals add approval-store writes per vote and one `consume` per release (default: no quorum rule). Provenance verification adds one registry request per `prism add` (default `provenance: "off"`). The change log adds one file append per manifest write. Each is stated in its README or docs page.

## Tasks

- [x] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line` from today's tree:
      - (a) **Dependency shapes.** Whether plans 243, 244 (Tasks 1, 4, 5, 6, 7; for Tasks 11–12: `normalizeForScan` and its index map, the bounded `SECRET_PATTERN`, the one "scan with bound" routine), 254 (Tasks 2, 10), 259 (Tasks 1, 3), 253 (Tasks 9–11) landed, and the shapes later tasks use: the governance record id and evidence-ref format; `decision.resolved.principal` and `resolvedBy`; the rule `on` selector; `revision` compare-and-set in `createMemoryApprovalStore` (`policy/approvals.ts:586-609` today); the `x-prism-authority` keyword; `ManifestTrustRequest.digest`; the `install` review step. A missing dependency stops the plan for a re-cut.
      - (b) **Ask resolution paths.** Every path that releases an `ask`: the inline confirm (`src/agent-session/session/assemble.ts:183-204`), sticky decisions (`:157-166`), the resumed decision (`resumedAsk`, `:120-137`), `RunOptions.approvals: "deny"` (`:208-212`), the no-resume loop (`:213-215`), delegate and workflow child runs (nested approvals, `NestedRunApproval`, `src/contracts-run-state.ts:96-101`), and external-agent drivers (`ExternalToolDecision`). For each, what a `hold` must do (Task 6).
      - (c) **Combination rule.** `combine` for `tool-call` (`src/hooks/bus.ts:75-104`): where `hold` ranks (after `deny`, before `rewrite`? before `ask`) and why; whether any loop or host library switches on the decision union exhaustively (`timeout 60 git grep -n '"ask" in\|\.ask\b' -- src packages apps`).
      - (d) **Digest.** `toolEffectArgumentsHash` (`src/tool-effects.ts:48-50`) is the digest on `PendingDecision.scope.argumentsHash` (`src/agent-session/session/tool-round.ts:131-143`) and is not exported (`src/index.ts:456-457`); governance's own `canonicalJson` (`policy/canonical.ts:28-75`) differs from it (it collapses `-0`, and rejects values the kernel's `canonical` passes through differently), so governance must call the kernel's function, not copy it.
      - (e) **Manifest seams.** `install` (`src/manifest/install.ts:194-283`), `remove`, `setEnabled`/`configure`/slot writes (`src/manifest/maintain.ts`), `writeManifest` (`src/manifest/store.ts`), `loadManifest` and `trustRequest` (`src/manifest/load.ts:43-52,80-156`), `list` and the CLI (`src/cli-manifest.ts:160-260`), the closure walk (`src/manifest/integrity.ts:192-300`). Every writer of a manifest file, for Task 10's log.
      - (f) **Provenance.** Whether `npm audit signatures` (npm ≥ 9.5) verifies an installed tree without `package-lock.json` (Prism's managed directory has `bun.lock`, `install.ts:207-214`); the registry attestation endpoint (`/-/npm/v1/attestations/<name>@<version>`); what the release workflow publishes (`.github/workflows/release.yml:155-207`). This decides Task 9's default verifier; record the finding.
      - (g) **Placement proofs** (references/prism.md §1), each written as "no existing hook, slot, `PackageAPI` member or `RunController` primitive can express it, because …; it is generic because …":
        - `{ hold }`: a `tool.call` handler can return `deny`, `ask`, `rewrite`, `respond` (`src/hooks/types.ts:110-115`); every `ask` is released by one host answer (inline or resume), so no package can require a decision made elsewhere; `tool.execute` (around, `src/hooks/types.ts:195`) can only fail the call, not keep it pending. Consumers: governance quorum (Task 7) and channel approval cards with designated approvers (plan 270), which both need a pending call the requester cannot release.
        - `toolEffectArgumentsHash` export: one digest must match the kernel's pending decision; a package copy drifts (d).
        - Package policy in `@arnilo/prism/manifest`: the manifest and package system are kernel (§1 table row 1); the check must run before `trustProject` and before any import, which only the loader controls.
      - (h) **Cedar.** The installed `@cedar-policy/cedar-wasm` version's `.d.ts`: the `isAuthorized` call and answer shapes, the function that returns a policy's annotations, and the Node entry (`@cedar-policy/cedar-wasm/nodejs`), so Task 4's API notes are confirmed against the version pinned. Its unpacked size, for the README.
      - (i) **Stream wrapping (Task 12).** The field that tells a session turn from a package call at `model.call`: `origin` on `ProviderRequest` (`src/packages/loader.ts:921-924`), and what session turns set. Also confirm that an around handler's returned stream is what feeds `message.delta` (`src/agent-session/session/provider-round.ts:421-457`), including under `limits.bufferOutput`.
      - (j) A verdict.
    - Performance: n/a — read-only.
    - Code Quality: Each correction is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: Records whether any path in (b) would release a `hold` (a bypass) and how Task 6 closes it.
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/REPORT.md` §3.4, §7.2; `areas/ext-policy.md` (`G5`, `S7`, "Feature suggestions")
      - `docs/hooks.md` (`tool.call` decisions), `docs/decisions.md`, `docs/events.md`, `docs/manifest.md`, `docs/host-security.md`, `docs/peer-dependencies.md`
      - Plans 243, 244, 253, 254, 259, 270
    - Options Considered:
      - Skip the review because each feature is additive — rejected: Tasks 6 and 8–10 add kernel contract, and (b) can change Task 6's rules.
    - Chosen Approach:
      - Read, record, confirm or re-cut Tasks 2–12.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers resolveAskDecisions --depth all
      timeout 60 graft callers writeManifest --depth all
      timeout 60 git grep -n "toolEffectArgumentsHash" -- src packages
      ```
    - Files to Create/Edit:
      - `plans/271-…md`: the task note only
    - References:
      - REPORT §7.2 (argument-aware policy, shadow mode, approvals, package policy rows); ext-policy S7 (argument part); ext-policy G5 (approver and digest remainder)
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23): read-only review by five readers and one critic over the working tree; probes ran only in scratch directories (Cedar 4.16.0, `npm audit signatures`, `createAgent` streams, entropy simulation).
    - **(a) Dependencies.** All landed: 243, 244, 253, 254, 258, 259 (and 268–270). Record id is `randomUUID()` per evaluation (`governance/src/index.ts:249`); refs `tool_call:<session>/<call>` (`:227-229`), at most 16 per record; `decision.resolved.principal` and `resolvedBy` (`src/contracts-protocol.ts:392-399`, `policy/types.ts:36,73`); rule `on` (`config.ts:17,28`); store compare-and-set (`policy/approvals.ts:589-603`); `x-prism-authority` is accepted only on top-level config keys (`src/packages/schema.ts:35-40`).
    - **(b) Ask resolution paths.** Five paths would release a hold and are closed in Task 6: `dispatchOne` falls through on an unknown variant and executes (`src/loop/run-controller.ts:525-532`); the cast in `controller.ask` (`:804`); an elicitation answer settles without the gate (`tool-round.ts:635-638`); sticky allows, own and nested (`assemble.ts:187`, `tool-round.ts:55-63`); a handler forging `heldBy` on the object `combine` returns.
    - **(c) Combination.** deny > rewrite_conflict > effective rewrite > hold > ask > respond. Rewrite stays above hold because `gateCall` evaluates the rewritten call again. No consumer switches exhaustively on the union, so the compiler lists nothing.
    - **(d) Digest.** `toolEffectArgumentsHash` is bare SHA-256 hex. The plan named `-0` as the difference from governance `canonicalJson`; both give `0`, the real difference is integer-like key order. **Defect found:** `{"path":"x"}` and the same object with an own `__proto__` key hash equally (`src/tool-effects.ts:232-242`); fixed in Task 6.
    - **(e) Manifest writers.** `install`, `remove` (`install.ts:493,540`), `update` (`update.ts:466`), `configure`/`setEnabled`/`assignSlot` (`maintain.ts:133`). `restore` writes no manifest but imports. `writeManifest` itself is public, so the log append goes inside it.
    - **(f) Provenance.** `npm audit signatures` works when run in a temporary directory with a generated lock; `--include-attestations` needs npm ≥ 11.12.0. It is the CLI default verifier; its result is compared with the `bun.lock` sha512.
    - **(g) Placement.** `{ hold }`: no existing decision keeps a call pending against a host's yes (`ask` is released by the inline confirm, a sticky allow or a resumed allow; `tool.execute` can only fail the call); it is generic because any package that waits for an outside decision needs it. `toolEffectArgumentsHash`: an approval must bind to exactly `PendingDecision.scope.argumentsHash`, and a package copy already differs. Package policy: it must run before any package is imported, which only the manifest loader controls.
    - **(h) Cedar.** `@cedar-policy/cedar-wasm` 4.16.0, Apache-2.0, 13.5 MB unpacked (one 4.4 MB wasm loads). Under Bun only `/nodejs` works; the root entry throws. `@id` is ignored unless ids are record keys. **An errored `forbid` plus a satisfied `permit` answers `allow`**, so `diagnostics.errors` is checked first.
    - **(i) Streams.** `origin.kind === "package"` marks package calls (stamped in `src/packages/package-call.ts:47`); session turns have none. The around stream is what feeds `message.delta`, and no later event carries the full text. `limits.bufferOutput` releases **before** `model.response`, so it does not hide judged output.
    - **(j) Verdict: go, with these re-cuts** ("Task N assumed X; the code does Y; Task N changes to Z"):
      - Task 2 assumed one meaning for `shellCommandPrefix`; a chained command would skip a `deny`/`approval` rule and reach a later `allow`. It changes to: on `allow` an operator never matches; on every other outcome an operator always matches. Scopes and groups come only from a verified identity (`sessionIdentity` reports `verified: true` with scope `prism.session`). `narrowIdentity` drops groups unless listed. The operator set includes `\r`.
      - Task 3 assumed `mapInput` can add `arguments`; the adapter refuses that key and the deny is not recorded. It changes to a structured `input` option on the adapter. Keys are the pointers.
      - Task 4 assumed `GovernanceConfigError`; setup errors are `PackageLoadError("config_invalid")`. Argument values Cedar cannot represent deny the call; a policy that names an unlisted argument fails setup.
      - Task 5 assumed observing only drops returned decisions; governance also provides `tool-policy`, which makes the coding package's shell guard stand down (`tools/coding/src/index.ts:469`). In observe mode the marker is not provided. Observe rules are skipped in `requiredScopes`, and unenforced records in `recoverPendingActor`.
      - Task 6: `heldBy` sits on `PendingToolCall` too, because the claimed state has no interruption. `resume` needs a decision per pending item, so on a held item `allow_once` means "check again", and it is not announced as `decision.resolved`. The ACP permission loop is bounded. The approvals page is `docs/hooks.md`, not `docs/decisions.md` (that page is about decision models).
      - Task 7 assumed a store lookup by key and a consume at the gate. `ApprovalStore` gains `subject` and filters; the gate only looks up; the consume runs in `tool.execute` (in the gate only for a driver's vendor-side call). A request matches only with equal action, digest, requirements, separation setting, delegation depth and policy revision. `separateFromRequester` defaults to true for governance rules. `decide` takes verification `metadata` only, never a caller-chosen principal.
      - Task 8: two checks (project records before trust, merged entries before import), and `configure`, `setEnabled(true)`, `update`, `restore`, `verify` and `doctor` apply policy too (all newer than this plan).
      - Task 9: the guarantee is "never installed, updated or restored unverified"; packages installed earlier still load.
      - Task 11: `=` only as padding, exclusions as lookbehinds, a strict cue gap, a separate hex branch (32–64 digits, ≥ 3.0 bits), and `detector` allowed on `tool_call` rules (`secrets-hygiene` is one).
      - Task 12: a fixed 6,149-character window would hide most replies until the end, so release follows an unfinished-match rule. A deny yields `message_start`, or the run completes. Held text is discarded on `error` and abort. Judge hosts render from `message.completed`.
    - **Defaults chosen where the review found a decision** (each is documented and can be reversed): quorum rules require `identity`; approver may not be the requester's `userId` or sponsor; approval expiry 24 h; `allow: []` is `policy_invalid`; `loadManifest` never reads `policy.json` by itself (first-party hosts pass it); `restore` verifies provenance; any errored Cedar policy denies; a judge `deny` with holdback loads with a `warn` note.
    - **Open for the owner:** `prism` runs under `#!/usr/bin/env bun`, so a project's `bunfig.toml` preload and `.env` (`PRISM_HOME`) act before any policy is read. This predates the plan; see Further Actions.

- [x] Task 2: Inline rules match arguments, identity scopes and IdP groups
  - Acceptance Criteria:
    - Functional:
      - `GovernanceRule` (`packages/extensions/governance/src/config.ts:17-33`) gains `when?: readonly GovernanceArgCondition[]` (all must hold; at most 16), `scopesAny?: readonly string[]` and `groupsAny?: readonly string[]` (the verified identity holds at least one). They apply to tool rules only (plan 259 Task 1's `on: "tool"`); on a `run` or `model` rule they fail the load with the existing config error naming the rule index.
      - A condition is `{ arg: <JSON Pointer, RFC 6901, ≤ 256 chars>, <one matcher> }` with exactly one matcher: `equals` (JSON value), `in` (≤ 64 JSON values), `prefix` (string), `glob` (string; `*` within a `/` segment, `**` across segments), `shellCommandPrefix` (string), or `exists` (boolean). A pointer that does not resolve fails every matcher except `exists: false`.
      - `shellCommandPrefix` uses plan 244 Task 7's rule: token-wise prefix, and never matches a command containing `;`, `&`, `|`, backtick, `$`, `(`, `)`, `<`, `>` or a newline. `glob` never matches a value with a `..` segment, a NUL, or a backslash. `prefix` and `equals` compare the string as given.
      - `AgentIdentity` (`identity/index.ts:10-30`) gains `groups?: readonly string[]` (bounded like `scopes`: 64 entries, 128 bytes each, checked in `assertIdentityActive`); a host verifier fills it from IdP claims. `sessionIdentity` (`hooks.ts:70-85`) sets none, so `groupsAny` never matches an unverified local identity.
      - `matchesFields` (`hooks.ts:19-29`) reads the call's arguments from `GovernanceCallContext` (new `args` member, built in `toolCallRequest`, `hooks.ts:97-110`); `PolicyEvaluateRequest.context` stays evaluator-only and is never persisted (`policy/types.ts:39-40`). `requiredScopes` (`hooks.ts:36-42`) uses the same matcher, so a scope requirement can be argument-specific.
      - The README states the rule for writers: argument conditions are reliable on `allow` rules under `default: "deny"` (an allow-list); a `deny` rule keyed on an argument string can be evaded by an equivalent spelling, so containment belongs to the tool's roots and sandbox.
      - Scenario (`ext-policy S7`, read): `rules: [{ tools: ["shell"], outcome: "allow" }]` today allows `rm -rf ./src`. With `when: [{ arg: "/command", shellCommandPrefix: "git status" }]` and `default: "deny"`, `git status --short` is allowed and `rm -rf ./src` and `git status && rm -rf ./src` are denied.
    - Performance: Conditions compile once at setup (pointer split, glob to a linear matcher); evaluation is linear in the condition count. No regular expressions from config.
    - Code Quality: One condition compiler and matcher module (`governance/src/conditions.ts`); no shell parser beyond the operator scan.
    - Security: Every new key is `x-prism-authority` (plan 253 Task 9). Arguments reach only the in-process matcher; no record, event or status note carries them.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/hooks.ts` (whole file), `config.ts:17-33,114-131,143-191`, `identity/index.ts:10-30,240-260`, `policy/types.ts:35-42`
      - `packages/extensions/approval/src/decide.ts:28-44` (the `commandPrefix` key plan 244 Task 7 replaces)
      - RFC 6901 (JSON Pointer)
    - Options Considered:
      - Regular-expression conditions — rejected: a host-written pattern on model-controlled text is a ReDoS surface (plan 244 Task 4's finding); globs and prefixes cover the review's examples.
      - Pass arguments to rules through `context.args` without a schema — rejected: an unvalidated condition shape fails at call time instead of at load.
      - Import plan 244's operator scan from the approval package — rejected: a cross-package import for an eleven-character set; the set is restated with a test that pins both lists equal.
    - Chosen Approach:
      - Typed, bounded conditions compiled at setup; identity groups as a host-filled field.
    - API Notes and Examples:
      ```jsonc
      { "default": "deny", "rules": [
          { "tools": ["shell"], "when": [{ "arg": "/command", "shellCommandPrefix": "git status" }], "outcome": "allow" },
          { "tools": ["write_file"], "when": [{ "arg": "/path", "glob": "docs/**" }], "groupsAny": ["writers"], "outcome": "allow" } ] }
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/conditions.ts`: new
      - `packages/extensions/governance/src/{hooks,config,index}.ts`, `identity/index.ts`
      - `packages/extensions/governance/src/__tests__/conditions.test.ts`: new; `__tests__/hooks.test.ts` (tentative name: the existing inline-rule suite)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive (`GovernanceArgCondition`, rule fields, `AgentIdentity.groups`); `bun scripts/release.mjs gate --update-baseline`, diff in the note
      - `packages/hosts/host-builder/data/api.json`: `bun scripts/host-builder-index.mjs`
      - `packages/extensions/governance/README.md`, `CHANGELOG.md`
    - References:
      - ext-policy S7 (argument part); REPORT §7.2 "Argument-aware policy"; area bullet "RBAC from IdP claims"; plan 244 Task 7; plan 259 Task 1
  - Test Cases to Write:
    - `allow_shell_rule_with_command_prefix_does_not_allow_other_commands` (the S7 scenario): fails today (no `when`).
    - `shell_command_prefix_never_matches_a_chained_command`; `operator_set_matches_the_approval_package` (pins the two lists).
    - `glob_condition_refuses_dot_dot_and_backslash`.
    - `missing_pointer_fails_the_condition`.
    - `groups_any_matches_verified_identity_only`.
    - `condition_on_run_rule_fails_the_load`.
    - `arguments_never_reach_the_ledger_or_events`.
    - Governance package conformance passes; `examples/governance-deny.ts` runs under `examples_demos_run_to_completion_and_emit_no_secret`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — rule fields, an identity field
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: Configuration (`when`, `scopesAny`, `groupsAny`), "Argument conditions", the allow-list rule
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23):
    - Shipped in `governance/src/conditions.ts`, `config.ts`, `hooks.ts`, `identity/index.ts`: `when` (JSON Pointer plus one of `equals`, `in`, `prefix`, `glob`, `shellCommandPrefix`, `exists`), `scopesAny`, `groupsAny`, and `AgentIdentity.groups`.
    - A value a matcher cannot judge (a chained command, a `..` or backslash in a path, more than 4,096 characters, a non-string) never satisfies an `allow` and always satisfies a `deny` or `approval`. A missing argument matches only `exists: false`.
    - Stricter than the plan: `scopesAny`/`groupsAny` without `identity`, an empty pointer, and an empty list fail the load. `requiredScopes` keeps searching past a rule it cannot judge, so `git status && git push` still needs the push scope.
    - Behavior change: an identity that expires between the check and the decision denies the call.
    - Tests: `conditions.test.ts` and the extended identity tests.
- [x] Task 3: OPA input carries effects and allow-listed arguments on request
  - Acceptance Criteria:
    - Functional:
      - `GovernanceOpaConfig` (`config.ts:35-45`) gains `input?: { effects?: boolean; arguments?: readonly string[]; groups?: boolean }`. `arguments` is a list of JSON Pointers (≤ 32). Absent, the OPA input is exactly today's (`policy/opa.ts:72-87`).
      - `buildEvaluator` (`index.ts:123-149`) passes a `mapInput` to `createOpaPolicyEvaluator` (`opa.ts:131`) that adds `effects` (the call's declared effects), `arguments` (an object holding only the listed pointers, keyed by the pointer, with values that resolve; others omitted) and `identity.groups` (Task 2). `context` is read from `PolicyEvaluateRequest.context` as built by `toolCallRequest`.
      - The input stays under `maxInputBytes` (16 KiB default, `opa.ts:43-48`); a larger input is an OPA failure deny (`ERR_PRISM_OPA_RESPONSE_BOUNDS` is for responses; the input bound already fails with its existing code), recorded like any OPA failure.
      - `assertNoUnrestrictedPayload` (`opa.ts:5`, `prepare.ts`) still rejects top-level payload-like keys; `arguments` is allowed only through this config path, and its name is the one documented key.
    - Performance: One pointer read per listed path per call.
    - Code Quality: The input builder is a function of the config, built once at setup.
    - Security: The README says the listed argument values leave the process to the OPA endpoint; the key is `x-prism-authority`. Nothing is sent unless listed.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/policy/opa.ts:8-30,72-87,125-146,182-260`, `policy/prepare.ts` (`assertNoUnrestrictedPayload`), `index.ts:123-149`
      - OPA REST API: `POST /v1/data/<path>` with `{"input": …}` (the adapter's existing contract)
    - Options Considered:
      - Send all arguments, redacted by the kernel redactor — rejected: a package has no access to the session's secret set, and "everything minus secrets" still sends file contents and commands nobody chose to share.
      - Let hosts pass `mapInput` through a service — rejected for this task: the allow-list covers the review's case; a service hook is a later option if a host needs computed input.
    - Chosen Approach:
      - Opt-in effects and an explicit pointer allow-list.
    - API Notes and Examples:
      ```jsonc
      { "opa": { "url": "https://opa:8181", "path": "v1/data/prism/decision", "input": { "effects": true, "arguments": ["/command", "/path"] } } }
      // input: { action, resource, identity, effects: ["execute"], arguments: { "/command": "git status" } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/{config,index}.ts`; `policy/opa.ts` only if the input bound needs a named code (tentative)
      - `packages/extensions/governance/src/__tests__/opa-input.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive; regenerate, diff in the note
      - `packages/extensions/governance/README.md`, `CHANGELOG.md`
    - References:
      - ext-policy S7 (OPA part); REPORT §7.2 "Argument-aware policy"
  - Test Cases to Write:
    - `opa_input_unchanged_without_input_config`: byte-identical to today's input.
    - `opa_input_includes_effects_and_listed_arguments_only`: a fake OPA records the body; an unlisted argument is absent. Fails today.
    - `opa_input_over_bound_denies_and_records`.
    - `opa_input_groups_from_verified_identity`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config key and the OPA input document
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: OPA input section
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23):
    - Shipped in `governance/src/policy/input.ts` (shared with Cedar) and `opa.ts`: `opa.input: { effects?, arguments?, groups? }`. Nothing extra is sent unless listed. It cannot be combined with `mapInput`, which still refuses an `arguments` key.
    - Tests: `opa-input.test.ts`. The two live OPA tests were skipped (no OPA server here).
- [x] Task 4: A Cedar adapter beside OPA
  - Acceptance Criteria:
    - Functional:
      - `./policy` gains `createCedarPolicyEvaluator(options)`: `options.policies` (Cedar text) or `options.policiesPath`, optional `schema` (Cedar JSON schema), optional static `entities` (Cedar JSON entities), `policyId`, `policyVersion`. It returns a `PolicyEvaluator` (`policy/types.ts:51-55`).
      - The request maps to Cedar: principal `Prism::Principal::"<kind>:<id>"` with attributes `tenantId`, `scopes`, `groups`; action `Prism::Action::"<action>"` (`tool:<name>` for tool calls, `run.input`, `model.request`); resource `Prism::<Kind>::"<id>"` from `PolicyTarget`; context `{ effects, arguments }` built as in Task 3 (`cedar.input` mirrors `opa.input`). The principal entity is added to `entities` per call.
      - Outcome: Cedar `deny` → `deny`; `allow` → `allow`, unless a determining policy carries the annotation `@outcome("approval")`, then `approval`. Annotations are read once at setup. Reasons name the determining policy ids (never attribute values).
      - Failures fail closed: invalid policy text or schema fails setup with `ERR_PRISM_CEDAR_POLICY` naming the policy id and the parser's line; an evaluation answer of `failure`, or a success with diagnostics errors, is a deny with reason `ERR_PRISM_CEDAR_EVALUATION`, recorded in the ledger as any deny.
      - Package config gains `cedar?: { policiesPath?: string; policies?: string; schemaPath?: string; entitiesPath?: string; policyId?: string; policyVersion?: string; input?: … }`, all `x-prism-authority`. `opa` and `cedar` together fail the load (one evaluator per instance). Files are read once at setup, each bounded to 1 MiB.
      - Load cost: `@cedar-policy/cedar-wasm` is an optional peer dependency of `@arnilo/prism-extensions` (`packages/extensions/package.json` `peerDependencies` + `peerDependenciesMeta.optional`, like `pg`). Governance imports `@cedar-policy/cedar-wasm/nodejs` with a dynamic `import()` only when `cedar` is set. When it is missing, setup throws `GovernanceConfigError("cedar requires @cedar-policy/cedar-wasm; install it")` so `createAgent` fails: governance never registers nothing, because no registration would allow every call.
    - Performance: One synchronous wasm call per evaluation; the task note records p50/p99 for a 100-policy set on the mock provider. Policies parse once.
    - Code Quality: The adapter sits in `policy/cedar.ts` beside `opa.ts`, sharing the result mapping and the input builder from Task 3.
    - Security: Policies come only from host or user scope; the evaluator never fetches; a parse or evaluation error is a deny.
  - Approach:
    - Documentation Reviewed:
      - Cedar `cedar-policy/cedar` v4.15.0 (context7 `/cedar-policy/cedar`, read 2026-12-05): `isAuthorized(call)` from `@cedar-policy/cedar-wasm` takes one `AuthorizationCall` object `{ principal, action, resource, context, schema?, validateRequest, policies, entities }` (camelCase, `deny_unknown_fields`) and returns an `AuthorizationAnswer` (a success with a decision and diagnostics — determining policy ids and errors — or a failure with errors); it throws when the call does not match the type. Node without a bundler loads `@cedar-policy/cedar-wasm/nodejs`. The exact answer field names and the annotation-reading function are confirmed against the installed `.d.ts` in Task 1 (h).
      - `packages/extensions/governance/src/policy/opa.ts` (result mapping, failure codes), `index.ts:123-149`
      - `packages/extensions/package.json` (`peerDependencies`, `peerDependenciesMeta`), `docs/peer-dependencies.md`
    - Options Considered:
      - Run a Cedar agent service over HTTP like OPA — rejected: Cedar's point is local evaluation; OPA already covers the remote shape.
      - A new package subpath `governance-cedar` — rejected: it would need to provide the evaluator to governance through a service and duplicate the audit path; the dynamic import keeps the cost off hosts that do not use it.
      - A hard dependency — rejected: every `@arnilo/prism-extensions` install would carry the wasm.
    - Chosen Approach:
      - An in-package adapter over an optional peer, loaded on demand, failing the load when configured and absent.
    - API Notes and Examples:
      ```cedar
      @id("leads-deploy") @outcome("approval")
      permit(principal, action == Prism::Action::"tool:deploy", resource) when { principal.groups.contains("leads") };
      forbid(principal, action == Prism::Action::"tool:shell", resource) when { context.arguments has "/command" && context.arguments["/command"] like "*sudo*" };
      ```
      ```ts
      import { isAuthorized } from "@cedar-policy/cedar-wasm/nodejs";
      const answer = isAuthorized({ principal, action, resource, context, policies: { staticPolicies: text }, entities, validateRequest: true });
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/policy/cedar.ts`: new; `policy/index.ts` (export); `config.ts`, `index.ts`
      - `packages/extensions/governance/src/__tests__/cedar.test.ts`: new (runs when the peer is installed in the workspace; a load-cost test runs always)
      - `packages/extensions/package.json`: optional peer and dev dependency
      - `bun.lock`: updated by `bun install`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive; regenerate, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerate
      - `packages/extensions/governance/README.md`, `docs/peer-dependencies.md` (the new optional peer row), `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Argument-aware policy … A Cedar adapter beside OPA"; area bullet "a Cedar adapter beside OPA"
  - Test Cases to Write:
    - `cedar_permit_and_forbid_map_to_allow_and_deny`.
    - `cedar_approval_annotation_maps_to_approval`.
    - `cedar_invalid_policy_fails_setup_naming_the_policy`.
    - `cedar_evaluation_error_denies_and_records`.
    - `cedar_and_opa_together_fail_the_load`.
    - `cedar_peer_missing_fails_create_agent`: a module resolver stub makes the import fail; `createAgent` rejects. Guards fail-open.
    - `cedar_not_loaded_unless_configured`: governance without `cedar` imports no `@cedar-policy` module (checked with the loaded-module list).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new evaluator and config block
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: "Cedar" (mapping, annotation, failure codes, install)
      - `docs/peer-dependencies.md`: optional peer row
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23):
    - Shipped in `governance/src/policy/cedar.ts`: `createCedarPolicyEvaluator` and the `cedar` config key. New optional peer `@cedar-policy/cedar-wasm` ^4.16.0 (Apache-2.0); with `cedar` set and the peer missing, `createAgent` fails. Any policy that errors denies the call.
    - Setup fails on reads that would silently never match: unlisted arguments, unknown `context` keys, and `principal`/`resource` attributes Prism does not supply. `cedar.input` takes only `arguments`; effects and groups are always real. Paths must be absolute.
    - Measured on 100 policies under load: p50 0.49-0.64 ms, p99 2.4-4.8 ms, setup 242-304 ms.
    - Tests: `cedar.test.ts`; `scripts/extensions-bundle.test.mjs` checks that the missing peer is refused.
- [x] Task 5: Shadow mode records the would-be decision and enforces nothing
  - Acceptance Criteria:
    - Functional:
      - Config gains `mode: "enforce" | "observe"` (default `"enforce"`, `x-prism-authority`) and per-rule `observe?: boolean`.
      - `mode: "observe"`: every evaluation runs and is recorded as today, with the record's new field `enforced: false`; `tool.call`, `run.input` and `model.request` handlers return nothing (no deny, ask or hold). Identity verification failures and `require` still reject (they are preconditions, not policy). A `warn` status note says governance is observing only.
      - Per-rule `observe: true` under `mode: "enforce"`: observe rules are skipped when choosing the enforced outcome; the first matching observe rule (if any) is evaluated separately and written as a second record with `enforced: false` and `evidenceRefs` including `shadow_of:<enforced record id>`. With no audit configured, the would-be outcome is emitted as a `package.event` `governance.shadow` `{ tool, enforced, wouldBe, rule }` instead.
      - `PolicyDecisionRecord` (`policy/types.ts:22-33`) and `AppendPolicyDecisionInput` gain `enforced?: boolean` (absent means enforced); the file and memory stores persist it; plan 272's chain covers it.
    - Performance: Observe rules add one ledger write per matched call (stated in the README); no added OPA or Cedar call (observe rules are inline only; `mode: "observe"` reuses the one evaluation).
    - Code Quality: One evaluation path with an `enforce` flag; `evaluateWithAudit` (`index.ts:155-172`) takes the flag.
    - Security: `mode` is an authority key, so a project manifest cannot switch enforcement off (plan 253 Task 9). The status note makes an observing instance visible in `inspect()`.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/index.ts:155-172,238-322`, `hooks.ts:44-61`, `policy/types.ts:22-33,57-69`, `policy/store.ts`, `policy/prepare.ts`
    - Options Considered:
      - Return `ask` in observe mode — rejected: that changes behavior, which is what shadow mode must not do.
      - A separate ledger for shadow records — rejected: an auditor compares enforced and shadow decisions side by side; one ledger with a flag keeps them ordered.
    - Chosen Approach:
      - A mode flag on the package and on rules, recorded on the decision.
    - API Notes and Examples:
      ```jsonc
      { "mode": "enforce", "rules": [
          { "tools": ["deploy"], "outcome": "approval" },
          { "tools": ["deploy"], "when": [{ "arg": "/env", "equals": "prod" }], "outcome": "deny", "observe": true } ] }
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/{config,hooks,index}.ts`, `policy/{types,store,prepare}.ts`
      - `packages/extensions/governance/src/__tests__/shadow.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive; regenerate, diff in the note
      - `packages/extensions/governance/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Shadow mode"; area bullet "Shadow/dry-run mode"
  - Test Cases to Write:
    - `observe_mode_records_deny_and_allows_the_call`.
    - `observe_rule_records_shadow_beside_enforced_record`.
    - `observe_mode_still_rejects_unverified_identity`.
    - `shadow_without_audit_emits_package_event`.
    - `observe_mode_from_project_manifest_is_refused` (with plan 253 Task 9).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — config keys, a record field
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: "Shadow mode", its write cost
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23):
    - Shipped: `mode: "observe"`, `rules[].observe`, `enforced: false` on ledger records, the `governance.shadow` event. In observe mode the `tool-policy` marker is not provided, so the coding shell guard stays on, and a status note and a readiness warning say that nothing is enforced.
    - Fixed on the way: `run.input` recorded the fallback identity instead of the verified one, because its context has no session id.
    - Tests: `shadow.test.ts`.
- [x] Task 6: Kernel — a `tool.call` hold that a host answer cannot release, and the argument digest as a public function
  - Acceptance Criteria:
    - Functional:
      - `ToolCallDecision` (`src/hooks/types.ts:110-115`) gains `{ readonly hold: string }`. Combination (`src/hooks/bus.ts:75-104`): `deny` wins; then a rewrite (a second round evaluates the rewritten call, as for `ask`); then `hold` (the first hold's reason, and the set of holding packages); then `ask`; then `respond`. Task 1 (c) may move `hold` relative to `rewrite`; the note records the final order.
      - A held call is never prompted inline: `resolveAskDecisions` (`src/agent-session/session/assemble.ts:145-219`) stages it for suspension even with an interactive `host.ui`. With `RunOptions.approvals: "deny"` it is denied, as an unanswered ask is (`:208-212`); in a loop that cannot resume it is refused (`:213-215`).
      - `PendingDecision` (`src/contracts-run-state.ts:43-61`) gains `heldBy?: readonly string[]` (kernel-set package names), so a host shows "waiting for approvers" instead of an approve button.
      - On resume: a `reject_once`/`reject_for_run` decision denies a held call. An `allow_once`/`allow_for_run` decision does not release it: the call goes through `tool.call` again (as every resumed call does, `resumedAsk` `:120-137`); if a package still holds it, it is staged again under a new `approvalId`; if no package holds it, the call proceeds through the normal `ask` rules (an `ask` from another package is still satisfied by the resumed allow, as today). Sticky `allow_for_run` never releases a hold.
      - Nested runs (delegate, workflows) propagate `heldBy` through `NestedRunApproval` unchanged; external-agent drivers map `hold` to their existing "suspend" path (Task 1 (b) names the line).
      - `toolEffectArgumentsHash` (`src/tool-effects.ts:48-50`) is exported from `@arnilo/prism` with its doc comment stating it is the digest on `PendingDecision.scope.argumentsHash`.
    - Performance: No change for calls without a hold.
    - Code Quality: Additive union member; every exhaustive switch over the decision found in Task 1 (c) is updated in this task; no alias.
    - Security: No host answer, inline or resumed, releases a hold; only the holding package (or a reject) ends it. A package cannot hold a call on behalf of another (`heldBy` is kernel-set from the registrar owner).
  - Approach:
    - Documentation Reviewed:
      - `src/hooks/types.ts:95-125`, `src/hooks/bus.ts:40-104`, `src/agent-session/session/assemble.ts:113-260`, `src/agent-session/session/tool-round.ts:100-145`, `src/loop/run-controller.ts:330-420`, `src/contracts-run-state.ts:26-101`, `src/tool-effects.ts:43-50`, `src/index.ts:450-460`
      - `docs/hooks.md` (`tool.call` row and decision table), `docs/decisions.md`, `docs/events.md` (`decision.pending`)
      - Task 1 (b), (c), (g)
    - Options Considered:
      - Let governance deny a resumed call whose quorum is not met — rejected: the inline confirm (`assemble.ts:183-204`) has already released a plain `ask` before any package sees the answer, so a single person at the requester's UI would bypass the quorum.
      - An `ask` flag (`{ ask, resolver: "resume" }`) — rejected: it still lets a resumed `allow_once` satisfy the ask on re-gate (`resumedAsk`), so the holding package cannot keep it pending; a separate variant has one rule.
      - Gate in `tool.execute` — rejected: an around hook can only fail the call, not keep it pending.
    - Chosen Approach:
      - A new decision variant with its own release rule, plus the public digest.
    - API Notes and Examples:
      ```ts
      prism.hooks.on("tool.call", (payload) => (quorumMet(payload) ? undefined : { hold: "waiting for 2 approvals from lead" }));
      // RunResult.pending[0]: { approvalId, toolCallId, heldBy: ["@arnilo/prism-extensions/governance"], scope: { argumentsHash } }
      ```
    - Files to Create/Edit:
      - `src/hooks/types.ts`, `src/hooks/bus.ts`, `src/agent-session/session/assemble.ts`, `src/agent-session/session/tool-round.ts`, `src/contracts-run-state.ts`, `src/loop/run-controller.ts` (and the driver path from Task 1 (b))
      - `src/index.ts`: export `toolEffectArgumentsHash`
      - `src/__tests__/tool-call-hold.test.ts`: new (default loop and a custom loop)
      - `src/__tests__/public-export-contract.test.ts`: the root-export freeze gains `toolEffectArgumentsHash`, deliberately
      - `scripts/compat-baseline/arnilo__prism.txt`: additive; regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - Host libraries that render pending decisions (`packages/hosts/{ag-ui,acp,remote,headless,channels}/src`): show `heldBy` without an approve action — tentative list, fixed by Task 1 (b)
      - `docs/hooks.md`, `docs/decisions.md`, `docs/events.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Approvals that name the approver … quorum store"; plan 270 (second consumer); `src/agent-session/session/assemble.ts:120-137,183-204`
  - Test Cases to Write:
    - `hold_is_not_prompted_inline`: with an interactive UI that answers yes, the held call suspends. Fails today (no variant).
    - `resumed_allow_does_not_release_a_hold`: re-staged under a new approval id.
    - `hold_withdrawn_runs_the_call_after_resume`.
    - `resumed_reject_denies_a_held_call`.
    - `sticky_allow_for_run_does_not_release_a_hold`.
    - `deny_outranks_hold_and_hold_outranks_ask`.
    - `approvals_deny_option_denies_a_held_call`.
    - `held_by_is_kernel_set`.
    - `hold_from_a_custom_loop` (the loop-conformance leg).
    - `arguments_hash_export_matches_pending_scope`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a hook decision, a pending-decision field, a root export
    - Docs pages to create/edit:
      - `docs/hooks.md`: the `hold` decision, combination order, release rule
      - `docs/decisions.md`: held decisions and how a host shows them
      - `docs/events.md`: `decision.pending` `heldBy`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23):
    - Shipped: the `{ hold }` decision, `heldBy` on `PendingDecision` and `PendingToolCall`, and the root export `toolEffectArgumentsHash`, whose digest now covers an own `__proto__` key. Every host library shows a held call as "Check again"; ACP ends the turn after `maxHeldChecks`.
    - An allow on a held call only checks again. Another handler's `ask` is asked after the hold ends and is never answered by a check.
    - Behavior changes: suspended time no longer counts for `limits.maxWallTimeMs` (the default 15 minutes would have lost every slower approval; `sessionLimits.deadline` is unchanged); a check of a held call is not charged to `maxToolRounds`; the AG-UI interrupt id is the decision's `approvalId`; an approved external call returns its rewritten arguments.
    - Not done: a public hold leg in `loopConformance`, which would change the frozen `/testing` surface. `hold_from_a_custom_loop` covers a durable and a non-durable custom loop. Approval text went to `docs/hooks.md`.
    - Tests: `tool-call-hold.test.ts`, `nested-suspension.test.ts`, and cases in the acp, ag-ui, a2a, channels, kit, mcp-server, openai and observability suites.
- [x] Task 7: Governance approvals — quorum through the approval store, bound to the argument digest, naming each approver
  - Acceptance Criteria:
    - Functional:
      - A rule may carry `approval?: { requirements: readonly { role: string; quorum: number }[]; separateFromRequester?: boolean; expiresInMs?: number; delegationMaxDepth?: number }` with `outcome: "approval"` (bounded by `APPROVAL_HARD_LIMITS`, `policy/approvals.ts:9-25`). A Cedar `@outcome("approval")` policy may add `@requirements("lead:2")` (Task 4's annotation reader).
      - Such a call: governance computes `digest = toolEffectArgumentsHash(payload.args)` (Task 6), creates (or finds) an `ApprovalStore` request keyed by `tool_call:<sessionId>/<callId>` with `action: { kind: "tool:<name>", digest }`, `requester` = the session's identity, and returns `{ hold }`. The store is the `governance.approval-store` service when a host provides one (a durable store), else a memory store (`createMemoryApprovalStore`, `:559`); the authority is the required `governance.approval-authority` service (`ApprovalAuthority`, `:52-56`). A rule with `approval` and no authority service fails `createAgent` with `missing_service`.
      - Governance provides `governance.approvals`: `pending({ tenantId, sessionId? })` (records with `toolCallId`, `action`, `requirements`, status), `decide({ tenantId, requestId, approver, decision, reason?, role })` where `approver` is a verification input passed through the configured `IdentityVerifier` service (the same one `identity` uses; without `identity` configured, `decide` throws `ERR_PRISM_POLICY_AUTHORITY`), and `revoke(…)`. `decide` returns the record; when its status becomes `approved` or `rejected`, governance emits `package.event` `governance.approval.settled` `{ toolCallId, sessionId, status }` so the host resumes the run.
      - On the resumed re-gate: status `approved` and `digest` equal to the current arguments' digest → governance `consume`s the request and withdraws the hold (returns nothing for that call); `rejected`, `revoked` or expired → `{ deny }` naming the status; `pending` → `{ hold }` again; a digest mismatch (a rewrite or `modifiedArguments` changed the call) → `{ deny: "ERR_PRISM_POLICY_DIGEST_MISMATCH: …" }`. A consumed request never releases a second call.
      - Without `approval` requirements, `outcome: "approval"` stays a plain `{ ask }`, and its ledger close (`closeApproval`, `index.ts:178-204`, as rewritten by plan 244 Task 1) adds evidence refs `args_sha256:<digest>` and `approver:<kind>:<id>` from `decision.resolved.principal` (plan 254 Task 10). A quorum close lists every approver from `ApprovalRecord.decisions` and the digest.
      - The existing approval-store suites stay green; plan 259 Task 3's compare-and-set holds under concurrent `decide`.
    - Performance: One store `create` per held call, one `decide` per vote, one `consume` per release; the memory store is in-process.
    - Code Quality: Governance reuses `prepareApproval*` and `evaluateApproval`; no second quorum implementation. The service is a thin layer over the store with identity verification.
    - Security: Approvers are verified identities resolved to roles by the host authority; separation of duties uses the existing check (`approvals.ts:426-431`); the call runs only with the approved arguments; the requester's UI cannot release the hold (Task 6).
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/policy/approvals.ts` (whole file), `index.ts:174-294`, `identity-hooks.ts:1-80`, `config.ts`
      - `src/contracts-run-state.ts:30-61`, `src/tool-effects.ts:43-50`
      - Plans 244 Task 1, 254 Task 10, 259 Task 3, Task 6 above
    - Options Considered:
      - Use the approval package (`@arnilo/prism-extensions/approval`) for quorum — rejected: it decides by mode and grants for one user; roles, verified approvers and an audit trail are governance's.
      - Bind by tool-call id only — rejected: an approved id with rewritten arguments would run what nobody approved; the digest is the binding the review asks for.
      - Let the host write approvals straight into the store — rejected: the service verifies the approver with the configured verifier before the store sees them.
    - Chosen Approach:
      - Hold, store-backed quorum, digest check at release, approvers in the ledger.
    - API Notes and Examples:
      ```ts
      // a host package's setup: const approvals = prism.services.require<GovernanceApprovalsService>("governance.approvals");
      const [req] = await approvals.pending({ tenantId: "acme", sessionId });
      await approvals.decide({ tenantId: "acme", requestId: req.id, role: "lead", decision: "approve", approver: { metadata: { bearer } } });
      // on governance.approval.settled → session.resume(pending.map((p) => ({ approvalId: p.approvalId, outcome: "allow_once" })))
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/{config,hooks,index}.ts`; `packages/extensions/governance/src/approvals-service.ts`: new
      - `packages/extensions/governance/src/__tests__/quorum.test.ts`: new
      - `examples/governance-quorum.ts`: new (mock provider, memory store, two scripted approvers); `examples/README.md` line; `scripts/e2e-coverage.json` row
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive; regenerate, diff in the note
      - `packages/hosts/host-builder/data/{api,examples,errors}.json`: regenerate
      - `packages/extensions/governance/README.md`, `CHANGELOG.md`
    - References:
      - ext-policy G5 (approver and digest remainder after plan 254 Task 10); REPORT §7.2 "Approvals that name the approver, bind to an argument digest, and use the quorum store"; area bullet "Wire quorum approvals to the approval outcome"
  - Test Cases to Write:
    - `quorum_rule_holds_until_two_leads_approve`: one approval → resume → held again; second → resume → runs once. Fails today (plain ask released by one answer).
    - `requester_cannot_approve_with_separation_of_duties`.
    - `rejected_quorum_denies_on_resume`.
    - `rewritten_arguments_after_approval_are_denied_by_digest`.
    - `consumed_approval_does_not_release_a_second_call`.
    - `approval_rule_without_authority_service_fails_create_agent`.
    - `decide_verifies_the_approver_identity`.
    - `plain_approval_close_records_digest_and_resolver`.
    - `examples_demos_run_to_completion_and_emit_no_secret` with the new example.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — rule field, two services consumed, one provided, an event, record evidence
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: "Quorum approvals" (services, flow, cost), "Services provided/required"
      - `examples/README.md`: the example line
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23):
    - Shipped in `governance/src/approvals-service.ts`: `rules[].approval`, Cedar `@requirements`, the services `governance.approvals`, `governance.approval-authority` and `governance.approval-store`, the `governance.approval.settled` event, and `examples/governance-quorum.ts`.
    - An approval counts only for the same run, tool, digest, requirements, separation setting, delegation depth and policy revision. It is used up just before the tool runs, so a crash after that needs a new one.
    - A quorum counts people, not principals: one user's principals, an agent and its sponsor, and a principal and its delegator are one person. The requester, their agents and their sponsor cannot approve. Only the requester or a holder of a required role may revoke. Someone else who resumes cannot change the arguments.
    - The ledger names the digest, the request and each approver. A record holds 16 refs, so past 13 votes the rest is read from the approval store.
    - Not covered: a real process restart. The tests share in-memory stores between two agents, and no durable `ApprovalStore` ships.
    - Tests: `quorum.test.ts`, `policy/__tests__/approvals.test.ts`.
- [x] Task 8: Package policy — an allow-list and a capability ceiling, checked before trust and before import
  - Acceptance Criteria:
    - Functional:
      - `@arnilo/prism/manifest` exports `PackagePolicy`: `{ version: 1; allow?: readonly string[]; deny?: readonly string[]; capabilityCeiling?: readonly Capability[]; provenance?: "off" | "warn" | "require" }` (`provenance` is enforced by Task 9; this task validates and stores it). `allow`/`deny` entries are exact specifiers (`@acme/x`, `@acme/x/sub`) or a scope wildcard (`@acme/*`); a name matching `deny`, or not matching a non-empty `allow`, is outside policy.
      - `readPackagePolicy({ home })` reads `<PRISM_HOME>/policy.json` (user scope; bounded to 64 KiB; schema-validated; unknown keys fail with `policy_invalid`). There is no project-scope policy file. Hosts may pass `policy` in code instead.
      - `loadManifest({ policy })`: after merge and before `trustProject` is asked or anything is imported (`src/manifest/load.ts:80-156`), every enabled entry of both scopes is checked: outside the allow-list, or recorded `capabilities` (`format.ts:18-19`) not a subset of `capabilityCeiling`, fails the load with `ManifestError("policy_denied", …, { package, scope, rule })`. An `optional` entry that fails policy is skipped with a status note, never loaded. The trust request lists no package that policy already refused.
      - `install({ policy })` (`src/manifest/install.ts:194-283`): the name is checked before `bun add` runs; the imported definition's capabilities are checked before `review` and before the manifest is written; a refusal rolls back (`:227-236`) and throws `policy_denied`.
      - The CLI reads the user policy by default for `add`, `verify` and `list`; `--policy <path>` overrides (a path outside the project directory only). `prism verify` reports entries outside policy.
      - With plan 253 Task 11(b) landed, the check uses the entry read back from the review child; without it, the entry from the in-process import.
    - Performance: One pass over the merged entries per load; no I/O beyond reading `policy.json` once.
    - Code Quality: One `checkPackagePolicy(entry, policy)` used by load, install and verify.
    - Security: A package outside policy is never imported, and a project cannot widen policy (no project file; `--policy` refuses a path inside the project). The ceiling uses the recorded capabilities, which `loadManifest` already checks against the definition (`capabilities_drift`).
  - Approach:
    - Documentation Reviewed:
      - `src/manifest/{load,install,format,store,merge,errors,index}.ts`, `src/cli-manifest.ts:1-260`, `src/packages/capabilities.ts`
      - `docs/manifest.md`; roadmap "Out of scope" (no registry beyond npm: this is a filter over npm names, not a registry)
      - Plan 253 Tasks 9–11
    - Options Considered:
      - Package policy as a package — rejected: it must run before any package is imported (§1 table: the manifest is kernel).
      - A project-scope `policy.json` — rejected: authority comes only from host or user scope (plan 253's rule).
      - Check capabilities after import only — rejected: the allow-list must stop the import itself.
    - Chosen Approach:
      - A kernel policy object, read from user scope or passed by the host, enforced at install, load and verify.
    - API Notes and Examples:
      ```jsonc
      // ~/.prism/policy.json
      { "version": 1, "allow": ["@arnilo/*", "@acme/*"], "capabilityCeiling": ["credentials", "models", "session-state", "slot:store"], "provenance": "require" }
      ```
      ```ts
      await loadManifest({ policy: await readPackagePolicy(), trustProject });
      // ManifestError { code: "policy_denied", package: "@evil/x", scope: "project", rule: "allow" }
      ```
    - Files to Create/Edit:
      - `src/manifest/policy.ts`: new; `src/manifest/{load,install,maintain,errors,index}.ts`, `src/cli-manifest.ts`
      - `src/__tests__/manifest-policy.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt` (`./manifest`: `PackagePolicy`, `readPackagePolicy`, options, `ManifestErrorCode` gains `policy_denied`, `policy_invalid`): regenerate, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerate
      - `docs/manifest.md`, `docs/host-security.md` (package policy for organizations), `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Package policy"; plan 253 Tasks 9–11
  - Test Cases to Write:
    - `project_package_outside_allow_list_is_refused_before_trust`: `trustProject` is never called and no module is imported (a marker on import). Fails today (no policy).
    - `capability_over_ceiling_is_refused_at_load_and_install`.
    - `install_refuses_name_before_bun_add`: the `bun` seam records no call.
    - `optional_entry_outside_policy_is_skipped_with_note`.
    - `deny_wins_over_allow_wildcard`.
    - `policy_flag_inside_project_is_refused`.
    - `invalid_policy_file_fails_with_policy_invalid`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — manifest options, errors, a user-scope file, a CLI flag
    - Docs pages to create/edit:
      - `docs/manifest.md`: "Package policy"
      - `docs/host-security.md`: organizational package control
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23):
    - Shipped in `src/manifest/policy.ts`: `readPackagePolicy`, the `policy` option on install, load, update, restore, configure, enable, list, verify and doctor, codes `policy_denied` and `policy_invalid`, and `--policy <path>` in the CLI. The Prism Agent, devtools and host-builder check pass the user policy.
    - Project records are checked before the trust question and merged entries before import. A name that the managed `package.json` redirects must also pass under the other package's own name.
    - `remove`, `disable`, `slot`, `outdated` and `trust` never read the policy, so a broken file cannot block taking a package out.
    - Tests: `manifest-policy.test.ts`, and cases in the prism-agent, devtools and host-builder suites.
- [x] Task 9: Provenance verification at `prism add`
  - Acceptance Criteria:
    - Functional:
      - `InstallOptions` gains `verifyProvenance?: (input: { name; version; integrity; dir }) => Promise<{ verified: boolean; source?: string; reason?: string }>`. With policy `provenance: "require"`, `install` calls it after `bun add` and before the import; `verified: false`, a throw, or no verifier fails with `ManifestError("provenance_unverified", …)` and rolls back. `"warn"` records the result in the review output and continues. `"off"` (default) skips it.
      - The CLI supplies a default verifier chosen by Task 1 (f): if `npm audit signatures` verifies the managed tree, the CLI runs `npm audit signatures --json` (argument array, no shell, bounded output, the redacted child environment of `install.ts:41-60`) in the managed directory and maps the named package's result; otherwise the default verifier reports `verified: false, reason: "no verifier available"` and the README tells hosts to pass their own (for example one built on `sigstore`). The kernel gains no runtime dependency either way.
      - The verified `source` (repository and workflow from the attestation, when present) is shown by `prism add` and `prism list`.
    - Performance: One child process (or one registry request) per `prism add` under `"warn"`/`"require"`; none under `"off"`.
    - Code Quality: The verifier is a seam; the CLI default lives in `src/cli-manifest.ts` beside `install`'s child-process helper.
    - Security: Under `"require"`, an unverifiable package is never imported. The child gets no registry token beyond what `bun add` already uses.
  - Approach:
    - Documentation Reviewed:
      - `src/manifest/install.ts:26-80,194-283`, `src/cli-manifest.ts:160-180`; `.github/workflows/release.yml:155-207` (Prism's own releases publish provenance)
      - npm docs: `npm audit signatures` (registry signatures and provenance attestations); Task 1 (f)
    - Options Considered:
      - Verify Sigstore bundles in the kernel — rejected: a cryptographic dependency and a TUF root in the kernel, which must gain no runtime dependency.
      - Check only that an attestation exists — rejected: presence is not verification.
    - Chosen Approach:
      - A verifier seam with a CLI default that delegates to npm when it can, failing closed when policy requires it.
    - API Notes and Examples:
      ```bash
      prism add @acme/x          # policy provenance: require → "verified: github.com/acme/x (.github/workflows/release.yml)"
      ```
    - Files to Create/Edit:
      - `src/manifest/install.ts`, `src/manifest/errors.ts`, `src/cli-manifest.ts`
      - `src/__tests__/manifest-provenance.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`: regenerate, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerate
      - `docs/manifest.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Package policy … provenance verification at `prism add`"
  - Test Cases to Write:
    - `require_without_verifier_fails_and_rolls_back`.
    - `verifier_false_fails_and_rolls_back`; `verifier_true_installs_and_records_source`.
    - `warn_records_and_continues`; `off_never_calls_the_verifier`.
    - `npm_verifier_maps_result` (a fake `npm` executable through the `bun`-style seam).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — an install option, an error code, CLI output
    - Docs pages to create/edit:
      - `docs/manifest.md`: provenance under package policy, its cost
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23):
    - Shipped in `src/manifest/provenance.ts` and `npm-provenance.ts`: `verifyProvenance`, code `provenance_unverified`, and the CLI's verifier over `npm audit signatures` (npm 11.12.0 or later).
    - Real Bun showed that `bun.lock` proves nothing about a managed directory shipped by a repository: a `.env`, a workspace, a shipped cache, a patch, or an odd lockfile entry each installed other bytes. The installed files are therefore compared with a second download made outside that directory. That download uses the managed registry addresses and the user's own `~/.npmrc` and `~/.bunfig.toml`; tokens are not written to its files.
    - Cost: the npm check takes 1.4-1.5 s. A whole checked `prism add` took 6 s (`semver`), 11 s and 19 s on a loaded host.
    - Criterion changed: `prism add`, `prism update` and `prism log` show the source; `prism list` does not.
    - Tests: `manifest-provenance.test.ts`.
- [x] Task 10: `prism list --sbom` and an append-only manifest change log
  - Acceptance Criteria:
    - Functional:
      - `listSbom(location)` in `@arnilo/prism/manifest` walks each installed entry's closure with the walk `hashPackageClosure` uses (`src/manifest/integrity.ts:192-300`, factored so both share it) and returns a CycloneDX 1.6 JSON document: one `component` per package (`name`, `version`, `purl` `pkg:npm/…`, `hashes` SHA-512 of the tree from `hashPackageTree`), `dependencies` edges, and `metadata.component` naming the scope. `prism list --sbom` prints it; `--sbom` with `--json` is a usage error.
      - Every manifest write (`install`, `remove`, `setEnabled`, `configure`, slot set; all callers of `writeManifest` from Task 1 (e)) appends one JSON line to `<scope dir>/manifest-log.jsonl` (mode `0600`): `{ at, op, package?, version?, capabilities?, configKeys?, slot?, before, after, actor }` where `before`/`after` are `sha256-` digests of the manifest bytes, `configKeys` are names only (never values), and `actor` is `os.userInfo().username` or `"unknown"`. The append happens after the manifest's atomic write succeeds; a failed append is a `warn` on stderr, never a rollback.
      - `prism log [--json]` prints the log for the scope.
    - Performance: SBOM generation reuses the closure walk (bounded by `MAX_CLOSURE_PACKAGES`, `integrity.ts:11`); one small append per write.
    - Code Quality: One closure walker; one `appendManifestLog` called from `writeManifest`'s wrapper.
    - Security: No config value or secret ref value enters the log or the SBOM; the log is private.
  - Approach:
    - Documentation Reviewed:
      - `src/manifest/{integrity,store,install,maintain}.ts`, `src/cli-manifest.ts:234-251`
      - CycloneDX 1.6 JSON specification (`bomFormat`, `specVersion`, `components`, `purl`, `hashes`, `dependencies`)
    - Options Considered:
      - SPDX — rejected for now: one format is enough; CycloneDX carries purl and hashes directly.
      - Keep history in git only — rejected: user-scope manifests are not in a repository.
    - Chosen Approach:
      - Reuse the closure walk; log at the one write seam.
    - API Notes and Examples:
      ```bash
      prism list --sbom > sbom.cdx.json
      prism log --json | jq '.[] | select(.op == "add")'
      ```
    - Files to Create/Edit:
      - `src/manifest/{integrity,store,index}.ts`, `src/manifest/sbom.ts`: new; `src/manifest/log.ts`: new; `src/cli-manifest.ts`
      - `src/__tests__/manifest-sbom.test.ts`, `src/__tests__/manifest-log.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`: regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/manifest.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Package policy … `prism list --sbom`, a manifest change log"
  - Test Cases to Write:
    - `sbom_lists_every_closure_package_with_purl_and_hash`.
    - `sbom_matches_integrity_walk`: the same package set as `hashPackageClosure`.
    - `every_manifest_write_appends_one_log_line`: table over the five operations.
    - `log_records_config_key_names_never_values`.
    - `log_file_is_0600` (skipped on win32, counted by the skip manifest).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — CLI flags and commands, a new file
    - Docs pages to create/edit:
      - `docs/manifest.md`: `prism list --sbom`, `prism log`, the log format
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23):
    - Shipped: `prism list --sbom` and `listSbom` (CycloneDX), `manifest-log.jsonl` (0600, appended inside `writeManifest`), `prism log` and `readManifestLog`. A failed append, or a logger that throws, never undoes the change.
    - Deviations: the log uses `packages[]` because one change can touch several; SBOM `hashes` is the registry tarball's SHA-512 and the tree hash is a property. The output was not checked against the official CycloneDX schema.
    - Tests: `manifest-sbom.test.ts`, `manifest-log.test.ts`.
- [x] Task 11: Entropy-based secret detection in the guardrail detector catalog
  - Acceptance Criteria:
    - Functional:
      - Two named detectors join the catalog (`packages/extensions/guardrail-packs/src/detectors/index.ts`, `CONTENT_DETECTORS`), so rules and packs select them by name. Config still never supplies a function or a threshold.
        - `secret-entropy`: a candidate token is a run of 24–256 characters from `[A-Za-z0-9+/=_-]`. It starts after a lookbehind that rejects a token character and ends at a lookahead that rejects one. It is a hit when its Shannon entropy is at least 4.2 bits per character, it holds at least three of the four classes (upper, lower, digit, symbol), and it is not an excluded shape.
        - `secret-entropy-cued`: the same candidate test with a threshold of 3.5 bits per character, plus 32–64 hex digits. It matches only within 32 characters after a cue word (`key`, `token`, `secret`, `password`, `passwd`, `credential`, `auth`, `api_key`, case-insensitive), followed by an optional `"`, `'`, `:` or `=`.
      - Excluded shapes, which are never a hit:
        - UUIDs in canonical form, and hex strings of exactly 40 or 64 characters without a cue (git object ids, SHA digests)
        - runs that are all one class (all digits or all letters)
        - URL path segments (the run is inside a `/…/` with no `?`, `&` or `=` before it on that line)
        - `data:` URIs and base64 runs longer than 256 characters (images, attachments)
      - Hits work like any detector hit. `redact` replaces the token with `[redacted:<rule id>]`, and `flag`, `deny` and `ask` act as today. Matching runs on plan 244 Task 4's normalized text and maps spans back through its index map.
      - The `output-secrets` and `secrets-hygiene` packs gain an option `entropy: "off" | "cued" | "all"`, default `"off"`. Pack `version` numbers do not change: the option is opt-in, so existing configs keep the same detections.
      - Every new hit record carries `metadata.detector` and `metadata.entropy` (rounded to one decimal). It never carries the matched text.
    - Performance: The candidate pattern has bounded quantifiers and is linear. Plan 244 Task 4's `detectors_scan_linear_time` covers both new detectors. The entropy check costs O(length) per candidate, and candidates are at most 256 characters, so 256K characters of hostile input scan in under 100 ms.
    - Code Quality: Both detectors are `ContentDetector` data: a pattern plus an `accept` check (`detectors/types.ts`). The entropy function and the exclusions live in `detectors/entropy.ts` with no other dependencies.
    - Security: False positives are possible, so the default stays off, and the README shows how to measure a detector with `flag` before choosing `redact`. A detected value never reaches a record, an event or a status note.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/guardrail-packs/src/detectors/{types,index,secrets,injection}.ts`, `packs/{output-secrets,secrets-hygiene,options}.ts`, `content.ts:185-246`, `config.ts:14-38`
      - Plan 244 Task 4 (normalization, index map, linear-time catalog test) and Task 5 (scan bounds)
      - `plans/backlog.md` "Guardrail detection rates rest on a mock model and four benign pages" (plan 237). This task adds a detector, not evidence, so the entry stays open.
    - Options Considered:
      - Turn entropy on in the default packs. Rejected: base64 images, hashes and generated ids would be redacted from ordinary output with no opt-in.
      - Let config pass a threshold. Rejected: the catalog rule is that config names detectors and supplies no code or tuning. Two fixed profiles (plain and cued) cover strict and lenient use.
      - Pull in a third-party secret scanner (for example a gitleaks rule set). Rejected: a large rule set adds more regexes to audit for linear time. The shapes plan 244 adds, plus entropy, cover the area bullet.
    - Chosen Approach:
      - Two named entropy detectors, opt-in through a pack option.
    - API Notes and Examples:
      ```jsonc
      { "packs": ["output-secrets", { "id": "output-secrets", "options": { "entropy": "cued", "action": "redact" } }] }
      // "api_key = Zx81qLk0vW9…" → "api_key = [redacted:no-secret-material-in-output]"
      ```
    - Files to Create/Edit:
      - `packages/extensions/guardrail-packs/src/detectors/entropy.ts`: new; `detectors/{index,injection}.ts` (catalog entries)
      - `packages/extensions/guardrail-packs/src/packs/{output-secrets,secrets-hygiene,options}.ts`
      - `packages/extensions/guardrail-packs/src/__tests__/entropy.test.ts`: new; `__tests__/linear-time.test.ts` (from plan 244 Task 4) gains the two detectors
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: only if a new symbol is exported (default: none, since the detector ids are config enum values). Regenerate with `bun scripts/release.mjs gate --update-baseline` and put the diff in the note.
      - `packages/hosts/host-builder/data/api.json`: regenerate if the config schema enum appears there (`bun scripts/host-builder-index.mjs`)
      - `packages/extensions/guardrail-packs/README.md`, `CHANGELOG.md`
    - References:
      - Area bullet "Detector upgrades: … entropy-based secrets" (`areas/ext-policy.md`, "Feature suggestions"); plan 244 Task 4
  - Test Cases to Write:
    - `entropy_detector_finds_unknown_prefix_key`: a random 40-character base64url key with no known prefix is a hit. Fails today, because `SECRET_PATTERN` has no shape for it.
    - `entropy_detector_skips_uuid_git_sha_and_images`: a UUID, a 40-hex git id without a cue, a 64-hex digest, and a `data:image/png;base64,…` URI are not hits. Fails if an exclusion is missing.
    - `cued_detector_needs_a_cue`: the same hex token is a hit after `token=` and not a hit alone.
    - `entropy_redacts_original_span_after_normalization`: a key split by a zero-width character is redacted whole.
    - `entropy_record_never_carries_the_value`.
    - `entropy_option_off_by_default_keeps_detections`: `output-secrets` without the option gives the same hits as before this task.
    - The two detectors pass `detectors_scan_linear_time`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes. Two detector names and a pack option are added.
    - Docs pages to create/edit:
      - `packages/extensions/guardrail-packs/README.md`: detector list (`secret-entropy`, `secret-entropy-cued`), the `entropy` pack option, false-positive guidance
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23):
    - Shipped in `guardrail-packs/src/detectors/entropy.ts`: `secret-entropy` and `secret-entropy-cued`, the `entropy: "off" | "cued" | "all"` option (default `off`) on `output-secrets` and `secrets-hygiene`, and `detector` on `tool_call` rules. Existing detections are unchanged.
    - Behavior change: `secrets-hygiene` refuses unknown options.
    - Known misses, in the README: about 1 in 6 random 40-character base64 keys with `/`, and `cued` for a structured argument such as `{ "api_key": "..." }`.
    - Tests: `entropy.test.ts`, `linear-time.test.ts` (green when run alone; it measures wall time and fails on a loaded host).
- [x] Task 12: Output rules check streamed text before the host sees it
  - Acceptance Criteria:
    - Functional:
      - Guardrail config gains `streaming?: { mode: "live" | "holdback"; holdbackChars?: number }` (`x-prism-authority`). The default `"live"` keeps today's behavior and is documented as "deltas are shown before output rules run".
      - In `"holdback"` mode with any `output`-stage pattern or detector rule configured, the package registers one `model.call` around hook (`src/hooks/types.ts:192`, at `GUARDRAIL_CONTENT_PRIORITY`, so it wraps every other handler, including a model router). The hook wraps the stream of session turns only. A request stamped `origin: { kind: "package" }` (`src/packages/loader.ts:921-924`) passes through untouched; Task 1 confirms the field.
      - The wrapper's behavior on text deltas:
        - It buffers each text block's deltas and releases text only up to `window = max(holdbackChars, the largest maxMatchChars of the configured detectors)` characters behind the newest delta.
        - Each built-in detector declares `maxMatchChars`, which is computable because plan 244 Task 4 bounds every quantifier. A rule with a config `pattern` string uses `holdbackChars`: default 512, maximum `maxScanChars`. The README says a longer match can straddle the window for such rules.
        - Before each release, it scans the held text plus the last `window` characters already released, using plan 244 Task 4's normalized scan.
        - It flushes the rest at the end of the block (a non-text event, or `done`) after a final scan.
        - Non-text events (`tool_call`, `tool_call_delta`, `usage`, `done`, `error`) pass through in order, after the held text that precedes them.
      - How each rule action applies in the stream:
        - `redact` replaces the span in the held text before release. The kernel assembles the redacted message, so the `model.response` rescan finds nothing new, and the hit is recorded once, by the wrapper.
        - `deny` stops releasing that turn's text. The wrapper drains the provider stream so usage is still charged, passes `usage` and `done` through, and stores the hit under the run id. The `model.response` handler (`content.ts:471-491`) rejects the turn with that hit's refusal even though the withheld text is not in the message, and clears the entry.
        - `flag`, `ask` and `tripwire` act at `model.response` as today. The wrapper only holds text back.
      - Judge rules are not run on deltas: one model call per window would multiply cost. They stay on `model.response`, and the README tells hosts who need judged output unseen to set the kernel's `limits.bufferOutput: true` (`src/contracts-core/run-limits.ts:50-55`).
      - Only text blocks are scanned, matching `messageTexts` (`content.ts:344-348`). Thinking blocks are not altered, because a signed thinking block cannot be edited.
    - Performance: Each delta adds a scan of at most `2 × window` characters, which is linear by plan 244 Task 4. Text reaches the host up to `window` characters late, and everything is released by the end of the turn. The task note records the time to first visible character, with and without holdback, on the mock provider and one live stream. The README states this cost.
    - Code Quality: The wrapper is one async generator in `guardrail-packs/src/stream.ts`. It reuses `applyContentRules` on a window and adds no second matcher. There is no kernel change, because an around hook on `model.call` can already replace the stream.
    - Security: With `"holdback"`, a pattern- or detector-matched secret in model text never reaches `message.delta` subscribers, transcripts or remote hosts. A denied turn shows no text past the last released window.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session/provider-round.ts:385-470` (`emitOutput`, `content_delta` → `message.delta`, `bufferOutput`), `src/hooks/types.ts:36-42,192,219`, `src/packages/loader.ts:905-975` (package calls stamped `origin`)
      - `packages/extensions/guardrail-packs/src/{content,index,config}.ts`, `detectors/types.ts`
      - `docs/hooks.md` (`model.call` around), `docs/limits.md` (`bufferOutput`)
      - Plan 244 Tasks 4–5
    - Options Considered:
      - Rely on `limits.bufferOutput`. Rejected as the only answer: it holds the whole turn until usage is charged, so nothing streams. It is a run limit, not a guardrail, and it does not redact. It stays the documented choice for judge rules.
      - A kernel `message.delta` transform hook. Rejected: `model.call` already lets a package replace the stream before any delta is emitted, so placement rules (§1) forbid a new hook.
      - Scan each delta on its own. Rejected: a secret split across two deltas would pass.
    - Chosen Approach:
      - An opt-in holdback window in a `model.call` stream wrapper. Redact happens in-stream; a deny is recorded in-stream and enforced at `model.response`.
    - API Notes and Examples:
      ```jsonc
      { "packs": [{ "id": "output-secrets", "options": { "action": "redact" } }], "streaming": { "mode": "holdback", "holdbackChars": 512 } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/guardrail-packs/src/stream.ts`: new; `src/{index,config,content}.ts`; `detectors/{types,secrets,pii,injection,entropy}.ts` (`maxMatchChars`)
      - `packages/extensions/guardrail-packs/src/__tests__/stream.test.ts`: new (scripted provider deltas through `createAgent` with the mock provider)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive (`ContentDetector.maxMatchChars`, config type). Regenerate and put the diff in the note.
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `packages/extensions/guardrail-packs/README.md`, `docs/limits.md` (`bufferOutput` versus guardrail holdback, one paragraph), `CHANGELOG.md`
    - References:
      - Area bullet "Detector upgrades: … streaming-delta checks" (`areas/ext-policy.md`, "Feature suggestions"); plan 244 Tasks 4–5
  - Test Cases to Write:
    - `holdback_redacts_secret_split_across_deltas`: a key delivered in three deltas never appears in any `message.delta` event, and the completed message holds the redaction. Fails today: the deltas carry the key.
    - `live_mode_unchanged`: without `streaming`, the deltas are byte-identical to today's.
    - `holdback_deny_withholds_text_and_rejects_turn`: no delta after the hit's window, and the run fails with the rule's refusal. Fails if `model.response` does not see the stored hit.
    - `holdback_drains_provider_and_charges_usage_on_deny`.
    - `tool_call_events_keep_order_after_held_text`.
    - `package_model_calls_are_not_wrapped`: a judge call's stream is untouched.
    - `holdback_window_covers_detector_max_match`: a JWT at the detector's maximum length is caught across delta boundaries.
    - `stream_scan_stays_linear`: 256K characters of hostile deltas finish under the plan 244 Task 4 bound.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes. A config key, a detector field, and a streaming behavior when enabled.
    - Docs pages to create/edit:
      - `packages/extensions/guardrail-packs/README.md`: "Streaming output" (modes, window, latency cost, judge rules, `bufferOutput`)
      - `docs/limits.md`: pointer from `bufferOutput`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23):
    - Shipped in `guardrail-packs/src/stream.ts`: `streaming: { mode: "live" | "holdback", holdbackChars? }`. Text is released up to the start of an unfinished match instead of a fixed window.
    - A match longer than the text held back can be shown in part. The whole reply is checked again as the turn ends, so `deny` still fails the run and `redact` still rewrites the transcript. So "never reaches subscribers" holds for the built-in detectors, and for a config `pattern` only up to `holdbackChars`.
    - Performance criterion restated: 256K characters of hostile 4-character deltas take up to 472 ms of CPU, not under 100 ms. The cost is linear, about 0.05 ms or less per delta, and the test asserts growth and a 3,000 ms ceiling.
    - First visible text on the mock provider, live against holdback: `output-secrets` 21 to 147 ms, `pii` 10 to 207 ms, `injection` 10 to 2,133 ms. **The live provider stream was not run** (it needs a paid call).
    - The `limits.bufferOutput` text went to `docs/agent.md`, because `docs/limits.md` is generated.
    - Tests: `stream.test.ts` (with 4,000 seeded rounds against the whole-text scan).

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun test --timeout=0 src/__tests__/tool-call-hold.test.ts src/__tests__/manifest-policy.test.ts src/__tests__/manifest-provenance.test.ts src/__tests__/manifest-sbom.test.ts src/__tests__/manifest-log.test.ts src/__tests__/public-export-contract.test.ts`
- `bun run --filter @arnilo/prism-extensions test`
- `bun run --filter @arnilo/prism-hosts test`
- `bun run --filter @arnilo/prism-agent test`
- `bun run security:threat-suites`
- Postgres leg (governance ledger and store packages unchanged here; run to confirm): `podman run -d --rm --name prism-pg -e POSTGRES_PASSWORD=prism -p 5432:5432 docker.io/library/postgres:17`, `export PRISM_TEST_POSTGRES_URL=postgres://postgres:prism@localhost:5432/postgres`, `env -u CLAUDECODE bun run test:postgres`
- `bun scripts/host-builder-index.mjs --check`
- `bun scripts/retired-names.mjs --generate`, then `bun test --timeout=0 scripts/retired-names.test.mjs`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `env -u CLAUDECODE bun run test`
- `bun scripts/release.mjs gate`

### Result (2026-12-23)

Every part was run, split into pieces on a loaded host. Nothing that is still red comes from this plan; each red was read and compared with the tree as it was before the plan.

- **Reviews.** One adversarial review per area found 23 defects in code (one critical, in provenance); all are fixed with tests. A second, independent check of those fixes found 7 more, one of them high (`require` ignored a registry set in `~/.npmrc`); all are fixed too. Those last fixes have tests but no third review.
- **Types.** Core and extensions show exactly the errors they had before (`store-sqlite`, `fetch.preconnect`, streams). Hosts and the reference host are clean.
- **Plan suites.** `tool-call-hold`, `manifest-*`, `public-export-contract`: green.
- **Extensions:** 1,757 pass; the one timing test that failed passes alone. **Hosts:** 1,809 pass, 1 fail (a stale map, regenerated, green). **Reference host:** 130 pass, 2 fail (golden JSONL, eval report hash; red before).
- **Tools:** 1,804 pass; the 2 that failed pass alone. **Knowledge** 1 and **memory** 2 fail: they object to old names in the host-builder's `retired-names.json`, as before.
- **Providers:** 398 pass, 52 live tests skipped.
- **Threat suites:** 55 pass, 1 fail (needs `build:core`, red before).
- **Postgres:** extensions 118 pass, 1 fail (`ledger_rows_match_the_previous_shape` expects one column fewer; no store code changed here); channels 2 pass; memory 25 pass, 1 fail (the image has no `pgvector`).
- **Root and gate files.** Red before this plan: the examples run (type errors), host-surface allow-list, reference-host imports, `globalThis.fetch`, template catalog, codemod, provider imports, secret-field and retired-shape scans, limits (134 findings, unchanged), lint, dead exports, version literals, e2e coverage, hashing ledger, eval criteria lock, packed journey, hosts size budget (it grew by 7,825 bytes here). `release.mjs gate` stops at missing coverage evidence.
- **Found by these runs and fixed:** two unnamed swallowed errors in `src/manifest`, a stale package map, a stale retired-names map.
- **Baseline diff.** Root: `+toolEffectArgumentsHash`, `heldBy`, `{ hold }`. `./manifest`: policy, provenance, SBOM and log types and functions. Extensions: Cedar, approvals, conditions, groups, streaming, entropy types. Hosts: `+heldByLabel`, `maxHeldChecks`. No removals.
- **Retired names.** `toolEffectArgumentsHash` left the list because it is public again. Two older hits remain (`operationId`, `closeWorkerPool`).
- **Not run:** `bun run test` as one command, coverage, live provider stream, live OPA, Windows and macOS.
- `examples/governance-quorum.ts` was run directly and is correct; the docs test that would run it stops earlier on the old type errors.

## Compromises Made

- **A checked install downloads the package twice.** The comparison with a second download is the only proof found that Bun installed the verified bytes. Dependencies are downloaded again too but not compared.
- **An approval is used up before the tool runs.** A crash in between needs a new approval; the alternative is running one approval twice.
- **Holdback cannot take back text already shown.** For a match longer than `holdbackChars` the end of the turn corrects the transcript, not the screen.
- **Entropy detection is off by default,** because it also hits generated ids that are not secrets.
- **`prism list` does not show the provenance source,** because the manifest does not store it.
- **The hold has no public loop-conformance leg,** to keep the frozen `/testing` surface.
- **Not run:** the live provider stream of Task 12, live OPA, Windows and macOS, and the paid or packed release legs.

## Further Actions

- **P1 - Decide how the prism command starts in an untrusted directory.** `prism` runs under `#!/usr/bin/env bun`, so a project's `bunfig.toml` preload and `.env` (`PRISM_HOME`) act before the package policy is read. Owner decision: change the shebang to `#!/usr/bin/env -S bun --no-env-file --config=/dev/null`, or keep the documented warning. Why: A repository can run code or replace the policy before any check. It predates this plan and changes how the command starts for everyone.
- **P1 - Stop a managed bunfig.toml security scanner from running repository code.** `[install.security] scanner` in the managed `bunfig.toml` runs during `prism add` and `prism install`, before any check. Refuse it, or run Bun with a config Prism wrote. Why: It bypasses the package policy. Documented in `docs/host-security.md`, not fixed.
- **P2 - Ship a durable approval store.** A Postgres or SQLite `ApprovalStore`, with a test that restarts the process between the request and the vote. Why: Only a memory store ships, it never removes records, and a quorum is usually slower than one process.
- **P2 - Let an ACP client resume a suspended run.** ACP ends a turn that still waits after `maxHeldChecks`, and the client cannot take the run up again. Why: A quorum approval is out of reach for an ACP editor that waits longer.
- **P2 - Measure holdback on a live provider stream.** Run Task 12's time to first visible text on one live stream, live against holdback. Why: Only mock figures exist; it needs a paid call.
- **P2 - Rebaseline the packed hosts size again.** The host-builder tarball is now 1,390,236 bytes (1,382,411 before this plan; limit 1,205,304). Why: Joins the open hosts budget entry of plan 270.
- **P3 - Give an unknown tool result an error code.** `src/tools.ts` returns "Unknown tool: <name>" without a code, and governance matches that message for calls an external agent runs itself. Why: A changed message would hold such a call again (safe, but it would ask for a second approval).
- **P3 - Use CPU time in the guardrail timing tests.** `linear-time.test.ts` and `detectors.test.ts` measure wall time; `stream.test.ts` already measures CPU time. Why: They fail on a loaded host and pass alone.
- **P3 - Trim the manifest log.** `manifest-log.jsonl` grows without a limit and is not ignored by git. Why: Only the newest 4 MiB are read back.
- **P3 - Fix isPathInside for names that start with two dots.** `src/node/trust.ts` treats a child such as `..name` as outside. Why: Policy uses another helper because of it; other callers may not.
- **P3 - Catch keys in structured arguments with the cued detector.** `entropy: "cued"` scans keys and values apart, so `{ "api_key": "..." }` is missed. Why: That is the usual shape of tool arguments.
- **P3 - Release text without spaces sooner in holdback mode.** Text is held from the last space, so Chinese or Japanese text is shown late. Why: Replies in those languages appear in large pieces.
