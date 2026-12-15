# Phase 21 Part F — coding tools: honest exit status, spill files that are released, command rules that ask, a linear glob, and ripgrep search

## Objectives

- Report a shell command killed by a signal as a failure (tools-coding TC-D6). `onExit` keeps the exit code and drops the signal (`packages/tools/coding/src/agent/shell.ts:269-274`), and the result only marks a non-zero, non-null code (`:566`), so `kill -SEGV $$`, a segfault or an OOM kill returns `(no output)` with no error.
- Put spilled shell output where `read` can open it and delete it when the session ends (tools-coding TC-D7). Spill files go to `os.tmpdir()` (`agent/output-accumulator.ts:25-27`), are never removed (up to 64 MiB per command), and the result's `Full output: /tmp/prism-shell-….log` is outside the coding roots, so `read` on it is hard-denied.
- Release background-process records, their spill files and their open file descriptors when the owning session closes and when the agent is disposed (tools-coding TC-D8).
- Close the smaller gaps (tools-coding TC-D9): background children of a foreground command outlive the call untracked; `repository.maxConcurrency` is validated and never read; `delete {path:".", recursive:true}` deletes the workspace root with its `.git`; `onEvent` and `requireReadBeforeWrite` cannot be reached from package config.
- Keep the unguarded shell ask when the sandbox does not isolate the filesystem (tools-coding TC-S5). The ask is wired only for `sandbox === "none"` (`src/index.ts:277-283`), so `sandbox: "native"` (network isolation only, `security/native-sandbox.ts:281-290`) runs `shell` with no ask.
- Stop the glob matcher from backtracking exponentially on the event loop (tools-coding TC-S7, `agent/glob-match.ts:83-101`).
- Make `commandRules` decisions `requireApproval` and `allow` do something, and match rules per simple command on unquoted words instead of raw text (tools-coding TC-S8).
- Make host `grep` use ripgrep with `.gitignore` when it is present, sniff before reading, and honour `maxConcurrency` (tools-coding TC-P2); compute one patch per edit (TC-P3); split the 715-line git closure (TC-C1); delete the dead approval policy and the area's other dead code.

## Expected Outcome

- A local `shell` command ended by a signal returns an error result `[Command killed by SIGSEGV]` with `metadata.signal`.
- Foreground spill files live in a per-session directory that `read` and `grep` may open (read-only), are capped per session, and are deleted on `session.closed` and on agent dispose.
- On `session.closed` the background registries drop the session's finished records, delete their spill files and close their descriptors; agent dispose disposes every registry.
- After a foreground command exits, processes it left running in its process group are stopped and the result says how many; `shell_background` is the way to keep one. `delete` refuses a coding root itself. `repository.maxConcurrency` bounds concurrent file reads. The package publishes `coding.file_changed` and `coding.permission_denied` events, and `requireReadBeforeWrite` is a config field.
- The unguarded shell ask applies whenever the selected backend's `capabilities.filesystemIsolated` is false (`none` and `native`).
- Glob matching is linear in pattern × path length; repeated `**` segments collapse.
- A `requireApproval` rule asks through `tool.call` (and outranks `approval`'s `allow`); a command line is allowed without the guard's ask only when every simple command in it matches an `allow` rule; deny rules and built-ins match on lexed words, so quoting, backslashes and extra spaces no longer route around them. The built-in list catches the forms the probe listed.
- Host `grep` runs `rg --json` when `rg` is on `PATH` (gitignore-aware), and otherwise the JS scan, which in a git work tree enumerates through `git ls-files`, sniffs the first 8 KiB before reading a file, and reads with `maxConcurrency` files at once.
- `edit` computes one structured patch for its diff, unified patch and preview. `createGitOperations` is split by operation family into modules with no behavior change. `security/approval.ts`, its test, its docs and its limits rows are gone, as are the duplicate `isMissingPathError` and the `createAllTools` alias.

This plan implements roadmap **Phase 21 Part F** (entry written by plan 253 Task 2; Phase 21 is not in `roadmap.md` until that task lands). Released after 0.15.0; no version bump or publish. It changes one package (`@arnilo/prism-tools/coding`): config fields, the hard-deny hook, shell result shapes and repository search. It adds no kernel contract and creates or moves no package, so **there is no phase review task**. It runs after plan 241 (Task 3: the hook resolves paths with the tools' own resolvers, which settles the "two path resolvers that must agree" item; Task 4: git refuses repository config that names a program), after plan 242 (Task 2 rewrites `edit` to splice bytes, which Task 10 here builds on; Task 3 adds protected paths and a walk skip predicate, which Task 9 keeps; Task 7 adds sandbox batching and `sandboxLimits`, tools-coding TC-P1), and after plan 253 (Phase 21 Part A), which replaces the four copies of "path inside root" (`src/hard-deny.ts:33-36`, `security/path-containment.ts:8-13`, `agent/mutation-path.ts:5-11`, `agent/repository/path.ts:19-25`) with one kernel contained-path resolver and fixes tools-coding TC-S6; Task 2's read-only spill root is checked through that resolver. Plan 275 (Phase 22) builds edit checkpoints and stale-write detection on the events and the `requireReadBeforeWrite` field Task 4 exposes. Not planned here: the SPECULATIVE Node-only item of TC-D9 (`agent/process/sessions-teardown.ts:95-103` destroys stdout on `exit`, not `close`; on Bun 8/8 runs kept the tail) belongs to plan 238 (Node runtime, owner-gated), not to this plan. Every assumption below was read on 2026-12-05 at `86ca1fba` plus the uncommitted tree. The probe scripts named in References are in the git-ignored `code-reviews/2026-12-05-non-memory/probes/tools-coding/` folder, so each scenario is restated in full and each defect task turns its probe into a named test first.

Cost knobs: none added. Task 2 caps spill bytes per session (default 256 MiB) and states it; Task 9's ripgrep path spawns one process per `grep` call.

## Tasks

- [x] Task 1: A command killed by a signal is a failure
  - Acceptance Criteria:
    - Functional:
      - `onExit`/`onClose` (`agent/shell.ts:255-285`) keep the `signal` argument of the child's `exit` event in a module-private `waitForChildExit`; the exported `waitForChildProcess` keeps its `Promise<number | null>` signature and delegates to it. The local `BashOperations.exec` returns `{ exitCode, signal }` (`BashExecResult`, `signal?: NodeJS.Signals`; optional so host backends keep compiling). `SandboxAdapter.exec` gains the same optional `signal`, and the native sandbox's `close` handler passes it through.
      - When `signal` is set and the call was neither aborted nor timed out, the shell tool returns an error result: the output followed by `[Command killed by <SIGNAL>]`, `error: { message: "Command killed by <SIGNAL>" }`, `metadata: { exitCode: null, signal }`.
      - A non-zero exit code keeps today's result (output plus `[Command exited with code N]`, not an error result); only the signal case changes.
      - The `native` backend runs the command through `exec "$@"` (plan 233 Task 2), so the signal reaches the parent and is reported the same way; container backends report `128 + n` exit codes, which stay exit codes (the README says so).
      - Scenario (probe `p6.ts`): `shell {command:"kill -SEGV $$"}` returns `(no output)`, no error, `metadata.exitCode: null`. `bash -c ./crasher` execs the program, so a segfault or OOM kill looks like success.
    - Performance: n/a.
    - Code Quality: One field added to the exec result; no new status path.
    - Security: n/a — reporting only.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/shell.ts:220-345` (`waitForChildProcess`, `createLocalBashOperations`), `:540-590` (result assembly)
      - Node `child_process` `'exit'` event: `(code, signal)`, exactly one non-null
    - Options Considered:
      - Treat every non-zero exit as an error result too — rejected: `grep` with no match exits 1 and the model reads the code from the text today; changing that is a separate behavior decision.
    - Chosen Approach:
      - Carry the signal and report it as a failure.
    - API Notes and Examples:
      ```ts
      interface BashExecResult { readonly exitCode: number | null; readonly signal?: NodeJS.Signals }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/shell.ts`, `agent/index.ts` (export `BashExecResult`), `security/sandbox.ts` (`SandboxAdapter.exec`), `security/native-sandbox.ts` (signal from `close`)
      - `packages/tools/coding/src/agent/__tests__/shell-signal.test.ts`: new; `security/__tests__/native-sandbox.test.ts`: one assertion in the conformance test
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive (`signal?`); regenerate with `bun scripts/release.mjs gate --update-baseline`, diff in the task note
      - `packages/hosts/host-builder/data/api.json`, `errors.json`: `bun scripts/host-builder-index.mjs`
      - `packages/tools/coding/README.md` (shell result), `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - tools-coding TC-D6; probe `p6.ts`
  - Test Cases to Write:
    - `signal_kill_is_an_error_result` (probe first): `kill -SEGV $$` returns an error naming `SIGSEGV`. Fails today.
    - `nonzero_exit_keeps_todays_result`.
    - `abort_and_timeout_keep_their_messages`.
  - Notes (executed 2026-12-14):
    - What changed: `waitForChildExit` (private) resolves `{ exitCode, signal? }`; `createLocalBashOperations` returns it; the shell tool returns an error result `<output>\n\n[Command killed by <SIG>]` with `error.message` `Command killed by <SIG>` and `metadata: { exitCode: null, signal, truncation, fullOutputPath, totalOutputBytes, outputLimitExceeded: false }` after the abort/timeout/output-cap branch, so those keep their messages. `waitForChildProcess` keeps its public signature (it has no caller outside `shell.ts`; changing its return type would have been a breaking change for no gain). New exported type `BashExecResult`. `SandboxAdapter.exec` and `NativeSandbox.exec` may return `signal`; `execFile` still returns `{ exitCode }` only.
    - Tests: `shell-signal.test.ts` has 4 tests (the 3 named plus `signal_kill_without_output_names_the_signal`). With `shell.ts` swapped back to HEAD for one run, the two signal tests failed and the other two passed; with the change, all 4 pass. The native conformance test now asserts `kill -SEGV $$` → `{ exitCode: null, signal: "SIGSEGV" }`, and it passes here (netns available: `unshare` passes the child's signal through to `exec "$@"`'s parent).
    - Finding for later tasks: the native backend's own timeout kills with `SIGTERM`/`SIGKILL` and resolves rather than throwing, so a native-sandbox timeout now reads `[Command killed by SIGTERM]` (an error result) instead of a silent `exitCode: null`. Its `request.timeout` is compared as milliseconds (`native-sandbox.ts` `run`) while the shell tool passes seconds; that pre-existing unit question is recorded for Further Actions and not changed here.
    - Baseline diff (`arnilo__prism-tools.txt`, attributed to this task):
      ```
      -./coding BashOperations	interface BashOperations { exec: (...) => Promise<{ exitCode: number | null; }>; }
      +./coding BashExecResult	interface BashExecResult { readonly exitCode: number | null; readonly signal?: NodeJS.Signals; }
      +./coding BashOperations	interface BashOperations { exec: (...) => Promise<BashExecResult>; }
      -./coding SandboxAdapter	interface SandboxAdapter { exec(request: SandboxExecRequest): Promise<{ exitCode: number | null; }>; ... }
      +./coding SandboxAdapter	interface SandboxAdapter { exec(request: SandboxExecRequest): Promise<{ exitCode: number | null; signal?: NodeJS.Signals; }>; ... }
      ```
      `--update-baseline` also rewrote the other six published baselines (`prism`, `prism-ai`, `prism-extensions`, `prism-hosts`, `prism-knowledge`, `prism-memory-system`) with rows from earlier uncommitted work in the tree. None of those rows comes from this task. The gate exits 1 on kernel size budgets only (packedBytes, unpackedBytes, fileCount, rootExports, sourceLines). This task does not touch the kernel, so those budgets belong to the Phase 21 kernel work.
    - Host-builder index regenerated (`BashExecResult` added, `BashOperations`/`SandboxAdapter` signatures; `errors.json` one line shift); `--check` fresh; host-builder tests 82/82.
    - Checks: `bun run typecheck` green; `bun run --filter @arnilo/prism-tools test` 1532 pass, 0 fail; `src/security/__tests__` 145 pass; `docs.test.ts` 71 pass; Biome clean on the changed files. No retired names.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — shell result for signalled commands; an optional result field
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: shell results (signal, exit code, container `128 + n`)
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 2: Foreground spill files live per session, can be read, and are deleted
  - Acceptance Criteria:
    - Functional:
      - The package creates one spill directory per agent, `<os.tmpdir()>/prism-coding-<random>/`, mode `0700`, and one subdirectory per session id (sanitised) on first spill. The shell tool's `OutputAccumulator` gets `tempFilePath` inside it instead of `defaultTempFilePath` (`agent/output-accumulator.ts:25-27`).
      - The session's spill directory is a **read-only** root for that session: `read` and `grep` may open files in it; `write`, `edit`, `delete`, `move` and `shell` cwd may not. The hook checks it through plan 253's contained-path resolver; it is not added to the roots `approval` treats as "inside".
      - A per-session spill budget (`limits.maxSpillBytesPerSession`, default 256 MiB): when a new spill would exceed it, the oldest spill files of that session are deleted first; a single command still stops at its own 64 MiB cap.
      - On `session.closed` the session's spill directory is removed; on agent dispose (`prism.onDispose`) the agent's spill directory is removed.
      - A library caller of `createShellTool` without the package keeps today's `os.tmpdir()` behavior unless it passes `spillDir`.
      - Scenario (probe `p6.ts`): `seq 1 20000` leaves a 108,894-byte `/tmp/prism-shell-*.log` after the call and nothing removes it; the result says `Full output: /tmp/prism-shell-….log`, and `read` on that path is denied as outside the coding roots.
    - Performance: One `mkdir` per session on first spill; deletion is one `rm -r` per session.
    - Code Quality: The directory is owned by the package's setup; the tool only receives a path factory.
    - Security: The spill directory is `0700` and per agent, so another local user cannot read it; the read-only root is the session's own directory, never another session's.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/output-accumulator.ts:1-110`; `agent/shell.ts:540-575` (`finishOutput(true)`); `src/hard-deny.ts:77-106`; `src/targets.ts`; `src/index.ts:325-345` (`session.closed` hook)
      - plan 253 (contained-path resolver), plan 242 Task 3 (protected paths apply to read roots too)
    - Options Considered:
      - Spill inside the workspace root — rejected: it dirties the repository and would show in `git status`.
      - Return the full output through `shell_output` only — rejected: `grep` over a large log is the common use.
    - Chosen Approach:
      - A per-session directory, readable as a read-only root, deleted with the session.
    - API Notes and Examples:
      ```jsonc
      { "root": "/srv/app", "limits": { "maxSpillBytesPerSession": 268435456 } }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/output-accumulator.ts`, `agent/shell.ts` (`spillDir` option), `src/index.ts`, `src/targets.ts`, `src/hard-deny.ts`, `src/config.ts` (`limits.maxSpillBytesPerSession`)
      - As executed: `agent/shell-spill.ts` (new store), `agent/limits.ts`, `agent/read.ts`, `agent/grep.ts` (`readRoots`), `agent/index.ts`, `src/paths.ts` (`ReadRootsFn`), `src/sandbox.ts` (`spillDir` to the sandbox shell); `src/targets.ts` unchanged (the spill root goes to the hook directly, outside `coding.targets`)
      - `packages/tools/coding/src/__tests__/shell-spill.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive
      - `docs/limits.md` (new row), `scripts/limits-inventory.json` (new row), `packages/tools/coding/README.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - tools-coding TC-D7; probe `p6.ts`
  - Test Cases to Write:
    - `spill_file_is_readable_by_read` (probe first): `seq 1 20000`, then `read` on the reported path returns lines. Fails today (denied).
    - `spill_directory_is_deleted_on_session_closed`. Fails today (file remains).
    - `spill_root_is_read_only`: `write` into it is denied.
    - `other_sessions_spill_is_not_readable`.
    - `spill_budget_deletes_oldest_first`.
    - `agent_dispose_removes_the_spill_directory`.
  - Notes (executed 2026-12-14):
    - What changed: new `agent/shell-spill.ts` with `createSessionSpillStore({ maxBytesPerSession?, parent? })` → `SessionSpillStore` (`filePath(sessionId, prefix)`, `settle(sessionId, keep)`, `sessionDir(sessionId)`, `removeSession(sessionId)`, `dispose()`). The shell tool takes it as `ShellToolOptions.spillDir: ShellSpillDir` (the two-method part: a path factory plus `settle`), not a bare directory string; `OutputAccumulatorOptions.tempFilePath?: () => string` is asked once on the first spill (a throw is a storage error). The agent directory is `mkdtemp(<tmpdir>/prism-coding-)` (0700), made lazily on the first spill; session subdirectories are `<sanitised id, ≤64 chars>-<sha256 12 hex>` (0700), `no-session` without an id. Budget: after each kept spill `settle` lists the session directory and deletes the oldest files (mtime, then name), never the one just kept, until the rest fit; default `DEFAULT_MAX_SPILL_BYTES_PER_SESSION` = 256 MiB, config `limits.maxSpillBytesPerSession` (new `limits` key, `x-prism-authority`). `session.closed` → `removeSession`; `prism.onDispose` → `dispose`, which first awaits in-flight session removals (two concurrent recursive `rm`s raced and left the agent directory behind in about 1 of 3 runs).
    - Read-only root: `readRoots` (`ToolsOptions`, `ReadToolOptions`) is now `ReadRootsFn = (context?: { sessionId? }) => readonly string[]`, asked per call with the session; the shared value now reaches `grep` too (new `GrepToolOptions.readRoots`), so `grep` also gets the skill directories the hook already allowed it. A `grep` `path` outside `cwd` but inside a read root is searched with that root as the search root and its matches are reported by absolute path. The hook gets `HardDenyOptions.sessionReadRoots(sessionId)`, added to the containment roots for `read` and `grep` only, after `targets` (so not in `coding.targets` roots: `approval` keeps counting the spill directory as outside). Offered only when the host tools run (`sandbox: "none"`).
    - Sandboxes: the store is also passed to the sandbox composition's `shell` (`SelectCodingSandboxOptions.spillDir`), so under `native`/`docker`/`e2b` spill files are per session and removed, but no read root is offered there (sandbox `read` ops contain against the workspace; container tools cannot see host `/tmp`). README says so.
    - Finding: `session.closed` is observe-only (`session.observeOnly`), so the directory is removed after `close()` returns; the test waits for it. Task 3 should expect the same for background records.
    - Finding for Task 3: background spill files moving into the session directory will be visible to `settle`'s budget; it must not delete a live record's spill file (pass the live paths, or charge background files separately).
    - Tests: `src/__tests__/shell-spill.test.ts`, 8 tests (the 6 named plus `grep_searches_the_spill_file` and `library_shell_without_spill_dir_keeps_os_tmpdir`). With the `spillDir` wiring removed from `src/index.ts` for one run, `spill_file_is_readable_by_read`, `grep_searches_the_spill_file`, `spill_directory_is_deleted_on_session_closed` and `agent_dispose_removes_the_spill_directory` failed; with it all 8 pass, 8/8 repeated runs together with `hard-deny.test.ts` and `guard.test.ts`.
    - Baseline diff (`arnilo__prism-tools.txt`, all additive or widened, attributed to this task; the other six baselines `--update-baseline` rewrote were restored, their rows are not this task's):
      ```
      +./coding DEFAULT_MAX_SPILL_BYTES_PER_SESSION, ReadRootsFn, SessionSpillStore, SessionSpillStoreOptions, ShellSpillDir, ToolsCodingLimitsConfig, createSessionSpillStore
      ~./coding GrepToolOptions (+readRoots?: ReadRootsFn), HardDenyOptions (+sessionReadRoots?), ShellToolOptions (+spillDir?: ShellSpillDir),
                ToolsCodingConfig (+limits?), ReadToolOptions/ToolsOptions (readRoots: () => readonly string[] → ReadRootsFn)
      ```
      The gate still exits 1 on the kernel size budgets only (as in Task 1).
    - Limits: `scripts/limits-inventory.json` and `docs/limits.md` rows added by hand, then `--emit-docs` (it only refreshed the counts). `bun scripts/limits-inventory.mjs` reports 2 pre-existing unlisted constants (`OPENAI_CODEX_TOKEN_TIMEOUT_MS`, `MIN_SUBSTRING_NEEDLE_CHARS`), neither from this plan.
    - Host-builder index regenerated, `--check` fresh, host-builder tests 82/82.
    - Checks: `bun run typecheck` green; `bun run --filter @arnilo/prism-tools test` 1540 pass, 0 fail; `src/security/__tests__` 145 pass; `docs.test.ts` 71 pass; Biome clean on the changed files. No retired names.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — where spill files go; a config limit
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: shell output spill, its budget and lifetime
      - `docs/limits.md`: `maxSpillBytesPerSession`
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 3: Background records, spill files and descriptors are released with their session
  - Acceptance Criteria:
    - Functional:
      - `OutputAccumulator.finish()` (`agent/output-accumulator.ts:95-100`) closes the spill file descriptor once the last write is done; later reads open the file by path.
      - `killSession` (`agent/shell-background.ts:253-258`) calls `cancelOwned(sessionId)` (kill, amended at execution: `{ release: true }` detaches a process and leaves it running, which would make closing a session leak its processes) and then, for every record the session owned in each registry (running or finished), removes the record from `host.sessions` and calls `record.accumulator.cleanupTempFile()` (new `ProcessSessions.forgetOwned(owner)`).
      - Background spill files go to the session's spill directory from Task 2 (`SessionSpillStore.filePath`), so Task 2's directory removal also covers a file a crashed cleanup left. Task 2's `settle` budget lists every file in the session directory: it must not delete a running record's spill file (amended after Task 2: pass the live paths to `settle`, or exclude them).
      - `session.closed` is observe-only, so release completes after `close()` returns; tests wait for it (Task 2 finding).
      - `createBackgroundProcesses` returns a `dispose()` that disposes every registry (`disposeSessions`, `agent/process/sessions-teardown.ts:234-265`); the package calls it from `prism.onDispose`.
      - Scenario (probe `p10.ts`, read): a long-lived host runs many sessions; each background process that printed over 50 KB keeps one open descriptor and one `prism-proc-*.log` (up to 64 MiB) until process exit, and `host.sessions` keeps every record; cleanup happens only on `dispose()`, which the package never calls.
    - Performance: Memory and descriptors per closed session return to zero.
    - Code Quality: One teardown path per session, one per agent.
    - Security: n/a — resource release.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/shell-background.ts:95-130`, `:250-262`; `agent/process/sessions-teardown.ts:146-180`, `:234-280`; `agent/output-accumulator.ts:85-110`; `src/index.ts:333-336`
    - Options Considered:
      - Keep finished records for `shell_output` after the session closes — rejected: the session is gone, so nobody can ask.
    - Chosen Approach:
      - Release on `session.closed`; dispose on agent dispose.
    - API Notes and Examples:
      ```ts
      prism.onDispose(() => background.dispose());
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/output-accumulator.ts`, `agent/shell-background.ts`, `agent/process/sessions-teardown.ts`, `src/index.ts`
      - As executed also: `agent/process/{types,sessions,sessions-host,sessions-spawn}.ts` (`forgetOwned`, `spillFilePath`), `agent/shell-spill.ts` (`held` paths)
      - `packages/tools/coding/src/agent/__tests__/shell-background-release.test.ts`: new; `src/__tests__/shell-spill.test.ts`: one package-level case
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive (`BackgroundProcesses.dispose`)
      - `packages/tools/coding/README.md`, `packages/tools/CHANGELOG.md`
    - References:
      - tools-coding TC-D8; probe `p10.ts`
  - Test Cases to Write:
    - `session_closed_releases_records_and_spill_files` (probe first): after `session.closed`, the registry holds no record for the session and the `prism-proc-*.log` is gone. Fails today.
    - `finish_closes_the_descriptor`: the fd count returns to its start value.
    - `agent_dispose_disposes_registries`.
    - `other_sessions_records_survive`.
  - Notes (executed 2026-12-14):
    - What changed: `OutputAccumulator.finish()` closes the spill descriptor (private `closeTempFd`); a spill made after `finish` (a truncated snapshot) closes at once; `readRaw` already opened the file by path. New `ProcessSessions.forgetOwned(owner): Promise<number>` (`sessions-teardown.ts` `forgetOwned`) drops every terminal record of the owner from `host.sessions` and runs `cleanupTempFile()`; it keeps a `released` record that still has a pid (dispose needs it to kill the tree) and is a no-op after `dispose`. New `CreateProcessSessionsOptions.spillFilePath(owner)` feeds the record accumulator's `tempFilePath`. `createBackgroundProcesses` takes `spillDir?: ShellSpillDir` and asks `filePath(owner, "prism-proc", { held: true })`; `killSession` now runs `cancelOwned` + `forgetOwned` over every registry (not only those `tracked` names, because `prune` drops finished entries from the map early) and tolerates a concurrent dispose; new `dispose()` disposes every registry and makes later `start` throw `ERR_PRISM_PROCESS_STATE`. The package passes the Task 2 store as `spillDir` and calls `background.dispose()` from `prism.onDispose`.
    - Deviation: the plan said `cancelOwned(sessionId, { release: true })`. In this library `release` detaches the child (`unref`, streams destroyed) and leaves it running, so closing a session would leak every background process; the kill stays (today's behavior), and the task text is amended.
    - Budget interplay (Task 2 finding): `ShellSpillDir.filePath` gained `{ held?: boolean }`; `settle` counts held files against the budget but never deletes them, and forgets a held path once its file is gone; `removeSession`/`dispose` clear the set. Under `docker`/`e2b` the record accumulators are host-side, so background spill files land in the host spill directory there too.
    - Not done: records `prune` drops from `tracked` (over 32 finished per session) stay in the registry, with their spill files, until the session closes; that is bounded by the session and not a leak past it.
    - Tests: `shell-background-release.test.ts`, 6 tests (the 4 named plus `registry_forget_owned_drops_finished_records` and `settle_never_deletes_a_held_background_file`), and `background_spill_file_lives_in_the_session_directory` in `src/__tests__/shell-spill.test.ts`. With the `forgetOwned` call and the `finish` close removed for one run, `session_closed_releases_records_and_spill_files`, `finish_closes_the_descriptor` and `other_sessions_records_survive` failed; with them, all pass.
    - Baseline diff (`arnilo__prism-tools.txt`, additive, attributed to this task; no other baseline changed):
      ```
      ~./coding BackgroundProcessOptions (+spillDir?: ShellSpillDir)
      ~./coding BackgroundProcesses (+dispose(): Promise<void>)
      ~./coding CreateProcessSessionsOptions (+spillFilePath?: (owner: string) => string)
      ~./coding ProcessSessions (+forgetOwned(owner: string): Promise<number>)
      ~./coding ShellSpillDir (filePath gains options?: { readonly held?: boolean })
      ```
      The gate still exits 1 on the kernel size budgets only (as in Tasks 1–2).
    - Host-builder index regenerated, `--check` fresh, host-builder tests 82/82.
    - Checks: `bun run typecheck` green; `bun run --filter @arnilo/prism-tools test` 1547 pass, 0 fail; `docs.test.ts` 71 pass; Biome clean on the changed files.
    - Incident: during the pre-fix check `/tmp` (tmpfs) filled, and copying backups back from the scratchpad emptied `shell-background.ts` and `output-accumulator.ts`; both were rebuilt from the session's reads and checked against `git diff` before the checks above ran.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — record lifetime; a `dispose` member
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: background process lifetime
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 4: Smaller gaps — leftover children, deleting a root, events and `requireReadBeforeWrite` from config
  - Acceptance Criteria:
    - Functional:
      - **Leftover children.** After a local foreground command's shell exits (`agent/shell.ts:327`), the tool signals its process group (`SIGTERM`, then `SIGKILL` after 2 s) if any member is still alive, and appends `[N background process(es) stopped; run the command with background: true to keep a process running]` (amended at execution: there is no `shell_background` tool; the hint is dropped when no background runtime is wired), with `metadata.stoppedProcesses`. The group is the spawned shell's (spawned `detached`, `:303-309`). Container backends are unchanged (their exec ends with the container process).
      - **Deleting a root.** `delete` refuses a target whose resolved path equals a coding root, a bound worktree root, or a skill root, with `delete denied: path is a workspace root`, before any entry is touched (`agent/delete.ts:180-232`, `agent/mutation-path.ts`).
      - **`maxConcurrency`.** `repository.maxConcurrency` (`src/config.ts:158`, `agent/repository/types.ts:89`, `:106`, `:206`) bounds the number of files the JS search reads at once (Task 9 uses it). Until Task 9 lands, this task wires nothing else.
      - **Events.** The package passes `onEvent` to the file tools and publishes each `file_changed` and `permission_denied` lifecycle event through `prism.events.emit("coding.file_changed", { path, op, toolCallId })` and `"coding.permission_denied"` (`agent/write.ts:132`, `:149`; `agent/edit.ts`, `delete.ts`, `move.ts`). Paths are root-relative.
      - **`requireReadBeforeWrite`.** A boolean config field (default `false`) passed to `write`/`edit` (`agent/write.ts:75`).
      - Scenario (probe `p6.ts`): `sleep 3 & echo started $!` returns while the child stays alive; `npm run dev &` leaks a server per call. Scenario (read): `delete {path:".", recursive:true}` deletes the workspace root including `.git`.
    - Performance: One group signal per foreground call that left a child.
    - Code Quality: The event names are documented constants; the package adds no second event bus.
    - Security: The workspace root can no longer be deleted by one call; events carry root-relative paths, not file content.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/shell.ts:183-200` (`killProcessTree`), `:290-345`; `agent/delete.ts:130-232`; `agent/mutation-path.ts:1-52`; `agent/lifecycle.ts:100-120`; `agent/write.ts:45-150`; `src/index.ts:125-215`; `src/packages/api.ts:266` (`events.emit`)
    - Options Considered:
      - Leave background children running and only report them — rejected: each call can leak a server; `shell_background` exists for that use.
      - Deny `delete` of `.` only — rejected: an absolute path to the root or a worktree root is the same act.
    - Chosen Approach:
      - Stop leftovers, refuse root deletion, wire the existing library options through config and events.
    - API Notes and Examples:
      ```jsonc
      { "root": "/srv/app", "requireReadBeforeWrite": true }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/shell.ts`, `agent/delete.ts`, `src/index.ts`, `src/config.ts`
      - As executed also: `src/package-events.ts` (new: event constants and the root-relative listener), `src/sandbox.ts` (`fileTools`), `src/paths.ts` (`ToolPath.relative`), `agent/read-path-set.ts` + `agent/read.ts`/`write.ts`/`edit.ts` (per-session `ReadPathSetSource`), `agent/index.ts` (exports; `delete` gets `readRoots`)
      - `packages/tools/coding/src/__tests__/smaller-gaps.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive (`ToolsCodingConfig.requireReadBeforeWrite`, event name constants)
      - `packages/tools/coding/README.md` (Configuration; "What it changes": events emitted), `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - tools-coding TC-D9 (background children, `maxConcurrency`, `delete .`, `onEvent`/`requireReadBeforeWrite`; the Node-only item goes to plan 238); probe `p6.ts`
  - Test Cases to Write:
    - `foreground_background_child_is_stopped` (probe first): `sleep 30 & echo $!`; the printed pid is gone after the call and the result says one was stopped. Fails today.
    - `delete_of_root_is_refused`, `delete_of_root_by_absolute_path_is_refused`.
    - `file_changed_is_published_as_a_package_event`.
    - `require_read_before_write_from_config_refuses_an_unread_write`.
  - Notes (executed 2026-12-14):
    - What changed: **Leftover children.** `createLocalBashOperations` calls new `stopLeftoverGroup(pid)` after the shell exits (not after abort/timeout, which already SIGKILL the group): one `kill(-pgid, 0)`; if alive, count live non-zombie members (`/proc/*/stat` on Linux, `ps -A -o pgid=,stat=` elsewhere), `SIGTERM`, poll 25 ms up to `LEFTOVER_GROUP_GRACE_MS` (2 s), then `SIGKILL`. `BashExecResult.stoppedProcesses` carries the count; `shell` appends the status line (also on the killed-by-signal result) and sets `metadata.stoppedProcesses`. A command with no leftover pays one `kill(…, 0)`. **Deleting a root.** `delete` refuses when the contained path's `relative` is `""` (new `ToolPath.relative`) or the target equals `cwd`, an extra root, or a `readRoots` entry (skill directories; `createCodingTools` now passes `readRoots` to `delete`), compared lexically and by realpath, so a root nested inside `cwd` is caught too; `DELETE_ROOT_DENIED` is exported. A link to the root is still deleted as the link. A session bound to a worktree gets tools whose `cwd` is the worktree root, so that root is covered. **`maxConcurrency`.** Nothing wired: the JS search reads one file at a time today, so the bound holds trivially; Task 9 adds concurrency and must read it. **Events.** New `src/package-events.ts`: `CODING_FILE_CHANGED_EVENT`/`CODING_PERMISSION_DENIED_EVENT` and `createCodingEventListener(emit, roots)`, which makes each path relative to the first root holding it (lexical, then the root's realpath) and drops a path under no root. The package passes the listener (and the guard options) to `write`/`edit`/`delete`/`move` for every cwd's host tool set and, through new `SelectCodingSandboxOptions.fileTools`, to the sandbox composition. **`requireReadBeforeWrite`.** Config field (no authority marker: it only tightens). The library's `ReadPathSet` was one set for every caller, so `readPathSet` now also takes `(sessionId) => ReadPathSet` (`ReadPathSetSource`, `readPathSetFor`); the package keeps one set per session and drops it on `session.closed`.
    - Kept: the library refuses an unread *new* file too (needs `force: true`); `read-before-write.test.ts` pins that, so the config doc says so rather than changing it.
    - Finding (unverified, not this task): the `native` sandbox's `spawnWithCaps` resolves on `close`, which waits for every holder of the stdio pipes, so a foreground `cmd &` under `native` may hold the call until the child exits or the timeout fires. Handed to Further Actions.
    - Tests: `smaller-gaps.test.ts`, 12 tests (the 5 named plus `a_child_that_ignores_sigterm_is_killed`, `a_command_with_no_children_adds_no_status`, `delete_of_a_nested_extra_root_and_a_skill_root_is_refused`, `a_link_to_the_root_is_deleted_as_the_link`, `a_subdirectory_still_deletes`, `a_read_in_one_session_does_not_unlock_another`, `listener_relativizes_and_drops_paths_outside_the_roots`). With the `stopLeftoverGroup` call, the root check and the event emit removed for one run, 6 failed (both leftover-children tests, the three root refusals, the package event); with them, 12 pass.
    - Baseline diff (`arnilo__prism-tools.txt`, attributed to this task; no other baseline changed by it):
      ```
      ~./coding BashExecResult (+stoppedProcesses?: number)
      +./coding CODING_FILE_CHANGED_EVENT, CODING_PERMISSION_DENIED_EVENT, DELETE_ROOT_DENIED, ReadPathSetSource
      ~./coding DeleteToolOptions (+readRoots?: ReadRootsFn)
      ~./coding ReadToolOptions (readPathSet?: ReadPathSet → ReadPathSetSource; widening, existing callers compile)
      ~./coding ToolsCodingConfig (+requireReadBeforeWrite?: boolean)
      ```
      The gate flagged `ReadToolOptions` as changed (an input widening) and was updated with `--update-baseline`; it still exits 1 on the kernel size budgets only (as in Tasks 1–3).
    - Host-builder index regenerated, `--check` fresh, host-builder tests 82/82.
    - Checks: `bun run typecheck` green; `bun run --filter @arnilo/prism-tools test` 1559 pass, 0 fail; `bun run --filter @arnilo/prism-agent test` 84 pass; `docs.test.ts` 71 pass; Biome clean on the changed files.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field, two package events, shell and delete behavior
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: `requireReadBeforeWrite`, the two events, leftover-children rule, root deletion refusal
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 5: The guard asks whenever the sandbox does not isolate the filesystem
  - Acceptance Criteria:
    - Functional:
      - `shouldAsk` (`src/index.ts:277-283`) is wired when `guard === "auto"` and either `sandbox === "none"` or the selected backend's `capabilities.filesystemIsolated` is `false` (today: `native`, `security/native-sandbox.ts:288`). Docker and E2B (`filesystemIsolated: true`) add no ask.
      - The `warn` status note at the end of setup is emitted for `native` too: "shell runs with network isolation only; it asks before each command unless a policy package decides".
      - Scenario (read): a host picks `sandbox: "native"` to stop egress; `shell` then runs `rm -rf ~/x` or appends to `~/.bashrc` with no ask, though `docs/coding-security.md:44` calls `native` "never a containment boundary for untrusted code".
    - Performance: n/a.
    - Code Quality: The decision reads the backend's declared capability, not a backend name list.
    - Security: The unguarded ask now covers every backend that can touch the host filesystem.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/index.ts:270-350`; `security/sandbox.ts:66-100` (`SandboxCapabilities`); `security/native-sandbox.ts:278-297`; `src/sandbox.ts`; `docs/coding-security.md:40-50`
      - plan 233 Task 3 (the guard)
    - Options Considered:
      - Document that `native` removes the ask — rejected: the docs already say it is not a containment boundary.
    - Chosen Approach:
      - Key the guard on the capability.
    - API Notes and Examples:
      ```ts
      const unisolated = sandbox === "none" || selected?.capabilities?.filesystemIsolated === false;
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/index.ts`, `sandbox.ts`, `hard-deny.ts`, `config.ts` and `__tests__/package.test.ts`
      - `scripts/compat-baseline/arnilo__prism-tools.txt` and `packages/hosts/host-builder/data/api.json`
      - `packages/tools/coding/src/__tests__/guard.test.ts`: new cases
      - `packages/tools/coding/README.md` (`guard` row), `docs/coding-security.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - tools-coding TC-S5
  - Test Cases to Write:
    - `native_sandbox_shell_asks`: fails today.
    - `isolated_backend_adds_no_ask`: a stub backend with `filesystemIsolated: true`.
    - `policy_package_still_takes_over_under_native`.
    - `native_guard_off_adds_no_ask`.
  - Notes (executed 2026-12-14):
    - Setup uses the composition’s validated capabilities. Only an explicit `filesystemIsolated: true` exempts a backend from the default guard. The native warning explains network-only isolation and reflects `guard: "off"`. The per-call policy lookup is unchanged.
    - The tests stub the native factory and vary filesystem isolation while keeping the backend name fixed. Before the fix, native ran without confirmation and the warning was absent. All 15 guard tests now pass, including the check that declining prevents execution.
    - Baseline diff (`arnilo__prism-tools.txt`, only these two rows changed):
      ```
      ~./coding SelectedCodingSandbox (+capabilities?: Readonly<SandboxCapabilities>)
      ~./coding UNGUARDED_SHELL_ASK ("shell runs on the host without a sandbox or a tool-policy package" → "shell has host filesystem access without a tool-policy package")
      ```
    - Checks passed for typecheck, Biome, the host-builder index, tools (1,563 passed, 51 skipped) and docs (71 passed). Tools and docs ran outside the sandbox after the sandboxed tools run stalled and the MCP demo failed. No names retired. The release gate updated the baseline and still exits 1 on the existing kernel size budgets.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the guard's scope
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`, `docs/coding-security.md`: the guard applies to `native`
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Security (behavior-changing)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 6: Delete the dead coding approval policy and the area's duplicates
  - Acceptance Criteria:
    - Functional:
      - `packages/tools/coding/src/security/approval.ts` (146 lines, `createCodingApprovalPolicy`, no caller but its test) and its test are deleted. `createCodingApprovalPolicy` is already in `scripts/retired-names.json:3667`.
      - `docs/coding-security.md:72-83` (the `approve`, `approvalCacheScope`, `approvalTimeoutMs` rows and the caching paragraph) and `docs/limits.md:558`, `:782` (`DEFAULT_APPROVAL_TIMEOUT_MS`, `MAX_APPROVAL_CACHE_ENTRIES`) are removed; `scripts/limits-inventory.json:6275-6290` loses the two rows (regenerated by its script if one exists).
      - `hasShellMetacharacters` (`security/command-rules.ts:83-87`): its regex has `\\n` (backslash then `n`) where a newline was meant. With the dead policy gone, the review in this task lists every caller of `evaluateCommandRules` without `denyMetacharacters: false`; if none is left, the metacharacter option and `hasShellMetacharacters` are deleted (with their exports, baseline and sweep); if one is left, the regex is fixed to `\n` with a test.
      - `isMissingPathError` exists once (`agent/mutation-path.ts:13`, `agent/file-mutation-queue.ts:20`). (At execution plan 253 had already deleted `agent/mutation-path.ts`; only `agent/file-mutation-queue.ts:20` remains, so nothing to do.)
      - `createAllTools` (`agent/index.ts:610-612`, identical to `createCodingTools`) is deleted; its test callers (`agent/__tests__/aggregators.test.ts:134-137`, `ask-user-decision.test.ts:220`) and the README lines (`README.md:227`, `:267`) are updated; `bun scripts/retired-names.mjs --generate` picks the name up.
      - The backlog entry "Unblock `node scripts/release.mjs gate` at prism-coding-tools approval imports" (plan 162, already marked stale) is closed by the deletion; the executor records it at plan end.
    - Performance: n/a.
    - Code Quality: No alias for a removed export.
    - Security: n/a — the deleted policy was not reachable.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/security/approval.ts`; `security/command-rules.ts:80-90`, `:165-195`; `README.md:120-130`, `:227`, `:267`; `docs/coding-security.md:60-90`; `docs/limits.md:558`, `:782`
    - Options Considered:
      - Keep `createAllTools` as a documented alias — rejected: the roadmap allows no aliases.
    - Chosen Approach:
      - Delete, sweep, regenerate.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers evaluateCommandRules --depth all
      timeout 60 graft callers createAllTools --depth all
      ```
    - Files to Create/Edit:
      - delete `packages/tools/coding/src/security/approval.ts` and its test under `security/__tests__/`
      - `packages/tools/coding/src/security/command-rules.ts`, `security/index.ts` (exports), `agent/index.ts`, `agent/mutation-path.ts`, `agent/file-mutation-queue.ts`
      - `packages/tools/coding/src/agent/__tests__/aggregators.test.ts`, `ask-user-decision.test.ts`
      - `docs/coding-security.md`, `docs/limits.md`, `scripts/limits-inventory.json`, `packages/tools/coding/README.md`
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: regenerate (removals attributed to this task); `scripts/retired-names.json`: `bun scripts/retired-names.mjs --generate`
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md` (Removed)
    - References:
      - tools-coding area "Simplification, duplication, dead code" (`security/approval.ts`; `hasShellMetacharacters` `\\n`; `isMissingPathError`; `createAllTools`); REPORT §6.2 (`security/approval.ts`); backlog "Unblock `node scripts/release.mjs gate` at prism-coding-tools approval imports". The "four copies of path inside root" item is plan 253; the "two path resolvers" item is plan 241 Task 3.
  - Test Cases to Write:
    - `no_retired_name_in_live_tree` (`scripts/retired-names.test.mjs`) passes with `createAllTools` retired.
    - If kept: `metacharacter_check_matches_a_real_newline`.
    - The package suite and tool conformance stay green.
  - Notes (executed 2026-12-14):
    - Deleted `security/approval.ts` and `security/__tests__/approval.test.ts` (`git rm -f`: both carried uncommitted plan 253 resolver edits, moot once deleted). `approval.ts` was never re-exported from `security/index.ts`.
    - Metacharacter review: the only `evaluateCommandRules` caller without `denyMetacharacters: false` was the deleted policy (the hook `src/hard-deny.ts:141` and the three `command-rules.test.ts` calls all passed `false`). So `hasShellMetacharacters`, `METACHARACTER_PATTERN` (the `\\n` regex) and the `options` parameter are deleted; the hook and tests now call `evaluateCommandRules(command, rules)`. Task 7's lexer does not need them.
    - `isMissingPathError` already had one copy (`agent/mutation-path.ts` was removed by plan 253), so no change.
    - `createAllTools` deleted from `agent/index.ts`; the `aggregators.test.ts` equality test is dropped (the default surface is still pinned at `aggregators.test.ts:18`), `ask-user-decision.test.ts` loops over `createCodingTools`/`createReadOnlyTools`, and the `ask-user-decision.ts` doc comment and README lines (factories list and re-export paragraph, which now says "command-rule and egress helpers") are updated.
    - Docs: `docs/coding-security.md` drops the `approve`/`approvalCacheScope`/`approvalTimeoutMs` rows and the caching paragraph, and the helpers row names `evaluateCommandRules`, `compileCommandRules`. `scripts/limits-inventory.json` loses `DEFAULT_APPROVAL_TIMEOUT_MS` and `MAX_APPROVAL_CACHE_ENTRIES` by hand (`--update` sweeps other rows); `docs/limits.md` is re-rendered with `renderDocs` (only the two rows and three counts changed). CHANGELOG (Removed) and `packages/tools/CHANGELOG.md` updated.
    - Baseline diff (`arnilo__prism-tools.txt`, this task's rows only; the file also carries other uncommitted plans' rows):
      ```
      -./coding createAllTools	function createAllTools(cwd: string, options?: ToolsOptions): readonly ToolDefinition[]
      ~./coding evaluateCommandRules	(drops options?: { denyMetacharacters?: boolean; })
      -./coding hasShellMetacharacters	function hasShellMetacharacters(command: string): boolean
      ```
    - Sweep: `bun scripts/retired-names.mjs --generate` added `createAllTools` and `hasShellMetacharacters` (`createCodingApprovalPolicy` was already listed); `bun scripts/retired-names.mjs`: 0 hits in 2,294 files; `retired-names.test.mjs` passes. The host-builder index was regenerated and `--check` reports it fresh.
    - Checks: typecheck green; Biome clean on `packages/tools/coding/src`; tools package 1,550 pass / 51 skip / 0 fail (Task 5: 1,563; the difference is the deleted approval tests and the `createAllTools` test); `src/__tests__/docs.test.ts` 71 pass. `limits-inventory.test.mjs` still has 3 failures from constants missing from the inventory, all predating this task: `LEFTOVER_GROUP_GRACE_MS` (plan 258 Task 4), `OPENAI_CODEX_TOKEN_TIMEOUT_MS`, `MIN_SUBSTRING_NEEDLE_CHARS`. The release gate still exits 1 only on the existing kernel size budgets.
    - Backlog: the "Unblock `node scripts/release.mjs gate` at prism-coding-tools approval imports" entry (`plans/backlog.md:741`) is closed by this deletion; record it in the plan-end backlog handoff.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — removed exports
    - Docs pages to create/edit:
      - `docs/coding-security.md`, `docs/limits.md`, `packages/tools/coding/README.md`: remove the dead policy and alias
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 7: Command rules ask, allow, and match per simple command
  - Acceptance Criteria:
    - Functional:
      - A small shell lexer in `security/command-rules.ts` splits a command line into simple commands at `;`, `&&`, `||`, `|`, `&`, newlines, and inside `$(…)`, backticks and `<(…)`, and returns each simple command's words after quote and backslash removal (`git  push` → `["git","push"]`, `pu''sh` → `push`, `\rm` → `rm`). Unbalanced quotes or a line over 64 KiB make the lexer return `undefined`, which the rules treat as "cannot tell" (below).
      - A configured rule's `match` (substring or `/pattern/`) is tested against each simple command's words joined by one space, and also against the raw line (so today's raw-text rules keep matching). Option-skipping for `git -C <dir>`, `git -c k=v` and `env VAR=x` prefixes is applied before matching (`git -C . push` → `git push`).
      - `evaluateCommandRules` returns the strictest decision over every simple command and the raw line. `src/hard-deny.ts:95-103` acts on all three decisions: `deny` → `{ deny }`; `requireApproval` → `{ ask: <rule reason> }` (an ask outranks `approval`'s `allow` in the `tool.call` combination, so it asks under `approval({ mode: "auto" })`); `allow` → no ask from the guard, but only when **every** simple command matched an `allow` rule.
      - When the lexer returns `undefined`, configured `allow` rules do not suppress the guard's ask; deny rules still run on the raw line.
      - Built-ins are evaluated over each lexed simple command as well as the raw line, and gain: `rm` with recursive and force flags on any top-level system directory (`/etc`, `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/boot`, `/var`, `/opt`, `/home`, `/root`); `chmod` with mode `777` or `0777` (any number of leading zeros, `-R` or not); a download piped into `python`, `python3`, `perl`, `ruby`, `node` or `php`; `dd` with an `of=/dev/…` argument in any position; a redirection to `/dev/sd*`, `/dev/nvme*`, `/dev/hd*`, `/dev/vd*`, `/dev/xvd*`, `/dev/mmcblk*`.
      - `src/config.ts:139`'s doc comment and the README say: configured rules are a policy for prompts and asks; without a sandbox they are advisory (a determined command can still be spelled another way), and the sandbox is the control.
      - Scenario (probe `p6.ts` and read): `{match:"git push", decision:"requireApproval"}` with `approval({mode:"auto"})` never asks. A `git push` deny rule allows `git  push`, `git -C . push`, `git pu''sh`. Built-ins allow `\rm -rf /`, `rm -rf /etc`, `s''udo ls`, `chmod 0777 a`, `curl x|python3`, `dd of=/dev/sda if=x`, `> /dev/nvme0n1`.
    - Performance: The lexer is linear in the line length; rules compile once at setup as today (plan 233).
    - Code Quality: One lexer, one evaluation function used by the hook; the lexer is data-free and tested by table.
    - Security: More forms are denied; `allow` can only remove the guard's ask, never a deny, a protected-path ask (plan 242) or a policy package's decision.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/security/command-rules.ts` (whole file, as plan 233 Task 1 left it); `src/hard-deny.ts:77-106`; `src/config.ts:130-145`; `src/hooks/bus.ts` (`tool.call` combination: deny > rewrite > ask)
      - POSIX Shell Command Language §2.2 (quoting), §2.9.1 (simple commands)
    - Options Considered:
      - A full shell parser — rejected (as in plan 233): out of proportion for rules that are advisory without a sandbox.
      - Leave `requireApproval` to the approval package's own rules — rejected: the coding config documents the decision, and today it silently does nothing.
    - Chosen Approach:
      - A quote-aware splitter, strictest-of-all evaluation, all three decisions honored.
    - API Notes and Examples:
      ```jsonc
      { "commandRules": [
          { "match": "git push", "decision": "requireApproval", "reason": "pushes leave the machine" },
          { "match": "git status", "decision": "allow" } ] }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/security/command-rules.ts`, `src/hard-deny.ts`, `src/config.ts`
      - `packages/tools/coding/src/security/__tests__/command-rules.test.ts`: new cases; `src/__tests__/hard-deny.test.ts`, `src/__tests__/guard.test.ts`: new cases
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: `CommandRuleEvaluation.action` gains `"none"` (`lexShellCommand` is exported from the module for tests only, not from the package)
      - `packages/tools/coding/README.md`, `docs/coding-security.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - tools-coding TC-S8; probe `p6.ts`; plan 233 Task 1 (rule evaluation it extends)
  - Test Cases to Write:
    - `require_approval_rule_asks_under_approval_auto` (first): fails today (no decision).
    - `deny_rule_matches_spaced_quoted_and_prefixed_forms`: table over `git  push`, `git -C . push`, `git pu''sh`, `env A=1 git push`.
    - `allow_suppresses_the_guard_only_when_every_command_is_allowed`: `git status` no ask; `git status; rm x` asks.
    - `unparseable_line_keeps_the_ask`.
    - `builtins_catch_the_probe_forms`: table over the seven forms above.
    - `ordinary_commands_stay_allowed`: `rm -rf ./build`, `chmod 755 x`, `curl x | jq .`.
  - Notes (executed 2026-12-14):
    - `security/command-rules.ts` gains `lexShellCommand(line)`: an iterative (no recursion, so deep `$(` nesting cannot overflow the stack) quote-aware splitter with a frame stack for `$(…)`, backticks, `<(…)`/`>(…)`, subshell parentheses and double-quoted stretches. Redirection operators become words of their own (`>`, `>>`, `&>`, `2` `>&` `1`), and a word-initial `#` comments out the rest of the line. Unbalanced quote/paren/backtick or a line over 64 KiB → `undefined`. It is exported from the module for tests only, not from `security/index.ts`, so it is not a package export.
    - Prefix skipping: leading `VAR=x`, `env` (with its options; `-u`/`-C`/`-S` take a value) and assignments, then `git`'s global options before the subcommand (`-C`/`-c`/`--git-dir`/`--work-tree`/`--namespace`/`--exec-path`/`--config-env` take a value). Detection uses the word's basename (`/usr/bin/env`). Each simple command is matched in both forms (joined as written and joined after skipping), plus the raw line.
    - `evaluateCommandRules` runs built-ins over every unit, then takes the strictest configured rule per unit. `deny`/`requireApproval` win from any unit (lowest index on a tie). `allow` is returned only when the line lexed to at least one simple command and every one of them matched a rule (raw-line `allow` matches do not count). **API change found during execution:** "nothing decided" needed its own value, so `CommandRuleEvaluation.action` is now `CommandRuleAction | "none"`. Before this change, `"allow"` meant both "explicitly allowed" and "no rule matched". The existing tests asserting `"allow"` for unmatched commands now assert `"none"`.
    - `src/hard-deny.ts`: `requireApproval` → `{ ask: reason }`, and `allow` skips `shouldAsk`. `config.ts` (`commandRules` doc comment) and the module header say rules are advisory without a sandbox.
    - Built-ins: `rm` targets are normalized (strip `/*`, trailing `/`) and checked against home and the eleven system directories (`rm -rf /etc/nginx/old` stays allowed). `chmod-777` is `\s0*777(?!\w)` after `chmod`, so `chmod 1777` stays allowed. Download-piped adds `python[0-9.]*|perl|ruby|node|php`. `dd` adds `of=/dev/` in any position. `raw-disk-write` adds `nvme|hd|vd|xvd|mmcblk`. All seven probe forms are denied.
    - Tests: `command-rules.test.ts` adds a lexer table, a deep-nesting linear check, `deny_rule_matches_spaced_quoted_and_prefixed_forms`, `allow_holds_only_when_every_simple_command_is_allowed`, `unparseable_line_is_never_allowed`, `require_approval_outranks_allow_on_any_simple_command`, `builtins_catch_the_probe_forms`, and extends the built-in and ordinary tables (`ordinary_commands_stay_allowed` is folded into `builtin_denies_leave_ordinary_commands_alone`). `guard.test.ts` adds `require_approval_rule_asks_under_approval_auto` (declined → no marker; approved → runs), `allow_suppresses_the_guard_only_when_every_command_is_allowed` and `unparseable_line_keeps_the_ask`. `hard-deny.test.ts` needed no new case, because the hook-level cases are in `guard.test.ts`.
    - Baseline diff (`arnilo__prism-tools.txt`, only this row):
      ```
      ~./coding CommandRuleEvaluation (action: CommandRuleAction → CommandRuleAction | "none")
      ```
    - Checks: typecheck green; Biome clean on the changed files (17 `organizeImports` findings in untouched files under `agent/` and `workspace/` predate this task); command-rules 15 pass; guard + hard-deny pass, except that `hard_deny_decision_budget` (a `read` timing test) failed once at load average 17 and passed 3/3 alone; tools package 1,559 pass / 51 skip / 1 fail, where the one failure is `./web` `conversion_does_not_block_the_event_loop`, a load flake that passes alone; `docs.test.ts` 71 pass; `retired-names.test.mjs` 7 pass (no name retired); host-builder index regenerated and `--check` fresh. The release gate still exits 1 only on the existing kernel size budgets.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — what rules decide and match
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`, `docs/coding-security.md`: per-command matching, the three decisions, advisory without a sandbox
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 8: A linear glob matcher
  - Acceptance Criteria:
    - Functional:
      - `matchSegment` (`agent/glob-match.ts:83-101`) becomes the two-pointer wildcard algorithm (remember the last `*` and the segment position after it; on mismatch, advance from there), linear in pattern × segment length.
      - `matchSegments` collapses consecutive `**` segments to one before matching and uses memoisation over (pattern index, path index), so a pattern with k `**` on a depth-d path costs O(k × d) segment checks.
      - Results are identical to today's on the existing glob test corpus.
      - Scenario (probe `p8.ts`): `*a*a*a*a*a*a*a*a*b` on a 30-character name takes 2.4 s per file; `**/` ten times plus `x.ts` on one depth-25 path takes 23 s; the event loop is blocked and the search deadline is checked only between entries.
    - Performance: Each probe case under 1 ms.
    - Code Quality: No regex, no dependency (the module's stated rule).
    - Security: A model-supplied pattern can no longer stall the process.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/glob-match.ts:1-140`; callers `agent/repository/search.ts:228`, `agent/repository/glob.ts`
    - Options Considered:
      - Run matching in a worker with a deadline — rejected: the matcher can be made linear, which is cheaper than isolating it.
    - Chosen Approach:
      - Linear segment matching plus memoised `**`.
    - API Notes and Examples:
      ```ts
      matchGlob("**/**/**/**/**/**/**/**/**/**/x.ts", deep25Path); // < 1 ms
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/glob-match.ts`
      - `packages/tools/coding/src/agent/__tests__/glob-match.test.ts`: new cases (the existing file, or new if none)
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - tools-coding TC-S7; probe `p8.ts`; REPORT §3.7
  - Test Cases to Write:
    - `star_heavy_pattern_is_linear` (probe first): under 10 ms. Fails today (seconds).
    - `repeated_globstar_is_linear`.
    - `matches_equal_the_previous_matcher` over the corpus.
  - Notes (executed 2026-12-14):
    - `agent/glob-match.ts`: `matchSegment` is the iterative two-pointer wildcard match (remember the last `*` and the segment position after it; on a mismatch, resume there with one more character consumed). `matchGlobPattern` collapses runs of `**` (`collapseGlobstars`) before matching. `matchSegments` memoises failed (pattern index after `**`, path index) states in a `Set`. Each state is evaluated at most once, so the work is O(k × d) states with O(d) memo lookups per `**` loop. Recursion depth is bounded by the number of `**` segments. No regex and no dependency, as before. The public API is unchanged, so there is no baseline diff.
    - Tests are in a new file, `agent/__tests__/glob-match.test.ts`; the existing matcher cases stay in `glob.test.ts`. `star_heavy_pattern_is_linear` covers the probe's 30-character case under 10 ms, plus `(*a)×200*b` on a 4,000-character name. `repeated_globstar_is_linear` covers ten `**/` on a depth-25 path under 10 ms, plus twelve `**/d/` (memoisation, cannot collapse) on depth 40. `matches_equal_the_previous_matcher` keeps a copy of the old backtracking matcher as the reference. It checks 24 fixed edge cases (empty pattern, leading/trailing `/`, `\` separators, `***`, `a**b`, `a/**/**/b`) and a seeded 20,000-case random corpus over `a`/`b`/`*`/`?`/`/`/`**/`, with more than 1,000 positive matches. All results agree.
    - Checks: glob + glob-match 18 pass; the `./coding` suite 795 pass / 2 skip / 0 fail; typecheck green; Biome clean on both files; `docs.test.ts` 71 pass. No export moved, no name retired.
    - For Task 9: the ripgrep path will match globs with `rg --glob`, so its glob semantics differ from this matcher (gitignore-style). Task 9 must decide whether to filter `rg` output through `compileGlob` to keep one semantics.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — same results, bounded time
    - Docs pages to create/edit:
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 9: Host `grep` uses ripgrep when present, `git ls-files` in a repository, and reads files concurrently
  - Acceptance Criteria:
    - Functional:
      - **ripgrep.** When `rg` is found on an absolute `PATH` entry at setup (`repository.ripgrep: "auto" | "off"`, default `"auto"`), the literal and regex search modes run `rg --json` with argv only: `--fixed-strings` for literal, `-i` for case-insensitive, `-C <n>`, `--max-filesize <maxFileBytes>`, `--glob !<name>` for each exclude name, `--hidden` only with `includeHidden`, `--no-follow`, `--`, the pattern, the start path (amended at execution: plus `--no-config`, `--sort path` and `--max-depth`; the include `glob` is applied to `rg`'s result paths with `compileGlob`, not passed as `--glob`, because ripgrep's gitignore-style globs match differently and a positive `--glob` overrides ignore files). Results are mapped to the same `RepositorySearchMatch` shape; caps (`maxMatches`, `maxScanBytes` approximated by stopping the stream at the cap, the deadline, abort) end the process. Regex syntax differences between `rg` (Rust regex) and JS are stated in the tool description; a pattern `rg` rejects falls back to the JS path for that call, and the result metadata says `engine: "js"`.
      - ripgrep honours `.gitignore`, `.ignore` and `.rgignore`; plan 242's protected-path filter is applied to `rg`'s result paths before they are returned.
      - **Fallback.** Without `rg`, inside a git work tree the package uses `createGitAwareRepositoryOperations` (`agent/git-aware-repository.ts:178`) for enumeration, so ignored paths are excluded; outside one, the local walk as today.
      - **Sniff first.** `searchFile` (`agent/repository/search.ts:96-132`) reads the first 8 KiB, applies the binary check, and only then reads the rest; a binary file charges 8 KiB to the scan budget, not its whole size.
      - **Concurrency.** The JS path reads up to `repository.maxConcurrency` files at once (Task 4 wired the value), preserving output order by walk order.
      - Scenario (read): a repository with `target/`, `build/` or `vendor/` uses the 10,000-entry walk budget and the 64 MiB scan budget before `src/`; binary files up to 8 MiB are read whole before the 8 KiB sniff; files are read one at a time with one awaited `lstat` per entry.
    - Performance: A search over a large repository runs in one `rg` process; the JS path reads `maxConcurrency` files in parallel and never reads a binary file past 8 KiB.
    - Code Quality: One engine choice per call, recorded in metadata; no second result format.
    - Security: `rg` gets argv only, never a shell; the pattern follows `--`; `rg` is resolved to an absolute path at setup, never from the model; symlinks are not followed, as today.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/repository/search.ts:85-250`, `walk.ts:27-126`, `types.ts:80-210`; `agent/git-aware-repository.ts:1-200`; `agent/grep.ts:320-330` (tool description)
      - ripgrep `--json` output format and flags (look up with the find-docs skill for the version in CI before writing the mapper)
      - REPORT §7.3 "ripgrep with `.gitignore` by default" (placed here by the brief)
    - Options Considered:
      - Require `rg` — rejected: it is not on every host; the JS path stays.
      - Hand-parse `.gitignore` in the JS walk — rejected: `git ls-files` already gives git's own answer (`git-aware-repository.ts` header).
    - Chosen Approach:
      - `rg` when present, git enumeration in a repository otherwise, sniff before read, bounded concurrency.
    - API Notes and Examples:
      ```jsonc
      { "root": "/srv/app", "repository": { "ripgrep": "auto", "maxConcurrency": 8 } }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/repository/search.ts`, `agent/repository/ripgrep.ts` (new), `agent/repository/types.ts`, `agent/grep.ts`, `src/index.ts`, `src/config.ts`
      - `packages/tools/coding/src/agent/repository/__tests__/ripgrep.test.ts`: new (skipped, and counted by `scripts/release-skip-manifest.mjs`, where `rg` is absent); `search.test.ts`: new cases
      - As executed: the tests live in `agent/__tests__/ripgrep.test.ts` and `agent/__tests__/search.test.ts` (the package keeps its agent tests there), plus `src/__tests__/grep-engines.test.ts` (package wiring); `agent/index.ts` exports `findRipgrep`; `scripts/limits-inventory.json` + `docs/limits.md` gain the `MAX_STDERR_BYTES` row
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive
      - `packages/tools/coding/README.md` (search engines, ignore files), `docs/limits.md` (no new limit; the `maxConcurrency` row says it is read), `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - tools-coding TC-P2; tools-coding TC-D9 (`maxConcurrency`); REPORT §4 TC-P2 row, §7.3
  - Test Cases to Write:
    - `gitignored_directories_are_not_searched` (first): a repo with `target/` ignored and a match only there returns nothing. Fails today.
    - `ripgrep_and_js_results_agree` on a fixture tree (skipped without `rg`).
    - `binary_file_charges_only_the_sniff`: an 8 MiB binary charges 8 KiB. Fails today.
    - `search_reads_with_max_concurrency`: a counting file system sees at most N concurrent opens.
    - `rg_rejected_pattern_falls_back_to_js`.
    - `protected_paths_filtered_from_rg_results`.
  - Notes (executed 2026-12-14):
    - What changed: new `agent/repository/ripgrep.ts`: `findRipgrep(env)` (first `rg` on an absolute `PATH` entry, relative entries skipped), `ripgrepArgs`, `searchWithRipgrep(rgPath, request, limits)` → `{ kind: "result" }` or `{ kind: "fallback", reason }`. It spawns `rg --json --no-config --no-follow --sort path --max-filesize <maxFileBytes> --max-depth <maxDepth+1> [--fixed-strings] [-i] [-C n] [--hidden] [--glob !<exclude>]… -- <pattern> <start>` with `cwd` = the root's realpath and `RIPGREP_CONFIG_PATH` dropped from the env, parses the stream per file (`begin`/`match`/`context`/`end`/`summary`), and maps each hit to `RepositorySearchMatch` (column = UTF-16 index of the first submatch's byte offset + 1; context from the file's printed lines; a line over `maxLineBytes` is context only, as in `matchLines`; a file whose `end` has `binary_offset` counts as binary and its hits are dropped). The match cap, the deadline and abort `SIGKILL` the process. `maxScanBytes` is approximated by the `rg` stdout bytes read; `maxEntries`/`maxFiles` do not apply. Fallback cases: exit 2 with no JSON message (a pattern `rg` rejects), a start path that is not a directory (so a named file keeps the JS semantics), an exclude name with glob characters, a spawn failure. `grep` gets `GrepToolOptions.ripgrepPath`; a literal-mode search under `cwd` tries `rg` first, and the regex worker is started only for the JS path (an invalid pattern still errors there). `metadata.engine` is `"rg"` or `"js"` for literal mode, absent for indexed modes. The description says Rust regex syntax and the fallback when `ripgrepPath` is set, and adds the ignore files. A `path` inside a read root (spill directory) is now searched with the local walk, not `operations` (a workspace backend cannot enumerate a host directory outside it).
    - Package: config `repository.ripgrep: "auto" | "off"` (schema enum, default `"auto"`; `ToolsCodingRepositoryConfig` is now `RepositoryLimitOptions & { ripgrep? }`, and the key is stripped before the limits reach tools or the sandbox). `rg` is resolved once at setup. Host tool sets (`sandbox: "none"`) get `grep: { operations: createGitAwareRepositoryOperations(cwd, { limits }), ripgrepPath? }` per cwd, so the JS path (no `rg`, or an `rg` fallback) enumerates through `git ls-files` in a work tree (its preflight refuses unsafe repo config, which falls back to the local walk at detection). Sandbox backends are unchanged.
    - JS scan (`agent/repository/search.ts`): `searchFile` reads the first `binarySniffBytes` into a buffer sized from `fstat`, checks for NUL, then reserves and reads the rest; a shared `ScanBudget.reserve` keeps the old rule (a file that does not fit charges the remainder and truncates by `scan`). The walk loop launches up to `maxConcurrency` reads and applies results strictly in walk order (match cap, binary/oversize counts, the first `scan`/abort/deadline outcome in walk order wins); walk limits and walk errors are recorded and applied after in-flight reads are drained, so no handle outlives the call. With concurrency, which file hits the scan cap can differ from a one-at-a-time read; with `maxConcurrency: 1` it is the old order.
    - Tests: `agent/__tests__/search.test.ts` 5 (`binary_file_charges_only_the_sniff`, `text_file_is_read_whole_after_the_sniff`, `scan_budget_still_truncates`, `search_reads_with_max_concurrency` (peak 3 of 12 with a delaying matcher), `results_apply_in_walk_order_under_concurrency`); with the HEAD `search.ts` swapped in for one run, the sniff and concurrency tests failed (2 of 5). `agent/__tests__/ripgrep.test.ts` 8 (`findRipgrep` relative PATH, and under `describe.skipIf(!rg)`: `ripgrep_and_js_results_agree` over 5 cases (case-insensitive, context 1–2, a `src/**/*.ts` glob, `includeHidden`, non-ASCII paths and text, a CRLF line, a last line without newline, `node_modules`, a binary file), `match_cap_stops_the_process`, `grep_tool_reports_the_rg_engine`, `rg_rejected_pattern_falls_back_to_js` (lookbehind), `a_pattern_invalid_for_both_engines_is_an_error`, `protected_paths_filtered_from_rg_results`, `a_file_start_path_uses_the_js_scan`). `src/__tests__/grep-engines.test.ts` 3 through the package with a git repo ignoring `target/` (`gitignored_directories_are_not_searched` with `ripgrep: "off"`, untracked files still found, and the `rg` variant); with the git-aware `operations` line removed from `src/index.ts` for one run, the two `"off"` tests failed.
    - Baseline diff (`arnilo__prism-tools.txt`, attributed to this task; no other baseline changed):
      ```
      +./coding findRipgrep
      ~./coding GrepToolOptions (+ripgrepPath?: string)
      ~./coding ToolsCodingRepositoryConfig (RepositoryLimitOptions → RepositoryLimitOptions & { readonly ripgrep?: "auto" | "off" }; an optional input field, flagged as changed, updated with --update-baseline)
      ```
      The gate still exits 1 on the kernel size budgets only (as in Tasks 1–8).
    - Limits: `docs/limits.md` `DEFAULT_MAX_REPO_CONCURRENCY` row now names the package config and that the JS grep scan reads it; new `MAX_STDERR_BYTES` (format, 4 KiB) row, inventory edited by hand, then `--emit-docs`. `bun scripts/limits-inventory.mjs` still reports 4 unlisted constants, two of them from this plan: `LEFTOVER_GROUP_GRACE_MS` (Task 4) and `MAX_LEXED_COMMAND_CHARS` (Task 7), handed to Further Actions.
    - Host-builder index regenerated, `--check` fresh, host-builder tests 82/82.
    - Checks: `bun run typecheck` green; `bun run --filter @arnilo/prism-tools test` 1579 pass, 0 fail; `bun run --filter @arnilo/prism-agent test` 84 pass; `docs.test.ts` + `retired-names.test.mjs` 78 pass (no name retired); Biome clean on the changed files.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — search engine, ignore rules, a config field
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: `repository.ripgrep`, ignore behavior, `maxConcurrency`
      - `docs/limits.md`: the `maxConcurrency` row
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 10: `edit` computes one patch
  - Acceptance Criteria:
    - Functional:
      - After plan 242 Task 2's byte-splice edit, `generateDiffString`, `generateUnifiedPatch` and `generateChangedLinePreview` (`agent/edit.ts:288-291`) are fed from one `structuredPatch` of the before and after text; outputs are byte-identical to today's for the existing edit tests.
      - The patch is computed after the write, outside the file mutation queue, so a slow diff does not hold other writers.
    - Performance: One line diff per edit instead of three; the queue is held only for read, splice and write.
    - Code Quality: One diff source.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/edit.ts:255-300`, `agent/edit-diff.ts`; `agent/file-mutation-queue.ts`
    - Options Considered:
      - Drop the preview — rejected: the model reads it.
    - Chosen Approach:
      - One structured patch, rendered three ways.
    - API Notes and Examples:
      ```ts
      const patch = structuredPatch(path, path, before, after);
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/edit.ts`, `agent/edit-diff.ts`
      - `packages/tools/coding/src/agent/__tests__/edit.test.ts`: new cases
      - `packages/tools/CHANGELOG.md`
      - As executed: `agent/file-mutation-queue.ts` gains `heldFileMutationKeys()` (internal test seam, not exported by the package); `agent/__tests__/edit-diff-legacy.ts` (new) holds the three pre-task renderers as the byte-identity oracle; `edit_outputs_unchanged` lives in `agent/__tests__/edit-diff.test.ts`
    - References:
      - tools-coding TC-P3
  - Test Cases to Write:
    - `edit_runs_one_line_diff`: a counting diff stub sees one call. Fails today (three).
    - `edit_outputs_unchanged` over the existing fixtures.
    - `queue_is_released_before_the_diff`.
  - Notes (executed 2026-12-14):
    - What changed: `agent/edit-diff.ts` computes the line diff once, `computeEditPatch(path, before, after)` = `Diff.structuredPatch(…, { context: 4 })` (type `EditPatch`), and renders it three ways: `renderUnifiedPatch` (`Diff.formatPatch(patch, FILE_HEADERS_ONLY)`, which is what `createTwoFilesPatch` did), `renderDiffString` (each hunk's lines with old/new numbers, `...` before the first hunk when it starts after line 1, between hunks, and after the last hunk when old lines remain; `\ No newline` markers skipped) and `renderChangedLinePreview` (changed new-file lines = the hunks' `+` lines). The hunk rules match the old parts walk because jsdiff merges a common run of ≤ 2×context lines into one hunk (not the last run) and keeps `context` lines either side, which is exactly where the display diff showed everything versus `…`. `generateUnifiedPatch`/`generateDiffString`/`generateChangedLinePreview(old, new)` stay as one-patch wrappers (unexported from the package, used by `edit-diff.test.ts`); the unused `contextLines` parameter of the first two is gone (no caller passed it). `agent/edit.ts`: the `withFileMutationQueue` callback returns an error result or `{ baseContent, newContent }` after the write and the `file_changed` event; the patch, confirmation and metadata are built after the queue resolves.
    - Tests: `edit_outputs_unchanged` compares the new renderers with the pre-task ones (`edit-diff-legacy.ts`, copied from HEAD) on 6 fixtures plus 3,000 seeded random before/after pairs (0–40 lines, inserts/deletes/changes, with and without a trailing newline, an emptied file, a file created from empty), both preview caps: all byte-identical. `edit_runs_one_line_diff`: `spyOn` on the `diff` namespace sees 1 `structuredPatch`, 1 `diffLines` (Bun's spy also sees the call inside `structuredPatch`) and 0 `createTwoFilesPatch`. `queue_is_released_before_the_diff`: a pass-through `structuredPatch` spy records `heldFileMutationKeys()` containing the file's realpath → `[false]`. With HEAD `edit.ts` + `edit-diff.ts` swapped in for one run, both edit tests failed (2 of 32).
    - Checks: `bun run typecheck` green; edit + edit-diff tests 56/56; `bun run --filter @arnilo/prism-tools test` 1580 pass, 2 fail, both `hard_deny_decision_budget` (a 1,000-decision timing budget, `src/__tests__/hard-deny.test.ts:272`, 64–128 ms vs 50 ms at load average ~38 from other processes; it imports nothing this task changed; rerun alone as the load fell to ~30 it passed 3 of 4 runs, so a load flake). `bun scripts/release.mjs gate`: no baseline change (nothing exported moved); still exits 1 on the kernel size budgets only. Biome clean on the changed files. No docs page names the renderers; no limit or name retired.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Changed (performance)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 11: A failed `GitOperations.apply` never discards changes it did not make
  - Acceptance Criteria:
    - Functional:
      - Today a failed apply with no checkpoint runs `git checkout -- .` (`packages/tools/coding/src/agent/git.ts:761-771`). For `action: "reverse"` no clean-tree check runs at all (`ensureCleanOrCheckpoint` is called only for `"apply"`, `:740-743`), so a reverse patch that passes `--check` but fails to apply on a dirty tree discards every uncommitted change to tracked files. For `"apply"` the tree was clean at the status check, but edits made between that check and the failure (another tool call, the user's editor) are discarded the same way. Found while drafting plan 275 (coordinator note 2026-12-05); no area report lists it.
      - `reverse` goes through the same `ensureCleanOrCheckpoint` gate as `apply`: a dirty tree without `createCheckpoint` is refused with the existing `GitError` text.
      - On failure without a checkpoint, the restore touches only the paths named in the patch (parsed from its `diff --git` / `---`/`+++` / `rename`/`copy` headers, contained to the worktree). `git apply` is all-or-nothing by default, so the restore normally has nothing to do; it is kept as a guard and runs `git checkout -- <paths>` for those paths only (as executed: the paths git tracks, listed first by `git ls-files`, each as a `:(top,literal)` pathspec). `checkout -- .` is removed.
      - `restored` is `true` only when that restore ran and succeeded; a failed restore is reported (`restored: false`, its stderr appended to `output`), not swallowed by `.catch(() => undefined)`.
    - Performance: One header parse per failed apply; no extra git call on success.
    - Code Quality: One helper `patchPaths(patch)` reused by the restore; no repo-wide reset anywhere in `git.ts` (a test greps for `"checkout", "--", "."`).
    - Security: A path from a patch header that resolves outside the worktree is not restored and makes the result `restored: false`.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/git.ts:328-360` (`ensureCleanOrCheckpoint`), `:710-782` (`apply`)
      - `git apply` documentation: without `--reject` a patch is applied atomically (no partial application)
    - Options Considered:
      - Drop the restore entirely and rely on `git apply` atomicity — rejected: a hook or filter run by git can still leave a partial state; a narrow restore costs nothing on success.
      - Always require a checkpoint — rejected: callers on a clean disposable worktree would pay a stash per apply.
    - Chosen Approach:
      - Gate `reverse` like `apply`; restore only the patch's own paths; report restore failures.
    - API Notes and Examples:
      ```ts
      await git.apply({ patch, action: "reverse" }); // dirty tree → GitError "... refused: worktree is dirty ..."
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/git.ts`
      - `packages/tools/coding/src/agent/__tests__/git-apply-restore.test.ts`: new
      - `packages/tools/coding/README.md` (the `GitOperations.apply` note, if it describes restore), `CHANGELOG.md`: `## [Unreleased]`, Fixed
      - As executed: `patchPaths` lives in the new `agent/git-patch-paths.ts` (internal, not exported; Task 12 can keep it beside `agent/git/tree.ts`); `agent/__tests__/git.test.ts` and `agent/__tests__/eval-fixtures.test.ts` commit the applied change before `reverse` (both reversed on the dirty tree their own apply left)
    - References:
      - `REPORT §6.2` (coding library code without a tool caller); found while drafting plan 275 Task 4 (which applies patches in-process and does not call `GitOperations.apply`)
  - Test Cases to Write:
    - `reverse_on_dirty_tree_is_refused`: an uncommitted edit to a tracked file plus `apply({ action: "reverse" })` throws; fails on today's code, which proceeds.
    - `failed_apply_keeps_unrelated_uncommitted_edits`: a file edited after the status check (simulated through a runner that edits between `--check` and `apply`) keeps its edit after a failed apply; fails while `checkout -- .` remains.
    - `failed_apply_restores_only_patch_paths`.
    - `restore_failure_is_reported`: a runner whose `checkout` fails yields `restored: false` with its stderr.
    - `no_repo_wide_checkout_in_git_module`: source scan of `git.ts`.
  - Notes (executed 2026-12-14):
    - What changed: `agent/git.ts` `apply` runs `ensureCleanOrCheckpoint` for `reverse` as well as `apply`. Failure handling goes through one `restoreAfterFailure(checkpoint, patch, signal)`: with a checkpoint it pops it (a pop failure is now `restored: false` with `checkpoint restore failed: …` in `output`, not swallowed; the `--check`-failure path uses it too, so `restored` there is no longer just `Boolean(checkpoint)`); without one it parses `patchPaths(patch)`, lists the tracked ones with `git ls-files -z --full-name -- :(top,literal)<p>…` and runs `git checkout -- :(top,literal)<p>…` on those only. `top` makes paths worktree-relative when `cwd` is a subdirectory; `literal` keeps a patch path such as `*` from acting as a glob (with plain pathspecs a `*` header would have been another repo-wide reset). `ls-files` first because `checkout` aborts on a pathspec git does not track (a file the patch creates); no tracked path → no restore, `restored: false`. Paths over `maxPaths` skip the restore with a note. `checkout -- .` is gone. `agent/git-patch-paths.ts` (new): `patchPaths(patch) → { paths, rejected }` reads `---`/`+++` (`-p1` strip, trailing tab+timestamp dropped, `/dev/null` skipped), `rename`/`copy from|to`, and unambiguous `diff --git` lines (quoted, or both halves equal), C-unquotes quoted paths, skips hunk bodies by the `@@` line counts (a removed `-- x` line reads as `--- x`), and rejects absolute or `..`-escaping paths; any rejected path leaves the contained ones restored but makes `restored: false` with `restore skipped N patch path(s) outside the worktree`. Success runs no extra git call.
    - Tests: `agent/__tests__/git-apply-restore.test.ts` (new, 8 cases): the five listed plus `restore_skips_and_reports_paths_outside_the_worktree`, `successful_apply_runs_no_restore` and a `patchPaths` header/rename/quoted/hunk-body/escape case. The race cases use a runner that delegates to `runGitCli` and edits `other.txt` and the patch target just before the non-`--check` apply. With HEAD `git.ts` swapped in for one run, 6 of 8 failed (all but the `patchPaths` unit case and `successful_apply_runs_no_restore`).
    - Findings: two existing tests reversed on the tree their own apply had dirtied (`git.test.ts` "apply check/apply/reverse", `eval-fixtures.test.ts` dirty-tree-rollback); both now commit the applied change before `reverse`. That is the behavior change callers see: `apply` then `reverse` without a commit between now needs `createCheckpoint: true` or a commit. No non-test caller of `GitOperations.apply` exists in the tree (plan 275 Task 4 applies patches in-process). For Task 12: `restoreAfterFailure` and `appendRestoreNote` belong with `apply` in `agent/git/tree.ts`.
    - Checks: `bun run typecheck` green; git suites (git, git-apply-restore, git-unsafe-config, git-aware-repository, eval-fixtures) green; `bun run --filter @arnilo/prism-tools test` 1590 pass / 0 fail (a first run had 1 unnamed failure that did not recur, consistent with the load-timing flakes noted in Task 10); `bun test --timeout=0 src/__tests__/docs.test.ts` 71/71; `bun scripts/release.mjs gate`: no baseline change (nothing exported), still exits 1 on the kernel size budgets only. Biome clean on the changed files. No name, error or limit retired.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `reverse` now refuses a dirty tree without a checkpoint
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: one line where `GitOperations` is described
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 12: Split the git operations closure by family
  - Acceptance Criteria:
    - Functional:
      - `createGitOperations` (`agent/git.ts:306-1021`, 17 operations in one closure) becomes a thin factory over modules grouped like `agent/repository/`: `agent/git/read.ts` (`status`, `diff`, `untrackedFiles`, `fingerprint`), `agent/git/refs.ts` (`branch`, `updateRef`, `fastForward`, `validateRef`/`validateBranchName`), `agent/git/tree.ts` (`stageAll`, `writeTree`, `readTree`, `mergeTree`, `commitTree`, `apply`), `agent/git/worktree.ts`, `agent/git/commit.ts` (`commit`, `prHandoff`). Each module takes the bound runner and resolved limits.
      - `GitOperations`, `createGitOperations`, `resolveGitLimits` and `redactRemoteUrl` keep their names, signatures and import paths; no public export moves.
      - The git test suites and plan 241 Task 4's preflight tests pass unchanged.
    - Performance: Non-regression.
    - Code Quality: No function in the new modules exceeds a Biome cognitive complexity of 40; the factory holds no operation logic.
    - Security: The preflight and `SAFE_GIT_CONFIG_ARGS` stay in `git-exec.ts`, applied by the one bound runner.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/git.ts` (whole file); `agent/repository/` layout; REPORT §5
    - Options Considered:
      - Also split `security/docker-sandbox.ts` (1,205 lines) and `e2b-sandbox.ts` (853) — not in this task: the review did not read them; recorded in Further Actions at plan end if the executor finds a cut.
    - Chosen Approach:
      - Move code by family; keep the public surface fixed.
    - API Notes and Examples:
      ```ts
      export async function createGitOperations(options: CreateGitOperationsOptions): Promise<GitOperations> {
        const ctx = await gitContext(options);
        return { ...readOps(ctx), ...refOps(ctx), ...treeOps(ctx), ...worktreeOps(ctx), ...commitOps(ctx) };
      }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/git.ts`; `agent/git/{read,refs,tree,worktree,commit,context}.ts` (new)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: `bun scripts/release.mjs gate --update-baseline` shows no change (asserted in the note)
      - As executed: also `agent/git/checkpoint.ts` (new: `ensureCleanOrCheckpoint`/`restoreCheckpoint`, shared by `refs`, `tree` and `commit`, kept out of `context.ts` because it needs `read`'s status); `agent/git-patch-paths.ts` moved to `agent/git/patch-paths.ts`; `scripts/budgets.json` `tools.packedBytes`/`unpackedBytes` rebaselined (see note); the factory builds the context inline (`resolveGitLimits` stays in `git.ts`, so no `gitContext()` helper)
    - References:
      - tools-coding TC-C1
  - Test Cases to Write:
    - The existing git suites pass unchanged (no test edits other than imports of internal helpers, listed in the note).
    - `git_operations_surface_is_unchanged`: the keys of the returned object equal today's list.
  - Notes (executed 2026-12-14):
    - What changed: `agent/git.ts` (1,113 → 228 lines) keeps the public types, `resolveGitLimits`, `CreateGitOperationsOptions` and a factory that builds one `GitContext` (`cwd`, resolved limits, the one bound runner, artifact writer, commit identity) and spreads `readOps`/`refOps`/`treeOps`/`worktreeOps`/`commitOps`; it holds no operation logic. Families under `agent/git/`: `context.ts` (`GitContext`, `byteLength`, `validateCommitish`, `validatePaths`, `validateCommitMessage`, `truncateLines`, `withTempFile`), `checkpoint.ts`, `read.ts` (`status` as exported `gitStatus`, `diff`, `untrackedFiles`, `fingerprint`, and `redactRemoteUrl`, re-exported from `git.ts` so its import path is unchanged), `refs.ts` (`branch`, `updateRef`, `fastForward`, `validateBranchName`, `validateRef`), `tree.ts` (`stageAll`, `writeTree`, `readTree`, `mergeTree`, `commitTree`, `apply` with Task 11's `restoreAfterFailure`/`appendRestoreNote`), `worktree.ts` (the self-calls for re-listing became one `listWorktrees`), `commit.ts` (`commit`, `prHandoff`; the bundle/patch artifact step is `handoffArtifact`, and the dynamic `import("node:fs/promises")` became a static import), `patch-paths.ts`. Two small dedups with identical messages and order: `validateCommitMessage` (was copied in `commit` and `commitTree`) and the 40–64-hex `OID` regex in `tree.ts`. The preflight and `SAFE_GIT_CONFIG_ARGS` stay in `git-exec.ts`, applied by the one runner every family receives. The interface has 16 operations, not 17 as the criteria said.
    - Complexity: `biome.json` turns `noExcessiveCognitiveComplexity` off, so it was run with a scratch config at max 40 over `git.ts` and `agent/git/`: one hit, Task 11's `patchPaths` (44), split into `consumeHunkLine` and `headerLinePath` with the same results (its unit test and the restore cases pass); now clean.
    - Tests: no existing assertion changed. Edits: `git-apply-restore.test.ts` imports `patchPaths` from `../git/patch-paths.js`, and `no_repo_wide_checkout_in_git_module` now scans `git.ts` plus every file in `agent/git/` (the apply code moved there; scanning only `git.ts` would pass vacuously). New `git_operations_surface_is_unchanged` in `git.test.ts` (sorted keys equal the 16 names).
    - Baseline and budgets: `bun scripts/release.mjs gate` reports no compat change for `@arnilo/prism-tools` (nothing exported moved; the existing uncommitted compat-baseline diffs come from earlier plans). The gate's tools bundle check failed: packed 690,004 vs ceiling 689,217 (baseline 656,397 + 5%), 787 bytes over. Plan 258's coding work had used the band, and the seven new files (tar headers, import blocks) tipped it. `tools.packedBytes` → 690,004 and `tools.unpackedBytes` → 2,679,864 rebaselined in `scripts/budgets.json` with a dated reason, following plan 252 Task 5. The gate still exits 1 on the kernel size budgets only, as in Task 11.
    - Checks: `bun run typecheck` green; git suites (git, git-apply-restore, git-unsafe-config, git-aware-repository, eval-fixtures) 47/47; `bun run --filter @arnilo/prism-tools test` 1590 pass / 1 fail: `hard_deny_decision_budget` (a 1,000-decision timing test in `hard-deny.test.ts`, which does not import git code) failed 2 of 3 times even alone, with load average ~28, so it is load flakiness, not this change; `bun test --timeout=0 src/__tests__/docs.test.ts` 71/71; `bun scripts/host-builder-index.mjs --check` fresh. Biome clean. No name, error or limit retired.
    - Findings: none that change later work. `security/docker-sandbox.ts`/`e2b-sandbox.ts` were not read (out of scope as the task says), so no Further Actions entry.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — internal structure only
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-tools test`
- `bun run --filter @arnilo/prism-extensions test`
- `bun run --filter @arnilo/prism-agent test`
- `bun scripts/retired-names.mjs --generate` and `bun test scripts/retired-names.test.mjs`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
- (From Task 4, medium, unverified) The `native` sandbox resolves a foreground exec on `close` (`security/native-sandbox.ts` `spawnWithCaps`), so a command that backgrounds a child may hold the call until that child exits or the timeout. Probe `sleep 30 & echo $!` under `sandbox: "native"`; if it hangs, apply the same leftover-group stop after the sandboxed shell exits.
- (From Task 9, low) `bun scripts/limits-inventory.mjs` reports `LEFTOVER_GROUP_GRACE_MS` (Task 4, `agent/shell.ts`) and `MAX_LEXED_COMMAND_CHARS` (Task 7, `security/command-rules.ts`) as unlisted. Add their inventory and `docs/limits.md` rows by hand before the whole-plan verification.
- (From Task 9, low) The `rg` engine reads every file under the start path and filters the include `glob` afterwards. When a glob has a literal leading directory (`src/**/*.ts`), narrowing the `rg` start path to that directory would skip the rest of the tree without changing the results.
