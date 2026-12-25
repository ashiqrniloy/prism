# Phase 22 Part A — phase review, the Phase 22 roadmap entry, host scaffolds, a host CLI kit, typed host config, manifest restore and doctor, and host-builder checks

## Objectives

- Review the contracts the whole of Phase 22 touches before any of its plans changes code, and write the Phase 22 roadmap entry (post-0.15.0 features, plans 268–277). Record the three review suggestions that conflict with roadmap "Out of scope" as not planned.
- Build the host-builder features of the 2026-12-05 review (REPORT §7.1 and the "Feature suggestions" of `areas/host-builder-app.md` and `areas/kernel-plumbing.md`), each on code that exists today:
  - **Host CLI kit** (the CLI half of the §7.1 "Host kit and host CLI kit" row; the host kit itself is plan 262, graceful drain and health/readiness are plan 269). The reference host has about 380 hand-written CLI lines (`apps/prism-agent/src/cli/*.ts`, 516 lines with `bin/`), which plan 266 Task 1 reduces to one local `withAgent` helper. This plan lifts that helper, the drained JSONL writer, the exit-code table and the `--decision` resume parsing into `@arnilo/prism-hosts/cli`.
  - **Typed host config**: a schema, `env:`/`keyring:` refs for secret fields, and paths relative to the config file, for any host. Plan 266 Task 2 builds this for the reference host only, on the kernel's `validateJsonSchema` (`src/packages/schema.ts:450`).
  - **`prism new host <shape>`** for a CLI, an HTTP/AG-UI server, a Slack bot and a job worker, under a typecheck gate. `prism new package` (`src/cli-manifest.ts:294-345`) is the scaffolder it extends; plan 266 Task 7 deletes the four dead `templates/` trees, so this starts clean.
  - **Deployment recipes**: a Dockerfile, a compose file with Postgres, and a job-worker unit. The repo's only Dockerfile is the tools-work sandbox image.
  - **`prism install`** to restore a project's packages from `.prism/packages.json` (today a fresh clone gets `package_missing` from `verifyInstalled`, `src/manifest/integrity.ts:211-247`), with an offline mode; **`prism outdated` / `prism update`** that show capability and integrity changes before accepting them.
  - **`prism doctor`**: Bun floor, the separate `@arnilo/*` version lines, `prism verify`, credential refs, the store slot.
  - **Persistent project trust** keyed on the manifest digest plan 253 Task 10 adds to the trust request (today `trustProject` is a per-call callback and `src/node/trust.ts` is a path policy only).
  - **The reference host loads the manifest** (`apps/prism-agent` has no `@arnilo/prism/manifest` import, while `docs/index.md` calls it "built only on `@arnilo/prism` and the manifest").
  - **host-builder**: a behaviour check (`prism_run_host`: one scripted mock turn, returning tool results and denials; today the server offers only `prism_inspect_host`), and a machine-readable retired-name map with a scan tool.
  - **An enterprise reference mode** (`prism-agent serve`): AG-UI with API keys mapped to an ownership scope, governance, observability, guardrails and a sandbox. Today the reference host wires none of observability, governance, guardrail-packs, MCP, model-router, devtools or AG-UI, and hard-codes one tenant (`apps/prism-agent/src/host/coding.ts:33-34`).

## Expected Outcome

- `roadmap.md` has a Phase 22 entry (Parts A–J, plans 268–277), an Order line, a §2.7 CLI list that names the new manifest commands, and a recorded "not planned" line for out-of-process packages, any TUI and vendor adapters. This plan's review records every Phase 22 contract and the corrections later plans need.
- `@arnilo/prism-hosts/kit` exports `defineHostConfig` / `loadHostConfig`; `@arnilo/prism-hosts/cli` (new subpath) exports `runHostCommand`, `createJsonlWriter`, `HOST_EXIT_CODES`, `parseDecisionArgs`. The reference host uses both and its local copies are deleted.
- `prism new host <cli|server|slack|worker> <name>` writes a host that installs, typechecks and passes its own mock-provider test; a repo test scaffolds all four and runs that gate.
- `docs/deploy.md` and `examples/deploy/` give a Dockerfile, a compose file with Postgres, and a systemd unit for a job worker; the scaffolds can include them.
- `prism install [--offline]`, `prism outdated`, `prism update [<name>] [--yes]` and `prism doctor [--json]` exist in the kernel CLI over new `@arnilo/prism/manifest` functions, and manifest writers take a scope lock.
- `createTrustStore()` remembers a trust answer per project path and manifest digest; `prism verify --trust-project --remember` and `loadManifest` can use it.
- The reference host loads `.prism/packages.json` (user scope, and project scope through the trust store) beside its coded packages.
- host-builder serves `prism_run_host` and `prism_scan_retired`, and ships `data/retired-names.json`.
- `prism-agent serve` runs the reference agents over AG-UI with per-key ownership, and an `enterprise` profile adds governance, observability, guardrail packs and a sandbox; its scenarios run on the mock provider.

This plan implements roadmap **Phase 22 Part A** (owner decision 2026-12-05: the review's §7 feature suggestions are planned and released after 0.15.0). Phase 22 does not exist in `roadmap.md` yet: Task 2 writes it. The plan adds kernel exports and CLI commands (`@arnilo/prism/manifest`), creates a host library subpath and adds exports to another, so **Task 1 is the phase review**, and it covers the contracts of every Phase 22 plan, not only this one. **Released after 0.15.0; no version bump or publish.** Which release carries Phase 22 is an owner decision recorded in Task 2.

Dependencies (all Phase 21 plans named here must be complete first): plan **266** Task 1 (the reference host's `withAgent`, drained JSONL, signal exits) and Task 2 (the reference host config schema and relative paths) are what Tasks 3–4 lift into the hosts bundle; Task 7 (the four dead templates deleted) before Task 5. Plan **262** Task 2 creates `@arnilo/prism-hosts/kit`, which Task 3 extends; if 262 has not landed when this plan starts, Task 1 records it and Task 3 waits (the brief's allocation puts the kit in 262). Plan **253** Task 10 (the manifest digest on `ManifestTrustRequest`) before Task 11, Task 11 (`prism add` reviews in a child process; authority only from host or user scope, Task 9) before Tasks 8–9, and Task 15 (the reference host refuses a config inside its workspace) before Task 12. Plan **256** Tasks 8–9 (range validation, rollback cause, tarball re-add, closure hash memo and optional dependencies) and Task 17 (`install.sh` deleted) before Tasks 8–10. Plan **247** Task 4 and plan **262** Task 3 (session registries) before Task 15. Plan **266** Task 3 (the reference host `sandbox` field) before Task 16. Plan **269** Task 8 (graceful drain and health) is used by Task 15 when it has landed; Task 15 does not wait for it.

Placed elsewhere and not planned here: the event reducer and its pending-decision listing (`prism-agent sessions`/`pending`) are plan 269; provenance at `prism add`, host package policy, `prism list --sbom` and the manifest change log are plan 271; the driver run sweep is plan 276. The "small TUI example" in the host-builder-app event-reducer bullet, the kernel-plumbing "out-of-process packages" bullet, and vendor adapters conflict with roadmap "Out of scope" (`roadmap.md:2634`, `:2637`, `:2639`, `:2643`) and are **not planned**; Task 2 records them. The backlog entry "Install lock for concurrent manifest writers" (`plans/backlog.md:418`, P2) is folded into Task 9, because `prism update` is the first writer that rewrites many entries in one call.

The features here have no reproducing probes (they are not defects). Each task's first test is the behaviour the review measured as missing.

Cost knobs: Task 8's restore runs one `bun install` per scope and hashes every entry once; Task 9's `outdated` makes one registry metadata request per npm root (none with `--offline`); Task 10's doctor builds the agent once on the mock provider and makes no model call; Task 13's `prism_run_host` runs the host's code on the mock provider (no paid call; the fetch guard stays). Task 16's enterprise profile adds the governance, guardrail and observability hooks per call; its README states the per-call cost and that the default profile does not load them.

## Tasks

- [x] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line` from today's tree (after the Phase 21 plans named in the header):
      - (a) **This plan's seams.**
        - The kernel CLI: `runManifestCommand`/`dispatch` (`src/cli-manifest.ts:136-270`), `parse` and its flag list, `newPackage` (`:294-345`), `manifestUsage`, and the deprecated `MANIFEST_COMMANDS` set (`:13-23`, nothing reads it); whether `src/cli.ts` needs a new branch.
        - The manifest module after plans 253 and 256: `install`/`resolveSpec` (`src/manifest/install.ts`), `ensureManaged` and whether it writes a `.gitignore` for `node_modules`, `verifyInstalled`/`hashPackageClosure` (`src/manifest/integrity.ts`), `verify` and `configure` (`maintain.ts`), `ManifestTrustRequest` and its digest (plan 253 Task 10), `ManifestErrorCode` (`errors.ts:10-30`), and every export in `scripts/compat-baseline/arnilo__prism.txt` under `./manifest`.
        - Which `@arnilo/*` package lines exist and where their versions live (`scripts/bundles.json`, `scripts/independent-packages.json`, each bundle's `package.json` and `peerDependencies`), so `prism doctor` checks the real rule (each bundle's peer range on `@arnilo/prism`), not "lockstep" (plan 266 Task 10 corrects the skill text that says lockstep).
        - The reference host CLI and config after plan 266 Tasks 1–2: `apps/prism-agent/src/cli/with-agent.ts`, `jsonl.ts`, `exit-codes.ts`, `args.ts` (the `--decision` grammar), `host/config.ts`, `host/config-schema.ts`, and which parts are reference-host opinion (agent names, research verify, exit code 4) versus general.
        - `@arnilo/prism-hosts/kit` after plan 262 (its export list, its README, whether it has any `node:` import a browser bundle would refuse).
        - host-builder: `server.ts` tool list and annotations, `check/child.ts` (`inspect`, `guardFetch`), `check/runner.ts` (environment filter, timeout), `indexes.ts` and `scripts/host-builder-index.mjs` (how `data/*.json` is generated), and plan 266 Tasks 6 and 9 (data generated at pack time).
        - The templates gate: `scripts/packaging-current.test.mjs`, `src/__tests__/packaging.test.ts` (template list in the tarball), and whether `src/__tests__/kernel-imports-no-package.test.ts` and `kernel-constraints.test.ts` scan `templates/` (expected: no; the deleted templates named `@arnilo/prism-tools` in text).
      - (b) **Every other Phase 22 plan's contract**, one line each with the cited seam, so a plan that assumed a different seam is named now:
        - 269 (host runtime surfaces): `RunOptions` (`src/contracts-protocol.ts:74`), the ledger records (`RunRecord :747`, `ToolCallRecord :847`, `UsageRecord :880`, `AgentEventRecord :772`), the session's `dispatchEvent`/`recordToLedger` (`src/agent-session/session.ts:1237-1275`), `EventSubscriber` (`src/agent-session/event-subscriber.ts`), `SessionIndex` (`src/contracts-core/agent.ts:204-213`), `pendingSuspensionOf` (plan 262 Task 4), the host `close()` paths.
        - 270 (channels, OpenAPI, OpenAI-compatible endpoint, A2A): `ChannelRuntime`/`ChannelAdapter`, `packages/tools/openapi/src/compile.ts:342`, `serveAgent` and `docs/host.md`'s web handler, `serveA2A`/`connectA2A`.
        - 271 (policy and package policy): `PolicyEvaluator`, `evaluateWithAudit`, `approvals.ts`, `decision.resolved`, and the manifest seams it shares with Tasks 8–9 here (`install`'s `review` callback after plan 253 Task 11).
        - 272 (ledger, retention, encryption, secrets backends, RLS): `audit-export.ts`, `prism_retention_policies`, `createSessionRowMappers`, `keyring/src/kms.ts`, the `credentials` slot.
        - 273 (cost, quotas, observability, evals): `CostCatalog`, session budgets, the observability package, `aggregate.cost`, `maximumRegression`, `RunFeedbackStore`.
        - 274 (connectors, Bedrock auth, RAG, MCP, egress): tools-work drafts and approvals, the bedrock package, `syncKnowledge`, MCP bridge, web `domains` and browser `allowOrigins`.
        - 275 (coding tools): the sandbox adapter seam, `file_changed` events, `GitOperations.apply`, `LanguageIntelligence`, the read-path set, `coding_check`.
        - 276 (run budgets and workflows): `resultRef` in the effect store, `executeInterruptibly`, `ToolDefinition`, fanOut, workflow checkpoints, suspensions; the driver run sweep pairing with plan 256 Task 14.
        - 277 (browser and web fetch): the browser action set, `connectObscuraCdp`, `native/fetch.ts:25-26`, the session cache.
      - (c) For each Scope bullet of Part A: expressible with what exists, or a kernel addition. Expected additions: `restore`, `outdated`, `update`, `doctor`, `createTrustStore` and a scope lock in `@arnilo/prism/manifest` (functions over the manifest, no hook, slot or primitive), CLI commands `install`, `outdated`, `update`, `doctor`, `new host`, and new `ManifestErrorCode` members (`lock_held`, `restore_failed`; final names recorded here). No new hook, slot, `PackageAPI` member or primitive.
      - (d) **Kernel placement proof** for each kernel addition. The manifest and its CLI are kernel contracts (roadmap §2.7, references/prism.md §1 "the package system, the manifest"); no hook, slot, `PackageAPI` member or `RunController` primitive can restore, compare or lock a manifest, because the manifest exists before any agent does. `doctor` reads the manifest and `agent.inspect()`; it lives beside `verify` for the same reason. `prism new host` extends `prism new package` (§2.7 "CLI"); its templates are files written to disk, not kernel imports, and the record states whether the kernel import gates read `templates/`. The host CLI kit and host config are not kernel: they are host concerns (references/prism.md §1, "drives an `Agent` from an external protocol or transport … host library").
      - (e) **Assumptions the later tasks make**, each confirmed or corrected:
        - Task 3: `validateJsonSchema`'s keyword set (`src/packages/schema.ts:73-95`) covers a host config without new keywords; relative-path fields are named by a list of JSON pointers, not a schema keyword, so no kernel schema change is needed.
        - Task 4: the reference host's skeleton after plan 266 Task 1 has no reference-host-only dependency the kit would have to import.
        - Task 5: `bun add` inside a scaffolded directory resolves the latest `@arnilo/prism-hosts` whose peer range accepts the installed kernel; how long the four-shape scaffold test takes (it must fit the release gate's budget or move to a named stage).
        - Task 8: what a project commits today (`.prism/packages.json`; whether `.prism/packages/package.json` and `bun.lock` are commonly committed) and what `bun install --frozen-lockfile --ignore-scripts` does in the managed directory with and without `bun.lock`.
        - Task 9: whether `bun outdated` output is machine-readable at Bun ≥1.4.4, or the registry metadata must be fetched directly (`pinnedFetch` from the kernel).
        - Task 10: which credential refs `doctor` can check without resolving a value (env presence; keyring through the credentials slot's `has`, if the slot contract has one).
        - Task 11: the digest field plan 253 Task 10 added and whether it covers both the manifest bytes and the project path.
        - Task 12: whether loading the manifest beside coded packages duplicates a package the reference host already lists (the merge rule when both name `@arnilo/prism-extensions/approval`).
        - Task 15: the AG-UI handler's options after plans 247, 254 and 262 (registry, ownership, authorization callback).
      - (f) A verdict. A finding that invalidates a task stops the plan for a re-cut; a finding that changes another Phase 22 plan is written as "Plan NNN assumed X; the code does Y" for that plan's executor.
    - Performance: n/a — read-only.
    - Code Quality: Each correction is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: Records which new commands execute package code (`install` imports nothing beyond the integrity check unless `--verify-trust`; `doctor` imports trusted entries only; `prism_run_host` runs host code in the existing child sandbox) for the CHANGELOG's Security notes.
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/REPORT.md` §7 (intro, §7.1, the closing out-of-scope paragraph), `areas/host-builder-app.md` and `areas/kernel-plumbing.md` "Feature suggestions"
      - `roadmap.md` §2.7 (`:538-574`), §2.8, §2.13, the Phase 19 entry (`:2527-2589`), Order (`:2591-2620`), Out of scope (`:2632-2650`); the Phase 20 and 21 entries plans 241 and 253 write
      - Plans 247, 253, 256, 262, 266 (the tasks named in the header), plan 252 (0.15.0 release)
      - Plan 225 Task 1, plan 253 Task 1 (the shape of a phase review)
    - Options Considered:
      - Review only this plan's seams — rejected: plans 269–277 share seams with this plan (the manifest, the host kit, the reference host) and the brief asks for one review of the phase.
      - Skip the review — rejected: Tasks 8–11 add kernel exports and CLI commands; Tasks 3–4 add host library surface that later plans build on.
    - Chosen Approach:
      - Read the code, write the inventory and corrections into this task's note, then confirm or re-cut Tasks 3–16.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers runManifestCommand --depth all
      timeout 60 graft callers install --depth all
      timeout 60 git grep -n "trustProject" -- src packages apps examples
      timeout 60 git grep -n "templates/" -- src/__tests__ scripts
      ```
    - Files to Create/Edit:
      - `plans/268-…md`: the task note only
    - References:
      - REPORT §7 intro, REPORT §7.1 (host CLI kit half of the host kit row, `prism new host`, `prism install`/`outdated`/`update`, `prism doctor`, typed host config, deployment recipes); host-builder-app feature bullets; kernel-plumbing feature bullets
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-21):
    - **Method.**
      - Read-only review at HEAD `dfb0fad9` (`wip/0.17.0`, Bun 1.4.5). All 15 Phase 21 plans (`plans/253`–`267`, including all dependencies named in the header: 247, 253, 256, 262, 266) are complete (`open=0`). Uncommitted working-tree edits are limited to memory-bench, evidence, CI workflows and `biome.json` and touch no Phase 22 Part A seam.
      - Four parallel read-only audits covered: (1) kernel CLI, manifest, version lines, templates gate and assumptions; (2) reference host CLI/config, `@arnilo/prism-hosts/kit`, AG-UI/channels/extensions and `host-builder`; (3) plans 269–273 contracts; and (4) plans 274–277 contracts. Load-bearing claims were re-checked directly at source (`src/packages/schema.ts`, `src/manifest/{maintain,install,errors}.ts`, `apps/prism-agent/package.json`, `packages/hosts/package.json`, `packages/hosts/kit/src/errors.ts`, `scripts/tooling-gate.test.mjs`, `scripts/e2e-coverage.test.mjs`, `roadmap.md`, `code-reviews/2026-12-05-non-memory/REPORT.md` §7 and area reviews).
      - No repo file changed except this plan.
    - **(a) This plan's seams.**
      - **Kernel CLI (`src/cli-manifest.ts`, `src/cli.ts`).**
        - `runManifestCommand` (`src/cli-manifest.ts:125-140`, exit `0` ok / `1` error redacted via `redactSecrets` / `2` `UsageError`); `dispatch` (`:142-284`, routes `"new"` at `:147` **before** the `!isBun` guard at `:148`); `parse` (`:41-100`, flags `--user`, `--project`, `--json`, `--clear`, `--trust-project`, `--yes`, `--provider`, `--version`, `--dir`); `TEMPLATE_FILES` (`:283-288`); `PROVIDER_TEMPLATE_FILES` (`:290-300`); `newPackage` (`:302-358`); `manifestUsage` (`:28-37`).
        - Deprecated `MANIFEST_COMMANDS` (`:13-23` in plan text): **already deleted** in Plan 256 Task 18 (0 hits in code).
        - `src/cli.ts:1-11`: branches only on `argv[0] === "relay"` (`:8-9`); everything else forwards to `runManifestCommand` (`:10`). **No new branch needed in `src/cli.ts`.**
        - Existing CLI test file: `src/__tests__/cli-manifest.test.ts` (confirmed; callers of `runManifestCommand` also include `cli-bin.test.ts`, `cli-retired-dev.test.ts`, `provider-conformance.test.ts`).
      - **Manifest module (`src/manifest/*`) after plans 253 and 256.**
        - `install` (`src/manifest/install.ts:428-497`), `resolveSpec` (`:374-416`), `bunStep` (`:108-128`), `BUN_FLAGS = ["--ignore-scripts", "--backend=copyfile"]` (`:50`), `ensureManaged` (`:219-232`, creates `packagesDir` `0o700` and `package.json` `0o600` — **does not write `.gitignore` today**), `readManaged` (`:211-217`), `reviewImport` (`:147-204`, spawns `src/manifest/review-child.ts:1-41` with `REVIEW_ENV = ["PATH", "HOME", "TMPDIR", "PRISM_HOME"]`, `REVIEW_TIMEOUT_MS = 60_000`, detached process-group kill). `scopeDirs` lives in `src/manifest/store.ts:36-40`.
        - `hashPackageClosure` (`src/manifest/integrity.ts:226-378`, `ClosureHashContext` memo `:168-193`), `verifyInstalled` (`:384-419`), `package_missing` messages (`:159, :242, :249, :269, :274, :404`).
        - All five existing high-level writers that mutate manifest/managed state: `install` (`install.ts:428-497`), `remove` (`install.ts:512-533`), `configure` (`maintain.ts:163-197`), `setEnabled` (`maintain.ts:203-212`), `assignSlot` (`maintain.ts:215-231`), plus low-level `writeManifest` (`store.ts:84-96`). `verify` (`maintain.ts:262-302`), `list` (`:234-249`).
        - `ManifestTrustRequest` (`src/manifest/load.ts:35-44`): `{ path, digest, packages, slots }`. `digest` (`:39`) is `sha256-<hex>` of the exact manifest file bytes (`src/manifest/store.ts:76`) **only** — it does not include the project path. `VerifyOptions.trustProject` (`maintain.ts:67`) and `ConfigureOptions.trustProject` (`:76`) currently take `() => boolean | Promise<boolean>` with **no** `ManifestTrustRequest` argument.
        - `ManifestErrorCode` (`src/manifest/errors.ts:10-39`): `ManifestConfigErrorCode` (`:4-7`: `config_unknown_key`, `config_invalid`, `secret_literal`, `config_schema_unsupported`, `config_scope_denied`) plus 14 direct members (`manifest_unknown_field`, `manifest_version`, `manifest_duplicate`, `manifest_slot_owner`, `manifest_invalid`, `integrity_mismatch`, `package_missing`, `not_a_package`, `import_failed`, `install_failed`, `bun_required`, `capabilities_drift`, `trust_failed`, `trust_required`).
        - `./manifest` exports in `scripts/compat-baseline/arnilo__prism.txt:847-899` (53 rows, 1:1 with `src/manifest/index.ts:1-43`: 31 types, `ManifestError`, `MANIFEST_V1_SCHEMA`, `MAX_CLOSURE_PACKAGES`, and 19 functions). `src/node/trust.ts:1-30` is a filesystem path-containment policy only.
      - **`@arnilo/*` version lines.**
        - Root `package.json`: `version: "0.15.0"` (`:3`), `engines.bun: ">=1.4.4"` (`:85-87`). `src/version.ts`: `KERNEL_VERSION = "0.15.0"` (`:6`), `KERNEL_API_LEVEL = 2` (`:12`), `SUPPORTED_API_LEVELS = [2]` (`:15`).
        - Release-line authority (`scripts/independent-packages.json:1-12`, read by `scripts/release.mjs:46-57`): independent (`@arnilo/prism-ai`, `@arnilo/prism-tools`, `@arnilo/prism-extensions`, `@arnilo/prism-memory-system`), experimental (`@arnilo/prism-knowledge`), lockstep with kernel (`@arnilo/prism-hosts`, omitted from `independent-packages.json`). Note drift: `scripts/bundles.json:450-452` still tags `@arnilo/prism-memory-system` as `"line": "experimental"`, disagreeing with `scripts/independent-packages.json:8` and `packages/memory/package.json:3` (`0.15.0`).
        - All 6 bundle manifests (`packages/{providers,tools,extensions,hosts,memory}/package.json` at `0.15.0`; `packages/knowledge/package.json` at `0.15.0-experimental.0`) carry `peerDependencies["@arnilo/prism"]: "^0.15.0"`. `prism doctor` checks each installed `@arnilo/*` package's `peerDependencies["@arnilo/prism"]` range against `KERNEL_VERSION` and `requires.api` against `SUPPORTED_API_LEVELS`, never lockstep equality.
      - **Reference host CLI and config after plan 266 Tasks 1–3 (`apps/prism-agent/`).**
        - CLI files: `with-agent.ts:1-156`, `jsonl.ts:1-35`, `exit-codes.ts:1-26`, `args.ts:1-120`, `run.ts`, `resume.ts`, `recover.ts`, `acp.ts`, `schedule.ts`, `agents.ts`, `bin/{prism-agent,remote-worker}.ts`. Tests: `cli-exit-and-signals.test.ts`, `host-config.test.ts`, `coding-sandbox.test.ts`, `secrets.test.ts`.
        - Reference-host opinion vs general: opinion is `AgentName`, default `prism-agent.json`, `HostStartError` + workspace containment refusal (`with-agent.ts:32-48`), `mockPackages()`, `"prism-agent.exit"`, `research.verify` + exit code 4 (`exit-codes.ts:3,17,21-26`, `run.ts:31-34`); general is `AbortController` + signal lifecycle, `defer()` LIFO cleanup (`with-agent.ts:68,140-149`), `onSignal: "abort" | "stop"` (`schedule.ts:83`), `exitLineTo: "stdout" | "stderr-once-open"` (`acp.ts:22`), `writeError`, injectable 2nd-signal `exit` (`with-agent.ts:103,109-111`), drained JSONL writer (`jsonl.ts:25-35`), base exit codes `0/1/2/3/130/143`, `UsageError`, `--decision` parsing (`args.ts:3,69-74` currently accepts `allow|deny` only; `resume.ts:9-11` maps to `allow_once`/`reject_once`).
        - Host config: `config.ts:1-273` (`loadHostConfig` `:249-273` is **sync**; preserves `storePath === ":memory:"` and bare `PATH` binaries `web.obscuraBinary`/`external.binary` at `:238-245`; `sandbox`/`e2b`/`allowUnsandboxedAuto` at `:41-52`), `config-schema.ts:1-187` (strips `x-prism-*` on embedded package schemas via `closed()` `:19-33`; `secrets.test.ts:47-68` asserts `web.apiKey` literal passes through to package), `coding.ts:66-74` (refuses `approval: "auto"` with `sandbox: "none"` unless `allowUnsandboxedAuto`), `coding.ts:86-87,:97` (hard-coded `"prism-agent"` tenant — not `:33-34`), `research.ts:32` and `orchestrator.ts:26` (already accept optional `deps.ownership`). Zero `@arnilo/prism/manifest` imports in `apps/prism-agent`.
        - `apps/prism-agent/package.json:21` pins `"@arnilo/prism-hosts": "^0.15.0"` instead of `"workspace:*"` (unlike every other bundle dependency).
      - **`@arnilo/prism-hosts/kit` after plan 262.**
        - `packages/hosts/kit/src/index.ts:6-55` (53 baseline entries in `scripts/compat-baseline/arnilo__prism-hosts.txt:646-699`: `auth`, `body`, `elicit`, `errors`, `gate`, `pending`, `principal`, `registry`, `session-map`, `sse`, `text`), documented in `packages/hosts/kit/README.md:1-166`.
        - Already imports `node:crypto` (`packages/hosts/kit/src/auth.ts:1`, `errors.ts:1`), so the kit is already Node/Bun-only; adding `node:path` and `node:fs/promises` in Task 3 breaks no browser-safety rule.
        - Exact files hardcoding `@arnilo/prism-hosts` subpaths (for Task 4): `packages/hosts/package.json` (`exports :7-27`, `files :28-74`, and **`scripts.test :77`**), `scripts/bundles.json:285-391`, `packages/hosts/README.md:15-26`, `scripts/compat-baseline/arnilo__prism-hosts.txt`, `scripts/e2e-coverage.json`, **`scripts/e2e-coverage.test.mjs:162-163`** (`summary.total === 93`), and `packages/hosts/host-builder/data/api.json`. (`scripts/bundles.test.mjs`, `hosts-bundle.test.mjs`, `bundles-packed.test.mjs`, and `src/__tests__/packaging.test.ts` derive subpaths dynamically.)
      - **host-builder (`packages/hosts/host-builder/`) after plan 266 Tasks 6 & 9.**
        - `server.ts:43-50,99-232`: 4 `READ_ONLY` tools (`prism_api`, `prism_errors`, `prism_examples`, `prism_docs`) and 3 `CHECK` tools (`prism_inspect_host`, `prism_check_manifest`, `prism_check_package`).
        - `check/child.ts:30-38` (`guardFetch`), `:59-90` (`inspect`), `:111-114` (modes `inspect`, `conformance`, `manifest`).
        - `check/runner.ts:8-10,19,56-64,79-92,176`: `DEFAULT_CHECK_TIMEOUT_MS = 30_000`, `MAX_CHECK_OUTPUT_BYTES = 1 MiB`, allowlisted `childEnv` (`PATH`, `HOME`, `TMPDIR`, `PRISM_HOME` + `passEnv`), process-group `SIGKILL`, redact-before-truncate live.
        - `check/targets.ts:24-46`: parses `<file>#<export>` only (no `<name>=` prefix).
        - `indexes.ts:7,99,121-179`: `HostBuilderIndexName = "api" | "errors" | "examples"`, SHA-256 `contentHash`, `schemaVersion: 1`.
        - `scripts/host-builder-index.mjs:4-14,779-811`: **`data/{api,errors,examples}.json` are committed** and checked by `--check`; **only `data/examples/**`** is git-ignored (`.gitignore:72`) and generated at `prepack`/`test` via `--sources-only` (`packages/hosts/package.json:76-77`).
        - Retired-name sources: `scripts/retired-names.json` (10 keys incl. `packages`, `successors`, `subpaths`, `exports`, `errorCodes`, `cliFlags`, `vocabulary`, `allow`), `scripts/retired-tool-names.json` (8 tools), `references/upgrading.md:30-60` (27 rows, some multi-token/prose), `references/verification.md:71-101`.
      - **Templates gate, deploy Dockerfile, and Slack test seam.**
        - `src/__tests__/kernel-imports-no-package.test.ts:17-42` and `src/__tests__/kernel-constraints.test.ts:19-21,196-245` do **not** scan `templates/`.
        - `scripts/packaging-current.test.mjs:31` and `src/__tests__/packaging.test.ts:102` **explicitly deny `/^examples\//`** in published tarballs while exempting `templates/`; `src/__tests__/packaging.test.ts:210-217` hardcodes `assert.deepEqual([...trees].sort(), ["package", "provider"])`.
        - `scripts/tooling-gate.test.mjs:239-253` scans `src/cli-*.ts` + `templates/**/*.tmpl` (forbidding `npm` commands and asserting `files.length >= 30`, currently 19 after Plan 266 Task 7 deleted the 4 dead templates), and `:450-483` forbids `from "node:test"` under `templates/` (must use `bun:test`).
        - Existing sandbox Dockerfile: `packages/tools/work/sandbox/Dockerfile:1-44`.
        - Slack test seam: `packages/hosts/channels/src/slack.ts:63-67,85-87,508-509` (`SlackSocket`, DI `fetch` & `webSocket`) and `types.ts:568` (`handle.handleVerified`); no exported fake transport.
    - **(b) Every other Phase 22 plan's contract.**
      - **269 (host runtime surfaces):** `RunOptions` (`src/contracts-protocol.ts:75-159`, no `traceId`); ledger records `RunRecord` (`:755-776`), `AgentEventRecord` (`:781-793`, `sequence?: number` at `:786`), `ToolCallRecord` (`:855-873`), `UsageRecord` (`:888-899`); `dispatchEvent`/`recordToLedger` moved to `src/agent-session/session/events.ts:67-75,:85-108` (`RunScope` at `session/run-scope.ts:28-117`); `EventSubscriber` (`src/agent-session/event-subscriber.ts:35-203`); `SessionIndex` (`src/contracts-core/agent.ts:206-215`); `pendingSuspensionOf` (`src/suspended-run.ts:112-119`, root-exported `src/index.ts:436`); host `close()` paths in `ag-ui/src/handler.ts:112,178`, `remote/src/transports/network.ts:287-293`, `a2a/src/serve.ts:77,152-163`, `mcp-server/src/server.ts:100-103`, `headless/src/scheduler/index.ts:453-465`, `devtools/src/serve.ts:65,130-135`, `acp/src/serve.ts:154-158`, and `channels/src/adapter-kit.ts:563-578` (which already exposes `drain(opts)` at `:576-578`).
      - **270 (channels, OpenAPI, OpenAI-compatible endpoint, A2A):** `ChannelAdapter`/`ChannelRuntimeOptions`/`ChannelRuntime` (`packages/hosts/channels/src/types.ts:440-522`, `runtime.ts:15-106`, `adapter-kit.ts:31-584`, Telegram split under `channels/src/telegram/*.ts`); OpenAPI 3.1 check at `packages/tools/openapi/src/compile.ts:499-501` (0 `securitySchemes` occurrences); `serveAgent` (`packages/hosts/remote/src/serve.ts:220-234`) and `docs/host.md` (no web handler section); `serveA2A` (`packages/hosts/a2a/src/serve.ts:98-166`, `ListTasks`/push stubs at `:270-277`), `connectA2A` (`connect.ts:72-236`), `signAgentCard`/`readPeerCard` (`card.ts:149-208`).
      - **271 (policy and package policy):** `PolicyEvaluator` (`packages/extensions/governance/src/policy/types.ts:60-64`), `createRuleEvaluator` (`hooks.ts:24-81`), `createOpaPolicyEvaluator` (`policy/opa.ts:146,353-457`), `evaluateWithAudit` (`index.ts:236-255`), `approvals.ts` (`ApprovalStore :170-177`, `prepareApprovalConsume :341-365`, `requireNotRequester :427-432`, `requireUnchanged :440-444`); `decision.resolved` (`src/contracts-protocol.ts:385-391`, `principal` at `:390`, emitted `session/assemble.ts:250` and `session/resume.ts:55`); shared manifest seams `install` (`src/manifest/install.ts:42,428-497`, `reviewImport :147-204`), `loadManifest` (`load.ts:35-44,113-194`), `list` (`maintain.ts:234-249`).
      - **272 (ledger, retention, encryption, secrets backends, RLS):** `audit-export.ts` (`packages/extensions/governance/src/policy/audit-export.ts:84-86,577-669`); `prism_retention_policies` (`packages/extensions/store-codecs/src/persistence-schema.ts:36,397`, `store-sqlite/src/ddl.ts:183,656`, `store-postgres/src/ddl.ts:191,450`) with `PERSISTENCE_SCHEMA_VERSION = 18` (`persistence-schema.ts:11`, migrations `014`–`018` at `:1007-1027`); `createSessionRowMappers` (`store-codecs/src/index.ts:151-401`); `HostKms` (`packages/extensions/keyring/src/kms.ts:21-127`, v2 AAD envelopes); `CredentialResolver` (`src/contracts-core/resources.ts:66-70`, `SlotContracts.credentials` at `src/slots/types.ts:15`, `SECRET_REF` at `src/packages/schema.ts:73`).
      - **273 (cost, quotas, observability, evals):** `CostCatalog` (`src/contracts-core/content.ts:285-287`, `withCatalogCost` at `src/agent-session/session/provider-round.ts:111-133`, `recordSessionUsage` at `session.ts:429-441`); `SessionLimits` / `SessionLimitTracker` (`src/contracts-core/run-limits.ts:114-154`, `src/run-limits.ts:528-555,813-877`); observability (`packages/extensions/observability/src/index.ts:1-200`, `instrumentation.ts:425-506`, `run.suspended` ok at `:452-455`, `finish_reasons` array at `:497`); `ExperimentAggregate.cost` (`packages/hosts/evals/src/types.ts:332-337`, `experiment.ts:136-169,646-651`); `maximumRegression` (`evals/src/types.ts:608`, `threshold.ts:16-118`); `RunFeedbackStore` (`src/contracts-core/persistence.ts:110-114`, `evals/src/feedback.ts:5`, `calibration.ts:114`).
      - **274 (connectors, Bedrock auth, RAG, MCP, egress):** tools-work `WORK_MUTATING_TOOL_NAMES` (`packages/tools/work/src/connectors/tools.ts:11-31`), split mutation pipeline (`tool-helpers.ts:286-528`, `fileGet`/`scanAttachment` at `:153-198`, `types.ts:431`); Bedrock exists at `packages/providers/bedrock/` (`index.ts:40-132`, `provider.ts:94-217`); `syncKnowledge` (`packages/knowledge/rag/src/sync.ts:73-148`); MCP split (`packages/extensions/mcp/src/package.ts:20-180`, `trust-resolution.ts:18-125`, `connect.ts:50-237`, `bridge.ts:281-293,436-553`, `trust.ts:24-206`); kernel `SsrfPolicy` (`src/media-types.ts:14-106`), `src/net/index.ts:1-22`, `web/src/domains.ts:67-91` (wired in `index.ts`, `tools.ts`, `native/fetch.ts`, `firecrawl.ts`, `service.ts`, `obscura/web.ts`), `browser/src/config.ts:11-44` (`allowOrigins`).
      - **275 (coding tools):** sandbox seam (`packages/tools/coding/src/sandbox.ts:28-183`, `buildAdapter :96-115`, `security/sandbox.ts:87-94`, `native-sandbox.ts:291`, `filesystemIsolated` guards in `index.ts:229,270,466,541`); `file_changed` (`agent/lifecycle-events.ts:17-23`, emitted `write.ts:152`, `edit.ts:308`, `delete.ts:174,193,233,243`, `move.ts:157`, bridged `package-events.ts:12,29-72`); `GitOperations.apply` (`agent/git.ts:116-196`, implemented in `agent/git/tree.ts:166-232`, `checkpoint.ts:6-48`); `LanguageIntelligence` (`agent/language/types.ts:119-138`, `intelligence.ts:47-359`); `ReadPathSet` (`agent/read-path-set.ts:5-138`, already per-session via `readPathSetFor` `:34-39` and `index.ts:200-213`); `coding_check` (`agent/checks.ts:176-279`).
      - **276 (run budgets and workflows):** `resultRef` (`src/contracts-protocol.ts:678-750`, `src/tool-effects.ts:149-164,194-211`); `executeInterruptibly` (`src/tools.ts:351-402`, called `:597`); `ToolDefinition` (`src/contracts-protocol.ts:586-629`); workflows (`nodes/fan-out.ts:32-121`, `checkpoints.ts:132-145`, `types.ts:411,481`, `run/checkpoint.ts:633-794`, `run/main.ts:201-347,391-418`, `run/suspensions.ts:1-83`, `nodes/gate.ts:81-111`); driver sweep pairing (`src/driver-kit/process/signals.ts:15-84`, `materialize.ts:69-145`, `packages/hosts/driver-process/src/abort.ts:21-106`, `driver.ts:265-306`).
      - **277 (browser and web fetch):** browser `ACTION_FIELDS`/`ACTION_NAMES` (`packages/tools/browser/src/act-fields.ts:76-97,176-199`, manager split across `session-registry.ts`, `action-queue.ts`, `page-registry.ts`, `manager.ts`, `chromium.launch` at `index.ts:141,162-173`, `captureBoundedScreenshot` at `screenshot.ts:39-107`); `connectObscuraCdp` (`packages/tools/web/src/obscura/cdp.ts:150-200`); `native/fetch.ts` (`HTML_TYPES`/`TEXT_TYPES` `:40-41`, branching `:102-115`, `pinnedRequest :141-153`, `follow :164-192`); session cache (`packages/tools/web/src/cache.ts:65-110,146-212`, in-flight dedupe `:153-190`).
    - **(c) Scope bullets of Part A against what exists.**
      - Expressible with what exists (no kernel change): typed host config in `@arnilo/prism-hosts/kit` over kernel `validateJsonSchema` and `createEnvRefCredentialResolver`; host CLI kit subpath `@arnilo/prism-hosts/cli`; deployment recipes (`examples/deploy/`, `templates/deploy/`, `docs/deploy.md`); reference host manifest loading, `serve`, and `enterprise` profile; `host-builder` `prism_run_host`, `data/retired-names.json`, and `prism_scan_retired`.
      - Kernel additions (all under `@arnilo/prism/manifest` and `src/cli-manifest.ts`; **no new hook, slot, `PackageAPI` member, `RunController` primitive, or schema keyword**):
        - `@arnilo/prism/manifest` functions: `restore`, `outdated`, `update`, `doctor`, `createTrustStore`, plus internal scope lock (`src/manifest/lock.ts`, held by every manifest writer).
        - Additive optional parameter on `VerifyOptions.trustProject?: (request?: ManifestTrustRequest) => boolean | Promise<boolean>` (zero breaking change) so `prism verify --trust-project --remember` can share `createTrustStore().trustProject(...)`.
        - CLI commands (`src/cli-manifest.ts`): `install`, `outdated`, `update`, `doctor`, `trust list`, `trust forget`, `new host`.
        - Final new `ManifestErrorCode` members (`src/manifest/errors.ts:10-39`): `"lock_held"` and `"restore_failed"`.
    - **(d) Kernel placement proof.**
      - `restore`, `outdated`, `update`, `doctor`, `createTrustStore`, and the scope lock are kernel manifest contracts (`roadmap.md` §2.7, `references/architecture.md` §1 "the package loader and manifest"): they operate on `.prism/packages.json` and `.prism/packages/` before any `Agent` exists, so no hook, slot, `PackageAPI` member, or `RunController` primitive can express them.
      - `doctor` composes `verify`, `KERNEL_VERSION`/`SUPPORTED_API_LEVELS`, `agent.inspect()`, and `agent.sessions`; placing it beside `verify` gives every host diagnostics without depending on `host-builder`.
      - `prism new host` extends `prism new package` (§2.7 CLI); its templates live as static files under `templates/host-*` and `templates/deploy/`, never imported by `src/`, and neither `kernel-imports-no-package.test.ts` nor `kernel-constraints.test.ts` scans `templates/`.
      - Typed host config (`@arnilo/prism-hosts/kit`) and the host CLI kit (`@arnilo/prism-hosts/cli`) are host concerns (process signals, stdout framing, host config files) and stay in `@arnilo/prism-hosts`.
    - **(e) Assumptions the later tasks make (confirmed or corrected).**
      - **Task 2.** Task 2 assumed `scripts/phase24-truth.test.mjs` still exists; the code renamed it to `scripts/truth-current.test.mjs` (alongside `scripts/package-truth.test.mjs`); Task 2 changes to run `scripts/truth-current.test.mjs` and `scripts/package-truth.test.mjs`.
      - **Task 3.**
        - Confirmed: `SUPPORTED_KEYWORDS` (`src/packages/schema.ts:82-106`) and root-exported `validateJsonSchema` (`:538-545`) cover host config without new kernel keywords; relative paths use a pointer list.
        - Task 3 assumed `SECRET_REF` is exported from `@arnilo/prism` root at `src/packages/schema.ts:63`; the code defines `SECRET_REF` at `src/packages/schema.ts:73` and does not export it on root (`validateJsonSchema` already enforces `x-prism-secret`); Task 3 changes to rely on `validateJsonSchema` for secret-ref checking and strip top-level `"$schema"` before calling it (since `"$schema"` is not in `SUPPORTED_KEYWORDS`).
        - Task 3 assumed `apps/prism-agent`'s `loadHostConfig` is async-compatible, resolves all path pointers uniformly, rejects literal package secrets, and keeps `host-config.test.ts` error strings; the code has sync `loadHostConfig` (`config.ts:249-273`), preserves `":memory:"` and bare `PATH` binaries (`config.ts:238-245`, `host-config.test.ts:226`), asserts literal `web.apiKey` passes through to the package (`secrets.test.ts:47-68`), asserts exact `describe()` error strings (`host-config.test.ts:242-254`), and pins `"@arnilo/prism-hosts": "^0.15.0"` (`apps/prism-agent/package.json:21`); Task 3 changes to provide sync support (or update sync callers/tests to `await`), handle `":memory:"` and bare binary names in `prism-agent` post-processing (omitting bare-binary fields from `paths`), keep package-owned secret fields unmarked in `prism-agent`'s schema (or update `secrets.test.ts:53-54`), align error-message formatting/tests, and flip `apps/prism-agent/package.json:21` to `"workspace:*"`.
      - **Task 4.**
        - Confirmed: once `AgentName`, `prism-agent.json` loading, `HostStartError`, `exitLine`, and `research.verify` remain in `apps/prism-agent`, the extracted CLI kit has no reference-host-only dependency.
        - Task 4 assumed `--decision` with `allow-run|deny-run` is lifted from `args.ts`, `runHostCommand` needs only `{ open, body, out, signals, exitLine }` and never calls `process.exit`, and subpaths are listed in `bundles.test.mjs`/`bundles-packed.test.mjs`/`packaging.test.ts`; the code parses only `allow|deny` in `args.ts:3,69-74`, uses `defer()`, `onSignal: "stop"`, `exitLineTo: "stderr-once-open"`, `writeError`, and an injectable 2nd-signal `exit` callback in `with-agent.ts:68-156`, and hardcodes `@arnilo/prism-hosts` subpaths in `packages/hosts/package.json:77` (`scripts.test`) and `scripts/e2e-coverage.test.mjs:162-163` (`summary.total === 93`); Task 4 changes to add `allow-run|deny-run` as new kit behavior, include `defer`/`onSignal`/`exitLineTo`/`err` and injectable 2nd-signal `exit` (never calling `process.exit` on normal or 1st-signal paths), and update `packages/hosts/package.json:77`, `scripts/e2e-coverage.json`, and `scripts/e2e-coverage.test.mjs:162-163`.
      - **Task 5.**
        - Confirmed: `bun add --ignore-scripts` resolves compatible `@arnilo/*` peer ranges; `scripts/run-all-tests.mjs:217-227` runs `GATE_FILES` with `--parallel=4 --timeout=0` (sequential workspace budget 5 min at `:277`), so linking workspace packages with `--no-install` keeps the four-shape test well within budget (measured time recorded when Task 5 runs).
        - Task 5 assumed only `packaging.test.ts` and `packaging-current.test.mjs` gate `templates/`; the code also asserts `[...trees].sort()` equals `["package", "provider"]` at `src/__tests__/packaging.test.ts:210-217`, scans `templates/**/*.tmpl` for `npm` commands and `files.length >= 30` (currently 19 after Plan 266 Task 7) at `scripts/tooling-gate.test.mjs:239-253`, forbids `from "node:test"` under `templates/` at `scripts/tooling-gate.test.mjs:450-483`, and routes `"new"` before `!isBun` at `src/cli-manifest.ts:147-148`; Task 5 changes to update `packaging.test.ts:210-217`, emit only `bun` commands and `bun:test` imports in every `.tmpl`, and guard `isBun` when `--no-install` is omitted.
      - **Task 6.**
        - Task 6 assumed `createAgUiHandler` accepts a kit `SessionRegistry` and `@arnilo/prism-hosts/channels` exports a fake transport; the code constructs its own internal `createSessionRegistry` inside `createAgUiHandler` (`packages/hosts/ag-ui/src/handler.ts:140,186-225`) and exposes DI seams `SlackConnectOptions.{fetch,webSocket}` (`packages/hosts/channels/src/slack.ts:63-67,508-509`) plus `handle.handleVerified` (`types.ts:568`) with no exported fake transport; Task 6 changes the server template to use `createAgUiHandler` directly (behind `hostOriginGate` + bearer check) and the Slack template test to pass a small local `SlackSocket` + `fetch` stub.
      - **Task 7.**
        - Task 7 assumed `examples/deploy/` could be shipped in root `package.json` `files` and `scripts/e2e-coverage.json` might list non-`.ts` examples; the code explicitly denies `/^examples\//` in published tarballs (`scripts/packaging-current.test.mjs:31`, `src/__tests__/packaging.test.ts:102`) and tracks only `package.json` export subpaths in `e2e-coverage.json`; Task 7 changes to place the shipped copies under `templates/deploy/` (kept in sync with `examples/deploy/`) and skip `e2e-coverage.json`.
      - **Task 8.**
        - Confirmed: no repo doc or test commits `.prism/packages/package.json` or `bun.lock` today, and `bun install --frozen-lockfile --ignore-scripts` requires a matching lockfile, validating the lockfile-first + manifest-derived fallback flow.
        - Task 8 assumed `bun install --frozen-lockfile --ignore-scripts` is the complete flag list; the code defines `BUN_FLAGS = ["--ignore-scripts", "--backend=copyfile"]` (`src/manifest/install.ts:50`) so managed files never share cache inodes or symlinks rejected by `hashPackageClosure`; Task 8 changes to pass `BUN_FLAGS` (including `--backend=copyfile`) in both restore paths.
      - **Task 9.**
        - Confirmed: `bun outdated` at Bun 1.4.5 has **no `--json` flag** (human table only), so `outdated` fetches registry metadata directly over `pinnedFetch` (`src/pinned-fetch.ts:50-82`, permitted inside `src/manifest/` which stays outside `src/index.ts`'s import graph). Line shifts: `docs/manifest.md:346` ("there is no lock"), `plans/backlog.md:413-419`. Non-TTY default (`--yes` refuses capability additions unless `--accept-capabilities` is also passed) stands as written unless the owner directs otherwise.
      - **Task 10.**
        - Task 10 assumed the `credentials` slot exposes a `has` method, `agent.inspect().statusNotes` has level `"warn" | "error"`, and opening/closing a throwaway session always permits `deleteSession`; the code defines `CredentialResolver` with only `resolve`/`store?`/`delete?` (`src/contracts-core/resources.ts:66-70`, no `has`, and `Agent` exposes no public getter for the resolved `credentials` slot), types `statusNotes[].level` as `"info" | "warn"` (`src/agent/inspect.ts:71`), omits package config schemas from `AgentInspection`, and `agent.sessions.delete(id)` can reject with `SessionNotFoundError` when 0 entries were written; Task 10 changes to check `env:` refs by environment presence and check `keyring:` refs only when a resolver is passed via `doctor({ credentials })` (otherwise `warn` "keyring ref not checked without resolver", never printing values), filter `statusNotes` on `level === "warn"`, discover secret fields from verified definitions (or `SECRET_REF` values in inspected config), and handle `SessionNotFoundError` on empty throwaway session cleanup.
      - **Task 11.**
        - Confirmed: `ManifestTrustRequest.digest` (`src/manifest/load.ts:39`) hashes exact manifest bytes (`src/manifest/store.ts:76`) only, not project path, so the trust store keys on `(realpath(root), digest)`.
        - Task 11 assumed `prism verify --trust-project --remember` can wrap `VerifyOptions.trustProject` with `trust.trustProject(...)`; the code types `VerifyOptions.trustProject` as `() => boolean | Promise<boolean>` with no `ManifestTrustRequest` argument (`src/manifest/maintain.ts:67`); Task 11 changes to thread the optional `ManifestTrustRequest` into `VerifyOptions.trustProject` (additive) so `prism verify --trust-project --remember` shares `trust.trustProject`.
      - **Task 12.**
        - Confirmed: `src/packages/loader.ts:95-105` (`resolveInputs`) fails closed with `PackageLoadError("duplicate_package")` when coded and manifest inputs list the same package name, matching Task 12's refusal rule.
      - **Task 13.**
        - Task 13 assumed `--run-entry <name>=<file>#<export>` reuses `check/targets.ts` verbatim; the code in `packages/hosts/host-builder/src/check/targets.ts:24-46` parses `<file>#<export>` only with no `<name>=` prefix; Task 13 changes to extend `parseTarget` with optional `<name>=` aliasing (or accept `<file>#<export>` consistently).
      - **Task 14.**
        - Task 14 left committed vs pack-time open to plan 266 Task 9's rule and assumed `references/upgrading.md`'s table cells are single tokens; the code commits `data/{api,errors,examples}.json` (only `data/examples/**` is git-ignored at `.gitignore:72` and generated via `--sources-only` at `host-builder-index.mjs:5-14`), and `upgrading.md:30-60` has multi-token/prose cells; Task 14 changes to commit `data/retired-names.json` checked by `--check`, update `HostBuilderIndexName`/`COMPACT_AT`/`hostBuilderIndexVersion` in `indexes.ts` and `src/__tests__/packaging.test.ts:165-171`, and extract backticked identifiers separately from human display rows.
      - **Task 15.**
        - Task 15 assumed the hard-coded tenant is at `apps/prism-agent/src/host/coding.ts:33-34` and `createAgUiHandler` returns 401 on missing key; the code hard-codes `"prism-agent"` at `coding.ts:86-87` and `:97` (`research.ts:32` and `orchestrator.ts:26` already take `deps.ownership`), `createAgUiHandler` returns **403** when `authorize` fails (`packages/hosts/ag-ui/src/handler.ts:156`), and passing a fixed agent-level `ownership` causes `ERR_PRISM_OWNERSHIP_WIDEN` (404, `:206,:542-544`) for other tenants; Task 15 changes to verify bearer tokens in the `Bun.serve` wrapper (returning 401 before calling AG-UI, and 403 when the key is disallowed for that agent), construct `serve` agents with `ownership: undefined` so per-request `authorization.ownership` scopes sessions, and pass optional `deps.ownership`/`principal` in `coding.ts`.
      - **Task 16.**
        - Task 16 assumed `governance` accepts `{ tool, decision, unless: { sandbox: true } }`, `observability` has an `exporter` config field and emits `tenantId` on spans, and `guardrail-packs` `"output-secrets"` redacts tool results by default; the code defines governance rules as `{ tools?, effects?, scopes?, ..., outcome: "allow" | "deny" | "approval" }` with no `unless` predicate (`packages/extensions/governance/README.md:30-45`), `observability` builds no exporter and emits no `tenantId` span attribute (`packages/extensions/observability/README.md:7`, `src/instrumentation.ts:149-203,421-436`; in-memory capture uses `createInMemoryTelemetry` + `createOpenTelemetryInstrumentation`), and `"output-secrets"` defaults to `stages: ["output"]` only (`packages/extensions/guardrail-packs/README.md:97`); Task 16 changes to use valid governance rules (enforcing `sandbox !== "none"` at startup for coding), wire `createInMemoryTelemetry()` in the scenario (recording tenant context at the host/scenario or asserting `prism.run_id` on spans + tenant on governance audit until Plan 273 adds tenant span attributes), and pass `{ id: "output-secrets", options: { stages: ["output", "tool_result"], action: "redact" } }` explicitly.
    - **Security, for the CHANGELOG.**
      - Commands executing **no** package or host code: `prism install` (`restore` runs `bun install --ignore-scripts --backend=copyfile` and verifies closure hashes without importing any package), `prism outdated` (manifest read + `pinnedFetch` registry metadata only, none with `--offline`), `prism trust list|forget` (user-scope `<PRISM_HOME>/trust.json`, `0o600`), `prism_scan_retired` / `prism-host-builder scan` (read-only scan contained to project root), `prism new host` (template write + optional `bun add --ignore-scripts`).
      - Commands executing package/host code under isolation/trust gates: `prism update` installs into a staging directory (`--ignore-scripts --backend=copyfile`) and imports the candidate definition only inside the scrubbed review child (`src/manifest/review-child.ts`, `REVIEW_ENV` allowlist, 60 s timeout, process-group kill) before `review()` acceptance swaps into the live managed directory; `prism doctor` imports project entries **only** when `trustProject` / `--trust-project` approves, runs on `createMockProvider` with outbound fetch guarded, and redacts reports without reading secret values; `prism_run_host` runs host factories in host-builder's filtered-env check child (`runner.ts`, 30 s timeout, process-group kill, `guardFetch`, redact-before-truncate) on `createMockProvider` only.
    - **(f) Verdict.**
      - **Tasks 2–16 proceed** with the adjustments above folded into their texts; no finding invalidates any task. All Phase 21 dependencies are complete in the tree.
      - **Corrections for other Phase 22 plans (269–277):**
        - **Plan 269** assumed `dispatchEvent`/`recordToLedger` live in `src/agent-session/session.ts:1210-1290`, AG-UI has no `close()`, and channels have no `drain()`; the code moved `dispatchEvent`/`recordToLedger` to `src/agent-session/session/events.ts:67-75,:85-108`, already exposes `AgUiHandler.close()` (`packages/hosts/ag-ui/src/handler.ts:112,178`, aborting rather than draining), and already exposes `handle.drain(opts)` on `createConnectionHandle` (`packages/hosts/channels/src/adapter-kit.ts:576-578`). Line shifts: `RunOptions :75-159`, `RunRecord :755-776`, `AgentEventRecord :781-793`, `ToolCallRecord :855-873`, `UsageRecord :888-899`, `SessionIndex :206-215`.
        - **Plan 270** assumed the OpenAPI 3.1 check is at `packages/tools/openapi/src/compile.ts:341-344`, Telegram is in `channels/src/telegram.ts:836`, and A2A `ListTasks`/push stubs are at `a2a/src/serve.ts:647-653`; the code places the OpenAPI version check at `compile.ts:499-501`, splits Telegram into `packages/hosts/channels/src/telegram/{adapter,api,connect,media,poller,webhook}.ts`, shifts `ChannelRuntimeOptions` to `types.ts:456-482`, and places A2A `ListTasks`/push stubs at `packages/hosts/a2a/src/serve.ts:270-277`.
        - **Plan 271** assumed pre-Phase-21 line numbers across `governance` and `manifest`; the code has `evaluateWithAudit` at `governance/src/index.ts:236-255`, `buildEvaluator` at `:184-208`, `PolicyEvaluator` at `policy/types.ts:60-64`, `mapInput` at `policy/opa.ts:146`, `matchesFields` at `hooks.ts:34-44`, `install` at `src/manifest/install.ts:428-497`, and `loadManifest` at `src/manifest/load.ts:113-194`. All Phase 21 contracts match cleanly.
        - **Plan 272** assumed `PERSISTENCE_SCHEMA_VERSION` is 13 (with plans 246/261 using 014–016), `AuditPageSource` at `audit-export.ts:75-77`, `HostKms` at `kms.ts:10-14`, and `SECRET_REF` at `src/packages/schema.ts:63`; the code already has `PERSISTENCE_SCHEMA_VERSION = 18` (`packages/extensions/store-codecs/src/persistence-schema.ts:11`, migrations `014`–`018` at `:1007-1027`), so Plan 269 Task 2 takes **019** and Plan 272's migrations start at **020 (020–022)**; `AuditPageSource` is at `audit-export.ts:84-86`, `HostKms` is at `packages/extensions/keyring/src/kms.ts:21-24`, `CredentialResolver` is at `src/contracts-core/resources.ts:66-70`, and `SECRET_REF` is at `src/packages/schema.ts:73`.
        - **Plan 273** assumed pre-Phase-21 line numbers; the code has `CostCatalog` at `src/contracts-core/content.ts:285-287`, `withCatalogCost` at `provider-round.ts:111-133`, `recordSessionUsage` at `session.ts:429-441`, `SessionLimits` at `run-limits.ts:114-120`, chat spans at `instrumentation.ts:464-506`, `aggregate.cost` at `evals/src/types.ts:332-337`, `assertEvaluationThreshold` at `threshold.ts:16-118`, and `RunFeedbackStore` at `persistence.ts:110-114`. All Phase 21 dependencies are landed.
        - **Plan 274** assumed `executeApprovedMutation` at `tool-helpers.ts:188-368`, one test caller of `scanAttachment`, unsplit `mcp/src/package.ts`, Bedrock lines at `provider.ts:110,132`/`index.ts:96`, and `domains` only in `apps/prism-agent/src/host/config.ts` and `web/src/native/fetch.ts`; the code split `executeApprovedMutation` across `tool-helpers.ts:286-528`, has **two** test callers of `scanAttachment` (`microsoft365-http.test.ts:215`, `path-containment.test.ts:89`), split MCP into `package.ts` (186 lines) + `trust-resolution.ts:18-125` + `connect.ts:50-237` (`bridge.ts` check at `:454`), places Bedrock at `packages/providers/bedrock/` (`index.ts:43,70,100`, `provider.ts:132-217`), split reference-host config into `config.ts:60` + `config-schema.ts:126` (`research.ts:49`), and wires `domains` across `web/src/obscura/web.ts` (`:49,142,198,260`), `firecrawl.ts`, and `service.ts` too.
        - **Plan 275** assumed `ReadPathSet` is not per-session yet and `GitOperations.apply` at `agent/git.ts:710-782` runs `git checkout -- .` on failure; the code already wires per-session `ReadPathSet` with `session.closed` cleanup (`agent/read-path-set.ts:34-39`, `coding/src/index.ts:200-213`, `read.ts:587,620,705` — Task 6 extends it with `{ size, mtimeMs }` + cap and enables it for `staleWrites`), and moved `apply` to `agent/git/tree.ts:166-232` (with `restoreAfterFailure` `:217-218` avoiding repo-wide reset); `buildAdapter` is at `sandbox.ts:96-115` and `file_changed` fires at `write.ts:152` and `edit.ts:308`.
        - **Plan 276** assumed the workflow `definitionHash` check lived inline in `resumeUnleased` (`run/main.ts:270-273`), `signalProcessGroupLadder` could be called directly by `sweepDriverRuns`, and pre-Phase-21 line numbers; the code moved the hash check to `loadForResume` (`run/main.ts:391-418`, check `:413-416`), already wires sibling abort in `runFanOutPool` (`nodes/fan-out.ts:32-121`), and types `signalProcessGroupLadder` (`src/driver-kit/process/signals.ts:48-61`) over a `ChildProcess` rather than a numeric `pgid` (Task 14 needs a numeric-pgid helper). Line shifts: `executeInterruptibly` (`src/tools.ts:351-402`), `ToolDefinition` (`contracts-protocol.ts:586-629`), `ToolEffectRecord` (`:678-695`), `driver.ts` spawn (`:279-284`), `createRunDirectory` (`materialize.ts:69-145`).
        - **Plan 277** assumed browser actions lived in `browser/src/tools.ts:42-60`, `chromium.launch` at `index.ts:82-102`, `native/fetch.ts` content-type sets at `:25-26`, and `withFetchCache` at `cache.ts:124-149`; the code places `ACTION_FIELDS`/`ACTION_NAMES` in `packages/tools/browser/src/act-fields.ts:76-97` (manager split across `session-registry.ts`, `action-queue.ts`, `page-registry.ts`, `manager.ts`), `chromium.launch` at `index.ts:141` (`relaunch :162-173`), `HTML_TYPES`/`TEXT_TYPES` at `native/fetch.ts:40-41` (branching `:102-115`), and `withFetchCache` at `cache.ts:146-212` with in-flight dedupe (`:153-190`) that Task 7's revalidation must integrate with.

- [x] Task 2: Roadmap amendment — Phase 22, post-0.15.0 features (docs only)
  - Acceptance Criteria:
    - Functional:
      - `roadmap.md` Part 4 gains **Phase 22 — Post-0.15.0 features** after Phase 21, with:
        - **Goal.** The feature suggestions of the 2026-12-05 non-memory review that fit the roadmap ship, each built on code that exists.
        - **Why.** The review checked each suggestion against the code (REPORT §7). Owner decision 2026-12-05: plan them, released after 0.15.0.
        - **Scope**, one outcome per part:
          - **A** — phase review and roadmap entry; host scaffolds (`prism new host`), a host CLI kit, typed host config, deployment recipes; `prism install`, `outdated`, `update` and `doctor`; persistent project trust; the reference host loads the manifest and gains an enterprise serve mode; host-builder behaviour checks and a retired-name scan.
          - **B** — host runtime surfaces: a run trace id end to end, sequence numbers on live events, an event reducer for UIs, pending-decision listing, session export and import between stores, graceful drain and health/readiness on every host handler, and the remaining remote, scheduler and MCP-server features.
          - **C** — channels and interop: channel health, per-platform Markdown and shared thread sessions; Microsoft Teams, per-workspace Slack install, approval cards; OpenAPI 3.0.x and `securitySchemes`; an OpenAI-compatible endpoint; A2A push notifications, `ListTasks` and card signature verification.
          - **D** — policy: argument-aware rules and a Cedar adapter, shadow mode, approvals that name the approver and bind to an argument digest, and package policy (allow-list, capability ceiling, provenance at `prism add`, SBOM, manifest change log).
          - **E** — enterprise stores: a tamper-evident ledger with tenant export, legal hold and retention as a subsystem, encryption at rest, secrets backends, and a Postgres row-level security option.
          - **F** — cost, observability and evals: the cost catalog on by default, per-tenant quotas and budgets, an OTLP preset and `gen_ai` attributes, resumable evals with cost and latency gates, report export and a review queue.
          - **G** — connectors and integrations: connector writes through kernel approvals with audit and dry-run, Bedrock IAM auth (owner-gated), RAG background indexing and incremental sync, MCP allow/deny with digest pinning and an organisation allow-list, and one egress policy for web and browser.
          - **H** — coding tools: a filesystem-isolating local sandbox, edit checkpoints and rewind, `apply_patch`, LSP navigation tools, stale-write detection, a repo map, structured test failures.
          - **I** — run budgets and workflows: tool result offload, per-tool budgets, hook time limits, workflow failure policy, speculative attempts, shared scratchpad, human-step deadlines, cross-process cancel, versioning, saga compensation, and a driver run sweep.
          - **J** — browser and web fetch: more browser actions, a remote CDP backend, idle context TTL; PDF and text types, batch fetch and ETag revalidation.
        - A part-to-plan table: A 268, B 269, C 270, D 271, E 272, F 273, G 274, H 275, I 276, J 277 (the only plan numbers in the phase body).
        - **Depends on.** Phase 20 complete and 0.15.0 published. Each part runs after the Phase 21 parts it builds on (named in its plan); Part A first.
        - **Out of scope / not planned.** Three suggestions conflict with "Out of scope" and are not planned: out-of-process packages ("Sandboxing or isolating package code"), any TUI (the kernel and the reference host; the host-builder-app event-reducer bullet's TUI example included), and vendor adapters for specific coding agents. First-party provider work stays owner-gated (Part G's Bedrock task). No Phase 22 plan bumps a version or publishes.
        - **Release.** Phase 22 ships in one or more releases after 0.15.0 whose version and timing the owner decides (recorded here as open until decided).
        - **Done.** Each of Parts A–J has its plan complete, every new surface has a test, an example where the plan names one, and docs; `release:gate` is green.
      - §2.7's **API** and **CLI** lists name `restore`, `outdated`, `update`, `doctor`, `createTrustStore`, and the commands `install`, `outdated`, `update`, `doctor`, `new package`, `new host`. The line at `:1778` ("Their scaffolding survives as `prism new package <name>`") gains "and `prism new host <shape>` for host scaffolds".
      - "Order" gains: Phase 22 follows Phase 20 (0.15.0 published) and Phase 21 Part A; each Phase 22 part runs after the Phase 21 parts its plan names; Part A first, then B–J in plan-number order unless a plan says otherwise.
      - The header's `Updated:` line names the 2026-12-05 owner decision for Phase 22 (earlier text stays as "Previously").
    - Performance: n/a — docs only.
    - Code Quality: Scope entries state outcomes, not tasks; no plan numbers in the phase body beyond the part-to-plan table; no finding ids in the roadmap.
    - Security: n/a — docs only.
  - Approach:
    - Documentation Reviewed:
      - `roadmap.md:1-10` (header), `:538-574` (§2.7), `:1778`, the Phase 20 and 21 entries plans 241 and 253 write, `:2591-2621` (Order), `:2632-2650` (Out of scope)
      - Plan 253 Task 2 (the Phase 21 entry), plan 225 Task 2
    - Options Considered:
      - Fold the features into Phase 21 — rejected: the owner separated hardening from features, and Phase 21 is findings only.
      - One roadmap entry per plan — rejected: ten plans would each start by editing the same section.
      - Plan the three out-of-scope suggestions behind an owner gate — rejected: the brief records them as not planned; a later roadmap change can open them.
    - Chosen Approach:
      - One Phase 22 entry written here; each later Phase 22 plan cites "roadmap Phase 22 Part X".
    - API Notes and Examples:
      ```markdown
      ### Phase 22 — Post-0.15.0 features
      **Goal.** The feature suggestions of the 2026-12-05 non-memory review that fit the roadmap ship, each built on code that exists.
      ```
    - Files to Create/Edit:
      - `roadmap.md`: header `Updated:` line, §2.7 API and CLI lists, the `:1778` line, Phase 22 entry, Order paragraph
    - References:
      - REPORT §7 intro (the three out-of-scope conflicts), REPORT §7.1–§7.3; owner decision 2026-12-05
  - Test Cases to Write:
    - none new; `bun test --timeout=0 src/__tests__/docs.test.ts`, `scripts/truth-current.test.mjs`, and `scripts/package-truth.test.mjs` stay green
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `roadmap.md`: as above
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-21):
    - **What changed.** `roadmap.md` only (pre-existing edit at `:2725` changing `scripts/phase24-truth.test.mjs` to `scripts/package-truth.test.mjs` preserved untouched):
      - Header `Updated:` line updated to **2026-12-21** naming the 2026-12-05 owner decision for **Phase 22, post-0.15.0 features** (and the three out-of-scope suggestions recorded as not planned); the prior **2026-12-10** entry stays as "Previously".
      - §2.7 **API** (`@arnilo/prism/manifest`) gains `restore`, `outdated`, `update`, `doctor`, and `createTrustStore`.
      - §2.7 **CLI** (`prism`) lists `add`, `remove`, `list`, `enable`, `disable`, `config`, `slot`, `verify` (re-checks integrity and config), `install`, `outdated`, `update`, `doctor`, `new package`, and `new host`.
      - Phase 4 scaffolding line extended with `and \`prism new host <shape>\` for host scaffolds`.
      - Added **Phase 22 — Post-0.15.0 features** after Phase 21 with Goal, Why, Scope (Parts A–J as outcomes), part-to-plan table (A `268` … J `277`), Depends on, Out of scope / not planned (out-of-process packages, any TUI including a TUI event-reducer example, vendor adapters; Part G Bedrock owner-gated; no version bump or publish), Release (open owner decision), and Done.
      - Added the Phase 22 ordering paragraph to `### Order`.
    - **Roadmap rules followed.** Scope entries state outcomes rather than tasks; no plan numbers appear in the Phase 22 body outside the part-to-plan table; no finding ids appear in `roadmap.md`; release version and timing are recorded as open; no version bump or publish.
    - **Checks** (`timeout 120 bun test --timeout=0 src/__tests__/docs.test.ts scripts/truth-current.test.mjs scripts/package-truth.test.mjs` → 96 pass, 2 pre-existing unrelated fail):
      - `scripts/package-truth.test.mjs`: 13 pass, 0 fail.
      - `scripts/truth-current.test.mjs`: 11 pass, 0 fail.
      - `src/__tests__/docs.test.ts`: 72 pass, 2 pre-existing unrelated fail (all `roadmap.md` assertions passed):
        - `docs_next_is_promoted`: `docs/limits.md:1040` carries `(plan 262 Task 8)` from commit `e6f4df4f`.
        - `examples_demos_run_to_completion_and_emit_no_secret`: `tsc -p examples/tsconfig.json` exits with 31 pre-existing `bun-types` TypeScript errors across 19 files (`fetch.preconnect` and `ReadableStream` mismatches in `packages/tools/web/src/native/fetch.ts:251` and `src/provider-kit/transport.ts:376`).
      - Both unrelated files were left untouched.

- [x] Task 3: Typed host config in the host kit — schema, secret refs, paths relative to the file
  - Acceptance Criteria:
    - Functional:
      - `@arnilo/prism-hosts/kit` exports `defineHostConfig<T>({ schema, paths?, defaults? })` and `loadHostConfig(definition, file, { env?, cwd? })` → `{ config: T, file, secrets }`.
        - `schema` is a JSON Schema in the kernel's supported subset; validation is the kernel's `validateJsonSchema` (`src/packages/schema.ts:450`). Errors are reported as `HostConfigError` (`ERR_PRISM_HOST_CONFIG`) naming the file and the JSON pointer of each failing field, never the value.
        - A field marked `"x-prism-secret": true` accepts only a ref (`SECRET_REF`, `src/packages/schema.ts:73`: `env:NAME` / `keyring:name`, enforced directly by `validateJsonSchema` at `src/packages/schema.ts:538-545` since `SECRET_REF` is not root-exported); a literal fails with `ERR_PRISM_HOST_CONFIG` naming the pointer and the accepted forms. `secrets.resolve(pointer)` resolves an `env:` ref through `createEnvRefCredentialResolver` (`src/credentials/env.ts:4`); a `keyring:` ref is handed to a resolver the host passes (`resolveRef`), and without one it fails with `CredentialUnavailableError`. The config object keeps the ref, so printing it never prints a secret.
        - `paths` is a list of JSON pointers (`/storePath`, `/workspace`, `/sandbox/image/dockerfile`); each relative string at those pointers resolves against the config file's directory. Absolute paths are unchanged. Pointers absent from the value are skipped.
        - `defaults` are applied before validation; `"$schema"` at the top level is allowed and stripped before calling `validateJsonSchema` (since `"$schema"` is not in `SUPPORTED_KEYWORDS`).
        - `writeHostConfigSchema(definition, out)` writes the schema as a JSON file for editors.
      - The reference host's loader (plan 266 Task 2's `host/config-schema.ts` and `loadHostConfig`) is rebuilt on `defineHostConfig`; its relative-path code and secret checks are deleted; `apps/prism-agent/prism-agent.schema.json` is written by `writeHostConfigSchema`. Its `HostStartError` text stays, wrapping `HostConfigError` (provide a sync helper or update sync callers/tests to `await`; preserve `":memory:"` and bare `PATH` binaries `web.obscuraBinary`/`external.binary` by keeping bare-binary fields out of `paths` and handling `":memory:"` in post-processing; keep package-owned secret fields unmarked in `prism-agent`'s schema or update `secrets.test.ts:53-54`; align `host-config.test.ts:242-254` error assertions as needed; and change `apps/prism-agent/package.json:21` `"@arnilo/prism-hosts"` from `"^0.15.0"` to `"workspace:*"`).
    - Performance: One schema walk and one pointer pass at load.
    - Code Quality: No new kernel schema keyword: relative paths are named by pointers, not by `x-prism-path`. The kit module imports only `@arnilo/prism` public exports and `node:path`/`node:fs/promises`.
    - Security: Secret fields hold refs only; `HostConfigError` messages carry pointers, not values; a literal secret test asserts the value appears in no error and no `inspect` output.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/schema.ts:63`, `:73-95`, `:205-240`, `:450-490`; `src/credentials/env.ts`; `src/credentials/errors.ts`
      - Plan 266 Task 2 (`apps/prism-agent/src/host/config.ts`, `config-schema.ts`); plan 262 Task 2 (`packages/hosts/kit/`)
      - host-builder-app feature bullet "Typed host config"; REPORT §7.1 row
    - Options Considered:
      - A kernel `x-prism-path` schema keyword — rejected: a kernel contract change for a host concern; a pointer list does the same in the host library.
      - A new `@arnilo/prism-hosts/config` subpath — rejected: one more entry point for three functions every host kit user also imports; the kit is the shared host library.
      - Put it in `@arnilo/prism-hosts/cli` (Task 4) — rejected: servers and workers read config too, and a server should not import CLI code.
    - Chosen Approach:
      - Three functions in the kit over the kernel validator and env resolver; the reference host is the first caller.
    - API Notes and Examples:
      ```ts
      import { defineHostConfig, loadHostConfig } from "@arnilo/prism-hosts/kit";
      const Config = defineHostConfig<{ storePath: string; slackToken: string }>({
        schema: { type: "object", additionalProperties: false, required: ["storePath", "slackToken"],
          properties: { storePath: { type: "string" }, slackToken: { type: "string", "x-prism-secret": true } } },
        paths: ["/storePath"],
      });
      const { config, secrets } = await loadHostConfig(Config, "./host.json");
      const token = await secrets.resolve("/slackToken");
      ```
    - Files to Create/Edit:
      - `packages/hosts/kit/src/config.ts`, `packages/hosts/kit/src/__tests__/config.test.ts`: new; `packages/hosts/kit/src/index.ts`, `packages/hosts/kit/src/errors.ts`
      - `apps/prism-agent/src/host/{config,config-schema}.ts`, `apps/prism-agent/package.json` (`"@arnilo/prism-hosts": "workspace:*"`), `apps/prism-agent/scripts/write-config-schema.ts`, `apps/prism-agent/src/__tests__/host-config.test.ts` (existing cases keep their accept/refuse outcomes; error-string assertions aligned as needed)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: `bun scripts/release.mjs gate --update-baseline` (additive; diff in the task note)
      - `packages/hosts/host-builder/data/api.json`, `errors.json`: `bun scripts/host-builder-index.mjs`
      - `packages/hosts/kit/README.md`, `apps/prism-agent/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.1 "Typed host config"; host-builder-app feature bullet "Typed host config"; plan 266 Task 2
  - Test Cases to Write:
    - `relative_path_pointer_resolves_against_config_file`: file in `/tmp/x/host.json`, `storePath: "s.db"`, cwd elsewhere → `/tmp/x/s.db`.
    - `literal_in_secret_field_is_refused_without_echo`: the error names `/slackToken` and does not contain the literal.
    - `env_ref_resolves_through_the_kernel_resolver`; `keyring_ref_without_resolver_fails_closed`.
    - `schema_error_names_file_and_pointer`.
    - `unknown_key_is_refused` (`additionalProperties: false`).
    - `written_schema_matches_definition`.
    - The reference host's `host-config.test.ts` cases pass unchanged in outcome.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — three kit exports and an error code
    - Docs pages to create/edit:
      - `packages/hosts/kit/README.md`: "Host config" section with the example, the secret rule and the path rule
      - `apps/prism-agent/README.md`: config loads through the kit (one line)
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no (the kit is already indexed by plan 262)
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-21):
    - **What changed.**
      - `packages/hosts/kit/src/errors.ts`: added `HostConfigIssue` and `HostConfigError` (`code: "ERR_PRISM_HOST_CONFIG"`, `file`, `issues`). Not added to `CALLER_ERROR_CODES` (startup config error, not an HTTP caller error).
      - `packages/hosts/kit/src/config.ts` (new) and `packages/hosts/kit/src/index.ts`: added `defineHostConfig`, `loadHostConfig`, `writeHostConfigSchema`, `HostConfigSchema`, `HostConfigDefinitionOptions`, `HostConfigDefinition`, `HostConfigSecretRefResolver`, `LoadHostConfigOptions`, `HostConfigSecrets`, and `LoadedHostConfig`. Uses only `@arnilo/prism` public exports (`validateJsonSchema`, `createEnvRefCredentialResolver`, `CredentialUnavailableError`, and types), `node:fs/promises`, `node:path`, and `./errors.js`. Strips top-level `"$schema"` from both the schema and parsed config before calling `validateJsonSchema`, deep-merges `defaults` before validation, rejects invalid JSON without echoing `SyntaxError.message`, resolves relative `paths` JSON pointers against `dirname(file)`, leaves secret refs on `config`, and resolves `env:` refs via `createEnvRefCredentialResolver` and `keyring:` refs via `options.resolveRef` (throwing `CredentialUnavailableError` when unset or no resolver).
      - `packages/hosts/kit/src/__tests__/config.test.ts` (new): 10 tests covering relative path pointers, literal secret refusal without echo, `env:` resolution, `keyring:` fail-closed and resolver paths, schema errors with file/pointer, unknown keys, `defaults` and top-level `"$schema"`, `writeHostConfigSchema`, non-secret/absent secret pointers, and malformed JSON / missing file without echo.
      - `apps/prism-agent/package.json`: updated `"@arnilo/prism-hosts"` from `"^0.15.0"` to `"workspace:*"`.
      - `apps/prism-agent/src/host/config-schema.ts`: exports `hostConfigDefinition = defineHostConfig<HostConfig>({ schema: hostConfigSchema, paths: ["/storePath", "/workspace", "/external/profilesRoot"], title: "prism-agent.json" })`, keeps `closed()` stripping `x-prism-*` so `secrets.test.ts` continues passing literal `web.apiKey` through to the package, and drops `hostConfigSchemaFile()`.
      - `apps/prism-agent/src/host/config.ts`: rebuilt async `loadHostConfig(path)` on `@arnilo/prism-hosts/kit`'s `loadHostConfig`, wrapping `HostConfigError` in `HostStartError` (with original error messages preserved via `describe(issue)` and `cause: HostConfigError`), keeping `":memory:"` preservation and `binaryFrom()` for bare `PATH` binaries (`web.obscuraBinary`, `external.binary`).
      - `apps/prism-agent/scripts/write-config-schema.ts`: uses `writeHostConfigSchema(hostConfigDefinition, ...)`; `apps/prism-agent/prism-agent.schema.json` remained byte-for-byte identical.
      - Updated all `apps/prism-agent` callers/tests to `await loadHostConfig(...)`: `src/cli/with-agent.ts` (`readHostConfig` async, rethrows `HostStartError` directly), `bin/remote-worker.ts`, `src/scenarios/headless-approval.ts`, `src/__tests__/host-config.test.ts` (also checks `cause instanceof HostConfigError`, `ERR_PRISM_HOST_CONFIG`, `:memory:`, and `writeHostConfigSchema`), `coding-sandbox.test.ts`, `conversational-memory.test.ts`, `hooks-trust.test.ts`, `long-job.test.ts`, and `secrets.test.ts`.
      - Docs & changelog: added "Host config" section to `packages/hosts/kit/README.md`, updated the config paragraph in `apps/prism-agent/README.md`, and added an entry under `## [Unreleased]` → `### Added` in `CHANGELOG.md`.
    - **Compat baseline diff (`scripts/compat-baseline/arnilo__prism-hosts.txt`).**
      - Purely additive under `./kit` from Task 3 (the `./kit clipUtf8` reexport line and edits in other baseline files were pre-existing uncommitted plan 267 changes in the working tree):
        - `+./kit HostConfigDefinition`
        - `+./kit HostConfigDefinitionOptions`
        - `+./kit HostConfigError`
        - `+./kit HostConfigIssue`
        - `+./kit HostConfigSchema`
        - `+./kit HostConfigSecretRefResolver`
        - `+./kit HostConfigSecrets`
        - `+./kit LoadHostConfigOptions`
        - `+./kit LoadedHostConfig`
        - `+./kit defineHostConfig`
        - `+./kit loadHostConfig`
        - `+./kit writeHostConfigSchema`
    - **Host-builder indexes (`packages/hosts/host-builder/data/`).**
      - `bun scripts/host-builder-index.mjs` wrote `{"prismVersion":"0.15.0","packages":7,"errors":609,"errorsWithoutMeaningOrSample":206,"examples":122,"files":3,"sources":133}` (and `--check` exited 0: `fresh`).
      - `ERR_PRISM_HOST_CONFIG` indexed with `package: "@arnilo/prism-hosts"`, `file: "packages/hosts/kit/src/errors.ts"`, `line: 116`, `errorClass: "HostConfigError"`, and full JSDoc `meaning`.
      - Extra churn in `api.json`, `errors.json`, and `examples.json` reflects pre-existing uncommitted working-tree changes from earlier tasks (e.g., `examples/memory-and-wiki.ts`, `src/agent-session/session/append.ts`).
    - **Verification.**
      - `bun apps/prism-agent/scripts/write-config-schema.ts --check` → exit 0.
      - `bun test --timeout=0 packages/hosts/kit/src/__tests__/config.test.ts packages/hosts/kit/src/__tests__/errors.test.ts` → 13 pass, 0 fail (and re-run of `config.test.ts` after `HostConfigSchema` type tweak → 10 pass, 0 fail).
      - `bun run --filter @arnilo/prism-hosts test` → 1314 pass, 2 skip, 0 fail.
      - `bun run --filter @arnilo/prism-agent test` → 108 pass, 1 skip, 0 fail.
      - `bun test --timeout=0 src/__tests__/reference-host-boundary.test.ts scripts/no-bare-swallow.test.mjs` → 8 pass, 0 fail.
      - `bun run --filter @arnilo/prism-hosts typecheck` → exit 0; `bun run --filter @arnilo/prism-agent typecheck` → exit 0.
      - `bun run typecheck` → `build:core`, `@arnilo/prism-ai`, `@arnilo/prism-knowledge`, `@arnilo/prism-hosts`, `@arnilo/prism-tools`, `@arnilo/prism-memory-system`, and `@arnilo/prism-agent` all exited 0; failed only on pre-existing unrelated `bun-types` mismatches in `@arnilo/prism-extensions` (`preconnect`, `SQLQueryBindings`, `ReadableStream`).
      - `runGates({ release, version: "0.15.0", updateBaseline: false, skipTarball: true, packageName: "@arnilo/prism-hosts" })` → `{ version: "0.15.0", updated: false, packages: 7 }`.
      - `bun scripts/release.mjs gate --update-baseline` stopped before `runGates` in pre-existing `checkReleaseEvidence` (`@arnilo/prism-ai/{anthropic,bedrock} suite: missing from coverage artifact`, `PRISM_TEST_POSTGRES_URL not set`); baseline was updated and re-checked directly via `runGates` (`scripts/release-gates.mjs`).
    - **Findings affecting later tasks.**
      - `CredentialResolver.resolve(ref, ctx)` requires a second `CredentialContext` argument (`{}` works because all fields are optional); `loadHostConfig` passes `{}`.
      - `HostConfigSchema = JsonSchema & { readonly $schema?: string }` allows TypeScript callers to include a top-level `$schema` without casting.

- [x] Task 4: The host CLI kit — `@arnilo/prism-hosts/cli`
  - Acceptance Criteria:
    - Functional:
      - New host library subpath `@arnilo/prism-hosts/cli` (`packages/hosts/cli/`, `kind: "library"`) exports:
        - `createJsonlWriter(stream = process.stdout)` → `{ write(value): Promise<void>; end(): Promise<void> }`: one JSON line per value; when `stream.write` returns `false` it awaits `drain` before the next line; `end()` resolves after the last byte is flushed.
        - `HOST_EXIT_CODES` (`ok 0`, `failed 1`, `usage 2`, `suspended 3`, `sigint 130`, `sigterm 143`) and `exitCodeFor(terminal)` for the kernel's terminal statuses; hosts extend it with their own codes above 3 (the reference host keeps its code 4).
        - `runHostCommand({ open, body, out, err?, signals = ["SIGINT", "SIGTERM"], onSignal = "abort", exitLineTo = "stdout", exitLine, exit? })`: opens the agent, creates one `AbortController`, installs signal listeners for the command's life, provides `defer()` LIFO cleanup (used by `recover`, `acp`, `schedule`), runs `body({ agent, signal, out, defer })`, writes the host's exit line (`stdout` or `stderr-once-open`) for every outcome (and errors via `err`/`writeError`), disposes the agent in `finally`, and returns the exit code. With `onSignal: "abort"` the first signal aborts the run through the kernel and exits 130/143 after dispose (`"stop"` stops cleanly for long-running loops like `schedule`); a second signal invokes the injectable `exit` callback (defaulting to `process.exit(code)`) at once with the same code. A `UsageError` it exports maps to 2.
        - `parseDecisionArgs(values)` for `--decision <approvalId>=allow|deny|allow-run|deny-run` → `Decision[]` (extending `args.ts`'s `allow|deny` with `allow-run|deny-run` as new kit behavior), refusing an unknown outcome or an empty id with `UsageError`.
        - `streamRun(out, events)` → the terminal status, writing each event as a JSONL line.
      - The reference host's `cli/with-agent.ts`, `jsonl.ts`, the decision parsing in `args.ts` and the general part of `exit-codes.ts` (plan 266 Task 1) are deleted; `run`, `resume`, `recover`, `acp`, `schedule` and `bin/remote-worker.ts` use the kit. Its own exit code 4 (citation verify) and agent names stay in the app.
      - On normal and first-signal exits, the kit sets `process.exitCode` and returns; it never calls `process.exit` (only the second-signal escape hatch uses the injectable `exit` callback).
    - Performance: Backpressure waits only when the pipe is full.
    - Code Quality: The kit has no dependency on another host subpath and no reference-host opinion; plan 266 Task 1's tests move with the code and keep their names.
    - Security: An interrupted run is aborted through the kernel, so tool children are killed by their package's abort path; the exit line carries only the code.
  - Approach:
    - Documentation Reviewed:
      - Plan 266 Task 1 (`apps/prism-agent/src/cli/with-agent.ts` and its tests); `apps/prism-agent/src/cli/{resume,jsonl,exit-codes,args}.ts`; `apps/prism-agent/bin/prism-agent.ts:1-30`
      - `scripts/bundles.json` hosts entry, `packages/hosts/package.json` `exports`/`files`, plan 262 Task 2 (how a library subpath is added)
      - Node stream `write`/`drain` semantics as Bun implements them (plan 266 Task 1 records the check)
    - Options Considered:
      - Keep the helper in the reference host — rejected: the reference host is not an API (§2.13); host builders copy it today.
      - Put the CLI kit in `@arnilo/prism-hosts/kit` — rejected: a server host would load signal and stdout code it never uses; separate entry points are how the hosts bundle keeps load cost per subpath.
      - Put it in the kernel — rejected: process signals and stdout framing are host concerns (references/prism.md §1).
    - Chosen Approach:
      - A small library subpath with the tested shape plan 266 Task 1 produced.
    - API Notes and Examples:
      ```ts
      import { createJsonlWriter, runHostCommand, streamRun, exitCodeFor } from "@arnilo/prism-hosts/cli";
      const out = createJsonlWriter();
      process.exitCode = await runHostCommand({
        open: () => createMyAgent(),
        out,
        exitLine: (code) => ({ type: "my-host.exit", code }),
        body: async ({ agent, signal }) => exitCodeFor(await streamRun(out, (await agent.session()).stream(prompt, { signal }))),
      });
      ```
    - Files to Create/Edit:
      - `packages/hosts/cli/src/{index,jsonl,exit,run,decisions}.ts`, `packages/hosts/cli/src/__tests__/{jsonl,run,decisions}.test.ts`, `packages/hosts/cli/README.md`, `packages/hosts/cli/LICENSE`, `packages/hosts/cli/bunfig.toml`: new
      - `scripts/bundles.json` (hosts subpath row), `packages/hosts/package.json` (`exports`, `files`, **`scripts.test`**), `packages/hosts/README.md`, `scripts/e2e-coverage.json` (add `./cli` row), `scripts/e2e-coverage.test.mjs` (`summary.total` 93 → 94), `scripts/hosts-bundle.test.mjs` (add `cli_subpath_is_packed_and_importable`; note `scripts/bundles.test.mjs`, `scripts/bundles-packed.test.mjs`, and `src/__tests__/packaging.test.ts` derive subpaths dynamically)
      - `apps/prism-agent/src/cli/{run,resume,recover,acp,schedule,args,exit-codes}.ts`, `apps/prism-agent/bin/{prism-agent,remote-worker}.ts`; delete `apps/prism-agent/src/cli/{with-agent,jsonl}.ts`
      - `apps/prism-agent/src/__tests__/cli-exit-and-signals.test.ts` (plan 266's; imports updated)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: regenerate (additive)
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/index.md`, `docs/host.md` ("building your own host" points at the kit and the CLI kit), `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`
    - References:
      - REPORT §7.1 "Host kit and host CLI kit" (CLI half); host-builder-app feature bullet "Host CLI kit"; plan 266 Task 1
  - Test Cases to Write:
    - `jsonl_writer_waits_for_drain_and_loses_nothing`: a 3 MB stream through a slow reader ends with the exit line (plan 266's probe test, moved).
    - `first_signal_aborts_disposes_and_returns_130`; `second_signal_exits_immediately`.
    - `every_outcome_writes_the_exit_line` (completed, failed, suspended, thrown).
    - `decision_args_refuse_unknown_outcome`.
    - `kit_never_calls_process_exit` (a spy on `process.exit`).
    - `cli_subpath_is_packed_and_importable`.
    - `bun run --filter @arnilo/prism-agent test` stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new host library subpath
    - Docs pages to create/edit:
      - `packages/hosts/cli/README.md`: new, package page structure (what it is for, each export with an example, failure behavior)
      - `docs/index.md`: link the subpath under "Host libraries"
      - `docs/host.md`: point at the CLI kit
      - `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: yes — the new `@arnilo/prism-hosts/cli` entry
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-21):
    - **What changed.**
      - Created `packages/hosts/cli/` (`@arnilo/prism-hosts/cli`, `kind: "library"`): `LICENSE`, `bunfig.toml`, `README.md`, `src/exit.ts` (`HOST_EXIT_CODES`, `HostSignal`, `HostTerminalStatus`, `signalExitCode`, `exitCodeFor`, `UsageError`), `src/jsonl.ts` (`createJsonlWriter`, `JsonlWriter` — ordered writes awaiting `drain` when `stream.write` returns `false`, idempotent `end()` using `stream.write("", cb)` on `stdout`/`stderr` and `end()` + `finish`/`close` on custom `Writable` streams, rejection isolation using `ignore(...)` from `@arnilo/prism/util`), `src/decisions.ts` (`parseDecisionArgs`, `DecisionOutcomeFlag` — `allow|deny|allow-run|deny-run` with `Object.hasOwn` lookup and `UsageError` on empty/blank id, missing `=`, or unknown outcome), `src/run.ts` (`runHostCommand`, `streamRun`, and supporting types — LIFO `defer()` cleanup, `onSignal: "abort" | "stop"`, `exitLineTo: "stdout" | "stderr-once-open"`, optional `exitLine`, `ERR_PRISM_HOST_CONFIG` and `UsageError` → `2`, integer `exitCode` pass-through, injectable 2nd-signal `exit` escape hatch; never calls `process.exit` or mutates `process.exitCode` on normal or 1st-signal paths), and `src/index.ts`. Zero dependency on any other `@arnilo/prism-hosts` subpath or protocol SDK.
      - Added unit tests in `packages/hosts/cli/src/__tests__/{jsonl,decisions,run}.test.ts` (12 tests).
      - Wired `./cli` into `packages/hosts/package.json` (`exports`, `files`, `scripts.test`), `packages/hosts/README.md`, `scripts/bundles.json`, `scripts/e2e-coverage.json`, `scripts/e2e-coverage.test.mjs` (`summary.total` 93 → 94), and `scripts/hosts-bundle.test.mjs` (`cli_subpath_is_packed_and_importable`).
      - Refactored `apps/prism-agent` to use `@arnilo/prism-hosts/cli`: deleted `apps/prism-agent/src/cli/{with-agent,jsonl}.ts`, moved reference-host-specific helpers (`HostIO`, `RunDeps`, `configFile`, `readHostConfig`, `openAgent`, `prismAgentExitLine`) into `src/cli/agents.ts`, slimmed `src/cli/exit-codes.ts` to keep only citation verdict exit code `4`, replaced local `UsageError`/`DecisionArg`/`decision()` in `src/cli/args.ts` with `parseDecisionArgs` and `UsageError` (so `ResumeArgs.decisions` is `readonly Decision[]`), rewired `run`, `resume`, `recover`, `acp`, `schedule`, `bin/prism-agent.ts`, and `bin/remote-worker.ts` (omitting `out`/`exitLine` so stdout stays strictly `prism.remote/1`), and updated `src/__tests__/{cli-exit-and-signals,cli,host-wiring}.test.ts` and `src/scenarios/one-shot-golden.ts`.
      - Updated `docs/index.md`, `docs/host.md`, `CHANGELOG.md`, and `packages/hosts/CHANGELOG.md`.
    - **Compat baseline diff (`scripts/compat-baseline/arnilo__prism-hosts.txt`).**
      - Purely additive 19 lines under `./cli`:
        - `+./cli DecisionOutcomeFlag`
        - `+./cli DisposableAgent`
        - `+./cli HOST_EXIT_CODES`
        - `+./cli HostCommandContext`
        - `+./cli HostCommandScope`
        - `+./cli HostExitLineTarget`
        - `+./cli HostSignal`
        - `+./cli HostSignalMode`
        - `+./cli HostTerminalStatus`
        - `+./cli JsonlWriter`
        - `+./cli RunHostCommandOptions`
        - `+./cli SignalSource`
        - `+./cli UsageError`
        - `+./cli createJsonlWriter`
        - `+./cli exitCodeFor`
        - `+./cli parseDecisionArgs`
        - `+./cli runHostCommand`
        - `+./cli signalExitCode`
        - `+./cli streamRun`
      - Existing `./kit` diff rows in the working tree are from Task 3 / pre-existing uncommitted plan 267 work.
    - **Host-builder indexes (`packages/hosts/host-builder/data/`).**
      - `bun scripts/host-builder-index.mjs` wrote `{"prismVersion":"0.15.0","packages":7,"errors":609,"errorsWithoutMeaningOrSample":206,"examples":122,"files":3,"sources":133}` and `--check` reported `fresh`.
    - **Verification.**
      - `bun test --timeout=0 packages/hosts/cli/src/__tests__/{jsonl,decisions,run}.test.ts` → 12 pass, 0 fail (re-run of `run.test.ts` after typing fix → 6 pass, 0 fail).
      - `bun run --filter @arnilo/prism-hosts test` → 1326 pass, 2 skip, 0 fail across 165 files.
      - `bun run --filter @arnilo/prism-agent test` → 108 pass, 1 skip, 0 fail across 26 files.
      - `bun test --timeout=0 scripts/bundles.test.mjs scripts/hosts-bundle.test.mjs src/__tests__/reference-host-boundary.test.ts scripts/no-bare-swallow.test.mjs` → 21 pass, 0 fail (including `cli_subpath_is_packed_and_importable`).
      - `bun run --filter @arnilo/prism-hosts typecheck && bun run --filter @arnilo/prism-agent typecheck` → exit 0.
      - `bunx biome check packages/hosts/cli apps/prism-agent/src/cli apps/prism-agent/bin` → 18 files checked, clean.
      - `node scripts/e2e-coverage-gate.mjs --json` → `total: 94, covered: 89, pending: 5`, zero errors on `./cli` (only two pre-existing unrelated errors: unannotated `@arnilo/prism-hosts|./kit` and missing `packages/tools/coding/src/security/__tests__/approval.test.ts`).
      - `runGates({ release, version: "0.15.0", updateBaseline: false, skipTarball: true, packageName: "@arnilo/prism-hosts" })` → `{"version":"0.15.0","updated":false,"packages":7}`.
    - **Findings affecting later tasks.**
      - Callers (`bin/*.ts`) assign `process.exitCode = await runHostCommand(...)`; `runHostCommand` intentionally returns the exit code without mutating `process.exitCode` so in-process tests remain isolated.
      - Stdio protocol binaries (`acp`, `remote-worker`) pass `exitLineTo: "stderr-once-open"` or omit `out`/`exitLine` so `stdout` is reserved for protocol frames.

- [x] Task 5: `prism new host` — the command, and the CLI and job-worker shapes
  - Acceptance Criteria:
    - Functional:
      - `prism new host <shape> <name> [--dir <path>] [--no-install] [--deploy]` scaffolds a host project. This task ships shapes `cli` and `worker`; Task 6 adds `server` and `slack`. An unknown shape fails with `UsageError` listing the shapes. Until Task 7 supplies deployment recipes, `--deploy` returns a usage error before writing files.
      - Each shape writes `package.json` (no `@arnilo/*` version pinned in the template), `tsconfig.json`, `host.json` (a typed host config from Task 3, secrets as `env:` refs), `src/config.ts` (`defineHostConfig`), `src/agent.ts` (a `createAgent` factory taking a model, with `@arnilo/prism-extensions/approval` and `store-sqlite`), `src/main.ts`, `src/__tests__/host.test.ts` (one scripted turn on `createMockProvider`, asserting the run completes and the exit line), `README.md`, `.gitignore`.
        - `cli`: `src/main.ts` uses `runHostCommand` and `parseDecisionArgs` (Task 4) for `run <prompt>` and `resume --session <id> --decision …`.
        - `worker`: a job worker on `@arnilo/prism-hosts/headless`'s scheduler (one schedule from `host.json`, `onError` from plan 247 Task 5), stopping on SIGTERM through `runHostCommand`.
      - Unless `--no-install`, the command checks `isBun` (since `dispatch` routes `"new"` before the `!isBun` guard at `src/cli-manifest.ts:147-148`) and runs `bun add --ignore-scripts` for the shape's dependencies (`@arnilo/prism`, `@arnilo/prism-hosts`, `@arnilo/prism-extensions`, and the shape's extras) in the new directory, so the versions are the latest whose peer ranges accept each other; then prints `bun test` and `bunx tsc --noEmit` as next steps.
      - Refuses a non-empty directory (as `prism new package` does); writes with `wx`.
      - Templates live in `templates/host-cli/` and `templates/host-worker/`, shipped in the `@arnilo/prism` tarball (`package.json` `files` already ships `templates/`). Every `.tmpl` must emit only `bun` commands (no `npm`) and use `bun:test` (not `node:test`) to pass `scripts/tooling-gate.test.mjs:239-253,450-483`.
      - **Typecheck gate.** `scripts/host-templates.test.mjs` (new, in `bun run test`) scaffolds each shape into a temp directory with `--no-install`, links the workspace packages into it, and runs `tsc --noEmit` and the shape's `bun test`; a template that does not compile or whose test fails fails the gate.
    - Performance: Scaffolding writes about ten files; the gate's per-shape time is recorded in the task note and kept under the release gate's stage budget (Task 1 (e)).
    - Code Quality: The template table generalises `TEMPLATE_FILES` (`src/cli-manifest.ts:275-292`) into one map per shape; `{{name}}` substitution is shared with `newPackage`. No host code is generated that the kit already provides.
    - Security: The generated host loads `approval` and refuses `approval: "auto"` without a sandbox (the rule plan 266 Task 3 set for the reference host); secrets are refs; the generated `.gitignore` covers `.env`, `*.db` and `node_modules`.
  - Approach:
    - Documentation Reviewed:
      - `src/cli-manifest.ts:136-160` (`dispatch`), `:273-345` (`newPackage`, template maps); `templates/package/`, `templates/README.md`
      - Plan 266 Task 7 (four templates deleted; `templates/README.md` says host scaffolds come from `prism new host`)
      - `packages/hosts/headless/README.md` (scheduler), plan 247 Task 5 (`onError`)
      - `src/mock-provider.ts` (`createMockProvider`), `src/testing/index.ts:10`
    - Options Considered:
      - Put the scaffolder in host-builder (`prism-host-builder new`) — rejected: a person starting a host has `@arnilo/prism` and no host-builder; `prism new package` is the established entry and §2.7 lists scaffolding under the kernel CLI. host-builder's skill points at `prism new host` instead.
      - Pin `@arnilo/*` versions in the template from the kernel's version — rejected: the bundles are on separate version lines; `bun add` resolves compatible ones.
      - All four shapes in one task — rejected: `server` and `slack` depend on the AG-UI and channels libraries and their own tests; one task per pair keeps each reviewable.
    - Chosen Approach:
      - Extend `prism new` with a `host` kind and per-shape template trees, under a gate that compiles and tests every shape.
    - API Notes and Examples:
      ```bash
      prism new host cli support-bot --dir ./support-bot
      cd support-bot && bun test && bunx tsc --noEmit
      ```
    - Files to Create/Edit:
      - `src/cli-manifest.ts` (`new host`, usage text, `parse` flags `--no-install`, `--deploy`), `src/manifest/install.ts` (share the internal Bun subprocess helper)
      - `templates/host-cli/**`, `templates/host-worker/**`: new; `templates/README.md`
      - `scripts/host-templates.test.mjs`: new; `scripts/run-all-tests.mjs` (gate list)
      - `src/__tests__/cli-manifest.test.ts` — usage and refusal cases
      - `src/__tests__/packaging.test.ts` (update the `["package", "provider"]` assertion at `:210-217`), `scripts/packaging-current.test.mjs`: the tarball holds the new template trees
      - `packages/hosts/host-builder/skills/prism-host-builder/SKILL.md` (start a host with `prism new host`)
      - `docs/manifest.md` (CLI table), `docs/host.md` (starting a host), `CHANGELOG.md`
    - References:
      - REPORT §7.1 "`prism new host <shape>`"; host-builder-app feature bullet "`prism new host <shape>`"; plan 266 Task 7; REPORT §6.2 (the dead `templates/` trees)
  - Test Cases to Write:
    - `new_host_cli_and_worker_typecheck_and_pass_their_test` (the gate).
    - `new_host_unknown_shape_lists_shapes`.
    - `new_host_refuses_non_empty_dir`.
    - `new_host_no_install_runs_no_bun`.
    - `scaffolded_secrets_are_refs` (the generated `host.json` validates with Task 3 and holds no literal).
    - `packed_kernel_ships_host_templates`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a CLI command
    - Docs pages to create/edit:
      - `docs/manifest.md`: `prism new host` row in the CLI table
      - `docs/host.md`: "Start a host" with the command
      - `templates/README.md`: the host templates
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-21):
    - Added the `cli` and `worker` scaffolds and shared the exclusive template writer with `prism new package`. The install path calls Bun with `--ignore-scripts` and unversioned bundle names. The offline path and existing-directory refusal are covered by CLI tests.
    - Both projects load typed `host.json`, reject literal credentials and automatic approval, and persist sessions in SQLite. The CLI streams runs and resumes via the CLI kit. The worker persists a single cron schedule, reports scheduler error phases, and drains on SIGTERM. Editing a persisted schedule requires a new `storePath` in this starter because the scheduler has no in-place update API.
    - The generated TypeScript configs use the shipped scoped Bun and SQLite declarations. Loading the full Bun globals caused type conflicts in the published SDK source. Both declaration files were verified in their bundle tarballs. No public exports moved.
    - The scaffold gate is part of `bun run test`. Both projects passed `tsc --noEmit` and their scripted tests, with 2.29 s for CLI and 2.01 s for worker in the final run. The worker test verified the persisted firing completed before the exit line.
    - The manifest CLI suite passed all 14 tests using a writable temporary Bun cache. The Bun-only scaffold checks, focused packaging assertions, and 29 runner, kernel-boundary, and error-handling checks passed. `bun run build` and targeted Biome checks passed. Both shapes were generated from the packed kernel.
    - The workspace-wide `bun run typecheck` reported existing Bun type conflicts in the extensions workspace, including fetch and SQLite bindings. The broader tooling run also reported an existing Telegram import assertion failure. Installation arguments were verified with a local stub. Live registry installation was not exercised.
    - Tasks 6 and 7 still add the remaining shapes and deployment files.

- [x] Task 6: `prism new host` — the server (AG-UI over HTTP) and Slack bot shapes
  - Acceptance Criteria:
    - Functional:
      - Shape `server`: `src/main.ts` serves the agent with `@arnilo/prism-hosts/ag-ui`'s `createAgUiHandler` (which owns its internal kit session registry) on `Bun.serve`, behind the kit's `hostOriginGate` and a bearer token from a `host.json` secret ref, and ownership from the token's mapped principal. When plan 269 Task 8 has landed, the template also mounts `/healthz` and `/readyz` and drains on SIGTERM; until then it closes the server on SIGTERM. Its test sends one AG-UI run request over `fetch` to an in-process server on the mock provider and asserts the SSE stream ends with `RUN_FINISHED`.
      - Shape `slack`: `src/main.ts` serves the agent through `@arnilo/prism-hosts/channels`'s Slack adapter (Socket Mode), the bot and app tokens as refs, with approvals routed to the channel's approval store. Its test drives the adapter through a local `SlackSocket` + `fetch` stub injected via `SlackConnectOptions.{webSocket,fetch}` (or `handle.handleVerified`; `@arnilo/prism-hosts/channels` exports no fake transport) for one message and one reply on the mock provider; no network.
      - Both shapes are added to `scripts/host-templates.test.mjs`.
    - Performance: as Task 5.
    - Code Quality: The server shape uses only kit, AG-UI and kernel public exports; no copy of kit code is generated.
    - Security: The server binds `127.0.0.1` by default and refuses to start with an empty token; the Slack shape refuses literal tokens (Task 3).
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/ag-ui/README.md`, `packages/hosts/ag-ui/src/handler.ts:129-190` (`createAgUiHandler`); plan 262 Tasks 2–3 (gate, registry)
      - `packages/hosts/channels/README.md`, `packages/hosts/channels/src/slack.ts` (`SlackConnectOptions.{fetch,webSocket}` at `:63-67,508-509`, `handle.handleVerified` at `types.ts:568`)
    - Options Considered:
      - A plain HTTP JSON endpoint instead of AG-UI — rejected: AG-UI is the shipped HTTP protocol host with a renderer; an OpenAI-compatible endpoint is plan 270.
      - Slack Events API (HTTP) instead of Socket Mode — rejected for the template: Socket Mode needs no public URL for a first run; the README names the HTTP mode.
    - Chosen Approach:
      - Two more template trees on the shipped host libraries, under the same gate.
    - API Notes and Examples:
      ```bash
      prism new host server my-api && prism new host slack my-bot
      ```
    - Files to Create/Edit:
      - `templates/host-server/**`, `templates/host-slack/**`: new; `templates/README.md`
      - `src/cli-manifest.ts` (shape list), `scripts/host-templates.test.mjs`
      - `src/__tests__/cli-manifest.test.ts`, `src/__tests__/packaging.test.ts`, `scripts/packaging-current.test.mjs`
      - `docs/host.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.1 "`prism new host <shape>`" (HTTP/AG-UI server, Slack bot); host-builder-app feature bullet "`prism new host <shape>`"
  - Test Cases to Write:
    - `new_host_server_typechecks_and_passes_its_test` and `new_host_slack_typechecks_and_passes_its_test` (the gate).
    - `server_template_refuses_empty_token`.
    - `server_template_binds_loopback_by_default`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — two more scaffold shapes
    - Docs pages to create/edit:
      - `docs/host.md`, `templates/README.md`: the shapes
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-21)
    - The server binds to `127.0.0.1:8787` by default and gates `POST /ag-ui` on Host, Origin, and a bearer token. The configured token maps to one tenant and user. It uses the AG-UI handler's session registry and closes active connections on SIGTERM. Plan 269 Task 8 adds health, readiness, and draining.
    - The Slack scaffold authorizes one configured workspace member, refuses Slack Connect events, and uses SQLite checkpoints and leases for the adapter's approval store. The offline test opens Socket Mode through stubs, checks the envelope acknowledgement, and sees one reply in the originating thread. Both Slack token fields reject literals.
    - The default model in both new scaffolds registers as `host-openai` to avoid a collision with the kernel's `openai-compatible` provider. The Task 5 CLI and worker factories use the conflicting default ID, which their mock-based tests bypass.
    - All four scaffold checks passed `tsc --noEmit` and their own tests. The server and Slack checks ran in 2.01 s and 2.14 s. The CLI suite, both template packaging assertions, 39 AG-UI, Slack and kit tests, and the scaffold tooling checks passed. Both shapes generated from the packed kernel. The generated server also started with its configured model and exited cleanly on SIGTERM.
    - The core build and hosts typecheck passed. Workspace typecheck reports the existing Bun fetch and SQLite type conflicts. The broader docs suite reported failures in the `docs/limits.md` release-narrative check and example compilation. Slack and model provider verification used local fixtures.

- [x] Task 7: Deployment recipes — a Dockerfile, compose with Postgres, a job-worker unit
  - Acceptance Criteria:
    - Functional:
      - `examples/deploy/` holds: `Dockerfile` (a `oven/bun` base at the kernel's Bun floor `>=1.4.4`, `bun install --frozen-lockfile --ignore-scripts --production`, non-root user, `HEALTHCHECK` on `/healthz` when the host serves one), `compose.yaml` (the server host plus `postgres:17` with a named volume, secrets through `env_file`, the host config mounted read-only), and `prism-worker.service` (a systemd unit with `Restart=on-failure`, `KillSignal=SIGTERM`, `TimeoutStopSec` above the host's drain bound, `EnvironmentFile`).
      - `prism new host <shape> <name> --deploy` copies a Dockerfile and build-context exclusions into the CLI, worker, and server scaffolds. The worker also gets the systemd unit, and the server also gets Compose and two private env files for operators to fill in.
      - New guide page `docs/deploy.md`: building the image, running with Postgres (the store package's connection-string ref), secrets as `env:` refs, one replica versus several (pointing at `docs/operations.md`'s lease and fencing model), SIGTERM and drain, and what the recipes do not cover (TLS termination, a registry).
      - `scripts/deploy-recipes.test.mjs` (new, in `bun run test`) checks statically: every `COPY` source exists in a scaffolded server, the unit file parses as INI with the required keys, and `compose.yaml` names only files that exist. A Docker leg (`PRISM_TEST_DOCKER=1`) builds the image from a scaffolded server and probes `/healthz`; it is skipped and counted when Docker is absent (`scripts/release-skip-manifest.mjs`).
    - Performance: n/a — files and docs; the image is built only in the opt-in leg.
    - Code Quality: One set of recipe files, copied by the scaffolder, not three copies in templates.
    - Security: The image runs as a non-root user; no secret is baked into the image; the compose file reads secrets from an env file that the scaffold's `.gitignore` covers.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/` sandbox Dockerfile (the only one in the repo; Task 1 (a) records its path); `docs/operations.md`, `docs/disaster-recovery.md`
      - `packages/extensions/store-postgres/README.md` (connection config)
      - Bun docs: `bun install --frozen-lockfile`, `--production` (Context7 `/websites/bun`, read 2026-12-05)
    - Options Considered:
      - Recipes in the reference host — rejected: the reference host is not deployed by users; the recipes are for hosts built from the scaffolds.
      - A Helm chart — rejected: out of proportion; compose and a unit cover the review's ask.
    - Chosen Approach:
      - Files in `examples/deploy/`, a guide page, an opt-in build leg.
    - API Notes and Examples:
      ```bash
      prism new host server my-api --deploy
      # Follow docs/deploy.md to set the bind address, database ref, and env files.
      docker compose -f my-api/compose.yaml up --build
      ```
    - Files to Create/Edit:
      - `examples/deploy/{Dockerfile,.dockerignore,compose.yaml,prism-worker.service,README.md}`: new
      - `src/cli-manifest.ts` (`--deploy` copies from `templates/deploy/`); `templates/deploy/` (shipped copies kept in sync with `examples/deploy/`, because `scripts/packaging-current.test.mjs:31` and `src/__tests__/packaging.test.ts:102` deny `/^examples\//` in published tarballs)
      - `templates/host-server/` for the deployment configuration and health endpoint. The CLI and worker agent templates need a distinct model provider ID to boot with their configured model.
      - `scripts/deploy-recipes.test.mjs`, `scripts/deploy-docker.mjs`, `scripts/run-all-tests.mjs`, release skip evidence and tests, scaffold tests, and package inventory checks.
      - `docs/deploy.md`: new; `docs/index.md` ("Guides"); `src/__tests__/docs.test.ts` checks the guide entry.
      - `examples/README.md` (one line)
      - `CHANGELOG.md`
    - References:
      - REPORT §7.1 "Deployment recipes"; host-builder-app feature bullet "Deployment recipes"
  - Test Cases to Write:
    - `dockerfile_copy_sources_exist_in_a_scaffolded_server`.
    - `worker_unit_has_restart_and_sigterm`.
    - `compose_names_only_existing_files`.
    - `deploy_image_builds_and_answers_healthz` (Docker leg).
    - `docs.test.ts`: the new page is indexed.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a scaffold flag and a guide page
    - Docs pages to create/edit:
      - `docs/deploy.md`: new guide
      - `docs/index.md`: "Guides" entry
      - `examples/README.md`, `CHANGELOG.md`
    - `docs/index.md` update: yes — "Deploying a host: container image, compose with Postgres, and a job-worker unit."
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-21):
    - The image runs as `bun` on Bun 1.4.4. The server target probes the gated `GET /healthz` route. Compose keeps the database and host credentials in separate Git-ignored files generated with mode `0600`, mounts `host.json` read-only, and persists Postgres in a named volume. The server selects Postgres through `databaseUrl` and otherwise uses SQLite.
    - The worker unit gives active jobs 16 minutes to settle, above the 15-minute default run cap. The CLI and worker templates now use `host-openai` for the configured provider to avoid the collision recorded in Task 6.
    - The deployment tests, opt-in image build and HTTP probe, systemd unit verification, package inventory checks, scaffold tests, CLI tests, guide checks, and core build passed. A generated server returned HTTP 200 and created 20 tables in a disposable PostgreSQL 17 instance. Compose file references were checked statically because a Compose provider was unavailable.
    - The broader workspace typecheck and docs suite reproduced the existing Bun type, release narrative, and example compilation failures recorded in Task 6. The release evidence suite also reports stale coverage fixtures for existing host and provider subpaths. The deployment skip count and no-secret checks passed.
    - Plan 269 Task 8 can attach the shared lifecycle to the existing liveness route when adding readiness and bounded draining. No public exports moved.

- [x] Task 8: `prism install` restores a project's packages, with an offline mode
  - Acceptance Criteria:
    - Functional:
      - `@arnilo/prism/manifest` exports `restore({ scope, root?, home?, offline?, bun? })` → `{ name, scope, status: "restored" | "present", integrity: "ok" }[]`. For each scope's manifest:
        - With `.prism/packages/package.json` and `bun.lock` present: runs `bun install --frozen-lockfile --ignore-scripts --backend=copyfile` (`BUN_FLAGS` from `src/manifest/install.ts:50`, plus `--offline` when `offline`) in the managed directory.
        - With the manifest only: writes the managed `package.json` dependencies from the installed entries' npm roots and ranges, then runs `bun install --ignore-scripts --backend=copyfile` (`BUN_FLAGS`, plus `--offline` when asked) and requests a text lockfile with `--save-text-lockfile`. Existing managed dependency specs are kept when only the lockfile is missing.
        - Then runs `verifyInstalled` on every installed entry. A hash that differs from the recorded `integrity` fails with `integrity_mismatch` naming the package and saying "the registry resolved a different version; run `prism update <name>` to review it". Nothing is imported: restore re-establishes bytes, and the trust decision recorded at install still stands only for the same bytes.
      - CLI: `prism install [--user|--project] [--offline]`. Exit 0 when every entry verifies; 1 with the per-entry list otherwise.
      - `ensureManaged` creates `.prism/packages/.gitignore` with `node_modules/` when absent, so `package.json` and `bun.lock` can be committed; `docs/manifest.md` says to commit `.prism/packages.json`, `.prism/packages/package.json` and `.prism/packages/bun.lock`.
      - `loadManifest`'s `package_missing` message gains "run `prism install`".
      - A registry mirror needs no new setting: Bun reads `bunfig.toml`/`.npmrc` in the managed directory; `docs/manifest.md` shows a `bunfig.toml` `install.registry` example and `install.offline`.
    - Performance: One `bun install` per scope and one closure hash per entry (plan 256 Task 9's per-load memo applies).
    - Code Quality: `restore` reuses `bunStep`, `BUN_FLAGS` (keeping `--ignore-scripts --backend=copyfile` so managed files never share cache inodes or symlinks), `scopeDirs`, `ensureManaged` and `verifyInstalled`; no second hashing path.
    - Security: `--ignore-scripts` always; integrity is checked before anything can import the restored tree; a mismatch is a failure, not a warning.
  - Approach:
    - Documentation Reviewed:
      - `src/manifest/install.ts:146-275` (`resolveSpec`, `install`, `bunStep`, `ensureManaged`, `readManaged`); `src/manifest/integrity.ts:160-250` (`verifyInstalled`, `package_missing`); `src/manifest/store.ts:1-80`
      - `docs/manifest.md:117-192` (install and integrity), `:258-282` (CLI)
      - Bun docs (Context7 `/oven-sh/bun`, verified 2026-12-21): `--frozen-lockfile` fails when `package.json` disagrees with `bun.lock` and writes none without a lockfile; `--offline` never touches the network and fails on an uncached required dependency; `install.offline` and `install.prefer` in `bunfig.toml`
      - Plans 256 Tasks 8–9 and 253 Task 11 (they edit `install.ts` first)
    - Options Considered:
      - Re-run `install` (`bun add` plus import) per entry — rejected: it imports package code and can re-resolve to newer versions silently; restore must reproduce, not upgrade.
      - Accept a hash mismatch with a warning — rejected: the manifest's integrity is the trust anchor (`docs/manifest.md:175-181`).
      - A Prism-specific registry mirror setting — rejected: Bun's own config already does it.
    - Chosen Approach:
      - Lockfile-first restore, manifest-derived fallback, integrity verified for every entry.
    - API Notes and Examples:
      ```bash
      git clone repo && cd repo && prism install           # restores .prism/packages, verifies every entry
      prism install --offline                              # from Bun's cache only
      ```
    - Files to Create/Edit:
      - `src/manifest/restore.ts`: new; `src/manifest/index.ts`, `src/manifest/install.ts` (`ensureManaged` writes the `.gitignore`), `src/manifest/integrity.ts` (message), `src/manifest/errors.ts` (code from Task 1 (c), if a new one is needed)
      - `src/cli-manifest.ts` (`install` command, usage)
      - `src/__tests__/manifest-restore.test.ts`: new, using both real Bun and a fake runner
      - `scripts/compat-baseline/arnilo__prism.txt`: regenerate (additive under `./manifest`)
      - `packages/hosts/host-builder/data/api.json`, `errors.json`: regenerate
      - `docs/manifest.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.1 "`prism install`"; kernel-plumbing feature bullets "Manifest restore (`prism install`)" and "Offline install mode"
  - Test Cases to Write:
    - `fresh_clone_restores_and_verifies` (manifest + lockfile, empty `node_modules`): today `loadManifest` fails `package_missing`; after `restore` it loads.
    - `manifest_only_restore_writes_lock_and_verifies`.
    - `resolved_newer_version_fails_integrity_with_update_hint`.
    - `offline_flag_reaches_bun`.
    - `restore_imports_no_package_code` (a fixture that writes a marker on import; no marker).
    - `managed_dir_gitignore_written`.
    - `offline_restore_fails_for_an_uncached_registry_dependency` (real Bun).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a kernel export and a CLI command
    - Docs pages to create/edit:
      - `docs/manifest.md`: "Restore" section, what to commit, mirror and offline config, CLI row
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-21):
    - Restore uses one Bun process per scope and verifies every recorded install, including disabled entries. The CLI reports each result and the API throws the first failure in manifest order. Shared hash memoization covers sibling subpaths and dependencies. No lifecycle scripts or package imports run.
    - Restore preserves legacy binary locks in frozen mode. The managed project writer seeds npm-root dependencies when the private package file is absent, so restore can leave existing managed dependency specs intact.
    - The compatibility baseline adds `./manifest RestoreOptions`, `./manifest RestoreResult` and `./manifest restore`. The host-builder API index was regenerated. The generated error index matched the existing file.
    - Passed 91 focused manifest and CLI tests, the two CLI bin tests outside the sandbox, the kernel build and typecheck, the kernel API compatibility check, and host-builder index freshness.
    - Workspace typecheck and docs example emission fail on unrelated fetch, stream and SQLite types. The docs promotion check also flags a plan reference in `docs/limits.md`. The full release gate stops on missing Anthropic and Bedrock coverage evidence and an unset `PRISM_TEST_POSTGRES_URL`.

- [x] Task 9: `prism outdated` and `prism update` show capability and integrity changes, and manifest writers take a lock
  - Acceptance Criteria:
    - Functional:
      - `outdated({ scope?, root?, home?, offline? })` → per installed npm root: `{ name, range, installed, wanted, latest }` where `wanted` is the highest published version inside the recorded range and `latest` the registry's `latest` tag. With `offline`, it reports `installed` only.
      - `update(name | undefined, { scope, to?, review })`: for each named (or every) entry, installs `wanted` (or `--to <range>`) into a staging copy of the managed directory, hashes it, imports the definition in the child process plan 253 Task 11 added for `prism add`, and calls `review({ name, from: { version, integrity, capabilities }, to: { … }, addedCapabilities, removedCapabilities })` before anything is written. A `false` answer leaves the managed directory and manifest unchanged. Acceptance swaps the staged directory in and writes the manifest entry (range, integrity, capabilities) for the root and its siblings, as `install` does.
      - CLI: `prism outdated [--json] [--offline]`; `prism update [<name>] [--to <range>] [--yes]` prompts `Update <name> <from> → <to>; capabilities +[…] −[…]? [y/N]` on a TTY; without a TTY it needs `--yes` and still refuses an update that adds a capability unless `--yes --accept-capabilities` (owner decision recorded in Task 1's note; default as written).
      - **Scope lock** (backlog "Install lock for concurrent manifest writers"): `install`, `remove`, `configure`, `setEnabled`, `assignSlot`, `restore` and `update` hold an exclusive lock file `<base>/.lock` (created with `wx`, holding pid and start time) for their read-modify-write. A second writer waits up to `lockWaitMs` (default 30,000) and then fails with `ManifestError("lock_held", …)` naming the holder pid; a lock whose pid is not alive is taken over.
    - Performance: `outdated` makes one registry metadata request per npm root, in parallel with a bound of 8, over `pinnedFetch`; `update` stages one copy of the managed directory.
    - Code Quality: The capability diff and the staging reuse `install`'s steps; one lock helper for every writer.
    - Security: The update is reviewed with the new code imported only in the scrubbed child; nothing in the live managed directory changes before acceptance; a capability added by a new version is shown before it can load (today `loadManifest` would refuse it later with `capabilities_drift`, `docs/manifest.md:223-225`).
  - Approach:
    - Documentation Reviewed:
      - `src/manifest/install.ts:200-275` (the snapshot and rollback), `maintain.ts` (every writer), `store.ts:70-100` (`writeManifest`)
      - Plan 253 Task 11 (child-process review import), plan 256 Task 8 (range validation, rollback cause)
      - `plans/backlog.md:418` "Install lock for concurrent manifest writers"; `docs/manifest.md:282` ("there is no lock")
      - npm registry metadata format (`GET /<name>` with `dist-tags` and `versions`), as `bun outdated` uses; Task 1 (e) records whether `bun outdated` gives JSON
    - Options Considered:
      - `bun update` in the managed directory — rejected: it changes bytes before any review and updates every root at once.
      - Leave the lock in the backlog — rejected: `update` without it can lose a concurrent `configure`.
    - Chosen Approach:
      - Stage, hash, import in the review child, show the diff, then swap; one lock for all writers.
    - API Notes and Examples:
      ```bash
      prism outdated
      #  @arnilo/prism-tools/coding  ^0.15.0  0.15.0 → 0.15.2 (latest 0.16.0)
      prism update @arnilo/prism-tools/coding
      #  Update @arnilo/prism-tools/coding 0.15.0 → 0.15.2; capabilities +[] −[]? [y/N]
      ```
    - Files to Create/Edit:
      - `src/manifest/{update,outdated,lock}.ts`: new; `src/manifest/{index,install,maintain,errors}.ts`
      - `src/cli-manifest.ts` (`outdated`, `update`, usage)
      - `src/__tests__/manifest-update.test.ts`, `src/__tests__/manifest-lock.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`: regenerate; `bun scripts/retired-names.mjs --generate` (no removals expected)
      - `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `docs/manifest.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.1 "`prism outdated`/`update` showing capability changes"; kernel-plumbing feature bullet "`prism outdated` / `update`"; backlog "Install lock for concurrent manifest writers"
  - Test Cases to Write:
    - `outdated_reports_wanted_and_latest` (a fake registry over a local `Bun.serve`).
    - `update_shows_added_capability_before_writing`; `declined_update_changes_nothing`.
    - `accepted_update_swaps_tree_and_writes_entry`.
    - `non_tty_update_needs_yes`.
    - `concurrent_configure_and_update_both_land` (fails without the lock: one update is lost).
    - `stale_lock_is_taken_over`; `held_lock_times_out_with_lock_held`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — exports, CLI commands, an error code, the lock
    - Docs pages to create/edit:
      - `docs/manifest.md`: "Outdated and update", the lock (replacing "there is no lock"), CLI rows
      - `CHANGELOG.md`: `## [Unreleased]`, Added and Fixed (lock)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-22):
    - **What changed.**
      - `src/manifest/errors.ts`: added `ManifestErrorCode` member `"lock_held"`.
      - `src/manifest/lock.ts` (new): exclusive scope lock `withScopeLock(dirs, fn, { lockWaitMs?, isPidAlive? })` creating `<base>/.lock` with `wx` (`0o600`, holding `pid`, `startedAt`, and ownership `token`), waiting up to `lockWaitMs` (default `30_000`) before throwing `ManifestError("lock_held", ...)` naming the holder PID, and safely taking over locks whose PID is no longer alive (serialized via a short-lived `.lock.reap` sentinel).
      - Wired `withScopeLock` across all seven manifest writers: `install` and `remove` (`src/manifest/install.ts`, adding `lockWaitMs?` to `InstallLocation`), `configure`, `setEnabled`, and `assignSlot` (`src/manifest/maintain.ts`, adding `lockWaitMs?` to `MaintainOptions`), `restoreEntries`/`restore` (`src/manifest/restore.ts`), and `update` (`src/manifest/update.ts`).
      - `src/manifest/outdated.ts` (new): `outdated({ scope?, root?, home?, offline?, registry?, allowLoopback?, env?, signal? })` checks each installed npm root (merged view when `scope` is omitted) with at most one metadata request per `(registry, root)` over `pinnedFetch` (bounded concurrency 8, reading `bunfig.toml`/`.npmrc`/env registries) and computes `wanted` via `src/packages/semver.ts` and `latest` from `dist-tags.latest`. `offline: true` skips all network calls and returns `installed` only.
      - `src/manifest/update.ts` (new): `update(name | undefined, { scope, to?, review, packFrom?, cwd?, registry?, allowLoopback?, signal?, lockWaitMs? })` stages one copy of the managed directory on the same filesystem, runs `bun add` with `BUN_FLAGS`, hashes the dependency closure, imports every affected entry (target + siblings sharing the npm root) in the scrubbed review child (`reviewImport`), and passes `{ name, scope, from, to, addedCapabilities, removedCapabilities }` to `review` before anything in the live managed directory or manifest changes. Declining leaves live state unchanged (and rolls back the root in staging for multi-root updates); accepting swaps the staged directory in atomically (with backup rollback if `rename`/`writeManifest` fails) and writes the updated `version`, `integrity`, and `capabilities` for the root and its siblings.
      - `src/manifest/index.ts`: exported `outdated`, `OutdatedOptions`, `OutdatedEntry`, `update`, `UpdateOptions`, `UpdateResult`, `UpdateReview`, `UpdateSnapshot`. `loadManifest` still imports no installer/network/spawn code.
      - `src/cli-manifest.ts`: added `prism outdated [--user|--project] [--json] [--offline]` and `prism update [<name>] [--user|--project] [--to <range>] [--yes] [--accept-capabilities]`. Interactive TTY prompts `Update <name> <from> → <to>; capabilities +[…] −[…]? [y/N]` and displays the integrity change; non-TTY fails fast (exit 2) without `--yes` and refuses capability additions (exit 1) unless `--accept-capabilities` is also passed.
      - Tests: `src/__tests__/manifest-lock.test.ts` (4 tests) and `src/__tests__/manifest-update.test.ts` (5 tests using an in-process local HTTP fake registry serving real `bun pm pack` tarballs so tests compile under root `tsc` without Bun globals).
      - Docs, changelog, backlog: added "Outdated, update, and the scope lock" and CLI rows to `docs/manifest.md` (replacing "there is no lock"), added `Added` and `Fixed` entries to `CHANGELOG.md`, and marked "Install lock for concurrent manifest writers" resolved in `plans/backlog.md`.
    - **Compat baseline diff (`scripts/compat-baseline/arnilo__prism.txt`, Task 9 rows under `./manifest` — purely additive).**
      - `~./manifest InstallLocation` (`+readonly lockWaitMs?: number`)
      - `~./manifest MaintainOptions` (`+readonly lockWaitMs?: number`)
      - `~./manifest ManifestErrorCode` (`+ | "lock_held"`)
      - `+./manifest OutdatedEntry`
      - `+./manifest OutdatedOptions`
      - `+./manifest UpdateOptions`
      - `+./manifest UpdateResult`
      - `+./manifest UpdateReview`
      - `+./manifest UpdateSnapshot`
      - `+./manifest outdated`
      - `+./manifest update`
      - (Other `./manifest` diff lines in the working tree are pre-existing Task 8 `Restore*` additions and plan 267 Task 5 removals.)
    - **Host-builder indexes & retired-name sweep.**
      - `bun scripts/host-builder-index.mjs` wrote `{"prismVersion":"0.15.0","packages":7,"errors":610,"errorsWithoutMeaningOrSample":206,"examples":122,"files":3,"sources":133}` (indexing `lock_held` and the new `./manifest` exports); `--check` exited 0 (`fresh`).
      - `bun scripts/retired-names.mjs --generate`: zero removals from Task 9. `bun test scripts/retired-names.test.mjs`: 6 pass, 1 pre-existing unrelated fail (`packages/hosts/channels/README.md:258 export operationId` and `packages/tools/work/README.md:196 export closeWorkerPool`; zero hits in any Task 9 file).
    - **Verification.**
      - `bun run build:core` → exit 0.
      - `bun test --timeout=0 src/__tests__/manifest-{lock,update,restore,install,maintain,load,integrity,format}.test.ts src/__tests__/cli-manifest.test.ts src/__tests__/cli-bin.test.ts src/__tests__/kernel-imports-no-package.test.ts src/__tests__/kernel-constraints.test.ts src/__tests__/core-boundaries.test.ts scripts/no-bare-swallow.test.mjs` → 121 pass, 0 fail across 14 files.
      - `bunx biome check` on all 11 touched/created TS files → clean.
      - `runGates({ release, version: "0.15.0", updateBaseline: false, skipTarball: true, packageName: "@arnilo/prism" })` → `{ version: "0.15.0", updated: false, packages: 7 }`.
    - **Findings affecting later tasks.**
      - Root `tsconfig.json` does not include `bun` global types, so tests under `src/__tests__/` should use `node:http` `createServer`, `node:child_process` `spawnSync`, and `delay` from `src/util/time.ts` rather than `Bun.serve`/`Bun.spawn`/`Bun.sleep` to keep `bun run build:core` clean.

- [x] Task 10: `prism doctor`
  - Acceptance Criteria:
    - Functional:
      - `doctor({ root?, home?, trustProject?, agent? })` in `@arnilo/prism/manifest` returns `{ checks: { id, status: "ok" | "warn" | "fail", detail }[] }` with these checks, each independent (one failure does not stop the rest):
        - `bun`: `process.versions.bun` against the kernel's `engines.bun` (`package.json:77-78`, `>=1.4.4`).
        - `versions`: each installed `@arnilo/*` package (managed directories and the host's `node_modules`) with its version and whether its `peerDependencies["@arnilo/prism"]` range accepts `KERNEL_VERSION` (`src/version.ts:6`), and its `requires.api` against `SUPPORTED_API_LEVELS`.
        - `manifest`: `verify` (integrity, capabilities, config) for both scopes, with project code imported only when `trustProject` answers true.
        - `credentials`: every `x-prism-secret` field in manifest config (discovered from verified definitions, or `SECRET_REF` values in inspected config) whose ref does not resolve — `env:` by presence in the environment, `keyring:` through an optional resolver passed via `doctor({ credentials })` (otherwise `warn` "keyring ref not checked without resolver", since `CredentialResolver` at `src/contracts-core/resources.ts:66-70` has no `has` method and `Agent` exposes no public getter for the resolved slot). Values are never read into the report.
        - `store`: with `agent`, opens and closes one throwaway session id under the agent's ownership through `agent.session({ id, create: true })` on a store whose `deleteSession` exists, then deletes it (handling `SessionNotFoundError` when 0 entries were written); without `deleteSession` it reports `warn` "store opens; cleanup not supported" after a read-only `agent.sessions.list({ limit: 1 })`.
        - `agent`: with `agent`, `agent.inspect()` status notes of level `"warn"` (the type is `"info" | "warn"` at `src/agent/inspect.ts:71`), and skipped packages.
      - CLI: `prism doctor [--json] [--trust-project]` builds an agent from the manifest on `createMockProvider` (no model call) for the `credentials`, `store` and `agent` checks; exit 0 when no check fails.
      - Hosts call `doctor({ agent })` with their own agent; the CLI kit (Task 4) documents a `doctor` subcommand pattern.
    - Performance: One manifest load and one agent build on the mock provider; no network beyond what a package's `setup` does (the fetch guard pattern from host-builder's `check/child.ts:29-38` is applied in the CLI path, and a package that fetches during setup is reported, not failed).
    - Code Quality: `doctor` composes existing functions (`verify`, `inspect`, the session index); no check duplicates one of them.
    - Security: Credential checks report ref names only; the report passes through the agent's redactor; project code runs only with trust.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/host-builder/src/version.ts:1-40` (`checkVersion`, which compares the host's installed `@arnilo/prism` with the index version — the review's "Builds on"; it lives in host-builder, not the kernel), `src/version.ts:1-17`
      - `src/manifest/maintain.ts` (`verify`), `src/agent/inspect.ts`, `src/agent/sessions.ts:54-95`, `src/credentials/env.ts`
      - `packages/hosts/host-builder/src/check/child.ts:29-70` (fetch guard, store check)
    - Options Considered:
      - Put doctor in host-builder (`prism_doctor`) only — rejected: a host without host-builder gets nothing; host-builder can call the kernel function (Further Actions if not done here).
      - Resolve credential values to prove they work — rejected: a doctor must not read secrets; presence and slot `has` are enough to catch the common failure.
    - Chosen Approach:
      - One kernel function beside `verify`, a CLI wrapper, independent checks.
    - API Notes and Examples:
      ```bash
      prism doctor
      # ok   bun        1.4.6 (>=1.4.4)
      # fail versions   @arnilo/prism-tools 0.16.0 wants @arnilo/prism ^0.16.0; installed 0.15.2
      # warn credentials env:BRAVE_API_KEY (@arnilo/prism-tools/web apiKey) is not set
      ```
    - Files to Create/Edit:
      - `src/manifest/doctor.ts`: new; `src/manifest/maintain.ts` (internal `verifyWithDefinitions`); `src/manifest/index.ts`; `src/cli-manifest.ts`
      - `src/__tests__/manifest-doctor.test.ts`: new; `src/__tests__/public-export-contract.test.ts` (`FROZEN_MANIFEST_EXPORTS`)
      - `scripts/compat-baseline/arnilo__prism.txt`: regenerate
      - `packages/hosts/host-builder/data/api.json`
      - `docs/manifest.md` (doctor section, CLI row), `docs/host.md` (call `doctor({ agent })`), `packages/hosts/cli/README.md` (`doctor` subcommand pattern), `CHANGELOG.md`
    - References:
      - REPORT §7.1 "`prism doctor`"; host-builder-app feature bullet "`prism doctor`"
  - Test Cases to Write:
    - `doctor_reports_peer_range_mismatch` (fixture with a package whose peer range excludes the kernel).
    - `doctor_reports_unset_env_ref_without_value`.
    - `doctor_store_check_opens_and_deletes`; `doctor_store_without_delete_warns`.
    - `doctor_keeps_going_after_a_failed_check`.
    - `doctor_without_trust_imports_no_project_code`.
    - `doctor_report_contains_no_secret` (a set env value never appears).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — export and CLI command
    - Docs pages to create/edit:
      - `docs/manifest.md`: doctor; `docs/host.md`: one paragraph; `packages/hosts/cli/README.md`: `doctor` subcommand pattern
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-22):
    - **What changed.**
      - `src/manifest/maintain.ts`: extracted internal `verifyWithDefinitions` returning `{ results, definitions }` so `doctor` composes `verify` without double-hashing, double-importing, or re-asking `trustProject`; `verify()` delegates to it with unchanged signature and behavior.
      - `src/manifest/doctor.ts` (new) and `src/manifest/index.ts`: added `doctor({ root?, home?, trustProject?, agent?, credentials?, env?, bunVersion? })` and types `DoctorCheck`, `DoctorCheckId`, `DoctorCheckStatus`, `DoctorOptions`, `DoctorReport`. Runs six independent checks: `bun` (`process.versions.bun` vs `package.json` `engines.bun`), `versions` (scans `user`/`project` managed `node_modules/@arnilo` and host ancestor `node_modules/@arnilo` for `peerDependencies["@arnilo/prism"]` vs `KERNEL_VERSION`, plus verified definitions' `requires.api` vs `SUPPORTED_API_LEVELS` and `requires.prism`), `manifest` (`verifyWithDefinitions`, importing project code only when `trustProject` resolves `true`), `credentials` (discovers `x-prism-secret` refs from verified definitions and `SECRET_REF` values from `agent.inspect()` config; checks `env:` by presence and `keyring:` via optional `credentials` resolver or reports `warn` `"keyring ref not checked without resolver"`, never reading secret values into the report), `store` (when `agent` is passed: opens, closes, and deletes a throwaway session id ignoring `SessionNotFoundError` when `deleteSession` exists; otherwise calls read-only `agent.sessions.list({ limit: 1 })` and reports `warn` `"store opens; cleanup not supported"`), and `agent` (`agent.inspect()` `"warn"` status notes and skipped packages). Passes the final report through the agent's redactor and defense-in-depth `redactSecrets` over observed set env/keyring values.
      - `src/cli-manifest.ts`: added `prism doctor [--json] [--trust-project]` (and `manifestUsage` row), routed before the `!isBun` short-circuit so running outside Bun reports a failing `bun` check. Builds a temporary agent from `loadManifest` on `createMockProvider` with `globalThis.fetch` guarded (reporting package setup fetch attempts as `warn`, not `fail`, with query/fragment stripped) and disposes it in `finally`; exits `0` when no check has status `"fail"`, else `1`.
      - `src/__tests__/manifest-doctor.test.ts` (new): 8 tests covering peer range & `requires.api` mismatch, unset `env:` and `keyring:` with/without resolver, store open/close/delete (including empty `SessionNotFoundError`) and store without `deleteSession` warning, independence across multiple failing checks, no project import without trust, no secret leakage through status notes/redactor, and CLI JSON/human output + setup fetch guard warning + non-Bun failure exit code.
      - `src/__tests__/public-export-contract.test.ts`: updated `FROZEN_MANIFEST_EXPORTS` to include `doctor` alongside the Task 8–9 additions `restore`, `outdated`, and `update`.
      - Docs & changelog: added "Doctor" section and CLI table row in `docs/manifest.md`, added `doctor({ agent })` paragraph in `docs/host.md`, documented the `doctor` subcommand pattern in `packages/hosts/cli/README.md`, and added an entry under `## [Unreleased]` → `### Added` in `CHANGELOG.md`.
    - **Compat baseline diff (`scripts/compat-baseline/arnilo__prism.txt`, Task 10 rows under `./manifest` — purely additive).**
      - `+./manifest DoctorCheck`
      - `+./manifest DoctorCheckId`
      - `+./manifest DoctorCheckStatus`
      - `+./manifest DoctorOptions`
      - `+./manifest DoctorReport`
      - `+./manifest doctor`
    - **Host-builder indexes & retired-name sweep.**
      - `bun scripts/host-builder-index.mjs` wrote `{"prismVersion":"0.15.0","packages":7,"errors":610,"errorsWithoutMeaningOrSample":206,"examples":122,"files":3,"sources":133}` and `--check` exited 0 (`fresh`).
      - `bun scripts/retired-names.mjs --generate`: zero removals from Task 10. `bun test scripts/retired-names.test.mjs`: 6 pass, 1 pre-existing unrelated fail (`packages/hosts/channels/README.md:258` and `packages/tools/work/README.md:196`; zero hits in any Task 10 file).
    - **Verification.**
      - `bun run build:core` → exit 0.
      - `bun test --timeout=0 src/__tests__/manifest-{doctor,lock,update,restore,install,maintain,load,integrity,format}.test.ts src/__tests__/cli-{manifest,bin}.test.ts src/__tests__/public-export-contract.test.ts src/__tests__/kernel-imports-no-package.test.ts src/__tests__/kernel-constraints.test.ts src/__tests__/core-boundaries.test.ts scripts/no-bare-swallow.test.mjs` → 173 pass, 0 fail across 16 files.
      - `bun test --timeout=0 src/__tests__/docs.test.ts` → 72 pass, 2 pre-existing unrelated fail (`docs_next_is_promoted` on `docs/limits.md:1040` and `examples_demos_run_to_completion_and_emit_no_secret` on pre-existing `bun-types` errors in `packages/tools/web/src/native/fetch.ts` and `src/provider-kit/transport.ts`); every assertion covering `docs/manifest.md`, `docs/host.md`, `packages/hosts/cli/README.md`, and `CHANGELOG.md` passed.
      - `bun src/cli.ts doctor` → exit 0 (`ok` across `bun`, `versions`, `manifest`, `credentials`, `store`, `agent`).
      - `bunx biome check` on all 6 touched/created TS files → clean.
      - `runGates({ release, version: "0.15.0", updateBaseline: false, skipTarball: true, packageName: "@arnilo/prism" })` → `{ version: "0.15.0", updated: false, packages: 7 }`.
    - **Findings affecting later tasks.**
      - `src/__tests__/public-export-contract.test.ts` freezes `./manifest` exports in `FROZEN_MANIFEST_EXPORTS`; Task 11 will need to add `"createTrustStore"` there when exporting it from `src/manifest/index.ts`.

- [x] Task 11: Persistent project trust keyed on the manifest digest
  - Acceptance Criteria:
    - Functional:
      - `createTrustStore({ path? })` in `@arnilo/prism/manifest` (default path `<PRISM_HOME>/trust.json`, mode 0600) returns `{ trustProject(ask): (request) => Promise<boolean>, forget(root), list() }`. `trustProject(ask)` answers `true` without asking when an entry for the project's real path and the request's manifest digest (plan 253 Task 10) says `trusted`; otherwise it calls `ask(request)` and stores a `true` answer. A changed manifest (new digest) asks again; a `false` answer is not stored.
      - The file is written atomically, holds `{ version: 1, entries: [{ root, digest, decidedAt }] }`, is bounded to 1,000 entries (oldest dropped), and an unreadable or invalid file is treated as empty and reported once through an optional `onWarning`.
      - CLI: `prism verify --trust-project --remember` stores the answer (`VerifyOptions.trustProject` at `src/manifest/maintain.ts:67` gains the optional `ManifestTrustRequest` parameter, additive, so it wraps directly with `trust.trustProject`); `prism trust list` and `prism trust forget [<root>]` manage entries (added to `manifestUsage`).
    - Performance: One file read per `loadManifest` call that uses it.
    - Code Quality: The store wraps the existing `trustProject` callback; `loadManifest` is unchanged.
    - Security: Trust is bound to the manifest bytes (digest) and the real path; a project that changes its manifest is asked again; the file is user-scope and 0600.
  - Approach:
    - Documentation Reviewed:
      - `src/manifest/load.ts:13-52` (trust request), plan 253 Task 10 (digest fields); `src/node/trust.ts:1-50` (path policy only); `docs/manifest.md:216-221`
    - Options Considered:
      - Store trust in the project directory — rejected: the project would vouch for itself (REPORT §3.2).
      - Key on path only — rejected: a pulled change to the manifest would load unreviewed.
    - Chosen Approach:
      - A user-scope store keyed on real path and digest, wrapping the callback.
    - API Notes and Examples:
      ```ts
      const trust = createTrustStore();
      const packages = await loadManifest({ root, trustProject: trust.trustProject((request) => ui.confirm(request)) });
      ```
    - Files to Create/Edit:
      - `src/manifest/trust-store.ts`: new; `src/manifest/index.ts`; `src/cli-manifest.ts`
      - `src/__tests__/manifest-trust-store.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`: regenerate
      - `packages/hosts/host-builder/data/api.json`
      - `docs/manifest.md`, `CHANGELOG.md`
    - References:
      - kernel-plumbing feature bullet "Persistent project trust"; plan 253 Task 10
  - Test Cases to Write:
    - `remembered_trust_skips_the_prompt`.
    - `changed_manifest_asks_again`.
    - `declined_answer_is_not_stored`.
    - `trust_file_is_0600_and_bounded`.
    - `corrupt_trust_file_is_empty_and_warns`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — export and CLI commands
    - Docs pages to create/edit:
      - `docs/manifest.md`: "Project trust" gains the store; CLI rows
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-22):
    - **What changed.**
      - `src/manifest/trust-store.ts` (new) and `src/manifest/index.ts`: added `createTrustStore({ path?, onWarning? })` returning `{ trustProject(ask), forget(root), list() }` and exported types `TrustEntry` (`{ root, digest, decidedAt }`), `TrustStore`, `TrustStoreOptions`. Default path is `<PRISM_HOME>/trust.json`; answers are keyed on the project real path (`dirname(dirname(request.path))` resolved through `realpath`, lexical fallback) and `request.digest`. A matching entry returns `true` without calling `ask`; otherwise `ask(request)` runs and only a `true` answer is written (one entry per root, replaced on a new digest). File is written atomically (private temp file + rename, mode `0600`), holds `{ version: 1, entries }`, is trimmed to 1,000 entries (oldest dropped), and an unreadable or invalid file is treated as empty with one warning through `onWarning`. A missing file is empty without warning. `forget(root)` removes the root's entries; `list()` returns them.
      - `src/manifest/load.ts`: exported the existing `trustRequest(...)` helper (module-internal, not re-exported from `@arnilo/prism/manifest`) so `verify` builds the same request shape; `loadManifest` behavior unchanged.
      - `src/manifest/maintain.ts`: `VerifyOptions.trustProject` is now `(request?: ManifestTrustRequest) => boolean | Promise<boolean>` (additive: zero-arg callbacks remain assignable). `readScopes` reads the project manifest with `readManifestFile` and keeps its digest; `verifyWithDefinitions` builds the trust request once and passes it to the callback. `ConfigureOptions` unchanged. `doctor` continues to work via its zero-arg wrapper.
      - `src/cli-manifest.ts`: added `--remember` to `prism verify` (`verify --trust-project --remember` wraps the callback with `createTrustStore().trustProject(() => parsed.trustProject)`, so a remembered digest answers without `--trust-project`; `--remember` alone waits/integrity-checks when nothing is remembered and stores nothing on a false answer). Added `prism trust list` and `prism trust forget [<root>]` (no root clears every entry) and both rows to `manifestUsage`. The store path uses the CLI's `home` / `PRISM_HOME`, and warnings go to stderr. Corrupt stores warn once per command.
      - `src/__tests__/manifest-trust-store.test.ts` (new): `remembered_trust_skips_the_prompt` (same store and a fresh store on the same file), `changed_manifest_asks_again` (replacement + old digest asks), `declined_answer_is_not_stored` (no file written), `trust_file_is_0600_and_bounded` (1,000 entries, oldest dropped, mode `0600`), `corrupt_trust_file_is_empty_and_warns` (warn once), `load_manifest_uses_the_remembered_digest`.
      - `src/__tests__/cli-manifest.test.ts`: `verify_remember_stores_trust_and_trust_commands_manage_it` covers `verify --trust-project --remember`, `verify --remember` reuse, `trust list`, `trust forget <root>`, `trust forget` all, and unknown `trust` subcommand exit `2`.
      - `src/__tests__/public-export-contract.test.ts`: added `"createTrustStore"` to `FROZEN_MANIFEST_EXPORTS`.
      - Docs & changelog: `docs/manifest.md` "Remembered answers" subsection, `verify` signature note, CLI rows for `verify --remember` and `prism trust`; `CHANGELOG.md` `## [Unreleased]` → `### Added` entry.
    - **Compat baseline (`scripts/compat-baseline/arnilo__prism.txt`, Task 11 rows under `./manifest`).**
      - `+./manifest TrustEntry`
      - `+./manifest TrustStore`
      - `+./manifest TrustStoreOptions`
      - `+./manifest createTrustStore`
      - `./manifest VerifyOptions` now `readonly trustProject?: (request?: ManifestTrustRequest) => boolean | Promise<boolean>`
    - **Verified.**
      - `bunx tsc --noEmit -p tsconfig.json` → exit 0.
      - `bunx biome check` on all 8 touched/created TS files → clean.
      - `bun test --timeout=0 src/__tests__/manifest-trust-store.test.ts src/__tests__/cli-manifest.test.ts src/__tests__/public-export-contract.test.ts src/__tests__/manifest-maintain.test.ts src/__tests__/manifest-doctor.test.ts src/__tests__/manifest-trust-request.test.ts src/__tests__/manifest-load.test.ts src/__tests__/cli-bin.test.ts` → 102 pass, 0 fail across 8 files.
      - `bun scripts/host-builder-index.mjs` regenerated `data/api.json` and `--check` reports `fresh` (Task 11 rows present at `api.json:1187-1199`).
      - `bun scripts/release.mjs check --update-baseline` refused on the dirty tree as expected; baseline regenerated with `runGates({ release, version: "0.15.0", updateBaseline: true, skipTarball: true, packageName: "@arnilo/prism" })` → `{ version: "0.15.0", updated: true, packages: 7 }`.
      - `bun test --timeout=0 scripts/no-bare-swallow.test.mjs` → 4 pass; `scripts/retired-names.test.mjs` → 6 pass, 1 pre-existing unrelated fail (`packages/hosts/channels/README.md:258`, `packages/tools/work/README.md:196`; zero hits in Task 11 files).
      - `bun test --timeout=0 src/__tests__/docs.test.ts` → 73 pass, 2 pre-existing unrelated fail (`docs_next_is_promoted`, `examples_demos_run_to_completion_and_emit_no_secret`), same as Task 10.
    - **Findings for later tasks.**
      - `VerifyOptions.trustProject` now receives the optional `ManifestTrustRequest`; Task 12 can pass `createTrustStore().trustProject(ask)` straight to `loadManifest` (and reuse the same store for `verify`/`doctor`).

- [x] Task 12: The reference host loads the manifest
  - Acceptance Criteria:
    - Functional:
      - Each reference-host agent factory (`apps/prism-agent/src/host/{coding,research,orchestrator}.ts`) appends `await loadManifest({ root: config.workspace, trustProject })` to its coded packages. `trustProject` is `createTrustStore().trustProject(host.ui confirm)` when a host UI is present, else `() => false` (project scope skipped), plus a host-config field `manifest: { project: "ask" | "skip" | "trust" }` (default `"ask"`; `"trust"` only from the host config, never from the workspace — plan 253 Task 15's rule).
      - A manifest entry naming a package the host already lists in code is refused at start with `HostStartError` naming the package (the coded instance wins only by explicit host choice; Task 1 (e) records the kernel's duplicate rule and this task follows it).
      - A scenario (`src/scenarios/manifest-package.ts`) installs a `file:` fixture package into a temp workspace's project manifest, starts the coding agent with `manifest.project: "trust"`, and runs one mock turn that calls the fixture's tool.
      - `docs/index.md`'s guide line ("built only on `@arnilo/prism` and the manifest") becomes true.
    - Performance: One manifest load per agent start; nothing when no manifest exists.
    - Code Quality: The reference host uses `@arnilo/prism/manifest` public exports only (`reference_host_imports_only_public_surface`).
    - Security: Project packages load only with trust; the setting that trusts without asking comes from host config outside the workspace.
  - Approach:
    - Documentation Reviewed:
      - `apps/prism-agent/src/host/coding.ts:1-60`, `research.ts`, `orchestrator.ts`; `docs/index.md` "Guides"; `examples/manifest.ts` (the only `loadManifest` caller outside devtools)
      - Plan 253 Task 15, plan 266 Task 2 (host config)
    - Options Considered:
      - Load the manifest only in a separate "manifest" agent — rejected: the claim is that the reference host is built on the manifest; every agent should honor it.
    - Chosen Approach:
      - Every factory loads both scopes, gated by trust.
    - API Notes and Examples:
      ```jsonc
      { "workspace": "../repo", "manifest": { "project": "ask" } }
      ```
    - Files to Create/Edit:
      - `apps/prism-agent/src/host/{coding,research,orchestrator,config-schema,config}.ts`
      - `apps/prism-agent/src/scenarios/manifest-package.ts`, `apps/prism-agent/src/__tests__/manifest-load.test.ts`: new
      - `apps/prism-agent/README.md`, `CHANGELOG.md`
    - References:
      - kernel-plumbing feature bullet "Reference host loads the manifest"
  - Test Cases to Write:
    - `reference_host_loads_trusted_project_package` (the scenario).
    - `untrusted_project_scope_is_skipped`.
    - `duplicate_coded_and_manifest_package_refused`.
    - `manifest_trust_setting_from_workspace_is_refused`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — reference host behaviour and a config field
    - Docs pages to create/edit:
      - `apps/prism-agent/README.md`: manifest loading, `manifest.project`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-22):
    - **What changed.**
      - `apps/prism-agent/src/host/config.ts`: `HostConfig.manifest?: { project?: "ask" | "skip" | "trust" }` (default `"ask"`). Added exported `loadHostManifest(config, deps, coded)` which calls `loadManifest({ root: config.workspace, trustProject })` once, with `trustProject` = `() => true` for `"trust"`, `() => false` for `"skip"` or `"ask"` without a host UI, and `createTrustStore().trustProject(...)` for `"ask"` with a host UI (`hostPortOf(deps)?.ui`). The store's confirm prompt names the manifest path and lists each package's kind, `name@version`, capabilities, config key names, `disabled`/`optional` flags, and slot assignments — never config values; a `true` answer is remembered, anything else is false. `loadHostManifest` refuses a manifest package whose name is also in the factory's coded list or `deps.packages` with `HostStartError` naming the package.
      - `apps/prism-agent/src/host/config-schema.ts` + `apps/prism-agent/prism-agent.schema.json`: added the closed `manifest` object with `project` enum `ask | skip | trust`.
      - `apps/prism-agent/src/host/{coding,research,orchestrator}.ts`: collect each agent's coded package list, call `loadHostManifest(config, deps, coded)` once, and pass `[...coded, ...manifest, ...(deps.packages ?? [])]` to `createAgent`. The user scope always loads; the project scope is skipped whenever untrusted. Coded packages still win only by not duplicating: a duplicate is refused at start.
      - `apps/prism-agent/src/scenarios/manifest-package.ts` (new): writes a plain-JS `file:` fixture package (`@acme/manifest-fixture`, tool `fixture_echo`), installs it into a temp workspace's project manifest, sets a temp `PRISM_HOME`, starts the coding worker with `manifest: { project: "trust" }`, runs one scripted mock turn calling `fixture_echo`, and returns `{ status, toolResult, source }` plus an import marker. Exported `writeManifestFixturePackage` lets tests install the same fixture for other cases.
      - `apps/prism-agent/src/__tests__/manifest-load.test.ts` (new): `reference_host_loads_trusted_project_package` (scenario; tool result `fixture:trusted`, source `manifest:project`, imported once), `untrusted_project_scope_is_skipped` (default `ask` without UI and `skip` with UI neither prompt nor import), `ask_trust_prompt_remembers_the_answer` (UI confirm shows the manifest/packages, a second start with the same digest skips the prompt via `<PRISM_HOME>/trust.json`), `duplicate_coded_and_manifest_package_refused` (fixture named `@prism-agent/context-budget` fails with `HostStartError` naming it), `manifest_trust_setting_from_workspace_is_refused` (`readHostConfig` refuses a config inside workspace carrying `manifest.project: "trust"`; a `manifest` field in `.prism/packages.json` fails `manifest_unknown_field`; enum validation rejects `"always"`).
      - Docs & changelog: `apps/prism-agent/README.md` manifest/`manifest.project` section; `CHANGELOG.md` `## [Unreleased]` → `### Added` bullet. `docs/index.md`'s guide line ("built only on `@arnilo/prism` and the manifest") is now true with no edit.
    - **Verified.**
      - `bunx tsc --noEmit -p tsconfig.json` and `-p apps/prism-agent/tsconfig.json` → exit 0.
      - `bunx biome check` on all 7 touched/created TS files → clean; `bun apps/prism-agent/scripts/write-config-schema.ts --check` → fresh.
      - `bun test --timeout=0 apps/prism-agent/src/__tests__/manifest-load.test.ts` → 5 pass, 0 fail.
      - `bun test --timeout=0` on `manifest-load`, `host-config`, `hooks-trust`, `approval`, `cli`, `golden`, and `src/__tests__/reference-host-boundary.test.ts` → 33 pass, 0 fail across 7 files (boundary test confirms the reference host still imports only public surfaces).
      - `bun test --timeout=0 scripts/no-bare-swallow.test.mjs` → 4 pass.
      - `bun test --timeout=0 src/__tests__/docs.test.ts` → 73 pass, same 2 pre-existing unrelated failures as Tasks 10–11 (`docs_next_is_promoted`, `examples_demos_run_to_completion_and_emit_no_secret`).
    - **Findings for later tasks.**
      - `loadHostManifest` is the single manifest entry point for the three factories; Task 15 (`serve`) should pass each request's host UI/ownership through `HostDeps` so `"ask"` prompts work under `serve`. Plan 253 Task 15's config-inside-workspace refusal already existed in `cli/agents.ts::readHostConfig`; this task relies on it and adds coverage.

- [x] Task 13: host-builder `prism_run_host` — one scripted mock turn
  - Acceptance Criteria:
    - Functional:
      - `prism-host-builder` accepts `--run-entry <name>=<file>#<export>` (extending `check/targets.ts:24-46`, which parses `<file>#<export>` only today, with optional `<name>=` aliasing — or aligning `--run-entry` to `<file>#<export>`); the export is `(options: { model }) => Agent | Promise<Agent>`.
      - MCP tool `prism_run_host({ entry, prompt, script })`: `script` is a list of mock turns (assistant text or tool calls with JSON arguments, at most 8 turns, 32 calls). The check child builds the agent with a `createMockProvider` model playing the script, opens one session on an in-memory store override when the factory accepts `{ model, store }` (else the factory's store, reported), runs `prompt`, and returns `{ status, toolResults: [{ name, ok, denied, reason? }], suspended?: pendingIds, events: count }`, then disposes. Outbound fetch is refused as in `check/child.ts:29-38`.
      - The tool is annotated as executing host code, like `prism_inspect_host`; its result passes through the runner's redaction (after plan 266 Task 6's redact-before-truncate fix).
      - The skill's verification reference (`references/verification.md`) names `prism_run_host` for the behaviour step the skill requires.
    - Performance: One child process per call, bounded by `--check-timeout`.
    - Code Quality: Reuses the runner, child protocol and target parsing; one new child mode `run`.
    - Security: Host code runs in the existing filtered-environment child; no paid model call is possible (mock model, fetch refused).
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/host-builder/src/server.ts:169-215`, `check/child.ts:1-70`, `check/runner.ts`, `check/targets.ts`; `src/mock-provider.ts`
      - `packages/hosts/host-builder/skills/prism-host-builder/SKILL.md` and `references/verification.md`
    - Options Considered:
      - Run against the host's configured real model — rejected: a check must not spend money or leak data.
    - Chosen Approach:
      - A scripted mock turn in the existing check child.
    - API Notes and Examples:
      ```json
      { "entry": "coding", "prompt": "list files", "script": [{ "toolCalls": [{ "name": "ls", "arguments": { "path": "." } }] }, { "text": "done" }] }
      ```
    - Files to Create/Edit:
      - `packages/hosts/host-builder/src/{server,check/child,check/runner,check/targets}.ts`, `packages/hosts/host-builder/bin/prism-host-builder.ts`
      - `packages/hosts/host-builder/src/__tests__/run-host.test.ts`: new
      - `packages/hosts/host-builder/skills/prism-host-builder/references/verification.md`, `packages/hosts/host-builder/README.md`, `CHANGELOG.md`
    - References:
      - host-builder-app feature bullet "A behaviour check in the host-builder MCP"
  - Test Cases to Write:
    - `run_host_reports_tool_result_and_denial` (a factory with a hard-deny hook).
    - `run_host_reports_suspension_ids`.
    - `run_host_refuses_outbound_fetch`.
    - `run_host_script_bounds_are_enforced`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — an MCP tool and a CLI flag
    - Docs pages to create/edit:
      - `packages/hosts/host-builder/README.md`: the tool and flag
      - skill `references/verification.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-22):
    - **What changed.**
      - `check/targets.ts`: `parseTarget` accepts the new `--run-entry` flag and optional `<name>=` alias (only for `--run-entry`; `--entry` and `--package` still reject/ignore an alias shape as before, and a malformed alias/path is still `ERR_PRISM_HOST_BUILDER_ENTRY`). `CheckTargets` gains `runEntries`; `resolveCheckTargets(root, entries, packages, runEntries)` parses them at server start.
      - `check/script.ts` (new): `validateRunHostInput` bounds `script` to 1–8 turns and at most 32 tool calls (plus non-empty prompt, JSON-object arguments); malformed input throws `ERR_PRISM_HOST_BUILDER_ENTRY`.
      - `check/runner.ts`: `CheckKind` gains `"run"`; `RunCheckOptions` gains `input?: unknown` (or `prompt`/`script` shorthand) written to a mode-0600 temp `input.json` passed to the child after `<file> <export>`; every check still gets one child, the allowlisted environment, output caps, process-group kill on timeout and `redactSecrets`.
      - `check/child.ts`: new `run` mode. Imports the factory, builds a scripted `ModelProvider` via `createMockProvider` (one turn per script step; text and toolCalls with generated ids `run-<turn>-<call>`, exhaustion yields `done`), and calls `factory({ model, store })`. `model` is the mock provider object with `provider`/`model` fields too, so a factory can register it as a provider or pass it as a model ref; `store` is a proxy around `createMemorySessionStore()` whose use is detected to report `store: "memory" | "factory"`. Opens one session, subscribes to events, runs `prompt`, and returns `{ status, toolResults: [{ name, ok, denied, reason? }], suspended?: approvalIds, events, store }`, then disposes the agent (and drains/closes the event pump) in `finally`. `guardFetch` is active across factory and run; a refused fetch (or a caught fetch attempt) raises `ERR_PRISM_HOST_BUILDER_CHECK_MODEL_CALL` with the query/fragment-stripped URL.
      - `server.ts`: `HostBuilderMcpOptions.runEntries`; registers `prism_run_host({ entry, prompt, script })` with `CHECK` annotations (executes host code) and the same version-check/`answer` path as the other checks, so results pass through `runHost`/runner redaction. No configured run entry returns `guidance`; an unknown entry returns `configured`; script bounds return `{ ok: false, error: { code, message } }` without spawning a child.
      - `bin/prism-host-builder.ts`: `--run-entry` parsing (repeatable), target validation at start, passing `runEntries` to the server; help text now names `prism_run_host` among the four check tools and documents the flag.
      - `src/__tests__/run-host.test.ts` (new): the four required cases (`run_host_reports_tool_result_and_denial` with an echo tool and a hook-denied call, `run_host_reports_suspension_ids` with an ask hook, `run_host_refuses_outbound_fetch`, `run_host_script_bounds_are_enforced` for >8 turns, >32 calls and empty script) plus store-override reporting (`"factory"` when ignored), alias/path refusal/guidance and a stdio CLI `--run-entry` call. `server.test.ts` and `bin.test.ts` updated for the eighth tool and help text.
      - Docs: `packages/hosts/host-builder/README.md` (MCP flags/table, run factory convention with a typed example, script/result shape, security/cost notes), `skills/prism-host-builder/references/verification.md` (behaviour step names `prism_run_host`, step 7 tool list), root `CHANGELOG.md` and `packages/hosts/CHANGELOG.md` (`Unreleased` Added, with Security note).
    - **Verified.**
      - `bunx tsc --noEmit -p packages/hosts/tsconfig.json` → exit 0.
      - `bun test --timeout=0 packages/hosts/host-builder/src` → 96 pass / 0 fail across 9 files.
      - `bun test --timeout=0 src/__tests__/host-builder-kit.test.ts` → 15 pass / 0 fail (skill/README gate clean).
      - `bun scripts/host-builder-index.mjs --check` → `fresh` (`prism 0.15.0`, indexes unchanged).
      - `bunx biome check` on the 10 touched TS files → clean; `bun test --timeout=0 scripts/no-bare-swallow.test.mjs` → 4 pass / 0 fail.
      - `bun test --timeout=0 src/__tests__/docs.test.ts` → 73 pass, same 2 pre-existing unrelated failures (`docs_next_is_promoted`, `examples_demos_run_to_completion_and_emit_no_secret`).
    - **Findings for Task 14.**
      - The host-builder tool list is now 8 (4 read-only lookups + 4 code-executing checks); Task 14 adds `prism_scan_retired` as a ninth read-only tool and must update `server.test.ts`'s exact list/count again. The skill gate (`host-builder-kit.test.ts`) passes with the updated verification reference; no index regeneration was needed because no public API/example/error changed.

- [x] Task 14: A machine-readable retired-name map and a scan tool
  - Acceptance Criteria:
    - Functional:
      - `scripts/host-builder-index.mjs` writes `packages/hosts/host-builder/data/retired-names.json` (committed and checked by `--check`, matching `api.json`/`errors.json`/`examples.json`; only `data/examples/**` is git-ignored and generated at pack time) from `scripts/retired-names.json` (`packages`, `successors`, `subpaths`, `exports`, `errorCodes`, `cliFlags`) and `scripts/retired-tool-names.json`, plus the hand table in `references/upgrading.md:30-60` as `{ retired, useInstead }` rows (extracting backticked identifiers separately from multi-token/prose cells). `--check` fails when it is stale.
      - MCP tool `prism_scan_retired({ paths? })` and CLI `prism-host-builder scan [<dir>]` scan `.ts`, `.tsx`, `.js`, `.mjs`, `.json` files under the project root (skipping `node_modules`, `dist`, `.prism/packages`) for retired package names, subpaths, exports used in import specifiers or named imports, and error codes; each hit is `{ file, line, name, kind, useInstead? }`. Bounded to 10,000 files and 1,000 hits.
      - `references/upgrading.md` points at the tool and keeps its prose table as the human view.
    - Performance: One pass per file with a single combined matcher.
    - Code Quality: The map is generated, never hand-copied; the scanner reuses the index loading in `indexes.ts`.
    - Security: Read-only; paths are contained in the project root (plan 253's resolver).
  - Approach:
    - Documentation Reviewed:
      - `scripts/retired-names.json` (keys `packages`, `successors`, `subpaths`, `exports`, `errorCodes`, `cliFlags`, `vocabulary`, `allow`), `scripts/retired-names.mjs`, `scripts/retired-tool-names.json`
      - `packages/hosts/host-builder/skills/prism-host-builder/references/upgrading.md` (the retired-name map table); `packages/hosts/host-builder/src/indexes.ts`
    - Options Considered:
      - Ship `scripts/retired-names.json` as is — rejected: it carries repo-only `allow` paths and no upgrade table rows.
    - Chosen Approach:
      - A generated data file plus a scan tool in host-builder.
    - API Notes and Examples:
      ```bash
      prism-host-builder scan .
      # src/agent.ts:3 @arnilo/prism-provider-anthropic (package) → @arnilo/prism-ai/anthropic
      ```
    - Files to Create/Edit:
      - `scripts/host-builder-index.mjs`; `packages/hosts/host-builder/data/retired-names.json` (generated and committed, checked by `--check`)
      - `packages/hosts/host-builder/src/{server,indexes}.ts` (update `HostBuilderIndexName`/`COMPACT_AT`/`hostBuilderIndexVersion`), `packages/hosts/host-builder/src/scan.ts`: new; `bin/prism-host-builder.ts`; `src/__tests__/packaging.test.ts` (index list at `:165-171`)
      - `packages/hosts/host-builder/src/__tests__/scan.test.ts`: new
      - `packages/hosts/host-builder/skills/prism-host-builder/references/upgrading.md`, `README.md`, `CHANGELOG.md`
    - References:
      - host-builder-app feature bullet "Machine-readable retired-name map and a scan tool"
  - Test Cases to Write:
    - `scan_finds_retired_package_import_with_successor`.
    - `scan_skips_node_modules_and_managed_dir`.
    - `retired_map_is_current` (`--check`).
    - `scan_bounds_are_enforced`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — an MCP tool, a CLI subcommand, a data file
    - Docs pages to create/edit:
      - `packages/hosts/host-builder/README.md`, skill `references/upgrading.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-22):
    - **What changed.**
      - `scripts/host-builder-index.mjs`: writes `data/retired-names.json` (same header + `contentHash` + `--check` handling as the other indexes) from `scripts/retired-names.json` (`packages`, `successors`, `subpaths`, `exports`, `errorCodes`, `cliFlags`), `scripts/retired-tool-names.json` (`tools`) and the `references/upgrading.md` table (`table`: 27 table lines produce 33 `{ retired, useInstead }` rows by splitting backticked left-cell identifiers; right-cell markdown backticks are stripped for plain display text). Missing sources in fixture roots yield empty sections so existing index fixtures still build. Regenerating changed `data/{api,errors,examples}.json` alongside the new file.
      - `src/indexes.ts`: `HostBuilderIndexName` adds `"retired-names"`, `COMPACT_AT` gains 2, `HostBuilderIndexes` gains the `"retired-names"` entry, and `hostBuilderIndexVersion` checks all four indexes. Added and root-exported `RetiredNamesIndex`, `RetiredNameRow`, `RetiredExportRecord`, `RetiredToolRecord` from `src/index.ts`; baseline `arnilo__prism-hosts.txt` regenerated through `runGates` (`updated: true`).
      - `scripts/retired-names.mjs`: excludes the generated `packages/hosts/host-builder/data/retired-names.json` so the repo sweep does not flag its own mirror.
      - `src/scan.ts` (new): `scanRetired({ root, paths?, index?, maxFiles?, maxHits? })` resolves every input through plan 253's `createContainedPathResolver` (`roots: [root]`, symlinks followed, `mustExist`), refuses paths outside the root with `ERR_PRISM_HOST_BUILDER_ENTRY`, walks sorted async `readdir` entries (skipping symlinks and `node_modules`, `dist`, `.git`, `.prism/packages`), scans `.ts`, `.tsx`, `.js`, `.mjs`, `.json` with one combined regex per file (import/export-from clauses plus retired packages, subpaths and error codes), and reports `{ file, line, name, kind, useInstead? }` hits with `kind` `package | subpath | export | error`. `useInstead` prefers `successors` for packages, else the upgrading table. Result: `{ hits, files, truncated, note? }`, bounded to 10,000 files and 1,000 hits.
      - `src/server.ts`: registers read-only `prism_scan_retired({ paths? })` (accepts a string or string array, max 100 paths), using the `"retired-names"` index through `answer()` so version checks/warnings apply; `upgrade-host` prompt now names `prism_scan_retired` and `prism-host-builder scan .`.
      - `bin/prism-host-builder.ts`: `scan [<dir>]` subcommand (default cwd), prints `file:line name (kind) → useInstead` lines, notes truncation on stderr, exits 1 on hits/errors, 0 when clean, 2 on usage errors; USAGE updated.
      - Docs/tests: `README.md` adds the index row, the read-only tool row and bounds/containment text; `skills/prism-host-builder/SKILL.md` lists `retired-names.json`; `references/upgrading.md` points at the tool/CLI and keeps the table as the human view; root `CHANGELOG.md` and `packages/hosts/CHANGELOG.md` updated. `packaging.test.ts` requires `host-builder/data/retired-names.json`; `indexes.test.ts` copies four indexes; `server.test.ts` now expects 9 tools (5 read-only) and checks version mismatch for `prism_scan_retired`; new `src/__tests__/scan.test.ts` covers all four required cases plus containment, MCP and CLI paths.
      - `scripts/budgets.json`: `hosts` packedBytes 1,020,660 → 1,147,909 and unpackedBytes 4,420,006 → 5,149,780, with dated reasons (the 304 KB generated map exceeds the 5% headroom; no dependency).
    - **Verified.**
      - `bunx tsc --noEmit -p packages/hosts/tsconfig.json` → exit 0.
      - `bun test --timeout=0 packages/hosts/host-builder/src` → 102 pass / 0 fail across 10 files (`scan.test.ts` 6 pass).
      - `bun test --timeout=0 scripts/host-builder-index.test.mjs` → 10 pass / 0 fail (includes budget gate and fixture freshness).
      - `bun test --timeout=0 src/__tests__/host-builder-kit.test.ts` → 15 pass / 0 fail.
      - `bun test --timeout=0 src/__tests__/packaging.test.ts` → 63 pass / 0 fail.
      - `bun scripts/host-builder-index.mjs --check` → `fresh` (`prism 0.15.0`, `packages: 7`, `errors: 610`, `examples: 122`; four indexes).
      - `bunx biome check` on the 11 touched TS/JS/JSON files → clean; `scripts/no-bare-swallow.test.mjs` → 4 pass.
      - `scripts/retired-names.test.mjs`: 6 pass, 1 pre-existing fail (`no_retired_name_in_live_tree` still lists `packages/hosts/channels/README.md:258 operationId` and `packages/tools/work/README.md:196 closeWorkerPool`); the new generated mirror is excluded and adds no hits.
      - `src/__tests__/docs.test.ts` → 73 pass, same 2 pre-existing unrelated failures.
      - `scripts/budget-gate.test.mjs`: pre-existing failures remain (`apps/prism-agent` 59 vs 55 sync calls, `packages/hosts/host-builder` 39 vs 37 from earlier check-runner work, complexity ratchet); Task 14 adds no sync call (scanner uses `node:fs/promises`).
    - **Findings/deviations for Task 15.**
      - `prism_scan_retired` is the fifth read-only lookup; the server now lists 9 tools (5 read-only lookups + 4 code-executing checks). `HostBuilderIndexName` and `HostBuilderIndexes` changed publicly, so `HostBuilderIndexName` covers four names and the hosts compat baseline carries the additive types.
      - Invalid scan paths reuse `ERR_PRISM_HOST_BUILDER_ENTRY` (no new error code/index churn); they fail as an MCP tool error and CLI exit 1. `prism-host-builder scan` exits 1 when hits exist (matching the retired-name sweep), 0 when clean.
      - Task 14 ships `retired-names.json` (304 KB, 106 packages / 3,389 exports / 147 error codes / 33 table rows); future growth of that map or the scanner's shipped source needs the same budget attribution.

- [x] Task 15: `prism-agent serve` — the reference agents over AG-UI with per-key ownership
  - Acceptance Criteria:
    - Functional:
      - New command `prism-agent serve [--config <file>] [--port <n>]` serves the orchestrator, coding and research agents over `@arnilo/prism-hosts/ag-ui` (one route per agent) on `Bun.serve`, bound to `127.0.0.1` unless the host config sets `serve.hostname`.
      - Host config gains `serve: { hostname?, port?, keys: [{ key: "env:NAME" | "keyring:name", tenantId, userId, agents?: string[] }] }`. The `Bun.serve` wrapper compares each request's bearer token in constant time (kit `bearerMatches`) to each resolved key before calling `createAgUiHandler` (which returns 403 on failed `authorize`, `packages/hosts/ag-ui/src/handler.ts:156`); the matched entry's `{ tenantId, userId }` is the request's ownership scope and principal. No key → 401; a key not allowed for the agent → 403. Under `serve`, agents are constructed with `ownership: undefined` so per-request `authorization.ownership` scopes sessions without tripping `ERR_PRISM_OWNERSHIP_WIDEN` (`handler.ts:206,:542-544`). The hard-coded `prism-agent` tenant (`host/coding.ts:86-87,:97`; `research.ts:32` and `orchestrator.ts:26` already take `deps.ownership`) is used only by the CLI commands.
      - Sessions use the AG-UI registry (plans 247 Task 4, 262 Task 3); approvals surface as AG-UI interrupts and resume over the durable suspension (plan 262 Task 4).
      - SIGTERM closes the server through `runHostCommand`; with plan 269 Task 8 landed, it drains and serves `/healthz` and `/readyz` (that task adds the wiring).
      - A scenario (`src/scenarios/serve-two-tenants.ts`) runs two keys against one server on the mock provider: each tenant's thread is invisible to the other (404 on the other's thread id).
    - Performance: One agent per configured agent name, shared across requests; sessions bounded by the registry.
    - Code Quality: Uses kit, CLI kit and AG-UI public exports only; no protocol code in the app.
    - Security: Keys are refs; loopback by default; ownership comes only from the matched key, never from a request field.
  - Approach:
    - Documentation Reviewed:
      - `apps/prism-agent/src/host/coding.ts:25-40`, `bin/prism-agent.ts`, `src/cli/args.ts`; `packages/hosts/ag-ui/src/handler.ts:129-190`
      - Plans 247 Task 4, 254 (AG-UI ownership), 262 Tasks 2–4
      - roadmap §2.13 (the reference host is for testing and proof, never published)
    - Options Considered:
      - Serve over A2A instead — rejected for the first mode: AG-UI has the renderer and interrupt flow the scenarios can assert; A2A can follow.
      - Map keys to ownership in a package — rejected: key-to-principal mapping is host opinion (references/prism.md §1).
    - Chosen Approach:
      - A server command on the shipped protocol host, ownership from configured keys.
    - API Notes and Examples:
      ```jsonc
      { "serve": { "port": 8787, "keys": [{ "key": "env:ACME_KEY", "tenantId": "acme", "userId": "ops" }] } }
      ```
    - Files to Create/Edit:
      - `apps/prism-agent/src/cli/serve.ts`, `apps/prism-agent/src/host/serve.ts`: new; `src/cli/args.ts`, `bin/prism-agent.ts`, `src/host/{config,config-schema,coding,research,orchestrator}.ts` (ownership parameter)
      - `apps/prism-agent/src/scenarios/serve-two-tenants.ts`, `apps/prism-agent/src/__tests__/serve.test.ts`: new
      - `apps/prism-agent/README.md`, `CHANGELOG.md`
    - References:
      - host-builder-app feature bullet "An enterprise reference mode (`prism-agent serve`)" (server and ownership half)
  - Test Cases to Write:
    - `serve_two_tenants_cannot_see_each_other` (the scenario).
    - `serve_refuses_missing_and_wrong_key`; `key_not_allowed_for_agent_is_403`.
    - `serve_binds_loopback_by_default`.
    - `serve_key_literal_in_config_is_refused`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a reference host command and config section
    - Docs pages to create/edit:
      - `apps/prism-agent/README.md`: `serve`, keys and ownership
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-22):
    - **What changed.**
      - `apps/prism-agent/src/host/config.ts`: added `HostServeConfig` / `HostServeKey` / `ServeAgentName`, `HostConfig.serve?: { hostname?, port?, keys: [{ key, tenantId, userId, agents? }] }`; `HostDeps` gains optional `principal` and allows `ownership: null` / `principal: null` as the serve sentinel for an unset factory default. Added `DEFAULT_OWNERSHIP`, `DEFAULT_PRINCIPAL`, `hostOwnership`, `hostPrincipal`. `loadHostConfig` validates each `serve.keys[i].key` is an `env:NAME` or `keyring:name` ref and refuses a literal before storing it (no secret echo); host config must still sit outside the workspace through `readHostConfig`.
      - `apps/prism-agent/src/host/config-schema.ts` + regenerated `prism-agent.schema.json`: closed `serve` object (`hostname`, `port` 0–65535, required non-empty `keys`, per-key required `key`/`tenantId`/`userId` and optional `agents` enum `orchestrator|coding|research`). Schema freshness check passes.
      - `apps/prism-agent/src/host/serve.ts` (new): `startServeHost(config, options)` resolves every key ref through kit `resolveTokenRef` (catching `TokenRefError` as `HostStartError` exit 2), creates one shared agent per agent name with `ownership: null, principal: null`, and mounts `createAgUiHandler` on `Bun.serve` at `/ag-ui/orchestrator`, `/ag-ui/coding` and `/ag-ui/research` (also `/<agent>/ag-ui`). The wrapper compares the bearer header against every resolved key with kit `bearerMatches` (no early break): missing/wrong key → 401 with `WWW-Authenticate: Bearer`; matched key not listing the route agent → 403; both JSON error bodies use `ERR_PRISM_AG_UI_FORBIDDEN`. `authorize` returns only the matched key's `{ tenantId, userId }` ownership. Because AG-UI's `AgUiAuthorization` carries ownership only, an app-side `Agent`/`Session` proxy adds `principal: { kind: "user", id: key.userId }` to `session.stream`/`session.resume` when run options carry an ownership; this keeps tools-coding's durable-principal guard working without pinning a principal on serve agents. Binds `127.0.0.1` by default, honors `serve.hostname` / `--port` / `serve.port` (default 8787), applies `hostOriginGate` on loopback binds, answers `GET /healthz` and `/readyz` (503 while closing), and `close()` is idempotent (stop listener, close all three AG-UI handlers, dispose all three agents).
      - `apps/prism-agent/src/host/{coding,research,orchestrator}.ts`: coding uses `hostOwnership`/`hostPrincipal` for its agent config and tools-coding pinned principal (default CLI `prism-agent`; `null` omits both); research uses `hostOwnership` and accepts an explicit `deps.principal`; orchestrator omits `null` ownership/principal. CLI/scheduler/scenario defaults are unchanged.
      - `apps/prism-agent/src/cli/args.ts`, `bin/prism-agent.ts`, `src/cli/serve.ts` (new): `serve [--config <file>] [--port <n>]` parsed with `--port` 0–65535 and rejected on non-serve commands; help lists six commands; `serveCommand` opens through `readHostConfig`, passes `deps.packages` + `PRISM_AGENT_MOCK` packages, reports `prism-agent serve listening on http://<host>:<port> (routes: /ag-ui/<agent>)` to stderr, waits for `stopped` or abort, closes via `runHostCommand` with `onSignal: "stop"` and writes the standard exit line (SIGTERM/SIGINT exit 0).
      - `apps/prism-agent/src/scenarios/serve-two-tenants.ts` (new): `serveTwoTenants(root?)` starts one server on the mock provider with two env-ref keys (acme/alice, globex/bob), runs a coding text turn for each, and verifies each tenant gets `404 ERR_PRISM_AG_UI_NOT_FOUND` on the other tenant's thread id.
      - `apps/prism-agent/src/__tests__/serve.test.ts` (new, 7 tests): the scenario; missing/wrong key 401 and good run 200; key restricted to coding gets 403 on orchestrator/research and 200 on coding; loopback binding + healthz + foreign-origin gate and serve agents' `ownership === undefined`; literal key refused at config load and CLI exit 2 without echo; AG-UI approval interrupt + resume writes the file (proving principal injection and durable suppression); serve arg parsing and direct `serveCommand` start/stop exit 0. Exported `serve` types/helpers from `src/host/index.ts` and `src/host/serve.ts`.
      - Docs: `apps/prism-agent/README.md` adds "Serving over AG-UI" (config, routes, auth statuses, ownership/principal, thread isolation, health, signals), six-command entry list and scenario row; root `CHANGELOG.md` `## [Unreleased]` Added bullet with Security note.
    - **Verified.**
      - `bunx tsc --noEmit -p apps/prism-agent/tsconfig.json` → exit 0; root `bunx tsc --noEmit` → exit 0.
      - `bun test --timeout=0 apps/prism-agent/src/__tests__/serve.test.ts` → 7 pass / 0 fail.
      - `bun test --timeout=0 apps/prism-agent/src/__tests__/{serve,host-config,host-wiring,cli,cli-exit-and-signals}.test.ts` → all pass (27 + 17 pass, 0 fail).
      - `bun test --timeout=0 apps/prism-agent/src` → 119 pass, 1 skip, 1 failure: `eval-suite-report.test.ts` `host_eval_report_bytes_unchanged` fails only under the full parallel suite with actual digest `07cb057a…`; that test passes alone (`39218d26…`) and passes alongside `serve.test.ts`; the failure also reproduces with `serve.test.ts` excluded. Treat as the existing cross-file/timing-sensitive report pin, not Task 15; no assertion was weakened.
      - `bun scripts/no-bare-swallow.mjs` equivalent test `scripts/no-bare-swallow.test.mjs` 4 pass; `src/__tests__/reference-host-boundary.test.ts` 4 pass; `src/__tests__/docs.test.ts` 73 pass with the same 2 pre-existing failures (`docs_next_is_promoted`, `examples_demos_run_to_completion_and_emit_no_secret`).
      - `bun apps/prism-agent/scripts/write-config-schema.ts --check` fresh; `bun scripts/host-builder-index.mjs --check` was fresh at check time (later became stale because unrelated concurrent edits in the shared checkout touched packages/memory and packages/knowledge; Task 16 changes no public package surface); `bunx biome check` on the 12 touched TS files clean.
      - Live CLI smoke: spawned `bin/prism-agent.ts serve --config … --port 0` with `PRISM_AGENT_MOCK=text`, read the stderr listener line, `GET /healthz` 200, SIGTERM exited 0 with `{"type":"prism-agent.exit","code":0}`.
      - Retired-name sweep: only the 2 pre-existing live-tree hits (`packages/hosts/channels/README.md:258 operationId`, `packages/tools/work/README.md:196 closeWorkerPool`); Task 15 adds none. No public package API changed, so no compat baseline/data index regeneration was needed.
    - **Findings for Task 16.**
      - The serve host creates all three agents once and calls `createAgUiHandler` with a per-request authorization callback plus `agentWithPrincipal`; the enterprise profile can be assembled in the existing agent factory calls (`createCodingWorker` / `createResearchWorker` / `createOrchestrator` via `HostDeps` or a dedicated profile layer) without changing the server wrapper. `packages` in `ServeHostOptions` may be a per-agent function so tests can script each worker; `serveTwoTenants` shows the two-key/two-tenant setup.
      - `/healthz` and `/readyz` are currently simple routes in `serve.ts`; when Plan 269 Task 8 lands, replace them with the kit lifecycle `respond` and drain handshake. The CLI currently uses `onSignal: "stop"` and stops accepting/aborts in-flight streams on close; Plan 269 should change that to its bounded drain without changing the HTTP status contract (401/403 before AG-UI, 404 foreign thread).
      - Per-request principal is injected at the `Session` proxy boundary because AG-UI's public `AgUiAuthorization` has `ownership` only. If Plan 269/273 adds `principal` to `AgUiAuthorization` or `runOptionsFor`, remove the proxy and pass `authorization.principal` directly. Until then, serve agents have `ownership`/`principal` unset and the wrapper derives principal `{ kind: "user", id: key.userId }` from the matched key's ownership.

- [x] Task 16: The reference host's `enterprise` profile — governance, observability, guardrails, a sandbox
  - Acceptance Criteria:
    - Functional:
      - Host config gains `profile: "default" | "enterprise"` (default `"default"`, which loads nothing new). `enterprise` adds to every agent: `@arnilo/prism-extensions/governance` (an inline policy from `governance` in the host config using the real rule schema `{ tools?, effects?, scopes?, ..., outcome: "allow" | "deny" | "approval" }`; default denies `shell` when unsandboxed — `sandbox !== "none"` is enforced at coding-agent startup, since governance rules have no `unless: { sandbox: true }` predicate — and requires approval for external/network effects), `@arnilo/prism-extensions/observability` (the package builds no exporter and emits no `tenantId` span attribute; wire `createInMemoryTelemetry()` + `createOpenTelemetryInstrumentation()` in the scenario and host telemetry setup, asserting `prism.run_id` on spans plus tenant on governance audit until Plan 273 adds tenant span attributes), `@arnilo/prism-extensions/guardrail-packs` (the shipped `output-secrets` with explicit `options: { stages: ["output", "tool_result"], action: "redact" }`, and `injection-markers` packs), and requires `sandbox` not `"none"` for the coding agent (plan 266 Task 3's field) — start fails otherwise.
      - `mcp`, `model-router` and `devtools` are listed as optional profile entries (`profile.mcp`, `profile.router`, `profile.devtools`), off unless configured; each that is on is loaded with its own config section.
      - A scenario (`src/scenarios/enterprise-profile.ts`) runs one coding turn under `serve` with two tenants on the mock provider and asserts: a governance deny is audited with the tenant, a span carries the run id (and tenant context attached by the host/scenario until Plan 273 adds tenant span attributes), a planted secret in a tool result is redacted by the guardrail pack, and the run used the configured sandbox backend (`native` in the scenario).
    - Performance: Per tool call, the governance, guardrail and observability hooks run; the README states this cost and that `default` avoids it.
    - Code Quality: Profile assembly is one function; the agents do not branch per package.
    - Security: The profile fails closed at start when its policy, sandbox or exporter config is invalid; no profile setting comes from the workspace.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/{governance,observability,guardrail-packs,mcp,model-router}/README.md`; `packages/hosts/devtools/README.md`
      - `apps/prism-agent/src/host/coding.ts` (package list), plan 266 Task 3 (sandbox)
      - host-builder-app feature bullet (the list of unwired packages)
    - Options Considered:
      - Turn these on by default in the reference host — rejected: the default scenarios must stay deterministic and cheap; the profile is opt-in.
      - Wire every package unconditionally in `enterprise` — rejected: MCP and router need external servers or several models; optional entries keep the scenario offline.
    - Chosen Approach:
      - One opt-in profile with a deterministic scenario.
    - API Notes and Examples:
      ```jsonc
      { "profile": "enterprise", "sandbox": "native", "governance": { "rules": [{ "tools": ["shell"], "outcome": "deny" }, { "effects": ["external"], "outcome": "approval" }] } }
      ```
    - Files to Create/Edit:
      - `apps/prism-agent/src/host/profile.ts`: new; `src/host/{coding,research,orchestrator,config-schema,config}.ts`
      - `apps/prism-agent/src/scenarios/enterprise-profile.ts`, `apps/prism-agent/src/__tests__/enterprise-profile.test.ts`: new
      - `apps/prism-agent/package.json` (no new dependency: the bundles are already listed)
      - `apps/prism-agent/README.md`, `CHANGELOG.md`
    - References:
      - host-builder-app feature bullet "An enterprise reference mode (`prism-agent serve`)" (governance, observability, sandbox half)
  - Test Cases to Write:
    - `enterprise_profile_audits_deny_with_tenant`.
    - `enterprise_profile_span_has_tenant_and_run`.
    - `enterprise_profile_redacts_planted_secret`.
    - `enterprise_profile_refuses_unsandboxed_coding`.
    - `default_profile_loads_no_enterprise_package` (`inspect()` lists none).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — reference host config and behaviour under the profile
    - Docs pages to create/edit:
      - `apps/prism-agent/README.md`: "Enterprise profile" with the per-call cost
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-22):
    - **What changed.**
      - `apps/prism-agent/src/host/config.ts`: added `HostProfile = "default" | "enterprise"`, `HostDevtoolsConfig` (devtools options plus `agent?: ServeAgentName`, default `coding`), and `HostConfig` fields `profile?`, `governance?: GovernanceConfig`, `mcp?: McpPackageConfig`, `router?: ModelRouterConfig`, `devtools?: HostDevtoolsConfig`; `HostDeps` gains `telemetry?: HostTelemetry`. `loadHostConfig` materializes `profile: config.profile ?? "default"` and resolves `/governance/audit/path` relative to the config file alongside `storePath`, `workspace`, `external.profilesRoot` and binary paths.
      - `apps/prism-agent/src/host/config-schema.ts` + regenerated `prism-agent.schema.json`: `profile` enum; `governance` reuses `governanceConfigSchema`, `mcp` reuses `mcpConfigSchema`, `router` reuses `modelRouterConfigSchema` through `closed()`; `devtools` is a closed object (`agent`, `hostname`, `port`, `token`, `allowedHosts`, `allowedOrigins`, `keepAliveMs`, `maxStalledMs`, `maxPageSize`). `closed()` now strips `default` too, so embedded package schemas cannot materialize package defaults into the loaded host config. Schema freshness check passes.
      - `apps/prism-agent/src/host/profile.ts` (new): one profile assembly function `profilePackages(config)` returns nothing for `default` and, for `enterprise`, `governance(enterpriseGovernanceConfig(config))`, `observability({ serviceName: "prism-agent" })`, `guardrailPacks({ packs: [{ id: "output-secrets", options: { stages: ["output", "tool_result"], action: "redact" } }, "injection-markers"] })`, plus optional `mcp(config.mcp)` / `modelRouter(config.router)` only when configured. `enterpriseGovernanceConfig` uses host `governance.rules` when supplied (else defaults: `default: "allow"`, `effects: ["external", "network"]` approval, `shell` deny when `sandbox === "none"`) and defaults `audit` to `{ store: "memory" }`; other `GovernanceConfig` fields pass through. `assertEnterpriseSandbox` fails start with `HostStartError` for `sandbox: "none"` in enterprise and for `sandbox: "e2b"` without `e2b`. `createHostTelemetry()` creates `createInMemoryTelemetry()` + `createOpenTelemetryInstrumentation({ tracer, meter })`, exposes observe hooks for the event catalog, `bindRun`, `bindSession`, `tenantOf` and `runTenants`; `run.started` maps a bound session/thread id to the kernel `runId` for tenant context. `profileHooks` composes telemetry hooks with caller hooks only under enterprise.
      - `apps/prism-agent/src/host/{coding,research,orchestrator}.ts`: each spreads `...profilePackages(config)` into its coded package list before manifest/deps (so manifest duplicate detection covers enterprise packages) and passes `profileHooks(config, deps)`; orchestrator now accepts `deps.hooks`. `codingSandboxConfig` calls `assertEnterpriseSandbox` (existing default-profile messages unchanged).
      - `apps/prism-agent/src/host/serve.ts`: `startServeHost` always creates/uses a `HostTelemetry` and returns it plus optional `devtools`; enterprise `devtools` config starts `serveDevtools` on the selected agent (default `coding`) and closes it with the host (failed start stops the listener/handlers/agents); the async fetch wrapper clones the AG-UI JSON body before dispatch and binds `threadId` to the matched key's tenant, so `run.started` maps each actual kernel run id in `telemetry.runTenants`.
      - `apps/prism-agent/src/scenarios/enterprise-profile.ts` + `apps/prism-agent/src/__tests__/enterprise-profile.test.ts` (new): two tenants (`acme/alice`, `globex/bob`) under `serve` on the mock provider; config has `profile: "enterprise"`, `sandbox: "native"`, explicit governance rules denying a read tool `restricted_action` and requiring approval for external/network effects; mock turns call `restricted_action` (denied + audited), `leak_secret` (returns a secret-shaped string in a tool result, redacted by `output-secrets` at `tool_result`), then finish. Fixture packages register the two tools and capture the `governance.audit` service; provider `onRequest` capture proves the secret never reaches the provider and `[redacted:no-secret-material-in-tool-result]` is present. The scenario returns tenant results with kernel run ids, audit records and denied records, copied in-memory spans, `spanTenants`, redaction status, coding package sandbox and loaded package names. Tests: the five plan cases (`enterprise_profile_audits_deny_with_tenant`, `enterprise_profile_span_has_tenant_and_run`, `enterprise_profile_redacts_planted_secret`, `enterprise_profile_refuses_unsandboxed_coding`, `default_profile_loads_no_enterprise_package`) plus config-schema validation, optional `mcp`/`router`/`devtools` loading and invalid governance rule fail-closed; 8 pass.
      - `apps/prism-agent/src/bun-module.d.ts`: added the two Bun globals (`serve`, `Transpiler`) used by the imported devtools source so app `tsc` stays clean without adding `@types/bun` globals (known fetch-shape conflict). `apps/prism-agent/package.json` unchanged (no new dependency; bundles and hosts were already listed).
      - Docs: `apps/prism-agent/README.md` adds "Enterprise profile" (packages, governance defaults/example, sandbox refusal, host telemetry/tenant binding, optional entries, per-call cost vs default) and the scenario row; root `CHANGELOG.md` `## [Unreleased]` Added entry with Security note.
    - **Compromises / deviations.**
      - Optional profile entries are top-level host config sections `mcp`, `router`, `devtools` (the plan's `profile.mcp`/`profile.router`/`profile.devtools` shorthand) because `profile` itself is the required string union. `devtools` is loaded as a host inspector started by `serve`, not as a Prism package.
      - Observability package still builds no exporter and emits no tenant span attribute. Host telemetry binds tenant context in `runTenants` keyed by kernel run id; spans carry `prism.run_id`, and governance audit records carry the tenant/user ownership. Plan 273 can move tenant into span attributes.
      - Host `governance.rules` replaces the profile default rules when supplied (with `default: "allow"` unless the host sets one); audit defaults to memory and all other `GovernanceConfig` fields pass through. `shell` deny is in defaults only when unsandboxed, while startup already refuses enterprise unsandboxed coding.
      - `serveDevtools` token refs resolve against `process.env` (existing devtools API); `ServeHostOptions.env` overrides serve key refs only. Untested paths: live Docker/e2b/OTLP exporters (none wired); `devtools.token` refs beyond package validation.
    - **Verified.**
      - `bun test --timeout=0 apps/prism-agent/src/__tests__/enterprise-profile.test.ts` → 8 pass / 0 fail.
      - `bun test --timeout=0 apps/prism-agent/src/__tests__/{enterprise-profile,host-config,coding-sandbox,serve,host-wiring,manifest-load}.test.ts` → all pass.
      - `bun test --timeout=0 apps/prism-agent/src` → 127 pass, 1 skip, 1 failure: pre-existing parallel-suite `eval-suite-report.test.ts` digest mismatch (`07cb057a…` vs `39218d26…`); passes alone and untouched by Task 16.
      - `bunx tsc --noEmit -p apps/prism-agent/tsconfig.json` → 0; root `bunx tsc --noEmit` → 0; `bunx biome check` on all touched TS files clean.
      - `bun apps/prism-agent/scripts/write-config-schema.ts --check` fresh; `bun scripts/host-builder-index.mjs --check` fresh; `src/__tests__/reference-host-boundary.test.ts` + `scripts/no-bare-swallow.test.mjs` 8 pass; `src/__tests__/docs.test.ts` 73 pass with the same 2 pre-existing failures (`docs_next_is_promoted`, `examples_demos_run_to_completion_and_emit_no_secret`); retired-name sweep same 2 pre-existing README hits.
      - No public package exports or host-builder API surfaces changed (app is private), so no compat baseline or `data/api.json` regeneration was needed.

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-hosts test`
- `bun run --filter @arnilo/prism-agent test`
- `bun test --timeout=0 src/__tests__/manifest-restore.test.ts src/__tests__/manifest-update.test.ts src/__tests__/manifest-lock.test.ts src/__tests__/manifest-doctor.test.ts src/__tests__/manifest-trust-store.test.ts`
- `bun scripts/host-templates.test.mjs` and `bun scripts/deploy-recipes.test.mjs` (with `PRISM_TEST_DOCKER=1` where Docker is available)
- `bun scripts/host-builder-index.mjs --check`
- `bun scripts/retired-names.mjs --generate` and `bun test scripts/retired-names.test.mjs`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
