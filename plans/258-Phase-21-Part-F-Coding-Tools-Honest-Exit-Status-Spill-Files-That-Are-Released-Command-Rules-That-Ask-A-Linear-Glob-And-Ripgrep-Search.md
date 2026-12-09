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

- [ ] Task 1: A command killed by a signal is a failure
  - Acceptance Criteria:
    - Functional:
      - `waitForChildProcess` and `onExit` (`agent/shell.ts:255-285`) keep the `signal` argument of the child's `exit` event, and the local `BashOperations.exec` returns `{ exitCode, signal }` (`signal?: NodeJS.Signals`; optional on the `BashOperations` type so host backends keep compiling).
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
      - `packages/tools/coding/src/agent/shell.ts`
      - `packages/tools/coding/src/agent/__tests__/shell-signal.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive (`signal?`); regenerate with `bun scripts/release.mjs gate --update-baseline`, diff in the task note
      - `packages/tools/coding/README.md` (shell result), `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - tools-coding TC-D6; probe `p6.ts`
  - Test Cases to Write:
    - `signal_kill_is_an_error_result` (probe first): `kill -SEGV $$` returns an error naming `SIGSEGV`. Fails today.
    - `nonzero_exit_keeps_todays_result`.
    - `abort_and_timeout_keep_their_messages`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — shell result for signalled commands; an optional result field
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: shell results (signal, exit code, container `128 + n`)
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: Foreground spill files live per session, can be read, and are deleted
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
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — where spill files go; a config limit
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: shell output spill, its budget and lifetime
      - `docs/limits.md`: `maxSpillBytesPerSession`
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: Background records, spill files and descriptors are released with their session
  - Acceptance Criteria:
    - Functional:
      - `OutputAccumulator.finish()` (`agent/output-accumulator.ts:95-100`) closes the spill file descriptor once the last write is done; later reads open the file by path.
      - `killSession` (`agent/shell-background.ts:253-258`) calls `cancelOwned(sessionId, { release: true })` and then, for every record the session owned in each registry (running or finished), removes the record from `host.sessions` and calls `record.accumulator.cleanupTempFile()`.
      - Background spill files go to the session's spill directory from Task 2, so Task 2's directory removal also covers a file a crashed cleanup left.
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
      - `packages/tools/coding/src/agent/__tests__/shell-background-release.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive (`BackgroundProcesses.dispose`)
      - `packages/tools/coding/README.md`, `packages/tools/CHANGELOG.md`
    - References:
      - tools-coding TC-D8; probe `p10.ts`
  - Test Cases to Write:
    - `session_closed_releases_records_and_spill_files` (probe first): after `session.closed`, the registry holds no record for the session and the `prism-proc-*.log` is gone. Fails today.
    - `finish_closes_the_descriptor`: the fd count returns to its start value.
    - `agent_dispose_disposes_registries`.
    - `other_sessions_records_survive`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — record lifetime; a `dispose` member
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: background process lifetime
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: Smaller gaps — leftover children, deleting a root, events and `requireReadBeforeWrite` from config
  - Acceptance Criteria:
    - Functional:
      - **Leftover children.** After a local foreground command's shell exits (`agent/shell.ts:327`), the tool signals its process group (`SIGTERM`, then `SIGKILL` after 2 s) if any member is still alive, and appends `[N background process(es) stopped; use shell_background to keep a process running]`. The group is the spawned shell's (spawned `detached`, `:303-309`). Container backends are unchanged (their exec ends with the container process).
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
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field, two package events, shell and delete behavior
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: `requireReadBeforeWrite`, the two events, leftover-children rule, root deletion refusal
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: The guard asks whenever the sandbox does not isolate the filesystem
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
      - `packages/tools/coding/src/index.ts`
      - `packages/tools/coding/src/__tests__/guard.test.ts`: new cases
      - `packages/tools/coding/README.md` (`guard` row), `docs/coding-security.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - tools-coding TC-S5
  - Test Cases to Write:
    - `native_sandbox_shell_asks`: fails today.
    - `isolated_backend_adds_no_ask`: a stub backend with `filesystemIsolated: true`.
    - `policy_package_still_takes_over_under_native`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the guard's scope
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`, `docs/coding-security.md`: the guard applies to `native`
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Security (behavior-changing)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: Delete the dead coding approval policy and the area's duplicates
  - Acceptance Criteria:
    - Functional:
      - `packages/tools/coding/src/security/approval.ts` (146 lines, `createCodingApprovalPolicy`, no caller but its test) and its test are deleted. `createCodingApprovalPolicy` is already in `scripts/retired-names.json:3667`.
      - `docs/coding-security.md:72-83` (the `approve`, `approvalCacheScope`, `approvalTimeoutMs` rows and the caching paragraph) and `docs/limits.md:558`, `:782` (`DEFAULT_APPROVAL_TIMEOUT_MS`, `MAX_APPROVAL_CACHE_ENTRIES`) are removed; `scripts/limits-inventory.json:6275-6290` loses the two rows (regenerated by its script if one exists).
      - `hasShellMetacharacters` (`security/command-rules.ts:83-87`): its regex has `\\n` (backslash then `n`) where a newline was meant. With the dead policy gone, the review in this task lists every caller of `evaluateCommandRules` without `denyMetacharacters: false`; if none is left, the metacharacter option and `hasShellMetacharacters` are deleted (with their exports, baseline and sweep); if one is left, the regex is fixed to `\n` with a test.
      - `isMissingPathError` exists once (`agent/mutation-path.ts:13`, `agent/file-mutation-queue.ts:20`).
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
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — removed exports
    - Docs pages to create/edit:
      - `docs/coding-security.md`, `docs/limits.md`, `packages/tools/coding/README.md`: remove the dead policy and alias
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: Command rules ask, allow, and match per simple command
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
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive (`lexShellCommand` if exported for tests)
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
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — what rules decide and match
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`, `docs/coding-security.md`: per-command matching, the three decisions, advisory without a sandbox
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: A linear glob matcher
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
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — same results, bounded time
    - Docs pages to create/edit:
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: Host `grep` uses ripgrep when present, `git ls-files` in a repository, and reads files concurrently
  - Acceptance Criteria:
    - Functional:
      - **ripgrep.** When `rg` is found on an absolute `PATH` entry at setup (`repository.ripgrep: "auto" | "off"`, default `"auto"`), the literal and regex search modes run `rg --json` with argv only: `--fixed-strings` for literal, `-i` for case-insensitive, `-C <n>`, `--max-filesize <maxFileBytes>`, `--glob` for each include/exclude, `--hidden` only with `includeHidden`, `--no-follow`, `--`, the pattern, the start path. Results are mapped to the same `RepositorySearchMatch` shape; caps (`maxMatches`, `maxScanBytes` approximated by stopping the stream at the cap, the deadline, abort) end the process. Regex syntax differences between `rg` (Rust regex) and JS are stated in the tool description; a pattern `rg` rejects falls back to the JS path for that call, and the result metadata says `engine: "js"`.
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
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — search engine, ignore rules, a config field
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: `repository.ripgrep`, ignore behavior, `maxConcurrency`
      - `docs/limits.md`: the `maxConcurrency` row
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 10: `edit` computes one patch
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
    - References:
      - tools-coding TC-P3
  - Test Cases to Write:
    - `edit_runs_one_line_diff`: a counting diff stub sees one call. Fails today (three).
    - `edit_outputs_unchanged` over the existing fixtures.
    - `queue_is_released_before_the_diff`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Changed (performance)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: A failed `GitOperations.apply` never discards changes it did not make
  - Acceptance Criteria:
    - Functional:
      - Today a failed apply with no checkpoint runs `git checkout -- .` (`packages/tools/coding/src/agent/git.ts:761-771`). For `action: "reverse"` no clean-tree check runs at all (`ensureCleanOrCheckpoint` is called only for `"apply"`, `:740-743`), so a reverse patch that passes `--check` but fails to apply on a dirty tree discards every uncommitted change to tracked files. For `"apply"` the tree was clean at the status check, but edits made between that check and the failure (another tool call, the user's editor) are discarded the same way. Found while drafting plan 275 (coordinator note 2026-12-05); no area report lists it.
      - `reverse` goes through the same `ensureCleanOrCheckpoint` gate as `apply`: a dirty tree without `createCheckpoint` is refused with the existing `GitError` text.
      - On failure without a checkpoint, the restore touches only the paths named in the patch (parsed from its `diff --git` / `---`/`+++` headers, contained to the worktree). `git apply` is all-or-nothing by default, so the restore normally has nothing to do; it is kept as a guard and runs `git checkout -- <paths>` for those paths only. `checkout -- .` is removed.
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
    - References:
      - `REPORT §6.2` (coding library code without a tool caller); found while drafting plan 275 Task 4 (which applies patches in-process and does not call `GitOperations.apply`)
  - Test Cases to Write:
    - `reverse_on_dirty_tree_is_refused`: an uncommitted edit to a tracked file plus `apply({ action: "reverse" })` throws; fails on today's code, which proceeds.
    - `failed_apply_keeps_unrelated_uncommitted_edits`: a file edited after the status check (simulated through a runner that edits between `--check` and `apply`) keeps its edit after a failed apply; fails while `checkout -- .` remains.
    - `failed_apply_restores_only_patch_paths`.
    - `restore_failure_is_reported`: a runner whose `checkout` fails yields `restored: false` with its stderr.
    - `no_repo_wide_checkout_in_git_module`: source scan of `git.ts`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `reverse` now refuses a dirty tree without a checkpoint
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: one line where `GitOperations` is described
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 12: Split the git operations closure by family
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
    - References:
      - tools-coding TC-C1
  - Test Cases to Write:
    - The existing git suites pass unchanged (no test edits other than imports of internal helpers, listed in the note).
    - `git_operations_surface_is_unchanged`: the keys of the returned object equal today's list.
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
