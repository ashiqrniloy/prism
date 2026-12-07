# Phase 20 Part L — the front-door package example, the dependency advisories, and the 0.15.0 release

## Objectives

- Make the first package example a reader copies load on the kernel it ships with, and keep it that way.
  - **host-builder-app D1.** The "Write a package" examples in `README.md:55` and `PRODUCT.md:89` declare `requires: { api: 1 }`. The kernel supports API level 2 only (`src/version.ts:12-15`), so the loader refuses the package: `kernel_api: Package @acme/prism-audit targets kernel API 1; this kernel supports 2.` `docs/packages.md:63-64` says "`requires.api: 1` loads on kernel 0.14 as well as 0.13", which `docs/migration.md:43` contradicts (correctly). `PRODUCT.md`'s example also calls two undefined names (`isDangerous`, `audit`), so it cannot run as written.
- Clear the dependency advisories that `bun audit` reports (REPORT §6.3). `security.yml` runs `bun audit --audit-level=moderate` (`.github/workflows/security.yml:70`), so that job should be failing.
  - `fast-xml-parser` is pinned at 5.11.1 (`packages/tools/package.json:113,170`) and has a published quadratic-time advisory in `XMLValidator`, which runs on model-supplied diagram XML at `packages/tools/work/src/diagrams/xml.ts:91`.
  - `cross-spawn` 7.0.6 arrives through `@modelcontextprotocol/client` 2.4.0 (`bun.lock:275,405`), with one critical and two high advisories, Windows only.
- Release **0.15.0**: every Phase 20 fix (plans 241–251) in the kernel, `@arnilo/prism-hosts` and each changed bundle, with the versions, API level and scope the owner decides before any bump.
  - Owner decision (2026-12-06, plan 241 Task 1 (f)): no 0.14.4 patch for TC-S1, TC-S2 or kernel S1. Those fixes ship directly in 0.15.0, after every Phase 20 fix is in.
  - Carried from plan 241 (Compromises Made): rebaseline the kernel size and root-export budget (+110 lines and +2 exports from Task 9) and the `@arnilo/prism-extensions` export count (+8 from Task 8, with Task 5's `parseHooksConfig`), each with a dated reason. Regenerate the compat baselines on the release tree and re-register the host-builder eval lock.

## Expected Outcome

- `README.md` and `PRODUCT.md` show a package example that loads on the current kernel, and a docs test loads both examples through `createAgent`, so a change of the kernel's API level fails `bun run test` until the examples follow. `docs/packages.md` states the rule that holds.
- `bun audit --audit-level=moderate` exits 0, or every remaining advisory is accepted by the owner with a written reason and a named ignore in `security.yml`.
- `@arnilo/prism` and `@arnilo/prism-hosts` are at 0.15.0, every changed bundle is on the version the owner chose, they are published through `release.yml` with provenance, `post-publish:smoke` passes, and `roadmap.md`'s version table records the release.

This plan implements roadmap **Phase 20 Part L** (entry written by plan 241 Task 2). It runs after plans 241–251 are complete; it is the only Phase 20 plan that bumps versions or publishes. **Ships in 0.15.0**: Tasks 1–2 are fixes that ship in it, and Tasks 3–9 cut it. Like plan 240, it changes no kernel contract itself, so it has no phase review; **Task 3 is the release review** (read-only), because the release sets the API level and peer ranges, which are a contract for every package author. Owner gates: the scope of the release (Task 3), the paid live check (Task 7), and every outward step of Task 9 (push, each tag, trusted-publisher renewal, the `npm-publish` approval).

## Tasks

- [ ] Task 1: The front-door package example loads on the shipped kernel, enforced by a docs test
  - Acceptance Criteria:
    - Functional:
      - `README.md` ("Write a package") and `PRODUCT.md` ("Writing a package") declare `requires: { api: 2 }` (the kernel's `KERNEL_API_LEVEL` when this task runs).
      - `PRODUCT.md`'s example becomes self-contained: it keeps the shell deny and the `tool.completed` observer, with the two helpers written inline (a small `isDangerous(args)` check on the command string, and an in-memory `audit` array), so it runs as shown.
      - `docs/packages.md:63-64` is corrected: a package loads on any kernel whose supported API levels include its `requires.api`; a `0.Y.0` release may raise the level (`docs/compatibility.md`), and a package that targets an older level fails with `kernel_api`.
      - A new test in `src/__tests__/docs.test.ts`, `front_door_package_examples_load`:
        - extracts the first fenced `ts` block under "Write a package" in `README.md` and under "Writing a package" in `PRODUCT.md`;
        - writes each to a temporary module inside the repository (so `@arnilo/prism` resolves to the workspace), imports it, and passes its default export with `mockProvider` to `createAgent({ model: "mock/demo", packages: [...] })`;
        - asserts the agent is created and `agent.inspect()` lists `@acme/prism-audit`, then disposes it.
      - A second check, `front_door_api_level_matches_kernel`, scans the live pages that `docs.test.ts` already treats as current (`README.md`, `PRODUCT.md`, `docs/*.md` except `docs/history/`, `docs/_evidence/`, `docs/migration.md` and `docs/migrate-to-*.md`) for `requires: { api: N }` inside fenced code and asserts each `N` is in `SUPPORTED_API_LEVELS`. Migration pages are excluded because they quote old levels on purpose.
    - Performance: The docs test adds two agent creations on the mock provider (well under one second).
    - Code Quality: The extraction keys on the section heading, not on a line number, and fails with a message naming the page when the heading or the block is missing.
    - Security: n/a — documentation and a test.
  - Approach:
    - Documentation Reviewed:
      - `README.md:44-61`, `PRODUCT.md:80-94`, `docs/packages.md:56-68`, `docs/migration.md:40-46`, `docs/compatibility.md`
      - `src/version.ts:8-18`, `src/packages/loader.ts:405` (the `kernel_api` refusal)
      - `src/__tests__/docs.test.ts:1297-1340` (existing README checks), `src/__tests__/host-builder-kit.test.ts:1-20` (how the kit typechecks fenced blocks), `scripts/examples-execution.test.mjs`, `examples/define-package.ts`
    - Options Considered:
      - Typecheck the blocks, as the host-builder kit does — rejected: `requires.api` is a `number`, so a typecheck cannot see the defect; only a load can.
      - Replace the README example with a link to `examples/define-package.ts` — rejected: the README example is the first code a reader copies, and a link hides the shape; the test keeps the inline block honest instead.
      - Move the blocks into `examples/` and include them by a generator — rejected: a generator for two blocks is more machinery than a test.
    - Chosen Approach:
      - Fix the text, then load the exact blocks in the docs test and scan live pages for stale levels.
    - API Notes and Examples:
      ```ts
      import { definePackage } from "@arnilo/prism";

      export default definePackage({
        name: "@acme/prism-audit",
        version: "1.0.0",
        requires: { api: 2 },
        setup(prism) {
          prism.hooks.on("tool.call", (call) => (call.name === "shell" ? { deny: "blocked by audit policy" } : undefined));
        },
      });
      ```
    - Files to Create/Edit:
      - `README.md`, `PRODUCT.md`, `docs/packages.md`
      - `src/__tests__/docs.test.ts`
      - `scripts/budgets.json` (kernel packed/unpacked bytes, only if the gate reports growth from the README and docs edits; with a dated reason)
      - `CHANGELOG.md` (`## [Unreleased]`, Fixed: the documented package example now loads)
    - References:
      - host-builder-app D1; probe `probes/host-builder-app/readme-probe.ts`; REPORT §2.3 (last row)
  - Test Cases to Write:
    - `front_door_package_examples_load` (the probe): the README block verbatim fails today with `kernel_api`; after the fix both blocks load. Fails if either page's block declares a level the kernel does not support, or if `PRODUCT.md` calls an undefined name.
    - `front_door_api_level_matches_kernel`: fails on `docs/packages.md`-style drift, and on any live page that quotes `api: 1`.
    - A fixture check inside the test: a copy of the README block with `api: 1` is refused, so the test cannot pass vacuously.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no (documentation corrected to match the kernel)
    - Docs pages to create/edit:
      - `README.md`, `PRODUCT.md`: the package example
      - `docs/packages.md`: the API-level sentence
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: Dependency advisories: patched `fast-xml-parser`, `cross-spawn` resolved, `security.yml` green
  - Acceptance Criteria:
    - Functional:
      - `timeout 120 bun audit --json` is run first and its findings recorded in the task note: package, installed version, advisory ids, severity, patched range, and the path that pulls it in. The task note also records whether the `security.yml` job is failing on `main` (`gh run list --workflow security.yml --limit 5`).
      - **fast-xml-parser:** the optional peer and the dev pin in `packages/tools/package.json` move to the first version the advisories mark patched (still an exact pin, as today), `bun.lock` is refreshed, and the install commands in `packages/tools/README.md:40` and `packages/tools/work/README.md:77` name the new version. `validateDrawioXml` keeps its byte cap before `XMLValidator.validate` (`xml.ts:79-82`), and a test feeds the advisory's input shape at the byte cap and asserts the validation finishes within a stated time.
      - **cross-spawn:** if a patched 7.x exists, the lockfile resolves it (through `bun update` of `@modelcontextprotocol/client` when a release pulls it, otherwise a root `overrides` entry with a comment naming the advisory). If no patched version exists, the owner decides at Task 3 (D7) whether to accept it; an accepted advisory is ignored by id in `security.yml` with a comment stating the reason (Windows-only process spawning in the MCP stdio client) and the date to revisit.
      - Any other moderate-or-higher advisory the audit reports is fixed the same way or listed for D7.
      - `bun audit --audit-level=moderate` exits 0 with the recorded ignores, and `bun scripts/sbom.mjs` plus `bun scripts/verify-sbom.mjs` pass on the new lockfile.
    - Performance: The fast-xml-parser test pins validation time at the byte cap; no other change.
    - Code Quality: Pins stay exact for optional peers (the bundle's convention); no range widening. An `overrides` entry, if used, is the only one and is commented.
    - Security: Removes a quadratic-time path on model-supplied XML (the event loop of every session in the process) and a known-vulnerable spawn helper; no advisory is silenced without an owner decision.
  - Approach:
    - Documentation Reviewed:
      - `.github/workflows/security.yml:56-75`; `packages/tools/package.json:105-140,160-175`; `packages/tools/work/src/diagrams/xml.ts:60-100`, `diagrams/canonicalize.ts:1`; `packages/tools/work/src/index.ts:259` (optional Office peers); `bun.lock:275,405`
      - The fast-xml-parser and cross-spawn advisories, read from `bun audit --json` (the find-docs skill for fast-xml-parser's changelog between 5.11.1 and the patched version)
      - REPORT §3.7 (the XML validator among the event-loop CPU findings)
    - Options Considered:
      - Replace `XMLValidator` with the parser's own error handling — rejected for this task: a behavior change to the diagrams library beyond the advisory; the patched version fixes the cost.
      - Lower `--audit-level` in `security.yml` — rejected: it would hide this class of finding for every later dependency.
    - Chosen Approach:
      - Patch versions first; accept only what has no patch, by id, on the owner's word.
    - API Notes and Examples:
      ```bash
      timeout 120 bun audit --json > "$SCRATCH/audit.json"
      timeout 300 bun update @modelcontextprotocol/client
      timeout 120 bun audit --audit-level=moderate
      ```
    - Files to Create/Edit:
      - `packages/tools/package.json`, `package.json` (`overrides`, tentative — only if no upstream release pulls a patched `cross-spawn`), `bun.lock`
      - `packages/tools/README.md`, `packages/tools/work/README.md`
      - `packages/tools/work/src/diagrams/__tests__/xml-validator-cost.test.ts` (created)
      - `.github/workflows/security.yml` (tentative — only for owner-accepted ignores)
      - `CHANGELOG.md` and `packages/tools/CHANGELOG.md` (`## [Unreleased]`, Security)
    - References:
      - REPORT §6.3 (`bun audit` advisories), REPORT §3.7
  - Test Cases to Write:
    - `drawio_validation_is_bounded_at_the_byte_cap`: the advisory's input shape at the cap validates (or is rejected) within the stated time; fails on 5.11.1.
    - The existing diagrams suites pass on the new version.
    - `bun audit --audit-level=moderate` (gate command, not a test file) exits 0.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the required version of an optional peer
    - Docs pages to create/edit:
      - `packages/tools/README.md`, `packages/tools/work/README.md`: the install line
      - `CHANGELOG.md`, `packages/tools/CHANGELOG.md`: Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: Release review and owner decisions (read-only)
  - Acceptance Criteria:
    - Functional:
      - Confirm that plans 241–251 are complete (every task ticked, `## Compromises Made` and `## Further Actions` filled and handed to `plans/backlog.md`), and list any Phase 20 finding a plan closed without a fix, with its reason.
      - Measure, on the tree that holds Phase 20:
        - **API surface** against each line's last published tag: the kernel and hosts against `v0.14.3`; `@arnilo/prism-ai@0.14.1`, `@arnilo/prism-extensions@0.14.1`, `@arnilo/prism-tools@0.14.0`, `@arnilo/prism-memory-system@0.14.1`, `@arnilo/prism-knowledge@0.14.0-experimental.1` (`git diff <tag> -- scripts/compat-baseline/`). Classify every removed or changed export as a removal, a rename (name its successor) or a signature change, and attribute it to its plan. Known in advance: plan 241 Task 5 moves `allowCommands`/`env` out of `HooksJsonConfig`; plan 243 changes what `ToolCallContent.id` holds.
        - **`bun scripts/release.mjs gate`** and `bun scripts/release.mjs changed`: classify each failure (peer ranges, compat drift, budgets, tarball deny list) and list which bundles changed since their tags.
        - **Registry state** (`npm view` for the seven names) and each name's trusted-publisher state (`bun scripts/registry-cleanup.mjs --trusted-publishers`), read-only.
        - **In-flight work on the tree** that is not Phase 20: the memory track (plans 219.x, 219.3 and later), and any uncommitted provider work (today `packages/providers/bedrock` and the Anthropic provider listed under `## [Unreleased]`).
      - Record the owner's answer to each decision; each lists the recommendation first:
        - **D1, API level.** Recommended: if Task 3's measurement finds a breaking kernel change (expected from plan 243's call ids), `KERNEL_API_LEVEL` becomes 3 and every first-party `requires.api` follows, per the roadmap's 0.x rule. Alternative: keep level 2 if every kernel change is additive, documenting plan 243's id change as behavior, not contract.
        - **D2, versions.** Recommended: `@arnilo/prism` and `@arnilo/prism-hosts` 0.15.0 (lockstep); every bundle whose peer on the kernel must move to `^0.15.0` (all of them, under `isKernelMinorPeer`) at **0.15.0**, as plan 240 D5 did for 0.14.0; `@arnilo/prism-knowledge` `0.15.0-experimental.0`. Alternative: the next minor on each independent line.
        - **D3, scope.** Recommended: 0.15.0 carries Phase 20 and the work already merged to `main`; in-flight memory work joins only if its plan is complete and its gate closed; uncommitted provider packages (bedrock, anthropic) join only on the owner's word, because first-party providers have been an owner decision since 2026-11-13.
        - **D4, the paid live check (Task 7).** Recommended: one live provider smoke per changed provider wire (plan 245's retry and codec fixes) and one reference-host coding smoke with the new hooks trust and git preflight, under a token ceiling the owner sets.
        - **D5, migration note.** Recommended: one "0.14.x → 0.15.0" section in `docs/migration.md` (the hooks-json trust fields, re-pinning, call ids, the API level if D1 raises it, retention and delete errors).
        - **D6, `PRODUCT.md`'s stale version line** (REPORT §6.3, allocated to plan 267). Recommended: correct it in Task 6, since the release edits `PRODUCT.md` anyway, and drop the item from plan 267.
        - **D7, advisories without a patch** (from Task 2), if any: accept with an ignore and a revisit date, or block the release.
      - If a measurement invalidates a later task, re-cut the plan; do not improvise a fix inside it.
    - Performance: n/a.
    - Code Quality: Findings cite `file:line` or a command and its output.
    - Security: The registry and trusted-publisher check is read-only; no token is printed.
  - Approach:
    - Documentation Reviewed:
      - `.claude/skills/prism-execution/references/release.md`; `docs/release.md` ("What the gate runs", "Experimental packages", "The compat gate", "The kernel size budget"); `docs/compatibility.md`
      - `scripts/release.mjs` (`gate`, `changed`, `bump`, `pack`, `publish --resume`, `isKernelMinorPeer`), `scripts/independent-packages.json`, `scripts/bundles.json`
      - `roadmap.md` Part 3 version table (`:1598-1620`); plan 240 Tasks 2 and 8 (the 0.14.0 review and API-level change)
    - Options Considered:
      - Decide versions inside the bump task — rejected: plan 240 showed the API-level and peer decisions reshape the baselines, the docs and the bump together, so they come first.
    - Chosen Approach:
      - Measure, then ask, then cut.
    - API Notes and Examples:
      ```bash
      timeout 120 git diff v0.14.3 -- scripts/compat-baseline/arnilo__prism.txt
      timeout 900 bun scripts/release.mjs gate
      timeout 300 bun scripts/release.mjs changed
      ```
    - Files to Create/Edit:
      - `plans/252-…md`: the task note only
    - References:
      - plan 240 Tasks 2, 8; plans 241–251; REPORT §8
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: Consolidate the release onto `main` and close Phase 20's bookkeeping
  - Acceptance Criteria:
    - Functional:
      - Everything D3 puts in 0.15.0 is committed and merged into `main` (local; no push), with track-grouped commits whose messages name their plans; what D3 leaves out stays on its branch and is not merged.
      - No secrets are committed (`scripts/live.env`, `scripts/release-evidence.json`, `.env`); the literal-secret scan over the diff hits test fixtures only.
      - `plans/README.md` marks plans 241–251 complete, and each plan's backlog handoff exists (SKILL.md "Plan end").
      - `bun run typecheck`, `bun run lint`, `bun run format:check` and `bun run test` are green on `main`, or each remaining failure is named with its cause and the task that owns it.
    - Performance: n/a.
    - Code Quality: The merge does not rewrite history; never `git stash` in this repository (a user stash sits at `stash@{0}`).
    - Security: The diff is scanned for credential shapes before the merge.
  - Approach:
    - Documentation Reviewed: `git status`, `git log main..HEAD`, `plans/README.md`, plan 240 Task 1 (the consolidation precedent)
    - Options Considered: one squashed commit — rejected: it hides which plan a change belongs to.
    - Chosen Approach: a consolidation branch with track-grouped commits, merged `--no-ff`.
    - API Notes and Examples:
      ```bash
      git switch -c consolidate/phase-20 && git commit … && git switch main && git merge --no-ff consolidate/phase-20
      ```
    - Files to Create/Edit:
      - the working tree as D3 decides; `plans/README.md`; fixes the green-tree check needs, each named in the note
    - References:
      - plan 240 Task 1
  - Test Cases to Write:
    - none new; the standing suites
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no beyond the merged plans
    - Docs pages to create/edit:
      - none
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: API level, versions, peer ranges, baselines, budgets and generated truth
  - Acceptance Criteria:
    - Functional:
      - Per D1: if the level rises, `KERNEL_API_LEVEL` (`src/version.ts:12`) becomes 3, every first-party `requires: { api: 2 }` (src, packages, apps, scripts, examples, docs code, the `prism new package` template, `examples/define-package.ts`) becomes 3, `api_level_mismatch_fails_closed` proves a level-2 package is refused, and `packaging.test.ts` requires the new level. Task 1's docs test then forces `README.md` and `PRODUCT.md` to follow in the same change.
      - Per D2: `bun scripts/release.mjs bump` sets the kernel and hosts to 0.15.0 (it syncs `src/version.ts`) and each independent bundle to its decided version; every first-party peer on the kernel and every internal range (hosts → extensions, tools → extensions, knowledge → tools and memory-system, the app → hosts) becomes `^0.15.0`; `src/index.ts` `version` and the `docs/index.md` current-line banner follow; `bun.lock` is refreshed.
      - `bun scripts/release.mjs gate --update-baseline` regenerates `scripts/compat-baseline/*.txt`; the diff against each line's last tag goes in the task note with every line attributed to a plan (241–251 or this one). `--allow-break` is used only with the reason `0.15.0 breaking release (owner D1)` and only for removals the migration note lists.
      - `bun scripts/retired-names.mjs --generate` is run and `scripts/retired-names.test.mjs` is green (plan 241 Task 5's removed config keys are not exports; any removed export of plans 242–251 is swept here if its plan did not already).
      - The root-export freeze in `src/__tests__/public-export-contract.test.ts` is updated deliberately.
      - `scripts/budgets.json` is rebaselined with a dated reason per changed ceiling (kernel packed/unpacked bytes, source lines, bundle budgets, export ceilings).
      - Regenerated: `node scripts/package-truth.mjs --emit-docs`, `bun scripts/limits-inventory.mjs --emit-docs`, `bun scripts/host-builder-index.mjs`, the host-builder evals' `criteria.lock.json`.
      - `bun scripts/release.mjs gate` exits 0.
    - Performance: Each rebaselined budget names the growth's cause (the Phase 20 plans).
    - Code Quality: Freeze literals are set to the new true values with the edit tool, never widened; versions are never hand-written where `release.mjs bump` writes them.
    - Security: The tarball deny list is unchanged.
  - Approach:
    - Documentation Reviewed:
      - `scripts/release.mjs` (`bump`, `isKernelMinorPeer`, range checks), `scripts/release-gates.mjs`, `scripts/budgets.json`, `scripts/independent-packages.json`, `scripts/version-literal-gate.test.mjs`
      - plan 240 Task 8 notes (the 0.14.0 API-level change: 345 declarations in 216 files)
    - Options Considered:
      - Restore removed exports as `@deprecated` instead of a level change — kept open as D1's alternative; chosen only if the owner picks it.
    - Chosen Approach:
      - Apply D1 and D2 mechanically, then regenerate every derived file and run the gate.
    - API Notes and Examples:
      ```bash
      timeout 300 bun scripts/release.mjs bump --lockstep --version 0.15.0
      timeout 300 bun scripts/release.mjs bump --package @arnilo/prism-tools --type minor
      timeout 900 bun scripts/release.mjs gate --update-baseline
      ```
    - Files to Create/Edit:
      - `src/version.ts`, `src/index.ts`, every `package.json` with a version or a first-party range, `bun.lock`
      - every first-party `requires.api` declaration (only if D1 raises the level)
      - `scripts/compat-baseline/*.txt`, `scripts/budgets.json`, `scripts/retired-names.json`
      - `src/__tests__/public-export-contract.test.ts`, `src/__tests__/packaging.test.ts`
      - `docs/index.md` (banner), `docs/release.md` and `docs/_evidence/phase54-package-map.md` (package truth), `docs/limits.md`, `packages/hosts/host-builder/data/*`
    - References:
      - `.claude/skills/prism-execution/references/release.md`; plan 240 Task 8
  - Test Cases to Write:
    - none new; the standing gates: `release-gate.test.mjs`, `public-export-contract.test.ts`, `packaging.test.ts`, `version-literal-gate.test.mjs`, `install-smoke.test.ts`, `docs.test.ts` (including Task 1's `front_door_package_examples_load`)
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — versions, peer ranges, possibly the API level
    - Docs pages to create/edit:
      - `docs/compatibility.md`: only if D1 changes what it states about the current level
      - generated pages as listed
    - `docs/index.md` update: yes (the current-line banner)
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: Release docs: roadmap, migration note, CHANGELOGs, PRODUCT
  - Acceptance Criteria:
    - Functional:
      - **`roadmap.md`:** the Part 3 version table gains a 0.15.0 row (kernel and hosts; each bundle per D2; knowledge's experimental line; the API level per D1); Phase 20's entry records that Parts A–K shipped in 0.15.0; the header's `Updated:` line names the release.
      - **`docs/migration.md`:** a "0.14.x → 0.15.0" section (D5) covering every behavior change a host must act on: hooks-json trust fields as factory options and re-pinning (plan 241 Task 5); the reference host's `hooks` config; the git preflight refusal; retention and `deleteSession` with `ERR_PRISM_LIFECYCLE_HELD`; the resume claim and `ERR_PRISM_DECISION_STALE`; kernel-assigned call ids (plan 243); every other plan's listed migration items; the API level and peer range if D1 raises them; the new `fast-xml-parser` peer version.
      - **`CHANGELOG.md`:** `## [0.15.0] - <date>` is assembled from `## [Unreleased]` with a short highlights paragraph and an empty `[Unreleased]` above it; each bundle CHANGELOG (`packages/*/CHANGELOG.md`) gets its version section. Entries for work D3 left out stay under `[Unreleased]`.
      - **`PRODUCT.md`, `README.md`, `docs/index.md`:** product statements that 0.15.0 changes are updated, with no plan narrative in kernel pages (`docs.test.ts`); per D6, `PRODUCT.md`'s version line is corrected here.
    - Performance: n/a.
    - Code Quality: Migration examples are runnable snippets; dates are the publish day (Task 9 corrects them if the publish slips).
    - Security: The CHANGELOG's Security section lists every finding reachable from model output alone (plan 241 Task 1's list), without exploit detail beyond the scenario class.
  - Approach:
    - Documentation Reviewed:
      - `roadmap.md:1-10,1598-1620`, the Phase 20 entry; `docs/migration.md:1-50`; `CHANGELOG.md:1-15`; plan 240 Task 9
    - Options Considered:
      - A separate `docs/migrate-to-0.15.md` — rejected: `docs/migration.md` holds the running sections, as at 0.14.0.
    - Chosen Approach:
      - Assemble from what landed.
    - API Notes and Examples:
      ```markdown
      ## 0.14.x → 0.15.0
      ```
    - Files to Create/Edit:
      - `roadmap.md`, `docs/migration.md`, `CHANGELOG.md`, `packages/*/CHANGELOG.md`, `PRODUCT.md`, `README.md`, `docs/index.md`
      - `scripts/budgets.json` (kernel bytes, if the docs edits move them; with a dated reason)
    - References:
      - plan 240 Task 9; plan 225 Task 6
  - Test Cases to Write:
    - none new; `docs.test.ts` (no plan narrative, index links, version literals, Task 1's checks) and `scripts/phase24-truth.test.mjs`
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: docs only
    - Docs pages to create/edit:
      - as listed
    - `docs/index.md` update: yes, where a product sentence changes
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: Paid live check of the release (owner's word, ceiling per D4)
  - Acceptance Criteria:
    - Functional:
      - On the owner's word and within the D4 ceiling: one live smoke per provider wire that plan 245 changed (a turn that forces a 429 or reads `Retry-After` where the vendor allows it, an image-heavy history past 32 images on the Messages wire, a model switch with reasoning on the Anthropic route), and one reference-host coding smoke (`apps/prism-agent` coding worker) that edits a file, runs `git_status`, and loads a pinned workspace hook.
      - Health is watched while the runs go, and a run stops on the first anomaly (`feedback-watch-long-runs`).
      - Each run's result and token spend is recorded; no secret appears in the evidence.
    - Performance: within the D4 ceiling, spend recorded.
    - Code Quality: scratchpad harnesses only; the evidence holds ids, counts and statuses.
    - Security: keys come from `~/.config/prism/live.env` as refs; the evidence is scanned for secrets before it is written.
  - Approach:
    - Documentation Reviewed:
      - `docs/live-testing.md`, `scripts/live-matrix.json`, `src/testing/provider-live-scenarios.ts`; plan 240 Task 10
    - Options Considered:
      - No live check — rejected unless the owner chooses it at D4: plan 245 changes retry and codec behavior that the mock provider cannot exercise against vendor responses.
    - Chosen Approach:
      - A small, targeted live check of what Phase 20 changed on the wire.
    - API Notes and Examples:
      ```bash
      systemd-run --user --unit prism-252-live-check timeout 3600 bun "$SCRATCH/live-check.ts"
      ```
    - Files to Create/Edit:
      - `docs/_evidence/live-matrix-report.json`, `docs/_evidence/live-matrix-report.md` (the standing live report), or `docs/_evidence/release-0.15.0/live-check.json` (tentative — whichever the live matrix writes)
    - References:
      - plan 245; plan 240 Task 10
  - Test Cases to Write:
    - none (live)
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `docs/live-testing.md` only if the matrix gains a row
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: Release preflight on a clean tree
  - Acceptance Criteria:
    - Functional:
      - From a clean `main` (no untracked or modified files), these pass:
        - `bun run sdk:ready` (typecheck, lint, format check, all tests, coverage, `pack:dry-run`, `release:gate`);
        - `bun scripts/release.mjs pack` (one tarball per package the release publishes);
        - `bun run security:threat-suites`;
        - `bun audit --audit-level=moderate` (Task 2's state holds);
        - `bun scripts/sbom.mjs` and `bun scripts/verify-sbom.mjs`.
      - Postgres evidence: `env -u CLAUDECODE bun run test:postgres` on a podman Postgres, or CI's `integration-postgres` job, as at 0.14.0 (the recorder rejects non-TTY local output).
      - Every name to be published has a live trusted publisher.
      - Generated files are current: `host-builder-index`, `package-truth`, `limits-inventory`, `retired-names`.
      - A new subpath any Phase 20 plan added has its `scripts/coverage-thresholds.json` row (plan 240 Task 11's miss).
    - Performance: budgets pass as rebaselined in Task 5.
    - Code Quality: each fix the preflight needs is named in the note.
    - Security: the secret scan over the tarballs passes; `scripts/release-evidence.json` and `scripts/live.env` are never committed.
  - Approach:
    - Documentation Reviewed:
      - `docs/release.md:127-190`; `.github/workflows/release.yml`; plan 240 Task 11 notes
    - Options Considered:
      - n/a
    - Chosen Approach:
      - Run CI's order locally, then let CI repeat it.
    - API Notes and Examples:
      ```bash
      timeout 5400 bun run sdk:ready
      ```
    - Files to Create/Edit:
      - none, except fixes the preflight finds, each noted
    - References:
      - plan 240 Task 11; plan 225 Task 6
  - Test Cases to Write:
    - none (gates)
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: Tag and publish 0.15.0 (owner-gated), then verify
  - Acceptance Criteria:
    - Functional:
      - Owner confirmation before each outward step: the push of `main` to `origin`, each tag, any trusted-publisher renewal, and the `npm-publish` environment approval.
      - Versions are already set (Task 5); they are checked against the registry before tagging.
      - Tags are pushed one at a time, each after the previous `release.yml` run finishes (the 0.13.1 E409 race): first `v0.15.0` (kernel and hosts), then one independent-bundle tag (it publishes every changed independent line, as at 0.14.0), then the record tags for the other lines so each line's next baseline is tagged.
      - `release.yml` publishes the same tarballs under OIDC with provenance; `--resume` is used if a run fails partway.
      - After the publish: `bun run post-publish:smoke` passes; `npm view` shows each name on the expected dist-tag (`latest`, knowledge on `experimental`); the roadmap's version table and `plans/README.md` record the release, and the CHANGELOG dates match the publish day.
    - Performance: n/a.
    - Code Quality: the tag commit carries only versions, CHANGELOG dates and regenerated indexes beyond Task 8's fixes.
    - Security: no token in logs; 2FA and publisher actions are done by the owner.
  - Approach:
    - Documentation Reviewed:
      - `scripts/release.mjs` (`publish`, `--resume`); `.github/workflows/release.yml`; `docs/release.md` ("Owner setup for trusted publishing"); plan 240 Task 12 notes
    - Options Considered:
      - Push all tags together — rejected (the 0.13.1 race).
    - Chosen Approach:
      - One tag at a time, on the owner's word for each.
    - API Notes and Examples:
      ```bash
      git tag v0.15.0 && git push origin v0.15.0   # owner
      timeout 600 bun run post-publish:smoke
      ```
    - Files to Create/Edit:
      - `roadmap.md` (version table), `plans/README.md`, `CHANGELOG.md` and bundle CHANGELOG dates
    - References:
      - plan 240 Task 12; plan 224 Task 10; plan 225 Task 6
  - Test Cases to Write:
    - none (publish); `post-publish:smoke` is the proof
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes (the release)
    - Docs pages to create/edit:
      - `roadmap.md` (version table), `CHANGELOG.md` dates
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `timeout 900 bun run build:core`
- `timeout 900 bun run typecheck`
- `timeout 600 bun run lint && timeout 600 bun run format:check`
- `timeout 900 bun run --filter @arnilo/prism-tools test` (Task 2)
- `timeout 900 bun test --timeout=0 src/__tests__/docs.test.ts`
- `timeout 120 bun audit --audit-level=moderate`
- `timeout 3000 bun run test`
- `timeout 900 bun scripts/release.mjs gate`
- `timeout 5400 bun run sdk:ready` (Task 8), then CI `release.yml` on the tags (Task 9), then `timeout 600 bun run post-publish:smoke`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
