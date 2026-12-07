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

Cost knobs: Task 3 adds `build.timeoutMs` (default 600,000 ms, replacing the fixed 30 s) for the build gate.

## Tasks

- [ ] Task 1: One command skeleton — drained output, signals, exit lines, verified resumes
  - Acceptance Criteria:
    - Functional:
      - New `apps/prism-agent/src/cli/with-agent.ts` exports `withAgent(args, io, open, body)`: reads the config, opens the agent, creates one `AbortController`, installs SIGINT/SIGTERM listeners for the command's life, runs `body({ agent, config, signal })` which returns an exit code, writes the exit line for every outcome, and disposes the agent and closes the stores in `finally`. `run`, `resume`, `recover`, `acp` and `schedule` use it; their copies of the skeleton (`cli/run.ts:44-75` and siblings) are deleted.
      - **Signals (D3).** The first SIGINT/SIGTERM aborts the controller; `session.stream`/`session.resume` receive its signal, so the run ends `stopped` through the kernel abort path and the ledger records it. The command then disposes the agent and exits 130 (SIGINT) or 143 (SIGTERM) with an exit line. A second signal exits at once with the same code and no further output. `schedule` keeps its own listener semantics (`cli/schedule.ts:20-25`) through the same helper.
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
    - `sigint_aborts_run_disposes_and_exits_130`: a mock run waiting in a tool; SIGINT → ledger status `stopped`, exit line 130, `agent.dispose` called.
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

- [ ] Task 2: The host config is a JSON Schema checked by the kernel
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

- [ ] Task 3: A sandbox for the reference coding worker, and no silent `auto` without one
  - Acceptance Criteria:
    - Functional:
      - The host config gains `sandbox: "none" | "native" | "docker" | "e2b"` (default `"none"`) and, for `docker`/`e2b`, the options `packages/tools/coding/src/config.ts:254` accepts (`image`, the e2b key ref). `createCodingWorker` (`host/coding.ts:43-44`) passes it to `toolsCoding`.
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
      { "approval": "auto", "sandbox": "docker", "sandboxImage": "ghcr.io/acme/dev:1" }
      ```
    - Files to Create/Edit:
      - `apps/prism-agent/src/host/{coding,config-schema}.ts`, `prism-agent.schema.json` (regenerated)
      - The five test and scenario files above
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

- [ ] Task 4: Reference host wiring — the build gate, resume lookup, schedules, ports and handles
  - Acceptance Criteria:
    - Functional:
      - **D5.** The workflow build gate (`host/workflow.ts:22-32`) spawns the command asynchronously with `cwd: config.workspace`, the run's abort signal, `stdio: "ignore"`, and `config.build.timeoutMs` (default 600,000; schema bounds 1,000–3,600,000). Timeout and abort kill the process group. The event loop stays free while it runs.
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
      { "build": { "command": ["bun", "test"], "timeoutMs": 900000 } }
      ```
    - Files to Create/Edit:
      - `apps/prism-agent/src/host/{workflow,schedule,research,external,store,config-schema}.ts`, `src/cli/resume.ts`, `prism-agent.schema.json` (regenerated)
      - `apps/prism-agent/src/__tests__/host-wiring.test.ts`: new
      - `apps/prism-agent/README.md`, `CHANGELOG.md`
    - References:
      - host-builder-app D5, host-builder-app D8, host-builder-app D11, host-builder-app D13 (ports, approval, handles)
  - Test Cases to Write:
    - `build_gate_runs_in_workspace`: started from another cwd, the gate's command records its cwd = workspace. Fails today.
    - `build_gate_over_30s_passes_with_larger_timeout`, `build_gate_is_aborted_with_the_run`.
    - `resume_finds_the_21st_newest_session`. Fails today.
    - `edited_cron_is_applied_on_restart`. Fails today.
    - `research_and_external_get_deps_ui`, `research_honours_config_approval`.
    - `cli_commands_close_store_handles`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `build.timeoutMs`, schedule updates
    - Docs pages to create/edit:
      - `apps/prism-agent/README.md`: build gate, schedules
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Split `runHostEvalSuite`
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

- [ ] Task 6: host-builder checks, lookups and CLI text
  - Acceptance Criteria:
    - Functional:
      - **D7.** The check child (`packages/hosts/host-builder/src/check/child.ts:39-66`) records the time before calling the factory and counts only sessions created or updated after it (or compares the session count before and after when the store has no timestamps; Task note records which). A store with earlier sessions passes; a factory that runs a session still fails with `ERR_PRISM_HOST_BUILDER_CHECK_MODEL_CALL`.
      - **D12.** `version.ts:6-15` and `lookup/docs.ts:74-77` resolve `@arnilo/prism/package.json` with `createRequire(join(root, "package.json"))` (as `child.ts:20` does), so a hoisted workspace member finds the kernel and its docs.
      - **S4.** `check/runner.ts:87-90` redacts the whole output first, then keeps the last 2,000 characters.
      - `indexes.ts:125`: the loader recomputes `contentHash` over the index body and refuses a mismatch with `ERR_PRISM_HOST_BUILDER_INDEX` (the existing index error code; Task note confirms), and checks `prismVersion` on every index, not only `api` (`server.ts:86-87`).
      - `bin/prism-host-builder.ts:18`: the help text says the MCP server runs host code for `prism_check_host`, `prism_inspect_host` and the example runner (not "read-only"); `:100` refuses a `--check-timeout` outside 1–120 seconds with a usage error.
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
      const require = createRequire(join(root, "package.json"));
      const kernelPackageJson = require.resolve("@arnilo/prism/package.json");
      ```
    - Files to Create/Edit:
      - `packages/hosts/host-builder/src/{version,indexes,server}.ts`, `check/{child,runner}.ts`, `lookup/docs.ts`, `bin/prism-host-builder.ts`
      - `packages/hosts/host-builder/src/__tests__/{check,lookup,indexes}.test.ts` (new cases)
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

- [ ] Task 7: Delete the four dead host templates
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

- [ ] Task 8: Replace `examples/cli.ts` with an example that runs a real command and asserts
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

- [ ] Task 9: host-builder example sources are generated at pack time
  - Acceptance Criteria:
    - Functional:
      - `packages/hosts/host-builder/data/examples/` is removed from git and added to `.gitignore`. `data/api.json`, `errors.json` and `examples.json` stay committed (they are reviewed diffs).
      - `scripts/host-builder-index.mjs` gains `--sources-only`, which writes only `data/examples/**` from `examples/`. `packages/hosts/package.json` gains `"prepack": "bun ../../scripts/host-builder-index.mjs --sources-only"` (Bun runs `prepack` when `bun pm pack` packs the package itself, which is how `scripts/release.mjs:525-537` packs), and its `test` script runs the same command before `bun test`, so `readExampleSource` (`indexes.ts:137`) finds the files in the repo.
      - `--check` (run by `release:gate`) compares the committed JSON indexes and no longer the source copies; the packaging test asserts the packed `@arnilo/prism-hosts` tarball holds `host-builder/data/examples/` with byte-equal copies of `examples/` for every indexed path.
      - The stream-cli adapter then exists twice (the reference host's and the example), not three times; the reference host's copy imports the example's dialect if it is identical (Task note: `diff` the two; keep one dialect file).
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
      - `scripts/host-builder-index.mjs`, `packages/hosts/package.json`, `src/__tests__/packaging.test.ts` (or `scripts/packaging-current.test.mjs`; tentative)
      - `apps/prism-agent/src/adapters/stream-cli.ts` (dialect import; tentative)
      - `README.md`, `packages/hosts/host-builder/README.md`, `CHANGELOG.md`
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

- [ ] Task 10: Docs drift
  - Acceptance Criteria:
    - Functional:
      - `docs/host.md:147-152` shows a working `createAgent` call (packages and `model`, no `provider`); the two "removed in Prism 1.0" messages (`src/agent-session/create-agent.ts:82,88`) say "removed in Prism 0.10" (or the release that removed it; Task note cites the CHANGELOG entry) — message text only, the error code is unchanged.
      - `docs/host.md:45` no longer names a Prism Agent TUI.
      - `examples/README.md:40-52` and every example header that says `node examples/x.ts` say `bun examples/x.ts` (`timeout 60 git grep -ln "node examples/" -- examples` is empty afterwards).
      - `apps/prism-agent/README.md:24,25,51` name `@arnilo/prism-extensions/compaction`.
      - `PRODUCT.md:103` lists `anthropic` beside the other providers (`PRODUCT.md:3`'s version line is plan 267).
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
      - `docs/host.md`, `src/agent-session/create-agent.ts`, `examples/README.md`, `examples/*.ts` (headers), `apps/prism-agent/README.md`, `PRODUCT.md`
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

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
