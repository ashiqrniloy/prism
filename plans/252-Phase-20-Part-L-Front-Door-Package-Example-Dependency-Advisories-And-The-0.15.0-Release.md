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

- [x] Task 1: The front-door package example loads on the shipped kernel, enforced by a docs test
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
  - Notes (executed 2026-12-09):
    - Changed: `README.md` and `PRODUCT.md` declare `requires: { api: 2 }`. `PRODUCT.md` now defines `audit` (an `unknown[]`) and `isDangerous(args)` inline. `isDangerous` matches `rm -rf` or `sudo` in a string `args.command`, and the observer pushes each `tool.completed` event. The `docs/packages.md` API-level sentence now states the rule: a package loads where the kernel's supported levels include its `requires.api`, a `0.Y.0` may raise the level, and an unsupported level fails with `kernel_api`. `CHANGELOG.md` `[Unreleased]` has a Fixed entry.
    - Test: `src/__tests__/docs.test.ts` has a new `describe("plan 252 Task 1: front-door package examples")`:
      - `front_door_package_examples_load` finds each block by its heading and writes it under `node_modules/.prism-front-door-*` so `@arnilo/prism` resolves to the workspace. It imports the block and calls `createAgent({ model: "mock/demo", packages: [mockProvider([]), def] })`, then asserts `inspect()` lists `@acme/prism-audit` with status `loaded`. A README copy at `api: 1` must reject with `kernel_api`.
      - `front_door_api_level_matches_kernel` scans fenced code in `README.md`, `PRODUCT.md` and live `docs/*.md` against `SUPPORTED_API_LEVELS` (imported from `src/version.ts`, which is not a root export), and requires at least two hits.
      - Probe confirmed: with `README.md` set back to `api: 1`, both tests fail. After the fix the docs suite passes 71/71. `bun run typecheck` and biome are clean.
    - Budgets: `scripts/budgets.json` was not touched. `scripts/budget-gate.test.mjs` was already red on this tree from uncommitted Phase 20 work: kernel packed +65,244 B, unpacked +195,617 B, fileCount +2, rootExports +14, sourceLines +951, plus per-package export counts and the non-null allowlist. This task adds only +287 B unpacked (PRODUCT +181, packages.md +106, README ±0). Task 5's dated rebaseline covers it.
    - For Task 5: if D1 raises the level to 3, these two tests fail until `README.md`, `PRODUCT.md` and the `docs/*.md` examples (`packages.md`, `testing.md`, `compatibility.md`, `decisions.md`) follow. `docs/compatibility.md:12,80` state "`requires: { api: 2 }`" in prose, which the fenced-code scan does not check; update them with the level.

- [x] Task 2: Dependency advisories: patched `fast-xml-parser`, `cross-spawn` resolved, `security.yml` green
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
      - `packages/tools/package.json`, `bun.lock` (no root `overrides`: the client's `^7.0.5` admits 7.1.2)
      - `packages/tools/README.md`, `packages/tools/work/README.md`, `docs/peer-dependencies.md`
      - `security-artifacts/sbom.spdx.json` (regenerated)
      - `packages/tools/work/src/diagrams/__tests__/xml-validator-cost.test.ts` (created)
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
  - Notes (executed 2026-12-09):
    - Audit before the change (`bun audit --json`), 4 advisories, both packages had a patched release:

      | Package | Installed | Advisory | Severity | Vulnerable | Patched | Path |
      | --- | --- | --- | --- | --- | --- | --- |
      | `cross-spawn` | 7.0.6 | GHSA-ghv9-86vm-4v8m (1250823), Windows batch-file command injection | critical | `>=7.0.0 <7.1.0` | 7.1.0 | `@arnilo/prism-extensions` → `@modelcontextprotocol/client` 2.4.0 (`^7.0.5`) |
      | `cross-spawn` | 7.0.6 | GHSA-m6qr-m48x-3xhh (1251546), Windows argument injection via backslashes | high | `>=7.0.4 <7.1.0` | 7.1.0 | same |
      | `cross-spawn` | 7.0.6 | GHSA-w3gc-668g-rf8f (1251581), Windows command injection, non-plain command | high | `>=7.0.0 <7.1.1` | 7.1.1 | same |
      | `fast-xml-parser` | 5.11.1 | GHSA-7cfw-w2rf-f3jc (1251098), quadratic `XMLValidator` attribute scan | moderate | `<=5.12.0` | 5.12.1 | `@arnilo/prism-tools` (optional peer + dev pin) |
      | `fast-xml-parser` | 5.11.1 | GHSA-474x-hrwr-fgx4 (1246029), quadratic unterminated stop-node scan | low | `<=5.11.2` | 5.12.1 | same |

    - `security.yml` on `main`: the scheduled run of 2026-12-07 (47852881985) **failed** in `supply-chain` on exactly these 4 advisories. The run of 2026-11-30 passed.
    - Changes:
      - **fast-xml-parser:** the exact pin moved from 5.11.1 to 5.12.1 in `packages/tools/package.json` (peer `:113`, dev `:170`). The install lines in `packages/tools/README.md:40`, `packages/tools/work/README.md:138` and `docs/peer-dependencies.md:36,52` now name 5.12.1. The lockfile also moved the transitive packages `fast-xml-builder` 1.3.2, `is-unsafe` 2.0.3 and `strnum` 2.5.1. `validateDrawioXml` still checks the byte cap before `XMLValidator.validate`; `xml.ts` was not changed.
      - **cross-spawn:** `@modelcontextprotocol/client`'s `^7.0.5` already admits a patched version, so `bun update cross-spawn` moved the lockfile to 7.1.2. No `overrides` entry and no client bump were needed, and root `package.json` is unchanged. D7 has nothing to decide, and `security.yml` has no ignores.
      - `security-artifacts/sbom.spdx.json` was regenerated with `bun scripts/sbom.mjs` and passes `verify-sbom.mjs` against `security/license-policy.json`. It now lists 150 packages, `cross-spawn-7.1.2` and `fast-xml-parser-5.12.1`. The diff also takes in earlier lockfile drift.
      - `CHANGELOG.md` and `packages/tools/CHANGELOG.md` `[Unreleased]` each have a Security entry.
    - Test: `packages/tools/work/src/diagrams/__tests__/xml-validator-cost.test.ts`.
      - `drawio_validation_is_bounded_at_the_byte_cap`: the advisory's shape (`<a` + whitespace run + `=>`) at exactly a 4 MiB `caps.maxBytes` is rejected as malformed in about 150 ms. The bound is 3 s.
      - `drawio_byte_cap_rejects_before_validation`: the same input at cap + 1 byte throws `DiagramsCapError`.
      - Proof the shape catches 5.11.1: in a scratch install, 5.11.1 took 4.0 s at 50 KB and 17.3 s at 100 KB (quadratic), so the 4 MiB case would run for hours.
      - On 5.12.1, the default 32 MiB cap validates in 1.4 s. The test uses 4 MiB so the suite stays fast.
    - Checks:
      - `bun audit --audit-level=moderate` exits 0.
      - Diagrams suite: 31 pass, 1 skip.
      - `bun run --filter @arnilo/prism-tools test`: 1499 pass, 51 skip, 1 fail. The failure was `hard_deny_decision_budget`, a timing test that ran while typecheck was running in parallel; alone it passes 22/22.
      - `bun run typecheck`: green. Biome is clean on the changed files.
      - `docs.test.ts` + `live-doc-check.test.mjs`: 75/76. The failure is `docs/live-testing.md credential matrix is in sync`, caused by an uncommitted edit to the `providers/opencode-go` row from other in-flight work, not this task.
    - Finding for Tasks 4/5:
      - `apps/prism-agent/package.json:24` pins `@arnilo/prism-knowledge` to the registry version `0.14.0-experimental.0`, and `bun.lock:565` resolves it from npm. The workspace is at `0.14.0-experimental.1`. That published copy imports `lexicalTerms` from `@arnilo/prism-memory-system/core`, which the in-flight memory work no longer exports.
      - A fresh `bun install` puts the copy in `apps/prism-agent/node_modules`, and `@arnilo/prism-agent` typecheck then fails with TS2305/TS2353 in `prism-knowledge/{rag,wiki}`. CI's clean install hits the same failure once this tree lands.
      - Locally I deleted the copy my install created, so the app resolves the workspace link again.
      - Task 5's bump must move the app's knowledge range to the workspace version (`0.15.0-experimental.0` per D2), or the app must use `workspace:*`. Task 4's green-tree check must run on a clean install.

- [x] Task 3: Release review and owner decisions (read-only)
  - Acceptance Criteria:
    - Functional:
      - Confirm that plans 241–251 are complete (every task ticked, `## Compromises Made` and `## Further Actions` filled and handed to `plans/backlog.md`), and list any Phase 20 finding a plan closed without a fix, with its reason.
      - Measure, on the tree that holds Phase 20:
        - **API surface** against each line's last published tag: the kernel and hosts against `v0.14.3`; `@arnilo/prism-ai@0.14.1`, `@arnilo/prism-extensions@0.14.1`, `@arnilo/prism-tools@0.14.0`, `@arnilo/prism-memory-system@0.14.1`, `@arnilo/prism-knowledge@0.14.0-experimental.1` (`git diff <tag> -- scripts/compat-baseline/`). Classify every removed or changed export as a removal, a rename (name its successor) or a signature change, and attribute it to its plan. Known in advance: plan 241 Task 5 moves `allowCommands`/`env` out of `HooksJsonConfig`; plan 243 changes what `ToolCallContent.id` holds.
        - **`bun scripts/release.mjs gate`** and `bun scripts/release.mjs changed`: classify each failure (peer ranges, compat drift, budgets, tarball deny list) and list which bundles changed since their tags.
        - **Registry state** (`npm view` for the seven names) and each name's trusted-publisher state (`bun scripts/registry-cleanup.mjs --trusted-publishers`), read-only.
        - **In-flight work on the tree** that is not Phase 20: the memory track (plans 219.x, 219.3 and later), and any uncommitted provider work (today `packages/providers/bedrock` and the Anthropic provider listed under `## [Unreleased]`).
          - Pre-assessment of the memory track (2026-12-09, during plan 220.1 Task 12; for Task 3 to confirm on the tree then, not a decision):
            - **Published / unreleased.** `@arnilo/prism-memory-system@0.14.1` (2026-11-26) is the last publish. Its `## [Unreleased]` holds 25 entries from plans 218.4, 219, 219.1, 219.3, 220 and 220.1, all on branch `plan-219-rehearsal`; `main` stops at 218.5 (`55a188fa`). The same branch carries the Phase 20 work (`7614818c`), so 0.15.0 includes the memory code unless it is deliberately taken out, which means untangling one package.
            - **Defaults.**
              - Without host config, only `stm` is on; `ltm`, `rehearsal` and `sleep` stay off.
              - Inside `ltm`, `triggers` defaults off; `sensitization` does nothing while triggers are off; episode `steps` are off.
              - So the unreleased long-term capabilities are inert for users who don't opt in. The README already marks Rehearsal, `ltm`, Sleep and the episode scope experimental.
            - **Ready under D3** (plan complete, gate closed), as experimental:
              - 218.4: WM removal, done.
              - 219 / 219.2: episodes, Rehearsal as the only door into long-term memory, `memory.recall` across tiers; gate M-3 closed, R6 accepted as underpowered.
              - 219.1: retrieval; gate M-T closed.
              - 219.3: lexical speedups, dense leg dropped; done.
            - **Not ready under D3:**
              - Plan 220's capabilities: procedures, skill graduation, triggers, sensitization and priming. Gate M-4 closed without its live run, and gate M-4.1 (plan 220.1 Task 12, running) verifies them with keep/change/remove verdicts.
              - Plan 220.1's fixes, which belong to M-4.1.
              - Sleep: config placeholder only; plan 221 has not started.
            - **Changes to the stable session tier since 0.14.1** (these reach every session-memory user):
              1. WM removal: a `wm` key now fails closed, and 19 exports are gone. Breaking but low-impact, since WM has been off by default since 0.14.0.
              2. The session `recall` tool and its config key are retired for `memory.recall`. Breaking; the owner granted a stability exception on 2026-11-30.
              3. STM writes a code-written `error` record for each failed tool call (plan 220.1 Task 2). This changes what the default compaction records and shows the model, and it landed after the held-out evidence for STM as the default (plan 218.5 Task 8). It has not been re-measured.
            - **Recommendation for D3:**
              - Ship the stable session tier, with items 1 and 2 in D5's migration note.
              - Ship 218.4, 219, 219.1 and 219.3 as experimental, at D2's version.
              - Before release, rerun the Session-Bench STM-only held-out check, so item 3 is measured. If it regresses, put the failure records behind a flag.
              - For plans 220 and 220.1, prefer (a): hold 0.15.0 until gate M-4.1 closes and ship them with its verdicts applied.
              - Alternative (b): ship them as experimental and off by default, with "verification pending" in the changelog. This bends D3 and is the owner's call.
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
  - Notes (executed 2026-12-09, read-only; no file changed but this plan):
    - **Tree.** Branch `plan-219-rehearsal`, 20 commits ahead of `main` (`v0.14.3` + 218.5 Task 8), plus 260 modified and 34 untracked paths. The Phase 20 commit `7614818c` ("plans 241-247 in progress") sits on top of the memory-track commits `6116f6bc`…`36ee0b8e` (plans 219, 219.1, 219.2, 219.3, 220, 220.1), and 220.1 commits follow it (`8f0a7682`…`06d23409`). Plans 248–251 and the rest of 241–247 are uncommitted.
    - **Plans 241–251.** Every task is ticked in all eleven. Bookkeeping is not closed:
      - `## Compromises Made` / `## Further Actions` are still the template text in 242, 243, 244, 248, 249 and 250. 247's Compromises still carries the template line above its entries.
      - `plans/backlog.md` has no handoff entry for 242, 243, 248, 249 or 250 (grep for the plan number).
      - `plans/README.md:400-410` lists 241–244 and 248–251 as `planned`; only 245, 246 and 247 say complete.
      - All of this goes to Task 4.
    - **Findings closed without a fix** (each with where it went):
      - 241 Task 3: a local-path push remote runs `receive-pack` under the remote's own config, which no preflight sees. It was "recorded for plan 242's forge review", but neither plan 242 nor `plans/backlog.md` mentions it. **Dropped; Task 4 adds a backlog entry.**
      - 247: channels and evals open a session handle per turn, trial or scenario and never close it. Handed to plan 263 and an evals backlog entry (high). The A2A first-open and eviction races went to plan 262. The remote client's `settled` does not match `runId` (low).
      - 250 Task 8: Readability and turndown are bounded, not replaced (deep-nesting and flat-page hotspots stay, inside the conversion limits).
      - 251: OOXML libraries are bounded by `zip-bounds`, not patched. The P2 retry after a crash between `markDraft("executed")` and `store.complete` went to plan 265 or 274.
      - 241, 243, 246, 247, 250 and 251 deferred budgets, generated files and baselines to this plan (Task 5).
    - **API surface** (working-tree `scripts/compat-baseline/*.txt` against each line's tag; `release.mjs gate` reports no compat drift, so the baselines match the tree):

      | Line (tag) | Removed | Added | Changed | Classification |
      | --- | --- | --- | --- | --- |
      | kernel (`v0.14.3`) | 0 | 3 | 12 | additive only. Added: provider-kit `toWireToolCallIds` (243), `budgetProviderMedia` and `BudgetProviderMediaOptions` (245 T4). Changed: optional `providerId` on `ToolCallContent`/`ToolCallDeltaContent` (243) and `provider` on `ThinkingContent` (245 T5); optional `request` arg on the `PackageAPI` credential `store`/`delete` (245 T6); `formatUntrustedToolText` accepts `error` (250 T3); `JsonRpcPeerOptions` notification may return a promise (247 T9); `RoutedProviderRoute.auth` gains `"x-api-key"` and `AnthropicMessagesRouteHooks.structuredOutput` (the Anthropic provider); `OpenAIChat*Options.allowFinalUsageWithoutDone` (Bedrock); `STORE_CONFORMANCE_STEPS` gains `"owner-scope"` (246 T1, a new step third-party stores must pass); `ToolEffectStoreConformanceOptions.maxResultBytes` (243 T5) |
      | hosts (`v0.14.3`) | 0 | 3 | 24 | **breaking:** Telegram/Signal `authorize` is now required (248 T1), with the new `CHANNEL_AUTHORIZE_REQUIRED_CODE`/`ChannelAuthorizeRequiredError`. The rest is additive (union members and optional fields): ag-ui `close()` and session limits (247 T2–4), scheduler `failed` + `onError` (247 T5), remote frames, `sessions.close`, per-principal limits and `run.event.omitted` (247 T6–7), `serveMcp` prompts and `onSessionEnd` (247 T8), `maxBufferedFrameBytes` (247 T9), eval thresholds (248 T5) |
      | `prism-ai` (`@0.14.1`) | 0 | 40 | 3 | new `./anthropic` (21) and `./bedrock` (18) subpaths, plus `OPENCODE_GO_RESPONSES_ROUTE`. Changed: openai-codex credential slot/OAuth config (245 T6), `OpenCodeGoRoute` |
      | `prism-extensions` (`@0.14.1`) | 0 | 6 | 19 | **breaking:** `HooksJsonConfig` loses `allowCommands`/`env`, which move to `HooksJsonOptions` (241 T5, plus the new `parseHooksConfig`). `PERSISTENCE_SCHEMA_VERSION` goes 13 → 15 (migrations 014/015, 241 and 246 T2). The rest is additive: audit `pageOffset` (241/244), guardrail scan options (244 T4–5), keyring `lockTimeoutMs` (244 T3), JSONL `corrupt_session_file` (246 T6), Postgres `logger` (246 T5), owner/legal-hold indexes (246 T1–2), approval `promptMaxChars` (244 T7), `toolResultFoldText` metadata |
      | `prism-tools` (`@0.14.0`) | 2 | 35 | 52 | **removals:** browser `classifyHost` (no rename: the kernel's host classifier replaces it, 250 T2) and `DEFAULT_IDLE_RUN_TTL_MS` (renamed `DEFAULT_IDLE_SESSION_TTL_MS`, 250 T5); both rows are in `scripts/retired-names.json`. Additions: coding protected paths, `GitUnsafeConfigError` and E2B config (241 T3, 242), web `HtmlConverter` (250 T8), work zip bounds and `work_exec` options (251) |
      | `prism-memory-system` (`@0.14.1`) | 33 | 88 | 50 | memory track, not Phase 20: WM types and `activeWmItems` (218.4), fabric consolidate/promote and scope steps (219), `./core lexicalTerms`/`tokenizeLexical` (219.1, superseded by `analyzeLexical`/`lexicalFields`). Additions: activation, cues, association, metamemory and recall modes (219.1); episodes and Rehearsal (219); procedures, triggers, skills and priming (220) |
      | `prism-knowledge` (`@0.14.0-experimental.1`) | 0 | 0 | 1 | `IndexSourcesResult.skippedFiles` (246 T8) |

      Plan 243's ids: the kernel mints a call id only when a provider id collides inside the session (or after compaction), and keeps unique ids unchanged (`unique_provider_ids_are_kept_unchanged`). So the kernel contract does not break; the minting is behavior that goes in the migration note.
    - **`bun scripts/release.mjs gate`** (exit 1, `env -u CLAUDECODE`), by class:
      - Ranges: ai, extensions, tools, memory-system and knowledge "changed since v0.14.2 but version is still …" (the version bumps of Task 5).
      - Compat drift: none.
      - Bundle budgets: packed bytes over budget for extensions 612,466, memory-system 602,659, ai 129,562 and tools 656,405; hosts unpacked 4,419,847.
      - Kernel budget: packed +65,604 (1,535,007), unpacked +196,342 (5,044,725), fileCount +2 (379), rootExports +14 (1,671), sourceLines +951 (48,576).
      - Tarball deny list: no failure.
      - `release.mjs changed`: all seven bundles.
    - **Peers.** Every bundle's kernel peer is `^0.14.0` (hosts and tools also `^0.14.0` on extensions; knowledge `^0.14.0` on tools and `^0.14.1` on memory-system). For 0.x, `^0.14.0` excludes 0.15.0, so every bundle must bump with the kernel. `apps/prism-agent/package.json` still pins hosts `^0.14.0` and knowledge `0.14.0-experimental.0` (registry, see Task 2's finding).
    - **Registry** (`npm view`, read-only):
      - Latest versions: kernel and hosts 0.14.3; ai 0.14.1; extensions 0.14.1; tools 0.14.0; memory-system 0.14.1, with a stale `experimental` tag still on 0.13.0-experimental.0; knowledge `latest` 0.14.0-experimental.0 and `experimental` 0.14.0-experimental.1.
      - Every current version carries SLSA provenance, so each name has a working trusted publisher as of its last publish.
      - `registry-cleanup.mjs --trusted-publishers` only prints the setup steps for the 7 names; it cannot read live publisher state, and `npm whoami` is 401 here. Task 8 still needs the owner to confirm each publisher is live.
      - **Two stale `release.yml` runs** sit in `waiting` for the `npm-publish` approval since 2026-11-27: 45890432916 (knowledge 0.14.0-experimental.1) and 45890428578 (memory-system 0.14.1). Both versions are already published. The owner should cancel both before Task 9 so an approval never re-runs them.
    - **In-flight non-Phase 20 work:**
      - The memory track 219–220.1 is committed on the branch. 220.1's Task 12 (paid gate M-4.1) and Task 13 are open.
      - `packages/providers/anthropic` and `bedrock` are committed (18 files each, `e3ddea00`, `7614818c`) and in `prism-ai`'s surface.
      - 220.1's harness work is uncommitted: `scripts/memory-bench/external/frontiermemory/`, including a `__pycache__/*.pyc` that must not be committed, plus `m41-evidence.*` and `docs/_evidence/memory-bench/220.1/…`.
    - **Owner decisions (2026-12-09):**
      - **D1:** keep `KERNEL_API_LEVEL` 2. The kernel has no removal and no narrowed contract. Plan 243's id minting and the `owner-scope` conformance step are documented as behavior in the migration note.
      - **D2:** kernel and hosts 0.15.0 (lockstep). ai, extensions, tools and memory-system 0.15.0. knowledge 0.15.0-experimental.0. Every peer and internal range becomes `^0.15.0`, and the app's knowledge pin moves to the workspace version.
      - **D3:** 0.15.0 carries Phase 20, the whole memory track on the branch (219–220.1, including 220.1's committed fixes; 220.1 Tasks 12–13 continue after the release), and both new providers, `@arnilo/prism-ai/anthropic` and `/bedrock`.
      - **D4:** the recommended live set (one smoke per wire plan 245 changed, plus one reference-host coding smoke), with a **$5 total ceiling**, watched while it runs.
      - **D5:** one "0.14.x → 0.15.0" section in `docs/migration.md`.
      - **D6:** correct `PRODUCT.md`'s version line in Task 6, and drop the item from plan 267.
      - **D7:** nothing to decide. Task 2 cleared every advisory, and `security.yml` has no ignores.
    - **Later tasks amended:**
      - Task 4: consolidate the whole branch, plus the bookkeeping gaps and the dropped 241 item.
      - Task 5: no API-level change; versions per D2.
      - Task 6: migration items per the surface table.
      - Task 7: the $5 ceiling.
      - Task 9: cancel the stale runs first.

- [x] Task 4: Consolidate the release onto `main` and close Phase 20's bookkeeping
  - Acceptance Criteria:
    - Functional:
      - Everything D3 puts in 0.15.0 is committed and merged into `main` (local; no push), with track-grouped commits whose messages name their plans. Per D3 (2026-12-09) that is the whole `plan-219-rehearsal` branch: Phase 20 (241–252), the memory track 219–220.1 (including 220.1's harness files; never `__pycache__/*.pyc`), and the Anthropic and Bedrock providers.
      - No secrets are committed (`scripts/live.env`, `scripts/release-evidence.json`, `.env`); the literal-secret scan over the diff hits test fixtures only.
      - `plans/README.md` marks plans 241–251 complete (`:400-410` still say `planned` for 241–244 and 248–251), and each plan's backlog handoff exists (SKILL.md "Plan end"). Task 3 found `## Compromises Made`/`## Further Actions` unfilled in 242, 243, 244, 248, 249 and 250, the template line left in 247, and no `plans/backlog.md` entry for 242, 243, 248, 249 or 250. Fill each from its task notes.
      - Add a `plans/backlog.md` entry for the dropped 241 Task 3 item (a local-path push remote runs `receive-pack` under the remote's own config, which no preflight sees).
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
  - Notes (executed 2026-12-09):
    - **Scope (owner, 2026-12-09).** A live gate M-4.1 pilot (`prism-m41-pilot3sv`, from another session) was running during this task. The owner chose to commit the 220.1 harness code and leave the pilot's run evidence uncommitted for 220.1 to commit after the run: `docs/_evidence/memory-bench/220.1/{gates,prechecks,runs}/*` and `docs/_evidence/memory-bench/memory-model/M-4.1/manifest-pilot.json`. So `main` is not yet the clean tree Task 8 needs; 220.1 commits those files when its pilot ends.
    - **Commits.** The branch `consolidate/phase-20` was cut from `plan-219-rehearsal` in place (no checkout, so the running pilot's files were never rewritten). It holds these track-grouped commits:
      - `8bfe29c7`: memory 220.1 Task 12 harness, the OpenCode Go `responses` route, and `__pycache__/` in `.gitignore` (the `.pyc` is not committed).
      - Phase 20 by area:
        - `a9458d1a`: hosts, 247–248.
        - `544ec00f`: workflows and router, 249.
        - `363fd802`: web and browser, 250.
        - `4ebee622`: work and OpenAPI, 251.
        - `238a6712`: provider-kit doc, 250.
      - `1f70864b`: this plan's Tasks 1–2.
      - `e04a4b27`: CHANGELOG and the hand-patched generated files.
      - `d45e0e5e`: plans bookkeeping.
    - **Merge.** `bb96adc2` merges it `--no-ff` into `main`; `main` was an ancestor, so the merge tree equals the branch tree. It was written with `git commit-tree` + `update-ref`, and `HEAD` moved to `main` by `symbolic-ref`, again so the working tree never changed. No push, no history rewrite, no stash. The memory commits 219–220.1 and the Anthropic/Bedrock providers were already on `plan-219-rehearsal`, so they arrive with the merge (D3).
    - **Secrets.** `scripts/scan-secrets.mjs` over the 1,633 changed files flagged one fixture: `packages/memory/system/src/session/__tests__/acquisition.test.ts` (`sk-…`, from `8f0a7682`), which CI's tracked-file scan would also reject. The literal is split; the rescan is clean. A regex sweep for other credential shapes hit test fixtures and detector patterns only. `scripts/live.env`, `scripts/release-evidence.json` and `.env` are not in the diff.
    - **Bookkeeping.**
      - `plans/README.md` marks 241–251 complete and 252 in progress.
      - Compromises Made and Further Actions are filled in 242, 243, 244, 248, 249 and 250 from their task notes, and 247's template line is removed.
      - 61 backlog entries were added for those six plans, plus one for the dropped 241 item: a local-path push remote runs `receive-pack` under its own config, reached through the forge push. 241's Further Actions points to that entry.
    - **Green-tree check (clean install, fresh worktree of `main`):**
      - Fixes made here:
        - `dd770ce8`: the app's knowledge dependency is now `workspace:*` (Task 2 finding; a clean install had failed the app typecheck with TS2305/TS2353), plus `biome format` on 16 files.
        - `2b1353ea`: the standing gates:
          - lint: secret shapes (244), two template literals (250), one unused parameter.
          - retired names: `validateState` added to the vocabulary as a live `RunWorkflowOptions` field (249).
          - host surface: `SESSION_CONFLICT_CODE` in a new `phase20` group (248).
          - e2e coverage: the deleted session `settings.test.ts` (219) is dropped, and the count is 91 with `./anthropic` and `./bedrock`.
          - live matrix: the opencode-go `responses` model, and `docs/live-testing.md` regenerated.
          - tooling gate: memory-bench fixture text and the dense-leg cache install exempted by name.
          - dead exports: five memory-track candidates classified `keep`.
        - The last commit: `PRISM_LIVE_OPENCODE_GO_RESPONSES_MODEL` in `scripts/live.env.example`.
      - `bun run typecheck`, `bun run lint` and `bun run format:check` exit 0.
      - `bun run test` has two runs, at load 28 and at load 54–63 (the pilot and another project's test run share the machine). Remaining reds, each with its owner:
        - **Task 5 (regeneration and rebaseline):**
          - performance budget: root tarball, per-package export counts, non-null assertion allowlist.
          - host-builder index tarball budget, and `host_builder_eval_criteria_preregistered` (the lock must be re-registered).
          - `package-truth` generated docs and the phase54 package map.
          - limits inventory, five tests. Besides the `--update`/`--emit-docs` regeneration, Task 5 must class the new rows: `MAX_PRIOR_FAILURE_NOTES`, `STM_FAILURE_LINE_CHARS`, `E2B_STDIN_CHUNK_BYTES` and `MAX_QUOTA_SCAN_CHARS`. It must also resolve three `pending` memory rows (`PROBATION_FALLBACK_MIN_CHARS`, `DEFAULT_EPISODE_CAPACITY`, `DEFAULT_MEMORY_WORKER_OUTPUT_TOKENS`) and the `maxBytes ?? 4096` literal fallback in `packages/tools/web/src/fallback-fixture.ts`.
        - **Load, re-checked:**
          - Wall-clock and p95 tests failed only in the second run at load ~60: prefix-stability `< 500 ms`, guardrail linear scan, native conversion, multi-agent `contextBudget` p95, host-builder offline `< 120 s`, and others.
          - `release-gate` `compat_experimental_changes_never_fail` passes alone (10.6 s).
          - Driver conformance passes alone.
          - The remote conformance stdio leg (2,000 ms timeouts) fails the same way on the pre-merge `main` (`55a188fa`) at this load, so Phase 20 did not cause it (plan 171 records it as intermittent).
        - Task 8 re-runs the whole suite on a quiet, clean tree.

- [x] Task 5: API level, versions, peer ranges, baselines, budgets and generated truth
  - Acceptance Criteria:
    - Functional:
      - Per D1 (2026-12-09, keep level 2): `KERNEL_API_LEVEL` stays 2 and no `requires.api` declaration changes. `SUPPORTED_API_LEVELS` is unchanged, so Task 1's docs tests need no edit.
      - Done in Task 4 (`dd770ce8`): the reference app's `@arnilo/prism-knowledge` dependency is `workspace:*`, like its other first-party dependencies, so `bump` has nothing to change there.
      - Task 4's green-tree reds that belong here (see its note): budgets, the host-builder index and eval lock, package truth, and the limits inventory with the new rows to class and the pending and literal-fallback findings.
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
      # `bump` takes --from/--to for the lockstep pair (it syncs src/version.ts), --package/--type for one bundle.
      timeout 300 bun scripts/release.mjs bump --from 0.14.3 --to 0.15.0
      timeout 300 bun scripts/release.mjs bump --package @arnilo/prism-tools --type minor   # also ai, extensions, memory-system
      timeout 900 bun scripts/release.mjs gate --update-baseline
      ```
      - `bump --type prerelease` on knowledge gives `0.14.0-experimental.2`, not D2's `0.15.0-experimental.0`, and `--ranges caret` would rewrite the `workspace:*` devDependencies too, so the knowledge version and the `^0.14.x` → `^0.15.0` ranges are set by a one-off manifest script (first-party `@arnilo/*` ranges that start `^0.14.` only).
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
  - Notes (executed 2026-12-09, uncommitted; the 220.1 pilot evidence files stay untouched):
    - **API level (D1).** `KERNEL_API_LEVEL` stays 2. No `requires.api` and no `docs/compatibility.md` edit.
    - **Versions (D2).**
      - `bump --from 0.14.3 --to 0.15.0` moved the kernel and hosts and synced `src/version.ts`. `src/index.ts` `version` and the `docs/index.md` banner (`:5,7`) were edited to match.
      - `bump --package … --type minor` moved ai, extensions, tools and memory-system to 0.15.0.
      - Knowledge is `0.15.0-experimental.0`, and every first-party `^0.14.x` range is `^0.15.0`, both set by a one-off manifest script (see API Notes for why `bump` can't). The ranges: every bundle's kernel peer, hosts → extensions (dependency), tools → extensions (peer), knowledge → tools (peer) and → memory-system (dependency, was `^0.14.1`), and the app → hosts. `workspace:*` devDependencies are unchanged.
      - `bun.lock` was refreshed by `bun install --lockfile-only`; its diff is the version and range lines only.
    - **Compat baselines.** `gate --update-baseline` changed one line: `arnilo__prism.txt` `. version const version = "0.14.3"` → `"0.15.0"`. Every other baseline already matched the tree (Task 3's drift check). So the diff against each line's last tag is Task 3's API-surface table, with each row attributed there, plus this version line (plan 252). No `--allow-break`: under D1 the only breaks are the hosts `authorize` requirement, the extensions `HooksJsonConfig` move, the two tools removals and the memory-system removals. The gate does not fail on these because the baselines were regenerated in their own plans. Task 6's migration note must list every one of them.
    - **Retired names.** `--generate` left `scripts/retired-names.json` unchanged (from v0.12.1 and v0.14.3: 3,302 exports, 146 error codes). The sweep has 0 hits and `retired-names.test.mjs` is green.
    - **Freeze literals** (edit tool, set to the new true value):
      - `src/__tests__/packaging.test.ts`: `KERNEL_PEER` is `^0.15.0`, and `peer_ranges_are_wide` admits kernel 0.15.0.
      - `packages/extensions/compaction/src/__tests__/index.test.ts:27` and `packages/knowledge/wiki/src/__tests__/package.test.ts:64`: peer `^0.15.0`.
      - The root-export freeze in `public-export-contract.test.ts` needed no edit: it pins the reviewed table, not a count, and stays green.
    - **Budgets** (`scripts/budgets.json`; each changed ceiling carries a `[2026-12-09] Plan 252 Task 5` reason that names its plans):
      - Kernel ceilings, set exactly to the measured values:
        - packedBytes 1,469,403 → 1,536,619
        - unpackedBytes 4,848,383 → 5,052,476
        - fileCount 377 → 379 (the two `tool-call-ids.ts` files, plan 243)
        - rootExports 1,657 → 1,671
        - sourceLines 47,625 → 48,582
      - Export counts: kernel 1,657 → 1,671, memory-system 1,157 → 1,386, ai 359 → 364, hosts 1,059 → 1,067, extensions 1,554 → 1,591.
      - Bundle baselines (only the metrics that failed their 5% band):
        - extensions: packed 612,464, unpacked 2,410,761
        - memory-system: packed 602,655, unpacked 2,175,346
        - ai: packed 129,643, unpacked 470,813
        - tools: packed 656,397, unpacked 2,574,888
        - hosts: unpacked 4,420,006
      - The gate checks packed before unpacked and stops at the first failure per bundle, so the unpacked failures appeared only on the second gate run.
      - Non-null assertions: total ceiling 2,101 → 2,384 (+283). By source:
        - memory track: +149 (ltm +101, memory/core +42, session +6)
        - browser: +52 (250)
        - src: +28
        - providers: +19 (anthropic and bedrock)
        - coding: +11
        - work: +8
        - workflows: +8
        - web: +5
        - devtools: +2
        - model-router: +1
      - Plan 240 D10 had cut this count to ≤2,261 before 0.14.0. Bringing it back down is left to the owner (Further Actions), not done in this release.
    - **Limits inventory.**
      - `--update` dropped 2 removed rows (`MAX_ARG_SCAN_STRINGS` and `MAX_ARG_STRING_BYTES`, guardrail-packs 244) and refreshed `DEFAULT_DECAY` (it gained `trigger`). It seeded 42 rows; 40 of them pending plus the 3 old pending rows were classed by reading each use site:
        - policy, with real config paths: approval `promptMaxChars`, keyring `lockTimeoutMs`, `ltm.delivery.procedures.maxPerTurn/.budgetTokens`, `ltm.lifecycle.episodeCapacity`, `ltm.triggers.*`, and `stm/rehearsal.outputTokens`
        - format: everything else (`DEFAULT_RECALL_FLOOR` and the skills thresholds are "threshold, not a bound on work"; the rest are prompt, schema, bookkeeping or algorithm shapes, with their reasons), including the four rows Task 4 named
      - Two notes that had only been hand-patched into `docs/limits.md` now live in the inventory's `config` field, so `--emit-docs` keeps them: the `budgetProviderMedia` note on `DEFAULT_MAX_MEDIA_ITEMS_PER_REQUEST` (245 Task 4) and the coding `sandboxLimits.maxCommands` note on `DEFAULT_MAX_COMMANDS` (242). The `DEFAULT_MAX_BUFFERED_FRAME_BYTES` row (247 Task 9) survives.
      - `maxBytes ?? 4096` in `fallback-fixture.ts` (Task 4's note) is a negative fixture inside `scripts/limits-inventory.test.mjs`, not a tree file, so nothing needed fixing.
      - The check reports 0 findings.
    - **Generated files.**
      - `package-truth.mjs --emit-docs` updated `README.md`, `docs/index.md`, `docs/release.md`, `docs/_evidence/phase54-package-map.md` and `scripts/package-truth.json`.
      - `host-builder-index.mjs` regenerated `data/{api,errors,examples}.json` (`prismVersion` 0.15.0).
      - `host-builder-evals/run.mjs --register` re-locked the criteria (`0862496a…`). The `skill` and `indexes` input hashes moved.
    - **Checks.**
      - `bun scripts/release.mjs gate` exits 0. `changed` lists all seven.
      - `bun run typecheck`, `bun run lint` and `bun run format:check` exit 0.
      - Green: packaging (62), compaction, wiki, host-builder index, eval run, phase54 map, experimental bundles, e2e coverage (44), host-builder package tests (78), version-literal gate, budget gate (export counts, non-null, root tarball), retired names, public-export contract, and the docs front-door examples.
      - Load-only reds at load average ~60 (the M-4.1 pilot was running):
        - `compat_experimental_changes_never_fail`: its own 30 s timeout overrides `--timeout=0` and kills the second `tsc` emit, so the error is "declaration emit failed" with empty output. Task 4 saw it pass alone in 10.6 s at load 28.
        - `examples_demos_run_to_completion_and_emit_no_secret`: `examples/host-builder-agent.ts` alone exits 0 in 1.8 s.
        - Root import startup, and the limits scan's 2 s wall-clock bound (3.0 s).
        - Task 8 re-runs all of these on a quiet tree.
    - **For Task 6:**
      - The kernel ceilings sit exactly at today's measure, so the CHANGELOG, migration, README and PRODUCT edits will move kernel packed/unpacked. Re-measure and rebaseline them (the `kernel.*` `$comment`s) in Task 6, then re-run `host-builder-index.mjs` and `run.mjs --register` (docs mentions feed `api.json`).
      - `docs/release.md:276` still says "All eleven provider subpaths ship in `@arnilo/prism-ai` at 0.13.0"; the generated table lists thirteen.

- [x] Task 6: Release docs: roadmap, migration note, CHANGELOGs, PRODUCT
  - Acceptance Criteria:
    - Functional:
      - **`roadmap.md`:** the Part 3 version table gains a 0.15.0 row (kernel and hosts; each bundle per D2; knowledge's experimental line; the API level per D1); Phase 20's entry records that Parts A–K shipped in 0.15.0; the header's `Updated:` line names the release.
      - **`docs/migration.md`:** a "0.14.x → 0.15.0" section (D5; Task 3's surface table lists every item, including the hosts `authorize` requirement, the tools removals with their successors, `PERSISTENCE_SCHEMA_VERSION` 15, the store `owner-scope` conformance step, the memory-system removals, and the new `prism-ai/anthropic` and `/bedrock` subpaths) covering every behavior change a host must act on: hooks-json trust fields as factory options and re-pinning (plan 241 Task 5); the reference host's `hooks` config; the git preflight refusal; retention and `deleteSession` with `ERR_PRISM_LIFECYCLE_HELD` (code `ERR_PRISM_SESSION_HELD` per plan 241 Task 8); the resume claim and `ERR_PRISM_DECISION_STALE`; kernel-assigned call ids (plan 243); every other plan's listed migration items; the API level and peer range if D1 raises them; the new `fast-xml-parser` peer version.
      - **`CHANGELOG.md`:** `## [0.15.0] - <date>` is assembled from `## [Unreleased]` with a short highlights paragraph and an empty `[Unreleased]` above it; each bundle CHANGELOG (`packages/*/CHANGELOG.md`) gets its version section. Entries for work D3 left out stay under `[Unreleased]`.
      - **`PRODUCT.md`, `README.md`, `docs/index.md`:** product statements that 0.15.0 changes are updated, with no plan narrative in kernel pages (`docs.test.ts`); per D6, `PRODUCT.md`'s version line is corrected here.
      - (Added by Task 5) `docs/release.md:276` "All eleven provider subpaths ship in `@arnilo/prism-ai` at 0.13.0" is corrected (thirteen at 0.15.0, with anthropic and bedrock).
      - (Added by Task 5) Task 5 set the kernel ceilings exactly at the pre-docs measure. After this task's docs edits, re-measure and rebaseline `kernel.packedBytes`/`unpackedBytes` (and any bundle whose CHANGELOG pushes it past its band), re-run `bun scripts/host-builder-index.mjs` and `bun scripts/host-builder-evals/run.mjs --register`, and confirm `bun scripts/release.mjs gate` still exits 0.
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
      - `roadmap.md`, `docs/migration.md`, `CHANGELOG.md`, `packages/*/CHANGELOG.md`, `PRODUCT.md`, `README.md`, `docs/index.md`, `docs/release.md`, `plans/267-…md` (D6)
      - `scripts/budgets.json` (kernel bytes, if the docs edits move them; with a dated reason)
      - `packages/hosts/host-builder/data/*`, `scripts/host-builder-evals/criteria.lock.json`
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
  - Notes (executed 2026-12-09, uncommitted; the 220.1 pilot evidence files stay untouched):
    - **`roadmap.md`:** updated the header `Updated:` line to name **2026-12-09 (release 0.15.0)** and the D1–D3 scope; updated the Part 3 `Native packages` row (0.15.0 keeps level 2) and `@arnilo/prism-ai` row (13 vendor subpaths, adding `anthropic` and `bedrock`); added the `0.15.0 (plan 252, 2026-12-09)` row covering all seven manifests; recorded under Phase 20 **Done** that Parts A–K (plans 241–251) are complete and ship in 0.15.0.
    - **`docs/migration.md`:** consolidated the four `0.14.x → 0.15.0: …` blocks and `0.14.x → next memory release` into one `## 0.14.x → 0.15.0` section covering every Task 3 surface-table item and plan 241–251 / memory-track migration item: versions, `^0.15.0` peers, kernel API level 2, `fast-xml-parser@5.12.1`, new `@arnilo/prism-ai/{anthropic,bedrock}` subpaths; kernel resume-once (`run_checkpoint` claim, `ERR_PRISM_DECISION_STALE`), session-unique call ids (`providerId`, `toWireToolCallIds`), once-per-id `session.opened`/`session.closed`, wrapped errored untrusted results, `STORE_CONFORMANCE_STEPS` `owner-scope`, provider retry/media/reasoning; `hooks-json` factory options (`allowCommands`/`env`, `parseHooksConfig`, `hookCommandHash` with `{ cwd }`, reference host `hooks` config); SQLite/Postgres schema v15 (`014_legal_hold_resource_index`, `015_session_owner_columns`, rollback helpers, `ERR_PRISM_SESSION_HELD`, scoped `applyRetention`, Postgres wake keys, JSONL torn-tail recovery); host libraries (`connectTelegram`/`connectSignal` required `authorize` + `ChannelAuthorizeRequiredError`, Telegram `webhookSecret`, `serveMcp({ http })` required `authorize`/loopback `Host`/`prompts`, default principal scoping in `remote`/`a2a`, `assertEvaluationThreshold` incomplete-run failure); policy/workflows/router (`approval`, `guardrail-packs`, `governance` `pageOffset`, `workflows` single-visit resume and auto-checkpoint, `model-router`); tools (`coding` prefix normalization, git preflight `GitUnsafeConfigError`, protected paths, `edit` binary/UTF-8/EOL, `git_commit` identity, container sandboxes; `browser` `classifyHost` removal, `BrowserOwner` session-keyed renames including `DEFAULT_IDLE_SESSION_TTL_MS`, `routeWebSocket`, `directEgress`; `web` off-thread HTML limits; `work` write-tool services, `work_exec`, OOXML bounds; `openapi` dot-segment rejection); and `@arnilo/prism-memory-system` (WM removal, `recall` → `memory.recall`, Rehearsal/consolidation retirement, `/core` `analyzeLexical`/retrieval/priming). Includes runnable snippets for `hooksJson`, `connectTelegram`, `serveMcp`, and `toolsBrowser`.
    - **CHANGELOGs:**
      - Root `CHANGELOG.md`: cut `## [0.15.0] - 2026-12-09` above `## [0.14.3]` with an empty `## [Unreleased]` at the top, a highlights paragraph linking `[migration guide](docs/migration.md#014x--0150)`, and a `### Security` section listing every model-reachable finding class from plan 241 Task 1 (coding root containment, git config execution, `allow_once` approval reuse, workspace hooks authorization) plus the subsequent Phase 20 model-reachable hardening and patched advisories, without exploit detail beyond the scenario class. All `[Unreleased]` items belonged to D3's 0.15.0 scope and moved into `0.15.0`.
      - Bundle CHANGELOGs cut with `2026-12-09` and empty `[Unreleased]` above: `packages/providers/CHANGELOG.md` (`0.15.0`), `packages/hosts/CHANGELOG.md` (`0.15.0`, including regenerated `./host-builder` indexes), `packages/memory/CHANGELOG.md` (`0.15.0`), `packages/extensions/CHANGELOG.md` (`0.15.0`), `packages/tools/CHANGELOG.md` (`0.15.0`), and `packages/knowledge/CHANGELOG.md` (`0.15.0-experimental.0`).
    - **`PRODUCT.md`, `README.md`, `docs/index.md`, `docs/release.md`, and plan 267 (D6):**
      - `PRODUCT.md`: corrected line 3 from `0.13.0` to `0.15.0` (D6), added `anthropic` and `bedrock` to the provider list and `keyring`/`advisor` to the extensions table, and updated the memory paragraph from the retired fabric promotion pass to Rehearsal.
      - `plans/267-…md`: dropped the `PRODUCT.md` version-line item from Task 9 per D6 (and noted the reference host's knowledge pin moved to `workspace:*` in plan 252 Task 4).
      - `docs/release.md:276`: updated "All eleven provider subpaths ship in `@arnilo/prism-ai` at 0.13.0" to thirteen at 0.15.0 (eleven at 0.13.0 plus Anthropic and Bedrock at 0.15.0).
      - `README.md` and `docs/index.md`: verified already current from Tasks 1 and 5 (no stale statements).
    - **Regeneration and budgets:**
      - `bun scripts/host-builder-index.mjs` regenerated `packages/hosts/host-builder/data/{api,errors,examples}.json` (`prismVersion: 0.15.0`, 7 packages, 575 errors, 120 examples, 134 files); `bun scripts/host-builder-evals/run.mjs --register` confirmed lock `0862496ab7824552…`.
      - `scripts/budgets.json`: rebaselined kernel shipped-docs ceilings with `[2026-12-09] Plan 252 Task 6` comments: `kernel.packedBytes` 1,536,619 → 1,543,438 (+6,819), `kernel.unpackedBytes` 5,052,476 → 5,068,899 (+16,423). No bundle CHANGELOG exceeded its band.
    - **Checks (all green):**
      - `env -u CLAUDECODE bun scripts/release.mjs gate` → exit 0 (`packages: 7`, `updated: false`).
      - `bun test --timeout=0 src/__tests__/docs.test.ts scripts/phase24-truth.test.mjs scripts/version-literal-gate.test.mjs scripts/truth-current.test.mjs scripts/retired-names.test.mjs` → 107 pass, 0 fail.
      - `bun test --timeout=0 scripts/budget-gate.test.mjs scripts/host-builder-index.test.mjs scripts/host-builder-evals/run.test.mjs` → 45 pass, 0 fail.
      - `bun run lint`, `bun run format:check`, and `bun run typecheck` → all exit 0.
    - **For Task 9:** if the publish slips past `2026-12-09`, update the date in `roadmap.md`, `CHANGELOG.md`, and `packages/*/CHANGELOG.md`.

- [x] Task 7: Paid live check of the release (owner's word, ceiling per D4)
  - Acceptance Criteria:
    - Functional:
      - On the owner's word and within the D4 ceiling ($5 total, owner 2026-12-09): one live smoke per provider wire that plan 245 changed (a turn that forces a 429 or reads `Retry-After` where the vendor allows it, an image-heavy history past 32 images on the Messages wire, a model switch with reasoning on the Anthropic route), and one reference-host coding smoke (`apps/prism-agent` coding worker) that edits a file, runs `git_status`, and loads a pinned workspace hook.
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
      - `docs/_evidence/release-0.15.0/live-check.json`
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
  - Notes (executed 2026-12-09, on the owner's word, D4 ceiling $5.00; uncommitted, leaving 220.1 pilot evidence files untouched):
    - **Pre-flight:** `bun scripts/live-preflight.mjs --suite providers/anthropic --suite providers/opencode-go --suite providers/hyper --suite providers/ollama-cloud --suite providers/openrouter --suite providers/commandcode --probe` passed (`~/.config/prism/live.env` mode `0600`, outside repo, 6 keys checked not committed, all catalog probes passed). Keys were passed exclusively as `env:` refs.
    - **Account observations (stopped on first anomaly per `feedback-watch-long-runs`):**
      - Hyper (`deepseek-v4.1-flash-1017-economy`) and Ollama Cloud (`gemma4:31b`) returned HTTP `402` (no credits on those accounts) on live generation attempts after passing the injected attempt-1 429 retry wait.
      - Command Code (`minimax/minimax-m3.1-flash`) returned a real live vendor HTTP `429` (`You've reached your weekly usage limit for your plan`, resetting `2026-12-09T20:46:35Z`); plan 245 Task 3's classifier classed it `failureClass: "quota"` and stopped with zero retries (`attempts: 1`). That live vendor 429 is recorded as leg 1c.
      - OpenRouter's `recursive/flint-v1.0:free` retired in the live catalog in favor of `recursive/flint-v1.1:free`; the harness pinned `recursive/flint-v1.1:free` explicitly (never `openrouter/free` or `openrouter/auto`).
      - On `claude-haiku-5-5` with adaptive thinking, `thinkingLevel: "low"` on a trivial `+ 10` prompt skipped thinking once; raising Turn 2 to `thinkingLevel: "medium"` on a two-step arithmetic prompt engaged signed thinking consistently.
    - **Live check results (`docs/_evidence/release-0.15.0/live-check.json`, 6/6 legs passed in 20 s):**

      | Leg | Models | Duration | Tokens (in/out) | Est. USD | Verified |
      | --- | --- | --- | --- | --- | --- |
      | `wire-retry-after-openrouter` | `openrouter/recursive/flint-v1.1:free` | 4,004 ms | 10 / 21 | $0.00000 | Attempt 1 injected HTTP 429 (`retry-after: 2`, Azure-style bare `"quota"` URL) → `providerHttpError` set `retryAfterMs: 2000`, `failureClass: "rate_limited"`, waited 2,006 ms → Attempt 2 live OpenRouter HTTP 200 (`PONG`) |
      | `wire-retry-after-anthropic` | `anthropic/claude-haiku-5-5` | 2,918 ms | 19 / 5 | $0.00000 | Attempt 1 injected HTTP 429 (`retry-after: 2`, Gemini-style `"RESOURCE_EXHAUSTED (e.g. check quota)"`) → `retryAfterMs: 2000`, `failureClass: "rate_limited"`, waited 2,005 ms → Attempt 2 live Anthropic HTTP 200 (`PONG`) + live `anthropic-ratelimit-*` headers |
      | `wire-real-429-quota-commandcode` | `commandcode/minimax/minimax-m3.1-flash` | 469 ms | 11 / 0 | $0.00000 | Real vendor HTTP 429 weekly usage limit → `failureClass: "quota"`, `attemptCount: 1` (zero wasted retries) |
      | `wire-media-budget-anthropic` | `anthropic/claude-haiku-5-5` | 970 ms | 730 / 5 | $0.00001 | 34-image session history (33 red + 1 blue 64×64 PNG) → outbound `/v1/messages` carried 26 `image` blocks + 8 `[image omitted: older than this request's media budget]` notes → live HTTP 200 identified `blue`; stored branch retained all 34 images |
      | `wire-thinking-switch-anthropic` | `openrouter/recursive/flint-v1.1:free` → `anthropic/claude-haiku-5-5` | 6,695 ms | 265 / 110 | $0.00006 | Turn 1 on OpenRouter produced 1 `thinking` block with signature/data stamped `provider: "openrouter"` (`408`); Turn 2 switched to Anthropic Messages (`thinkingLevel: "medium"`): outbound body carried 0 foreign thinking/redacted blocks and 0 empty assistant text blocks, live HTTP 200 returned `1275` + Anthropic thinking stamped `provider: "anthropic"`; Turn 3 follow-up on Anthropic replayed its own 1 signed `thinking` block while keeping OpenRouter's omitted, live HTTP 200 (`1200`) |
      | `reference-host-coding-smoke` | `anthropic/claude-haiku-5-5` | 4,075 ms | 23,079 / 189 | $0.00101 | `apps/prism-agent` `createCodingWorker`: unpinned `.prism/hooks.json` failed closed (`HostStartError`); unsafe `.git/config` (`core.fsmonitor`) failed closed at `@arnilo/prism-tools/coding` setup (`git was not run`); with `hookCommandHash` pin in `HostConfig.hooks.allowCommands`, `SessionStart` hook executed, model ran `read` → `edit` → `git_status` (all `finished`, 0 errors), and `greeting.txt` updated to `hello 0.15.0` |

    - **Spend:** clean passing run used **24,444 tokens** (`24,114` input incl. `17,855` cache read / `5,940` cache write, `330` output), estimated **$0.00109** (~$0.0013 including the earlier aborted setup attempts) — well within the **$5.00** D4 ceiling.
    - **Security & gates:**
      - `assertNoSecretLeak` over all 14 loaded secret env vars passed before writing `docs/_evidence/release-0.15.0/live-check.json`; `bun scripts/scan-secrets.mjs docs/_evidence/release-0.15.0/live-check.json` reported `{"files":1,"findings":0}`.
      - `bun run format:check`, `bun run lint`, `bun test --timeout=0 src/__tests__/docs.test.ts` (71/71), and `env -u CLAUDECODE bun scripts/release.mjs gate` (`packages: 7`, `updated: false`) all exit 0.
    - **Note for Task 8:** `docs/_evidence/release-0.15.0/live-check.json` is an untracked file in the working tree alongside Tasks 5–6's uncommitted release edits; commit the Task 5–7 release-prep changes before Task 8's clean-tree `sdk:ready` run.
    - **Follow-up (non-blocking):** `scripts/live-matrix.json` still pins `PRISM_LIVE_OPENROUTER_MODEL` default to `recursive/flint-v1.0:free`, which OpenRouter has replaced with `recursive/flint-v1.1:free`.

- [x] Task 8: Release preflight on a clean tree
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
      - `scripts/coverage-thresholds.json` (new `@arnilo/prism-ai/anthropic` and `@arnilo/prism-ai/bedrock` rows), `packages/memory/system/src/session/__tests__/acquisition.test.ts` (hermetic `ltm.scopes.project.root`), `security-artifacts/sbom.spdx.json` (refreshed for 0.15.0)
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
  - Notes (executed 2026-12-09):
    - **Clean tree & commits.** Tasks 5–7's uncommitted release-prep changes plus the new coverage rows landed on `main` (`821bc7e4`), followed by the `acquisition.test.ts` fix (`378f2fbf`) and the 0.15.0 SBOM refresh. Because `prism-m41-pilot3sv.service` was still writing uncommitted 220.1 pilot evidence files into the primary checkout, those files stayed untouched (per Task 4's owner scope), and the entire preflight ran in a fresh detached `git worktree` of `main` with `bun ci` (0 modified/untracked files before and after, then removed).
    - **Fixes found by preflight:**
      - `scripts/coverage-thresholds.json`: added missing rows for the two D3 provider subpaths, each measured identically across two back-to-back runs with the standard 3pp margin: `packages/providers/anthropic` (`96.24` lines; measured `99.24` lines / `94.44` functions) and `packages/providers/bedrock` (`96.70` lines; measured `99.70` lines / `94.44` functions), with a dated note.
      - `packages/memory/system/src/session/__tests__/acquisition.test.ts:302`: `acquisitionAgent` configured `ltm: { tools: { root } }` without `scopes: { project: { root } }`, so `createLtmRehearsalPort`'s `loadDerivableSources` defaulted to `process.cwd()`. Under `bun run test` (`cwd = packages/memory`, 68-term README) it passed, but under `bun run test:coverage` (`cwd = packages/memory/system`, 1,162-term README) Rehearsal refused the synthetic trigger/procedure notes as `derivable` (3/10 failures). Scoping `ltm.scopes.project.root` to the temp dir fixed it (10/10 pass from both cwds).
      - `security-artifacts/sbom.spdx.json`: refreshed from Task 2's 0.14.3 snapshot to 0.15.0 (149 packages, 8 licenses; passes `verify-sbom.mjs` and `scan-secrets.mjs`).
    - **`sdk:ready` & threat suites (clean worktree of `main`, `env -u CLAUDECODE`):**
      - `bun run typecheck`: exit 0 (20 s).
      - `bun run lint`: exit 0 (7 s).
      - `bun run format:check`: exit 0 (3 s, 2,813 files).
      - `bun run test`: all 9 stages ran (`build`, `performance budget` 20/20, `root suites`, `build race`, `examples execution`, `branch coverage` green; 12 load-sensitive failures during parallel execution under host load/cpu 2.28 + 1 transient `/tmp/.git` in `scope-identity.test.ts`). Re-running all 12 sequentially (`benchmark-multi-agent`, `hard-deny`, `dead-export-verify`, `host-builder-evals` 115 s, `a2a-connect`, `guardrail-detectors`, `guardrail-linear`, `remote-conformance` 9 s, `driver-backpressure`, `scope-identity`, `triggers`, `zip-bounds`) passed **12/12** (`rc=0`).
      - `bun run test:coverage`: exit 0 (593 s) after the `acquisition.test.ts` fix — core `93.49%` lines / `94.39%` functions (gate `>=91.48` / `>=92.21`), all 53 workspace suites passing (including `@arnilo/prism-ai/anthropic` `99.24%` and `@arnilo/prism-ai/bedrock` `99.70%`), `scripts/phase23-coverage.test.mjs` 16/16, `scripts/phase23-skip-manifest.test.mjs` 9/9.
      - `bun run pack:dry-run`: exit 0.
      - `bun run release:gate` (using fresh local Postgres evidence for `378f2fbf`): all 10 steps exited 0 — `release-skip-manifest` (`79 surfaces, blocked=false`), `host-builder-index --check` (fresh, `prismVersion: 0.15.0`, 7 packages, 575 errors, 120 examples), `check-client-neutrality`, `@arnilo/prism-agent test`, `@arnilo/prism-hosts test` (1,080 pass / 2 skip / 0 fail, including `remote_conformance_passes_on_stdio` and `prism_api` `< 50 ms`), `examples/adapters/conformance.ts`, 23/23 constraint/kit/neutrality tests, `package-skills-conformance`, `install-idempotence` 2/2, and `scripts/release.mjs gate` (`packages: 7, updated: false`).
      - `bun run security:threat-suites`: 52/52 pass across 9 files (`rc=0`).
    - **Pack, audit, SBOM, secret scan & generated files:**
      - `bun scripts/release.mjs pack`: 7 tarballs (`arnilo-prism-0.15.0.tgz`, `arnilo-prism-hosts-0.15.0.tgz`, `arnilo-prism-ai-0.15.0.tgz`, `arnilo-prism-extensions-0.15.0.tgz`, `arnilo-prism-tools-0.15.0.tgz`, `arnilo-prism-memory-system-0.15.0.tgz`, `arnilo-prism-knowledge-0.15.0-experimental.0.tgz`), total `4,667,525` bytes (`<= 134,217,728`).
      - `bun scripts/scan-secrets.mjs`: 0 findings across all tracked source files (`git ls-files`) and 0 findings across all 1,596 unpacked tarball files. Neither `scripts/release-evidence.json`, `scripts/postgres-evidence.json`, nor `scripts/live.env` is tracked.
      - `bun audit --audit-level=moderate`: 0 vulnerabilities across 165 packages.
      - `bun scripts/sbom.mjs` + `bun scripts/verify-sbom.mjs`: `{"packages":149,"licenses":8}`, policy check passed.
      - Generated-file checks: `host-builder-index --check` fresh, `scripts/truth-current.test.mjs` 10/10, `limits-inventory --check` 0 findings, `retired-names.mjs` 0 hits in 2,266 files.
    - **Postgres & migration rollback drill:**
      - On a throwaway podman `pgvector/pgvector:pg16` container (`127.0.0.1:55439`, removed on exit): `env -u CLAUDECODE bun run test:postgres` passed **91/91** and wrote `scripts/postgres-evidence.json` for `378f2fbf`.
      - `bun scripts/drill-migration-rollback.mjs --self-test` and `--url` (live rollback/restore of `015_session_owner_columns`) passed (`ok: true`, 803 ms).
    - **Registry & trusted publishers (for Task 9):**
      - Read-only `npm view` confirmed all 7 names exist on npm at their pre-0.15.0 versions (`prism` / `hosts` `0.14.3`, `ai` / `extensions` / `memory-system` `0.14.1`, `tools` `0.14.0`, `knowledge` `0.14.0-experimental.1` on `experimental`), and none of the 0.15.0 target versions exist yet.
      - Live trusted-publisher status cannot be read without npm auth (Task 3); owner confirmation of all 7 trusted publishers and cancellation of the two stale waiting `release.yml` runs (`45890432916`, `45890428578`) remain the Task 9 entry gate before pushing `main` or tagging.

- [x] Task 9: Tag and publish 0.15.0 (owner-gated), then verify
  - Acceptance Criteria:
    - Functional:
      - Before any tag: the owner cancels the two stale `release.yml` runs waiting since 2026-11-27 (45890432916 knowledge 0.14.0-experimental.1, 45890428578 memory-system 0.14.1; both versions are already published). The owner may also drop memory-system's stale `experimental` dist-tag (0.13.0-experimental.0).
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
  - Notes (executed 2026-12-09 / 2026-12-10, each outward step confirmed by the owner):
    - **Pre-tag cleanup:** Cancelled the two stale waiting `release.yml` runs from 2026-11-26 (`45890432916` `@arnilo/prism-knowledge@0.14.0-experimental.1`, `45890428578` `@arnilo/prism-memory-system@0.14.1`). Owner confirmed all 7 npm trusted publishers live. Verified none of the 0.15.0 target versions existed on npm.
    - **`v0.15.0` (lockstep: `@arnilo/prism@0.15.0` and `@arnilo/prism-hosts@0.15.0`):**
      - First push (`f90a80bd`, run `48312764515`): `postgres-integration`, `office-validation`, `security / supply-chain`, and `security / codeql` passed; `verify` failed in parallel `workspace suites` on three timing-ceiling suites (`guardrail-packs/src/__tests__/linear-time.test.ts`, `detectors.test.ts`, `work/src/documents/__tests__/zip-bounds.test.ts`). Moved all three to `SERIAL_LEAF_FILES` in `scripts/run-all-tests.mjs` (`35d90b92`, 21/21 pass from root, `run-all-tests.test.mjs` 19/19), pushed `main`, and re-pointed `v0.15.0` before any publish.
      - Second run (`35d90b92`, run `48320883217`): all 5 gate jobs passed. After owner `npm-publish` approval, `@arnilo/prism@0.15.0` published with provenance (Sigstore `4315893877`, 2026-12-09 UTC), while `@arnilo/prism-hosts@0.15.0` hit a transient Sigstore/Rekor 409 (`TLOG_CREATE_ENTRY_ERROR`). Re-ran only the failed `publish` job (`--resume`) on owner confirmation; after `npm-publish` approval, `@arnilo/prism-hosts@0.15.0` published cleanly with provenance (2026-12-09 UTC).
    - **`@arnilo/prism-extensions@0.15.0` (publishes all 5 changed independent/experimental lines):**
      - First run (`35d90b92`, run `48398984762`): attempts 1 and 4 uncovered a real SQLite concurrent first-open race in `concurrent_first_open_does_not_lock` (`SQLITE_SCHEMA: vtable constructor failed: prism_session_search_fts` at `persistence.ts:219`) — `createSqliteCheckpointStore` and `createSqliteLeaseStore` ran `CREATE TABLE/INDEX IF NOT EXISTS` outside `applySqliteMigrations`'s `BEGIN IMMEDIATE`, bumping SQLite's schema cookie while concurrent openers connected FTS5. Fixed in `407d4d08` (created auxiliary tables inside `applySqliteMigrations`'s `BEGIN IMMEDIATE`, skipped DDL when present, added `reopen_does_not_bump_schema_version`; 40/40 staggered concurrent-open rounds / 160 opens with 0 errors, `store-sqlite` 69/69, `budget-gate.test.mjs` 20/20, `@arnilo/prism-extensions` export ceiling preserved at 1,591). Attempts 2–3 also surfaced CI flakes (`examples/build-workflow.ts` parallel `git worktree add` race, `tool-argument-validation` 78 ms, `call-timeout` timer contention), logged in Further Actions.
      - Second run (`407d4d08`, run `48479530043`): `store-sqlite` passed 100%, while `supply-chain` caught three new `css-what` moderate advisories published on 2026-12-10 (`GHSA-4x64-245j-54h4`, `GHSA-2xp8-p559-r942`, `GHSA-9j36-46c5-8qff`, patched in `8.1.0`), and `verify` flaked on `triggers.test.ts` in parallel `workspace suites`. Bumped `css-what` `8.0.0 → 8.1.0` (`bun.lock`, regenerated `security-artifacts/sbom.spdx.json`, `bun audit --audit-level=moderate` 0 vulnerabilities) and moved `triggers.test.ts` to `SERIAL_LEAF_FILES` in `8c144ea0`.
      - Third run (`8c144ea0`, run `48491208899`; `main` run `48491200371` also 100% green): all 5 gate jobs passed. After owner `npm-publish` approval, all 5 bundles published with provenance (2026-12-10 UTC):
        - `@arnilo/prism-extensions@0.15.0` (Sigstore `4326148943`)
        - `@arnilo/prism-ai@0.15.0` (Sigstore `4326150568`)
        - `@arnilo/prism-tools@0.15.0` (Sigstore `4326154336`)
        - `@arnilo/prism-memory-system@0.15.0` (Sigstore `4326154828`)
        - `@arnilo/prism-knowledge@0.15.0-experimental.0` (Sigstore `4326158833`)
    - **Record tags:** Pushed `@arnilo/prism-ai@0.15.0`, `@arnilo/prism-tools@0.15.0`, `@arnilo/prism-memory-system@0.15.0`, and `@arnilo/prism-knowledge@0.15.0-experimental.0` at `8c144ea0` so each line's next baseline is tagged, and cancelled their redundant no-op CI runs (`48494215267`, `48494224787`, `48494233153`, `48494242604`).
    - **Post-publish verification:**
      - `bun run post-publish:smoke`: **PASS (registry @0.15.0)** (confirmed `@arnilo/prism@0.15.0`, `@arnilo/prism-memory-system@0.15.0`, `@arnilo/prism-knowledge@0.15.0-experimental.0`, `@arnilo/prism-extensions@0.15.0`, `@arnilo/prism-tools@0.15.0`, and `fast-xml-parser@5.12.1`).
      - `npm view` dist-tags verified for all 7 packages: `prism`, `prism-hosts`, `prism-ai`, `prism-extensions`, `prism-tools`, and `prism-memory-system` on `latest: "0.15.0"`; `prism-knowledge` on `experimental: "0.15.0-experimental.0"` (`latest` remains `0.14.0-experimental.0`; `prism-memory-system` retains `experimental: "0.13.0-experimental.0"`).
      - Updated `roadmap.md` (0.15.0 row marked published `2026-12-09/10`, Phase 20 Done), `plans/README.md` (plan 252 complete), and `plans/backlog.md`. Root `CHANGELOG.md` and `packages/hosts/CHANGELOG.md` match `v0.15.0`'s `2026-12-09` UTC publish date; `packages/providers/CHANGELOG.md` was left untouched because a parallel 220.1 session holds uncommitted edits there.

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

- **Non-null assertion ceiling rebaselined upward (Task 5, owner call, P3):** `scripts/budgets.json` total ceiling moved from 2,101 to 2,384 (+283, mostly memory track +149 and browser +52) instead of reducing back to plan 240 D10's ≤2,261 before cutting 0.15.0.
- **Plan 220.1 gate M-4.1 pilot continues after 0.15.0 (Task 3 D3, P2):** Per owner D3, the memory track through plan 220.1's committed fixes shipped in `@arnilo/prism-memory-system@0.15.0` with all long-term capabilities (`ltm`, `rehearsal`, `triggers`, `procedures`, `skills`, `priming`, `sleep`) off by default while gate M-4.1 completes.
- **Stale npm dist-tags left untouched (Task 9, P4):** `@arnilo/prism-memory-system` still carries its old `experimental: "0.13.0-experimental.0"` dist-tag alongside `latest: "0.15.0"`, and `@arnilo/prism-knowledge` keeps `latest: "0.14.0-experimental.0"` alongside `experimental: "0.15.0-experimental.0"`. Both require owner npm 2FA `npm dist-tag` commands.
- **Independent bundle CHANGELOG header dates kept at `2026-12-09` (Task 9, P4):** `v0.15.0` (`@arnilo/prism` and `@arnilo/prism-hosts`) published on `2026-12-09` UTC while the 5 independent bundles finished publishing on `2026-12-10` UTC after the `store-sqlite` FTS5 race fix and overnight `css-what` advisory patch; bundle CHANGELOG headers still read `2026-12-09` (`roadmap.md` records `2026-12-09/10`).

Recorded in `plans/backlog.md`.

## Further Actions

- **P3 — Non-null assertion reduction pass:** Bring the repository non-null assertion count back down from 2,384 toward plan 240 D10's ≤2,261, starting with the biggest growth areas (`packages/memory/system/src/ltm`, `packages/memory/core`, and `packages/tools/browser`).
- **P3 — Refresh `PRISM_LIVE_OPENROUTER_MODEL` default in `scripts/live-matrix.json`:** OpenRouter retired `recursive/flint-v1.0:free` in favor of `recursive/flint-v1.1:free` (Task 7 finding).
- **P3 — Harden CI test flakes surfaced during 0.15.0 release runs:**
  - `examples/build-workflow.ts` hit a transient parallel `git worktree add` race (`.git/worktrees/*/commondir: No such file or directory`) under `root suites`.
  - `packages/extensions/delegate` (`text_is_flushed_at_most_once_per_window`), `src/__tests__/tool-argument-validation.test.ts` (`validates a large argument object quickly`, 78 ms under `--parallel=4`), and `packages/extensions/mcp/src/__tests__/call-timeout.test.ts` (`progress_extends_a_call_up_to_max_call_time`, timer contention) flaked once each on GitHub Actions `ubuntu-latest`.
- **P4 — Clean up stale npm dist-tags (owner action):** Drop `@arnilo/prism-memory-system`'s stale `experimental` dist-tag (`npm dist-tag rm @arnilo/prism-memory-system experimental`).

Recorded in `plans/backlog.md`.
