# Phase 22 Part H — coding agent editing and navigation: a local filesystem sandbox, `docker` from config, edit checkpoints, `apply_patch`, LSP tools, stale writes, a repo map, and structured test failures

## Objectives

- Give `@arnilo/prism-tools/coding` a local sandbox that isolates the filesystem, not only the network. `native` runs commands in a fresh network namespace with `ulimit` caps and no filesystem isolation (`packages/tools/coding/src/security/native-sandbox.ts:268-283`, `filesystemIsolated: false`), and `sandbox: "docker"` cannot be chosen from JSON config: `buildAdapter` throws for it unconditionally (`src/sandbox.ts:51-55`). REPORT §7.3 row "A filesystem-isolating local sandbox".
- Let a host undo the agent's file edits per turn. Today the only "checkpoint" is `git stash push -u -m prism-git-checkpoint` on the user's own stash stack (`agent/git.ts:343-383`), taken only by git operations on a dirty tree, and `agent/coding-checkpoint.ts` is plan metadata, not file content. REPORT §7.3 row "Edit checkpoints and rewind".
- Add `apply_patch`, a multi-file edit that applies all hunks or none. `edit` changes one file per call. REPORT §7.3 row "`apply_patch`".
- Expose the language-server navigation the package already implements. `LanguageIntelligence` has `workspaceSymbols`, `definitions`, `references`, `hover`, `rename` and `diagnosticDelta` (`agent/language/types.ts:120-140`); only `diagnostics` is a tool (`agent/diagnostics-tool.ts`, registered at `src/index.ts:185-203`). Append the diagnostic delta to `edit`/`write`/`apply_patch` results. REPORT §7.3 row "LSP navigation as tools".
- Refuse a `write` or `edit` to a file that changed since this session last read it. The read-path set stores paths only, in one set per tool construction, not per session (`agent/read-path-set.ts:5-28`; `read.ts:575,608,693` add to it). REPORT §7.3 row "Stale-write detection".
- Add a `repo_map` tool: the file tree with each file's top-level declarations, bounded. REPORT §7.3 row "ripgrep with `.gitignore` by default; a repo-map tool" (the ripgrep half is plan 258 Task 9).
- Return structured test failures from `coding_check`. It returns capped output lines and an exit code (`agent/checks.ts:236-275`). REPORT §7.3 row "Structured test failures".
- Close the two remaining tools-coding feature bullets that no §7 row covers: a shipped PDF `DocumentReader` for `read` (the seam exists at `agent/read.ts:189-210,587-600`; the package wires none), and a notebook cell edit tool.

## Expected Outcome

- `sandbox: "local"` runs `shell` and background processes under bubblewrap on Linux or `sandbox-exec` (seatbelt) on macOS, or a host-named Landlock helper, with write access only to the coding roots, the temp directory and host-listed paths, no view of the user's home directory except host-listed read paths, and no network unless `local.network: "host"`. Its `capabilities.filesystemIsolated` is `true`; when no engine can start, `shell` is not registered and a `warn` note says why.
- `sandbox: "docker"` with a `docker` config block (digest-pinned image, optional executable, user, network) builds the existing Docker backend. Setup warns that changes are discarded at close by default. Opt-in export retains a bounded tar and metadata outside the roots.
- Every file mutation made by `write`, `edit`, `delete`, `move`, `apply_patch`, `rename_symbol` and `notebook_edit` records the file's prior bytes first. The `coding.checkpoints` service lists a session's checkpoints by run and tool call and rewinds to before any of them; a rewind refuses a file that changed after the checkpoint unless forced. The `coding:rewind` command calls it. The user's stash stack is never touched.
- `apply_patch { patch }` takes a unified diff over one or more files (modify, add, delete), checks every hunk against the current bytes before writing anything, writes every file atomically, and restores every file it wrote if a later write fails.
- With `language.servers` configured, one `code_nav` tool answers `definition`, `references`, `hover` and `symbols`, and `rename_symbol` applies a server rename through the same all-or-nothing writer after every target path passes the root and protected-path checks. `edit`, `write` and `apply_patch` results end with the new and resolved diagnostics for the files they changed.
- With `staleWrites: "refuse"` (off by default), `write` and `edit` refuse a file whose size or modification time differs from what this session's last `read` (or its own last write) saw, naming the file and telling the model to read it again. Reads are recorded per session and dropped on `session.closed`.
- `repo_map { path?, maxFiles?, maxBytes? }` returns a bounded outline: paths in `git ls-files` order (or the walk order outside git) with each file's top-level declarations from the language server when one serves the file, else from a linear lexical scan for TypeScript/JavaScript, Python, Go, Rust and Java.
- A check declared with `report: { format: "junit" | "tap" | "jest-json", path? }` returns `metadata.failures` (suite, test, file, line, message), counts, and a short failure list in the text; the raw output stays as today.
- `read` of a `.pdf` file returns its text when `read.documents.pdf` is on and the optional `pdf-parse` peer is installed; `notebook_edit` replaces, inserts or deletes one cell of an `.ipynb` file and keeps the file's JSON layout.

This plan implements roadmap **Phase 22 Part H** (the Phase 22 entry is written by plan 268 Task 2; Phase 22 does not exist in `roadmap.md` until that task lands). **Released after 0.15.0; no version bump or publish.** It changes one package (`@arnilo/prism-tools/coding`): new tools, config fields, a sandbox backend and a package service. It adds no hook, slot, primitive, `PackageAPI` member, host API or manifest field to the kernel, and creates or moves no package, so **there is no phase review task**; each task verifies its "builds on" claim in its Documentation Reviewed. Dependencies: plan **241** Tasks 3–4 (the hook resolves `~`, `@`, `file://` as the tools do; git refuses repository config that names a program), plan **242** Tasks 1–6 (atomic writes keep mode and links, `edit` splices bytes, protected paths, the container hook and sandbox close on dispose, stdin writes), plan **253** Tasks 3–4 (the kernel contained-path resolver the coding package uses for check and act), and plan **258** Tasks 4, 5 and 9 (`coding.file_changed` events and `requireReadBeforeWrite` from config, the guard keyed on `capabilities.filesystemIsolated`, ripgrep and `git ls-files` listing) must be in the tree first; each task names the one it builds on. Not in this plan (planned elsewhere): protected paths and the pointer to `guardrail-packs` for secret redaction in tool output (plan 242 Task 3); publishing `file_changed`/`permission_denied` as package events (plan 258 Task 4); ripgrep with `.gitignore` by default (plan 258 Task 9).

Code-reality findings recorded while drafting (2026-12-05, `86ca1fba` plus the uncommitted tree):

- **Roadmap out of scope, "Sandboxing or isolating package code. Packages are trusted, in-process code."** (`roadmap.md:2634`). Task 1 does not conflict with it: it isolates the commands a model asks `shell` to run, which the package already routes through a `SandboxAdapter` (`src/sandbox.ts`, `security/sandbox.ts:91-99`). Package code still runs in-process and unsandboxed. Task 1's README text says so in one sentence.
- **`apply_patch` does not build on `GitOperations.apply`.** The report's "builds on" is only partly right. `apply` (`agent/git.ts:710-782`) needs a git repository, refuses a dirty tree unless it stashes onto the user's stash stack (`ensureCleanOrCheckpoint`, `:343-366`), and on a failed apply without a checkpoint runs `git checkout -- .` (`:762-771`), which discards every uncommitted change to tracked files in the tree, not only the patch's. A coding agent's tree is normally dirty. No tool calls `apply` (`agent/git-tools.ts` registers only `git_status`, `git_diff`, `git_commit`, `git_pr_handoff`). Task 4 applies patches in-process with the `diff` package already in the bundle's dependencies (`packages/tools/package.json`, `"diff": "^9.0.0"`). The `git checkout -- .` fallback stays a hazard for library callers of `GitOperations.apply`; it is reported to the coordinator and not fixed here (no finding allocates it).
- **Edit checkpoints cannot build on `file_changed` alone.** The event fires after the write (`agent/write.ts:149`, `agent/edit.ts:287`), so it cannot capture the bytes before it. Task 3 captures pre-images inside `withFileMutationQueue` (`agent/file-mutation-queue.ts:46`), which every tool mutation already passes through, and uses the events only to label checkpoints.
- **The repo map cannot build on `IndexFacade`.** The facade and `RepositoryIndexBackend` serve `update`/`remove`/`status` and literal or semantic search hits (`agent/repository/indexed-search.ts:69-100,163-168`); there is no outline or symbol query. Task 7 builds on the language intelligence and the repository listing instead.
- **`LanguageIntelligence.rename` writes files itself** (`agent/language/intelligence.ts:328-347`, `applyWorkspaceEdit` at `:598-635`): it decodes with `readFile(abs, "utf8")`, writes each file in turn (not all-or-nothing), and is gated only by an `ExecutionPolicy` the package never passes. Task 5 splits it into compute and apply so the tool checks every path first.
- **Docker from JSON is possible.** `src/sandbox.ts:1-9` says a JSON config "cannot carry" a digest-pinned image and runner. `CreateDockerSandboxOptions` (`security/docker-sandbox.ts:144-165`) needs an absolute `docker` path, a digest-pinned `image`, a `sourceRoot`, a non-root numeric `user`, and an optional `network`; `runner` defaults to the CLI (`:1050`). All of them are JSON values. The container mounts the root read-only and works on a tmpfs copy (`buildCreateArgs`, `:273-276`), so edits stay in the container until `close({ export })` streams a tar to a host writer (`security/sandbox.ts:56-63`). The owner approved the Task 2 close behavior on 2026-12-23.

Owner decision for Task 6 (2026-12-24): stale-write refusal is **off** by default. A host turns it on with `staleWrites: "refuse"`.

Cost knobs: Task 3 writes one pre-image copy per mutated file per tool call (bounded by `checkpoints.maxBytes`, default 256 MiB per session; `checkpoints.enabled: false` writes none). Task 5's diagnostic delta adds up to `language.deltaSettleMs` (default 500 ms) of latency to each mutating call on a file a language server handles (`language.diagnosticsOnEdit: false` removes it). Task 1's bubblewrap or seatbelt wrapper adds one process spawn per command. No task adds a model call.

## Tasks

- [x] Task 1: `sandbox: "local"` — a filesystem-isolating local backend (bubblewrap, seatbelt, or a Landlock helper)
  - Acceptance Criteria:
    - Functional:
      - `CodingSandboxKind` gains `"local"`. New config block `local?: { engine?: "auto" | "bubblewrap" | "seatbelt" | "landlock"; network?: "none" | "host"; readPaths?: string[]; writePaths?: string[]; executable?: string }`. `engine: "auto"` (default) picks `bubblewrap` on Linux and `seatbelt` on macOS; `landlock` is used only when named and needs `executable` (the absolute path of a helper that takes landrun's flags). `bubblewrap` and `seatbelt` look up `bwrap` on absolute `PATH` entries and `/usr/bin/sandbox-exec` unless `executable` is set.
      - At setup the package runs one preflight per engine (`bwrap --die-with-parent --unshare-all --ro-bind / / true`; `sandbox-exec -p '(version 1)(allow default)' /usr/bin/true`; `<helper> --rox /usr -- /usr/bin/true` without `--best-effort`). A failed preflight, a missing executable, or an engine not available on the platform produces `warn` `sandbox "local" unavailable: <reason>; shell is not registered` and no `shell`, as every other backend does (`src/sandbox.ts:57-69`). It never falls back to an unsandboxed shell or to a weaker engine.
      - Each command runs in the resolved POSIX shell (plan 233 Task 2) inside the engine with this profile:
        - **bubblewrap**: `--die-with-parent --new-session --unshare-all` (plus `--share-net` only for `network: "host"`), `--ro-bind` of `/usr`, and `--ro-bind-try` of `/bin`, `/sbin`, `/lib`, `/lib64`, `/etc`, `/opt`; `--proc /proc`, `--dev /dev`, `--tmpfs /tmp`; `--bind` of each coding root and each `writePaths` entry at the same path; `--ro-bind` of each `readPaths` entry and each skill root; `--chdir <cwd>`; `HOME` set to the session's root. The user's home directory is not mounted unless a `readPaths`/`writePaths` entry names a path under it.
        - **seatbelt**: a generated profile `(version 1) (deny default)` allowing process exec and fork, `file-read*` on `/usr`, `/bin`, `/sbin`, `/System`, `/Library`, `/private/etc`, `/dev`, the roots, the skill roots and `readPaths`; `file-write*` on the roots, `writePaths` and the per-command `TMPDIR`; `network*` only for `network: "host"`. Paths are passed as profile parameters (`-D ROOT=…`), never spliced into profile text.
        - **landlock**: `--rox` for `/usr`, `/bin`, `/lib`, `/lib64`, `--ro` for `/etc`, the skill roots and `readPaths`, `--rw` for the roots, the temp directory and `writePaths`, and `--unrestricted-network` only for `network: "host"`.
      - `readPaths` and `writePaths` entries are absolute, exist at setup, contain no `..`, are realpath-resolved, and number at most 64 each; a bad entry fails `createAgent` naming the field and index. An entry equal to `/` or to the user's home directory itself fails the load (it would undo the isolation).
      - The backend's `capabilities` are `{ workspaceCoherent: true, filesystemIsolated: true, networkIsolated: network === "none", egressRestricted: network === "none", processIsolated: engine === "bubblewrap", privilegeIsolated: false }`. With plan 258 Task 5 in the tree, the guard's ask is not added for `local` (it keys on `filesystemIsolated`); the README states this trade.
      - The tree is coherent, so `read`, `write`, `edit`, `grep`, `glob`, `delete`, `move` stay host tools contained by the hard-deny hook (no exec per file call, unlike `native`); only `shell`, `shell_output` and background processes go through the backend. `startProcess` is implemented for bubblewrap and landlock (the wrapped process is a normal child) and for seatbelt.
      - The README names the one-sentence difference from the roadmap's out-of-scope line: this isolates commands the model runs, not package code.
    - Performance: one extra process exec per command (the engine wrapper), measured in the task note against `sandbox: "none"` on a 100-command loop; setup adds one preflight spawn.
    - Code Quality: one module `security/local-sandbox.ts` with an argv builder per engine as a pure function (tested without spawning), and a `DisposableSandbox` that reuses `native-sandbox.ts`'s env allow-list, ulimit wrapper, semaphore and redactor instead of copying them (factor the shared parts out if needed). The seatbelt profile is built from data, not string concatenation of paths.
    - Security: the host environment is not inherited (exact allow-list, `PATH` only by default, as `native`); `/proc` is a fresh mount under bubblewrap's PID namespace; no engine runs setuid by Prism. A command cannot widen its own profile: the profile is fixed at setup from host config, never from tool arguments. Isolation claims are tested by writing outside the roots and reading `~/.ssh` from inside the sandbox.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/sandbox.ts:1-101` (backend selection; `docker` always fails), `src/index.ts:151-183,338-348` (sandbox wiring, background processes, notes)
      - `packages/tools/coding/src/security/sandbox.ts:65-150` (`SandboxCapabilities`, `DisposableSandbox`), `security/native-sandbox.ts:150-191` (argv builder, ulimit wrapper), `:256-283` (truthful capabilities), `security/sandbox-coding-operations.ts`
      - `docs/coding-security.md:44` (native "does not isolate the filesystem")
      - bubblewrap (`/containers/bubblewrap`, fetched 2026-12-05): `--bind`, `--ro-bind`, `--ro-bind-try`, `--tmpfs`, `--proc`, `--dev`, `--die-with-parent` (`PR_SET_PDEATHSIG`), namespace options
      - Landlock (`/websites/landlock_io`, fetched 2026-12-05): `landlock_create_ruleset`/`landlock_add_rule`/`landlock_restrict_self` after `PR_SET_NO_NEW_PRIVS`; landrun (`/zouuup/landrun`, fetched 2026-12-05): `--ro`, `--rox`, `--rw`, `--rwx`, `--unrestricted-network`, `--best-effort` off by default
      - `roadmap.md:2634` (out of scope: sandboxing package code)
    - Options Considered:
      - Call the Landlock syscalls directly — rejected: Bun has no syscall binding without `bun:ffi` and native code in the package; a host-named helper keeps the package free of native code.
      - Make `native` isolate the filesystem with `unshare --mount` and bind mounts — rejected: it needs root or user namespaces plus hand-written mount setup that bubblewrap already does correctly and is packaged by every distribution.
      - Route file tools through the sandbox as `native` does — rejected: the tree is shared, so it costs execs for no containment gain; the hook already contains host file tools.
      - Mount the whole home read-only — rejected: it exposes `~/.ssh`, `~/.aws` and tokens to every command; toolchains under home are listed explicitly instead.
    - Chosen Approach:
      - One `local` backend with three engines selected at setup, a fixed profile from host config, host file tools, and fail-closed setup.
    - API Notes and Examples:
      ```jsonc
      { "root": "/srv/app", "sandbox": "local",
        "local": { "network": "none", "readPaths": ["/home/me/.bun"], "writePaths": ["/home/me/.cache/bun"] } }
      ```
      ```ts
      export function buildBubblewrapArgs(input: LocalSandboxProfile, command: readonly string[]): string[];
      export function buildSeatbeltProfile(input: LocalSandboxProfile): { profile: string; params: Record<string, string> };
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/security/local-sandbox.ts`: new (engines, preflight, adapter)
      - `packages/tools/coding/src/security/native-sandbox.ts`: share the native session, environment validation, limits, process lifecycle, semaphore and redactor through an engine-specific spawn wrapper
      - `packages/tools/coding/src/sandbox.ts`, `src/config.ts` (kind, `local` block, schema), `src/index.ts` (selection, notes; host file tools stay registered for `local`)
      - `packages/tools/coding/src/security/index.ts`: export `createLocalSandbox` and the builders
      - `packages/tools/coding/src/security/__tests__/local-sandbox.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive; regenerate with `bun scripts/release.mjs gate --update-baseline`, diff and attribution in the task note
      - `packages/hosts/host-builder/data/api.json`: regenerate with `bun scripts/host-builder-index.mjs` (tentative: if the index lists the security exports)
      - `packages/tools/coding/README.md`, `docs/coding-security.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.3 row "A filesystem-isolating local sandbox (bubblewrap or Landlock; seatbelt on macOS)"; tools-coding "Feature suggestions" bullet "Filesystem-isolating local sandbox"; plan 258 Task 5 (guard keyed on `filesystemIsolated`); plan 233 Task 2 (shell resolution)
  - Test Cases to Write:
    - `bubblewrap_args_bind_roots_and_hide_home` (pure): the argv binds the root read-write, has no bind of `$HOME`, and has `--unshare-all` without `--share-net`.
    - `seatbelt_profile_passes_paths_as_parameters` (pure): a root containing `")(allow default` appears only in `params`.
    - `landlock_args_have_no_best_effort` (pure).
    - `local_write_outside_roots_fails` (Linux, `bwrap` present; skipped and counted otherwise): `shell` writes to a read-only mount fail and attempts to write an unmounted sibling leave no host file. The proposed `/tmp/../$HOME` target resolves inside the writable coding root.
    - `local_cannot_read_ssh_dir` (Linux, `bwrap` present): `ls ~/.ssh` inside the sandbox fails and an existing host fixture at an absolute `.ssh/key` path is invisible.
    - `local_network_none_blocks_egress` (Linux, `bwrap` present).
    - `local_in_root_write_is_visible_to_read_tool`: coherence.
    - `missing_engine_withholds_shell_with_a_warning`: `executable` points at a missing file.
    - `read_path_equal_to_home_fails_the_load_naming_the_field`.
    - `local_capabilities_claim_filesystem_isolation`.
    - `seatbelt_engine_runs_on_macos` (darwin only; skipped and counted elsewhere).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a sandbox kind, a config block, exports
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: `sandbox: "local"` in Configuration, the engines, the profile, `readPaths`/`writePaths` for toolchains under home, the guard trade, and the out-of-scope sentence
      - `docs/coding-security.md`: a "Local filesystem sandbox" section beside the native backend
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-23)
    - Added `local` with the proposed Seatbelt option, bubblewrap and an explicit Landrun-compatible helper. Setup probes one executable and withholds the shell on failure. The host tool set keeps its containment checks and shares writes with foreground and background commands. Skill paths are captured once before the first spawn because the kernel rejects `skills.list()` during setup. The command cannot supply grants.
    - Reused the native session and added per-child cancellation so a timeout cannot kill another running command. Local rejects setuid/setgid engines, engines under writable paths, home ancestors, changed grant targets, comma-separated Landrun paths and Landlock preflight warnings. [Landrun](https://github.com/Zouuup/landrun) can warn about unsupported kernel restrictions even without best-effort mode.
    - Linux host, Bun 1.4.5, resolved `/bin/bash`, 100 sequential `true` commands per backend excluding setup. `none` took 306.95 ms and `local` took 1387.12 ms, an additional 10.80 ms per command for the wrapped execution path. Setup adds one preflight.
    - The new suite passed 11 tests with one macOS skip. Bubblewrap ran on the host because the outer sandbox blocks network namespace setup. Seatbelt and Landlock builders passed pure tests. No macOS host or Landrun executable was available. The tools suite passed serially with 1,818 passes, 55 skips and zero failures. Parallel reruns intermittently failed the existing hard-deny timing and batch search budget tests. Tools typecheck, Biome and the tools declaration compatibility check passed.
    - Regenerated the tools baseline with the release script's `runGates` API scoped to `@arnilo/prism-tools` after the release evidence check blocked the CLI. Eight additions cover three types, four builders and the factory. Three existing entries gained the kind, config block and selected shell operations. Updated the corresponding host-builder API entries from generated output. Left unrelated index drift untouched, so `--check` still reports `api.json`, `errors.json` and `examples.json`.
    - Repository checks remain blocked. Root typecheck reports SQLite binding errors in `store-sqlite` and its compilation excludes the coding package. Release evidence lacks Anthropic and Bedrock coverage and a PostgreSQL URL. A separate packaging check also reports kernel and package budget overruns. No release budgets or evidence were changed.

- [x] Task 2: `sandbox: "docker"` from JSON config (owner-gated close behavior)
  - Acceptance Criteria:
    - Functional:
      - New config block `docker?: { image: string; executable?: string; user?: string; network?: "none"; onClose?: "discard" | "export"; exportDir?: string }`. `image` must match the existing digest rule (`name@sha256:<64 hex>`, `IMAGE_DIGEST_RE`); `executable` defaults to `docker` found on absolute `PATH` entries (a Docker-CLI-compatible binary such as `podman` may be named); `user` defaults to `<uid>:<gid>` of the process and fails the load when that is root; `network` accepts only `"none"` from JSON (a custom network needs a host-built `browserEgress` attestation, which stays a library option).
      - `buildAdapter("docker", …)` calls `createDockerSandbox({ docker, image, sourceRoot: root, user, network: { mode: "none" } })`. The error at `src/sandbox.ts:54` is removed; `sandbox: "docker"` without a `docker` block fails closed with `warn` naming `docker.image`.
      - With plan 242 Task 5 in the tree, the hook checks container paths lexically against `/workspace` and the adapter is closed on agent dispose. At close, **owner decision (2026-12-23)**: `onClose: "discard"` (default) drops the container workspace and setup adds `warn` `docker workspace changes are discarded at close; set docker.onClose: "export" to keep them`; `onClose: "export"` passes `close({ export })` a writer that streams the bounded tar to `<exportDir>/<sandbox id>.tar` (`exportDir` absolute, outside the roots, required with `"export"`) and writes `<id>.json` with the export metadata. Applying the tar onto the root is not offered.
      - The README's backend table and `src/sandbox.ts`'s header no longer say JSON cannot select Docker.
    - Performance: container create and workspace import happen once per agent at setup (as `e2b`); no per-call change.
    - Code Quality: the config mapping is one function in `src/sandbox.ts`; no second Docker option table.
    - Security: the image is digest-pinned (no tag drift); `--pull=never`, `--read-only`, `--cap-drop=ALL`, non-root user and `--network=none` stay as `buildCreateArgs` sets them (`security/docker-sandbox.ts:254-282`); the export writer refuses a path inside the roots so a sandbox cannot overwrite workspace files through it.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/sandbox.ts:1-9,51-55`; `security/docker-sandbox.ts:144-198` (options, `validateImage`, `validateUser`), `:244-300` (`buildCreateArgs`), `:1038-1100` (`createDockerSandbox`), `security/sandbox.ts:56-63` (`SandboxCloseOptions.export`)
      - plan 242 Task 5 (container containment and dispose close)
    - Options Considered:
      - Keep Docker library-only — rejected: every option it needs is JSON, and the report's row asks for it.
      - Bind-mount the root read-write — rejected: it changes the Docker adapter's security model (read-only source, tmpfs workspace), which the adapter's capability claims rely on.
      - Apply the exported tar onto the root at close — rejected for this plan: it overwrites files the user changed meanwhile; offered to the owner only as an alternative.
    - Chosen Approach:
      - Map a small JSON block onto the existing factory; default to discard with a warning and support explicit export.
    - API Notes and Examples:
      ```jsonc
      { "root": "/srv/app", "sandbox": "docker",
        "docker": { "image": "ghcr.io/acme/dev@sha256:…", "onClose": "export", "exportDir": "/var/lib/prism/exports" } }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/sandbox.ts`, `src/config.ts`, `src/index.ts`
      - `packages/tools/coding/src/agent/shell.ts` and `src/security/docker-sandbox.ts` for shared executable lookup, validators and export error handling
      - `packages/tools/coding/src/__tests__/sandbox-config.test.ts`: new cases with a runner stub and a CLI fixture for agent disposal
      - `packages/hosts/host-builder/data/api.json`: generated `ToolsCodingConfig` entry
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive (`ToolsCodingConfig.docker`)
      - `packages/tools/coding/README.md`, `docs/coding-security.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.3 row "A filesystem-isolating local sandbox … `sandbox: "docker"` cannot be set from JSON config"; tools-coding "Feature suggestions" ("make `sandbox:"docker"` configurable from JSON (src/sandbox.ts:55 always fails closed)")
  - Test Cases to Write:
    - `docker_from_config_builds_the_adapter` (runner stub through `createDockerSandbox`'s `runner` seam, reached via a test-only option on `selectCodingSandbox`): the create argv has the image digest, `--network=none` and the non-root user. Fails today (always throws).
    - `docker_without_image_withholds_shell_naming_docker_image`.
    - `tag_only_image_fails_the_load`.
    - `root_user_default_fails_the_load` (process uid stubbed to 0).
    - `discard_default_adds_the_warning`; `export_writes_tar_and_metadata_outside_roots`; `export_dir_inside_root_fails_the_load`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config block, a backend reachable from config
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: Configuration (`docker`), "Hosted sandboxes" (close behavior)
      - `docs/coding-security.md`: Docker from config
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-23)
    - The owner chose discard with a warning by default and opt-in export. The authority-scoped JSON block uses the existing Docker factory, image and user validators, absolute PATH lookup and package command cap. A missing block withholds `shell` and warns about `docker.image`. An invalid image, root identity or unsafe export directory fails setup.
    - Agent disposal closes the adapter through the package lifecycle, which reports failures via `hook.error`. Export checks lexical and resolved roots at setup and close. It stages the bounded tar privately until both passes agree, then publishes the tar and JSON without overwriting existing files. This requires hard-link support in the host-controlled export directory. Nothing is applied to the checkout.
    - The Docker, E2B and sandbox config suites passed 42 tests with one gated live Docker skip. A stub runner checked create/import arguments and a CLI fixture exercised agent disposal. Tests also cover a redirected directory, mismatched export hashes and existing metadata. Tools typecheck and Biome passed.
    - The serial host tools run passed 1,825 tests with 55 skips and one failure in the previously intermittent scan-budget test. The affected file passed all 10 tests on an isolated host rerun. The parallel sandbox run timed out after 300 seconds. The serial sandbox run hit restrictions on local listeners and child writes.
    - The scoped tools declaration check passed. The sole baseline change adds `readonly docker?: { readonly image: string; readonly executable?: string; readonly user?: string; readonly network?: "none"; readonly onClose?: "discard" | "export"; readonly exportDir?: string; }` to `ToolsCodingConfig`. Updated its generated host-builder entry. The index check still reports unrelated drift in `api.json`, `errors.json` and `examples.json`.
    - Root typecheck remains blocked by SQLite binding types. The docs suite passed 74 tests and failed example compilation, including missing `fetch.preconnect` and SQLite type errors. The release CLI still lacks Anthropic and Bedrock coverage and PostgreSQL evidence, so baseline generation and verification used `runGates` scoped to the tools package.

- [x] Task 3: Edit checkpoints and rewind, without the user's stash
  - Acceptance Criteria:
    - Functional:
      - New config `checkpoints?: { enabled?: boolean; dir?: string; maxBytes?: number; keep?: "session" | "none" }` (defaults: enabled, `dir` = `<os.tmpdir()>/prism-coding-checkpoints/<agent instance id>`, `maxBytes` 256 MiB per session, `keep: "none"`, which deletes a session's checkpoints on `session.closed`). `dir` is absolute and outside every root; a `dir` inside a root fails the load.
      - Before any tool mutation of a file (`write`, `edit`, `delete`, `move` both sides, `apply_patch`, `rename_symbol`, `notebook_edit`), inside `withFileMutationQueue`, the package stores the file's current bytes and mode under a content hash (or records "absent") once per tool call. The record is `{ checkpointId: toolCallId, sessionId, runId, turn, tool, files: [{ path (root-relative), before: sha256 | "absent", after?: sha256 }] }`, with `turn` taken from the package's `turn.started` observer and `after` filled from the tool's own write.
      - The `coding.checkpoints` service: `list(sessionId) → CheckpointSummary[]` (newest first, paths and counts, no content) and `rewind(sessionId, checkpointId, { force? }) → { restored: string[]; refused: { path; reason }[] }`. A rewind restores, newest first, every file touched by that checkpoint and every later one in the session to its `before` state (writing bytes and mode back, or deleting an `absent` file). A file whose current hash is not the `after` of the last checkpoint that touched it (changed by `shell`, a human, or another session) is refused unless `force: true`.
      - A rewind is a host action: the command `coding:rewind <checkpointId>` and the service; no model tool. Restored writes go through the same atomic writer and are themselves recorded as one checkpoint, so a rewind can be undone.
      - When a session passes `maxBytes`, its oldest checkpoints are dropped and an `info` status note says how many; a rewind to a dropped checkpoint fails with `checkpoint_expired`.
      - Edits made by `shell` are not captured; the README and the command's output say so.
      - With checkpoints on, git tools never stash: `createCheckpoint` stays a library option of `GitOperations` but the package's git tools stop passing it (`git_commit` on a dirty tree then fails with today's message instead of stashing). Recorded in the changelog.
    - Performance: one read and one content-addressed write per mutated file per call (identical bytes are stored once); the write happens on the mutation path before the tool writes, so its latency is measured in the task note for a 1 MiB file.
    - Code Quality: one module `src/checkpoints.ts` (store, capture, rewind) and one capture call in `file-mutation-queue.ts` reached through an optional capture hook set by the package; the library tools keep working without it.
    - Security: checkpoint files are created `0600` in a `0700` directory; content never appears in events, notes or `inspect()`; checkpoints are keyed by session id and a rewind for another session's id fails with `checkpoint_not_found` (the service checks the caller's session). A restore path is re-checked against the roots and protected paths before it is written.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/git.ts:343-383` (stash checkpoint), `agent/coding-checkpoint.ts:1-40` (plan metadata, not file content)
      - `agent/file-mutation-queue.ts:46` (`withFileMutationQueue`), `agent/write.ts:132-150`, `agent/edit.ts:233-287` (events after the write), `agent/lifecycle-events.ts` (`FileChangedEvent` has `toolCallId`)
      - `src/hooks/types.ts:186` ("Every `AgentEvent["type"]` is additionally an observe hook"), `src/contracts-protocol.ts:315-327` (`turn` events carry `runId` and `turn`)
      - plan 258 Task 4 (`coding.file_changed` package events)
    - Options Considered:
      - Keep `git stash` — rejected: it writes the user's stash stack and only works in a repository.
      - A shadow git repository per workspace — rejected: it needs git, copies untracked build output unless ignore rules are mirrored, and costs a commit per call.
      - Capture from `file_changed` events — rejected: they fire after the write.
      - Snapshot the whole tree per turn — rejected: cost grows with the repository, not with the edit.
    - Chosen Approach:
      - Pre-images captured in the one mutation queue every tool uses, content-addressed and bounded per session, with a host-only rewind that refuses files changed since.
    - API Notes and Examples:
      ```ts
      const checkpoints = prism.services.consume<CodingCheckpointService>("coding.checkpoints");
      const list = await checkpoints.list(sessionId);
      await checkpoints.rewind(sessionId, list[2].checkpointId); // undo that call and every later one
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/checkpoints.ts`: new
      - `packages/tools/coding/src/agent/file-mutation-queue.ts`: optional capture hook
      - `packages/tools/coding/src/agent/write.ts`, `edit.ts`, `delete.ts`, `move.ts`: pass the tool call id to the capture
      - `packages/tools/coding/src/agent/git-tools.ts`: gate the stash parameter with `allowStash` on the Git tool factory
      - `packages/tools/coding/src/config.ts`, `src/index.ts` (service, command, `turn.started` and `session.closed` observers)
      - `packages/tools/coding/src/agent/atomic-write.ts`, `src/sandbox.ts` and `src/security/sandbox-fs-operations.ts`: restore bytes and modes through the selected backend
      - `packages/tools/coding/src/__tests__/checkpoints.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive (`CheckpointSummary`, `CodingCheckpointService`, config and Git options). Refresh the corresponding host-builder API entries.
      - `packages/tools/coding/README.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
      - `apps/prism-agent/src/host/coding.ts`: no new host wiring. Verify its suite and update the generated schema, sandbox enum expectation, JSONL fixture and eval report pins.
    - References:
      - REPORT §7.3 row "Edit checkpoints and rewind per turn"; tools-coding "Feature suggestions" bullet "Undo/checkpoint of agent edits"
  - Test Cases to Write:
    - `rewind_restores_bytes_and_mode_of_an_edit`.
    - `rewind_deletes_a_file_the_agent_created`.
    - `rewind_of_an_earlier_call_also_undoes_later_calls`.
    - `file_changed_by_shell_after_the_checkpoint_is_refused_without_force`.
    - `rewind_is_itself_a_checkpoint`.
    - `user_stash_stack_is_untouched`: `git stash list` is the same before and after a session of edits (fails today when a git tool stashes).
    - `checkpoints_are_dropped_past_max_bytes_with_a_note`.
    - `session_close_deletes_checkpoints_by_default`.
    - `other_session_cannot_rewind`.
    - `checkpoint_dir_inside_root_fails_the_load`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a service, a command, config, and git tools no longer stash
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: "Checkpoints and rewind" (cost: one pre-image per file per call, the default that avoids it, shell edits not captured), "Services provided", "Commands"
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Added; Changed (no stash)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-23)
    - File tools call `mutate` under the path lock after validation. A per-call hook carries the session and turn, reuses the edit buffer and commits only successful changes. Both sides of a move are captured before rename. Recursive deletes retain undo records for completed unlinks. Directory operations track files only. Future tools in Tasks 4, 5 and 9 must use the same hook and register their names with `installCheckpoints`.
    - Private per-session SHA-256 blobs have reference counts and a 256 MiB default retention budget. Metadata stays in memory. Default cleanup observes session close asynchronously. `keep: "session"` retains history until agent disposal. The command takes its session from the host and the trusted service partitions records by the supplied session ID. Rewind checks the current roots, protected paths and last content, restores each affected path once and records the successful subset as one undoable call.
    - Package Git commits omit the stash option by default. A real repository test verified a pre-existing stash, unrelated dirty file and HEAD were unchanged. The standalone factory and `GitOperations` retain the option.
    - Local 1 MiB write benchmark on Bun 1.4.5 under the temporary directory, alternating plain and checkpointed writes with unique pre-images. After three warmups per variant, 20 samples each gave median 1.56 ms plain and 6.54 ms checkpointed, about 4.98 ms added.
    - The tools declaration gate passed with four additive changes and no removals. Added `CheckpointSummary`, `CodingCheckpointService`, `ToolsCodingConfig.checkpoints?` and `GitToolsOptions.allowStash?`. Updated the matching host-builder API entries. The full index check still reports existing drift in `api.json`, `errors.json` and `examples.json`.
    - Reference host suite passed 133 tests with one live skip. Refreshed the stale local sandbox enum and generated schema, pinned event sequence numbers and normalized generated trace IDs. The changed Git tool schema affects token estimates. Verified the new eval pins with repeated host runs using the fixture page. The sandbox DNS refusal produces a different report.
    - Tools typecheck, Biome and all 13 checkpoint tests passed. Root typecheck remains blocked by ten SQLite binding errors. The release CLI still requires Anthropic and Bedrock coverage and PostgreSQL conformance evidence. The tools baseline was generated and verified with scoped `runGates`.
    - The first full tools run passed 1,839 tests with 55 skips and the previously intermittent scan-budget failure. The final run passed 1,837 with 55 skips and three failures in hard-deny timing, descriptor cleanup and OOXML timing. A serial rerun of the four affected files passed 47 of 48. Only the hard-deny timing check remained above budget (67.5 ms versus 50 ms for 1,000 reads). It passed on the first tools run. No threshold was changed. Live Docker and E2B runs were skipped.

- [x] Task 4: `apply_patch` — a multi-file edit that applies all hunks or none
  - Acceptance Criteria:
    - Functional:
      - New tool `apply_patch { patch: string }` (registered unless `readOnly`; `effects: ["write"]`), accepting a unified diff of up to `ceilings.patchFiles` files (default 64) and `maxPatchBytes` (default 1 MiB). It is parsed with `parsePatch` from `diff` (9.x). Each file entry is a modify (`--- a/x` / `+++ b/x`), an add (`--- /dev/null`), or a delete (`+++ /dev/null`); a rename (different old and new names) is refused with `apply_patch: renames are not supported; use move`.
      - Every hunk of every file is applied in memory with exact context by the tool's own fitter (amended 2026-12-24, see Notes) before anything is written. A hunk is taken at its stated line, or at the only other place it fits; several places refuse the patch. If a hunk does not fit, the tool returns an error naming the file and the first hunk header that did not fit, and writes nothing. A modify of a missing file, or an add of an existing file, is refused the same way.
      - Files are read and written as bytes with the rules of plan 242 Task 2: a file that is not valid UTF-8 or has a NUL in its first 8 KiB is refused; each file keeps its own line endings.
      - Writes run in path order through the atomic writer (plan 242 Task 1), each under `withFileMutationQueue`, with all target paths' queues held for the duration so no other tool interleaves. If a write fails, every file already written is restored from the in-memory original (or deleted for an add), and the error says which file failed and that the rest were restored.
      - The hard-deny hook learns the paths: `targets.ts` gains a `apply_patch` entry that extracts the old and new file names from the `patch` argument (one `parsePatch` call, bounded by `maxPatchBytes`), strips `a/`/`b/`, and checks them as write targets (root containment and protected paths). A patch the hook cannot parse is denied with `apply_patch denied: patch could not be parsed`.
      - The result lists each file with `+added -removed` line counts and, with Task 5, the diagnostic delta; `file_changed` events and Task 3 checkpoints are recorded per file.
    - Performance: one read and one write per file; parsing is linear in the patch size; `fuzzFactor: 0` keeps hunk fitting to jsdiff's exact-context scan.
    - Code Quality: `agent/apply-patch.ts` holds parse, check and apply; the multi-file write-with-rollback is a separate function `writeFilesAllOrNothing` that Task 5's `rename_symbol` reuses. `GitOperations.apply` is not used (see header).
    - Security: every path in the patch passes the same hook as `write`; `/dev/null` is the only absolute path accepted; a path with `..`, an absolute path, or a path through a symlink out of the root is denied by the contained-path resolver (plan 253). Patch text never appears in a deny reason.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/git.ts:710-782` (`apply`: clean tree or stash, `git checkout -- .` on failure), `agent/git-tools.ts` (no tool calls `apply`)
      - `packages/tools/coding/src/agent/edit.ts`, `edit-diff.ts:9` (`import * as Diff from "diff"`), `agent/atomic-write.ts`, `agent/file-mutation-queue.ts`
      - `packages/tools/coding/src/targets.ts:26-40,93-109` (`PATH_ARG_KEYS`), `src/hard-deny.ts`
      - jsdiff v9.0.0 (`/kpdecker/jsdiff/v9.0.0`, fetched 2026-12-05): `parsePatch`, `applyPatch` returns `false` when a hunk cannot be fitted, `fuzzFactor`, `autoConvertLineEndings`
    - Options Considered:
      - Expose `GitOperations.apply` as a tool — rejected: needs git, a clean tree or the user's stash, and its failure path discards unrelated uncommitted changes.
      - `git apply --check` then `git apply` without the clean-tree rule — rejected: needs a repository, and the hook would still have to parse paths from the patch.
      - Codex's `*** Begin Patch` envelope format — rejected: unified diff is what models and `git diff` produce, and the parser is already a dependency.
    - Chosen Approach:
      - In-process parse and fit of every file first, then an all-or-nothing write with in-memory rollback, with the hook reading the paths from the patch.
    - API Notes and Examples:
      ```json
      { "name": "apply_patch", "arguments": { "patch": "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n-export const x = 1;\n+export const x = 2;\n …" } }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/apply-patch.ts`: new
      - `packages/tools/coding/src/agent/index.ts` (`createCodingTools` registers it; exports), `agent/limits.ts` (`DEFAULT_MAX_PATCH_BYTES`, `patchFiles` ceiling)
      - `packages/tools/coding/src/targets.ts`, `src/hard-deny.ts`, `src/protected-paths.ts` (classify `apply_patch` as a write tool)
      - `packages/tools/coding/src/agent/__tests__/apply-patch.test.ts`: new; `src/__tests__/hard-deny.test.ts`: new cases
      - `packages/extensions/approval/src/index.ts`: none expected (it reads `coding.targets`); its tests must stay green
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive
      - `packages/tools/coding/README.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
      - `apps/prism-agent/src/host/coding.ts`: check any tool-list assertion in its scenarios and update it
    - References:
      - REPORT §7.3 row "`apply_patch`: multi-file atomic edit"; tools-coding "Feature suggestions" bullet "`apply_patch` multi-file atomic edit"
  - Test Cases to Write:
    - `two_file_patch_applies_both`.
    - `second_file_hunk_mismatch_writes_nothing`: the first file is unchanged on disk.
    - `write_failure_restores_earlier_files`: the second write is made to fail (read-only file); the first file is back to its original bytes.
    - `add_and_delete_entries_work`; `rename_entry_is_refused`.
    - `crlf_file_keeps_its_endings`.
    - `patch_path_outside_root_is_denied_by_the_hook`; `patch_touching_dotenv_asks` (plan 242 protected paths).
    - `unparseable_patch_is_denied`.
    - `concurrent_edit_waits_for_the_patch`: an `edit` on the same file queued during the patch sees the patched bytes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new tool
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: the tool table row, limits, "Hard denies" (paths read from the patch)
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24)
    - `agent/apply-patch.ts` parses with `parsePatch` and fits hunks itself: `applyPatch` converts line endings only when a file has one kind, and does not say which hunk failed. `agent/multi-file-write.ts` holds `writeFilesAllOrNothing`; `file-mutation-queue.ts` gained `queueMutations`. The hook and the tool read a patch through one parser. Works on the host, in `native` and in containers. Off in `readOnly`, and not registered beside a `write` or `edit` with custom operations and no patch backend (ACP).
    - Hunk placement was tightened after review: the first version took the nearest match and could change the wrong function while reporting success. Moved hunks are now listed in the result.
    - Also refused: absolute paths, file modes, links, a change outside its hunk (`parsePatch` skips such lines silently), and one path used as a file and as a directory. A failed write that cannot be undone keeps that file's checkpoint.
    - A read-only target does not fail in the atomic writer (it renames), so it is refused up front, and the rollback test uses a read-only directory.

- [x] Task 5: LSP navigation tools, `rename_symbol`, and the diagnostic delta on edits
  - Acceptance Criteria:
    - Functional:
      - With `language.servers` configured (the existing gate, `src/index.ts:187-188`), the package registers `code_nav { operation: "definition" | "references" | "hover" | "symbols", path?, line?, column?, query? }` (`effects: ["read"]`). Lines and columns are 1-based in arguments and output (LSP's 0-based positions are converted, as `formatDiagnostic` does at `diagnostics-tool.ts:63-65`). `symbols` takes `query` and calls `workspaceSymbols`; the others need `path`, `line`, `column`. Results are `path:line:col` lines (hover: the text, capped at 8 KiB), at most `maxResultsPerQuery`, with locations outside the roots dropped and counted.
      - `rename_symbol { path, line, column, newName }` (`effects: ["write"]`, not registered with `readOnly`). `LanguageIntelligence` gains `prepareRename(loc & { newName }) → LanguageWorkspaceEdit` (compute only); `rename` keeps its signature and calls `prepareRename` then its own apply. The tool computes the edit, checks every target file in-tool with the same containment and protected-path checker the hook uses (`createPathCheck`, internal; not on the `coding.targets` service), refuses the whole rename if any file is outside or `deny`-protected, asks (returns a tool error telling the model the rename needs approval) if any is `ask`-protected, and applies all files through Task 4's `writeFilesAllOrNothing`.
      - `code_nav` and `rename_symbol` are added to `PATH_ARG_KEYS` (`path`), so the hook checks the starting file.
      - New config `language.diagnosticsOnEdit` (default `true` when servers are configured) and `language.deltaSettleMs` (default 500, max 5,000). After `edit`, `write`, `apply_patch` or `rename_symbol` changes a file a server handles, a wrapper around the tools calls `diagnosticDelta` (which resends changed text itself) for the changed files (at most 16 per call) and appends `Diagnostics: +N new, -M resolved` with up to 20 new lines. A server error or timeout appends nothing and never fails the edit. The previous view per file is kept per session.
      - Language servers keep running on the host, outside any sandbox, with the existing `warn` (`src/index.ts:189-191`).
    - Performance: navigation is one LSP request per call; the delta adds at most `deltaSettleMs` per mutating call on a served file, and `diagnosticsOnEdit: false` removes it (stated in the README).
    - Code Quality: one tool module `agent/code-nav-tool.ts` sharing the per-cwd language handle with `diagnostics` (the handle map at `src/index.ts:192-203` becomes one map of `LanguageIntelligence` per cwd); `applyWorkspaceEdit`'s utf8 read-and-write loop is replaced by the all-or-nothing writer so it inherits plan 242 Task 2's byte rules.
    - Security: server commands still come only from host config; the model supplies positions and names only. A rename cannot write outside the roots or to a protected path because every file is checked before any write; this closes the gap where `rename` was gated only by an `ExecutionPolicy` the package never passes (`intelligence.ts:598-616`).
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/language/types.ts:120-164`, `language/intelligence.ts:195-262,300-347,598-660`
      - `packages/tools/coding/src/agent/diagnostics-tool.ts:1-110`, `src/index.ts:185-226,308-326`
      - `packages/tools/coding/src/agent/diagnostics.ts` (`DiagnosticDelta`, normalized diagnostics)
    - Options Considered:
      - One tool per operation (`lsp_definition`, `lsp_references`, …) — rejected: each tool's schema is sent every turn; one `code_nav` with an `operation` enum carries the same capability for one schema.
      - Let `rename` keep writing files itself — rejected: not all-or-nothing, utf8-lossy, and unchecked against roots.
      - Run the delta asynchronously and report it on the next call — rejected: the model acts on the result it gets now.
    - Chosen Approach:
      - Expose what `LanguageIntelligence` already does through one read tool and one write tool, and attach a bounded delta to mutating results.
    - API Notes and Examples:
      ```json
      { "name": "code_nav", "arguments": { "operation": "references", "path": "src/a.ts", "line": 12, "column": 8 } }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/code-nav-tool.ts`: new (`code_nav`, `rename_symbol`)
      - `packages/tools/coding/src/agent/language/types.ts`, `language/intelligence.ts` (`prepareRename`; apply through the shared writer)
      - `packages/tools/coding/src/agent/edit.ts`, `write.ts`, `apply-patch.ts`: an optional `afterWrite` diagnostics callback
      - `packages/tools/coding/src/targets.ts` (keys; a path-check function on the service), `src/index.ts`, `src/config.ts`
      - `packages/tools/coding/src/agent/__tests__/code-nav-tool.test.ts`: new (with the fake LSP server the language tests already use, tentative: confirm under `agent/__tests__`)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive (`LanguageIntelligence.prepareRename`, config)
      - `packages/tools/coding/README.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.3 row "LSP navigation as tools … diagnostic delta appended to `edit`/`write` results"; tools-coding "Feature suggestions" bullet "LSP navigation tools"
  - Test Cases to Write:
    - `definition_returns_one_based_location`.
    - `references_outside_roots_are_dropped_and_counted`.
    - `symbols_query_uses_workspace_symbols`.
    - `rename_touching_a_file_outside_the_root_writes_nothing`.
    - `rename_touching_dotenv_is_refused_as_needing_approval`.
    - `rename_applies_all_files_or_none`.
    - `edit_result_carries_new_diagnostics`; `server_timeout_does_not_fail_the_edit`; `diagnostics_on_edit_off_adds_no_wait`.
    - `no_language_servers_registers_no_nav_tools`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — two tools, config fields, edit result text
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: tool rows, `language.diagnosticsOnEdit` and `deltaSettleMs` with the latency cost
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24)
    - `code_nav`, `rename_symbol` (`agent/code-nav-tool.ts`) and the delta (`agent/diagnostic-delta.ts`, a wrapper in `cwdTools`) share one server handle per directory (`agent/language/handle.ts`). A worktree's servers stop when no open session is bound to it.
    - Docker and E2B register none of the language tools. `diagnostics` was registered there before, and read the host's `/workspace` instead of the container's. Behavior change, in the changelog.
    - Servers publish in stages, so the result has two more lines than planned: `N that may be older than this change` and `N no longer reported so far`. `+N new` is used only against a sure baseline. Diagnostics are compared without their line numbers.
    - Fixed in the existing LSP code on the way: server start and abort races, request ids, stale open documents, URIs with `@ ( )`, overlapping and CRLF text edits, retriable server errors.
    - Checked against the real typescript-language-server by hand; the committed tests use the fake server.

- [x] Task 6: Stale-write detection on a per-session read record
  - Acceptance Criteria:
    - Functional:
      - The package keeps a read record per session: `path → { size, mtimeMs }`, set by a successful `read` (all three add sites, `read.ts:575,608,693`) and by the session's own successful `write`/`edit`/`apply_patch`/`rename_symbol`/`notebook_edit` (after the write), bounded at 4,096 paths per session (oldest dropped), and deleted on `session.closed`. It replaces the single shared `ReadPathSet` the tools are built with; plan 258 Task 4's `requireReadBeforeWrite` reads the same record (a path is "read" when it has an entry).
      - New config `staleWrites?: "refuse" | "off"` (default `"off"`, owner decision 2026-12-24). With `"refuse"`, `write` and `edit` of an existing file that has an entry whose `size` or `mtimeMs` differs from the file's current `stat` return an error `Refusing <op> to <path>: the file changed since you last read it. Read it again.` and write nothing. A file with no entry is not refused by this rule.
      - `force: true` (already in the schema when `requireReadBeforeWrite` is on, `write.ts:91-98`) also bypasses this check; the schema gains `force` when `staleWrites` is `"refuse"`.
      - Sandbox file tools (`native`, container backends) record and compare through the sandbox `stat` they already make.
    - Performance: one `stat` per guarded write (the tools already `stat` for mode after plan 242 Task 1, so the check reuses it); memory is bounded per session.
    - Code Quality: `agent/read-path-set.ts` becomes the per-session record (still named `ReadPathSet`), keyed by `ToolExecutionContext.sessionId`; the persistence helper (`createReadPathSetPersistence`) persists paths only as before. No second structure.
    - Security: the record holds paths and numbers, never content; a session cannot see or clear another session's record.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/read-path-set.ts:1-100`, `agent/read.ts:243,575-693`, `agent/write.ts:42-100`, `agent/edit.ts:91-160`
      - plan 258 Task 4 (`requireReadBeforeWrite` from config)
    - Options Considered:
      - Hash content on read and compare on write — rejected: a full read per guarded write; size plus mtime catches the cases that matter (formatters, the user's editor, `shell`).
      - Refuse only `write` — rejected: an `edit` whose `oldText` still matches can still overwrite a concurrent change in the same region; the report asks for both.
    - Chosen Approach:
      - Size and mtime per session, refuse on difference, `force` to override.
    - API Notes and Examples:
      ```jsonc
      { "root": "/srv/app", "staleWrites": "refuse", "requireReadBeforeWrite": true }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/read-path-set.ts`, `read.ts`, `write.ts`, `edit.ts`, `apply-patch.ts`
      - `packages/tools/coding/src/config.ts`, `src/index.ts` (one record per agent, `session.closed` cleanup)
      - `packages/tools/coding/src/agent/__tests__/stale-write.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: `ReadPathSet` changes shape (record with stat values); regenerate and attribute; the old method names go through `bun scripts/retired-names.mjs --generate` if any is removed
      - `packages/tools/coding/README.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.3 row "Stale-write detection"; tools-coding "Feature suggestions" bullet "Stale-write detection"; tools-coding TC-D9 (`requireReadBeforeWrite` unreachable, fixed by plan 258 Task 4)
  - Test Cases to Write:
    - `write_after_external_change_is_refused`: read, change the file with `shell` (or `fs` in the test), then `write` fails and the file keeps the external change.
    - `edit_after_external_change_is_refused`.
    - `own_write_updates_the_record`: two successive edits without a read in between succeed.
    - `force_bypasses_the_check`.
    - `records_are_per_session`: session B's read does not clear session A's stale state.
    - `session_close_drops_the_record`.
    - `stale_writes_off_allows_the_write`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field and a new refusal
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: `staleWrites`, the refusal text, `force`
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24)
    - `staleWrites` is off by default (owner). It covers `write`, `edit`, `notebook_edit` and `apply_patch` (modify and delete), under the path lock, sharing one record per session with `requireReadBeforeWrite`. With both off, tool names, descriptions and schemas are unchanged and no extra `stat` runs.
    - `ReadPathSet` was changed in place instead of adding `ReadRecord`: `add(path, stat?)`, `stat`, `delete`, at most 4,096 paths. A guarded host `write` makes two stats, not one.
    - A forced partial edit of a stale file keeps the old record, so the next unforced change is refused again.
    - `rename_symbol`, `delete` and `move` are not guarded.

- [x] Task 7: `repo_map` — a bounded outline of the repository
  - Acceptance Criteria:
    - Functional:
      - New read tool `repo_map { path?, maxFiles?, maxBytes? }` (defaults 400 files, 32 KiB; ceilings 4,000 and 256 KiB under `ceilings`). It lists files under `path` (default the cwd) with the repository listing plan 258 Task 9 builds (`git ls-files` in a work tree, the bounded walk otherwise), skipping read-protected paths (plan 242 Task 3) and binary files by extension.
      - For each listed file it prints the path and its top-level declarations, one per line, as `  <kind> <name> :<line>`. The source is the language server's `textDocument/documentSymbol` (a new `documentSymbols(file)` on `LanguageIntelligence`, top level only) when a configured server handles the file; otherwise a lexical outline for `.ts/.tsx/.js/.mjs/.cjs`, `.py`, `.go`, `.rs`, `.java` that scans line starts (`export`, `function`, `class`, `interface`, `type`, `const`, `def`, `func`, `fn`, `struct`, `enum`, `trait`, `impl`, `public class`…) with character comparisons, no backtracking regular expression. Other files are listed without declarations.
      - Output stops at `maxBytes` or `maxFiles`, ending with `[repo_map truncated: N more files]`; files are read only up to 256 KiB each for the lexical scan.
      - `repo_map` is added to `PATH_ARG_KEYS` (`path`) and is available in `readOnly` mode and in sandbox modes (lexical scan through the sandbox read operations; no language server there).
    - Performance: one listing plus one bounded read per file shown; the scan is linear in bytes read; at most `repository.maxConcurrency` files read at once (plan 258 Task 4 wires the option).
    - Code Quality: the outline extractor is a pure module `agent/repository/outline.ts` with a table of per-language line prefixes as data; no tree-sitter or other parser dependency.
    - Security: same containment and protected-path skips as `grep`; declarations are names and line numbers only, no bodies.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/repository/indexed-search.ts:29-168` (no outline query on `IndexFacade`)
      - `packages/tools/coding/src/agent/git-aware-repository.ts:178` (`createGitAwareRepositoryOperations`), `agent/repository/walk.ts`, `glob.ts`
      - `packages/tools/coding/src/agent/language/intelligence.ts:195-230` (request pattern for a new LSP method)
      - plan 258 Task 9 (listing through `git ls-files`/ripgrep)
    - Options Considered:
      - tree-sitter grammars — rejected: a native or WASM dependency per language for an outline the lexical scan gives for the common languages.
      - Rank files by a reference graph (Aider's PageRank map) — rejected for this task: needs a parse of every reference; recorded as a later improvement if the plain map is not enough.
      - Build on `IndexFacade` — rejected: it has no outline API (header finding).
    - Chosen Approach:
      - Listing plus LSP document symbols when available, a lexical outline otherwise, all bounded.
    - API Notes and Examples:
      ```text
      src/agent/apply-patch.ts
        function applyPatchFiles :41
        function writeFilesAllOrNothing :88
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/repo-map-tool.ts`, `agent/repository/outline.ts`: new
      - `packages/tools/coding/src/agent/language/types.ts`, `language/intelligence.ts` (`documentSymbols`)
      - `packages/tools/coding/src/agent/index.ts` (both tool sets), `src/targets.ts`, `src/config.ts` (ceilings), `agent/limits.ts`
      - `packages/tools/coding/src/agent/__tests__/repo-map.test.ts`, `agent/repository/__tests__/outline.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive
      - `packages/tools/coding/README.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.3 row "ripgrep with `.gitignore` by default; a repo-map tool" (ripgrep half: plan 258 Task 9); tools-coding "Feature suggestions" ("a repo-map/outline tool on the `IndexFacade` seam")
  - Test Cases to Write:
    - `typescript_outline_lists_exports_with_lines`; `python_go_rust_java_outlines` (table-driven).
    - `outline_scan_is_linear`: a 256 KiB line of `export ` repeated finishes under 50 ms.
    - `lsp_document_symbols_win_when_a_server_serves_the_file` (fake server).
    - `protected_files_are_skipped`.
    - `output_is_truncated_at_max_bytes_with_a_count`.
    - `repo_map_in_read_only_mode`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new tool
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: tool row, limits
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24)
    - `agent/repo-map-tool.ts` and a pure lexical scanner, `agent/repository/outline.ts` (TypeScript/JavaScript, Python, Go, Rust, Java). `LanguageIntelligence.documentSymbols` is new. Servers get at most 2 s per call, then a 60 s pause: a silent server first cost 15 s on every call.
    - Protected files are matched below every root that holds them, as the hook does. Registered in `readOnly` too.
    - Default and ceiling: 400 files and 32 KiB; `ceilings.repoMapFiles` 4,000 and `repoMapBytes` 262,144.

- [x] Task 8: Structured test failures from `coding_check`
  - Acceptance Criteria:
    - Functional:
      - `NamedCheckDefinition` (`agent/checks.ts:26-34`) gains `report?: { format: "junit" | "tap" | "jest-json"; path?: string }`. `junit` and `jest-json` read the host-declared `path` (relative, and inside the check's `cwd`; required for those formats) after the check exits; `tap` parses the check's stdout. The report is read up to 8 MiB, `junit` up to 2 MiB.
      - The parsers produce `{ total, passed, failed, skipped, failures: [{ suite?, test, file?, line?, message }] }`: JUnit `<testsuite>/<testcase>` with `<failure>`/`<error>` (message attribute or text, `file`/`line` attributes when present); TAP 13/14 `not ok N - name` lines with a YAML diagnostic block's `message`, `at`/`file`/`line`; Jest/Vitest JSON `testResults[].assertionResults[]` with `failureMessages`.
      - The tool result's `metadata.report` holds that object with at most 100 failures and each `message` capped at 2 KiB; the text starts `N failed, M passed, K skipped` and lists up to 10 failures as `file:line suite › test: first message line`, then the capped raw output as today. A missing or unparseable report adds `metadata.reportError` (`report_missing`, `report_invalid`) and the result is otherwise today's.
      - The report file is deleted before each run (so a stale report is never read) only when it is inside the check's `cwd`.
      - The JUnit parser uses the optional `fast-xml-parser` peer (already in the bundle's `peerDependencies`, version set by plan 252), imported dynamically; when it is missing, `junit` checks report `report_unavailable` and setup adds an `info` note.
    - Performance: one bounded file read and parse per check run; parsers are linear.
    - Code Quality: parsers live in `agent/check-reports/{junit,tap,jest-json}.ts` with one shared result type; `checks.ts` calls one `readCheckReport` function.
    - Security: the report path comes from host config only and is contained; XML parsing disables entity expansion (`processEntities: false`) and DOCTYPE; failure messages are passed through the tool redactor like other output.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/checks.ts:1-60,177-280`; `src/config.ts:124-125,217` (`checks` config)
      - `packages/tools/package.json` (`fast-xml-parser` optional peer); plan 252 (the `fast-xml-parser` advisory upgrade)
    - Options Considered:
      - Parse failures from free-form output with patterns — rejected: every runner prints differently; the three formats are what runners emit for machines.
      - A hand-written XML parser for JUnit — rejected: XML has enough edge cases (CDATA, entities) that the bundle's existing parser is safer.
    - Chosen Approach:
      - Host-declared report formats, parsed after the run, bounded, beside the existing output.
    - API Notes and Examples:
      ```jsonc
      { "checks": { "test": { "file": "/usr/local/bin/bun", "args": ["test", "--reporter=junit", "--reporter-outfile=.prism-junit.xml"],
                              "report": { "format": "junit", "path": ".prism-junit.xml" } } } }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/check-reports/junit.ts`, `tap.ts`, `jest-json.ts`, `index.ts`: new
      - `packages/tools/coding/src/agent/checks.ts`, `src/config.ts` (schema for `report`)
      - `packages/tools/coding/src/agent/__tests__/check-reports.test.ts`: new (fixtures for each format)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive
      - `packages/tools/coding/README.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.3 row "Structured test failures (JUnit, TAP, Bun JSON) from `coding_check`"; tools-coding "Feature suggestions" bullet "Structured test failures"
  - Test Cases to Write:
    - `junit_report_yields_failures_with_file_and_line`.
    - `tap_stdout_yields_failures`; `jest_json_yields_failures`.
    - `stale_report_is_deleted_before_the_run`.
    - `missing_report_keeps_the_raw_result_and_names_the_error`.
    - `junit_entity_expansion_is_off`: a billion-laughs fixture parses without expansion.
    - `report_path_outside_cwd_fails_the_load`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a check config field and result metadata
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: `checks.<name>.report`, examples for Bun, Vitest/Jest and `node --test`
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24)
    - `agent/check-reports/` parses `junit`, `tap` and `jest-json`. The old report is deleted before the run. Live `bun test` JUnit and `node --test` TAP runs are in the tests.
    - `junit` is read up to 2 MiB, not 8: XML parsing blocks the event loop for about 0.3 to 0.8 s of CPU per MiB. Reports past that (about 11,000 tests) are `report_invalid`, and the text says why. Owner may want this raised.
    - The report path is contained by the check's `cwd` only, which host config chooses, not by the roots.
    - Text is cut at whitespace before the session redactor runs, so no partial token is left. A secret with spaces or several lines can still show in part.
    - A DOCTYPE with internal entities is parsed without expansion; an external one is refused.
    - Behavior change: a relative `checks.<name>.cwd` resolves against the root or the session's worktree, not the process directory.

- [x] Task 9: PDF text through `read`, and `notebook_edit`
  - Acceptance Criteria:
    - Functional:
      - New config `read?: { documents?: { pdf?: boolean; maxInputBytes?: number } }` (default off). When on, the package passes a `DocumentReader` (`agent/read.ts:196-210`) that extracts PDF text with the optional `pdf-parse` peer (already in the bundle's `peerDependencies`), imported dynamically on the first PDF read; `maxInputBytes` default 32 MiB. Without the peer, setup adds `info` `read.documents.pdf needs the optional pdf-parse peer` and `read` of a PDF behaves as today.
      - New tool `notebook_edit { path, operation: "replace" | "insert" | "delete", cellId?, index?, cellType?: "code" | "markdown", source? }` (registered unless `readOnly`; `effects: ["write"]`, in `PATH_ARG_KEYS`). It reads the `.ipynb` JSON (nbformat 4), addresses a cell by `id` or by 0-based index, replaces its `source` (clearing `outputs` and `execution_count` for a code cell), inserts a new cell with a fresh `id` after it, or deletes it, and writes the file with the indentation it detected and its trailing newline, through the atomic writer and the mutation queue (so Task 3 checkpoints and Task 6 stale checks apply). A file that is not nbformat 4 JSON is refused.
    - Performance: PDF extraction runs once per read up to the size cap; a notebook edit is one read and one write.
    - Code Quality: the PDF reader is a thin adapter in `agent/document-readers/pdf.ts`; `notebook_edit` is `agent/notebook-edit.ts`. Neither imports the work package.
    - Security: PDF parsing runs only on files the hook allowed `read` to open; extracted text is capped by the read tool's existing output limits. `notebook_edit` never executes a cell.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/read.ts:189-248,587-600` (`DocumentReader` seam); `packages/tools/package.json` (`pdf-parse` optional peer)
      - `packages/tools/work/src/document-reader/` (the work package's PDF parser, for the extraction call shape)
    - Options Considered:
      - Import the work package's `createDocumentReader` — rejected: it pulls the work subpath's whole reader and pool into the coding package for one format.
      - Edit notebooks with `edit` on raw JSON — rejected: models break the JSON escaping of `source` lines; a cell-level tool keeps the file valid.
    - Chosen Approach:
      - A small opt-in PDF adapter on the existing seam, and a cell-level notebook tool on the existing write path.
    - API Notes and Examples:
      ```jsonc
      { "root": "/srv/app", "read": { "documents": { "pdf": true } } }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/document-readers/pdf.ts`, `agent/notebook-edit.ts`: new
      - `packages/tools/coding/src/agent/index.ts`, `src/config.ts`, `src/index.ts`, `src/targets.ts`
      - `packages/tools/coding/src/agent/__tests__/notebook-edit.test.ts`, `agent/__tests__/pdf-reader.test.ts`: new (the PDF test is skipped and counted when the peer is absent)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive
      - `packages/tools/coding/README.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - tools-coding "Feature suggestions" last bullet ("a shipped PDF `DocumentReader`; notebook cell edit")
  - Test Cases to Write:
    - `pdf_read_returns_text_when_enabled`; `pdf_read_without_peer_notes_and_falls_back`.
    - `notebook_replace_clears_outputs`; `notebook_insert_and_delete_by_id`; `notebook_keeps_indentation_and_trailing_newline`; `non_nbformat4_is_refused`.
    - `notebook_edit_outside_root_is_denied_by_the_hook`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field and a new tool
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: `read.documents`, the `notebook_edit` row
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24)
    - PDF text comes from `agent/document-readers/pdf.ts` in one worker per file (`pdf-worker.ts`), stopped on abort or after 30 s. The first version parsed on the main thread and a small crafted PDF froze the host. **Memory is still not bounded:** an 800 KB file reached about 2 GiB. The option is off by default and the README says to leave it off for hostile PDFs.
    - `offset`, `limit` and `findText` do not apply to a PDF, so text past 50 KB cannot be read. `DocumentReader` gained an optional `accepts(path)`, so other files are not loaded for the reader.
    - `notebook_edit` replaces only the addressed cell's bytes.

- [x] Task 10: An example and the reference host
  - Acceptance Criteria:
    - Functional:
      - New example `examples/coding-edit-loop.ts` on the mock provider: `apply_patch` on two files, a stale-write refusal, `coding:rewind` of the patch, and `repo_map`. It runs under the examples gate with no secret.
      - `apps/prism-agent/src/host/coding.ts` keeps its suite green with the new tools; if its scenarios assert the tool list, they list `apply_patch`, `repo_map`, `notebook_edit` (and `code_nav`/`rename_symbol` when a scenario configures servers). The host does not turn on `sandbox: "local"` (its tests must run where `bwrap` is absent).
    - Performance: the example finishes in under 5 s on the mock provider.
    - Code Quality: the example uses only public exports.
    - Security: the example writes only inside a temp root.
  - Approach:
    - Documentation Reviewed:
      - `examples/README.md`, `scripts/e2e-coverage.json`, `src/__tests__/docs.test.ts` (`examples_demos_run_to_completion_and_emit_no_secret`)
      - `apps/prism-agent/src/host/coding.ts:1-70`
    - Options Considered:
      - No example — rejected: probe 9 needs one under the execution gate for new tools.
    - Chosen Approach:
      - One example covering the edit loop.
    - API Notes and Examples:
      ```bash
      bun examples/coding-edit-loop.ts
      ```
    - Files to Create/Edit:
      - `examples/coding-edit-loop.ts`: new; `examples/README.md` (one line); `scripts/e2e-coverage.json` (row)
      - `packages/hosts/host-builder/data/examples.json`: regenerate with `bun scripts/host-builder-index.mjs`
      - `apps/prism-agent/src/scenarios/` (tentative: only if a tool-list assertion exists)
    - References:
      - Probe 9 and 11 of `.claude/skills/create-plan/references/prism.md` §3
  - Test Cases to Write:
    - `examples_demos_run_to_completion_and_emit_no_secret` passes with the new example.
    - `bun run --filter @arnilo/prism-agent test` passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — an example
    - Docs pages to create/edit:
      - `examples/README.md`: one line
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24)
    - `examples/coding-edit-loop.ts` runs and prints the expected result. The gate test `examples_demos_run_to_completion_and_emit_no_secret` cannot reach it: the examples' type emit fails first on 31 errors in other files (Bun `fetch` and SQLite types). None is in this example or the coding package.
    - Reference host suite: 133 pass, 3 live skips, 0 fail. The three new default tools raise its mock token estimates by about 1,250 per coding request, so the eval pins were renewed. The eval test now mocks `playwright-core` itself, because its result depended on whether `cli.test.ts` ran first. `UNUSED_CODING_TOOLS` lists the new tools.

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-tools test`
- `bun run --filter @arnilo/prism-extensions test`
- `bun run --filter @arnilo/prism-agent test`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- PDF text is off by default and its memory use is not bounded. The 30 s limit and a worker keep the host responsive, but an 800 KB file reached about 2 GiB.
- JUnit reports are read up to 2 MiB instead of the planned 8 MiB, because XML parsing holds the event loop.
- Check reports are cut before the redactor runs. No partial token is left, but a secret with spaces or several lines can show in part.
- `code_nav` hover text is not filtered by protected paths. It can quote types or values from a protected file.
- Language tools do not run in Docker or E2B. `diagnostics` was registered there before, but read the wrong tree.
- With servers that publish in stages, an edit's result often says "may be older" or "no longer reported so far" instead of a firm count, and a clean edit can take the whole `deltaSettleMs` (500 ms).
- The three tools added by default cost about 2,500 characters of schema per request. The recorded budget went from 10,000 to 11,500 characters.
- `coding-standard` judges `rename_symbol` by its starting file only.
- Putting back a deleted hard-linked file after a later failure makes it a separate file.
- Nothing ran in a real Docker or E2B sandbox, or on macOS.
- Whole-plan verification (2026-12-24), on a tree shared with other unfinished plans:
  - `packages/tools`: 2,045 pass, 55 skip, 3 fail on the final code, at load average 25. The three are load-sensitive: `hard_deny_decision_budget` (the code from before this plan also exceeds its 50 ms at that load), `search stops at the scan budget like the host walk` (fails about one run in three) and the browser test `release_gate_refuses_a_download_it_did_not_ask_about` (passes alone). An earlier full run, before the last refactor, had no failure. `tsc` is clean.
  - `packages/extensions`: 2,102 pass, 230 skip, 0 fail. `apps/prism-agent`: 133 pass, 3 skip, 0 fail. `examples/coding-edit-loop.ts` runs.
  - Root `bun run test`: 6 of 10 stages red. From this plan and fixed here: one unnamed swallowed error, a `node` spawn in a test, ten functions over the complexity ratchet (38, back to the recorded 28), and two sync calls (8, back to 6).
  - Still red and shared with this plan: export count (2,015 for prism-tools against 1,875; this plan added 22), package sizes, and the host-builder eval lock (it pins the indexes, and the skill changed too). They need one rebaseline when the open plans land.
  - Still red and not from Tasks 4–10: non-null assertions in the coding package (147 against 139, the same count before Task 4), the SQLite typings that stop `build:core` and with it the build-race suites, provider coverage and PostgreSQL evidence in the release gate, retired names, the host import allow-list, and 7 limits not in the inventory.

## Further Actions

- **P2: Bound PDF memory.** Extract PDFs in a child process with an OS memory limit. Why: A PDF under 1 MiB can take about 2 GiB in the host process. The option is off by default.
- **P2: Redact check reports before they are cut.** Pass the session redactor to `coding_check` so it runs on the raw report fields. Why: A secret with spaces or several lines can still show in part. Needs new API.
- **P2: Decide the JUnit report bound.** Keep 2 MiB, or parse in a worker and go back to the planned 8 MiB. Why: Reports past about 11,000 tests are not read. Owner decision.
- **P2: Tell path trackers about the new coding tools.** Teach `context-files` (nested files), the memory system's touched paths and triggers, and the wiki context which files `apply_patch`, `rename_symbol`, `notebook_edit` and `code_nav` touch. Why: They read `args.path` of a fixed tool list, so a patched file brings in no nested instructions or memory cues.
- **P2: Let guardrail packs see the files of a rename.** Judge every file `rename_symbol` will change, not only its `path`. Why: The language server picks the files, so `coding-standard` cannot protect test files from a rename.
- **P3: Read a PDF past its first 50 KB.** Support `offset` or a page range for documents in `read`. Why: The rest of a long PDF cannot be reached.
- **P3: Match protected paths below every root in `grep` and `glob`.** Use the same rule as `repo_map`. Why: With a root nested in `root`, an exact-path entry may be missed. Seen in the code, not reproduced.
- **P3: Run the new tools in real Docker and E2B sandboxes.** One gated live leg each for `apply_patch`, `notebook_edit`, `repo_map` and stale writes. Why: The tests run the real scripts through the host shell only.
- **P3: Make two load-sensitive coding tests stable.** `hard_deny_decision_budget` and `search stops at the scan budget like the host walk`. Why: Both fail on a loaded machine. The second has no known cause.
