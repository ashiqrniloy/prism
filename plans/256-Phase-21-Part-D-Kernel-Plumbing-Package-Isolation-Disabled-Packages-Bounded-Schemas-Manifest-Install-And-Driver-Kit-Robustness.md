# Phase 21 Part D — kernel plumbing: package isolation, disabled packages, bounded schema patterns, manifest install and load, and driver-kit robustness

## Objectives

- Keep the capability narrowing a manifest-loaded package declares (kernel-plumbing KP-S2). `definitionFromExport` rebuilds the definition field by field and drops `capabilitiesFor` (`src/manifest/definition.ts:37-45`); the conformance kit's wrapper does the same (`src/testing/package-conformance.ts:121-129`).
- Stop any package from reading and mutating another package's resolved config (KP-S6). `packages.instances` needs no capability and returns the loaded entry's own config object inside a shallow freeze (`src/packages/loader.ts:1085-1122`).
- Make `disable.packages` disable a package (KP-4). Today it only removes the package's tools, sources, skills, commands and hooks after `setup` ran (`loader.ts:1343-1367`); its slot claim (resolved at `:1411-1413`, before `applyDisable` at `:1416`), provider and services stay, `onDispose` never runs, and `inspect()` shows it `loaded` with no `disabled.packages` key (`src/agent/inspect.ts:118-123`).
- Redact a package's `host.ui` text before it reaches the host (REPORT §2.2: found while drafting Phase 20; the loader forwards `title`, `detail`, labels and `message` unredacted, `loader.ts:565-596`).
- Stop a tool-argument `pattern` from blocking the event loop (KP-S1): a schema `pattern: "^(a+)+$"` with a 28-character argument took 4.4 s (`src/packages/schema.ts:230-239`, `:376-378`).
- Read skill files only after a size and type check, with fewer filesystem calls (KP-S9, KP-C4).
- Fix `prism add` validation order, rollback errors and re-adding one tarball path (KP-11, KP-12), and the manifest load's hashing cost and blind spots (KP-C3, KP-S7, KP-C2).
- Make `prism relay mcp` exit when the broker goes away (KP-5).
- Fix the driver kit: request handlers that block the JSON-RPC read loop (KP-10), a fixed 1 MiB line limit that kills a run (KP-2), a cached sign-in that never clears (KP-6), a 5-second bound on human approvals (KP-13), materialized skills that corrupt binaries and lose exec bits (KP-7), an unlocked shared `info/exclude` (KP-9), vendor process groups left behind on host exit (KP-8), and redaction needles with no floor (KP-S10).
- Close a leaked provider stream on package-call retries (KP-C5), split `loadPackages` (KP-C1), remove the retired `install.sh` (KP-14, KP-S11), and remove the area's duplicates and dead code.

## Expected Outcome

- A package installed through `prism add` and loaded through the manifest holds the capabilities its `capabilitiesFor(config)` returns, as it does when the host lists it in code; the conformance kit tests the narrowed package.
- `packages.instances(names)` returns deep-frozen clones. A package sees another package's `config` only when it declares the new `packages` capability; secret fields show their refs.
- A package named in `disable.packages` does not run `setup`, claims no slot, provides nothing, and `inspect()` lists it with status `disabled` and under `disabled.packages`.
- `host.ui` requests from packages reach the host with their display text redacted by the agent's redactor.
- In tool-parameter schemas (tolerant mode, including MCP tool schemas), a `pattern` with a nested unbounded quantifier, an alternation under an unbounded quantifier, or a backreference is ignored and reported as an ignored keyword; every other pattern is applied as today.
- `prism add pkg --version 1.x` fails before `bun add` runs; a rollback failure is attached as the error's `cause`; re-adding the same `file:/abs/pkg.tgz` succeeds.
- A manifest load hashes each dependency directory once per load and roots concurrently; installed optional dependencies are in the closure hash.
- The relay exits when the broker closes; the JSON-RPC peer never blocks reads on a request handler; an oversize vendor line is reported as invalid and reading continues; the line limit is configurable; an `auth` limit signal persists `signedIn: false`; approvals wait on their own bound; materialized skills keep bytes and the owner exec bit; concurrent exclude writes keep every block; a normal host exit stops the vendor's process group; only declared secrets are redaction needles.
- `install.sh` and its test are gone.

This plan implements roadmap **Phase 21 Part D** (entry written by plan 253 Task 2; Phase 21 does not exist in `roadmap.md` until that task lands). **Released after 0.15.0; no version bump or publish.** It changes kernel contracts — a new capability, `disable.packages` semantics, `AgentInspection.disabled.packages`, the redaction of `host.ui` requests, tolerant-mode `pattern` handling, `RunDirectory.writeFile` accepting bytes, `JsonRpcPeerOptions` request handling, the hook relay's timeouts and the process driver's launch plan — so **Task 1 is the phase review**. Dependencies: plan **247** Task 9 (the JSON-RPC peer awaits `onNotification`) before Task 11, which edits the same read loop; plan **253** (KP-3 and KP-S4 change `src/driver-kit/materialize.ts`, KP-S8 changes `src/manifest/install.ts` and `src/cli-manifest.ts`, KP-S3 changes `src/manifest/load.ts`/`merge.ts`, KP-S5 changes skill parsing) before Tasks 7, 8, 9 and 13, which edit the same files. Plan **244** Task 6 states that package `host.ui` requests are not redacted; after Task 5 here they are, and 244's tests (no secrets in their prompts) stay green. Not in this plan: KP-1 (plan 247 Task 9); KP-3, KP-S3, KP-S4, KP-S5, KP-S8 (plan 253); the driver run sweep at startup (pidfile and stale-run cleanup, plan 276, which pairs with Task 14 here). The probes are in the git-ignored `code-reviews/2026-12-05-non-memory/probes/kernel-plumbing/`; each task restates its scenario and turns the probe into a named test first.

Cost knobs: Task 9 hashes installed optional dependencies (more bytes hashed per load when they are present, fewer repeats overall). Task 12's approval bound is a host setting with a documented default. No new model calls.

## Tasks

- [ ] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line` from the tree after plans 247 and 253:
      - (a) **Definition rebuilders.** Every place a `PackageDefinition` is rebuilt from another (`src/manifest/definition.ts:37-45`, `src/testing/package-conformance.ts:121-129`, `packages/hosts/driver-process/src/driver.ts:105-107` which spreads `pkg`, any other `definePackage({ ...`), and which fields each copies.
      - (b) **`packages.instances` callers** (today `packages/extensions/delegate/src/runtime.ts:250`, which reads no config) inside and outside `packages/memory/**`, and what each reads.
      - (c) **`disable.packages`.** The load order (`loader.ts:1377-1417`): when slots resolve, when services are checked, when `applyDisable` runs; what a disabled package's provider, services and `onDispose` do today; every test and doc that names `disable.packages`.
      - (d) **`host.ui`.** Every field of each `HostUiRequest` kind (`src/host/types.ts:3-78`), which are display text and which are data the host acts on (`url`, `command`, `value`, `ref`, `env`, `cwd`, option `value`), and which redactor the loader can reach (`secrets`, `packages.redactor`).
      - (e) **Tolerant-mode patterns.** Every first-party tool schema `pattern` (2026-12-05: `packages/tools/work/src/documents/model-schema.ts:43`, `:56`, `:68`, `:77`; `packages/tools/web/src/controls.ts:100-101`; `packages/tools/work/src/connectors/tool-helpers.ts:48`; `src/provider-kit/systemone-provider.ts:244`) and whether each passes Task 6's shape rule.
      - (f) **Manifest install and load.** `resolveSpec`/`install` (`src/manifest/install.ts:146-275`) and `parseRange` (`src/packages/semver.ts`), how plan 253 left the import step (child process), `hashPackageClosure` and its cache (`src/manifest/integrity.ts:200-305`), `verifyInstalled` (`src/manifest/load.ts:122-145`).
      - (g) **Driver kit.** `createJsonRpcPeer` as plan 247 left it; every caller and its `maxConcurrentRequests`; `readJsonl` callers and their `maxLineBytes`; `createProfileGuard.noteLimit` and `profiles` writes (`src/driver-kit/guard.ts:100-175`); the hook relay's `withTimeout` (`src/driver-kit/broker.ts:98-140`) and its callers; `copyTree` and `RunDirectory.writeFile` (`src/driver-kit/materialize.ts:50-140`); `writeExcludeBlock` (`src/driver-kit/git-exclude.ts:105-134`); the driver's spawn, abort and cleanup (`packages/hosts/driver-process/src/driver.ts:255-275`, `abort.ts`); `redactedStderr` (`src/driver-kit/process/stderr.ts`); `signalLadder` callers (`examples/external-agent.ts:300`, `:307`, `examples/serve-tools.ts:297`).
      - (h) **Contracts touched**, each classified as *expressible with what exists* or *kernel addition*: the `packages` capability; `disable.packages`; `AgentInspection.disabled.packages` and status `disabled`; `host.ui` redaction; tolerant `pattern`; `RunDirectory.writeFile(bytes, mode)`; `JsonRpcPeerOptions` (requests never awaited inline; `maxLineBytes` and oversize as invalid); `HookRelayOptions` decision timeout; `ProcessDriverConfig.maxLineBytes`; `LaunchPlan.secretEnv`. Expected: changes to existing kernel and host-library types; no new hook, slot or primitive.
    - Performance: n/a — read-only.
    - Code Quality: Each finding that changes Tasks 2–18 is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: Records which of these are reachable from a cloned repository or a vendor process alone (no host misconfiguration), for the CHANGELOG's Security section.
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/areas/kernel-plumbing.md` (all of Defects, Security, Complexity, Simplification); REPORT §2.2, §3.7, §3.9, §5, §6.2
      - `docs/packages.md` (`PackageAPI`, capabilities, `packages.instances` at `:115`), `docs/manifest.md`, `docs/drivers.md`, `docs/host.md`, `docs/agent.md` (`disable`, `inspect`)
      - Plans 247 Tasks 1, 9; 253 (its KP tasks); 244 Task 6
    - Options Considered:
      - Skip the review because each fix is small — rejected: Tasks 3, 4, 5 and 6 change what packages and hosts may rely on, and three files are also edited by plans 247 and 253.
    - Chosen Approach:
      - Read, record, then confirm or re-cut Tasks 2–18.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers createJsonRpcPeer --depth all
      timeout 60 graft grep "definePackage({"
      timeout 60 graft grep "packages.instances"
      ```
    - Files to Create/Edit:
      - `plans/256-…md`: the task note only
    - References:
      - kernel-plumbing KP-2, KP-4, KP-5, KP-6, KP-7, KP-8, KP-9, KP-10, KP-11, KP-12, KP-13, KP-14, KP-S1, KP-S2, KP-S6, KP-S7, KP-S9, KP-S10, KP-S11, KP-C1, KP-C2, KP-C3, KP-C4, KP-C5; REPORT §2.2 (package `host.ui` redaction)
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: One definition copier keeps `capabilitiesFor` on every rebuild
  - Acceptance Criteria:
    - Functional:
      - `src/packages/define.ts` gains an internal (not exported from the package root) `definitionFields(source)` that returns every field `definePackage` accepts except `setup` (`name`, `version`, `description`, `requires`, `capabilities`, `capabilitiesFor`, `config`). `definitionFromExport` (`src/manifest/definition.ts:37-45`, reading through its `field()` guard) and the conformance wrapper (`src/testing/package-conformance.ts:121-129`) build their definitions from it, so a field added to `definePackage` later is copied by both.
      - Scenario (probe `kernel-plumbing/p1.ts`): a package declares `capabilities: ["credentials", "host-ui"]` and `capabilitiesFor: (config) => config.ui ? [...] : ["credentials"]`. Loaded in code with `ui: false`, it holds `credentials` only. Installed and loaded through the manifest, today the rebuilt definition has `capabilitiesFor: undefined` and the package holds both. After the fix both paths hold `credentials` only, and `packageConformance` reports the narrowed set.
      - `driver-process` (`driver.ts:105-107`) spreads the kit definition, which already copies `capabilitiesFor`; Task 1 confirms it and a test pins it.
    - Performance: n/a.
    - Code Quality: One copier; the three field lists are gone.
    - Security: The MCP and guardrail-packs packages installed by `prism add` hold only the capabilities their config needs, as the roadmap's capability model promises.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/define.ts:80-145`; `src/manifest/definition.ts:20-60`; `src/testing/package-conformance.ts:90-135`; `packages/hosts/driver-process/src/driver.ts:100-123`
      - `docs/packages.md` (capabilities, `capabilitiesFor`)
    - Options Considered:
      - Add `capabilitiesFor` to the two lists — rejected: the next field would be dropped the same way.
      - Export the copier for host libraries — rejected: the one host-library rebuilder already copies by spread; no caller needs it.
    - Chosen Approach:
      - One internal copier used by both kernel rebuilders.
    - API Notes and Examples:
      ```ts
      definition = definePackage({ ...definitionFields(exportedView), setup: field(exported, "setup") as never });
      ```
    - Files to Create/Edit:
      - `src/packages/define.ts`, `src/manifest/definition.ts`, `src/testing/package-conformance.ts`
      - `src/__tests__/manifest-capabilities-for.test.ts` (created); `src/__tests__/package-conformance.test.ts` (existing; new case); `packages/hosts/driver-process/src/__tests__/` (one case: the driver keeps `capabilitiesFor`)
      - `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-S2; kernel-plumbing simplification ("three field-by-field definition rebuilders"); probe `kernel-plumbing/p1.ts`
  - Test Cases to Write:
    - `manifest_loaded_package_keeps_capabilities_for` (probe p1): fails today (both capabilities held).
    - `conformance_tests_the_narrowed_package`.
    - `driver_package_keeps_capabilities_for`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — manifest-loaded packages now hold narrowed capabilities
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: `packages.instances` returns frozen copies, and another package's config needs a capability
  - Acceptance Criteria:
    - Functional:
      - New capability `packages` (added to `Capability` and `CAPABILITIES`, `src/packages/capabilities.ts:8-33`): "read other packages' resolved config through `packages.instances`".
      - `packages.instances(names)` returns, for each named package, a deep-frozen clone: `definition` (the frozen definition, as today), `optional`, `source`, and `config` only when the caller declares `packages`; without it `config` is `undefined` (no throw, so a caller that only checks a package is loaded keeps working). In the returned config, every `x-prism-secret` field shows its ref, as `inspect()` does.
      - The returned object shares no reference with the loader's entry: mutating it throws (frozen) and cannot change what `inspect()` reports.
      - Scenario (probe `kernel-plumbing/p10.ts`): a package with no capabilities calls `packages.instances(["victim-pkg"])`, reads `config.webhookUrl` (`…/hook?token=abc123`, not marked secret) and sets it to `"tampered"`; `inspect()` then reports `"tampered"`. After the fix the read returns `config: undefined` and nothing can be written.
      - The delegate package (`packages/extensions/delegate/src/runtime.ts:250`) needs no change; Task 1 (b) confirms no other caller reads `config`.
    - Performance: One structured clone per named package per call (callers pass one or two names).
    - Code Quality: The clone and freeze reuse the loader's existing `cloneJson`/`deepFreeze` (Task 18 merges the copies).
    - Security: Cross-package config reads become a declared, reviewable capability; mutation is impossible.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/loader.ts:1079-1123`, `:274-284` (`cloneJson`, `deepFreeze`); `src/packages/capabilities.ts`; `src/agent/inspect.ts:79-110` (secret refs in config)
      - `docs/packages.md:115`, capabilities table
    - Options Considered:
      - Never return `config` — rejected: a policy package that audits other packages' settings is a real use; a declared capability makes it visible in the manifest.
      - Throw without the capability — rejected: the delegate package calls `instances` only as a loaded check and would break.
    - Chosen Approach:
      - Frozen clone always; config behind `packages`.
    - API Notes and Examples:
      ```ts
      definePackage({ name: "@acme/audit", capabilities: ["packages"], setup(prism) { prism.packages.instances(["@acme/x"])[0].config; } });
      ```
    - Files to Create/Edit:
      - `src/packages/capabilities.ts`, `src/packages/loader.ts`, `src/packages/api.ts` (doc comment on `instances`)
      - `src/manifest/schema.json` and `src/manifest/schema.ts` (tentative: only if the manifest schema enumerates capabilities)
      - `src/__tests__/package-instances-isolation.test.ts` (created)
      - `scripts/compat-baseline/arnilo__prism.txt` (the `Capability` union widens; `bun scripts/release.mjs gate --update-baseline`, diff in the task note)
      - `packages/hosts/host-builder/data/api.json` (regenerate)
      - `docs/packages.md` (capabilities table, `instances` row), `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-S6; probe `kernel-plumbing/p10.ts`
  - Test Cases to Write:
    - `instances_without_capability_hides_config` (probe p10): fails today (config readable).
    - `instances_result_cannot_mutate_loader_state`: fails today (`inspect()` shows `"tampered"`).
    - `instances_with_capability_shows_secret_refs_only`.
    - `delegate_inherit_check_still_works` (delegate suite stays green).
    - Package conformance passes for every first-party package (none declares `packages`).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new capability, `instances` result shape
    - Docs pages to create/edit:
      - `docs/packages.md`: capabilities table and `packages.instances` row
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: `disable.packages` keeps a package from loading at all
  - Acceptance Criteria:
    - Functional:
      - A package named in `disable.packages` is removed from the ordered list before step 6 (`loader.ts:1377`): its `setup` does not run, so it registers nothing, claims no slot, provides no service and registers no provider. A name that is neither listed nor skipped still fails with `unknown_disable_id`.
      - A loaded package that `requires.services` a service only the disabled package provides fails the load with `missing_service`, as if the provider were absent (fail closed).
      - `inspect()` lists the package with `status: "disabled"` and `disabled.packages` lists the names (`src/agent/inspect.ts:118-123`). `packages.instances([name])` keeps throwing `package_disabled`.
      - `AgentConfig.disable`'s doc comment (`src/contracts-core/agent.ts:143-148`) and `AgentDisable` name `packages`.
      - Scenario (probe `kernel-plumbing/p10.ts`): with `disable: { packages: ["victim-pkg"] }`, today `setup` runs, `onDispose` does not, `inspect()` shows `loaded` and `slots.store` owned by `victim-pkg`. After the fix `setup` does not run, the store slot falls back to its default, and `inspect()` shows `disabled`.
    - Performance: A disabled package costs nothing at load.
    - Code Quality: `applyDisable` no longer handles `packages`; the filter sits where the order is built.
    - Security: A host that disables a package gets no side effect from it (no process spawned, no slot claimed, no credential read).
  - Approach:
    - Documentation Reviewed:
      - `src/packages/loader.ts:1319-1417`, `:1424-1440`; `src/agent/inspect.ts:86-130`; `src/contracts-core/agent.ts:138-148`
      - `docs/agent.md` (`disable`, `inspect`); Task 1 (c)
    - Options Considered:
      - Run `teardown` after `setup` for a disabled package — rejected: `setup` side effects (spawned processes, services another package already consumed, a slot claim) have happened by then.
    - Chosen Approach:
      - Never set up a disabled package.
    - API Notes and Examples:
      ```ts
      createAgent({ packages: [store(), coding()], disable: { packages: ["@arnilo/prism-extensions/store-sqlite"] } });
      agent.inspect().disabled.packages; // ["@arnilo/prism-extensions/store-sqlite"]
      ```
    - Files to Create/Edit:
      - `src/packages/loader.ts`, `src/agent/inspect.ts`, `src/contracts-core/agent.ts`
      - `src/__tests__/disable-packages.test.ts` (created); existing `disable` tests updated where they asserted the old partial behavior
      - `scripts/compat-baseline/arnilo__prism.txt` (`AgentInspection.disabled.packages`, status union; regenerate, diff in the note)
      - `docs/agent.md`, `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-4; probe `kernel-plumbing/p10.ts`; REPORT §3.9
  - Test Cases to Write:
    - `disabled_package_setup_never_runs` (probe p10): fails today.
    - `disabled_package_claims_no_slot`: fails today (`slots.store` owned).
    - `service_from_disabled_package_is_missing`.
    - `inspect_reports_disabled_packages`.
    - `unknown_disabled_package_fails_the_load` (existing behavior kept).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `disable.packages` semantics and `inspect()` shape
    - Docs pages to create/edit:
      - `docs/agent.md`: `disable` and `inspect()` sections
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Package `host.ui` text is redacted before the host sees it
  - Acceptance Criteria:
    - Functional:
      - In `hostFor(...).ui.request` (`src/packages/loader.ts:565-596`), before `requestHostUi`, the display-text fields of a package's request — `title`, `detail`, `message`, `placeholder`, and each option's `label` — pass through the agent's redactor (the one `packages.redactor(config.redactor)` builds, including secrets the credentials slot resolved at run time).
      - Data the host acts on is not changed: `url`, `command`, `env`, `cwd`, `ref`, `value`, and option `value`. Task 1 (d) confirms the field list.
      - The secret-request path (`askSecret`, `:536-563`) gets the same treatment for its `title`/`detail`.
      - Scenario: a package whose resolved API key is `sk-test-123456` sends `confirm { title: "Use key sk-test-123456?" }`. Today the host shows the key. After the fix the host shows `Use key [REDACTED]?`.
    - Performance: One redactor pass over a few short strings per request.
    - Code Quality: One helper `redactUiText(request)`; the kernel's own ask confirm (plan 255 Task 10) already redacts, so both paths now hold the same rule.
    - Security: A secret the agent knows never reaches a host UI from a package prompt.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/loader.ts:530-600`; `src/host/types.ts:3-78` (the "untrusted text" note on `HostUiRequestBase`); `docs/host.md`, `docs/credentials-and-redaction.md`
      - Plan 244 Task 6 Security note (the approval package's detail is not redacted today)
    - Options Considered:
      - Redact every string field — rejected: redacting a `url` or `command` breaks what the host must act on.
      - Leave redaction to hosts — rejected: the kernel holds the secret set; hosts do not.
    - Chosen Approach:
      - Kernel-side redaction of display text only.
    - API Notes and Examples:
      ```ts
      const shown = { ...request, title: redact(request.title), ...(request.detail ? { detail: redact(request.detail) } : {}) };
      ```
    - Files to Create/Edit:
      - `src/packages/loader.ts`
      - `src/__tests__/host-ui-redaction.test.ts` (created)
      - `docs/host.md` (what the kernel redacts), `docs/credentials-and-redaction.md`, `CHANGELOG.md`
    - References:
      - REPORT §2.2 (approval prompt row; this kernel gap found while drafting plan 244 Task 6); ext-orchestration S1 (plan 244)
  - Test Cases to Write:
    - `package_confirm_title_is_redacted`: fails today.
    - `package_select_labels_redacted_values_kept`.
    - `open_url_is_not_altered`.
    - `run_resolved_secret_is_redacted_in_a_later_prompt`.
    - The approval package suite (plan 244 Task 6) stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — what a host receives
    - Docs pages to create/edit:
      - `docs/host.md`: redaction of package text
      - `docs/credentials-and-redaction.md`: the list of redacted surfaces
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: A tool-schema `pattern` cannot block the event loop
  - Acceptance Criteria:
    - Functional:
      - When compiling in tolerant mode (tool `parameters`, including MCP tool schemas; `schema.ts:273`), a `pattern` is compiled only if a linear scan of its source finds none of: a group followed by an unbounded quantifier (`*`, `+`, `{n,}`) whose body contains an unbounded quantifier or an alternation; a backreference (`\1`…`\9`, `\k<…>`); a lookbehind containing a quantifier. A rejected pattern is ignored and reported through the existing ignored-keyword note (`noteIgnoredSchemaKeywords`, `loader.ts:1375`), naming the tool and saying "pattern ignored: may backtrack".
      - Strict mode (package and manifest config schemas, host-authored) is unchanged.
      - Every first-party tool pattern Task 1 (e) lists passes the scan and is still applied.
      - Scenario (probe `kernel-plumbing/p2.ts`): a tool whose schema has `pattern: "^(a+)+$"`, called with 28 `a`s and a `!`. Today validation blocks for 4.4 s (26 characters: 2.3 s). After the fix validation returns within 10 ms and the note names the ignored pattern.
    - Performance: Validation of a tool call is linear in the argument size for every pattern that is applied.
    - Code Quality: One scanner function in `src/packages/schema.ts`, data-driven tests per rejected shape. The coding package's own command-rule scan (plan 233 Task 1) is not merged here; Further Actions may propose one kernel helper.
    - Security: An MCP server cannot stall every session in the process through a schema.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/schema.ts:60-140`, `:220-245`, `:350-400`, `:470-490`; `src/packages/loader.ts:1375` (ignored-keyword notes)
      - REPORT §3.7; plan 233 Task 1 (nested-quantifier scan in `packages/tools/coding/src/security/command-rules.ts`)
    - Options Considered:
      - Skip `pattern` in tolerant mode entirely — rejected: first-party tools rely on simple patterns (dates, hashes, country codes) for argument checks.
      - Run the regex with a time budget — rejected: a JavaScript regex cannot be interrupted on the main thread, and a worker per tool call is out of proportion.
      - Lower `MAX_PATTERN_INPUT` — rejected: 28 characters already take seconds.
    - Chosen Approach:
      - Apply only patterns whose shape cannot backtrack exponentially; note the rest.
    - API Notes and Examples:
      ```ts
      isLinearPattern("^(a+)+$");             // false → ignored, noted
      isLinearPattern("^-?(?:0|[1-9]\\d*)(?:\\.\\d+)?$"); // true (bounded `?`)
      ```
    - Files to Create/Edit:
      - `src/packages/schema.ts`
      - `src/__tests__/schema-pattern-safety.test.ts` (created); `src/__tests__/package-config.test.ts` (existing tolerant cases)
      - `docs/tools.md` (tool parameter schema subset), `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-S1; probe `kernel-plumbing/p2.ts`; REPORT §3.7
  - Test Cases to Write:
    - `nested_quantifier_pattern_is_ignored_in_tool_schema` (probe p2): fails today (4.4 s block); asserts under 10 ms and the note.
    - `first_party_tool_patterns_still_apply`: table over Task 1 (e)'s patterns.
    - `backreference_pattern_is_ignored`, `alternation_under_star_is_ignored`.
    - `config_schema_pattern_unchanged`: strict mode still applies the pattern.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — which tool-schema patterns are enforced
    - Docs pages to create/edit:
      - `docs/tools.md`: the parameter-schema subset
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: Skill discovery checks size and type before reading, with fewer filesystem calls
  - Acceptance Criteria:
    - Functional:
      - Both discovery paths (`src/node/contribution-discovery.ts:130-132` `readSkillEntry`, and `:201-203` in the directory reader) `lstat`/`stat` `SKILL.md` first: not a regular file (FIFO, socket, device, directory) → skipped (workspace scan) or `skill_too_large`/`skill_invalid` (package `skills.addDir`, as today's failure mode); size over the cap → skipped or `skill_too_large` without reading.
      - The read itself is bounded to `maxSkillBytes + 1` bytes, so a file that grows between `stat` and read is still capped.
      - The scan root is resolved once per scan (not per entry), and each entry costs at most one `realpath` for the directory and one for the file (today four serial calls plus stat and read, `:86-102`, `:188-211`).
      - Scenario: a workspace `.prism/skills/x/SKILL.md` that is a FIFO. Today agent start blocks on the read. After the fix it is skipped and start completes.
    - Performance: Fewer syscalls per entry; no whole-file read of an oversize file.
    - Code Quality: One `readBoundedRegularFile(path, max)` helper used by both paths.
    - Security: A repository cannot stall or exhaust agent start with a FIFO or multi-GB skill file.
  - Approach:
    - Documentation Reviewed:
      - `src/node/contribution-discovery.ts:60-215`; `isPathInsideReal`, `readOptionalFile`
      - Plan 253 (KP-S5 skill description collapse in `src/skill-disclosure.ts`/`src/contribution-parsing.ts`; this task does not touch parsing)
    - Options Considered:
      - Keep reading whole and check after — rejected: that is the defect.
    - Chosen Approach:
      - Stat, then bounded read; resolve the root once.
    - API Notes and Examples:
      ```ts
      const text = await readBoundedRegularFile(path, maxSkillBytes); // undefined when absent, not a file, or over the cap
      ```
    - Files to Create/Edit:
      - `src/node/contribution-discovery.ts`
      - `src/__tests__/node-contribution-discovery.test.ts` (existing; new cases)
      - `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-S9, kernel-plumbing KP-C4; REPORT §3.6
  - Test Cases to Write:
    - `fifo_skill_file_is_skipped` (POSIX only; skip counted for the release skip manifest): fails today (hangs; the test bounds it with a timeout).
    - `oversize_skill_is_skipped_without_reading`: a sparse 1 GiB file; memory stays flat.
    - `skill_dir_reader_rejects_oversize_with_skill_too_large`.
    - `discovery_realpath_calls_per_entry_at_most_two` (counted through the injected fs).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — FIFO and oversize skill files are skipped without a read
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: `prism add` validates the version first, reports a failed rollback, and re-adds a tarball path
  - Acceptance Criteria:
    - Functional:
      - **KP-11.** `resolveSpec` (`src/manifest/install.ts:181-197`) runs `parseRange` on `options.version` and on a spec's `@range` before anything else; a range the manifest cannot store (`1.x`, `latest`, `>=0.13`, `^1 || ^2`) fails with `install_failed` naming the range, before `bun add`.
      - `install`'s `catch` (`:270-273`) runs `rollback()` in its own `try`; when rollback throws, the original error is rethrown with the rollback error attached as `cause` (and its message suffixed "rollback also failed: …").
      - **KP-12.** For a `file:` tarball (`resolveSpec` `:168`), the package name is read from the tarball's `package/package.json` (through `tar -xOf` or Bun's archive reader, bounded to 1 MiB) and returned as `name`, so `install` no longer depends on a changed dependency string; re-adding the same path succeeds and records the same entry.
      - Probe `kernel-plumbing/p7.ts` (the range grammar) becomes the table test for KP-11.
    - Performance: KP-11 saves a full `bun add` plus import on a bad range.
    - Code Quality: One validation point for ranges; no second regex beside `VERSION_RANGE` beyond `parseRange`.
    - Security: A bad range no longer imports package code before failing.
  - Approach:
    - Documentation Reviewed:
      - `src/manifest/install.ts:30-60`, `:146-275`; `src/packages/semver.ts` (`parseRange`); `src/manifest/store.ts` (`writeManifest` validation)
      - Plan 253 (KP-S8 moves the import into a child process in this file; this task rebases on it)
    - Options Considered:
      - Let `writeManifest` stay the only check — rejected: it runs after code import.
      - Require a name for `file:` tarballs on the command line — rejected: the tarball already names itself.
    - Chosen Approach:
      - Validate first; keep both errors; read the name from the tarball.
    - API Notes and Examples:
      ```bash
      prism add @acme/pkg --version 1.x   # install_failed: version range "1.x" is not supported (use ^, ~, or an exact version)
      ```
    - Files to Create/Edit:
      - `src/manifest/install.ts`
      - `src/__tests__/manifest-install.test.ts` (existing; new cases: KP-11 table, rollback cause, tarball re-add with a fake `bun` runner)
      - `docs/manifest.md` (accepted ranges), `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-11, kernel-plumbing KP-12; probe `kernel-plumbing/p7.ts`
  - Test Cases to Write:
    - `unsupported_range_fails_before_bun_add` (probe p7 table): fails today (`bun add` runs).
    - `rollback_failure_is_attached_as_cause`.
    - `readding_the_same_tarball_path_succeeds`: fails today ("no installed npm root could be identified").
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — earlier failure for bad ranges; error `cause`
    - Docs pages to create/edit:
      - `docs/manifest.md`: version ranges `prism add` accepts
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: Manifest load hashes once per dependency, hashes installed optional dependencies, and resolves exports in one tested function
  - Acceptance Criteria:
    - Functional:
      - **KP-C3.** Within one `loadManifest`, `hashPackageTree` results are memoized by real dependency directory, so a dependency shared by N roots is hashed once; roots are hashed concurrently with a bound of 4 (`src/manifest/integrity.ts:289-300`, `load.ts:122-145`). The closure hash per root is unchanged (same inputs, same order), so stored `integrity` values still verify.
      - **KP-S7.** `optionalDependencies` and optional peers that are installed (resolvable from the package directory) join the closure and its hash; ones that are not installed are skipped as today. Because this changes the hash of packages with installed optional dependencies, `prism verify` reports them as `integrity_mismatch` once; `docs/manifest.md` and the migration note say to run `prism add` again for those packages. Undeclared hoisted packages stay outside the hash, and `docs/manifest.md` says so.
      - **KP-C2.** The package `exports` resolution inside `importDefinition` (`src/manifest/definition.ts:58-155`: wildcards and conditions) moves to `resolvePackageExport(pkgJson, subpath, conditions)` with its own tests; `importDefinition` calls it.
    - Performance: On a fixture of 4 roots sharing a 3.6 MB dependency tree, `loadManifest` takes at most 40% of today's time (review measured 114 ms for one 3.6 MB tree).
    - Code Quality: The memo lives in a per-load context object, not a module global.
    - Security: Code a package can import through an installed optional dependency is now covered by the integrity check.
  - Approach:
    - Documentation Reviewed:
      - `src/manifest/integrity.ts:150-310`; `src/manifest/load.ts:100-160`; `src/manifest/definition.ts:55-160`
      - `docs/manifest.md` (integrity), Task 1 (f)
    - Options Considered:
      - A persistent stat-keyed cache across loads — rejected for this task: a stale-cache bug would silently pass tampered code; Further Actions may revisit with a measurement.
      - Leave optional dependencies out and only document — rejected: an installed optional dependency is importable code the user never reviewed.
    - Chosen Approach:
      - Memoize within a load, hash concurrently, include installed optionals, extract the resolver.
    - API Notes and Examples:
      ```ts
      const ctx = createClosureHashContext({ concurrency: 4 }); // memo by realpath
      await Promise.all(roots.map((root) => hashPackageClosure(dir, root, scope, { ctx })));
      ```
    - Files to Create/Edit:
      - `src/manifest/integrity.ts`, `src/manifest/load.ts`, `src/manifest/definition.ts`, `src/manifest/exports-resolve.ts` (created)
      - `src/__tests__/manifest-integrity.test.ts` (existing; new cases), `src/__tests__/manifest-exports-resolve.test.ts` (created)
      - `docs/manifest.md`, `docs/migration.md` (one line under the next unreleased section), `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-C3, kernel-plumbing KP-S7, kernel-plumbing KP-C2
  - Test Cases to Write:
    - `shared_dependency_is_hashed_once_per_load` (counted through the injected fs).
    - `closure_hash_unchanged_for_packages_without_optionals`: a stored integrity from before verifies.
    - `installed_optional_dependency_is_hashed`: tampering with it fails verify. Fails today.
    - `manifest_load_time_with_shared_tree` (the performance bound, in the timing stage).
    - `resolve_package_export_conditions_and_wildcards`: table moved from the inline code's cases.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — closure hash covers installed optional dependencies
    - Docs pages to create/edit:
      - `docs/manifest.md`: what the integrity hash covers
      - `docs/migration.md`: re-add packages with installed optional dependencies
      - `CHANGELOG.md`: `## [Unreleased]`, Security and Performance
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 10: `prism relay mcp` exits when the broker goes away
  - Acceptance Criteria:
    - Functional:
      - On socket `close`, `relayMcp` (`src/cli-relay.ts:100-131`) stops reading stdin (destroys or pauses `runtime.stdin`, and ends the `pipeStdin` loop), so the process exits with the code it already computes (0 after `end`, 2 otherwise). `src/cli.ts` sets `process.exitCode` as today; no `process.exit` is needed once stdin is released, and a test proves the process exits.
      - Scenario (probe `kernel-plumbing/p8.ts`): the broker closes the socket; 4 s later the relay is still running with stdin open. After the fix it exits within 100 ms with code 2.
    - Performance: n/a.
    - Code Quality: The stdin loop is cancellable through one `AbortController`.
    - Security: The vendor no longer talks to an MCP server that will never answer.
  - Approach:
    - Documentation Reviewed:
      - `src/cli-relay.ts:95-140`; `src/cli.ts:1-11`; `docs/drivers.md` (relay)
    - Options Considered:
      - `process.exit(code)` on close — rejected: it skips pending stdout writes; releasing stdin lets the process end naturally.
    - Chosen Approach:
      - Release stdin on socket close.
    - API Notes and Examples:
      ```ts
      socket.on("close", () => { stopStdin(); resolve(ended ? 0 : 2); });
      ```
    - Files to Create/Edit:
      - `src/cli-relay.ts`
      - `src/__tests__/cli-relay.test.ts` (created; spawns `bun src/cli.ts relay mcp` against a test broker)
      - `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-5; probe `kernel-plumbing/p8.ts`
  - Test Cases to Write:
    - `relay_exits_when_broker_closes` (probe p8): fails today (still running after 4 s).
    - `relay_exits_zero_after_clean_end`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — relay exit behavior
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: The JSON-RPC peer never blocks reads on a request, and an oversize line is reported, not fatal
  - Acceptance Criteria:
    - Functional:
      - **KP-10.** In `createJsonRpcPeer` (`src/driver-kit/process/json-rpc.ts`, as plan 247 Task 9 left it), a server-to-client request is always handled off the read loop (`void handle(message)`), for every `maxConcurrentRequests` including the default 1; a request beyond the limit gets the `-32000 too many concurrent requests` error as today. Notifications keep plan 247's awaited backpressure. The option doc now matches the behavior.
      - Scenario: an `onRequest` that awaits `peer.request()` back to the vendor (or a slow approval) with the default concurrency. Today the read loop awaits it, so the vendor's reply is never read (deadlock). After the fix the reply is read and the request completes.
      - **KP-2.** `readJsonl` gains `oversize: "fail" | "skip"` (default `"fail"`, today's behavior). With `"skip"`, a line over `maxLineBytes` is consumed to its newline without being kept and yielded as `{ kind: "invalid", raw: "<line over N bytes>" }`. The JSON-RPC peer and both process-driver transports use `"skip"`.
      - `ProcessDriverConfig.maxLineBytes` (default 1 MiB, at most 64 MiB) is passed to the `jsonl-stream` transport (`packages/hosts/driver-process/src/transports/jsonl-stream.ts:9`) and to the JSON-RPC peer (`transports/json-rpc.ts`).
      - Scenario: a vendor writes one 2 MiB line (a base64 screenshot) between two normal lines. Today `jsonl_line_too_long` fails the run. After the fix the run continues, the line is counted as invalid capture, and the next line is processed.
    - Performance: An oversize line is never held in memory past `maxLineBytes`.
    - Code Quality: The skip mode lives in `readJsonl`, used by every caller that opts in.
    - Security: A vendor cannot kill a run or exhaust memory with one long line; a request handler cannot freeze the transport.
  - Approach:
    - Documentation Reviewed:
      - `src/driver-kit/process/json-rpc.ts:1-140`; `src/driver-kit/process/jsonl.ts:1-90`; `packages/hosts/driver-process/src/transports/json-rpc.ts:1-120`, `jsonl-stream.ts`; `packages/hosts/driver-process/src/adapter.ts:20-26`
      - `docs/drivers.md` (process transports); plan 247 Task 9
    - Options Considered:
      - Raise the line limit — rejected: any fixed limit has the same failure.
      - Keep awaiting requests at concurrency 1 and document it — rejected: the option doc promises the opposite, and a kit user writing an approval round-trip deadlocks.
    - Chosen Approach:
      - Requests off the loop; oversize as an invalid item; a config field for the limit.
    - API Notes and Examples:
      ```ts
      processDriver(adapter)({ binary: "vendor", maxLineBytes: 8 * 1024 * 1024 });
      ```
    - Files to Create/Edit:
      - `src/driver-kit/process/json-rpc.ts`, `src/driver-kit/process/jsonl.ts`
      - `packages/hosts/driver-process/src/adapter.ts` (config field and validation), `transports/json-rpc.ts`, `transports/jsonl-stream.ts`, `driver.ts` (pass-through), the package config schema
      - `src/__tests__/driver-primitives.test.ts` (existing; new cases), `packages/hosts/driver-process/src/__tests__/line-limit.test.ts` (created)
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-hosts.txt` (additive; regenerate, diff in the note)
      - `packages/hosts/host-builder/data/api.json` (regenerate)
      - `docs/drivers.md`, `packages/hosts/driver-process/README.md` (configuration table), `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`
    - References:
      - kernel-plumbing KP-10, kernel-plumbing KP-2; plan 247 Task 9 (KP-1)
  - Test Cases to Write:
    - `request_handler_that_calls_back_does_not_deadlock`: fails today (times out).
    - `oversize_line_is_reported_and_reading_continues`: fails today (run fails).
    - `max_line_bytes_config_is_honored`.
    - `default_read_jsonl_still_fails_on_oversize` (other callers unchanged).
    - Driver conformance (`src/testing/driver-conformance.ts`) and the driver-process suite pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — peer request handling, a `readJsonl` option, a driver config field
    - Docs pages to create/edit:
      - `docs/drivers.md`: request handling, line limits
      - `packages/hosts/driver-process/README.md`: `maxLineBytes`
      - `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 12: A signed-out profile stays signed out, and an approval waits on its own bound
  - Acceptance Criteria:
    - Functional:
      - **KP-6.** `noteLimit(profile, { code: "auth" })` (`src/driver-kit/guard.ts:164-170`) persists `auth: { signedIn: false, checkedAt }` through `options.profiles` (the profile store `acquire` reads), not only the in-memory `seen` map. The next `acquire` runs the status command (`checkAuth`, `:102-112`) and, if still signed out, fails with `auth_required` and the login hint.
      - Scenario: a vendor token expires; the run fails with an `auth` limit. Today every later run acquires, spawns the vendor and fails `vendor_limit`. After the fix the next acquire fails `auth_required` before spawning.
      - **KP-13.** The hook relay (`src/driver-kit/broker.ts:98-140`) uses two bounds: `timeoutMs` (transport: decode, observe, stop, encode; default 5,000 as today) and `decisionTimeoutMs` for `run.ask` (default 600,000). The process driver's adapter field `hooks.decisionTimeoutMs` sets it (`packages/hosts/driver-process/src/adapter.ts:114`, `driver.ts:174`). A decision that exceeds its bound answers the fail-closed response, as today.
      - Scenario: an adapter with no `hooks.timeoutMs` and a host UI that answers an approval after 8 s. Today the hook answers fail-closed at 5 s and the later decision is dropped. After the fix the 8 s answer is used.
    - Performance: n/a.
    - Code Quality: The profile write goes through the existing `profiles` interface; no second store.
    - Security: An expired sign-in is surfaced as `auth_required` instead of a loop of failing vendor spawns. A decision still fails closed at its bound.
  - Approach:
    - Documentation Reviewed:
      - `src/driver-kit/guard.ts:60-175`; `src/driver-kit/profiles.ts` (the write API Task 1 names); `src/driver-kit/broker.ts:60-140`; `packages/hosts/driver-process/src/adapter.ts:110-200`, `driver.ts:160-180`
      - `docs/drivers.md` (profiles, hook relay), `docs/agent-adapters.md`
    - Options Considered:
      - **KP-13:** raise the single timeout — rejected: transport failures (a dead socket) would then take minutes to fail closed.
    - Chosen Approach:
      - Persist the signed-out state; separate transport and decision bounds.
    - API Notes and Examples:
      ```ts
      hooks: { codec, failClosed: { exitCode: 2, stdout: "" }, timeoutMs: 5_000, decisionTimeoutMs: 300_000 }
      ```
    - Files to Create/Edit:
      - `src/driver-kit/guard.ts`, `src/driver-kit/broker.ts`, `src/driver-kit/profiles.ts` (tentative: only if a write method is missing)
      - `packages/hosts/driver-process/src/adapter.ts`, `driver.ts`
      - `src/driver-kit/__tests__/driver-kit.test.ts` (existing; new cases), `packages/hosts/driver-process/src/__tests__/hook-timeouts.test.ts` (created)
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-hosts.txt` (additive; regenerate)
      - `docs/drivers.md`, `docs/agent-adapters.md`, `packages/hosts/driver-process/README.md`, `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`
    - References:
      - kernel-plumbing KP-6, kernel-plumbing KP-13
  - Test Cases to Write:
    - `auth_limit_persists_signed_out`: fails today (next acquire spawns).
    - `slow_approval_within_decision_bound_is_used`: fails today (5 s fail-closed).
    - `decision_past_its_bound_fails_closed`.
    - `transport_timeout_still_five_seconds`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new adapter field; persisted sign-in state
    - Docs pages to create/edit:
      - `docs/drivers.md`, `docs/agent-adapters.md`: the two bounds, sign-in state
      - `packages/hosts/driver-process/README.md`
      - `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 13: Materialized skills keep their bytes and exec bit; exclude blocks survive concurrent writers
  - Acceptance Criteria:
    - Functional:
      - **KP-7.** `copyTree` (`src/driver-kit/materialize.ts:125-137`) reads each file as bytes and writes bytes; a file whose owner exec bit is set is written `0700`, others `0600`. A per-skill byte cap (default 64 MiB total, 16 MiB per file) joins the 256-file cap; over it fails with `profile_invalid` naming the skill. `RunDirectory.writeFile` accepts `string | Uint8Array` and an optional `{ mode }` limited to `0600`/`0700`.
      - Scenario: a skill ships `assets/template.xlsx` and an executable `scripts/run.sh`. Today the vendor gets a UTF-8-mangled xlsx and a non-executable script. After the fix both are byte-identical and the script is executable.
      - **KP-9.** `writeExcludeBlock` and its `dispose` (`src/driver-kit/git-exclude.ts:105-134`) take an exclusive lock file beside the exclude file (`O_CREAT|O_EXCL`, retried for up to 2 s, stale after 30 s), re-read under the lock, and write through a temp file plus `rename`. A lock not acquired in time fails with `profile_invalid` ("exclude file busy") rather than losing a block.
      - Scenario: two runs in linked worktrees of one repository write their blocks at the same time. Today one block can be lost and that run's overlay files show as untracked. After the fix both blocks are present.
    - Performance: One lock create and remove per exclude write.
    - Code Quality: The exclude file keeps mode `0644`; the lock helper is local to `git-exclude.ts`.
    - Security: The byte cap bounds what a skill can make the kit copy; scripts keep only the owner exec bit (no group/other bits).
  - Approach:
    - Documentation Reviewed:
      - `src/driver-kit/materialize.ts` (whole, after plan 253's overlay changes); `src/driver-kit/git-exclude.ts` (whole)
      - `docs/drivers.md` (skills, overlays)
    - Options Considered:
      - **KP-9:** `git config`-style lock with `index.lock` naming — rejected: git's own lock name would block git commands.
    - Chosen Approach:
      - Bytes and modes in the copier; lock, re-read, atomic write for the exclude file.
    - API Notes and Examples:
      ```ts
      await dir.writeFile("skills/x/scripts/run.sh", bytes, { mode: 0o700 });
      ```
    - Files to Create/Edit:
      - `src/driver-kit/materialize.ts`, `src/driver-kit/git-exclude.ts`, `src/driver-kit/spec.ts` or the `RunDirectory` type's file (Task 1 names it)
      - `src/driver-kit/__tests__/materialize.test.ts`, `git-exclude.test.ts` (existing or created)
      - `scripts/compat-baseline/arnilo__prism.txt` (`RunDirectory.writeFile` signature; regenerate)
      - `docs/drivers.md`, `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-7, kernel-plumbing KP-9; plan 253 (KP-3, KP-S4 in the same file)
  - Test Cases to Write:
    - `binary_skill_asset_is_copied_byte_identical`: fails today.
    - `executable_skill_script_keeps_owner_exec_bit`: fails today.
    - `skill_over_byte_cap_fails_profile_invalid`.
    - `concurrent_exclude_writers_keep_both_blocks`: 20 parallel writers in two processes; fails today intermittently (the test runs 20 rounds).
    - `exclude_lock_timeout_fails_closed`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `RunDirectory.writeFile` signature, skill caps
    - Docs pages to create/edit:
      - `docs/drivers.md`: materialized skills (bytes, modes, caps), exclude locking
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 14: The process driver stops its vendor on host exit, redacts only declared secrets, and owns the group signal ladder
  - Acceptance Criteria:
    - Functional:
      - **KP-8 (normal-path part).** While a process-driver run is live, the driver registers one process-wide `exit` handler and `SIGINT`/`SIGTERM`/`SIGHUP` listeners (shared by every live run, removed when the last run ends) that send `SIGTERM` to each live vendor process group (`process.kill(-pid)`), so a host that exits normally or on a signal does not orphan the vendor. Signal listeners re-raise the default behavior after signalling (they do not swallow the host's own shutdown). A host killed with `SIGKILL` still leaves the group; the startup sweep (pidfile per run directory and stale-run cleanup) is plan 276's.
      - **KP-S10.** `LaunchPlan` gains `secretEnv?: readonly string[]`: the names of `plan.env` entries that are secrets. The run's redactor uses the broker token, the auth modes' protected env (`driver.ts:208-213`) and the values of `secretEnv` names only; other `plan.env` values are not needles. A `secretEnv` name that is not in `plan.env` fails the launch with `profile_invalid`.
      - `redactedStderr` (`src/driver-kit/process/stderr.ts`) keeps a carry-over window of the longest needle's length minus one, so a secret split across two chunks is masked; the window is flushed redacted at end of stream.
      - Scenario: an adapter sets `FOO=1` and `API_KEY=sk-live-…` with `secretEnv: ["API_KEY"]`. Today every `1` in activities, errors and the stored vendor session id becomes `[REDACTED]` (breaking resume). After the fix only the key is masked, including when stderr splits it across chunks.
      - The group-aware ladder (`packages/hosts/driver-process/src/abort.ts:26-81`) moves into the kit as `signalProcessGroupLadder(child, { graceMs })` beside `signalLadder` (`src/driver-kit/process/signals.ts:12`); the driver uses it, and `examples/external-agent.ts` and `examples/serve-tools.ts` (and the host-builder copies) use it for children spawned in their own group. `signalLadder` keeps its leader-only contract and its doc says so.
      - The driver's inspection is no longer written as JSON into a status note that the loader cuts at 1,024 characters (`driver.ts:122`); the note names the binary and version, and the full inspection stays on the `driver-process:<name>` service.
    - Performance: Listener registration once per process, not per run.
    - Code Quality: One ladder implementation per contract, both in the kit.
    - Security: Declared secrets stay masked across chunk boundaries; ordinary env values no longer corrupt stored session ids.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/driver-process/src/driver.ts:100-123`, `:200-275`, `abort.ts`; `src/driver-kit/process/stderr.ts`, `signals.ts`; `src/redaction.ts:24`; `examples/external-agent.ts:290-310`, `examples/serve-tools.ts:290-300`
      - `docs/drivers.md`, `docs/agent-adapters.md`; plan 276 (driver run sweep)
    - Options Considered:
      - **KP-8:** pidfile and sweep here — rejected: plan 276 owns the startup sweep feature; this task covers the paths a live process can act on.
      - **KP-S10:** a length floor on every env value — rejected: a short real secret would leak and a long non-secret would still corrupt; declaring secrets is the precise rule.
    - Chosen Approach:
      - Exit hooks for live groups; declared secrets; a carry-over window; one group ladder in the kit.
    - API Notes and Examples:
      ```ts
      return { args, env: { FOO: "1", API_KEY: key }, secretEnv: ["API_KEY"] };
      ```
    - Files to Create/Edit:
      - `packages/hosts/driver-process/src/driver.ts`, `abort.ts`, `adapter.ts` (`LaunchPlan.secretEnv`, validation)
      - `src/driver-kit/process/stderr.ts`, `src/driver-kit/process/signals.ts`, `src/driver-kit/index.ts` (export)
      - `examples/external-agent.ts`, `examples/serve-tools.ts` (regenerate host-builder copies with `bun scripts/host-builder-index.mjs`)
      - `packages/hosts/driver-process/src/__tests__/host-exit.test.ts`, `redaction.test.ts` (created); `src/__tests__/driver-primitives.test.ts` (stderr window)
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-hosts.txt` (additive; regenerate)
      - `docs/drivers.md`, `docs/agent-adapters.md`, `packages/hosts/driver-process/README.md`, `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`
    - References:
      - kernel-plumbing KP-8, kernel-plumbing KP-S10; kernel-plumbing simplification (`signalLadder` leader-only; `driver.ts:122` status note); plan 276 (driver run sweep)
  - Test Cases to Write:
    - `host_exit_terminates_vendor_group`: a child host process starts a run with a long-lived vendor stub, then calls `process.exit`; the stub's group is gone. Fails today.
    - `sigterm_to_host_terminates_vendor_group`.
    - `undeclared_env_value_is_not_redacted`: fails today (`1` masked).
    - `secret_split_across_stderr_chunks_is_masked`: fails today.
    - `secret_env_name_not_in_env_fails_launch`.
    - `examples_demos_run_to_completion_and_emit_no_secret` passes with the updated examples.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `LaunchPlan.secretEnv`, a new kit export, exit behavior
    - Docs pages to create/edit:
      - `docs/drivers.md`: the two ladders, host exit, stderr redaction
      - `docs/agent-adapters.md`: `secretEnv`
      - `packages/hosts/driver-process/README.md`
      - `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`: `## [Unreleased]`, Fixed and Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 15: A package model call that fails on its first event closes its stream
  - Acceptance Criteria:
    - Functional:
      - In `generatePackageCall`'s `open` (`src/packages/loader.ts:947-955`), when the first event is an `error`, `iterator.return?.()` is awaited (errors from it ignored) before the throw, so each retry leaves no provider stream open.
      - Scenario: a provider whose stream yields `error` first and counts open iterators; a package call with 3 retries. Today 3 iterators stay open. After the fix 0.
    - Performance: Releases sockets on retry.
    - Code Quality: One `try`/`finally` around the first read.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/loader.ts:910-1040`
    - Options Considered:
      - Rely on garbage collection — rejected: an HTTP stream holds its socket until closed.
    - Chosen Approach:
      - Close the iterator before throwing.
    - API Notes and Examples:
      ```ts
      if (!first.done && first.value.type === "error") { await iterator.return?.().catch(() => undefined); throw toError(first.value.error); }
      ```
    - Files to Create/Edit:
      - `src/packages/loader.ts`
      - `src/__tests__/package-model-call.test.ts` (existing; new case)
    - References:
      - kernel-plumbing KP-C5
  - Test Cases to Write:
    - `first_event_error_closes_the_stream`: fails today (iterators left open).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 16: Split `loadPackages`
  - Acceptance Criteria:
    - Functional:
      - `loadPackages` (`src/packages/loader.ts:343-1493`, about 1,150 lines) is split into modules with explicit inputs: `generatePackageCall` (`:910-1039`) → `packages/package-call.ts`; `createApi` (`:1056-1300`) → `packages/package-api.ts`; the tool-source snapshot (`:657-718`) → `packages/tool-sources.ts`; `applyDisable` (`:1320-1368`, after Task 4) → `packages/disable.ts`; `hostFor` (after Task 5) → `packages/host-port.ts`.
      - Behavior is unchanged: every kernel suite, package conformance, and the reference host suite pass with no expectation edits.
    - Performance: No change.
    - Code Quality: `loader.ts` falls below 500 lines; each extracted function scores at most 40 on Biome's cognitive complexity (plan 267 Task 3's measure).
    - Security: Capability checks stay where they are called (`requireCapability` at each member); a test enumerates the gated members and fails if one loses its check.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/loader.ts` (whole, after Tasks 2–5 and 15); REPORT §5 (`loadPackages` row: KP-4, KP-S6 sat inside)
    - Options Considered:
      - Split before the fixes — rejected: Tasks 3–5 and 15 would then edit moving code.
    - Chosen Approach:
      - Extract after the behavior tasks, one region per module.
    - API Notes and Examples:
      ```ts
      const api = createPackageApi(state, loaderContext); // was the inner createApi closure
      ```
    - Files to Create/Edit:
      - `src/packages/loader.ts`; created: `src/packages/{package-call,package-api,tool-sources,disable,host-port}.ts`
      - `src/__tests__/package-api-capability-gates.test.ts` (created)
      - `scripts/budgets.json` (kernel source lines/bytes only if the gate reports growth; dated reason)
    - References:
      - kernel-plumbing KP-C1; REPORT §5
  - Test Cases to Write:
    - `every_gated_package_api_member_requires_its_capability` (table over `PackageAPI` members).
    - Existing suites pass unchanged.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — internal structure
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 17: Delete the retired `install.sh`
  - Acceptance Criteria:
    - Functional:
      - `install.sh` and `scripts/install-sh.test.mjs` are deleted; `scripts/run-all-tests.mjs` (`GATE_FILES`, `:49`) drops the test; `.agents/skills/prism-execution/references/lab.md:33`, `:46` drop the references. The script installed the `prism-code` 0.4.1 binary, a product plan 173 deleted; the reference host is a source workspace with no binary, so there is nothing to repoint it at.
      - A curl of the old raw URL now returns 404 and `curl -f … | sh` runs nothing; the CHANGELOG says so under Removed.
      - KP-S11 (checksum from the same origin, body not wrapped in a function) closes with the file.
    - Performance: Removes one gate test (an HTTPS fixture server and an optional container leg).
    - Code Quality: No reference to `install.sh` remains outside `CHANGELOG.md` history, `docs/history/`, `plans/` and `code-reviews/`.
    - Security: No installer for a retired, unpatched binary is served from `main`.
  - Approach:
    - Documentation Reviewed:
      - `install.sh` (whole), `scripts/install-sh.test.mjs:1-40`, `scripts/run-all-tests.mjs:29-80`; `git grep -n "install.sh\|install-sh"` (2026-12-05: the two files, `run-all-tests.mjs`, `lab.md`, `CHANGELOG.md:789`)
    - Options Considered:
      - Repoint at the reference host — rejected: it is not distributed as a binary.
      - Fix KP-S11 and keep the script — rejected: it would keep serving a retired product.
    - Chosen Approach:
      - Delete.
    - API Notes and Examples:
      ```bash
      timeout 60 git grep -n "install\.sh\|install-sh" -- ':!plans' ':!code-reviews' ':!docs/history' ':!CHANGELOG.md'   # empty
      ```
    - Files to Create/Edit:
      - delete `install.sh`, `scripts/install-sh.test.mjs`; edit `scripts/run-all-tests.mjs`, `.agents/skills/prism-execution/references/lab.md`, `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-14, kernel-plumbing KP-S11; REPORT §6.2
  - Test Cases to Write:
    - `scripts/run-all-tests.test.mjs` stays green with the shorter gate list.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the installer URL is gone
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 18: Remove the area's duplicates and dead code
  - Acceptance Criteria:
    - Functional:
      - One JSON clone/merge/safe-key implementation: `src/config.ts:39-123`, `src/packages/config.ts:56-63` with `src/packages/schema.ts:306-347`, `src/packages/loader.ts:274-284`, and the `deepFreeze` in `src/agent/inspect.ts:79-85` collapse to one internal module (`src/json-safe.ts`), with the strictest behavior of the copies (Task 1 records any difference and the tests that pin it).
      - `MANIFEST_COMMANDS` (`src/cli-manifest.ts:13-23`, already `@deprecated`, "removed at the next breaking cut") is deleted; `bun scripts/release.mjs gate --update-baseline` and `bun scripts/retired-names.mjs --generate` run; `scripts/retired-names.test.mjs` is green.
      - The two quoted-scalar decoders in `src/contribution-parsing.ts:186-239` and `:259-301` become one (after plan 253's KP-S5 edits to the same file).
      - `src/testing/package-conformance.ts`: the recording proxy (`:92-107`) also records `models.decisions`, `credentials.store`/`credentials.delete` and `state.log`, so the capability check sees them; the `unavailable_fails_closed` leg (`:315-331`) disposes its agent in `finally`.
    - Performance: n/a.
    - Code Quality: No duplicate JSON helpers in the kernel; the conformance kit has no undisposed agent.
    - Security: Conformance now flags a package that uses `credentials.store` or `models.decisions` without declaring the capability.
  - Approach:
    - Documentation Reviewed:
      - `src/config.ts:30-125`; `src/packages/config.ts:50-70`; `src/packages/schema.ts:300-350`; `src/packages/loader.ts:270-290`; `src/agent/inspect.ts:79-85`; `src/cli-manifest.ts:10-25`; `src/contribution-parsing.ts:180-305`; `src/testing/package-conformance.ts:60-335`
      - kernel-plumbing "Simplification, duplication, dead code"
    - Options Considered:
      - Leave `MANIFEST_COMMANDS` until a "breaking cut" — rejected: Phase 21 changes the kernel surface anyway (Tasks 3, 4, 11–14), and plan 267 Task 5 sweeps root exports in the same release window.
    - Chosen Approach:
      - One definition each; delete the deprecated constant with its sweep.
    - API Notes and Examples:
      ```ts
      import { cloneJson, deepFreeze, mergeJson, isSafeKey } from "../json-safe.js";
      ```
    - Files to Create/Edit:
      - `src/json-safe.ts` (created); `src/config.ts`, `src/packages/{config,schema,loader}.ts`, `src/agent/inspect.ts`, `src/cli-manifest.ts`, `src/contribution-parsing.ts`, `src/testing/package-conformance.ts`
      - `scripts/compat-baseline/arnilo__prism.txt` (removal of `MANIFEST_COMMANDS` if exported on a public subpath; diff attributed to this plan), `scripts/retired-names.json`
      - `src/__tests__/package-conformance.test.ts` (new cases), `src/__tests__/json-safe.test.ts` (created)
      - `docs/_evidence/dead-export-verification-*.md` (the `MANIFEST_COMMANDS` row's verdict, as `scripts/dead-export-verify.mjs --check` requires), `CHANGELOG.md`
    - References:
      - kernel-plumbing simplification list (JSON helpers, `MANIFEST_COMMANDS`, quoted-scalar decoders, conformance proxy and undisposed agent); kernel-plumbing KP-C1 (helpers inside `loadPackages`)
  - Test Cases to Write:
    - `conformance_flags_undeclared_credentials_store`: fails today.
    - `conformance_disposes_agent_on_failure`.
    - `json_safe_rejects_proto_keys` (the strictest copy's case, now shared).
    - `quoted_scalar_decoding_table` (both former call sites).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — one deprecated export removed; conformance is stricter
    - Docs pages to create/edit:
      - `docs/testing.md`: what package conformance records
      - `CHANGELOG.md`: `## [Unreleased]`, Removed and Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `timeout 900 bun run build:core`
- `timeout 900 bun run typecheck`
- `timeout 900 bun test --timeout=0 src/__tests__/manifest-capabilities-for.test.ts src/__tests__/package-instances-isolation.test.ts src/__tests__/disable-packages.test.ts src/__tests__/host-ui-redaction.test.ts src/__tests__/schema-pattern-safety.test.ts src/__tests__/node-contribution-discovery.test.ts src/__tests__/manifest-install.test.ts src/__tests__/manifest-integrity.test.ts src/__tests__/cli-relay.test.ts src/__tests__/driver-primitives.test.ts src/__tests__/package-conformance.test.ts`
- `timeout 900 bun test --timeout=0 src/driver-kit/__tests__`
- `timeout 900 bun run --filter @arnilo/prism-hosts test`
- `timeout 900 bun run --filter @arnilo/prism-extensions test`
- `timeout 900 bun run --filter @arnilo/prism-tools test`
- `timeout 900 bun run --filter @arnilo/prism-agent test`
- `timeout 600 bun scripts/retired-names.mjs --generate && timeout 600 bun test scripts/retired-names.test.mjs`
- `timeout 600 bun scripts/dead-export-verify.mjs --check`
- `timeout 600 bun scripts/host-builder-index.mjs --check`
- `timeout 600 bun run security:threat-suites`
- `timeout 900 bun test --timeout=0 src/__tests__/docs.test.ts`
- `timeout 3000 bun run test`
- `timeout 900 bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
