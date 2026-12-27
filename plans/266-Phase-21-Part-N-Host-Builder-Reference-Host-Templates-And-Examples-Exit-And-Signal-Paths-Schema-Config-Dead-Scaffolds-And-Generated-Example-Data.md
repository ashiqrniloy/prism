# Phase 21 Part N — host-builder, reference host, templates and examples: exit and signal paths, a schema-checked host config, dead scaffolds removed, and example data generated at pack time

## Objectives

- Fix the remaining `host-builder-app` findings of the 2026-12-05 review in the reference host (`apps/prism-agent`), the host-builder library (`packages/hosts/host-builder`), the shipped templates and the examples. The two critical/high items of the area (S1 hooks file, D1 front-door examples) shipped in Phase 20 (plans 241 Task 5 and 252 Task 1); host-builder `install` containment (S2) is plan 253 Task 7.
  - **Reference host CLI.** host-builder-app D2 (the bin calls `process.exit` straight after the last `stdout.write`, so the end of a large JSONL stream is lost: the last line was a cut `message.delta` in 3 of 3 runs at 3 MB, `apps/prism-agent/bin/prism-agent.ts:6,30`); D3 (`run`, `resume`, `recover`, `acp` have no SIGINT/SIGTERM path, so Ctrl-C leaves the run `running` in the ledger with no abort, no dispose and no exit line); D13 (a non-start error exits 1 with no exit line; `resume` never runs `research.verify`); C2 (five commands repeat the same read-config/open-agent/catch/exit-line/dispose skeleton).
  - **Reference host config.** host-builder-app D4 (`web.backend: "native"` is refused: `config.ts:18,166` omit it though tools-web accepts it); D13 (relative `storePath`/`workspace` resolve against the process cwd, not the config file); C1 (`config.ts:199-404` is one 205-line hand validator); a stray doc comment (`config.ts:74`); S3 (no `sandbox` field; `approval: "auto"` with `sandbox: "none"` is accepted with no warning, `host/coding.ts:43-44`).
  - **Reference host wiring.** host-builder-app D5 (the build gate runs `execFileSync` with no `cwd`, blocks the loop, and fails every suite over 30 s, `host/workflow.ts:22-32`); D8 (`resume` without `--agent` finds only the 20 newest sessions, `cli/resume.ts:15-20`); D11 (an edited cron never takes effect: `duplicate_schedule` is swallowed, `host/schedule.ts:45-52`); D13 (`research.ts`/`external.ts` read `deps.host` only and drop `deps.ui`; `research.ts` ignores `config.approval`; SQLite handles opened by `host/store.ts:11-13` and `host/schedule.ts` are never closed); C3 (`evals/suite.ts:205-351` `runHostEvalSuite` is about 146 lines).
  - **host-builder.** host-builder-app D7 (`prism_inspect_host` fails with `ERR_PRISM_HOST_BUILDER_CHECK_MODEL_CALL` once the host's store holds any session, `check/child.ts:39-66`); D12 (version and docs lookup need `<root>/node_modules/@arnilo/prism`, so a hoisted workspace member gets `ERR_PRISM_HOST_BUILDER_VERSION`, `version.ts:6-15`, `lookup/docs.ts:74-77`); S4 (`check/runner.ts:87-90` cuts to 2,000 characters before redacting, so a `--pass-env` value straddling the cut keeps its suffix); the simplification items (`indexes.ts:125` `contentHash` required but never checked; `bin/prism-host-builder.ts:18` calls the MCP server "read-only" though three tools run host code; `:100` accepts `--check-timeout 0.001`); C4 (docs search rescans every section per query — reviewed, no action).
  - **Dead scaffolds and examples (REPORT §6.2).** host-builder-app D6 (four templates — `templates/init`, `business-worker`, `deep-research`, `personal-assistant`, about 45 files shipped to npm — call `agent.createSession` and `createMemoryCheckpointStore`, neither of which exists); D9 (`examples/cli.ts` spawns a CLI that is gone, prints a failure object, does not throw, and is served by the host-builder MCP as a tested example); `packages/hosts/host-builder/data/examples/` is a committed byte copy of `examples/` (about 130 files, 9K lines), which also makes the stream-cli adapter exist three times; the README's `external: { binary: "claude" }` example cannot work with that adapter's wire.
  - **Docs drift.** host-builder-app D10: `docs/host.md:147-152` shows `createAgent({ model, provider })`, which throws a message naming "Prism 1.0" (a version that does not exist, two sites in `src/`); `docs/host.md:45` names a TUI the reference host does not have; `examples/README.md:40-52` and about 30 example headers say `node examples/x.ts`, which fails (Bun runs them); `apps/prism-agent/README.md:24,25,51` call the compaction package `memory-compaction`; `PRODUCT.md:103` omits `anthropic`; the host-builder skill says "Prism 0.13" and its `upgrading.md` says the `@arnilo/*` packages move in lockstep, which they do not.

## Expected Outcome

- Every reference-host command runs through one `withAgent` helper: output is drained before the process ends, Ctrl-C aborts the run and disposes the agent (exit 130, second signal exits at once), every outcome writes a `prism-agent.exit` line, and a resumed research run is verified.
- The reference host config is validated by a JSON Schema through the kernel's `validateJsonSchema`; `prism-agent.schema.json` ships for editors; relative paths resolve against the config file; `native` is accepted; a `sandbox` field exists and `approval: "auto"` without a sandbox needs an explicit `allowUnsandboxedAuto: true`.
- The build gate runs asynchronously in the workspace with a configurable timeout and the run's abort signal; `resume` finds any session; an edited cron takes effect; `deps.ui` and `config.approval` reach every worker; SQLite handles close.
- `prism_inspect_host` accepts a store with earlier sessions; host-builder lookups work in hoisted workspaces; redaction runs before truncation; index hashes are checked; the CLI text and bounds are right.
- The four dead templates and `examples/cli.ts` are gone (an asserting CLI example replaces the latter); `data/examples/` is generated at pack time and not committed; docs drift is corrected.

This plan implements roadmap **Phase 21 Part N** (entry written by plan 253 Task 2; Phase 21 is not in `roadmap.md` until that task lands). It changes no kernel contract — the kernel edits are two error-message strings and the removal of four unused template trees from the published `@arnilo/prism` files — so it has no phase review task of its own; plan 253 Task 1 (b) reviewed its seams. **Released after 0.15.0; no version bump or publish.**

Dependencies: Phase 20 complete (plan 241 Task 5 reshapes `host/coding.ts` hooks and adds the `hooks` host-config field; plan 252 Task 1 fixes host-builder-app D1). Plan 253 Task 7 (host-builder `install`) and Task 15 (the reference host refuses a config file inside its workspace) edit files this plan also edits; run after plan 253. Plan 267 owns `PRODUCT.md:3`'s version line and the `apps/prism-agent` knowledge pin (REPORT §6.3). Phase 22 plan 268 builds on this plan: its host CLI kit moves Task 1's `withAgent` into `@arnilo/prism-hosts`, its typed host config adds `env:` binding on top of Task 2's schema, and `prism new host` writes new templates under a typecheck gate in place of the four deleted here.

The probe scripts that reproduced these findings are in the git-ignored `code-reviews/2026-12-05-non-memory/probes/host-builder-app/` (`run-flush-probe.ts`, `inspect-probe.ts`), so each task restates its scenario and turns its probe into a named test first.

Cost knobs: Task 4 adds `gate.timeoutMs` (default 600,000 ms, replacing the fixed 30 s) for the build gate.

## Tasks

- [x] Task 1: One command skeleton — drained output, signals, exit lines, verified resumes
  - Acceptance Criteria:
    - Functional:
      - New `apps/prism-agent/src/cli/with-agent.ts` exports `withAgent(args, io, deps, open, body, options?)`: reads the config, opens the agent, creates one `AbortController`, installs SIGINT/SIGTERM listeners for the command's life, runs `body({ agent, config, signal })` which returns an exit code, writes the exit line for every outcome, and disposes the agent and closes the stores in `finally`. `run`, `resume`, `recover`, `acp` and `schedule` use it; their copies of the skeleton (`cli/run.ts:44-75` and siblings) are deleted.
      - **Signals (D3).** The first SIGINT/SIGTERM aborts the controller; `session.stream`/`session.resume` receive its signal, so the run ends through the kernel abort path and the ledger records it `aborted` (the kernel's abort status; it was `running`). The command then disposes the agent and exits 130 (SIGINT) or 143 (SIGTERM) with an exit line. A second signal exits at once with the same code and no further output. `schedule` keeps its own listener semantics (`cli/schedule.ts:20-25`) through the same helper.
      - **Exit lines (D13).** A `HostStartError` writes the message and exit line 2 (as today); any other error writes the message to stderr and exit line 1 before returning 1, so the JSONL stream always ends with `{"type":"prism-agent.exit",…}`. The bin no longer has an exit path of its own beyond `UsageError` (code 2).
      - **Drain (D2).** The bin sets `process.exitCode = code` and returns instead of `process.exit(code)` (`bin/prism-agent.ts:30`); `io.write` (`cli/jsonl.ts:11-13`) returns the `stdout.write` result and, when it is `false`, the writer awaits `drain` before the next line, so memory stays bounded and nothing queued is discarded. `bin/remote-worker.ts` gets the same treatment.
      - **Resume verify (D13).** `resume` on a research session runs `research.verify` after a `completed`/`stopped` terminal, as `run` does (`run.ts:59-62`), so a resumed research run can exit 4.
    - Performance: Backpressure waits only when the pipe is full; no change otherwise.
    - Code Quality: One skeleton for five commands (C2); `exitCode` (`cli/exit-codes.ts`) gains the signal codes.
    - Security: An interrupted coding run is aborted through the kernel, so its shell children are killed by the coding package's abort path instead of surviving the parent (they are spawned detached, `packages/tools/coding/src/agent/process/sessions-spawn.ts:560`).
  - Approach:
    - Documentation Reviewed:
      - `apps/prism-agent/bin/{prism-agent,remote-worker}.ts`; `src/cli/{run,resume,recover,acp,schedule,jsonl,exit-codes,args}.ts`
      - `apps/prism-agent/README.md` (exit codes, JSONL), `docs/long-running.md` (abort and dispose)
      - Bun `process.stdout.write` returns `false` when the write is queued and emits `drain` (Node stream API, which Bun implements)
    - Options Considered:
      - Only replace `process.exit` with `process.exitCode` — rejected: fixes D2 but not D3/D13, and leaves five copies of the skeleton.
      - Move the helper into `@arnilo/prism-hosts` now — rejected: that is plan 268's host CLI kit with a public API to design; this task keeps it local and gives plan 268 a tested shape to lift.
    - Chosen Approach:
      - One local helper; the bin ends by exit code.
    - API Notes and Examples:
      ```ts
      export async function runCommand(args: RunArgs, io: LineIO, deps: RunDeps = {}): Promise<number> {
        return withAgent(args, io, (config) => openAgent(args.agent, config, deps), async ({ agent, signal }) => {
          const session = await agent.session({ actor: { kind: "prism", agent: args.agent } });
          return streamToExit(io, session.stream(args.prompt, { signal }), agent, args.agent);
        });
      }
      ```
    - Files to Create/Edit:
      - `apps/prism-agent/src/cli/with-agent.ts`: new
      - `apps/prism-agent/src/cli/{run,resume,recover,acp,schedule,jsonl,exit-codes}.ts`, `bin/{prism-agent,remote-worker}.ts`
      - `apps/prism-agent/src/__tests__/cli-exit-and-signals.test.ts`: new
      - `apps/prism-agent/README.md` (exit codes 130/143, signals), `CHANGELOG.md`
    - References:
      - host-builder-app D2, host-builder-app D3, host-builder-app D13 (exit line, resume verify), host-builder-app C2; probe `run-flush-probe.ts`
  - Test Cases to Write:
    - `large_stream_ends_with_exit_line_through_slow_reader` (the probe: a 3 MB mock reply, a reader that starts 500 ms late, the bin run as a child): the last line is the exit line in 5 of 5 runs. Fails today.
    - `sigint_aborts_run_disposes_and_exits_130`: a mock run waiting in a tool; SIGINT → ledger status `aborted`, exit line 130, `agent.dispose` called.
    - `second_signal_exits_immediately`.
    - `unexpected_error_writes_exit_line_1`.
    - `resumed_research_run_is_verified`: a failing citation verdict after resume → exit 4. Fails today.
    - `bun run --filter @arnilo/prism-agent test` and the scenarios stay green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — reference host exit codes and signal behaviour
    - Docs pages to create/edit:
      - `apps/prism-agent/README.md`: exit codes table, signals
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-19):
    - **What changed.** `src/cli/with-agent.ts` holds the skeleton plus the pieces it needs, moved from `run.ts`: `RunDeps` (now also `signals?: SignalSource` and `exit?`, test seams defaulting to `process` and `process.exit`), `configFile`, `readHostConfig` (with plan 253 Task 15's workspace check, already in the tree uncommitted) and `openAgent(name, config, deps)` (replaces `agentFor`; folds in the `PRISM_AGENT_MOCK` packages). `run.ts` re-exports them and adds `streamToExit(io, events, agent, name, session)`, shared by `run` and `resume`. `CommandScope.defer(close)` registers handles closed last-first in the helper's cleanup (recover's persistence, schedule's build workers, acp's server). The exit line is written after cleanup, so it is the stream's last line. `exit-codes.ts` gains `signalExitCode`; the usage text lists 130/143.
    - **Options.** `onSignal: "stop"` (schedule): the signal resolves the body's wait and its own code (0) stands; a second signal still exits at once. `exitLineTo: "stderr-once-open"` (acp): once the agent is open stdout is the ACP stream, so the exit line goes to stderr; start errors still write it to stdout. `schedule` now ends with an exit line too (before: none on exit 0).
    - **Drain.** `jsonl.ts` `streamLineIO(stdout, stderr)` returns a promise from `write` when `stdout.write` returns `false` (resolved on `drain`); `writeEvent` is now async and every caller awaits it. The bin uses it and sets `process.exitCode`; uncaught non-usage errors are no longer caught in the bin (every command catches them in `withAgent`). `bin/remote-worker.ts` wraps its body in `main()` and sets `exitCode = 2` instead of `process.exit(2)`.
    - **Tests.** `src/__tests__/cli-exit-and-signals.test.ts` (6 tests: the five listed plus `sigterm_exits_143`). The large-stream test fails on `HEAD`'s bin (checked by swapping the old bin back in) and passes now; signal tests run in-process with an `EventEmitter` signal source and a `wait` probe tool (dispose spy through `prism.onDispose`). `unexpected_error_writes_exit_line_1` resumes a session id that does not exist (a plain kernel `Error`). New mock-seam kind `large-text` (3,000 × 1 KiB deltas).
    - **Checks.** `bun run --filter @arnilo/prism-agent test` 90 pass / 0 fail; `apps/prism-agent` typecheck clean; `reference-host-boundary.test.ts` 4 pass. Root `bun run typecheck` is red only in `@arnilo/prism-extensions` (Bun `fetch.preconnect` and `SQLQueryBindings` types, not this task); `docs.test.ts` 69 pass / 2 fail (`docs_next_is_promoted` on `docs/limits.md`, and the examples `tsc` emit), both from other uncommitted work in the tree.
    - **For later tasks.** Task 3: the new signal tests use `approval: "auto"` and need `allowUnsandboxedAuto: true` there. Task 4: `resume`'s `namedAgent` and `recover`'s `sessionIndex(...)` handles are still not closed; register them with `defer` once `sessionIndex` returns a closable handle. Plan 268: the helper's shape (`withAgent`, `CommandScope.defer`, `onSignal`, `exitLineTo`, `streamLineIO`) is what its host CLI kit lifts.
    - No export moved (app is private); no retired name.

- [x] Task 2: The host config is a JSON Schema checked by the kernel
  - Acceptance Criteria:
    - Functional:
      - New `apps/prism-agent/src/host/config-schema.ts` holds the host config as a JSON Schema in the kernel's supported subset (`src/packages/schema.ts:79-95`); `loadHostConfig` (`host/config.ts:199-404`) validates with `validateJsonSchema` and maps each schema error to today's `HostStartError` text form (`prism-agent config <path> <reason>`). The hand validator is deleted (C1); defaults move into the schema or one `withDefaults` function.
      - `apps/prism-agent/prism-agent.schema.json` is generated from the schema module by `bun apps/prism-agent/scripts/write-config-schema.ts` and checked in; a test fails when it is stale. The README points editors to it (`"$schema": "./node_modules/@arnilo/prism-agent/prism-agent.schema.json"` or the repo path; Task 1 of plan 253 confirms whether the app is published).
      - **D4.** `web.backend`'s enum is read from the tools-web package's own config schema (`packages/tools/web/src/config.ts:9,146`), so `native` is accepted and a future backend needs no host edit. `HostWebBackend` (`config.ts:18`) is derived from it.
      - **D13 paths.** Relative `storePath`, `workspace`, `profilesRoot` and any other path field resolve against the directory of the config file, not the process cwd; absolute paths are unchanged. `loadHostConfig` receives the config file path (it already does through `readHostConfig`).
      - The stray `external` doc comment above `schedule` (`config.ts:74`) is moved to `external`.
      - Plan 253 Task 15's "config inside the workspace" refusal runs after path resolution, so it compares resolved paths.
    - Performance: Validation is one schema walk at start.
    - Code Quality: About 200 lines of hand validation replaced by a declarative schema.
    - Security: A typo in a security field (`approval`, `sandbox`, `hooks`) is refused by schema (`additionalProperties: false`) instead of being ignored.
  - Approach:
    - Documentation Reviewed:
      - `apps/prism-agent/src/host/config.ts:1-410`, `src/cli/run.ts:18-29`, `src/__tests__/host-config.test.ts`
      - `src/packages/schema.ts:79-95,450-490` (`validateJsonSchema`, supported keywords)
      - `packages/tools/web/src/config.ts:1-160`; `apps/prism-agent/README.md:90-110,290-300`
    - Options Considered:
      - Add `native` to the hand-written set — rejected: the next backend repeats D4; the schema is the source.
      - Resolve relative paths against cwd and document it — rejected: a scheduled host started from `/` writes its store in `/`.
    - Chosen Approach:
      - One schema, kernel validator, paths relative to the config file.
    - API Notes and Examples:
      ```jsonc
      { "$schema": "./prism-agent.schema.json", "workspace": "../repo", "storePath": "state/prism.db", "web": { "backend": "native" } }
      ```
    - Files to Create/Edit:
      - `apps/prism-agent/src/host/{config,config-schema}.ts`, `apps/prism-agent/scripts/write-config-schema.ts`: new; `apps/prism-agent/prism-agent.schema.json`: new (generated)
      - `apps/prism-agent/src/__tests__/host-config.test.ts`: error text cases updated to the schema's messages where they change (each change listed in the task note)
      - `apps/prism-agent/README.md`, `CHANGELOG.md`
    - References:
      - host-builder-app C1, host-builder-app D4, host-builder-app D13 (relative paths); probe `inspect-probe.ts` (the `native` refusal)
  - Test Cases to Write:
    - `native_web_backend_is_accepted` (the probe). Fails today.
    - `web_backends_follow_the_tools_web_schema`: the host enum equals the package's enum.
    - `relative_paths_resolve_against_the_config_file`: config in `/tmp/x/cfg.json` with `storePath: "s.db"` started from another cwd → `/tmp/x/s.db`. Fails today.
    - `unknown_key_is_refused`.
    - `schema_file_is_current`.
    - Every existing `host-config.test.ts` case passes with the same accept/refuse outcome.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — config validation messages, path resolution, schema file
    - Docs pages to create/edit:
      - `apps/prism-agent/README.md`: config reference (schema file, relative paths, `native`)
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-19):
    - **What changed.** `src/host/config-schema.ts` exports `hostConfigSchema` (kernel subset; every object node closed explicitly so a standard editor reads it the same way), `WEB_BACKENDS` (the tools-web `backend` enum) and `hostConfigSchemaFile()`. `web.fetch.backend`'s enum and the whole `web.domains`/`web.cache` sub-schemas are read from `toolsWebConfigSchema` (`x-prism-*`/`examples` stripped). `loadHostConfig` validates with `validateJsonSchema`, formats each error as `<field> <reason>` (unknown key → `<parent> has unknown key k`; required → `<parent> needs k`; enum → `must be a, b, or c` from the schema; type/shape/length → the node's `title` noun, e.g. "a model ref", "an object of strings", "a non-empty argv"), joins several with `; `, and keeps the one cross-field rule the subset cannot express (`ontologyModel needs ontology: true`) in code. `HostWebBackend` = `ToolsWebBackend`. The `external` doc comment sits on `external`. `SchemaError` is not a kernel export, so the type is derived from `validateJsonSchema`'s return (no baseline change).
    - **Defaults.** None declared: today's loader applied none (each consumer defaults), and a schema default would materialise keys tests expect absent. Recorded instead of a `withDefaults` function.
    - **Paths.** `storePath`, `workspace`, `external.profilesRoot` resolve against `dirname(resolve(configPath))`; `external.binary` and `web.obscuraBinary` only when they contain a separator (a bare name stays a `PATH` lookup); `:memory:` is left as is; `gate.command` is argv and untouched (Task 4 gives it `cwd: workspace`). Plan 253 Task 15's refusal in `readHostConfig` runs after `loadHostConfig`, so it compares resolved paths.
    - **Message changes.** `host_config_inside_workspace_is_refused` now expects the resolved workspace path (`inside the workspace <abs>`, was `inside the workspace .`). `web.fetch.backend must be native, firecrawl, or off` gains the `web.` prefix (regex still matches). Other existing assertions (`memory must be …`, `compaction must be …`, `hooks.allowCommands must be an object of strings`, `hooks has unknown key trusted`, `sessionLimits has unknown key maxSteps`) are unchanged text. Old texts gone: `web.backend is not a tools-web backend`, `external needs a binary path` (now `external needs binary`), `recovery.olderThanMs must be a non-negative number` (now `must be at least 0`).
    - **Stricter/wider.** A model ref object now accepts every `ModelSpec` field and refuses unknown ones (unknown fields were silently dropped; `baseUrl`/`credential`/`options` were dropped too). `web.cache` integers must be ≥ 1 (package bounds; the package refused them at setup before). A top-level `$schema` key is accepted and dropped.
    - **Schema file.** `apps/prism-agent/prism-agent.schema.json` from `bun apps/prism-agent/scripts/write-config-schema.ts` (`--check` exits 1 when stale); `scripts/**` added to the app's `tsconfig.json` include. The app is private (unpublished), so the README points `$schema` at the repo path.
    - **Tests.** `host-config.test.ts` +5: `native_web_backend_is_accepted`, `web_backends_follow_the_tools_web_schema`, `relative_paths_resolve_against_the_config_file` (chdir to another dir, relative `--config`), `unknown_key_is_refused` (8 message cases), `schema_file_is_current`.
    - **Checks.** `bun run --filter @arnilo/prism-agent test` 95 pass / 0 fail; app typecheck clean; biome clean on touched files; `reference-host-boundary.test.ts` 4 pass; `docs.test.ts` 69 pass / 2 fail (the same two other-work failures Task 1 recorded).
    - **For later tasks.** Task 3: add `sandbox`, `sandboxImage`/e2b ref and `allowUnsandboxedAuto` to `config-schema.ts` and regenerate the schema file (the stale test catches a miss); the `auto` refusal is a cross-field rule, so it goes in code beside the `ontologyModel` check. Task 4: the build gate's config key is `gate` (`gate.command`), not `build`; add `gate.timeoutMs` (bounds 1,000–3,600,000) rather than a new `build` block — Task 4's text amended.

- [x] Task 3: A sandbox for the reference coding worker, and no silent `auto` without one
  - Acceptance Criteria:
    - Functional:
      - The host config gains `sandbox: "none" | "native" | "docker" | "e2b"` (default `"none"`) and, for `e2b`, the `e2b: { apiKey, template? }` block `packages/tools/coding/src/config.ts` accepts (the package has no `image` option: `docker` needs a host-built runner and image, so the reference host refuses `docker` at load — amended at execution). `createCodingWorker` (`host/coding.ts`) passes them to `toolsCoding`.
      - `approval: "auto"` with `sandbox: "none"` is refused at start with `HostStartError("approval \"auto\" runs every tool without a prompt; set sandbox, or set allowUnsandboxedAuto: true to accept that")` unless `allowUnsandboxedAuto: true` is set (owner decision recorded in the task note; the alternative is a start warning only).
      - The tests and scenarios that use `approval: "auto"` (`__tests__/coding-limits.test.ts:18`, `long-job.test.ts:19,57`, `evals/suite.ts:59`, `scenarios/recover-after-crash.ts:51`) set `allowUnsandboxedAuto: true`.
      - `docker` and `e2b` are not exercised live here; a unit test checks the options reach the package config.
    - Performance: n/a for `none`; a sandbox costs what the coding package documents.
    - Code Quality: The field maps one to one onto the package's own config.
    - Security: The reference host no longer models "run every tool unprompted on the host" as an unremarked choice.
  - Approach:
    - Documentation Reviewed:
      - `apps/prism-agent/src/host/{coding,config}.ts`; `packages/tools/coding/src/config.ts:240-310`, `packages/tools/coding/README.md` (sandbox section)
      - Plan 242 Task 5 (container roots) and plan 253 Task 9 (`sandbox` is an authority field: host config is host scope, so allowed)
    - Options Considered:
      - Default `sandbox: "native"` — rejected: `native` needs platform support (bubblewrap/seatbelt) that a first run may not have; failing a first run is worse than an explicit choice.
    - Chosen Approach:
      - Expose the field; require an explicit acknowledgement for unsandboxed `auto`.
    - API Notes and Examples:
      ```jsonc
      { "approval": "auto", "sandbox": "e2b", "e2b": { "apiKey": "env:E2B_API_KEY" } }
      ```
    - Files to Create/Edit:
      - `apps/prism-agent/src/host/{coding,config-schema}.ts`, `prism-agent.schema.json` (regenerated)
      - The test and scenario files above, plus `__tests__/{skill-graduation,cli-exit-and-signals}.test.ts` and `scripts/cache-parity/harnesses.mjs`
      - `apps/prism-agent/src/__tests__/coding-sandbox.test.ts`: new
      - `apps/prism-agent/README.md`, `CHANGELOG.md`
    - References:
      - host-builder-app S3
  - Test Cases to Write:
    - `auto_without_sandbox_is_refused`. Fails today (accepted).
    - `auto_with_acknowledgement_starts`.
    - `sandbox_reaches_tools_coding_config`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field and a start refusal
    - Docs pages to create/edit:
      - `apps/prism-agent/README.md`: `sandbox`, `allowUnsandboxedAuto`
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-19):
    - **Owner decision.** Refusal, as the task text specifies (not a start warning): `approval: "auto"` + `sandbox` unset or `"none"` throws `HostStartError` with the exact text above unless `allowUnsandboxedAuto: true`. Other approval modes are unaffected.
    - **What changed.** `config-schema.ts` adds `sandbox` (enum read from `toolsCodingConfigSchema`, exported as `CODING_SANDBOXES`, so a new backend needs no host edit), `e2b` (the package's own sub-schema, closed, `x-prism-*` stripped) and `allowUnsandboxedAuto: boolean`; `HostConfig` gains the three fields (`CodingSandboxKind`, `ToolsCodingE2BConfig` from the package). `coding.ts` exports `codingSandboxConfig(config)`, called first in `createCodingWorker`: the `auto` check lives there (not in `loadHostConfig`) so tests, scenarios and evals that build a `HostConfig` in code hit it too; it returns `{ sandbox?, e2b? }` spread into `toolsCoding(...)` (`"none"` is omitted, the package default).
    - **Docker.** The plan's `sandboxImage` does not exist: `tools-coding` builds `docker` only from a host-provided runner and digest-pinned image (`sandbox.ts:112`), which JSON config cannot carry, and fails closed with no `shell`. `loadHostConfig` therefore refuses `sandbox: "docker"` with a message naming `native`/`e2b` (a cross-field rule beside `ontologyModel`), rather than starting a coding worker that silently has no shell. A host that wires a runner is plan 268 territory.
    - **Callers updated.** `allowUnsandboxedAuto: true` in `coding-limits`, `long-job` (×2), `skill-graduation`, `cli-exit-and-signals` (×3) tests, `scenarios/recover-after-crash.ts`, `evals/suite.ts` (only when `skipApproval` selects `auto`), and `scripts/cache-parity/harnesses.mjs` (the parity driver runs `auto`; config is not sent to the model, so cache comparison is unaffected).
    - **Tests.** `src/__tests__/coding-sandbox.test.ts` (4): `auto_without_sandbox_is_refused` (fails on `HEAD`: the worker started), `auto_with_acknowledgement_starts`, `sandbox_reaches_tools_coding_config` (`inspect().packages` shows `sandbox: "e2b"` and the template on the coding package; the key ref is unset so the package fails closed with no shell), `sandbox_fields_load_from_the_config_file` (load, docker refusal, enum/type/unknown-key messages). `prism-agent.schema.json` regenerated (`schema_file_is_current` green).
    - **Checks.** `bun run --filter @arnilo/prism-agent test` 99 pass / 0 fail; app `tsc --noEmit` clean; biome clean on touched files (`host-ui.ts`/`schedule.ts` import-order notes are pre-existing, not touched); `reference-host-boundary.test.ts` 4 pass; `scripts/cache-parity/run.test.mjs` 17 pass; `host-builder-index.mjs --check` fresh; `docs.test.ts` 69 pass / 2 fail (the same two other-work failures Tasks 1–2 recorded).
    - **For later tasks.** Task 4: when `research.ts` takes `config.approval`, research has no shell, so the unsandboxed-`auto` refusal stays a coding-worker rule; do not copy it to research. No export moved (app is private); no retired name.

- [x] Task 4: Reference host wiring — the build gate, resume lookup, schedules, ports and handles
  - Acceptance Criteria:
    - Functional:
      - **D5.** The workflow build gate (`host/workflow.ts:22-32`) spawns the command asynchronously with `cwd: config.workspace`, the run's abort signal, `stdio: "ignore"`, and `config.gate.timeoutMs` (default 600,000; schema bounds 1,000–3,600,000; the key is `gate`, as Task 2's schema has it, not `build`). Timeout and abort kill the process group. The event loop stays free while it runs.
      - **D8.** `resume`'s `namedAgent` (`cli/resume.ts:15-20`) uses `sessionIndex(storePath).get(sessionId)`, as `recover.ts:41` does.
      - **D11.** `host/schedule.ts:45-52`: on `duplicate_schedule`, the host reads the stored schedule (`scheduler.list()`), compares `cron` and `timezone`, and when they differ deletes and re-creates it with a `prism-agent schedule <name> updated: <old> → <new>` stderr note; equal schedules are left as they are.
      - **D13 ports and approval.** `createResearchWorker` (`host/research.ts:33`) and the external worker (`host/external.ts:28`) use `hostPortOf(deps)`, so `deps.ui` reaches them as it reaches coding and orchestrator. `research.ts:57`'s `approvalPackage({ mode: "ask", … })` uses `config.approval` (with its `ALLOWED` rules kept).
      - **D13 handles.** `sessionIndex(path)` returns a handle with `close()`; `resume`, `recover` and `schedule` close every handle they open (through Task 1's `finally`).
    - Performance: The build gate no longer blocks scheduler leases, ACP stdio or the remote worker.
    - Code Quality: One port helper for every worker.
    - Security: The build gate runs in the configured workspace, not wherever the process started.
  - Approach:
    - Documentation Reviewed:
      - `apps/prism-agent/src/host/{workflow,schedule,research,external,store,config}.ts`, `src/cli/{resume,recover,schedule}.ts`
      - `packages/hosts/headless/src/scheduler/index.ts:33-38,280-295` (`schedule`/`list`/`pause`/`delete`, `duplicate_schedule`)
    - Options Considered:
      - D11: warn only — rejected: the person edited the config to change the schedule; doing it is the expected outcome.
      - D5: keep sync with a longer timeout — rejected: a blocked loop starves leases and stdio.
    - Chosen Approach:
      - Async gate, `get` lookup, compare-and-recreate schedules, one port helper, closed handles.
    - API Notes and Examples:
      ```jsonc
      { "gate": { "command": ["bun", "test"], "timeoutMs": 900000 } }
      ```
    - Files to Create/Edit:
      - `apps/prism-agent/src/host/{workflow,schedule,research,external,store,config-schema}.ts`, `src/cli/resume.ts`, `prism-agent.schema.json` (regenerated)
      - `apps/prism-agent/src/__tests__/host-wiring.test.ts`: new
      - `apps/prism-agent/README.md`, `CHANGELOG.md`
    - References:
      - host-builder-app D5, host-builder-app D8, host-builder-app D11, host-builder-app D13 (ports, approval, handles)
  - Test Cases to Write:
    - `build_gate_runs_in_workspace`: started from another cwd, the gate's command records its cwd = workspace. Fails today.
    - `build_gate_over_30s_passes_with_larger_timeout` (scaled down at execution: default pinned at 600,000; a 1.5 s gate fails `timeout` under 300 ms and passes under 10 s while the event loop keeps ticking), `build_gate_is_aborted_with_the_run` (a backgrounded grandchild dies with the process group).
    - `resume_finds_the_21st_newest_session`. Fails today.
    - `edited_cron_is_applied_on_restart`. Fails today.
    - `research_and_external_get_deps_ui`, `research_honours_config_approval`.
    - `cli_commands_close_store_handles`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `gate.timeoutMs`, schedule updates
    - Docs pages to create/edit:
      - `apps/prism-agent/README.md`: build gate, schedules
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-19):
    - **What changed.** `host/workflow.ts` `runGateCommand(config, signal?)` is exported and async: `spawn` with `cwd: config.workspace`, `stdio: "ignore"`, `detached` (own process group); timeout (`gate.timeoutMs`, `DEFAULT_GATE_TIMEOUT_MS` 600,000) or abort SIGKILLs the group (`-pid`) and fails `timeout`/`aborted`; an already-aborted signal never spawns; a spawn error is `exit_error`. The gate node passes `ctx.signal` (`WorkflowNodeContext.signal`). `config-schema.ts` adds `gate.timeoutMs` (integer, 1,000–3,600,000; the kernel subset's `minimum`/`maximum` give `must be at least`/`at most` messages); `HostConfig.gate.timeoutMs`; schema file regenerated.
    - **Resume/handles.** `host/store.ts` `sessionIndex()` returns `SessionIndex & { close() }` over its own persistence. `resume`'s `namedAgent` uses `index.get(id)` and closes in `finally`; `recover` registers `index.close` with `defer`. `createHostScheduler` returns `HostScheduler` (`Scheduler` + `close()` for its persistence); `cli/schedule.ts` defers it. The two other callers (`scenarios/orchestrated-workflow.ts`, `__tests__/approval.test.ts`) close theirs too.
    - **Schedules.** On `duplicate_schedule`, `replaceIfEdited` reads `scheduler.list()`; a differing `cron` or `tz` → `delete` + `schedule` and `onUpdate("prism-agent schedule <id> updated: <old cron> <old tz> → <new cron> <new tz>")` (the CLI writes it to stderr; the zone is in the note because a tz edit alone also replaces). Equal → untouched. `delete` then `schedule` on the same id is allowed by the scheduler (`status: "deleted"` is not a duplicate).
    - **Ports and approval.** `research.ts` and `external.ts` use `hostPortOf(deps)`. Research's `approvalPackage` takes `mode: config.approval` with the `ALLOWED` rules kept; under `deny` the rules no longer let network tools through (approval's `deny` beats rules), which is the configured mode's meaning. No unsandboxed-`auto` refusal for research (Task 3 note).
    - **Tests.** `src/__tests__/host-wiring.test.ts` (8): the seven listed (the 30 s case scaled down, see the test list) plus the abort grandchild check inside `build_gate_is_aborted_with_the_run`. `cli_commands_close_store_handles` counts open/close through a pass-through `mock.module` wrapper of `createSqlitePersistence` and compares each command with `resume --agent research` (same worker, no own handle), because counting `/proc/self/fd` is GC-dependent (bun:sqlite keeps a closed file open until cached statements are finalized). Mutation check: reverting the lookup, the schedule replace and the two closes fails `resume_finds_the_21st_newest_session`, `edited_cron_is_applied_on_restart` and `cli_commands_close_store_handles`; the gate cwd/timeout/abort tests fail against `execFileSync` by construction (sync, no cwd, 30 s).
    - **Checks.** `bun run --filter @arnilo/prism-agent test` 107 pass / 0 fail; app `tsc --noEmit` clean; biome clean on touched files (the `schedule.ts` import-order note is pre-existing); `write-config-schema.ts --check` fresh; `reference-host-boundary.test.ts` 4 pass; `host-builder-index.mjs --check` fresh; `docs.test.ts` 69 pass / 2 fail (the same two other-work failures Tasks 1–3 recorded: `docs_next_is_promoted`, the examples `tsc` emit).
    - **Found, not fixed (for Further Actions).** `@arnilo/prism-extensions/store-sqlite`'s package never closes its persistence on agent dispose (no `prism.onDispose`), and `runLedgerConfig`'s ledger persistence is handed to `createAgent` and never closed; every reference-host worker therefore leaks one or two SQLite handles per open. Fixing it changes a package's dispose contract (and Postgres's), so it is outside this task. README: the research-approval paragraph was garbled; rewritten. No export moved (app is private); no retired name.

- [x] Task 5: Split `runHostEvalSuite`
  - Acceptance Criteria:
    - Functional:
      - `apps/prism-agent/src/evals/suite.ts:205-351` `runHostEvalSuite` is split into named steps (prepare dataset and agents, run one case, score, write the report) of under 40 lines each; behaviour and report bytes are unchanged on the mock dataset.
    - Performance: Unchanged.
    - Code Quality: The function falls under plan 267's cognitive-complexity ceiling.
    - Security: n/a — refactor.
  - Approach:
    - Documentation Reviewed:
      - `apps/prism-agent/src/evals/{suite,dataset}.ts`, `src/__tests__/` (eval tests)
    - Options Considered:
      - Leave it for plan 267's ratchet — rejected: the finding is allocated here and the split is local.
    - Chosen Approach:
      - Extract steps; pin the report bytes before and after.
    - API Notes and Examples:
      ```ts
      const prepared = await prepareSuite(options);
      for (const item of prepared.cases) results.push(await runCase(prepared, item));
      return writeReport(prepared, score(results));
      ```
    - Files to Create/Edit:
      - `apps/prism-agent/src/evals/suite.ts`
      - `apps/prism-agent/src/__tests__/eval-suite-report.test.ts`: new (byte pin on the mock dataset, written first)
    - References:
      - host-builder-app C3
  - Test Cases to Write:
    - `host_eval_report_bytes_unchanged`: written and passing before the split; still passing after.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — internal refactor
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-19):
    - **Pin first.** `src/__tests__/eval-suite-report.test.ts` `host_eval_report_bytes_unchanged` runs `runHostEvalSuite()` on the mock dataset and compares the sha256 of the whole `ExperimentReport` and of its `toExperimentReportRecord` JSON against pinned digests. The suite writes no report file, so "report bytes" is the returned report serialised. Two runs differ only in generated ids (`eval_`/`session_`/`run_`/`entry_`), ISO timestamps, `durationMs`/`p50`/`p95`, and the temp workspace root in tool paths; the test masks exactly those before hashing. Digests were taken twice on the pre-split code (identical), the test passed before the split and passes after; a mutation (default seed 42 → 43) fails it.
    - **Split.** `runHostEvalSuite` (146 lines) is now a 28-line orchestrator over a `HostEvalSuiteState` (options, temp root/workspace, obscura binary, the two shared workers, the active item): `selectSuiteItems`, `createSuiteState`, `suiteHostConfig`, `startSuiteWorkers` (fixtures + workers), `researchHooks` with `memoizedFetch` and `injectionHandler` (the nested `tool.execute` closure), `suiteScorers`, `selectCaseAgent` (per-item factory), `caseEnvironment` (`toEnvironment`), `disposeSuite` (`finally`). The longest new step is 25 lines. The plan's sketch (`prepareSuite`/`runCase`/`score`/`writeReport`) did not fit: `runExperiment` owns the case loop, scoring and the report, so the steps follow its callbacks instead. The `web_fetch` memo cache now lives inside `researchHooks`, which is called once per suite run, so its scope is unchanged.
    - **Out of scope.** `createTaskSuccessScorer` (52 lines) and `reconstructReportFromRecord` (46 lines) were not part of C3 and are untouched; plan 267's ratchet sees them.
    - **Checks.** `bun run --filter @arnilo/prism-agent test` 108 pass / 1 skip / 0 fail (107 + the pin); app `tsc --noEmit` clean; biome clean on the two touched files; `evals.test.ts` 5 pass (baseline gate unchanged). No export moved (app is private); no retired name; no docs change (internal refactor).

- [x] Task 6: host-builder checks, lookups and CLI text
  - Acceptance Criteria:
    - Functional:
      - **D7.** The check child (`packages/hosts/host-builder/src/check/child.ts:39-66`) records the time before calling the factory and counts only sessions created or updated after it (a summary with no timestamp counts as new; a before/after count is impossible because the store exists only once the factory returns — amended at execution). A store with earlier sessions passes; a factory that runs a session still fails with `ERR_PRISM_HOST_BUILDER_CHECK_MODEL_CALL`.
      - **D12.** `version.ts:6-15` and `lookup/docs.ts:74-77` find the kernel through `createRequire(join(root, "package.json")).resolve.paths("@arnilo/prism")` (the first lookup directory holding `@arnilo/prism/package.json`; `require.resolve("@arnilo/prism/package.json")` is refused because the kernel's `exports` has no `./package.json` — amended at execution), so a hoisted workspace member finds the kernel and its docs.
      - **S4.** `check/runner.ts:87-90` redacts the whole output first, then keeps the last 2,000 characters.
      - `indexes.ts:125`: the loader recomputes `contentHash` over the index body and refuses a mismatch with `ERR_PRISM_HOST_BUILDER_INDEX` (the existing index error code; Task note confirms), and checks `prismVersion` on every index, not only `api` (`server.ts:86-87`).
      - `bin/prism-host-builder.ts:18`: the help text says the MCP server's check tools (`prism_inspect_host`, `prism_check_package`, `prism_check_manifest`) run host code (not "read-only"; there is no `prism_check_host` or example runner — amended at execution); `:100` refuses a `--check-timeout` outside 1–120 seconds with a usage error.
      - **C4** (docs search rescans every section per query, `lookup/docs.ts:218-224`): reviewed; no change — the corpus is small and the scan is under a millisecond. Recorded here so the finding is closed with a reason.
    - Performance: Hash check once per index load.
    - Code Quality: Index load contract matches what is verified.
    - Security: S4 closes a partial secret leak in check errors.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/host-builder/src/{version,indexes,server,errors}.ts`, `check/{child,runner}.ts`, `lookup/docs.ts`, `bin/prism-host-builder.ts`
      - `packages/hosts/host-builder/README.md`, `skills/prism-host-builder/references/verification.md`
    - Options Considered:
      - D7: drop the store check and rely on the provider guard — rejected: the store check also catches a factory that writes without calling the model.
      - `contentHash`: drop it from the contract — rejected: checking it is one hash and catches a hand-edited index.
    - Chosen Approach:
      - Before/after session comparison, `createRequire` resolution, redact-then-cut, verified hashes, correct CLI text.
    - API Notes and Examples:
      ```ts
      const paths = createRequire(join(root, "package.json")).resolve.paths("@arnilo/prism") ?? [];
      const modules = paths.find((dir) => existsSync(join(dir, "@arnilo", "prism", "package.json")));
      ```
    - Files to Create/Edit:
      - `packages/hosts/host-builder/src/{version,indexes,server}.ts`, `check/{child,runner}.ts`, `lookup/docs.ts`, `bin/prism-host-builder.ts`
      - `packages/hosts/host-builder/src/__tests__/{check-tools,check-runner,lookup,indexes,bin,server}.test.ts` (new cases; `server.test.ts` only moves its "nothing installed" root to an empty temp dir)
      - `packages/hosts/host-builder/README.md`, `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - host-builder-app D7, host-builder-app D12, host-builder-app S4, host-builder-app C4 (no action, reason above); probe `inspect-probe.ts` (D7)
  - Test Cases to Write:
    - `inspect_accepts_a_store_with_earlier_sessions` (the probe). Fails today.
    - `inspect_still_refuses_a_factory_that_runs_a_session`.
    - `hoisted_workspace_member_finds_kernel_version_and_docs`. Fails today.
    - `secret_straddling_the_cut_is_fully_redacted`. Fails today.
    - `tampered_index_is_refused`, `check_timeout_out_of_range_is_a_usage_error`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — CLI bounds, index verification
    - Docs pages to create/edit:
      - `packages/hosts/host-builder/README.md`: MCP server description, `--check-timeout`
      - `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-19):
    - **D7.** `check/child.ts` takes `startedAt = Date.now()` just before calling the factory and counts, with `touchedSince`, the sessions from `agent.sessions.list({ order: "desc", limit: 100 })` whose `updatedAt` or `createdAt` is at or after `startedAt` floored to the whole second (so a store with second-granularity timestamps still counts a session the factory ran). A summary with no readable timestamp counts as new (fail closed; `SessionSummary` timestamps are optional). The before/after count option was not possible: the store only exists once the factory returns.
    - **D12.** `version.ts` gains `kernelNodeModules(root)`: the first of `createRequire(<root>/package.json).resolve.paths("@arnilo/prism")` that holds `@arnilo/prism/package.json`, unresolved, so a linked kernel stays "inside" it. `installedPrismVersion`, `listDocPages`, `readInside` (its containment root is now that directory's realpath) and the docs reads use it; `DocPage` gains `packageDir` (internal type, not exported from the package). `require.resolve("@arnilo/prism/package.json")` as the plan sketched is refused by the kernel's `exports`. Consequence: a directory below a project (the old tests' `${root}/missing`, `${root}/nowhere`) now resolves its ancestor's kernel, as Node would; those two tests use an empty temp dir instead. The docs-search "nothing installed" note now reads `@arnilo/prism is not installed for <root> …`; the resource-read error names the resolved `node_modules`.
    - **S4.** `check/runner.ts` `tail` redacts the whole text, then keeps the last 2,000 characters.
    - **Indexes.** `loadHostBuilderIndex` recomputes the body hash with a port of the generator's `pretty` layout (`COMPACT_AT` api 6, errors 2, examples 2; the header keys removed, file key order kept) and refuses a mismatch with `ERR_PRISM_HOST_BUILDER_INDEX` (the existing code, confirmed). New internal `hostBuilderIndexVersion()` loads all three and refuses indexes that disagree on `prismVersion` (a header field outside the hash); the server's version check uses it instead of `api.prismVersion` alone. Not exported from `@arnilo/prism-hosts/host-builder`, so no baseline change.
    - **CLI.** The `mcp` help line names the three check tools as running host code; `--check-timeout` refuses values below 1 (was `<= 0`, so `0.001` passed) and the option text reads "1 to 120 (default 30)".
    - **C4.** Reviewed, no change (reason in the criteria).
    - **Tests.** `lookup.test.ts` `hoisted_workspace_member_finds_kernel_version_and_docs` (version, version check, page list, search hit and a bundle README read from `packages/my-host` with the kernel installed at the workspace root); `check-tools.test.ts` `inspect_accepts_a_store_with_earlier_sessions / inspect_still_refuses_a_factory_that_runs_a_session` (a memory store seeded with an entry an hour old; the same store plus `session().run` → `CHECK_MODEL_CALL`, "ran 1 session"); `check-runner.test.ts` `secret_straddling_the_cut_is_fully_redacted`; `indexes.test.ts` `tampered_index_is_refused` and `indexes written for different Prism versions are refused`; `bin.test.ts` `check_timeout_out_of_range_is_a_usage_error` and a help-text check. Pre-fix checks: the D7 test fails on `HEAD`'s `child.ts` and the S4 test on the old `tail` (both swapped back in); the D12 test fails by construction on `HEAD` (`<member>/node_modules` does not exist).
    - **Checks.** `bun test --timeout=0 host-builder/src` (from `packages/hosts`) 89 pass / 0 fail; `packages/hosts` `tsc --noEmit` clean; biome clean on `host-builder/src` and `bin`. `bun scripts/host-builder-index.mjs --check` was stale on `api.json` before regeneration only because of `@arnilo/prism-memory-system/core` `stemLexical` (other uncommitted work in the tree, not this task); regenerated, now fresh. Docs: host-builder README (install resolution, hash/version refusal, `--check-timeout` bounds, redaction order, the D7 rule), `packages/hosts/CHANGELOG.md` and `CHANGELOG.md` (`[Unreleased]` → Fixed).
    - No export moved; no retired name.

- [x] Task 7: Delete the four dead host templates
  - Acceptance Criteria:
    - Functional:
      - `templates/init`, `templates/business-worker`, `templates/deep-research` and `templates/personal-assistant` are deleted. `templates/package` (used by `prism new package`, `src/cli-manifest.ts:294,328`) and `templates/provider` (asserted by `scripts/phase19-freeze.test.mjs:362`) stay.
      - `templates/README.md` describes only the two that remain and says host scaffolds come from `prism new host` (Phase 22, plan 268).
      - The `files` list in the root `package.json` (`:36`, `templates`) keeps shipping the two remaining trees; `src/__tests__/packaging.test.ts:206-208` and `scripts/packaging-current.test.mjs:101-103` assert the packed tarball holds `templates/package` and `templates/provider` and none of the four.
      - A sweep finds no reference to the deleted paths (`timeout 60 git grep -nE "templates/(init|business-worker|deep-research|personal-assistant)"` returns only CHANGELOG history).
    - Performance: About 45 fewer files in the `@arnilo/prism` tarball.
    - Code Quality: No shipped code that cannot compile.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - `templates/README.md`, `templates/*/`, `package.json:30-40`, `src/cli-manifest.ts:280-340`
      - `src/__tests__/packaging.test.ts:200-210`, `scripts/packaging-current.test.mjs:95-105`, `scripts/phase19-freeze.test.mjs:355-365`
    - Options Considered:
      - Rebuild them as `prism new host` templates now — rejected: that is a feature with its own design (shapes, typecheck gate) in Phase 22 plan 268; shipping broken code until then is worse than shipping none.
    - Chosen Approach:
      - Delete; plan 268 adds tested host templates.
    - API Notes and Examples:
      ```bash
      prism new package my-pkg   # unchanged
      ```
    - Files to Create/Edit:
      - Delete `templates/{init,business-worker,deep-research,personal-assistant}/`
      - `templates/README.md`, `src/__tests__/packaging.test.ts`, `scripts/packaging-current.test.mjs`
      - `CHANGELOG.md`
    - References:
      - host-builder-app D6; REPORT §6.2 (the four templates)
  - Test Cases to Write:
    - `packed_kernel_ships_only_package_and_provider_templates`: fails today (the four are packed).
    - `prism new package` tests stay green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — four template trees leave the tarball
    - Docs pages to create/edit:
      - `templates/README.md`: the two remaining templates
      - `CHANGELOG.md`: `## [Unreleased]`, Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-19):
    - **Deleted** `templates/{init,business-worker,deep-research,personal-assistant}/` with `git rm`: 42 files (12 + 9 + 12 + 9), not the estimated 45. `templates/package` and `templates/provider` stay. The root `package.json` `files` entry `templates` is unchanged and now ships only those two trees plus `templates/README.md`.
    - **Docs.** `templates/README.md` lists only `package` and `provider`, and its closing paragraph says host scaffolds come from `prism new host` (Phase 22, plan 268). `CHANGELOG.md` `[Unreleased]` → first Removed section has the entry.
    - **Tests.** `src/__tests__/packaging.test.ts` adds `packed_kernel_ships_only_package_and_provider_templates`: the packed template trees must be exactly `["package", "provider"]`, and `templates/provider/package.json.tmpl` must be packed. It fails at `HEAD` by construction, because the `templates` files entry packed all six trees. `scripts/packaging-current.test.mjs` core test now also requires `templates/provider/package.json.tmpl` and fails if any of the four deleted trees is packed.
    - **Sweep.** `git grep -nE "templates/(init|business-worker|deep-research|personal-assistant)"`, excluding `plans/`, `docs/_evidence/` and `docs/history/`, returns CHANGELOG history (plus the new entry) and two historical pages, `docs/migrate-to-0.5.md:73` and `docs/performance.md:780`. Both describe how `prism init` worked in old releases (migration and performance history, which the execution skill leaves alone), so they are left as they are. No code, test, script or example names the deleted paths. Other live hits for `business-worker`/`personal-assistant` are unrelated ids (`HostCompositionProfile`, fixture ids, `promptId`).
    - **Checks.** `bun test src/__tests__/packaging.test.ts` 63 pass / 0 fail; `bun test scripts/packaging-current.test.mjs` passes; `src/__tests__/cli-manifest.test.ts` (`prism new package`) 10 pass / 0 fail; kernel `tsc --noEmit -p tsconfig.json` clean; biome clean on both edited tests; `bun scripts/budget-gates.mjs` exits 0 (the kernel file count only drops, under the ceilings). `scripts/phase19-freeze.test.mjs` (retired from `npm test`, standalone) has 4 failures from long-gone files (`src/provider-events.ts`, `docs/provider-caching.md`, the package count); none involve templates. Not caused by this task.
    - **Red in the tree from other uncommitted work, not this task:** root `bun run typecheck` fails in `@arnilo/prism-extensions` (`ReadableStreamReadDoneResult`) and channels/work test files; `bun scripts/host-builder-index.mjs --check` reports `api.json` stale only because of the `stemLexical` doc comment in `@arnilo/prism-memory-system`. I did not regenerate it, so this diff stays free of that change. `bun scripts/release.mjs gate` stops at release evidence (coverage artifact, `PRISM_TEST_POSTGRES_URL`) before it reaches the packaging stages.
    - No export moved; no retired name added (deleted paths, not API names).

- [x] Task 8: Replace `examples/cli.ts` with an example that runs a real command and asserts
  - Acceptance Criteria:
    - Functional:
      - `examples/cli.ts` is replaced by `examples/cli-manifest.ts`: it runs `bun src/cli.ts list --json` (the kernel's manifest CLI) with a temporary `PRISM_HOME` and project root, parses the JSON, and throws unless the output is an empty package list with exit code 0; then `prism add` of a local fixture package directory (`examples/fixtures/` or a temp dir it writes) with `--yes` where plan 253 Task 11 (b) applies, and `list --json` shows it.
      - The docs test example list (`src/__tests__/docs.test.ts:1599`), `examples/README.md:48,246`, and the README "CLI/RPC" line (`README.md:78`) name the new example and describe the CLI as it is (manifest commands and `relay`).
      - The host-builder examples index (`data/examples.json`) is regenerated, so `prism_examples` no longer serves the dead example.
      - Every example in the execution gate must throw on failure; the docs test gains `executed_examples_fail_on_error`, which runs each executed example with a forced failure seam where one exists, or statically checks that the file has no top-level `catch` that swallows (Task note records which check is feasible).
    - Performance: One `bun` child per CLI invocation in the example.
    - Code Quality: The example asserts.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - `examples/cli.ts`, `src/cli.ts:1-11`, `src/cli-manifest.ts`, `examples/README.md:40-60,240-250`, `README.md:70-90`
      - `src/__tests__/docs.test.ts:1580-1610`, `scripts/host-builder-index.mjs:232-260`
    - Options Considered:
      - Delete the example without replacement — rejected: the kernel CLI has no executed example then.
    - Chosen Approach:
      - An asserting example of the CLI that exists.
    - API Notes and Examples:
      ```ts
      const out = spawnSync("bun", ["src/cli.ts", "list", "--json"], { env: { ...env, PRISM_HOME: home }, cwd: root });
      if (out.status !== 0) throw new Error(`prism list failed: ${out.stderr}`);
      ```
    - Files to Create/Edit:
      - Delete `examples/cli.ts`; `examples/cli-manifest.ts`: new
      - `src/__tests__/docs.test.ts`, `examples/README.md`, `README.md`
      - `packages/hosts/host-builder/data/examples.json`: regenerate with `bun scripts/host-builder-index.mjs`
      - `CHANGELOG.md`
    - References:
      - host-builder-app D9; REPORT §6.2 (`examples/cli.ts`)
  - Test Cases to Write:
    - `cli_manifest_example_runs_and_asserts` (through the docs test's executed list).
    - `executed_examples_fail_on_error`: the old `examples/cli.ts` (kept as a test fixture string) is flagged. Fails today (no such check).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no (example only)
    - Docs pages to create/edit:
      - `examples/README.md`, `README.md`: the CLI example and description
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-19):
    - **Example.** `examples/cli.ts` deleted (`git rm`); `examples/cli-manifest.ts` writes a local package (`@acme/greeter`, `requires: { api: 2 }`, `capabilities: ["host-ui"]`) into a temp dir and runs `bun src/cli.ts` from the repo root once per command (`spawnSync("bun", …)`, 60 s timeout each) with a temp `PRISM_HOME` and project root: `list --json` must be `packages: []`, `add file:<dir> --yes` must print `declares capabilities: host-ui` and `Added @acme/greeter`, and `list --json` must show one enabled project-scope entry. Any non-zero exit throws with the child's stderr; every step uses `node:assert/strict`. `--yes` already exists (plan 253 Task 11 (b)): without it and without a TTY, `prism add` refuses. The whole demo takes about 0.25 s. With `bun` hidden from the child's `PATH` it exits 1.
    - **Docs test.** The executed list is now a module-level `EXECUTED_EXAMPLES` (moved out of `examples_demos_run_to_completion_and_emit_no_secret`; `examples/cli.ts` → `examples/cli-manifest.ts`). The run loop pins the demo's summary line (`cli_manifest_example_runs_and_asserts`).
    - **`executed_examples_fail_on_error` is static.** Few examples have a forced-failure seam, so running each one failing is not feasible. Most examples print a summary that the docs test asserts, so the check asks that a failure reach the exit code: `silentFailures()` flags a `const|let X = spawnSync(` whose `X.status` never feeds an `assert…(` or `if (X.status !== 0) throw`, a `main()/demo().catch(`, and a `try { await main() } catch {…}` with no `throw`/`exitCode`/`exit(1…)`. The old `examples/cli.ts` is kept as the fixture string `SILENT_CLI_EXAMPLE` and is flagged twice (`print`, `json`). All 72 executed examples pass the check. Unassigned `spawnSync(...).status` returns (the `external-agent.ts` adapter seam) are out of scope by design.
    - **README "CLI/RPC".** The line is generated: `PACKAGE_NOTES["@arnilo/prism"]` in `scripts/package-truth.mjs` now reads `core — runtime, package-manifest and relay CLI, templates, docs`. The same cell in `README.md`, `docs/index.md` and `docs/release.md` is edited by hand to match the renderer, and `scripts/truth-current.test.mjs` scrambles the new text. I did not run `--emit-docs` because other uncommitted work would land in the generated blocks. The block-currency test passes. `package-truth generated docs include current Phase 54 evidence` is red because `docs/_evidence/phase54-package-map.md` already carries another uncommitted change; that renderer does not read `PACKAGE_NOTES`.
    - **`examples/README.md`.** The run list says `bun examples/cli-manifest.ts # Bun-only`, because the manifest commands refuse to run without Bun. The catalogue entry describes the bin as it is: manifest commands and `relay`.
    - **Host-builder index.** Ran `bun scripts/host-builder-index.mjs`, then put `data/api.json` and `data/errors.json` back from a backup, so this diff doesn't take in other uncommitted API changes (the `stemLexical` staleness noted in Task 7). `data/examples.json` serves `examples/cli-manifest.ts` (gate `executed`) and no longer serves `examples/cli.ts`; `data/examples/cli.ts` is deleted and `data/examples/cli-manifest.ts` added. The same regeneration also copied two examples from other uncommitted work (`host-kit-http.ts`, `memory-sleep.ts`) and refreshed changed copies. Task 9 removes these copies from git.
    - **Checks.** `bun examples/cli-manifest.ts` exits 0 with `{"before":0,"added":"@acme/greeter","scope":"project","enabled":true}`. The emitted JS (strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`) also runs from `examples/`. `executed_examples_fail_on_error` passes. Biome is clean on the edited files, and kernel `tsc --noEmit` reports nothing in `docs.test.ts`/`cli-manifest.ts`. `scripts/truth-current.test.mjs`: 9 pass, 1 fail (the Phase 54 evidence above).
    - **Red in the tree from other uncommitted work, not this task:** `examples_demos_run_to_completion_and_emit_no_secret` stops at its examples `tsc` emit (exit 2). There are 31 errors, none in `cli-manifest.ts`: `preconnect` missing on `typeof fetch` stand-ins in committed examples and packages, and the untracked `packages/extensions/store-sqlite/src/driver.ts`. So the full demo loop could not run here; the new example was run on its own as above. Re-run the docs test once the tree is clean.
    - No export moved; no retired name added (example file only).

- [x] Task 9: host-builder example sources are generated at pack time
  - Acceptance Criteria:
    - Functional:
      - `packages/hosts/host-builder/data/examples/` is removed from git and added to `.gitignore`. `data/api.json`, `errors.json` and `examples.json` stay committed (they are reviewed diffs).
      - `scripts/host-builder-index.mjs` gains `--sources-only`, which writes only `data/examples/**` from `examples/`. `packages/hosts/package.json` gains `"prepack": "bun ../../scripts/host-builder-index.mjs --sources-only"` (Bun runs `prepack` when `bun pm pack` packs the package itself, which is how `scripts/release.mjs:525-537` packs), and its `test` script runs the same command before `bun test`, so `readExampleSource` (`indexes.ts:137`) finds the files in the repo.
      - `--check` (run by `release:gate`) compares the committed JSON indexes and no longer the source copies; the packaging test asserts the packed `@arnilo/prism-hosts` tarball holds `host-builder/data/examples/` with byte-equal copies of `examples/` for every indexed path.
      - The stream-cli adapter then exists twice (the reference host's and the example), not three times. ~~The reference host's copy imports the example's dialect if it is identical~~ — amended at execution: the dialects are identical apart from names, but `reference_host_imports_only_public_surface` (`src/__tests__/reference-host-boundary.test.ts`, "relative escape") refuses any import that leaves `apps/prism-agent`, so the host keeps its copy (see the Task note).
      - `README.md:88`'s `external: { binary: "claude" }` example is corrected to the adapter's real wire (the example's fake CLI path), or the line is removed if the adapter cannot drive a real vendor CLI.
    - Performance: About 9K fewer committed lines; the copy runs in under a second at pack and test time.
    - Code Quality: One source for each example.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - `scripts/host-builder-index.mjs:1-30,232-260,730-760`, `packages/hosts/package.json:50-75`, `packages/hosts/host-builder/src/indexes.ts:85-145`
      - `scripts/release.mjs:520-540`, `src/__tests__/packaging.test.ts`
      - Bun docs (via ctx7, `/websites/bun`): lifecycle scripts run when `bun publish` / `bun pm pack` packs the package itself; a pre-built tarball skips them
      - `apps/prism-agent/src/adapters/stream-cli.ts`, `examples/adapters/stream-cli.ts`, `README.md:80-90`
    - Options Considered:
      - Serve examples from the kernel package's own files — rejected: `examples/` is not in the kernel tarball and should not be.
      - Keep the copy and add a byte-equality test — rejected: the duplication stays; the review asks for one source.
    - Chosen Approach:
      - Generate at pack and test time; commit only the indexes.
    - API Notes and Examples:
      ```jsonc
      // packages/hosts/package.json
      "prepack": "bun ../../scripts/host-builder-index.mjs --sources-only"
      ```
    - Files to Create/Edit:
      - Remove `packages/hosts/host-builder/data/examples/**` from git; `.gitignore`
      - `scripts/host-builder-index.mjs`, `scripts/host-builder-index.test.mjs`, `scripts/run-all-tests.mjs` (a sources stage after `build`), `packages/hosts/package.json`, `src/__tests__/packaging.test.ts`
      - `apps/prism-agent/README.md` (the `external` example; the plan's "`README.md:88`" is this file), `packages/hosts/host-builder/README.md`, `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`
    - References:
      - REPORT §6.2 (`data/examples/` generated at pack time); host-builder-app simplification items (stream-cli copies, README `external` example)
  - Test Cases to Write:
    - `packed_hosts_tarball_holds_example_sources`: fails if `prepack` did not run.
    - `example_sources_match_examples_dir`.
    - `host_builder_lookup_reads_generated_sources` (existing `lookup.test.ts` green after the test script generates them).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no (same tarball contents)
    - Docs pages to create/edit:
      - `packages/hosts/host-builder/README.md`: where example sources come from
      - `README.md`: the `external` example
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-19):
    - **Generator.** `scripts/host-builder-index.mjs` gains `writeExampleSources` and `--sources-only`. It runs only `collectExamples` (same filters, manifest skips and secret scan), removes `data/examples/` and writes the copies: 133 files in about 0.08 s, with no declaration emit. `buildIndexes` now returns the copies as a separate `sources` map, so `files` holds only the three JSON indexes. `writeIndexes` still writes both. `checkIndexes` (`--check`, `release:gate`) compares only the JSON, and its "extra file" walk skips `examples/`. `--sources-only` logs to **stderr**: `npm pack --dry-run --json` puts lifecycle stdout into its JSON (the packaging test hit `JSON Parse error: Unexpected identifier "host"`). `--check --sources-only` is a usage error.
    - **Git.** `git rm --cached` removed 131 tracked copies (16,032 lines, not the estimated 9K). `/packages/hosts/host-builder/data/examples/` is in `.gitignore`. `api.json`, `errors.json` and `examples.json` stay tracked.
    - **Scripts.** `packages/hosts/package.json` has `prepack: bun ../../scripts/host-builder-index.mjs --sources-only`, and its `test` script runs the same command before the existing `with-build-lock … bun test` command. Args that `run-all-tests` appends still reach `bun test`, the last command. Both `bun pm pack` and `npm pack --dry-run` were checked to run `prepack` from an empty `data/examples/`. **Finding:** `scripts/run-all-tests.mjs`'s timing stage runs `host-builder/src/__tests__/lookup.test.ts` (a `SERIAL_LEAF_FILES` entry) before the workspace stage, so a clean checkout would have no copies at that point. A new stage `host-builder example sources` now runs `--sources-only` right after `build`. `scripts/run-all-tests.test.mjs` 20/0.
    - **Tests.** `scripts/host-builder-index.test.mjs`: `example_sources_match_examples_dir` checks that `--sources-only` writes byte-equal copies of every `examples.json` path and support file, removes a stale copy, leaves `api.json` untouched and writes no fixtures. `host_builder_index_is_fresh: --check ignores the generated example copies` checks that missing and edited copies are not stale. `packed_hosts_tarball_holds_example_sources` deletes the copies, runs `bun pm pack`, extracts the tarball and compares every indexed path byte for byte, then regenerates the copies. It fails if `prepack` does not run. The fixture test reads the copy from `sources` and asserts it is not in `files`. The real-index test no longer asserts that the copies exist in the tree. `src/__tests__/packaging.test.ts` (hosts "ships the generated indexes…") also requires every indexed path to be packed, and passed 63/0 from an empty `data/examples/`. `host_builder_lookup_reads_generated_sources`: the hosts `bun run test` passed 1302/0 (2 live skips) from an empty `data/examples/`.
    - **stream-cli copies.** The tree now has two copies: `apps/prism-agent/src/adapters/stream-cli.ts` and `examples/adapters/stream-cli.ts`. They differ in the header, the export/adapter name and one `as unknown as` cast. The two dialects (`apps/prism-agent/src/scenarios/stream-cli.dialect.ts` vs `examples/adapters/stream-cli.dialect.ts`) differ only in the header and export names, and the recorded fixtures are byte-equal. Even so, the host cannot import the example: the reference-host boundary test refuses relative imports that leave the app, a fail-closed rule this task does not weaken. The host keeps its copies. A shared dialect would need a published home, for example a `driver-process/testing` reference dialect; that goes to Further Actions.
    - **README `external` example.** The plan's "`README.md:88`" is `apps/prism-agent/README.md:91`. The root README has no such line. The host adapter speaks the fictional reference `stream-cli` JSONL wire, and the scenarios drive it with a scripted fake CLI whose path exists only at test time. So it cannot drive `claude`, and there is no stable fake path to show. I removed the line from the config example. The "External and remote workers" section now says the binary must speak the `stream-cli` wire and cannot be a real vendor CLI. The bare-name example in the path paragraph is `"stream-cli"`. `host-config.test.ts` still uses `binary: "claude"` only to test `PATH` lookup, which is fine.
    - **Docs.** `packages/hosts/host-builder/README.md` covers the generated `data/examples/**` and the three generator modes. Changed entries were added to the root `CHANGELOG.md` and `packages/hosts/CHANGELOG.md` `[Unreleased]`.
    - **Checks.** Biome is clean on the edited scripts and tests. Kernel `tsc --noEmit` reports nothing in `packaging.test.ts`. `src/__tests__/host-builder-kit.test.ts` passes. `scripts/host-builder-index.test.mjs`: 8 pass, 2 red, both caused by other uncommitted work. (1) `host_builder_index_is_fresh` and `--check`: only `differs api.json`, the `stemLexical` doc-comment staleness noted in Tasks 7/8; I did not regenerate it, so this diff stays free of other work. (2) The hosts pack budget: 1,088,474 packed vs a 1,071,693 limit. The tarball's `data/examples` file set equals the committed copies (only Task 8's `cli-manifest.ts` and two examples from other work differ), so the growth comes from the uncommitted a2a/channels/kit sources. Rebaseline at release (plan 252-style) once that work lands.
    - No export moved; no retired name. Tarball contents are unchanged.

- [x] Task 10: Docs drift
  - Acceptance Criteria:
    - Functional:
      - `docs/host.md:147-152` shows a working `createAgent` call (packages and `model`, no `provider`); the two "removed in Prism 1.0" messages (`src/agent-session/create-agent.ts:82,88`) say "removed in Prism ~~0.10~~ 0.13.0" (amended at execution: the release that removed it, cited from `docs/migrate-to-0.13.md` in the Task note) — message text only, the error code is unchanged. Amended at execution: `docs/manifest.md:108` had the same removed `provider` field and is fixed too.
      - `docs/host.md:45` no longer names a Prism Agent TUI.
      - `examples/README.md:40-52` and every example header that says `node examples/x.ts` say `bun examples/x.ts` (`timeout 60 git grep -ln "node examples/" -- examples` is empty afterwards).
      - `apps/prism-agent/README.md:24,25,51` name `@arnilo/prism-extensions/compaction`.
      - `PRODUCT.md:103` lists `anthropic` beside the other providers (`PRODUCT.md:3`'s version line is plan 267). Already true at execution (`PRODUCT.md:109`); no edit.
      - `packages/hosts/host-builder/skills/prism-host-builder/SKILL.md:8` names no fixed Prism version (or reads it from the index); `references/upgrading.md` step 1 says each bundle has its own version line and tells the agent to read versions from `npm view` or `data/api.json`, not to align them.
      - `bun scripts/host-builder-index.mjs` is re-run if the skill text is indexed.
    - Performance: n/a — docs.
    - Code Quality: Two error strings corrected; no logic change.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - `docs/host.md:40-50,140-155`, `src/agent-session/create-agent.ts:75-95`, `CHANGELOG.md` (the `provider` removal entry)
      - `examples/README.md:40-52`, example headers, `apps/prism-agent/README.md:20-55`, `PRODUCT.md:95-110`
      - `packages/hosts/host-builder/skills/prism-host-builder/{SKILL.md,references/upgrading.md}`
    - Options Considered:
      - Leave the "1.0" message and fix only the docs — rejected: the message is what a user sees first.
    - Chosen Approach:
      - Correct each line in place.
    - API Notes and Examples:
      ```ts
      const agent = await createAgent({ model: "mock/echo", packages: [mockProvider()] });
      ```
    - Files to Create/Edit:
      - `docs/host.md`, `docs/manifest.md` (added at execution), `src/agent-session/create-agent.ts`, `examples/README.md`, `examples/*.ts` (headers), `apps/prism-agent/README.md`, `PRODUCT.md` (no edit needed)
      - `packages/hosts/host-builder/skills/prism-host-builder/SKILL.md`, `references/upgrading.md`
      - Tests that assert the old message text (`timeout 60 git grep -n "removed in Prism 1.0"`), updated
    - References:
      - host-builder-app D10
  - Test Cases to Write:
    - `provider_removed_message_names_a_real_release`.
    - `no_example_header_says_node`: a docs test scan.
    - `bun test --timeout=0 src/__tests__/docs.test.ts` green (it executes the `docs/host.md` snippet if it is in the checked list; otherwise this task adds it).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no (message text and docs)
    - Docs pages to create/edit:
      - The pages listed above
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed (docs)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-19):
    - **Removed-field messages.** The three `AgentConfig` removal messages (`store`, `provider`, `providerSource`, `src/agent-session/create-agent.ts:82,88`) now say "removed in Prism 0.13.0". The source is `docs/migrate-to-0.13.md:469-472`, which maps 0.12's `createAgent({ provider: "anthropic", apiKey })` to a listed provider package. The 0.13.0 CHANGELOG section has no entry that names the fields, and `git log -S` puts the message in the October 2026 kernel-rewrite WIP commits, between 0.12.1 and 0.13.0. The error is still a `TypeError` and only the text changed. `provider_removed_message_names_a_real_release` (`src/__tests__/agent-config-validation.test.ts`) pins `was removed in Prism 0.13.0; ` for all three fields. `removed_fields_keep_their_messages` still matches its prefix. No test asserted the old "1.0" text.
    - **`docs/host.md`.** The `createScriptedHostUi` snippet lists `packages: [mockProvider(script)]` instead of the removed `provider` key, following `examples/approval.ts`. The `terminal` paragraph no longer names a TUI: the ACP host and the MCP server answer `unavailable`, and the reference host passes `terminal` to its attached client (`apps/prism-agent/src/host/host-ui.ts:9`), so in `acp` mode it answers `unavailable` too (`packages/hosts/acp/src/host.ts:13`). **Finding:** a scan of every live markdown `ts` block for a `createAgent({…})` that has a top-level `provider`/`providerSource`/`store` key also caught `docs/manifest.md:108`. That line now reads `packages: [...(await loadManifest(trusted)), provider]`, as in `examples/manifest.ts:63`. No docs test executes `docs/host.md` snippets, and adding a snippet runner was out of scope. The scan was a one-off scratch script; the docs test does not carry it.
    - **Examples.** 29 files said `node examples/`: the README run list and 28 headers. Each now says `bun examples/<file>.ts`. `npm run build:core && ` was dropped, since `build:core` is a `tsc` typecheck and Bun runs the source. The two "Node 24 strips types natively" comments (`compaction.ts`, `provider-resolver.ts`) and the README's "Run a demo by hand" intro now say that Bun runs the TypeScript source. `timeout 60 git grep -ln "node examples/" -- examples` is empty. `no_example_header_says_node` (`src/__tests__/docs.test.ts`) scans `examples/README.md` and every `examples/**/*.ts` for `node examples/`. `bun examples/session.ts` runs. The README's existing duplicate run-list lines (`define-package.ts`, `manifest.ts`) are left as they were.
    - **Other pages.** `apps/prism-agent/README.md:24,25,51` name `@arnilo/prism-extensions/compaction`, and no `memory-compaction` remains outside `docs/_evidence`. `PRODUCT.md` already listed `anthropic` (now line 109), so it needed no edit. The host-builder `SKILL.md` says "Prism is a small kernel…", points to `version` in `node_modules/@arnilo/prism/package.json`, and warns about memory of "Prism 0.12 or earlier". In `references/upgrading.md`, step 1 now says that each bundle has its own version line and must not be aligned to one number, and that current versions come from `npm view <name> version` and the surface from `node_modules/@arnilo/prism-hosts/host-builder/data/api.json`. `src/__tests__/host-builder-kit.test.ts` passes.
    - **Index.** `scripts/host-builder-index.mjs` does not index the skill, and the example header edits do not change `examples.json`. `--check` reports only `differs api.json`, the `stemLexical` staleness from other uncommitted work noted in Tasks 7–9. I did not regenerate it.
    - **Checks.** `agent-config-validation.test.ts` and `host-builder-kit.test.ts` pass 25/0. `docs.test.ts` passes 71/0 with 2 red, and neither is from this task. `docs_next_is_promoted` fails on `docs/limits.md`, which carries uncommitted plan narrative from other work, and `docs/host.md`/`docs/manifest.md` have none. `examples_demos_run_to_completion_and_emit_no_secret` stops at the examples `tsc` emit with the same Task 8 class of errors: `preconnect` TS2741 and store-sqlite TS2345. None of them are in an edited line, because the example edits are comments only. Biome `lint` and `format` are clean on the 44 edited code files. Kernel `tsc --noEmit` reports nothing in the edited `src/` files. `scripts/retired-names.test.mjs` is red only on `packages/hosts/channels/README.md:258` and `packages/tools/work/README.md:196`, both from other uncommitted work.
    - CHANGELOG `[Unreleased]` → Fixed. No export moved and no retired name was added.

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-agent test`
- `bun run --filter @arnilo/prism-hosts test`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/packaging.test.ts`
- `bun test scripts/packaging-current.test.mjs scripts/phase19-freeze.test.mjs`
- `bun examples/cli-manifest.ts`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- Owner decision: `approval: "auto"` with no sandbox refuses to start unless `allowUnsandboxedAuto: true`; `sandbox: "docker"` is refused at load because the reference host does not wire the required runner and image.
- The SQLite stores and `runLedgerConfig` do not close their persistence/ledger handles on agent dispose; every reference-host worker leaks one or two handles per open (found, not fixed here).
- The reference `stream-cli` dialect and adapter remain duplicated between `apps/prism-agent` and `examples/adapters` because the reference-host boundary forbids relative imports out of the app.
- `docs/host.md` snippets are corrected but not executed by `docs.test.ts`; only the one-off scan checked them. The provider scaffold registers as `host-openai` to avoid colliding with the kernel's built-in `openai-compatible` id.

## Further Actions

- (Medium, from Task 4) Close `@arnilo/prism-extensions/store-sqlite` persistence and `runLedgerConfig`'s ledger handle on agent dispose; add `prism.onDispose`/lifecycle cleanup and cover it in the store and reference-host tests.
- (Low, from Task 9) Give the reference `stream-cli` dialect and adapter one published home (for example under `@arnilo/prism-hosts/driver-process/testing`) and delete the copies in the reference host and examples; needs an allow-list decision for the reference host.
- (Low, from Task 10) Add an executed-docs-snippet runner covering `docs/host.md` and `docs/manifest.md` so the `createAgent`/`createScriptedHostUi` examples cannot drift unobserved.
- (From Task 9, low) Give the reference `stream-cli` dialect and adapter one published home, for example a reference dialect under `@arnilo/prism-hosts/driver-process/testing`, so `apps/prism-agent` and `examples/adapters` import one copy. Today the reference-host boundary test refuses relative imports out of the app, so the host keeps a near-identical copy of each.
