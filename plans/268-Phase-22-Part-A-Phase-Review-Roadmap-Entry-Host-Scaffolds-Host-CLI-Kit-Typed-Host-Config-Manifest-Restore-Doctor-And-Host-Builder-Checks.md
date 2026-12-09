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

- [ ] Task 1: Phase review (read-only)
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

- [ ] Task 2: Roadmap amendment — Phase 22, post-0.15.0 features (docs only)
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
    - none new; `bun test --timeout=0 src/__tests__/docs.test.ts` and `scripts/phase24-truth.test.mjs` stay green
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `roadmap.md`: as above
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: Typed host config in the host kit — schema, secret refs, paths relative to the file
  - Acceptance Criteria:
    - Functional:
      - `@arnilo/prism-hosts/kit` exports `defineHostConfig<T>({ schema, paths?, defaults? })` and `loadHostConfig(definition, file, { env?, cwd? })` → `{ config: T, file, secrets }`.
        - `schema` is a JSON Schema in the kernel's supported subset; validation is the kernel's `validateJsonSchema` (`src/packages/schema.ts:450`). Errors are reported as `HostConfigError` (`ERR_PRISM_HOST_CONFIG`) naming the file and the JSON pointer of each failing field, never the value.
        - A field marked `"x-prism-secret": true` accepts only a ref (`SECRET_REF`, `src/packages/schema.ts:63`: `env:NAME` / `keyring:name`); a literal fails with `ERR_PRISM_HOST_CONFIG` naming the pointer and the accepted forms. `secrets.resolve(pointer)` resolves an `env:` ref through `createEnvRefCredentialResolver` (`src/credentials/env.ts:4`); a `keyring:` ref is handed to a resolver the host passes (`resolveRef`), and without one it fails with `CredentialUnavailableError`. The config object keeps the ref, so printing it never prints a secret.
        - `paths` is a list of JSON pointers (`/storePath`, `/workspace`, `/sandbox/image/dockerfile`); each relative string at those pointers resolves against the config file's directory. Absolute paths are unchanged. Pointers absent from the value are skipped.
        - `defaults` are applied before validation; `"$schema"` at the top level is allowed and ignored.
        - `writeHostConfigSchema(definition, out)` writes the schema as a JSON file for editors.
      - The reference host's loader (plan 266 Task 2's `host/config-schema.ts` and `loadHostConfig`) is rebuilt on `defineHostConfig`; its relative-path code and secret checks are deleted; `apps/prism-agent/prism-agent.schema.json` is written by `writeHostConfigSchema`. Its `HostStartError` text stays, wrapping `HostConfigError`.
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
      - `apps/prism-agent/src/host/{config,config-schema}.ts`, `apps/prism-agent/scripts/write-config-schema.ts`, `apps/prism-agent/src/__tests__/host-config.test.ts` (existing cases keep their accept/refuse outcomes)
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

- [ ] Task 4: The host CLI kit — `@arnilo/prism-hosts/cli`
  - Acceptance Criteria:
    - Functional:
      - New host library subpath `@arnilo/prism-hosts/cli` (`packages/hosts/cli/`, `kind: "library"`) exports:
        - `createJsonlWriter(stream = process.stdout)` → `{ write(value): Promise<void>; end(): Promise<void> }`: one JSON line per value; when `stream.write` returns `false` it awaits `drain` before the next line; `end()` resolves after the last byte is flushed.
        - `HOST_EXIT_CODES` (`ok 0`, `failed 1`, `usage 2`, `suspended 3`, `sigint 130`, `sigterm 143`) and `exitCodeFor(terminal)` for the kernel's terminal statuses; hosts extend it with their own codes above 3 (the reference host keeps its code 4).
        - `runHostCommand({ open, body, out, signals = ["SIGINT", "SIGTERM"], exitLine })`: opens the agent, creates one `AbortController`, installs signal listeners for the command's life, runs `body({ agent, signal, out })`, writes the host's exit line for every outcome, disposes the agent in `finally`, and returns the exit code. The first signal aborts the run through the kernel and exits 130/143 after dispose; a second signal exits at once with the same code. A `UsageError` it exports maps to 2.
        - `parseDecisionArgs(values)` for `--decision <approvalId>=allow|deny|allow-run|deny-run` → `Decision[]`, refusing an unknown outcome or an empty id with `UsageError`.
        - `streamRun(out, events)` → the terminal status, writing each event as a JSONL line.
      - The reference host's `cli/with-agent.ts`, `jsonl.ts`, the decision parsing in `args.ts` and the general part of `exit-codes.ts` (plan 266 Task 1) are deleted; `run`, `resume`, `recover`, `acp`, `schedule` and `bin/remote-worker.ts` use the kit. Its own exit code 4 (citation verify) and agent names stay in the app.
      - The kit sets `process.exitCode` and returns; it never calls `process.exit`.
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
      - `scripts/bundles.json` (hosts subpath row), `packages/hosts/package.json` (`exports`, `files`), `packages/hosts/README.md`, `src/__tests__/packaging.test.ts` package list, `scripts/bundles.test.mjs`, `scripts/hosts-bundle.test.mjs`, `scripts/bundles-packed.test.mjs` (the subpath list each holds; tentative until Task 1 (a) lists them)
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

- [ ] Task 5: `prism new host` — the command, and the CLI and job-worker shapes
  - Acceptance Criteria:
    - Functional:
      - `prism new host <shape> <name> [--dir <path>] [--no-install] [--deploy]` scaffolds a host project. This task ships shapes `cli` and `worker`; Task 6 adds `server` and `slack`. An unknown shape fails with `UsageError` listing the shapes.
      - Each shape writes `package.json` (no `@arnilo/*` version pinned in the template), `tsconfig.json`, `host.json` (a typed host config from Task 3, secrets as `env:` refs), `src/config.ts` (`defineHostConfig`), `src/agent.ts` (a `createAgent` factory taking a model, with `@arnilo/prism-extensions/approval` and `store-sqlite`), `src/main.ts`, `src/__tests__/host.test.ts` (one scripted turn on `createMockProvider`, asserting the run completes and the exit line), `README.md`, `.gitignore`.
        - `cli`: `src/main.ts` uses `runHostCommand` and `parseDecisionArgs` (Task 4) for `run <prompt>` and `resume --session <id> --decision …`.
        - `worker`: a job worker on `@arnilo/prism-hosts/headless`'s scheduler (one schedule from `host.json`, `onError` from plan 247 Task 5), stopping on SIGTERM through `runHostCommand`.
      - Unless `--no-install`, the command runs `bun add --ignore-scripts` for the shape's dependencies (`@arnilo/prism`, `@arnilo/prism-hosts`, `@arnilo/prism-extensions`, and the shape's extras) in the new directory, so the versions are the latest whose peer ranges accept each other; then prints `bun test` and `bunx tsc --noEmit` as next steps.
      - Refuses a non-empty directory (as `prism new package` does); writes with `wx`.
      - Templates live in `templates/host-cli/` and `templates/host-worker/`, shipped in the `@arnilo/prism` tarball (`package.json` `files` already ships `templates/`).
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
      - `src/cli-manifest.ts` (`new host`, usage text, `parse` flags `--no-install`, `--deploy`)
      - `templates/host-cli/**`, `templates/host-worker/**`: new; `templates/README.md`
      - `scripts/host-templates.test.mjs`: new; `scripts/run-all-tests.mjs` (gate list)
      - `src/__tests__/cli-manifest.test.ts` (tentative name: the existing CLI suite) — usage and refusal cases
      - `src/__tests__/packaging.test.ts`, `scripts/packaging-current.test.mjs`: the tarball holds the new template trees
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

- [ ] Task 6: `prism new host` — the server (AG-UI over HTTP) and Slack bot shapes
  - Acceptance Criteria:
    - Functional:
      - Shape `server`: `src/main.ts` serves the agent with `@arnilo/prism-hosts/ag-ui`'s handler on `Bun.serve`, behind the kit's `hostOriginGate` and a bearer token from a `host.json` secret ref, with the kit's session registry (plan 262 Task 3) and ownership from the token's mapped principal. When plan 269 Task 8 has landed, the template also mounts `/healthz` and `/readyz` and drains on SIGTERM; until then it closes the server on SIGTERM. Its test sends one AG-UI run request over `fetch` to an in-process server on the mock provider and asserts the SSE stream ends with `RUN_FINISHED`.
      - Shape `slack`: `src/main.ts` serves the agent through `@arnilo/prism-hosts/channels`'s Slack adapter (Socket Mode), the bot and app tokens as refs, with approvals routed to the channel's approval store. Its test drives the adapter's test seam (the channels package's fake transport) through one message and one reply on the mock provider; no network.
      - Both shapes are added to `scripts/host-templates.test.mjs`.
    - Performance: as Task 5.
    - Code Quality: The server shape uses only kit, AG-UI and kernel public exports; no copy of kit code is generated.
    - Security: The server binds `127.0.0.1` by default and refuses to start with an empty token; the Slack shape refuses literal tokens (Task 3).
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/ag-ui/README.md`, `packages/hosts/ag-ui/src/handler.ts:129-190` (`createAgUiHandler`); plan 262 Tasks 2–3 (gate, registry)
      - `packages/hosts/channels/README.md`, `packages/hosts/channels/src/slack.ts` (adapter and its test seam; Task 1 (a) names the seam)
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
      - `src/__tests__/packaging.test.ts`, `scripts/packaging-current.test.mjs`
      - `docs/host.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.1 "`prism new host <shape>`" (HTTP/AG-UI server, Slack bot); host-builder-app feature bullet "`prism new host <shape>`"
  - Test Cases to Write:
    - `new_host_server_and_slack_typecheck_and_pass_their_test` (the gate).
    - `server_template_refuses_empty_token`.
    - `server_template_binds_loopback_by_default`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — two more scaffold shapes
    - Docs pages to create/edit:
      - `docs/host.md`, `templates/README.md`: the shapes
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: Deployment recipes — a Dockerfile, compose with Postgres, a job-worker unit
  - Acceptance Criteria:
    - Functional:
      - `examples/deploy/` holds: `Dockerfile` (a `oven/bun` base at the kernel's Bun floor `>=1.4.4`, `bun install --frozen-lockfile --ignore-scripts --production`, non-root user, `HEALTHCHECK` on `/healthz` when the host serves one), `compose.yaml` (the server host plus `postgres:17` with a named volume, secrets through `env_file`, the host config mounted read-only), and `prism-worker.service` (a systemd unit with `Restart=on-failure`, `KillSignal=SIGTERM`, `TimeoutStopSec` above the host's drain bound, `EnvironmentFile`).
      - `prism new host <shape> --deploy` copies the matching files into the scaffold (server: Dockerfile and compose; worker: Dockerfile and the unit; cli: Dockerfile only).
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
      docker compose -f my-api/compose.yaml up --build
      ```
    - Files to Create/Edit:
      - `examples/deploy/{Dockerfile,compose.yaml,prism-worker.service,README.md}`: new
      - `src/cli-manifest.ts` (`--deploy` copies from the shipped copy); `package.json` `files` (ship `examples/deploy/` or copy it under `templates/deploy/`; tentative until Task 1 (a) confirms which tree the tarball may ship)
      - `scripts/deploy-recipes.test.mjs`: new; `scripts/run-all-tests.mjs`
      - `docs/deploy.md`: new; `docs/index.md` ("Guides"); `src/__tests__/docs.test.ts` (the page list guide pages belong to)
      - `examples/README.md` (one line), `scripts/e2e-coverage.json` (the recipes entry, if the coverage file lists non-`.ts` examples; tentative)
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

- [ ] Task 8: `prism install` restores a project's packages, with an offline mode
  - Acceptance Criteria:
    - Functional:
      - `@arnilo/prism/manifest` exports `restore({ scope, root?, home?, offline?, bun? })` → `{ name, scope, status: "restored" | "present", integrity: "ok" }[]`. For each scope's manifest:
        - With `.prism/packages/package.json` and `bun.lock` present: runs `bun install --frozen-lockfile --ignore-scripts` (plus `--offline` when `offline`) in the managed directory.
        - With the manifest only: writes the managed `package.json` dependencies from the installed entries' npm roots and ranges, then runs `bun install --ignore-scripts` (`--offline` when asked) and writes `bun.lock`.
        - Then runs `verifyInstalled` on every installed entry. A hash that differs from the recorded `integrity` fails with `integrity_mismatch` naming the package and saying "the registry resolved a different version; run `prism update <name>` to review it". Nothing is imported: restore re-establishes bytes, and the trust decision recorded at install still stands only for the same bytes.
      - CLI: `prism install [--user|--project] [--offline]`. Exit 0 when every entry verifies; 1 with the per-entry list otherwise.
      - `ensureManaged` writes `.prism/packages/.gitignore` with `node_modules/`, so `package.json` and `bun.lock` can be committed; `docs/manifest.md` says to commit `.prism/packages.json`, `.prism/packages/package.json` and `.prism/packages/bun.lock`.
      - `loadManifest`'s `package_missing` message gains "run `prism install`".
      - A registry mirror needs no new setting: Bun reads `bunfig.toml`/`.npmrc` in the managed directory; `docs/manifest.md` shows a `bunfig.toml` `install.registry` example and `install.offline`.
    - Performance: One `bun install` per scope and one closure hash per entry (plan 256 Task 9's per-load memo applies).
    - Code Quality: `restore` reuses `bunStep`, `scopeDirs`, `readManaged` and `verifyInstalled`; no second hashing path.
    - Security: `--ignore-scripts` always; integrity is checked before anything can import the restored tree; a mismatch is a failure, not a warning.
  - Approach:
    - Documentation Reviewed:
      - `src/manifest/install.ts:146-275` (`resolveSpec`, `install`, `bunStep`, `ensureManaged`, `readManaged`); `src/manifest/integrity.ts:160-250` (`verifyInstalled`, `package_missing`); `src/manifest/store.ts:1-80`
      - `docs/manifest.md:117-192` (install and integrity), `:258-282` (CLI)
      - Bun docs (Context7 `/websites/bun`, read 2026-12-05): `--frozen-lockfile` fails when `package.json` disagrees with `bun.lock` and writes none without a lockfile; `--offline` never touches the network and fails on an uncached required dependency; `install.offline` and `install.prefer` in `bunfig.toml`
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
      - `src/__tests__/manifest-restore.test.ts`: new (fake `bun` runner as the existing install tests use)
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
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a kernel export and a CLI command
    - Docs pages to create/edit:
      - `docs/manifest.md`: "Restore" section, what to commit, mirror and offline config, CLI row
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: `prism outdated` and `prism update` show capability and integrity changes, and manifest writers take a lock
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

- [ ] Task 10: `prism doctor`
  - Acceptance Criteria:
    - Functional:
      - `doctor({ root?, home?, trustProject?, agent? })` in `@arnilo/prism/manifest` returns `{ checks: { id, status: "ok" | "warn" | "fail", detail }[] }` with these checks, each independent (one failure does not stop the rest):
        - `bun`: `process.versions.bun` against the kernel's `engines.bun` (`package.json:77-78`, `>=1.4.4`).
        - `versions`: each installed `@arnilo/*` package (managed directories and the host's `node_modules`) with its version and whether its `peerDependencies["@arnilo/prism"]` range accepts `KERNEL_VERSION` (`src/version.ts:6`), and its `requires.api` against `SUPPORTED_API_LEVELS`.
        - `manifest`: `verify` (integrity, capabilities, config) for both scopes, with project code imported only when `trustProject` answers true.
        - `credentials`: every `x-prism-secret` field in manifest config (and, with `agent`, in the agent's resolved package config) whose ref does not resolve — `env:` by presence in the environment, `keyring:` through the credentials slot when the agent provides one. Values are never read into the report.
        - `store`: with `agent`, opens and closes one throwaway session id under the agent's ownership through `agent.session({ id, create: true })` on a store whose `deleteSession` exists, then deletes it; without `deleteSession` it reports `warn` "store opens; cleanup not supported" after a read-only `agent.sessions.list({ limit: 1 })`.
        - `agent`: with `agent`, `agent.inspect()` status notes of level `warn`/`error`, and skipped packages.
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
      - `src/manifest/doctor.ts`: new; `src/manifest/index.ts`; `src/cli-manifest.ts`
      - `src/__tests__/manifest-doctor.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`: regenerate
      - `packages/hosts/host-builder/data/api.json`
      - `docs/manifest.md` (doctor section, CLI row), `docs/host.md` (call `doctor({ agent })`), `CHANGELOG.md`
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
      - `docs/manifest.md`: doctor; `docs/host.md`: one paragraph
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: Persistent project trust keyed on the manifest digest
  - Acceptance Criteria:
    - Functional:
      - `createTrustStore({ path? })` in `@arnilo/prism/manifest` (default path `<PRISM_HOME>/trust.json`, mode 0600) returns `{ trustProject(ask): (request) => Promise<boolean>, forget(root), list() }`. `trustProject(ask)` answers `true` without asking when an entry for the project's real path and the request's manifest digest (plan 253 Task 10) says `trusted`; otherwise it calls `ask(request)` and stores a `true` answer. A changed manifest (new digest) asks again; a `false` answer is not stored.
      - The file is written atomically, holds `{ version: 1, entries: [{ root, digest, decidedAt }] }`, is bounded to 1,000 entries (oldest dropped), and an unreadable or invalid file is treated as empty and reported once through an optional `onWarning`.
      - CLI: `prism verify --trust-project --remember` stores the answer; `prism trust list` and `prism trust forget [<root>]` manage entries (added to `manifestUsage`).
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

- [ ] Task 12: The reference host loads the manifest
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

- [ ] Task 13: host-builder `prism_run_host` — one scripted mock turn
  - Acceptance Criteria:
    - Functional:
      - `prism-host-builder` accepts `--run-entry <name>=<file>#<export>`; the export is `(options: { model }) => Agent | Promise<Agent>`.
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

- [ ] Task 14: A machine-readable retired-name map and a scan tool
  - Acceptance Criteria:
    - Functional:
      - `scripts/host-builder-index.mjs` writes `packages/hosts/host-builder/data/retired-names.json` from `scripts/retired-names.json` (`packages`, `successors`, `subpaths`, `exports`, `errorCodes`, `cliFlags`) and `scripts/retired-tool-names.json`, plus the hand table in `references/upgrading.md` as `{ retired, useInstead }` rows. `--check` fails when it is stale.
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
      - `scripts/host-builder-index.mjs`; `packages/hosts/host-builder/data/retired-names.json` (generated; committed or pack-time per plan 266 Task 9's rule)
      - `packages/hosts/host-builder/src/{server,indexes}.ts`, `packages/hosts/host-builder/src/scan.ts`: new; `bin/prism-host-builder.ts`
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

- [ ] Task 15: `prism-agent serve` — the reference agents over AG-UI with per-key ownership
  - Acceptance Criteria:
    - Functional:
      - New command `prism-agent serve [--config <file>] [--port <n>]` serves the orchestrator, coding and research agents over `@arnilo/prism-hosts/ag-ui` (one route per agent) on `Bun.serve`, bound to `127.0.0.1` unless the host config sets `serve.hostname`.
      - Host config gains `serve: { hostname?, port?, keys: [{ key: "env:NAME" | "keyring:name", tenantId, userId, agents?: string[] }] }`. Each request's bearer token is compared in constant time (kit `bearerMatches`) to each resolved key; the matched entry's `{ tenantId, userId }` is the request's ownership scope and principal. No key → 401; a key not allowed for the agent → 403. The hard-coded `prism-agent` tenant (`host/coding.ts:33-34`) is used only by the CLI commands.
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

- [ ] Task 16: The reference host's `enterprise` profile — governance, observability, guardrails, a sandbox
  - Acceptance Criteria:
    - Functional:
      - Host config gains `profile: "default" | "enterprise"` (default `"default"`, which loads nothing new). `enterprise` adds to every agent: `@arnilo/prism-extensions/governance` (an inline policy from `governance` in the host config; default denies `shell` outside the sandbox and requires approval for network tools), `@arnilo/prism-extensions/observability` (spans to the exporter named in config; default an in-memory exporter the scenario reads), `@arnilo/prism-extensions/guardrail-packs` (the shipped secrets-in-output and injection-marker packs), and requires `sandbox` not `"none"` for the coding agent (plan 266 Task 3's field) — start fails otherwise.
      - `mcp`, `model-router` and `devtools` are listed as optional profile entries (`profile.mcp`, `profile.router`, `profile.devtools`), off unless configured; each that is on is loaded with its own config section.
      - A scenario (`src/scenarios/enterprise-profile.ts`) runs one coding turn under `serve` with two tenants on the mock provider and asserts: a governance deny is audited with the tenant, a span carries the tenant and run id, a planted secret in a tool result is redacted by the guardrail pack, and the run used the configured sandbox backend (`native` in the scenario).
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
      { "profile": "enterprise", "sandbox": "native", "governance": { "rules": [{ "tool": "shell", "decision": "deny", "unless": { "sandbox": true } }] } }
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
