# Phase 21 Part O — repository hygiene: a complexity ceiling, a kernel util subpath, dead exports, named error swallows, retired phase gates, and a config-key gate

## Objectives

- Turn on Biome's `noExcessiveCognitiveComplexity` at a ceiling just above today's worst function and ratchet the number of complex functions down, as `scripts/budgets.json` already does for non-null assertions and export counts (REPORT §5: the rule is `"off"` in `biome.json:42`; 159 non-test, non-memory functions score over 40 and the worst is 255).
- Ship the small helpers every package redefines once, from a kernel subpath `@arnilo/prism/util` (REPORT §6.1: `errorMessage` variants in 18 files, `isRecord` 14, byte length 14, `asRecord` 10, `delay` 6, `clip` 6, canonical JSON 5), and move the packages onto it.
- Remove the remaining dead or misleading exports (REPORT §6.2): root exports nothing references, `loadConfigLayers`, the misleading note on `bindManifestInstance`, `verifyMigrationIdempotency`; decide `loadJsonResource`/`loadBinaryResource`; confirm the duplicate constants are gone.
- Make every swallowed error a named decision with an `ignore(reason)` helper, and keep new bare swallows out (REPORT §6.3: 154 `.catch(() => {})`-style swallows and 9 empty `catch {}` in non-test, non-memory source).
- Move synchronous filesystem and process calls off per-run and per-request paths, and keep them off (REPORT §6.3: 160 sync `fs` calls, 21 `execSync`/`spawnSync`).
- Retire phase-numbered script gates whose phase is closed (REPORT §6.3: 43 of 102 `scripts/*.test.mjs` are phase-numbered; the old `phase20-*`/`phase21-*` names now collide with roadmap Phases 20 and 21).
- Clean the repository root (REPORT §6.3; `PRODUCT.md`'s version line was fixed in plan 252 Task 6 per D6, and the reference host's knowledge pin was moved to `workspace:*` in plan 252 Task 4).
- Add a gate that fails when a package's config schema declares a key its source never reads (REPORT §3.9).

## Expected Outcome

- `bun run lint` fails on any function over the recorded ceiling, and `scripts/budget-gate.test.mjs` fails when the count of functions over 40 rises in any directory.
- `@arnilo/prism/util` exists, is documented, and the first-party packages import their small helpers from it instead of keeping copies.
- Root exports with no reference outside their defining file are removed or recorded as kept with a reason; the compat baselines, retired-names list and host-builder index say the same.
- No bare `.catch(() => {})` or empty `catch {}` remains outside tests and the allow-listed memory paths; a gate keeps it at zero.
- No sync `fs`/`child_process` call remains on a per-run or per-request path; a budget keeps the rest from growing.
- `scripts/` has no gate named after a closed roadmap phase; the release gate is faster by the retired tests' time.
- The repository root holds only project files. (`PRODUCT.md`'s version line and the reference host's knowledge pin were already fixed in plan 252.)
- `scripts/config-keys-read.test.mjs` fails when a first-party package's config schema gains a key nothing reads; the known unread keys are allow-listed with the plan that fixes each.

This plan implements roadmap **Phase 21 Part O** (entry written by plan 253 Task 2; Phase 21 does not exist in `roadmap.md` until that task lands). **Released after 0.15.0; no version bump or publish.** It adds a public kernel subpath and removes public exports, so **Task 1 is the phase review**. Dependencies: plan **252** Task 2 already runs `bun audit`, upgrades `fast-xml-parser` and handles `cross-spawn` (REPORT §6.3, first bullet), so this plan does not touch dependency advisories; plan **252**'s owner decision D6 on `PRODUCT.md` decides whether Task 9's version line is already done; plan **246** (stores, SK-4) changes the store migrations before Task 5 removes `verifyMigrationIdempotency`; plan **255** Task 14 removes the duplicate `ALL_TOOL_CAPABILITY_KINDS` and `isCompactionEntryData`, and plan **256** Tasks 17–18 remove `install.sh` and `MANIFEST_COMMANDS` and merge the kernel's JSON helpers; plan **266** owns the reference host's `execFileSync` test gate (host-builder-app D5). Tasks 3 and 4 run after the Phase 21 plans that split the named complex functions (255 Tasks 12–13, 256 Task 16, and the area plans for the REPORT §5 table) so the ratchet starts from their result. Memory packages (`packages/memory/**`) were outside the review; Tasks 6 and 7 allow-list them and leave them to the memory track.

Cost knobs: none at run time. Task 3 adds one Biome pass to the budget gate (a few seconds); Task 8 removes gate tests.

## Tasks

- [ ] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line` on the tree after the plans named above:
      - (a) **Complexity.** `biome lint --reporter=json` with the rule at 15 over the whole lint scope (including tests, scripts, examples and memory, which the rule will cover once on), summarized with `code-reviews/2026-12-05-non-memory/probes/complexity-summary.mjs` and a variant that does not filter: the worst score anywhere, the worst outside `src/provider-kit/conformance.ts`, and the count over 40 by top-level directory. Whether Biome's `maxAllowedComplexity` still caps at 254 on the pinned Biome (2.5.x; `biome.json` schema 2.5.15) and how `--config-path` or `extends` lets the budget script measure at 40 without changing the lint config.
      - (b) **Util helpers.** Every copy of each REPORT §6.1 helper (`errorMessage`/`messageOf`/`describeError`, `isRecord`, `asRecord`, UTF-8 byte length, `delay`/`sleep`, `clip`/`truncate`, canonical JSON), its signature and edge-case behavior (`""`, `null`, arrays, `Error` without message, surrogate pairs at the clip point, abort in `delay`), and which copies agree. The kernel's own internal copies (`src/hooks/bus.ts` `messageOf`, the helpers plan 256 Task 18 merged into `src/json-safe.ts`) and whether `src/index.ts` already exports any of them.
      - (c) **Dead exports.** `bun scripts/dead-exports.mjs` output for `src/index.ts` and every public subpath, classified per export: referenced by a package, app, example or memory package (keep); documented in `docs/` (owner decision); referenced nowhere outside its file and tests (remove). The named items: `loadConfigLayers` (`src/config.ts:27`), `mergeConfigLayers` (caller `packages/memory/core/src/util.ts:68`), `loadJsonResource`/`loadBinaryResource` (`docs/resource-loading.md`), `bindManifestInstance` (`src/testing/index.ts:19`; callers `examples/mcp-trust.ts:116`, `packages/extensions/mcp/src/__tests__/package.test.ts:96`, `:148`), `verifyMigrationIdempotency` (`packages/extensions/store-sqlite/src/migrations.ts:90`, `store-postgres/src/migrations.ts:90`, called from both `persistence.ts` opens and exported from `store-postgres/src/index.ts:49`).
      - (d) **Swallows.** Every `.catch(() => {})`, `.catch(() => undefined)`, `.catch(() => null)` and empty `catch {}` / `catch (_) {}` outside tests, by file, each classified: best-effort cleanup (name it), expected failure with a fallback (name it), or a real error that should surface (list it, and the plan that owns it if a review finding already names it, e.g. providers P6, tools-web D11).
      - (e) **Sync calls.** Every `fs.*Sync`, `execSync`, `execFileSync`, `spawnSync` outside tests, each classified: CLI or script one-shot; agent or package start (once per `createAgent`/`setup`); per run, per tool call or per request. The last class is Task 7's work list.
      - (f) **Phase gates.** Each `scripts/phase*.test.mjs` and its data files (`phase*-baseline.json`, `phase*-freeze-manifest.json`, others): what it asserts today, whether a current gate (compat baselines, `public-export-contract`, `truth-current`, budgets) already asserts it, and whether `run-all-tests.mjs` `GATE_FILES` runs it. Its run time in the last release gate.
      - (g) **Root files.** Every tracked file at the root that is not project configuration (2026-12-05: `VENT.md`, `auth-url.txt` (empty), `memory` (empty), `c1.jpg`, `c1.png`, `prism-0.5.4-request-bytes-charged-cumulatively.md`, `prism-0.13.0-independent-validation-and-agentnode-worktree-reuse.md`, `prism-0.14-driver-process-group-request.md`, `prism-0.14-workflow-and-delegate-feature-requests.md`, `prism-0.14.1-credential-context-session-and-principal-feature-request.md`) and every reference to each outside `plans/` and `code-reviews/`.
      - (h) **Config keys.** For each first-party package with a config schema, the top-level and nested schema keys and whether the package source reads each; the unread keys and the plan that owns each (expected: SK-13 Postgres event retention → plan 261; TC-D9 `repository.maxConcurrency` → plan 258; CU-1 computer-use session caps and TW-10 `maxRetries`/`maxAttachmentBytes` → plan 265). Findings that are not config-schema keys (CH-8 function options, SK-18 tables, W11 cancel records, K10 `traceId`, KP-4 `disable.packages`) are out of the gate and stay with their plans.
      - (i) **Contracts touched:** the `./util` subpath (new public entry; kernel export-count budget; the kernel peer range packages need); each export removal (breaking; owner decision per item).
    - Performance: n/a — read-only.
    - Code Quality: Each finding that changes Tasks 2–10 is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: Records any swallow from (d) that hides a security-relevant failure (a failed permission write, a failed cleanup of secrets on disk) so Task 6 surfaces it rather than naming it.
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/REPORT.md` §3.9, §5, §6.1–6.3; `probes/complexity-summary.mjs`
      - `biome.json`; `scripts/budgets.json` (`nonNullAssertions`, `exportCounts`); `scripts/budget-gate.test.mjs`; `scripts/dead-exports.mjs`, `dead-export-verify.mjs`; `scripts/run-all-tests.mjs:26-80`; `scripts/truth-current.test.mjs`
      - Biome rule docs via ctx7 (`/biomejs/website`, `noExcessiveCognitiveComplexity`: option `maxAllowedComplexity`, range 1–254, default 15)
    - Options Considered:
      - Skip the review — rejected: the subpath and the removals change the public surface, and Tasks 3, 6 and 7 need the measured starting points.
    - Chosen Approach:
      - Measure and classify, then confirm or re-cut Tasks 2–10.
    - API Notes and Examples:
      ```bash
      timeout 300 node_modules/.bin/biome lint --only=complexity/noExcessiveCognitiveComplexity --reporter=json --config-path=/tmp/… . > complexity.json
      timeout 60 bun scripts/dead-exports.mjs
      timeout 60 git grep -nE "\.catch\(\(\) => (\{\}|undefined|null)\)" -- 'src' 'packages' 'apps' ':!**/__tests__/**'
      ```
    - Files to Create/Edit:
      - `plans/267-…md`: the task note only
    - References:
      - REPORT §5, REPORT §6.1 (kernel util subpath), REPORT §6.2, REPORT §6.3, REPORT §3.9
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: A kernel util subpath, `@arnilo/prism/util`
  - Acceptance Criteria:
    - Functional:
      - `package.json` `exports` gains `./util` (built to `dist/util/index.js` with types), beside `./net`, `./artifacts` and the others. It exports only helpers whose copies Task 1 (b) found to agree, with the stricter edge-case behavior: `errorMessage(error: unknown): string`, `isRecord(value: unknown): value is Record<string, unknown>`, `asRecord(value: unknown): Record<string, unknown> | undefined`, `utf8ByteLength(text: string): number`, `delay(ms: number, signal?: AbortSignal): Promise<void>` (rejects with the signal's reason on abort), `clip(text: string, max: number, marker?: string): string` (never splits a surrogate pair), `canonicalJson(value: unknown): string` (sorted keys, no whitespace). A helper whose copies disagree is left out and the note says why.
      - The kernel's own internal copies import from `src/util/` (no duplicate in `src/`).
      - The root entry does not re-export them (the subpath keeps the root budget flat).
    - Performance: Each helper is O(input); `delay` clears its timer on abort.
    - Code Quality: One file per helper group, each with unit tests over the edge cases Task 1 (b) recorded. No package-specific helper (`errors.ts`, `limits.ts` files stay in their packages).
    - Security: `canonicalJson` refuses cycles with a `TypeError`; `isRecord` returns false for arrays and `null`.
  - Approach:
    - Documentation Reviewed:
      - `package.json` (`exports`), `tsconfig.json`, `scripts/budgets.json` (`exportCounts`), `scripts/compat-baseline/`, `scripts/host-builder-index.mjs`; `docs/index.md`, `src/__tests__/docs.test.ts` (`kernelPages`)
      - Task 1 (b), (i)
    - Options Considered:
      - A separate `@arnilo/prism-util` package — rejected: plan 224 keeps the published set to the kernel plus six bundles; a subpath adds no package.
      - Export from the root — rejected: the root's export budget and its role as the contract entry.
      - Keep the copies — rejected: they disagree on `""` and arrays (REPORT §6.1 connector helpers), which is how review findings such as tools-work's `reqString` mismatch arose.
    - Chosen Approach:
      - A small, tested subpath; agreement first, then export.
    - API Notes and Examples:
      ```ts
      import { errorMessage, isRecord, delay } from "@arnilo/prism/util";
      ```
    - Files to Create/Edit:
      - `src/util/{index,errors,records,text,time,json}.ts` (created; tentative split); `package.json` (`exports`); internal kernel copies Task 1 lists
      - `src/__tests__/util.test.ts` (created); `src/__tests__/public-export-contract.test.ts` (new subpath)
      - `scripts/compat-baseline/arnilo__prism.txt` (additive; `bun scripts/release.mjs gate --update-baseline`, diff in the note); `scripts/budgets.json#exportCounts` (dated reason)
      - `packages/hosts/host-builder/data/api.json` (regenerate)
      - `docs/util.md` (created), `docs/index.md` (link), `src/__tests__/docs.test.ts` (`kernelPages`), `CHANGELOG.md`
    - References:
      - REPORT §6.1 (kernel util subpath row)
  - Test Cases to Write:
    - `error_message_table` (Error, string, object with message, `null`, `undefined`, cyclic object).
    - `is_record_rejects_arrays_and_null`.
    - `clip_never_splits_a_surrogate_pair`.
    - `delay_rejects_with_abort_reason_and_clears_timer`.
    - `canonical_json_sorts_keys_and_refuses_cycles`.
    - `util_subpath_resolves_from_the_packed_tarball` (the pack-smoke case).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new public subpath
    - Docs pages to create/edit:
      - `docs/util.md`: one section per helper, edge cases, import line
      - `docs/index.md`: link under the kernel reference pages
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: yes
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: Cognitive complexity on at a ceiling, with a ratchet
  - Acceptance Criteria:
    - Functional:
      - `src/provider-kit/conformance.ts`'s `systemOneConformance` (`:987-1486`) and `providerConformance` (`:520-771`), and `requestFromWire` (`:271-513`) are split into one function per scenario leg with a table that runs them, so no function in the shipped test kit scores above the production ceiling. The kit's results (scenario names, order, failures) are unchanged.
      - `biome.json` sets `"noExcessiveCognitiveComplexity": { "level": "error", "options": { "maxAllowedComplexity": C } }`, where C is the highest score Task 1 (a) measured after the split and after the earlier Phase 21 splits, recorded with the date in `scripts/budgets.json#cognitiveComplexity.$comment`. C must be ≤ 254 (Biome's maximum); if any function still scores 255, it is split here.
      - `scripts/budgets.json` gains `cognitiveComplexity: { ceiling: C, over40: { byPath, total } }`. `scripts/budget-gate.test.mjs` measures with the rule at 40 (a measurement config beside the lint config, Task 1 (a)) and asserts, as it does for `nonNullAssertions`: each directory at or under its recorded count; a directory not listed has zero; a directory that reaches zero drops its entry; `ceiling` equals the value in `biome.json`. Raising a number needs a dated reason; the comment says the numbers only go down.
      - Functions over 40 that this plan does not split are left to their area plans; the byPath rows name the directories, not the functions.
    - Performance: The measurement adds one Biome pass to the budget gate (measured; recorded in the note).
    - Code Quality: The conformance split keeps each leg's assertions together; no behavior change.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - `biome.json:30-60`; `scripts/budgets.json#nonNullAssertions` (the ratchet pattern and its gate rules); `scripts/budget-gate.test.mjs`; `src/provider-kit/conformance.ts` (whole)
      - Biome docs via ctx7 (`/biomejs/website`): `complexity/noExcessiveCognitiveComplexity`, `maxAllowedComplexity` 1–254, default 15; REPORT §5
    - Options Considered:
      - Turn the rule on at the default 15 — rejected: 841 functions fail at once.
      - Override the rule off for `conformance.ts` — rejected: the file ships to users and is where the highest scores sit; splitting it is a contained change.
      - `"level": "warn"` — rejected: `biome lint` does not fail on warnings, so nothing would stop growth.
    - Chosen Approach:
      - Hard ceiling in Biome at today's worst; a per-directory count over 40 that ratchets down.
    - API Notes and Examples:
      ```json
      "noExcessiveCognitiveComplexity": { "level": "error", "options": { "maxAllowedComplexity": 198 } }
      ```
      (198 is the 2026-12-05 worst outside the test kit, `packages/tools/work/src/sheets/inference.ts:33`; the executor records the measured value.)
    - Files to Create/Edit:
      - `src/provider-kit/conformance.ts`
      - `biome.json`; `scripts/budgets.json`; `scripts/budget-gate.test.mjs`; `scripts/complexity/biome.json` (created measurement config; tentative per Task 1 (a))
      - `src/__tests__/provider-conformance.test.ts` (existing; stays green), the provider package suites that run the kit
      - `CHANGELOG.md` (one line under Changed for the kit's internal split, if any exported helper signature moved; otherwise none)
    - References:
      - REPORT §5 (rule off, counts, `conformance.ts` 255/136/99/86, ceiling-and-ratchet suggestion); kernel-run C1–C3 and kernel-plumbing KP-C1 (functions split by plans 255 and 256 before the baseline)
  - Test Cases to Write:
    - `complexity_ratchet_by_path` (in `budget-gate.test.mjs`): fails if any directory rises or a new directory appears over 40.
    - `complexity_ceiling_matches_biome_config`.
    - Provider conformance suites pass unchanged for every provider package.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `.agents/skills/prism-execution/references/` page that lists the budgets (the budget list; Task 1 names the page)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: Packages use the util subpath instead of their copies
  - Acceptance Criteria:
    - Functional:
      - Every copy Task 1 (b) listed in `packages/**` (excluding `packages/memory/**`) and `apps/prism-agent` is deleted and its callers import from `@arnilo/prism/util`. A copy whose behavior differs from the kernel helper is migrated only where Task 1 shows no caller depends on the difference; otherwise it stays and the note says why.
      - Each bundle's `peerDependencies["@arnilo/prism"]` range is raised to the first kernel version that ships `./util`; the release plan that publishes Phase 21 applies the version (this plan does not bump or publish). `scripts/workspace-graph.test.mjs` (or the peer-range gate Task 1 names) passes.
      - The connector helpers in tools-work (`reqString`/`optString`/`asRecord`, REPORT §6.1) are out of scope here: they are argument parsers with tool-specific rules, owned by the tools-work plan.
    - Performance: n/a.
    - Code Quality: `git grep` finds no local definition of a helper the subpath exports, outside tests and memory.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - Task 1 (b); each bundle's `package.json`; `scripts/budgets.json` (per-bundle size and export budgets)
    - Options Considered:
      - Migrate in each area plan — rejected: it would raise each bundle's peer range at a different time.
    - Chosen Approach:
      - One sweep after Task 2, one peer-range raise per bundle.
    - API Notes and Examples:
      ```bash
      timeout 60 git grep -nE "function (errorMessage|isRecord|asRecord|utf8ByteLength|delay|clip)\b" -- packages apps ':!packages/memory' ':!**/__tests__/**'   # empty
      ```
    - Files to Create/Edit:
      - The files Task 1 (b) lists (tentative: about 70 files across `packages/` and `apps/prism-agent/src`)
      - Each bundle `package.json` (`peerDependencies`)
      - `packages/*/CHANGELOG.md` (`## [Unreleased]`, Changed: requires the kernel release with `./util`)
    - References:
      - REPORT §6.1 (kernel util subpath row)
  - Test Cases to Write:
    - `no_local_copies_of_util_helpers` (a scripts gate over the grep above, allow-list for the copies kept with a reason).
    - Every bundle suite passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no (peer range only)
    - Docs pages to create/edit:
      - `packages/*/CHANGELOG.md`: peer range note
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Remove dead exports and fix the misleading ones
  - Acceptance Criteria:
    - Functional:
      - Every root or subpath export Task 1 (c) classified "referenced nowhere outside its file and tests, not documented" is removed from the public entry (the symbol stays internal if internal code uses it). Each removal is listed in `docs/migration.md` under the next unreleased section with its replacement, if any.
      - `loadConfigLayers` is removed from the root if Task 1 (c) confirms no caller (including memory and apps). `mergeConfigLayers` stays: `packages/memory/core/src/util.ts:68` calls it (the review's "no non-test caller" left memory out).
      - `loadJsonResource` and `loadBinaryResource` stay unless the owner decides to remove them: they are documented host API (`docs/resource-loading.md`). If removed, the docs page drops them in the same change.
      - `bindManifestInstance` stays exported from `@arnilo/prism/testing`: tests and `examples/mcp-trust.ts:116` use it to simulate manifest provenance (`configSources`, read by the MCP package's project-scope trust rule). The comment at `src/packages/define.ts:147-150` and `docs/testing.md` say what it is for and that it grants no capability; the "only the manifest module may call" wording is corrected.
      - `verifyMigrationIdempotency` is deleted from both stores' `migrations.ts`, from both `persistence.ts` opens (`store-sqlite/src/persistence.ts:158`, `store-postgres/src/persistence.ts:187`) and from `store-postgres/src/index.ts:49`, after plan 246 lands: it reads the applied list twice and compares the reads, which proves nothing. Idempotency stays proven where it can be, by the persistence-schema conformance case that applies migrations twice (plan 133).
      - `ALL_TOOL_CAPABILITY_KINDS` and `isCompactionEntryData` each have one definition (plan 255 Task 14); this task's gate asserts it.
      - For every removal: `bun scripts/release.mjs gate --update-baseline` (diff attributed in the note), `bun scripts/retired-names.mjs --generate` with `scripts/retired-names.test.mjs` green, `src/__tests__/public-export-contract.test.ts` updated deliberately, `bun scripts/host-builder-index.mjs`, and the `docs/_evidence/dead-export-verification-*.md` rows updated so `bun scripts/dead-export-verify.mjs --check` passes.
    - Performance: Store open does two fewer migration-table reads.
    - Code Quality: No public export that nothing outside its file uses, except those kept with a recorded reason.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - `src/index.ts`, `src/config.ts:20-60`, `src/packages/define.ts:140-160`, `src/testing/index.ts`, `docs/resource-loading.md`, `docs/testing.md`; both stores' `migrations.ts` and `persistence.ts`; `scripts/dead-exports.mjs`, `dead-export-verify.mjs`, `retired-names.mjs`
      - Task 1 (c); plans 246, 255 Task 14, 256 Task 18
    - Options Considered:
      - Deprecate first and remove a release later — rejected for undocumented exports with no caller; kept as the path for any documented export the owner wants to remove (`@deprecated` now, removal in the next minor).
      - Replace `verifyMigrationIdempotency` with a real runtime check — rejected: applying migrations twice at every open is the conformance test's job, not the open path's.
    - Chosen Approach:
      - Remove what nothing uses; correct what is misread; keep documented API unless the owner decides otherwise.
    - API Notes and Examples:
      ```bash
      timeout 120 bun scripts/release.mjs gate --update-baseline && timeout 60 bun scripts/retired-names.mjs --generate
      ```
    - Files to Create/Edit:
      - `src/index.ts`, `src/config.ts`, `src/packages/define.ts`, `src/testing/index.ts` (comment only)
      - `packages/extensions/store-sqlite/src/{migrations,persistence}.ts`, `packages/extensions/store-postgres/src/{migrations,persistence,index}.ts`
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-extensions.txt`; `scripts/retired-names.json`; `src/__tests__/public-export-contract.test.ts`; `docs/_evidence/dead-export-verification-*.md`
      - `packages/hosts/host-builder/data/api.json` (regenerate)
      - `docs/migration.md`, `docs/testing.md`, `docs/resource-loading.md` (only if the owner removes the two loaders), `CHANGELOG.md`, `packages/extensions/CHANGELOG.md`
    - References:
      - REPORT §6.2 (unreferenced root exports; `loadConfigLayers`, `mergeConfigLayers`, `loadJsonResource`, `loadBinaryResource`; `bindManifestInstance`; `verifyMigrationIdempotency`; duplicate constants)
  - Test Cases to Write:
    - `retired_names_cover_removed_exports` (existing gate, regenerated).
    - `public_export_contract` (existing; updated).
    - `store_open_does_not_call_removed_idempotency_check`; persistence-schema conformance (apply twice) stays green for both stores.
    - `single_definition_of_shared_constants` (a scripts gate: `ALL_TOOL_CAPABILITY_KINDS`, `isCompactionEntryData` defined once).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — removed exports
    - Docs pages to create/edit:
      - `docs/migration.md`: removed names and replacements
      - `docs/testing.md`: `bindManifestInstance`
      - `CHANGELOG.md`, `packages/extensions/CHANGELOG.md`: `## [Unreleased]`, Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: Every swallowed error is a named decision
  - Acceptance Criteria:
    - Functional:
      - An internal `ignore(reason: string): (error: unknown) => void` helper exists in the kernel (`src/util/ignore.ts`, exported from `@arnilo/prism/util` so packages share it). It returns a handler that drops the error; the `reason` is a short literal saying why dropping is correct.
      - Each swallow Task 1 (d) classified as best-effort or expected-with-fallback becomes `.catch(ignore("<reason>"))` or `catch (error) { ignore("<reason>")(error); }`. Each one classified as a real error is changed to surface it (rethrow, return an error result, emit a status note or `hook.error`), unless a Phase 21 area plan already owns that site, in which case it is left to that plan and listed.
      - `scripts/no-bare-swallow.test.mjs` (in `GATE_FILES`) fails on a bare `.catch(() => {})`, `.catch(() => undefined)`, `.catch(() => null)` or empty `catch {}` outside tests and `packages/memory/**`.
    - Performance: n/a.
    - Code Quality: The reason literals are greppable; no swallow without one.
    - Security: Failures Task 1 (d) flagged as security-relevant (a failed `chmod`, a failed secret cleanup) surface instead of vanishing.
  - Approach:
    - Documentation Reviewed:
      - Task 1 (d); REPORT §6.3 (swallows; providers P6, tools-web D11 as examples of real errors that vanish)
    - Options Considered:
      - A Biome rule — rejected: Biome has no rule for `() => {}` passed to `.catch`; a small script gate is exact.
      - Log every ignored error — rejected: the kernel has no logger; surfacing is a per-site decision.
    - Chosen Approach:
      - Name each decision; surface the real errors; gate the bare form.
    - API Notes and Examples:
      ```ts
      await rm(tempDir, { recursive: true, force: true }).catch(ignore("temp dir cleanup is best effort"));
      ```
    - Files to Create/Edit:
      - `src/util/ignore.ts` (created), `src/util/index.ts`
      - The files Task 1 (d) lists (tentative: about 90 files in `src/`, `packages/` excluding memory, `apps/`)
      - `scripts/no-bare-swallow.test.mjs` (created), `scripts/run-all-tests.mjs` (`GATE_FILES`)
      - `docs/util.md` (`ignore`), `CHANGELOG.md` (Fixed, for each surfaced error that changes behavior)
    - References:
      - REPORT §6.3 (`.catch(() => {})` swallows, `ignore(reason)` helper)
  - Test Cases to Write:
    - `no_bare_swallow_outside_tests`: fails today (154 sites).
    - One test per surfaced error, named for the site (Task 1 (d) list), each failing today because the error vanishes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `ignore` on the util subpath; surfaced errors
    - Docs pages to create/edit:
      - `docs/util.md`: `ignore`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: No synchronous filesystem or process calls on per-run or per-request paths
  - Acceptance Criteria:
    - Functional:
      - Every call Task 1 (e) classified "per run, per tool call or per request" is replaced with its async form (`fs/promises`, `execFile` with a signal), keeping its error behavior. `apps/prism-agent`'s test-gate `execFileSync` (host-builder-app D5) is plan 266's and is not touched.
      - `scripts/budgets.json` gains `syncCalls: { byPath, total }` measured by `scripts/sync-calls.mjs` (sync `fs` and `child_process` calls outside tests, scripts and `packages/memory/**`), enforced in `scripts/budget-gate.test.mjs` with the ratchet rules of Task 3. Each remaining site is a CLI one-shot or start-time read; the byPath comment says so per directory.
    - Performance: No event-loop block from file or process work during a run; a test runs a tool round with the event-loop delay monitor and asserts no block over 50 ms from the converted sites.
    - Code Quality: One measurement script; no per-file allow comments.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - Task 1 (e); REPORT §6.3 (160 sync `fs` calls, 21 `execSync`/`spawnSync`); `scripts/budget-gate.test.mjs`
    - Options Considered:
      - Convert every sync call — rejected: CLI one-shots and start-time reads gain nothing and get harder to read.
    - Chosen Approach:
      - Convert the live-path class; budget the rest.
    - API Notes and Examples:
      ```bash
      timeout 60 bun scripts/sync-calls.mjs --json   # byPath counts for the budget
      ```
    - Files to Create/Edit:
      - The files Task 1 (e) lists in the live-path class (tentative)
      - `scripts/sync-calls.mjs` (created), `scripts/budgets.json`, `scripts/budget-gate.test.mjs`
      - `CHANGELOG.md` (Performance)
    - References:
      - REPORT §6.3 (sync `fs` calls on live paths; host-builder-app D5 owned by plan 266)
  - Test Cases to Write:
    - `sync_calls_ratchet_by_path`.
    - One test per converted site that matters for behavior (error mapping unchanged), named for the site.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Performance
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: Retire phase-numbered script gates
  - Acceptance Criteria:
    - Functional:
      - Each `scripts/phase*.test.mjs` that Task 1 (f) found asserted by a current gate (compat baselines, `public-export-contract`, `truth-current`, budgets, conformance) is deleted with its data files (`phase*-baseline.json`, `phase*-freeze-manifest.json`, raw lists).
      - Each one that still guards something no other gate covers is renamed for what it guards (no phase number, e.g. `scripts/tree-shake.test.mjs`), its data file renamed with it, and its header says what it guards.
      - `scripts/run-all-tests.mjs` (`GATE_FILES`, `TIMING_FILES`), `scripts/truth-current.test.mjs` and the `package.json` script `security:threat-suites` (which names `phase8`/`phase9`/`phase11-conformance`, `phase20`–`phase23-security` and `phase38-codeql-regression` today) are updated; no `scripts/phase<N>-*` file name remains, so the old 0.12-era `phase20-*`/`phase21-*` names no longer collide with roadmap Phases 20 and 21.
      - References in `.agents/skills/**`, `docs/`, `CONTRIBUTING`-style pages and `package.json` scripts are updated; `plans/`, `docs/history/` and `code-reviews/` are left as history.
    - Performance: The release gate's wall time drops by the retired tests' time; before and after times are in the note.
    - Code Quality: Every remaining gate is named for what it checks.
    - Security: A security gate (`phase20-security`, `phase21-security`, `phase22-security`, `phase23-security`) is kept (renamed) unless Task 1 shows `bun run security:threat-suites` asserts the same cases.
  - Approach:
    - Documentation Reviewed:
      - `scripts/run-all-tests.mjs:26-80`, `scripts/truth-current.test.mjs`, the `scripts/phase*` files; Task 1 (f)
    - Options Considered:
      - Rename all and delete none — rejected: freeze manifests of closed phases restate what the compat baselines assert and cost gate time.
    - Chosen Approach:
      - Delete what is covered; rename what is not.
    - API Notes and Examples:
      ```bash
      timeout 60 git ls-files 'scripts/phase*'   # empty after the task
      ```
    - Files to Create/Edit:
      - Deleted or renamed: the `scripts/phase*` files Task 1 (f) lists
      - `scripts/run-all-tests.mjs`, `scripts/truth-current.test.mjs`, `package.json` (scripts), `.agents/skills/prism-execution/references/*.md` (gate names)
    - References:
      - REPORT §6.3 (phase-numbered evidence gates)
  - Test Cases to Write:
    - `no_phase_numbered_gate_files` (in `truth-current.test.mjs`).
    - `scripts/run-all-tests.test.mjs` stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `.agents/skills/prism-execution/references/`: gate names
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: Clean the repository root (note: `PRODUCT.md`'s version line dropped per plan 252 D6, and the reference host's knowledge pin moved to `workspace:*` in plan 252 Task 4)
  - Acceptance Criteria:
    - Functional:
      - The five `prism-0.x-*.md` request notes move to `docs/history/requests/` (or are deleted, per the owner's decision); the three old plans that link them (025, 040, 064) keep working links or name the new path. `auth-url.txt` and `memory` (both empty), `c1.jpg`, `c1.png` and `VENT.md` are deleted unless Task 1 (g) finds a reference or the owner keeps one. `.gitignore` gains the root names so they are not re-added.
      - *(Dropped per plan 252 D6: `PRODUCT.md:3` was updated to `0.15.0` in plan 252 Task 6; a check in `src/__tests__/docs.test.ts` can still be added here if not already enforced.)*
      - *(Done in plan 252 Task 4: `apps/prism-agent/package.json` uses `workspace:*` for `@arnilo/prism-knowledge`; confirm `bun install --frozen-lockfile` passes.)*
    - Performance: n/a.
    - Code Quality: The root holds project configuration and top-level docs only.
    - Security: n/a — Task 1 (g) confirmed none of the files is secret.
  - Approach:
    - Documentation Reviewed:
      - `git ls-files` at the root; `PRODUCT.md:1-5`; `apps/prism-agent/package.json`; `docs/history/`; plan 252 (D6)
    - Options Considered:
      - Leave the notes at the root — rejected: they read as live product docs to a new reader.
    - Chosen Approach:
      - Move history to `docs/history/`, delete the rest, pin the workspace version.
    - API Notes and Examples:
      ```bash
      timeout 60 git ls-files | grep -v / # project files only
      ```
    - Files to Create/Edit:
      - Moved: `prism-0.5.4-request-bytes-charged-cumulatively.md`, `prism-0.13.0-independent-validation-and-agentnode-worktree-reuse.md`, `prism-0.14-driver-process-group-request.md`, `prism-0.14-workflow-and-delegate-feature-requests.md`, `prism-0.14.1-credential-context-session-and-principal-feature-request.md` → `docs/history/requests/`
      - Deleted: `auth-url.txt`, `memory`, `c1.jpg`, `c1.png`, `VENT.md` (per Task 1 (g) and the owner)
      - `.gitignore`, `PRODUCT.md` (conditional), `apps/prism-agent/package.json`, `bun.lock`, `src/__tests__/docs.test.ts` (version check)
    - References:
      - REPORT §6.3 (tracked root files; `PRODUCT.md` 0.13.0; `apps/prism-agent` knowledge pin)
  - Test Cases to Write:
    - `product_md_names_the_current_version` (unless plan 252 added it).
    - `root_holds_only_project_files` (in `truth-current.test.mjs`, an allow-list of root names).
    - Reference host suite passes with the new pin.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `PRODUCT.md`: version line (conditional)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 10: A gate that every package config key is read
  - Acceptance Criteria:
    - Functional:
      - `scripts/config-keys-read.mjs` loads each first-party package definition (built `dist/` of every bundle subpath, through the same list `scripts/host-builder-index.mjs` uses), walks `definition.config.schema` (top-level and nested `properties`), and for each key path searches the package's non-test source, excluding the schema's own file, for a read of the last key segment (property access, destructuring or string key). A key with no read fails.
      - `scripts/config-keys-read.test.mjs` (in `GATE_FILES`) runs it with an allow-list in the script: each entry is `package`, `key`, `finding`, `plan` — today the unread keys Task 1 (h) confirmed (expected: store-postgres event retention, stores-knowledge SK-13 → plan 261; coding `repository.maxConcurrency`, tools-coding TC-D9 → plan 258; computer-use session caps, tools-work CU-1, and work `maxRetries`/`maxAttachmentBytes`, tools-work TW-10 → plan 265). An allow-list entry whose key is now read fails the gate ("remove the entry"), so the list only shrinks.
      - Options that are not package config schema (`connectTelegram` options CH-8, store tables SK-18, workflow cancel records W11, ledger `traceId` K10, `disable.packages` KP-4) are out of the gate; the script's header says so and names the plans that own them.
    - Performance: Runs in under 10 s over all bundles (measured in the note).
    - Code Quality: The search is a token match, documented as such; false positives (a key name used for something else) are accepted, false negatives are not possible for keys with no occurrence at all.
    - Security: A security option that is declared and ignored (a cap, a retention bound) cannot ship unnoticed.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/define.ts` (`config.schema`), `scripts/host-builder-index.mjs` (package list), `scripts/run-all-tests.mjs`
      - REPORT §3.9; Task 1 (h)
    - Options Considered:
      - A runtime check through a recording proxy on config during `setup` — rejected: keys read later (in a tool's `execute`, a background job) would be reported unread.
      - A Package conformance option — rejected: third-party packages would need their source scanned; the gate is for first-party packages.
    - Chosen Approach:
      - A static scan with a shrinking allow-list.
    - API Notes and Examples:
      ```bash
      timeout 120 bun scripts/config-keys-read.mjs --json
      ```
    - Files to Create/Edit:
      - `scripts/config-keys-read.mjs`, `scripts/config-keys-read.test.mjs` (created); `scripts/run-all-tests.mjs` (`GATE_FILES`)
      - `.agents/skills/create-plan/references/prism.md` (a probe line: a new config key needs a read, or the gate fails) — tentative, only if the probe list names gates
    - References:
      - REPORT §3.9 (conformance check that every config-schema key is read); stores-knowledge SK-13, tools-coding TC-D9, tools-work CU-1, tools-work TW-10 (allow-listed with their plans)
  - Test Cases to Write:
    - `config_keys_read_gate` over the real bundles (green with the allow-list).
    - `unread_key_fails` (fixture package with an unread key).
    - `allow_list_entry_for_read_key_fails` (fixture).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — a repository gate
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `timeout 900 bun run build:core`
- `timeout 900 bun run build`
- `timeout 900 bun run typecheck`
- `timeout 600 bun run lint`
- `timeout 900 bun test --timeout=0 src/__tests__/util.test.ts src/__tests__/public-export-contract.test.ts src/__tests__/provider-conformance.test.ts`
- `timeout 900 bun test --timeout=0 scripts/budget-gate.test.mjs scripts/no-bare-swallow.test.mjs scripts/config-keys-read.test.mjs scripts/truth-current.test.mjs scripts/run-all-tests.test.mjs scripts/retired-names.test.mjs`
- `timeout 600 bun scripts/dead-export-verify.mjs --check`
- `timeout 600 bun scripts/host-builder-index.mjs --check`
- `timeout 900 bun run --filter @arnilo/prism-extensions test`
- `timeout 900 bun run --filter @arnilo/prism-tools test`
- `timeout 900 bun run --filter @arnilo/prism-hosts test`
- `timeout 900 bun run --filter @arnilo/prism-ai test`
- `timeout 900 bun run --filter @arnilo/prism-agent test`
- `timeout 900 bun test --timeout=0 src/__tests__/docs.test.ts`
- `timeout 600 bun run security:threat-suites`
- `timeout 3000 bun run test`
- `timeout 900 bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
