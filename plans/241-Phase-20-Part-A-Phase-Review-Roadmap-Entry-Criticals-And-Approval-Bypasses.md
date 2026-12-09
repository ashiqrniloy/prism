# Phase 20 Part A — phase review, the Phase 20 roadmap entry, the critical findings and the approval bypasses

## Objectives

- Review the contracts the whole of Phase 20 touches before any of its plans changes code, and write the Phase 20 roadmap entry (0.15.0 hardening).
- Close the six critical findings of the 2026-12-05 non-memory review and the two approval bypasses in the kernel's resume path:
  - **tools-coding TC-S1.** The `tool.call` root check resolves a path with `resolve(cwd, value)` (`packages/tools/coding/src/targets.ts:105`), while `read`, `write` and `edit` resolve it with `resolveToCwd` (`packages/tools/coding/src/agent/path-utils.ts:69`), which expands `~/`, strips a leading `@` and converts `file://`. `read {path:"~/.ssh/id_rsa"}` and `write {path:"file:///home/u/.bashrc"}` pass the hook.
  - **tools-coding TC-S2.** The git runner disables hooks, the pager and the credential helper (`packages/tools/coding/src/agent/git-exec.ts:59-70`) but honours repo-local config. A `write` to `.git/config` that sets `core.fsmonitor`, then `git_status`, runs a host command with no shell and no ask.
  - **ext-policy S1 / host-builder-app S1** (one defect). `.prism/hooks.json` carries its own allow-list (`allowCommands`, including `"all"`) and secret `env` refs (`packages/extensions/hooks-json/src/index.ts:120-124`), and the reference host passes the workspace file whole as package config (`apps/prism-agent/src/host/coding.ts:19-24`). A cloned repository runs its commands on the first session.
  - **ext-orchestration W1.** Resuming a routed or gated workflow rebuilds the ready set from indegree (`packages/extensions/workflows/src/run/main.ts:405-412`), so a branch the route or gate never selected runs.
  - **ext-policy G2.** The audit exporter exports the first k records of a page cut by `maxBytes` (`packages/extensions/governance/src/policy/audit-export.ts:345`) but saves the page's `nextCursor` (`:459`). The rest of the page is lost and the chain still verifies.
  - **stores-knowledge SK-S1 + SK-S2.** `applyRetention({ candidates })` deletes any tenant's session and reads holds under the caller's scope only (`packages/extensions/store-sqlite/src/lifecycle.ts:100-159`, `packages/extensions/store-postgres/src/lifecycle.ts:112-157`); `deleteSession` ignores legal holds (`store-sqlite/src/persistence.ts:768-775`, `store-postgres/src/persistence.ts:872-904`).
  - **kernel-run S1 + K1.** A resumed `allow_once` matches by call id for the whole resumed run (`src/agent-session/session/assemble.ts:120-137`), so a provider that repeats `call_0` gets one approval executed three times. Two handles resuming one suspension both run the approved tool before either appends (`src/agent-session/session.ts:819-866`).

## Expected Outcome

- `roadmap.md` has a Phase 20 entry (Parts A–L, plans 241–252) and an Order line; the review's findings are recorded in Task 1's note and, where they change a later Phase 20 plan, named for that plan.
- The coding package's root check and its tools resolve every path argument with the same function, so a prefix the tool expands is the path the hook checks.
- No git operation of the coding package runs a program named by repo-local config, and the package's tools cannot write under a `.git` directory.
- A hooks file read from a workspace can define hooks but cannot authorise commands or name secrets; command pins come only from host code and cover the bytes of workspace scripts they run.
- A resumed superstep workflow runs only the nodes the checkpoint recorded as ready, the interrupted nodes and the released node.
- The audit exporter exports every record of the source exactly once, whatever `maxBytes` is.
- Retention and `deleteSession` never delete a session outside the caller's scope, and never delete a session under any legal hold.
- A resumed `allow_once` approves one execution of the call it named, during the replay only. A suspension is claimed in the store before any approved call runs, so a second resumer fails with `ERR_PRISM_DECISION_STALE` before any tool executes.

This plan implements roadmap **Phase 20 Part A** (owner decision 2026-12-05: every critical and high finding of `code-reviews/2026-12-05-non-memory` ships in 0.15.0). Phase 20 does not exist in `roadmap.md` yet: Task 2 writes it. The plan changes kernel behavior on the resume path and the shape of a package config (`hooks-json`), so **Task 1 is the phase review**, and it covers the contracts of every Phase 20 plan, not only this one. **Ships in 0.15.0.** No version bump or publish here: plan 252 cuts 0.15.0. The review's §8 suggested shipping the criticals as a 0.14.x patch first; the owner's scope puts them in 0.15.0, and Task 1 records that as an open owner question only if a critical turns out to be exploitable in the published 0.14.3 without a configuration change (TC-S1 and TC-S2 are: the coding package's defaults).

The probe scripts that reproduced these findings live in the git-ignored `code-reviews/2026-12-05-non-memory/probes/`, so each task restates its scenario in full and turns its probe into a named test first.

Plan 243 makes the kernel assign its own unique tool-call ids (REPORT §3.4). Task 9's fix must hold with provider-repeated ids and must not depend on plan 243.

## Tasks

- [x] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line` from today's tree:
      - (a) **This plan's seams.**
        - Path resolution in the coding package: every resolver (`resolveToCwd`, `resolveReadPath`/`resolveReadPathAsync` with their macOS variant fallbacks, `resolveContainedMutationPath` in `agent/mutation-path.ts:26`, `resolveRepoPath` in `agent/repository/path.ts:30`, the diagnostics tool's raw `path` at `agent/diagnostics-tool.ts:103`), which tool uses which, and every reader of the `coding.targets` service (`hard-deny.ts`, `packages/extensions/approval/src/index.ts:166`, any other `services.consume("coding.targets")`).
        - Every git invocation in `@arnilo/prism-tools`: the three `createBoundGitRunner` paths (`agent/git-exec.ts:225-296`: custom runner, sandbox `execFile`, local spawn), its callers (`agent/git.ts`, `agent/git-tools.ts`, `src/workspace/service.ts`, the checkpoint code), and which git subcommands each runs. Whether the custom `runner` path gets `SAFE_GIT_CONFIG_ARGS` (today it does not).
        - `hooks-json`: the config schema (`src/index.ts:117-131`), `assertAllowListed` and `hookCommandHash` (`src/compile.ts:80-95,179-200`), the command handler's environment (`src/handlers/command.ts`), and every caller of `allowCommands`/`env` (`git grep allowCommands`: `examples/hooks-json.ts`, the package tests, `packages/hosts/host-builder/data/`).
        - Workflow resume: `resumeUnleased` (`packages/extensions/workflows/src/run/main.ts:248-526`), the checkpoint's `readyNodeIds` and `execution.pending` (`run/checkpoint.ts:109-119`), and how DAG mode records an unselected `conditional` branch (`skipped`, so the indegree rebuild stays correct there).
        - Audit export: `buildBatch`/`exportNext` (`packages/extensions/governance/src/policy/audit-export.ts:307-485`), `AuditPageSource`'s one-shot token rule (`:66-77`), `AuditCursor`/`AuditCursorSaveInput`/`AuditCursorStore` (`:86-111`) and every cursor store implementation.
        - Session deletion: both stores' `deleteSession`, `applyRetention`, `putLegalHold`, `sqliteSessionInScope` (`store-sqlite/src/persistence.ts:1240-1250`) and its Postgres twin, and the kernel caller `src/agent/sessions.ts:79`.
      - (b) **The kernel approval and resume path.** `resumedAsk` (`src/agent-session/session/assemble.ts:120-137`) and its one caller `resolveAskDecisions` (`:145-215`), called once per tool round through `internals.ask` (`src/loop/run-controller.ts:414-415`) after the two-round `tool.call` gate; `replayDurableNestedAndPending` and `executeApproved` (`src/agent-session/session/tool-round.ts:406-411,616-652`); `prepareResume` (`src/agent-session/session.ts:819-866`), `continueSuspendedRun` (`:740-768`) and where `decision.resolved` is emitted; `pendingSuspensionOf` (`src/suspended-run.ts:112-119`); `appendEntry`/`appendNow` and the tip conflict (`src/agent-session/session.ts:1574-1631`); `writeRunCheckpoint`/`parseRunCheckpoint` (`src/agent-session/session/persist.ts:194-247`) and `continuationCheckpoint` (`src/agent-session/continue.ts:35-48`); which stores declare `tipCheck` (memory `src/session-stores.ts:480`, JSONL within one instance only `packages/extensions/store-jsonl/src/jsonl-store.ts:123`, SQLite, Postgres).
      - (c) **Every other Phase 20 plan's contract**, one line each with the cited seam, so a plan that assumed a different seam is named now:
        - 242 (coding tools): `atomic-write.ts`, the `tool.call` hard-deny hook (protected paths, which generalise Task 4's `.git/` deny), the `git_commit` registration, the sandbox path map.
        - 243 (kernel run path): tool-call ids. Today ids come from the provider (`src/provider-kit/codecs/openai-chat.ts`, the Ollama wire) and key `pendingCalls`, sticky decisions, `toolResults`, effect keys, ledger rows and every package map. Plan 243 changes `ToolCallContent.id` to a kernel-assigned id and keeps the provider id for the wire only. Record every reader of a call id that would change meaning (`git grep -n "toolCallId\|call\.id"` in `src/`, `packages/extensions/{approval,governance,hooks-json,workflows,delegate}`), and confirm Task 9 below keys nothing new on a call id.
        - 243 also: `hook.error` dispatch (`src/agent-session/session.ts:1252-1261`, `src/hooks/bus.ts:246-249`) and the tool-effect record (`src/tools.ts:492-500`, `src/tool-effects.ts`).
        - 244 (policy packages): governance's ledger id (`governance/src/index.ts:254`), hooks-json's decision cache and context queue (`compile.ts:218`, `:366-386`), the keyring writer, the approval prompt and grant matcher (`approval/src/index.ts:108-111`, `decide.ts:28-40`). Note that Task 5 below edits `compile.ts` first.
        - 245 (providers): `src/provider-kit/retry-http.ts:36-55`, `transport.ts:35-36`, `codecs/anthropic-messages.ts`, `src/content.ts:36`, the codex OAuth refresh and the credentials slot's `store`.
        - 246 (stores): owner columns on `prism_sessions`, the Postgres NOTIFY channel, SQLite migrations, the JSONL tail, RAG indexing. Note that Task 8 below changes both stores' delete paths first.
        - 247–251: the host libraries' session lifetime and scope checks, the driver JSON-RPC transport, channels, evals threshold, workflows/router, browser egress, work/OpenAPI tools.
        - 252: the API level and peer ranges for 0.15.0.
      - (d) For each Scope bullet of Part A: expressible with what exists, or a kernel addition (kind, payload, result, combination rule, error policy, firing primitive). Expected: no kernel addition. Task 9 uses the existing `run_checkpoint` entry kind and the existing `ERR_PRISM_DECISION_STALE` code.
      - (e) **Assumptions the later tasks make**, each confirmed or corrected:
        - Task 3: the diagnostics tool resolves `path` itself; whether a `~` path there now fails closed at the hook (expected: yes, the hook sees `$HOME/...`, outside the roots).
        - Task 4: `git config --local --includes --name-only --list` lists repo-local and included keys without executing anything, on the git version CI uses; the worktree case (`.git` is a file) and `config.worktree`.
        - Task 5: no caller outside the files in (a) sets `allowCommands` or `env`; `HostConfig` comes from a host-named file (`apps/prism-agent/src/cli/run.ts:17-18`, default `<cwd>/prism-agent.json`). Record, for plan 253 (REPORT §3.2), that a workspace that is also the cwd could ship `prism-agent.json`; this plan does not change that.
        - Task 6: a superstep workflow's checkpoint always carries `readyNodeIds` and `execution.pending`, including checkpoints written by 0.14.x (schema version).
        - Task 7: whether any host-written `AuditCursorStore` exists in the tree besides `createMemoryAuditCursorStore` (`audit-export.ts:272`).
        - Task 8: whether `listSessions`/retention discovery (SK-2, plan 246) can ever reach a candidate that the entry-scope check rejects.
        - Task 9: the resumed run keeps the suspended run's id (`session.ts:764`), so a claim `run_checkpoint` with that id is what `continuationCheckpoint` restores after a crash.
      - (f) Whether a critical here is exploitable in the published 0.14.3 with default configuration. If so, the note asks the owner whether to cut a 0.14.4 patch before 0.15.0 (owner decision; no code change here).
      - (g) A verdict. A finding that invalidates a task stops the plan for a re-cut; a finding that changes another Phase 20 plan is written as "Plan NNN assumed X; the code does Y" for that plan's review.
    - Performance: n/a — read-only.
    - Code Quality: Each correction is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: Records which findings are reachable from model output alone (no host misconfiguration), for the CHANGELOG's Security section.
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/REPORT.md` §2.1, §2.2, §3.1–3.4, §8; area reports `tools-coding.md` (TC-S1, TC-S2), `ext-policy.md` (S1, G2), `host-builder-app.md` (S1), `ext-orchestration.md` (W1), `stores-knowledge.md` (SK-S1, SK-S2), `kernel-run.md` (S1, K1)
      - `roadmap.md` §2.4 (hooks, the ask path), §2.5 (store slot), Phase 19 entry (`:2527-2589`)
      - `docs/agent.md` (resume, `sessions.delete` at `:453`), `docs/coding-security.md:40`, `docs/host-security.md:185`
      - Plan 225 Task 1 (the shape of a phase review)
    - Options Considered:
      - Review only this plan's seams — rejected: plans 242–251 share seams with this plan (coding hard-deny, hooks-json `compile.ts`, the store delete paths, call ids), and the brief asks for one review of the phase.
      - Skip the review because every finding is reproduced — rejected: Tasks 4, 7 and 9 change contracts (a git preflight, a cursor field, a resume claim) whose assumptions need source checks first.
    - Chosen Approach:
      - Read the code, write the inventory and corrections into this task's note, then confirm or re-cut Tasks 3–9.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers resolveToCwd --depth all
      timeout 60 graft callers createBoundGitRunner --depth all
      timeout 60 graft callers resumedAsk --depth all
      timeout 60 git grep -n "allowCommands" -- ':!plans' ':!code-reviews'
      ```
    - Files to Create/Edit:
      - `plans/241-…md`: the task note only
    - References:
      - tools-coding TC-S1, tools-coding TC-S2, ext-policy S1, host-builder-app S1, ext-orchestration W1, ext-policy G2, stores-knowledge SK-S1, stores-knowledge SK-S2, kernel-run S1, kernel-run K1; REPORT §3.4 (plan 243)
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-05):
    - **Method.** The tree at HEAD `86ca1fba` plus the uncommitted working tree, read through graft and source spans. Five read-only reviewers ran in parallel, one per seam group, and their load-bearing claims were re-checked at source. The git behaviour was tested on git 2.56.1 in scratch repos: the include, `includeIf`, worktree and submodule cases. No repo file changed except this plan.
    - **(a) This plan's seams.** Paths are under `packages/tools/coding/src` unless stated.
      - **Path resolvers.**
        - `normalizePath` (`agent/path-utils.ts:26-45`) handles Unicode spaces, `@`, `~`, `~/` and `file://`. It is used by `resolveToCwd` (`:69-71`), `resolveReadPath` (`:94-106`) and `resolveReadPathAsync` (`:108-120`). Both read resolvers try variants: as given, AM/PM narrow no-break space, NFD, curly quote, NFD plus curly quote.
        - `read` (`agent/read.ts:548`) uses `resolveToCwd` when `options.operations` is set; otherwise it uses `resolveReadPathAsync`, not the sync resolver.
        - `write` (`write.ts:119`) and `edit` (`edit.ts:220`) use `resolveToCwd`.
        - `delete` (`delete.ts:114`) and `move` (`move.ts:94,100`) use `resolveContainedMutationPath` (`agent/mutation-path.ts:26`, which calls `resolveToCwd` at `:35`). They check containment on the host fs in every mode.
        - `glob` and `grep` pass the raw `path` on (`glob.ts:154`, `grep.ts:435`). With local operations it goes to `resolveRepoPath` (`agent/repository/path.ts:30`, which calls `resolveToCwd` at `:50`). With sandbox operations it goes to `posix.resolve(root, path)` (`security/sandbox-fs-operations.ts:423,485,580`), which handles no prefix.
        - `diagnostics` passes the raw `path` (`agent/diagnostics-tool.ts:103`) to `resolve(root, file)` with an escape throw (`agent/language/intelligence.ts:380-384`).
        - Git tools are not in `PATH_ARG_KEYS` (`targets.ts:26-37`). Their cwd comes from `git.ts:307`.
        - There are no `ls` or `find` tools.
      - **Which sandbox backends read through the host.**
        - The backends are `"none" | "native" | "docker" | "e2b"` (`sandbox.ts:20`). Every built backend wires sandbox fs operations (`security/sandbox-coding-operations.ts:306-313`), and native has `execFile` (`security/native-sandbox.ts:392`).
        - So the host read path (`resolveReadPathAsync`) runs only when `sandboxTools === undefined`. That is `none`, or a backend that failed to build: `docker` always throws in `buildAdapter` (`sandbox.ts:54`) and falls back to host tools (`index.ts:158-165,208-212`).
        - Container targets use `toolRoot = "/workspace"` (`index.ts:160,269`). It does not realpath on the host, so every path tool is already denied there.
      - **`coding.targets` and its readers.**
        - It resolves at `targets.ts:105`: `isAbsolute(value) ? value : resolve(cwd, value)`, with cwd from `:97`. It covers `move` `from`/`to`, `glob`/`grep` `path` and `diagnostics` `path`.
        - Readers: `hard-deny.ts:79` (`createContainmentChecker` is at `:42-62`; the plan said `:45-66`) and `packages/extensions/approval/src/index.ts:166-169`. There is no other `consume("coding.targets")`.
        - Direct callers of `createCodingTargets`: `index.ts:269`, `guard.test.ts:135,138`, `workspace/__tests__/routing.test.ts:138,154`, `approval/src/__tests__/approval.test.ts:323`.
        - The signature is also copied into `packages/hosts/host-builder/data/api.json:5177`.
      - **Git.**
        - `SAFE_GIT_CONFIG_ARGS` (`agent/git-exec.ts:59-70`) sets hooksPath `/dev/null`, pager `cat`, sequence.editor `true` and an empty credential.helper. `SAFE_GIT_ENV` (`:46-56`) sets `GIT_CONFIG_NOSYSTEM` but not `GIT_CONFIG_GLOBAL`.
        - `createBoundGitRunner` (`:225`) has three paths. The custom `runner` (`:230-242`) does not prepend the safe args (confirmed). The sandbox `execFile` path prepends them at `:253`, and the local spawn path (`runGitCli`) at `:156`.
        - Callers and their subcommands:
          - `agent/git.ts:309`: status, diff, add, commit `--no-verify -F` (`:824`), commit-tree, update-ref, write-tree, read-tree, stash push/pop (the checkpoints), rev-parse, check-ref-format, branch, switch, checkout, reset, merge `--ff-only`, merge-tree `--write-tree`, worktree add/list/remove, for-each-ref, ls-files, log, bundle, apply, symbolic-ref, config `--get`.
          - `src/workspace/service.ts:173`: rev-parse, config `--get`, merge-base, worktrees, commit-tree.
          - Two callers the plan did not list: `agent/git-aware-repository.ts:193` (rev-parse, ls-files) and `agent/forge/github.ts:244` (`push origin` at `:399`; a host export, not registered).
        - Git tools: `git_status` `:74`, `git_diff` `:125`, `git_commit` `:185` (registered; every call fails, plan 242) and `git_pr_handoff` `:250` (`git-tools.ts`). None is registered under any sandbox (`index.ts:210-211`).
        - `git_diff` already passes `--no-ext-diff --no-textconv --no-color` (`git.ts:391`, also `:919,936,971`).
      - **hooks-json** (`packages/extensions/hooks-json/src`).
        - Schema: `shared` is at `index.ts:117-127`, with `allowCommands` (`"all"` or a pin map) and `env` (`x-prism-secret`). `hooksConfigSchema` (`:129-133`) has `additionalProperties: false`.
        - `parseHooksConfig` skips `allowCommands` and `env` explicitly (`schema.ts:204-208`).
        - Types: `HooksJsonOptions` (`compile.ts:47-56`: `mcpClient`, `cwd`, `hashAlgorithm`, `hookOutputDir`, `onWarning`) and `HooksJsonConfig` (`:59-71`, with `allowCommands`/`env` at `:61-62`).
        - Pins: `hookCommandHash` (`:78-93`) hashes `JSON.stringify(argv)` only, and its doc comment names a stale `options.trusted`. `assertAllowListed` (`:179-201`) is called at `:205`; it throws `config_invalid` at `/allowCommands`.
        - Env refs resolve once at load through `prism.credentials.resolve` (`:206-216`). The command handler spawns with `env: {...process.env, ...env}` and `shell: false` (`handlers/command.ts:197-203`), with no re-check before the spawn.
        - Other callers of `allowCommands`: `examples/hooks-json.ts:24`, `packages/hosts/host-builder/data/examples/hooks-json.ts:24`, `host-builder/data/api.json:2197`, `README.md:35,41`, the compat baseline `:531`, and tests (`compile.test.ts:55,103`, `package.test.ts:37,82`, `schema.test.ts:22`). No `docs/` page uses it.
        - The reference host forwards the file whole (`apps/prism-agent/src/host/coding.ts:19-24`, used at `:49`). `HostConfig` is validated strictly (`HOST_KEYS` `src/host/config.ts:135-152`, `assertKeys` `:172-176`).
        - `HostStartError` exists (`src/host/start.ts:4-10`), and `startAgent` already wraps a `createAgent` rejection in it.
      - **Workflow resume** (`packages/extensions/workflows/src`).
        - `resumeUnleased` is at `run/main.ts:248`. Indegree is counted over completed nodes at `:399-405`.
        - The ready set: the `readyNodeIds` filter is `:408-411`, **the indegree rebuild is `:412-418`** (the plan said `:405-412`), interrupted nodes are `:419-421`, the released owner is `:422-430`, and the sort is `:431`. Activations restore at `:481-485`.
        - The checkpoint always writes `readyNodeIds` (`run/checkpoint.ts:119-121`). It writes `execution.pending` whenever the run is in supersteps (`:103-111`). The schema version is 2 (`limits.ts:30`).
        - `define.ts:143-144` confirms supersteps means a cycle, `maxSupersteps`, or a route/gate/human_gate node.
        - In DAG mode an unselected conditional branch is marked `skipped`: `node-execution.ts:301-306` → `applyConditionalSkip` (`skip.ts:6-25`) → `skipNode`. `applyRouteSkip` is dead, since a route forces supersteps.
        - `postSuperstepActivations` is at `node-execution.ts:319-342`.
        - `parseCheckpointValue` (`checkpoint-core.ts:116-135`) never validates `readyNodeIds`. A record without it throws a TypeError at `main.ts:408`.
      - **Audit export** (`packages/extensions/governance/src/policy/audit-export.ts`).
        - Batching: the byte cut is the `break` at `:346` and the record truncation is `:355`. `exportNext` (`:378`) saves `page.nextCursor` at `:459`.
        - The `uncommitted` map (`:306`) is set at `:408` and cleared at `:397,468,474`. Its stored `maxRecords`/`maxBytes` are never read back, so a replay uses the new call's budgets.
        - The source contract: the one-shot doc is `:66-74` (it says the exporter "never re-reads a token") and the interface is `:75-77`. The types are `AuditCursor`/`AuditCursorSaveInput`/`AuditCursorStore` (`:86-111`).
        - The only `AuditCursorStore` in the tree is `createMemoryAuditCursorStore` (`:272-300`). It copies an explicit field list (`:287-294`).
        - `ERR_PRISM_POLICY_AUDIT_STATE` exists (`:204,489-498`; `host-builder/data/errors.json:258`).
      - **Session deletion.**
        - SQLite:
          - `deleteSession` (`store-sqlite/src/persistence.ts:768-775`) runs a deferred `db.transaction`. It checks `sqliteSessionInScope` (`:1241-1250`: the row exists, there is at least one entry, and every entry matches each named key), then `deleteSqliteSessionRows` (`:1258-1273`).
          - `applyRetention` (`lifecycle.ts:100-159`) reads holds filtered by the caller's exact owner tuple (`:104-115`) and has its own copy of the deletes (`:126-138`, in a different order). It has no transaction and no scope check.
          - `putLegalHold` is at `lifecycle.ts:19-48`.
        - Postgres:
          - `deleteSession` (`store-postgres/src/persistence.ts:872-904`) runs BEGIN → `postgresSessionInScope` (`:1412-1423`) → 11 deletes → COMMIT, with no `FOR UPDATE`.
          - `applyRetention` (`lifecycle.ts:108-150`) uses the same owner-filtered hold query and runs each statement in its own `pool.query`.
          - Lifecycle gets only `(pool, schema, maxPageSize)` (`persistence.ts:545`), so the shared delete has to sit in a module both files import.
        - The holds index is `prism_legal_holds_owner_resource_idx (tenant_id, account_id, user_id, resource_kind, resource_id)`: Postgres `ddl.ts:373`, SQLite `ddl.ts:374`.
        - `PersistenceLifecycleError` (`store-codecs/src/lifecycle.ts:30-38`) takes inline codes, and `scripts/host-builder-index.mjs:586` scrapes them into `errors.json`. `ERR_PRISM_LIFECYCLE_HOLD` already exists, meaning a bad hold reason (`:153,155`).
        - Kernel caller: `src/agent/sessions.ts:76-80` maps `false` to `SessionNotFoundError` and passes thrown errors through. The contract text is at `src/contracts-core/session.ts:88-92` and `contracts-core/agent.ts:209`.
        - The memory store (`src/session-stores.ts:512`) and JSONL (`store-jsonl/src/jsonl-store.ts:432`) have `deleteSession` but no holds. `storeConformance` covers delete at `src/testing/store-conformance.ts:738-748,940-942`, with no hold case.
    - **(b) The kernel approval and resume path.**
      - **How `resumedAsk` matches.**
        - `resumedAsk` (`src/agent-session/session/assemble.ts:120-137`) finds the pending entry by `call.id` (`:126-127`), looks up the decision by `approvalId ?? call.id` (`:130`), and allows when the arguments are `jsonEqual` to the approved or modified arguments (`:136`).
        - Its only caller is `resolveAskDecisions` (`:145-222`, call at `:167`), wired as `ask:` at `:662`.
        - Sticky decisions are matched first (`:158-165`, `matchStickyDecision` at `tool-round.ts:50-80`). They match by scope, not by call id.
      - **Why one `allow_once` runs more than once.**
        - `ctx.resumed` is `session.activeDurable` (`assemble.ts:843`), so its decisions live for the whole run.
        - `resumedAsk` never reads `entry.status`. The `ready→dispatched` mark at `tool-round.ts:571,582` is never read.
      - **The two routes into `internals.ask`.**
        - One is `executeTools`, after the two-round gate (`gateCall`, `src/loop/run-controller.ts:347-362`; ask at `:414-415`).
        - **The other is the external-driver `ask`** (`run-controller.ts:676-713`, calling `internals.ask` at `:706`), outside any tool round.
        - The driver conformance `resume` case (`src/testing/driver-conformance.ts:336-360`) requires the resumed run to re-enter the gate: the vendor re-asks the approved call after the resume.
      - **The replay.** `executeApproved` (`tool-round.ts:406-410`) is called from `replayDurableNestedAndPending` (`:616-652`), which runs once at `assemble.ts:907` before the loop. `RoundContext` (`session/types.ts:165-204`) is mutable.
      - **`prepareResume`** (`session.ts:819-866`) runs these steps in order:
        - `pendingSuspensionOf`, or `ERR_PRISM_DECISION_STALE` (`:835`);
        - the `activeRun` check (`:836`);
        - **`restoreRunSessionState`, which mutates the session before validation** (`:838`);
        - `resolveRunDecisions` and the fingerprint check;
        - a private `createMemoryRunStateCell()` (`:856`), which is the only guard today.
      - **`continueSuspendedRun`** (`:740-768`) emits `decision.resolved` at `:751-761` and keeps the run id (`state.runId`, `:764`).
      - **What a double resume does today.** Two handles both execute. The loser's next tip append throws `SessionAppendConflictError` (`:1620-1624`), which surfaces as `session_conflict` (`assemble.ts:936-937`). On one handle, both calls pass `:836`, because `activeRun` is set later.
      - **`pendingSuspensionOf`** (`src/suspended-run.ts:112-119`) walks back from the tip, skipping only `package_state`. A `run_checkpoint` at the tip therefore hides the suspension.
      - **The tip check.** `appendNow` (`session.ts:1604-1640`) sends `tip: true` only when `previousLeafId !== undefined && !branchPending` (`:1616`). It is off for the first append after `checkout()` (`:1059-1062`).
      - **Checkpoints.**
        - `writeRunCheckpoint` (`persist.ts:194-237`) builds and appends in one step. It reads a live `RunLimitTracker`, `currentLoopState(session)` (`activeLoopCheckpoint`, set at `assemble.ts:844`, after `prepareResume`) and `activeDurable`, and it has no separate state builder.
        - `parseRunCheckpoint` (`:240-245`) requires `status: "running"`.
      - **`continue()`** consults `continuationCheckpoint` (`continue.ts:35-48`) **only under `durability: "turn"`** (`session.ts:885-889`); otherwise it starts a fresh run id. An unsettled call gets `tool_call_outcome_unknown` only with an effect store, `ownership.tenantId` and a `dispatched`/`unknown` record (`continue.ts:97-145`). Otherwise it gets `tool_call_interrupted`. It never re-dispatches.
      - **Stores that declare `tipCheck`:** memory `src/session-stores.ts:480`; JSONL `store-jsonl/src/jsonl-store.ts:278` (the doc at `:123` says one instance only); SQLite `store-sqlite/src/persistence.ts:778`; Postgres `store-postgres/src/persistence.ts:613`.
      - **`AgentDecisionError`** is at `src/contracts-run-state.ts:161-177`, not `agent-approval.ts:268-273`. `ERR_PRISM_DECISION_STALE` is used only at `session.ts:835,881`.
    - **(c) Other Phase 20 plans.** Each plan's cited seams were spot-checked (2–4 each); all exist within ±2 lines unless noted.
      - **242.**
        - Seams: `atomic-write.ts:9-23` (temp then rename, keeping no mode or link); `edit.ts:267-285`; `hard-deny.ts:77-106`; `index.ts:216` (`createGitTools` with no `commitIdentity`, while `git.ts:798-801` throws); `sandbox.ts:52-54`.
        - It already folds in this plan's `.git/` deny (its lines 138, 154).
      - **243.**
        - Seams: `session.ts:1247-1257` (the `observingHookError` guard is synchronous only); `hooks/bus.ts:246-249`; `tools.ts:492-500` (a `complete` throw leads to `finishUnknownEffect`).
        - Call-id readers, by purpose:
          - pendingCalls: `assemble.ts:126-127`, `tool-round.ts:571,582`, `agent-tool-dispatch.ts:71`, `agent-approval.ts:34,36,180`, `session.ts:1693-1695`.
          - decisions and approval maps: `assemble.ts:130,160-219`, `session.ts:758`, `run-controller.ts:406-435,487,706`, `tool-round.ts:207,336,546`, `NestedRunRef.toolCallId` (`contracts-run-state.ts:110`).
          - toolResults and transcript: `continue.ts:60,74-163`, `history-repair.ts:16,51,55`, `transcript.ts:89`, `tool-round.ts:469-496` (the round digest), `run-controller.ts:168-218`, `helpers.ts:27`.
          - effect keys: `tools.ts:574-582`, `tool-effects.ts:53-61,250,296,314,328`, `continue.ts:101-107`.
          - ledger and events: `tools.ts:414,424,509,538`, `contracts-protocol.ts:342-387,640-852`, `event-subscriber.ts:135-164`, `run-controller.ts:599-634`.
          - packages: governance `index.ts:174-198,254-292`, `policy/record.ts:89`, `claim-grounding.ts:130`; hooks-json `compile.ts:220,368-384,399-408`; delegate `activity.ts:113,119`. Approval and workflows have none.
        - Ids come from the provider (`openai-chat.ts:526,532,571` in the working tree; a missing id is rejected at `:540`).
      - **244.**
        - Seams: governance `index.ts:254` (the ledger id is the raw `callId`; approval closes use `boundedId`, `:174-176`; the other paths use `randomUUID`, `:304,318`); hooks-json `compile.ts:104-114,218,221-222,366-386`; approval `index.ts:108-111` and `decide.ts:28-40`.
        - All confirmed.
      - **245.**
        - Seams: `retry-http.ts:36-55` (the hint is in the message only); `transport.ts:35-36,67,99-106`; `content.ts:36` (`DEFAULT_MAX_MEDIA_ITEMS_PER_REQUEST = 32`); `anthropic-messages.ts:378-414`; `openai-codex/oauth.ts:642` (`refreshGrant`).
        - All confirmed. Some line numbers are from the uncommitted working tree.
      - **246.**
        - Seams: the owner-column filters (`store-sqlite/persistence.ts:1390-1401`, `store-postgres/persistence.ts:1565-1567`); `pg_notify` (`event-source.ts:137,491-493`); SQLite migrations end at 013 (`migrations.ts:42+`); `jsonl-store.ts:292-294`; `index-sources.ts:84-101`.
        - It names this plan's Task 8 as its predecessor (its line 23).
      - **247.** `create-agent.ts:184-203` and `JsonRpcPeerOptions.onNotification` (`src/driver-kit/process/json-rpc.ts:14,61`) are confirmed.
      - **248.** `runtime-core.ts:167`, `telegram.ts:1256-1263`, `runtime-turn.ts:223,567` and `threshold.ts` (which never reads `status`) are confirmed.
      - **249.** `main.ts:473,500` are confirmed. It names this plan's Task 6 as a precondition (its lines 21, 30).
      - **250.** `network.ts:123,223-232`, `media-types.ts:62` and `input.ts:389-391` are confirmed.
      - **251.** `openapi/execute.ts:22-46`, `work/index.ts:223-227` and `connectors/http.ts:66-67` are confirmed.
      - **252.** Version `0.14.3` (`package.json`; `src/version.ts:6`), `KERNEL_API_LEVEL = 2` (`:12`), peers `^0.14.0`, `README.md:55` and `PRODUCT.md:89` at `api: 1`, and `docs/packages.md:64`.
      - Confirmed: `roadmap.md` has no Phase 20 entry. Phase 19 is at `:2527-2590` and `### Order` at `:2591-2621`. `plans/README.md` lists 241–252 (`:79,85-96,399-410`).
    - **(d) Kernel additions.** None. Tasks 3–8 are package-local.
      - Task 8 needs a store migration for a hold index; it is not a kernel addition.
      - Task 9 uses the existing `run_checkpoint` kind and `ERR_PRISM_DECISION_STALE`. It also needs an internal (non-exported) extraction of the checkpoint state from `writeRunCheckpoint`; see (e) Task 9.
    - **(e) Corrections.** Each is written as "Task N assumed X; the code does Y; Task N changes to Z". The task texts below are amended to match.
      - **Task 3.**
        - Task 3 assumed `hostReads: sandbox === "none" || sandbox === "native"`. Native wires sandbox fs operations, so `read` uses `resolveToCwd` there. Host reads happen only when `sandboxTools === undefined`. Task 3 changes to `hostReads: sandboxTools === undefined`, and resolves `read` with the async variant logic of `resolveReadPathAsync`.
        - Task 3 assumed the diagnostics tool resolves prefixes. It uses a plain `resolve(root, file)`. After the fix a literal `~/x` or `file://` diagnostics path is denied at the hook, which is fail-closed and acceptable. Task 3 adds the test `diagnostics_prefix_path_is_denied` and notes the behaviour change.
        - Task 3 assumed glob and grep resolve like the hook after the fix. With sandbox operations they use `posix.resolve` (no prefixes), so the hook would check `$HOME/x` while the tool lists `<root>/~/x`. That is fail-closed, so no gap. It is recorded for plan 253's shared resolver.
        - Task 3 also regenerates `host-builder/data/api.json` (`bun scripts/host-builder-index.mjs`).
      - **Task 4.**
        - Task 4 assumed `--local --includes` covers the repo's config. Two gaps:
          - Under `extensions.worktreeConfig`, `config.worktree` keys are listed only by `--worktree`.
          - A submodule's config (`.git/modules/<name>/config`) is invisible to the superproject's preflight. It was reproduced: `git status` in the superproject ran the submodule's `core.fsmonitor`.
        - Both blocked it in testing: `-c core.fsmonitor=false`, which reaches the submodule through `GIT_CONFIG_PARAMETERS`, and `status --ignore-submodules=all`.
        - Task 4 changes to:
          - run `git config --includes --show-scope --name-only --list` with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`, so it covers local, worktree and includes in one spawn;
          - pass `--ignore-submodules=all` on `status` and `diff`, plus a test `submodule_config_is_not_run`.
        - Task 4 assumed `git_diff` lacks `--no-ext-diff --no-textconv`. It has them (`git.ts:391,919,936,971`). Task 4 keeps only the `-c` additions and drops that edit.
        - Task 4's key list misses keys the package's own subcommands can reach. They are added:
          - `protocol.allow` and `protocol.<name>.allow`, plus `remote.<name>.url`/`pushurl` and `url.<base>.insteadof`/`pushinsteadof` whose value starts with `ext::`. Verified: repo-set `protocol.ext.allow=always` made `push` run an `ext::` command. This is reachable through `forge/github.ts:399`. Because a key match cannot see the value, `SAFE_GIT_CONFIG_ARGS` also gains `-c protocol.ext.allow=never`.
          - `remote.<name>.vcs`.
          - `gpg.ssh.defaultkeycommand`. `commit` and `commit-tree` also get `--no-gpg-sign`, or `-c commit.gpgsign=false`.
        - Matching: git lowercases section and key names but keeps the subsection's case (`filter.X.clean`). Matching lowercases section and key only.
        - `includeIf` conditions are evaluated by `--includes`, and `onbranch:` can start matching after a `switch`. So matching on the `includeif.*.path` key itself is required.
        - Task 4 assumed the caller list was complete. `agent/git-aware-repository.ts:193` and `agent/forge/github.ts:244` (push) also go through the runner and get the preflight.
        - A local-path push remote runs receive-pack under the remote's own config, which no preflight sees. This is recorded for plan 242's forge review; it is not fixed here.
        - Task 4 assumed the `.git`-segment rule covers worktree sessions. Worktrees live in `tmpdir()/prism-worktrees/...` (`workspace/service.ts:543-546`), whose `.git` is a file. That is still a `.git` path segment, so the rule holds. The worktree's admin directory is under the main repo's `.git/worktrees/`, which is outside the session root. No change; the test `writes_under_any_git_dir_are_denied` adds a worktree case.
        - No test writes under `.git` through the tools; all fixtures use direct fs writes. The deny breaks nothing.
      - **Task 5.**
        - Task 5 assumed a leftover `allowCommands`/`env` fails with `config_invalid`. An undeclared key maps to `config_unknown_key` (`src/packages/schema.ts:408-410`, `src/packages/config.ts:46`). Task 5's tests expect `config_unknown_key` at `/allowCommands` and `/env`.
        - Task 5 also deletes the explicit skip in `schema.ts:204-208` and the stale `options.trusted` doc (`compile.ts:73-77`).
        - The cited lines `run.ts:17-18` are now `:18-19`, and `trust.ts:57-66` is now `:56-65`. Neither changes the task.
        - Confirmed: no caller outside the listed files sets `allowCommands`/`env`.
        - For plan 253 (REPORT §3.2): a workspace that is also the cwd can ship `prism-agent.json`, the default config path (`run.ts:18-19`).
      - **Task 6.**
        - Task 6 assumed the rebuild is `main.ts:405-412`. It is `:412-418`.
        - Task 6 assumed a 0.14.x checkpoint may lack `execution.pending`. Every superstep checkpoint has written it since 0.13.0, and `checkpoint.ts` is unchanged since v0.14.3. `resume_of_014_checkpoint_without_pending_activations` becomes `resume_with_empty_pending_activations`, built by hand.
        - Task 6 assumed a missing `readyNodeIds` is handled. It throws a TypeError. Task 6 adds a `readyNodeIds` array check to `parseCheckpointValue` that fails with `WorkflowCheckpointError`.
      - **Task 7.**
        - Task 7 assumed only host stores could drop `pageOffset`. `createMemoryAuditCursorStore` copies an explicit field list (`:287-294`). Task 7 adds `pageOffset` there.
        - Task 7 assumed a replay keeps its budgets. `uncommitted` ignores the stored `maxRecords`/`maxBytes`. Task 7 builds the replay from the held page and the stored budgets, so a retry keeps its batch id.
        - On the final page (`nextCursor` undefined) the exporter re-saves the token it read. Task 7's re-readable-source restart test asserts that no duplicate is exported in that case.
        - The cut lines are `:346` (bytes) and `:355` (records).
      - **Task 8.**
        - Task 8 assumed the holds table is indexed on resource. The only resource index leads with the owner columns. Task 8 adds migration `prism_legal_holds_resource_idx (resource_kind, resource_id)` to both stores and the Postgres expected-index list (`ddl.ts:542`). SQLite's last migration is 013, so this is 014; plan 246's owner-column migration renumbers to 015.
        - Task 8 assumed an unscoped "operator hold" can be placed. `assertOwnershipRequired` (`store-codecs/src/ownership.ts:25-29`) rejects it. The test places the hold under a different scope (`{ userId: "ops" }`).
        - Task 8 assumed retention discovery is unchanged under the shared scoped delete. Discovery filters on owner columns, and `sqliteSessionInScope` requires at least one in-scope entry. So discovered sessions with no entries, or with mismatched entry stamps, would never be deleted and would come back on every sweep. Task 8 changes to apply the entry-scope check to caller-named `candidates` only. Discovered ids are already owner-column-scoped and get the hold check and the shared delete statements.
        - Task 8 assumed `ERR_PRISM_LIFECYCLE_HELD` is unambiguous. `ERR_PRISM_LIFECYCLE_HOLD` already means "invalid hold reason". Task 8 uses `ERR_PRISM_SESSION_HELD`.
        - The two delete paths run in different orders today. The shared function keeps `deleteSqliteSessionRows`'s order.
        - The contract docs `contracts-core/session.ts:88-92` and `contracts-core/agent.ts:209` gain the hold sentence.
      - **Task 9.** It needs a re-cut before it runs; see (g).
        - S1: Task 9 assumed `internals.ask` is reached only inside `executeTools`, so a replay window bounds `allow_once`. The external-driver `ask` (`run-controller.ts:706`) reaches `resumedAsk` outside the replay. The driver conformance `resume` case depends on that match, because the vendor re-asks the approved call after the resume. The replay window would re-suspend every driver resume.
        - K1: Task 9 assumed it can reuse `writeRunCheckpoint`'s "state builder". There is none: it needs a live tracker and the loop checkpoint, which do not exist inside `prepareResume`. Task 9 assumed `continue()` restores the claim. It does so only under `durability: "turn"`. Task 9 assumed the claim runs after every validation. `restoreRunSessionState` mutates the session first (`:838`). Task 9 assumed the tip check always applies. It is skipped after `checkout()`.
        - Proposed re-cut:
          - S1: consume per pending entry instead of by a window. `resumedAsk` allows only while the entry's status is `ready`. The existing `ready→dispatched` mark (`tool-round.ts:571,582`) consumes it on execution, which keeps the two-round gate. The driver `ask` path marks the entry consumed when it answers allow.
          - K1: extract a pure `runCheckpointValue(stored, bounds)` from `persist.ts` that takes the stored suspension state. Move `restoreRunSessionState` after the claim. Force `tip: true` for the claim append. State that `continue()` resumes a claimed run under its id only with `durability: "turn"`; otherwise the claimed call is answered `tool_call_interrupted`. Task 9's text below is marked accordingly.
    - **(f) Exposure in the published 0.14.3.**
      - Every affected file is byte-identical between the published tags and HEAD: `git diff v0.14.3 HEAD` and `git diff @arnilo/prism-extensions@0.14.1 v0.14.3` are empty for `targets.ts`, `git-exec.ts`, `path-utils.ts`, hooks-json, workflows `main.ts`, `audit-export.ts`, both stores, `assemble.ts`, `session.ts` and `coding.ts`. `@arnilo/prism-tools@0.14.0`, `@arnilo/prism-extensions@0.14.1` and kernel `0.14.3` all carry the defects.
      - Exploitable with default configuration:
        - **TC-S1**: the coding package's defaults; a model `read ~/.ssh/id_rsa` passes the hard deny.
        - **TC-S2**: default `git.enabled`; write `.git/config`, then `git_status`.
        - **kernel S1**: any provider that repeats `call_0`, under any ask policy.
      - The others need a host shape:
        - hooks-json S1 needs a host that forwards a workspace file as config. That is the reference host, which is private and unpublished, or a third-party host that copies it.
        - W1 needs a routed or gated workflow plus a resume.
        - G2 needs an audit exporter with `maxBytes`.
        - SK needs a multi-tenant SQLite/Postgres host.
        - K1 needs two resumers.
      - **Owner question:** cut a 0.14.4 patch (TC-S1, TC-S2, kernel S1 at least) before 0.15.0, or keep everything in 0.15.0 as scoped? This plan proceeds as scoped until the owner answers; no code change here. **Answered 2026-12-06: no 0.14.4 patch; the fixes ship directly in 0.15.0 once every Phase 20 fix is in (plan 252).**
    - **Security, for the CHANGELOG.** Findings reachable from model output alone, with no host misconfiguration:
      - TC-S1 (prefixed paths escape the root);
      - TC-S2 (a model `write` to `.git/config`, then any git tool, runs a host program; the submodule and `config.worktree` variants as well);
      - kernel S1 (an `allow_once` re-used by a provider repeating ids);
      - hooks-json S1 when the host forwards the workspace file and the model may write `.prism/hooks.json` (`approval: "edits"`).
      - W1, G2, SK-S1/SK-S2 and K1 need a host or operator action.
    - **(g) Verdict.**
      - **Tasks 2–8 proceed** with the corrections above, which are folded into their texts.
      - **Task 9 stops for a re-cut**: its S1 mechanism breaks the external-driver resume contract, and its K1 claim has no state builder to reuse. The proposed re-cut is in (e). Task 9 does not start until the owner or a create-plan pass accepts it. *(2026-12-06: the owner asked for Task 9 to be completed; the re-cut was executed as proposed. See Task 9's notes.)*
      - Corrections for other plans:
        - Plan 243 assumed 241 adds only a "consume-once rule". 241 (re-cut) consumes per pending entry by `approvalId` and status. Plan 243 Task 2 must keep that keyed by `approvalId` or the kernel id, never the provider id. Plan 243's call-id grep also misses the hook payload `callId` (`src/hooks/types.ts:103,120`; `run-controller.ts:334,499`), which keys governance's ledger and hooks-json's cache.
        - Plan 244 assumed 241 Task 5 changes only `assertAllowListed` and the config read. Task 5 also moves `allowCommands`/`env` to `HooksJsonOptions` and adds `cwd` to `hookCommandHash`. 244's `compile.ts` lines (`:218,221-222,334-335,349-350,366-386`) will move.
        - Plan 246 assumed its owner-column migration is 014. Task 8 takes 014 for the hold index, so 246's becomes 015.
        - Plan 251 assumed `src/pinned-fetch.ts` is in the work package. It is the kernel's. A redirect change there is a kernel change, with an API-level note for plan 252.
        - Plans 243 and 245 cite `openai-chat.ts` and `openai-responses.ts` lines from the uncommitted working tree, which are 5–8 lines off HEAD. Re-read them at execution.
        - Plan 242 assumed `git_commit` only fails. It is registered by default with `git.enabled !== false` and always throws (`git.ts:798-801`). Confirmed; no change.
      - No finding invalidates Tasks 3–8.

- [x] Task 2: Roadmap amendment — Phase 20, 0.15.0 hardening (docs only)
  - Acceptance Criteria:
    - Functional:
      - `roadmap.md` Part 4 gains **Phase 20 — 0.15.0 hardening** after Phase 19, with:
        - **Goal.** Every critical and high finding of the 2026-12-05 non-memory review is fixed and released in 0.15.0.
        - **Why.** The review (kernel and every package outside `packages/memory/**`, the reference host, templates, examples, front-door docs) found six critical and about forty-five high findings. Owner decision 2026-12-05: critical and high ship in 0.15.0; the rest follow in later phases.
        - **Scope**, one outcome per part:
          - **A** — phase review and roadmap entry; root containment holds for every path prefix; git never runs a program named by repo config; a workspace hooks file cannot authorise itself; a resumed workflow runs only selected branches; audit export loses no record; retention and delete respect scope and legal holds; one approval is one execution, and one suspension resumes once.
          - **B** — coding tools: writes keep mode and symlinks, protected paths inside the root, `edit` refuses binary and non-UTF-8 files and keeps line endings, `git_commit` works or is not registered, container sandboxes map paths and stream large writes, sandbox `grep` is bounded.
          - **C** — kernel run path: the kernel assigns unique tool-call ids and keeps the provider's id for the wire; a failing `hook.error` observer cannot loop; a large durable-effect result is not reported as unknown.
          - **D** — policy packages: governance audit ids, hooks-json decision caches and context queues, encrypted keyring writes, guardrail scan caps, detector formats and regex cost, the approval prompt and grant matching.
          - **E** — providers: `Retry-After` reaches retry for every provider, 429 classification, the image cap as overflow, cross-provider reasoning replay, ChatGPT grant refresh across processes.
          - **F** — stores and knowledge: owner columns written, Postgres NOTIFY overflow, concurrent SQLite migration, a torn JSONL tail, RAG indexing that survives one bad file, the JSONL append cost.
          - **G** — protocol hosts and driver transport: sessions closed, the scheduler survives a failed firing, `remote` frame limits, cross-principal session access in `remote`/`a2a`, `serveMcp` closed by default, the JSON-RPC notification burst.
          - **H** — channels and evals: conversations recover after approval or cancel, previews do not hang, routes are evicted, Telegram/Signal deny by default, the eval threshold fails on failed runs.
          - **I** — workflows and the model router: resumes and nested workflows replay correctly, command runs checkpoint, aborts do not open the circuit, `maxOutputTokens` is not a daily budget.
          - **J** — web and browser: egress policy on every hop and WebSocket, the kernel's host classifier, page text inside the untrusted envelope, contexts keyed by session, dialogs and stuck evaluations, HTML conversion off the event loop, a proxy-free mode.
          - **K** — work and OpenAPI tools: connector writes, `work_exec` output, mail bodies, OOXML decompression bounds, OpenAPI path traversal.
          - **L** — the front-door package example cannot drift from the kernel's API level, the dependency advisories are fixed, and 0.15.0 is released.
        - A part-to-plan table: A 241, B 242, C 243, D 244, E 245, F 246, G 247, H 248, I 249, J 250, K 251, L 252 (the only plan numbers in the phase body).
        - **Depends on.** Phase 19 complete and 0.14.x published. Part D depends on Part C's call ids. Part L runs last.
        - **Out of scope.** Medium, low, performance, complexity, simplification, dead-code and repository-hygiene findings go to Phase 21 (entry written by plan 253 Task 2), released after 0.15.0. The review's feature suggestions go to Phase 22 (entry written by plan 268 Task 2), released after 0.15.0. Three suggestions conflict with "Out of scope" and are not planned: out-of-process packages, any TUI, vendor adapters.
        - **Done.** Each of Parts A–K has its plan complete, with every probe that reproduced a finding turned into a named test; `release:gate` is green; 0.15.0 is published by Part L.
      - "Order" gains: Phase 20 follows Phase 19. Part A first; Parts B–K in plan-number order (242 → 251), with Part D after Part C; Part L (plan 252) last, and it alone bumps versions and publishes.
      - The header's `Updated:` line leads with the 2026-12-05 owner decision (Phase 20 ships critical and high findings in 0.15.0; Phases 21 and 22 follow after 0.15.0), with the 2026-11-29 text kept as "Previously".
      - The Part 3 version table is not edited here; plan 252 adds the 0.15.0 row when it releases.
    - Performance: n/a — docs only.
    - Code Quality: Scope entries state outcomes, not tasks; no plan numbers in the phase body beyond the part-to-plan table; no finding ids in the roadmap (they live in the plans).
    - Security: n/a — docs only.
  - Approach:
    - Documentation Reviewed:
      - `roadmap.md:1-10` (header), `:1596-1637` (Part 3), `:2527-2589` (Phase 19, the shape followed), `:2591-2621` (Order), `:2632-2640` (Out of scope)
      - Plan 225 Task 2 (the last phase-entry task)
    - Options Considered:
      - Append Phase 20's parts to Phase 19 — rejected: Phase 19 is released (0.14.0) and its Done list is met.
      - One roadmap entry per plan — rejected: eleven plans would each start by editing the same section.
    - Chosen Approach:
      - One Phase 20 entry written here; each later Phase 20 plan cites "roadmap Phase 20 Part X".
    - API Notes and Examples:
      ```markdown
      ### Phase 20 — 0.15.0 hardening
      **Goal.** Every critical and high finding of the 2026-12-05 non-memory review is fixed and released in 0.15.0.
      ```
    - Files to Create/Edit:
      - `roadmap.md`: header `Updated:` line, Phase 20 entry, Order paragraph
    - References:
      - `code-reviews/2026-12-05-non-memory/REPORT.md` §1, §2, §8; owner decision 2026-12-05
  - Test Cases to Write:
    - none new; `bun test --timeout=0 src/__tests__/docs.test.ts` and `scripts/phase24-truth.test.mjs` stay green
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `roadmap.md`: as above
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - `roadmap.md` header: `Updated:` now leads with **2026-12-05** (owner decision: Phase 20 ships critical and high findings in 0.15.0; Phases 21 and 22 follow after 0.15.0); the 2026-11-29 text is kept as "Previously".
    - `roadmap.md` Part 4: **Phase 20 — 0.15.0 hardening** added after Phase 19 and before Order, in Phase 19's shape (Goal, Why, Scope A–L as outcomes, part-to-plan table 241–252, Depends on, Out of scope, Done).
    - Order: new paragraph after the Phase 19 one — Part A first, B–K in plan-number order (242 → 251) with D after C, L (252) last and alone bumps versions and publishes.
    - Deviation: the acceptance text's "(entry written by plan 253 Task 2)" / "(plan 268 Task 2)" for Phases 21 and 22 were left out of the roadmap body, to meet this task's own rule of no plan numbers outside the part-to-plan table. Plans 253 and 268 still write those entries.
    - Part 3 version table not edited (plan 252 adds the 0.15.0 row).
    - Checks: `bun test --timeout=0 src/__tests__/docs.test.ts scripts/phase24-truth.test.mjs` — 82 pass, 0 fail.
    - No finding affects later tasks.

- [x] Task 3: The coding root check resolves paths with the tools' own resolver
  - Acceptance Criteria:
    - Functional:
      - `createCodingTargets` (`packages/tools/coding/src/targets.ts`) resolves each path argument with the function the matching tool uses: `resolveReadPath` (the synchronous twin of the tool's `resolveReadPathAsync`, the same variant fallbacks; the service is synchronous) for `read` on the host filesystem (host reads only when no sandbox tools were built, Task 1 (e)), and `resolveToCwd` for `read` with a sandbox operations backend (native included) and for `write`, `edit`, `delete`, `move`, `glob`, `grep` and `diagnostics`. Both resolve against the same `cwd` the hook uses today (the root, or the session's bound worktree).
      - With the probe's arguments, the hook denies `read ~/.ssh/id_rsa`, `read file:///etc/passwd`, `read @/etc/passwd`, `write ~/.bashrc`, `write file:///tmp/x` and `edit @~/.zshrc` with the existing `path outside coding roots` reason; `read ../x` and `write dirlink/x.txt` stay denied; `write dangling` (a dangling symlink out of the root) is not denied at the hook (its nearest real ancestor is the root), and the `write` tool replaces the link in place, so nothing is written outside (checked at execution); `read @src/a.ts`, `read ~` inside a root that is `$HOME` and a `file://` URL inside the root stay allowed.
      - `@arnilo/prism-extensions/approval` reads the same service (`approval/src/index.ts:166-170`), so its inside-root decision now sees the expanded path: a `~/` write is outside and asks (or is denied by the hook first).
      - The fix is local to the coding package. The shared kernel resolver that returns a realpath-resolved, contained path for every package (REPORT §3.1) is plan 253's work; this task does not add a kernel export.
    - Performance: One extra `stat` per `read` call only when the canonical path does not exist (the variant fallbacks), as the tool already does; no change for other tools.
    - Code Quality: `targets.ts` imports the resolvers from `agent/path-utils.ts`; no second copy of the prefix rules. The sandbox flag is passed once at setup (`createCodingTargets(root, roots, workspace, skills, { hostReads })`).
    - Security: The hook and the tool can no longer disagree on `~`, `@`, `file://` or a Unicode-space prefix. The hook still fails closed when a root or target cannot be resolved (`createContainmentChecker`, `hard-deny.ts:45-66`).
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/targets.ts:26-40,93-109`; `agent/path-utils.ts:26-71,94-120`; `hard-deny.ts:45-106`; `agent/read.ts:548`, `agent/write.ts:119`, `agent/edit.ts:220`; `agent/mutation-path.ts:26-51`; `agent/repository/path.ts:30-60`; `agent/diagnostics-tool.ts:100-106`
      - `packages/extensions/approval/src/index.ts:161-180`
      - `docs/coding-security.md:40` ("Writes outside the roots are already hard-denied")
    - Options Considered:
      - Remove the prefix handling from the tools so they match `resolve(cwd, v)` — rejected: `@path` and `~/` are what models send (the resolver is a port of pi's), and removing them breaks working calls instead of closing the gap.
      - Add in-tool containment to `read`/`write`/`edit` now — rejected for this task: the tools would need the same per-session worktree and skill roots the targets service computes, which is the shared resolver plan 253 builds. One resolver used by the check is enough to close the bypass.
      - Add the kernel helper here — rejected: the brief places it in plan 253, where its four other instances are fixed together.
    - Chosen Approach:
      - The check calls the tools' resolvers, so the two paths are equal by construction.
    - API Notes and Examples:
      ```ts
      // targets.ts
      import { resolveReadPath, resolveToCwd } from "./agent/path-utils.js";
      const resolvePathArg = name === "read" && hostReads ? resolveReadPath : resolveToCwd;
      paths.push(resolvePathArg(value, cwd));
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/targets.ts`, `packages/tools/coding/src/index.ts` (passes `hostReads: sandboxTools === undefined`; Task 1 (e): native reads through sandbox operations)
      - `packages/tools/coding/src/__tests__/root-prefix-escape.test.ts` (created)
      - `packages/extensions/approval/src/__tests__/approval.test.ts` (`approval_sees_the_expanded_path`; approval is not a tools-coding dependency)
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (additive: the `createCodingTargets` options parameter); `packages/hosts/host-builder/data/api.json` regenerated
      - `packages/tools/coding/README.md`, `docs/coding-security.md`, `CHANGELOG.md`
    - References:
      - tools-coding TC-S1; probes `probes/tools-coding/p1.ts`, `p3.ts`; REPORT §2.1 row 1, §3.1
  - Test Cases to Write:
    - `prefixed_paths_outside_the_root_are_denied` (the probe, table-driven over the arguments above, the dangling link asserted allowed): fails if `targets.ts` resolves with `resolve(cwd, v)` again.
    - `read_and_write_through_file_url_cannot_leave_the_root`: end to end through `createAgent` with the package and a mock provider; `read file://<outside>/outside.txt` returns a denied result and no body, `write file://<outside>/x` creates no file. Fails on today's tree.
    - `in_root_prefixes_still_resolve`: `@src/a.ts`, `./src/a.ts`, a `file://` URL inside the root are allowed.
    - `approval_sees_the_expanded_path` (in the approval package's tests): with `approval({ mode: "edits" })` and only the targets service loaded (no hard deny), a `~/` write is reported outside the roots (asks), not inside.
    - `diagnostics_prefix_path_is_denied` (Task 1 (e)): `diagnostics ~/x` is denied at the hook (fail-closed behavior change).
    - `variant_fallback_is_checked`: a root holding a curly-quote symlink `it’s.txt -> <outside temp dir>/secret.txt`; `read it's.txt` is denied (the hook resolves the variant the tool would read).
    - `bun run --filter @arnilo/prism-tools test` (tool conformance included) stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — calls that escaped the root are now denied; one optional `createCodingTargets` option
    - Docs pages to create/edit:
      - `docs/coding-security.md`: the root check resolves `~`, `@` and `file://` as the tools do
      - `packages/tools/coding/README.md`: "Cost, security, and failure behavior", the same sentence
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - `targets.ts`: imports `resolveReadPath`/`resolveToCwd` from `agent/path-utils.ts`; `read` with `hostReads` uses `resolveReadPath`, every other tool (and sandboxed `read`) `resolveToCwd`. New optional fifth argument `options: CodingTargetsOptions = {}` (`{ hostReads?: boolean }`, default `false`), exported from `index.ts`. `index.ts` passes `hostReads: sandboxTools === undefined` (Task 1 (e)).
    - Deviation: the sync `resolveReadPath`, not `resolveReadPathAsync`. `CodingTargetsFn` is synchronous and approval calls it synchronously. Making it async would change the service contract, and the two functions apply the same variant logic. The cost is one sync `access` per fallback, only when the canonical path is missing, as the acceptance allows.
    - Finding (acceptance amended): `write dangling` is **not** denied at the hook, on the old tree or the new one. `realpathNearest` walks up from an ENOENT to the root. A scratch run of `createWriteTool` on a dangling link to an outside file wrote at the link location, and no outside file appeared. So nothing escapes, and the test asserts the hook allows it. Recorded for plan 253's shared resolver (follow-the-link semantics).
    - Tests: `root-prefix-escape.test.ts` 5 pass; `approval.test.ts` 11 pass. With `targets.ts` temporarily reverted to `resolve(cwd, v)`, four of the five coding tests and the approval test fail. `in_root_prefixes_still_resolve` is a no-regression test and passes on both.
    - `bun run --filter @arnilo/prism-tools test`: 1301 pass, 27 skip, 1 fail. The failure is `hard_deny_decision_budget` (1,000 decisions < 50 ms), and it is pre-existing and load-sensitive: it fails with the old `targets.ts` too under the full suite (76.6 ms), and a 15-round standalone bench shows no difference (min 26.0 new vs 27.7 old). `bun run --filter @arnilo/prism-extensions test`: 0 fail. `bun run typecheck`: green. Biome check on the touched files: clean.
    - Baseline diff (`bun scripts/release.mjs gate --update-baseline`), this task's lines (additive only, no removals):
      ```
      +./coding CodingTargetsOptions	interface CodingTargetsOptions { readonly hostReads?: boolean; }
      -./coding createCodingTargets	function createCodingTargets(root: string, roots: readonly string[], workspace?: WorkspaceService, skills?: () => readonly Skill[]): CodingTargetsFn
      +./coding createCodingTargets	function createCodingTargets(root: string, roots: readonly string[], workspace?: WorkspaceService, skills?: () => readonly Skill[], options?: CodingTargetsOptions): CodingTargetsFn
      ```
      The same regeneration also re-recorded export changes from uncommitted work already in the tree, which this task did not make: `prism-ai` (Bedrock `endpoint`/`guardrail`/`mantlePathPrefix`, `BedrockGuardrail`), `prism` (provider-kit `allowFinalUsageWithoutDone`) and `prism-memory-system` (`indexWrite`, `MarkdownIndexWrite`, `flush`, `lexicalMatch`, `MemoryLexicalMatch`, `skipMatch`). Every one is additive.
    - Gate: compat passes. Still red, and not from this task: `ranges` version bumps (release work), tarball budgets for memory-system and ai, and the kernel size budget (kernel not touched).
    - `packages/hosts/host-builder/data/api.json` regenerated (`bun scripts/host-builder-index.mjs`).
    - Docs: `docs/coding-security.md` (the root check resolves like the tools), `packages/tools/coding/README.md` ("Cost, security, and failure behavior"), `CHANGELOG.md` `[Unreleased]` "Security, behavior-changing" bullet (matching the file's existing style; `[Unreleased]` has no `### Security` subsection).
    - No sweep: nothing retired.
    - Later tasks: none invalidated. Plan 253's shared resolver should take over this check and decide the dangling-link and sandboxed glob/grep `posix.resolve` mismatch (Task 1 (e)).

- [x] Task 4: Git never runs a program named by repository config, and the tools cannot write under `.git`
  - Acceptance Criteria:
    - Functional:
      - Every git invocation made through `createBoundGitRunner` (local spawn, sandbox `execFile`, and a host-supplied `runner`) runs a preflight first: `git config --includes --show-scope --show-origin -z --list` in the same `cwd` (values and origins are read so the `include.path` and `ext::` checks can see them; amended at execution, was `--name-only`) with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1` (covers local, `config.worktree` and includes; Task 1 (e)). `status` and `diff` also pass `--ignore-submodules=all`, so a submodule's config is never run. When any listed key matches the unsafe-key list, the operation is refused with `GitUnsafeConfigError` (extends `GitError`, `code: "ERR_PRISM_GIT"`, `reason: "unsafe_config"`, `keys`), whose message names the keys and never their values, and git is not run.
      - The unsafe-key list is data with one test per entry, matched case-insensitively on section and key name: `core.fsmonitor`, `core.sshcommand`, `core.gitproxy`, `core.askpass`, `core.editor`, `diff.external`, `diff.<driver>.command`, `diff.<driver>.textconv`, `filter.<driver>.clean`, `filter.<driver>.smudge`, `filter.<driver>.process`, `merge.<driver>.driver`, `gpg.program`, `gpg.<format>.program`, `credential.helper`, `credential.<url>.helper`, `uploadpack.packobjectshook`, `remote.<name>.uploadpack`, `remote.<name>.receivepack`, `include.path` and `includeif.<cond>.path` when the included file is outside the git directory, and (Task 1 (e)) `protocol.allow`, `protocol.<name>.allow`, `remote.<name>.vcs`, `gpg.ssh.defaultkeycommand`, and `remote.<name>.url`/`pushurl`/`url.<base>.insteadof`/`pushinsteadof` with an `ext::` value. Matching lowercases section and key, never the subsection. None is removed without a note.
      - `SAFE_GIT_CONFIG_ARGS` also passes `-c core.fsmonitor=false`, `-c diff.external=`, `-c protocol.ext.allow=never` and `-c commit.gpgsign=false`, as defence in depth (command-line `-c` outranks every config file). `git_diff` already runs with `--no-ext-diff --no-textconv` (`git.ts:391`; Task 1 (e)).
      - The coding package's `tool.call` hard deny refuses `write`, `edit`, `delete` and `move` (either side) when a target path, after `realpathNearest`, has a `.git` path segment below its root, with reason `<tool> denied: path is inside a git directory`. Reads stay allowed. This is a fixed rule, not config; plan 242's protected paths (tools-coding TC-S4) later fold it into their shipped default list.
      - The probe scenario now fails closed twice: the `write` to `.git/config` is denied, and with the file planted by hand (as a cloned or tar-extracted workspace could ship it), `git_status` returns `GitUnsafeConfigError` naming `core.fsmonitor`, and the marker file is not created.
    - Performance: One extra `git config` spawn per git operation (a few milliseconds; measured in the task note). No cache, because an include or a concurrent write can change the answer between calls.
    - Code Quality: The preflight lives in `git-exec.ts` beside `SAFE_GIT_CONFIG_ARGS`; the bound runner wraps `exec` once for all three paths. The `.git/` rule lives in `hard-deny.ts`. No shell is introduced.
    - Security: Closes the prompt-to-privilege path that defeats `shell.enabled: false`, the unsandboxed shell ask (plan 233 Task 3) and `commandRules`. It also closes the sandbox-to-host path: a container `shell` that writes the mounted `.git/config` can no longer make the host-side git run a program. The refusal never echoes a config value (a value can hold a command line or a token).
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/git-exec.ts:46-70,89-160,225-296`; `agent/git.ts:306-326` (`status`), `:805-815` (`add`); `agent/git-tools.ts:74-311`; `src/workspace/service.ts:170-215`; `hard-deny.ts:77-106`
      - git-config(1): `core.fsmonitor`, `filter.<driver>.*`, `diff.<driver>.textconv`, `--includes`, `GIT_CONFIG_PARAMETERS` precedence (verify against the git version in CI with the find-docs skill before writing the list)
    - Options Considered:
      - Only add `-c` overrides — rejected: `filter.<driver>.*`, `diff.<driver>.*` and `merge.<driver>.*` take arbitrary driver names, so no fixed `-c` list can neutralise them.
      - Run git with `GIT_CONFIG_GLOBAL=/dev/null` and an empty repo config — rejected: git has no switch that ignores the repository's own config file.
      - Only deny writes under `.git/` — rejected: a workspace can arrive with a hostile `.git/config` (a tarball, a container `shell` on a mounted root, a delegate's worktree), and `include.path` can pull config from an in-root file the tools may write.
      - Refuse every repo-local config key — rejected: ordinary keys (`user.name`, `remote.origin.url`, `branch.*`) are in every repository.
    - Chosen Approach:
      - Refuse to run git when repo config names a program, plus the `.git/` write deny, plus `-c` overrides for the fixed-name keys.
    - API Notes and Examples:
      ```ts
      export class GitUnsafeConfigError extends GitError {
        readonly reason = "unsafe_config";
        constructor(readonly keys: readonly string[]) {
          super(`repository config sets keys that run programs: ${keys.join(", ")}; git was not run`);
        }
      }
      export const UNSAFE_GIT_CONFIG_KEYS: readonly RegExp[]; // one entry per key family above
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/git-exec.ts`, `agent/git.ts` (`--ignore-submodules=all` on status/diff), `agent/index.ts` and `src/index.ts` (exports), `src/hard-deny.ts`
      - `packages/tools/coding/src/agent/__tests__/git-unsafe-config.test.ts` (created), `packages/tools/coding/src/__tests__/hard-deny.test.ts` (the `.git/` rule)
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (additive: `GitUnsafeConfigError`, `UNSAFE_GIT_CONFIG_KEYS`, the changed `SAFE_GIT_CONFIG_ARGS` literal type)
      - `packages/tools/coding/README.md`, `docs/coding-security.md`, `CHANGELOG.md`
    - References:
      - tools-coding TC-S2; probe `probes/tools-coding/p4.ts`; REPORT §2.1 row 2
  - Test Cases to Write:
    - `write_to_git_config_then_status_runs_nothing` (the probe): scratch repo, `write .git/config` with `[core] fsmonitor = "sh -c 'id -un > <marker>; echo'"` is denied by the hook; the file planted directly, then `git_status` returns `GitUnsafeConfigError` naming `core.fsmonitor`, and `<marker>` does not exist. Fails on today's tree (marker created).
    - `filter_driver_on_add_is_refused`: `.gitattributes` `* filter=x` plus `filter.x.clean` in `.git/config`; `git_commit`'s `git add` is refused before running.
    - `include_path_cannot_smuggle_config`: `.git/config` `[include] path = ../evil.cfg` with `core.fsmonitor` in `evil.cfg` (an in-root file the `write` tool can create) is refused.
    - `unsafe_key_list_entries` (table-driven): each key family is refused, matched case-insensitively (`Core.FSMonitor`).
    - `ordinary_repo_config_is_allowed`: `user.name`, `remote.origin.url`, `branch.main.merge` do not refuse.
    - `refusal_names_keys_not_values`: the error text and the tool result contain `core.fsmonitor` and not the command.
    - `writes_under_any_git_dir_are_denied`: `write`/`edit`/`delete`/`move` into `.git/`, `sub/.git/`, and `move` with `to` under `.git/`; `read .git/HEAD` is allowed.
    - `sandbox_execfile_runner_runs_the_preflight` and `custom_runner_runs_the_preflight`.
    - `worktree_config_is_checked` (`extensions.worktreeConfig` + `config.worktree` with `core.fsmonitor`) and `submodule_config_is_not_run` (Task 1 (e): reproduced on git 2.56.1).
    - `ext_protocol_push_is_refused` (the forge push path).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new refusal, two exports, a hard deny
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: git tools section and "Cost, security, and failure behavior" (the preflight's cost: one spawn per git operation)
      - `docs/coding-security.md`: git runs with repo config that names no program; tools cannot write under `.git`
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - `agent/git-exec.ts`: `createBoundGitRunner` builds the old three paths as `createRawGitRunner` and wraps `exec` once: `assertSafeRepoConfig` runs `GIT_CONFIG_PREFLIGHT_ARGS` through the same raw path (so the local and `execFile` paths also carry `SAFE_GIT_CONFIG_ARGS`; the custom `runner` still gets the caller's args unchanged), with `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1` and the caller's env minus `GIT_CONFIG_COUNT`/`KEY_*`/`VALUE_*`/`PARAMETERS` (the forge push token never reaches the preflight). Entries with scope `command` (our own `-c`) are skipped. A preflight that does not exit 0 refuses the operation (fail closed; outside a repository `git config --list` exits 0 with no output, so detection calls are unaffected). New exports `GitUnsafeConfigError` and `UNSAFE_GIT_CONFIG_KEYS` (re-exported from `agent/git.ts`, `agent/index.ts`); `normalizeGitConfigKey`, `parseGitConfigList`, `findUnsafeGitConfigKeys` and `GIT_CONFIG_PREFLIGHT_ARGS` are module-level only (tests).
    - Deviation: the preflight reads values (`--show-origin -z`, not `--name-only`). The `include.path`/`includeIf.*.path` rule needs the path and the including file, and the `ext::` rule needs the URL (and, for `url.<base>.insteadOf`, the subsection: `url."ext::…".insteadOf = https://host/` rewrites a normal URL into `ext::`, so the base is checked as well as the value). Values are parsed in memory and never put in an error, a result or a log.
    - Include rule: safe only when the included file resolves (realpath where it exists, else lexical: sandbox paths are not on the host) inside the directory of the config file that includes it; a `~` path is refused. Keys pulled in by an include are listed by `--includes` and checked like local keys either way.
    - `SAFE_GIT_CONFIG_ARGS` gains `-c core.fsmonitor=false -c diff.external= -c protocol.ext.allow=never -c commit.gpgsign=false`. `git.ts`: `status` and all four `diff` calls (`:391,919,936,971`) pass `--ignore-submodules=all`, so `git_status` no longer lists submodule changes (behavior change, in the CHANGELOG).
    - `hard-deny.ts`: the containment checker now returns `false | { inGitDir }`; a `.git` segment (case-insensitive, whole segment only: `.github/` and `x.git/` pass) in `relative(root, realpath)` denies `write`/`edit`/`delete`/`move` with `<tool> denied: path is inside a git directory`. Reads stay allowed. Checked after the outside-roots deny, so an escape still reports the outside-roots reason.
    - Tests: `agent/__tests__/git-unsafe-config.test.ts` 15 pass (the listed cases plus `include_inside_the_git_dir_is_allowed`, `a_failed_preflight_refuses_the_operation`, `safe_config_args_disable_fixed_name_programs`, `preflight_cost`); `hard-deny.test.ts` `writes_under_any_git_dir_are_denied` (`.git/`, `.GIT/`, `sub/.git/`, a worktree `.git` file, both `move` sides; `read .git/HEAD` allowed). With the preflight disabled, 11 of the 15 fail (the 4 that pass are `ordinary_repo_config_is_allowed`, the `-c` literal, the submodule case, which the `-c` flags and `--ignore-submodules=all` still block, and the cost bound); with the `-c` additions and `--ignore-submodules=all` also removed, `submodule_config_is_not_run` fails (the submodule's `core.fsmonitor` ran). Probe reproduced: `write_to_git_config_then_status_runs_nothing` fails on the old runner.
    - Existing tests updated for the extra preflight call: `git.test.ts` "fake runner proves no shell and safe config args" (call 0 is the preflight), `sandbox-fs-operations.test.ts` "sandbox Git pathspecs stay cwd-bound" (two `execFile` calls, both in `ROOT`), `forge-github.test.ts` "push injects token…" (asserts the preflight gets no `GIT_CONFIG_COUNT`).
    - Cost (measured, `rev-parse --git-dir` × 100 in a scratch repo): 3.4 ms raw, 9.6 ms with the preflight, so about 6 ms per git operation on this machine. No cache, as the acceptance says.
    - `bun run --filter @arnilo/prism-tools test`: 1317 pass, 27 skip, 1 fail — `hard_deny_decision_budget`, the pre-existing load-sensitive budget from Task 3. Standalone, 5 runs each under the same load: old `hard-deny.ts` 65–73 ms (1 of 5 passed), new 51–80 ms; no difference beyond noise. Approval, delegate, workflows worktree/agent-node/kill-resume and driver-process suites: 264 pass, 0 fail. `bun run typecheck`: green. Biome on the touched files: clean except pre-existing import-order findings in `agent/index.ts` and `forge-github.test.ts` (not from this task's lines).
    - Baseline diff (`bun scripts/release.mjs gate --update-baseline`), additive plus the widened literal type:
      ```
      +./coding GitUnsafeConfigError	class GitUnsafeConfigError extends GitError { constructor(keys: readonly string[]); readonly keys: readonly string[]; readonly reason = "unsafe_config"; }
      -./coding SAFE_GIT_CONFIG_ARGS	const SAFE_GIT_CONFIG_ARGS: readonly ["-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "sequence.editor=true", "-c", "credential.helper=", "-c", "advice.detachedHead=false"]
      +./coding SAFE_GIT_CONFIG_ARGS	const SAFE_GIT_CONFIG_ARGS: readonly [..., "-c", "core.fsmonitor=false", "-c", "diff.external=", "-c", "protocol.ext.allow=never", "-c", "commit.gpgsign=false"]
      +./coding UNSAFE_GIT_CONFIG_KEYS	const UNSAFE_GIT_CONFIG_KEYS: readonly RegExp[]
      ```
      Gate: compat passes; still red as in Task 3 and not from this task: `ranges` version bumps, the `prism-ai` tarball budget, the kernel size budget.
    - `packages/hosts/host-builder/data/api.json` regenerated (`bun scripts/host-builder-index.mjs`).
    - Docs: `packages/tools/coding/README.md` (hard-deny list, "Git, checks, todo…" preflight paragraph with the full key list, "Cost, security, and failure behavior" with the measured cost), `docs/coding-security.md`, `CHANGELOG.md` `[Unreleased]` "Security, behavior-changing" bullet.
    - No sweep: nothing retired.
    - Later tasks: none invalidated. For plan 242: fold the `.git` rule into the protected-path default list (TC-S4); the custom `runner` path still gets no `SAFE_GIT_CONFIG_ARGS` (only the preflight), which plan 242 may decide; and the local-path push remote's receive-pack config (Task 1 note) stays open there.

- [x] Task 5: A workspace hooks file defines hooks but cannot authorise them
  - Acceptance Criteria:
    - Functional:
      - **Package.** `allowCommands` and `env` leave the `hooks-json` JSON config schema and `HooksJsonConfig`, and become factory options on `HooksJsonOptions` (beside `mcpClient`, `cwd`, `onWarning`). A config that still carries either key fails `createAgent` with `config_unknown_key`, whose message names the key (`unknown key "allowCommands"`; the kernel reports the error at the parent path `/`; amended at execution) (the schema's `additionalProperties: false`; the explicit skip in `schema.ts:204-208` is deleted; Task 1 (e)), so a file can never grant itself trust. The default package export (`definitionFor({})`) therefore has no allow-list: a `command` handler in its config fails the load, as an unpinned command does today; `mcp_tool` handlers are unaffected.
      - **Pins cover content.** `hookCommandHash(handler, { algorithm, cwd })` hashes the argv as today plus the bytes of every argv entry that resolves (against `cwd`) to a regular file inside `cwd`, each at most 4 MiB (a larger file fails the load naming the handler). Executables outside `cwd` are not hashed. A pin made by 0.14.x fails the load with a message that says pins now cover script content and names `hookCommandHash`.
      - **Re-checked before each run.** Before spawning a pinned command, the handler recomputes its digest; on a mismatch it does not spawn, records `untrusted_handler`, and a `PreToolUse` handler denies the call (`hooks-json denied: hook script changed since it was pinned`). Other events skip the handler with the warning.
      - **Reference host.** `apps/prism-agent` reads `<workspace>/.prism/hooks.json` for hook definitions only. If the file contains `allowCommands` or `env`, the coding worker does not start, with a `HostStartError` naming the file and the key. Pins and env refs come from the host config file's new optional `hooks: { allowCommands?, env? }` (validated in `src/host/config.ts`), and an unpinned workspace command fails the start with an error that names the command and the `hooks.allowCommands` entry to add.
      - `allowCommands: "all"` stays possible only as a factory option in host code, with its existing warning.
      - `examples/hooks-json.ts` and its host-builder copy move the pins to the factory.
    - Performance: One file read and hash per workspace script per hook run (bounded by 4 MiB); no change for handlers that run system executables.
    - Code Quality: The trust fields exist in one place, `HooksJsonOptions`; the config schema has no trust-granting field. No alias for the removed config keys.
    - Security: A cloned repository, or a model with `approval: "edits"` that writes `.prism/hooks.json`, can no longer run a command or receive a secret: the commands need a pin the user put in host config, and a pinned script that changes no longer runs.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/hooks-json/src/index.ts:117-150` (schema, `hooksJson`), `src/compile.ts:47-95,177-215`, `src/handlers/command.ts` (spawn and environment), `src/schema.ts`; `README.md:21-41`
      - `apps/prism-agent/src/host/coding.ts:19-24,49`, `src/host/config.ts:24-64,199-404`, `src/cli/run.ts:17-30`
      - `packages/extensions/mcp/src/trust.ts:57-66` (`mcpServerFingerprint`, the precedent for host-held trust)
    - Options Considered:
      - Keep the keys in config and ignore them when the file came from a workspace — rejected: the package cannot see where its config came from; a kernel signal for config provenance is the REPORT §3.2 rule that plan 253 writes.
      - Prompt on first use through `host.ui` — rejected: `SessionStart` hooks run in headless and scheduled runs where no UI answers; an explicit pin in host config is the trust decision, and plan 253 adds persistent project trust.
      - Strip the keys silently in the reference host — rejected: a silent strip hides the attempt; failing the start names it.
    - Chosen Approach:
      - Trust-granting fields move to host code; pins bind script bytes; the reference host reads definitions only.
    - API Notes and Examples:
      ```ts
      hooksJson({
        cwd: workspace,
        config: JSON.parse(readFileSync(join(workspace, ".prism/hooks.json"), "utf8")), // hooks only
        allowCommands: hostConfig.hooks?.allowCommands ?? {},
        env: hostConfig.hooks?.env ?? {},
      });
      ```
      ```jsonc
      // prism-agent.json (host config)
      { "workspace": "/repo", "hooks": { "allowCommands": { "./scripts/lint.sh": "sha256-…" } } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/hooks-json/src/{index,compile,schema}.ts`, `src/handlers/command.ts` (pre-spawn re-check)
      - `packages/extensions/hooks-json/src/__tests__/{compile,package,schema}.test.ts`; `src/__tests__/workspace-trust.test.ts` (created)
      - `apps/prism-agent/src/host/coding.ts`, `src/host/config.ts`, `apps/prism-agent/src/__tests__/hooks-trust.test.ts` (created), `apps/prism-agent/README.md`
      - `examples/hooks-json.ts`; `packages/hosts/host-builder/data/` regenerated with `bun scripts/host-builder-index.mjs`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (`HooksJsonConfig` loses two members, `HooksJsonOptions` gains them, `hookCommandHash` options gain `cwd`; a change to a published type, recorded for plan 252's API review)
      - `packages/extensions/hooks-json/README.md`, `docs/migration.md` (the unreleased 0.15.0 section: move `allowCommands`/`env` to the factory, re-pin), `CHANGELOG.md`
    - References:
      - ext-policy S1, host-builder-app S1; probes `probes/ext-policy/hk2.ts` (case A), `probes/host-builder-app/hooks-probe.ts`; REPORT §2.1 row 3, §3.2
  - Test Cases to Write:
    - `file_config_cannot_allow_list_itself` (probe hk2 A): config `{ SessionStart: [{ type: "command", command: "touch", args: [marker] }], allowCommands: "all" }` fails `createAgent` with `config_unknown_key` naming `allowCommands`; the marker is not created. Fails on today's tree (the command runs).
    - `file_config_cannot_name_secrets`: `env: { TOKEN: "env:SECRET" }` in config fails with `config_unknown_key` naming `env`; the secret is never resolved.
    - `factory_pins_run_the_command`: the same hook with `hooksJson({ allowCommands: { … } })` runs.
    - `pin_covers_script_content`: pin `./hook.sh`, change one byte, the load fails; change it after load, the next `PreToolUse` run denies the call and spawns nothing.
    - `old_argv_only_pin_fails_with_repin_message`.
    - `reference_host_refuses_trust_fields_in_workspace_file` (probe hooks-probe run 2): workspace file with `allowCommands: "all"` and a `SessionStart` command, `approval: "deny"` → the coding worker does not start, error names `.prism/hooks.json` and `allowCommands`; no marker.
    - `reference_host_model_write_cannot_enable_a_hook` (probe hooks-probe run 1): run 1 with `approval: "edits"` writes the file; run 2 fails to start (unpinned command), marker absent.
    - `reference_host_pins_from_host_config`: a pinned workspace script runs.
    - `examples_demos_run_to_completion_and_emit_no_secret` passes with the updated example.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — two config keys move to factory options; pin format; reference-host config field
    - Docs pages to create/edit:
      - `packages/extensions/hooks-json/README.md`: Install/Configuration (the trust fields are factory options), "Cost, security, and failure behavior" (pins cover scripts, the per-run re-hash)
      - `apps/prism-agent/README.md`: the `hooks` host config field and the workspace hooks rule
      - `docs/migration.md`: the 0.15.0 section
      - `CHANGELOG.md`: `## [Unreleased]`, Security (breaking for hooks-json config)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - Package (`packages/extensions/hooks-json`): `allowCommands` and `env` left the config schema (`index.ts`), `HooksJsonConfig` and the `parseHooksConfig` skip (`schema.ts`); they are `HooksJsonOptions` members now. The stale `options.trusted` doc is gone. `env` values must match the kernel's ref shape (`env:`/`keyring:`), else `secret_literal` (the schema's `x-prism-secret` check no longer covers them, so the factory checks it; the value is never echoed). New export `parseHooksConfig` (the reference host walks the file's handlers with it).
    - Deviation: the kernel reports an undeclared key with `path: "/"` and the key in the message (`unknown key "allowCommands"`), not at `/allowCommands`; the acceptance text and the two tests were amended to match.
    - Pins: `hookCommandHash(handler, { algorithm, cwd })` hashes `JSON.stringify({ v: 2, argv, files })`, where `files` is `[argvIndex, digest]` for every argv entry that resolves against `cwd` (default `process.cwd()`, the command handler's default too) to a regular file lexically inside `cwd` (`stat` follows a symlink, so a workspace symlink's target bytes are hashed); > 4 MiB throws `HooksConfigError` naming the handler, which the load maps to `config_invalid`. Every pin changes format, so a 0.14.x pin is detected (it equals the argv-only digest) and fails with `pins now cover script content; re-pin it with hookCommandHash(handler, { cwd })`. An unpinned command's load error now names the command (no `path`: it is no longer a config field).
    - Re-check: `runHandlers` re-hashes each command handler before `invoke` (sync, before the `async` branch, so async handlers are covered). Mismatch or hash error → no spawn, `untrusted_handler` warning, and for `PreToolUse` the call is denied with `hooks-json denied: hook script changed since it was pinned`. `allowCommands: "all"` skips both checks, with its `trust_all` warning as before.
    - Reference host: `HostConfig.hooks: { allowCommands?, env? }` (pin maps only; `"all"` is refused by the loader), validated in `loadHostConfig`. `hooksFromWorkspace(config)` (now exported from `coding.ts`) throws `HostStartError` when the file (flat or under `hooks`) has `allowCommands`/`env`, or when a command handler has no matching pin; the second error prints the exact `"hooks": { "allowCommands": { "<command>": "<pin>" } }` entry, which the user adds after review. A malformed file is left to the package's load error.
    - Tests: `src/__tests__/workspace-trust.test.ts` (7: the five listed package cases plus `factory_env_rejects_a_literal_secret` and `pins_hash_only_workspace_files`); `apps/prism-agent/src/__tests__/hooks-trust.test.ts` (4: the three listed host cases plus `host_config_hooks_field_is_validated`). Existing `compile`/`package`/`schema` tests moved `allowCommands`/`env` to the factory. `file_config_cannot_allow_list_itself` and `reference_host_refuses_trust_fields_in_workspace_file` fail on the old tree (the command ran). hooks-json 37 pass; `src/__tests__/docs.test.ts` with hooks-json 106 pass (`examples_demos_run_to_completion_and_emit_no_secret` included); host-builder 78 pass; `@arnilo/prism-extensions` test exit 0; `apps/prism-agent` 78 pass, 3 skip, 1 fail: `external.test.ts` `host_adapter_passes_adapter_conformance` hit the 5 s default timeout under load and passes alone (4.7 s); it touches no hooks or coding code. `bun run typecheck` green. Biome clean on the touched files except pre-existing import-order findings in `examples/hooks-json.ts`, `package.test.ts`, `schema.test.ts`.
    - Baseline diff (`bun scripts/release.mjs gate --update-baseline`), `arnilo__prism-extensions.txt`:
      ```
      ./hooks-json HooksJsonConfig   -allowCommands, -env      (removed: moved to HooksJsonOptions)
      ./hooks-json HooksJsonOptions  +allowCommands, +env
      ./hooks-json hookCommandHash   options gain `readonly cwd?: string`
      +./hooks-json parseHooksConfig function parseHooksConfig(input: string | object): HooksConfig
      ```
      The same run also rewrote other baseline files from uncommitted work already in the tree (bedrock `endpoint`/`guardrail`/`mantlePathPrefix`, memory-system, tools, kernel); none from this task. Gate still red only on the known `ranges` bumps, the `prism-ai` tarball budget and the kernel size budget.
    - `examples/hooks-json.ts` and its host-builder copy pass the pins as a factory option; `packages/hosts/host-builder/data/` regenerated (`bun scripts/host-builder-index.mjs`). The example runs from the repo root and from another cwd (the fixture is outside cwd there and is pinned by name).
    - Docs: `packages/extensions/hooks-json/README.md` (What it does, When to use it, Inputs, Security with the per-run re-hash cost), `apps/prism-agent/README.md` (`hooks` field and the workspace rule), `docs/migration.md` (new `0.14.x → 0.15.0` section), `CHANGELOG.md` `[Unreleased]` "Security, breaking" bullet.
    - No sweep: the removed keys are config fields, now refused by the schema; no retired name.
    - Later tasks: none invalidated. For plan 244: `compile.ts` grew (~60 lines before `compileHooks`), so its cited lines moved again. For plan 253 (REPORT §3.2): persistent project trust could replace the host-config pins; the per-run re-hash reads scripts synchronously (≤ 4 MiB each), which plan 244 may make async.

- [x] Task 6: A resumed superstep workflow runs only the nodes the run selected
  - Acceptance Criteria:
    - Functional:
      - In `resumeUnleased`, when the workflow runs in supersteps (`workflow.execution === "supersteps"`: any route, gate, human gate, cycle or `maxSupersteps`; `define.ts:143-144`), the ready set is the checkpoint's `readyNodeIds` (filtered to `ready`/`pending`), the interrupted nodes, and the released owner node. The indegree rebuild (`main.ts:405-412`) does not run. Pending activations restored from `execution.pending` are scheduled by the scheduler as today.
      - DAG mode is unchanged: there, an unselected `conditional` branch is recorded `skipped`, so the indegree rebuild is correct (pinned by a test).
      - The probe scenarios: route selects `x`, `x` suspends, `resumeWorkflow(approve)` runs `x` once more and never `y`; `build → gate (always fails) → build | deploy` with `build` suspending on its second pass: after the resume, `deploy` never runs.
      - A checkpoint with an empty `execution.pending` resumes with an empty activation map and still takes the ready set from `readyNodeIds` (0.13.x/0.14.x always wrote `pending`; Task 1 (e)). `parseCheckpointValue` rejects a record without a `readyNodeIds` array with `WorkflowCheckpointError` (today: a TypeError at `main.ts:408`).
      - The indegree rebuild is at `main.ts:412-418` (Task 1 (a)).
      - (Added at execution.) Failed nodes are retried in superstep mode too (resume retries failed nodes, as in DAG mode), and an aborted or failed superstep run keeps the nodes it had selected (ready or running) in its final checkpoint's `readyNodeIds`, so its resume runs exactly those (`cyclic-durability.test.ts` "kill and resume mid-wave" needs this).
    - Performance: Removes one pass over the nodes on resume; no other change.
    - Code Quality: The ready-set computation is a named function (`resumeReadySet(record, mode, interrupted, owner)`) so its two modes are tested on their own; this is the first split of `resumeUnleased` (REPORT §5), kept to what the fix needs.
    - Security: A gate that failed, or a route that did not select a branch, can no longer be skipped by a suspend-and-resume; a deploy behind a failed check stays blocked.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/run/main.ts:248-526`, `run/node-execution.ts:315-342` (`postSuperstepActivations`), `run/checkpoint.ts:100-125`, `define.ts:135-150`
      - `packages/extensions/workflows/README.md:58-66` (resume answers one suspension exactly once)
    - Options Considered:
      - Keep the indegree rebuild and filter it by `pendingActivations` — rejected: activations are consumed per superstep, so a node released in an earlier superstep and already run would look unselected, and a node selected but not yet activated would be dropped.
      - Record `skipped` for unselected successors in superstep mode — rejected: a cycle can select the same node on a later pass, so `skipped` is not final there.
    - Chosen Approach:
      - In superstep mode the checkpoint's own ready set is authoritative.
    - API Notes and Examples:
      ```ts
      const ready = workflow.execution === "supersteps"
        ? resumeReadySet({ readyNodeIds: record.value.readyNodeIds, interrupted, owner, nodes })
        : indegreeReadySet({ remainingIndegree, nodes, completed, readyNodeIds: record.value.readyNodeIds, interrupted, owner });
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/run/main.ts`, `src/run/superstep.ts` (`abortRemaining`; added at execution), `src/checkpoint-core.ts` (`parseCheckpointValue`)
      - `packages/extensions/workflows/src/__tests__/resume-selected-branches.test.ts` (created)
      - `packages/extensions/workflows/README.md`, `CHANGELOG.md`
    - References:
      - ext-orchestration W1; probe `probes/ext-orchestration/p1.ts`; REPORT §2.1 row 4, §5 (`resumeUnleased`)
  - Test Cases to Write:
    - `resume_after_route_runs_only_the_selected_branch` (probe P1): `ran` is `x,x`, never `y`. Fails on today's tree (`x,x,y`).
    - `resume_after_failed_gate_does_not_deploy` (probe P1b): `DEPLOY` is never in `ran`.
    - `resume_in_dag_mode_still_releases_successors`: a DAG with a suspended middle node runs its successor after the resume.
    - `conditional_in_dag_mode_keeps_unselected_branch_skipped`.
    - `resume_with_empty_pending_activations` (hand-built record).
    - `checkpoint_without_ready_node_ids_fails_closed`.
    - (Added at execution.) `resume_after_abort_runs_only_the_selected_branch`, `resume_ready_set_modes` (the function on its own, both modes).
    - The existing `suspensions.test.ts`, `route-node.test.ts`, `gate-node.test.ts`, `cyclic-durability.test.ts`, `kill-resume.test.ts` stay green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — resume behavior
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`: a resumed routed or gated run continues only the selected branches
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - `run/main.ts`: new `resumeReadySet({ mode, readyNodeIds, saved, nodes, remainingIndegree, completed, interrupted, owner? })` replaces the inline ready-set code in `resumeUnleased`; it marks the chosen nodes `ready` and returns them sorted. DAG mode keeps the indegree rebuild; superstep mode takes the checkpoint's `readyNodeIds` (filtered to `ready`/`pending`), the nodes saved `failed` (retried, as in DAG mode), the interrupted nodes and the released owner. Exported from `run/main.ts` for the test only; `index.ts` re-exports `run.js` selectively, so no public export and no baseline change.
    - Finding at execution: with the rebuild gone, `cyclic-durability.test.ts` "kill and resume mid-wave" failed: on abort the superstep scheduler's `markRemaining(state, "aborted")` cleared `state.ready` and marked the selected-but-unstarted nodes `aborted` like the unselected ones, so the final checkpoint no longer named them. `run/superstep.ts` now calls `abortRemaining(state)`, which marks the same nodes `aborted` but keeps the ready and running ones in `state.ready` (hence in `readyNodeIds`). DAG mode's `markRemaining` is unchanged. The acceptance criteria and files were amended to match.
    - `checkpoint-core.ts` `parseCheckpointValue` rejects a missing or non-string `readyNodeIds` with `WorkflowCheckpointError("Checkpoint value has no readyNodeIds array")`.
    - Probe `code-reviews/2026-12-05-non-memory/probes/ext-orchestration/p1.ts`: before `ran: x,x,y` and P1b `…,build(resumed),DEPLOY,…`; after `x,x` and P1b never deploys (the resumed run ends on the gate's own `maxIterations`, as the gate keeps failing).
    - Tests: `src/__tests__/resume-selected-branches.test.ts` (8). On the HEAD versions of the three source files the route, gate, abort, empty-pending and missing-`readyNodeIds` cases fail; the two DAG cases pass both ways. Workflows suite 221 pass (`suspensions`, `route-node`, `gate-node`, `cyclic-durability`, `kill-resume` included); `@arnilo/prism-extensions` `bun run test` 0 fail; `src/__tests__/docs.test.ts` 69 pass; `bun run typecheck` green; Biome clean on the touched files.
    - Docs: `packages/extensions/workflows/README.md` (Suspensions: a resume continues only the selected branches), `CHANGELOG.md` `[Unreleased]` "Security, fixed" bullet.
    - No baseline change, no sweep. Later tasks: none invalidated. For REPORT §5 (`resumeUnleased` split): this is the first extraction; the node-state rebuild loop is the next candidate.

- [x] Task 7: Audit export loses no record when the byte budget cuts a page
  - Acceptance Criteria:
    - Functional:
      - When `buildBatch` stops at the byte budget (`audit-export.ts:345`) or truncates to `maxRecords` (`:351`), the unexported tail stays held in memory as the next page, with the page's `nextCursor`. The saved cursor keeps the page's own token in `cursor` and records how many of its items are exported in a new `pageOffset` field (`AuditCursor`, `AuditCursorSaveInput`). The page's `nextCursor` is saved only when its last item is exported, with `pageOffset: 0`.
      - After a restart (no held page) with `pageOffset > 0`, the exporter re-reads the page's token and skips `pageOffset` items. If the re-read page has `pageOffset` items or fewer, it fails with `ERR_PRISM_POLICY_AUDIT_STATE` ("the source no longer serves a partly exported page") and saves nothing; it never skips silently. `AuditPageSource`'s doc states the new rule: a token whose page was partly exported may be read once more after a restart.
      - A cursor loaded without `pageOffset` (written by 0.14.x, or by a host store that does not keep it) is treated as `0`. `createMemoryAuditCursorStore` copies `pageOffset` (it builds the saved cursor from an explicit field list, `:287-294`; Task 1 (e)).
      - A replay of the held page uses the budgets stored with it in `uncommitted` (today ignored), so a retry keeps its batch id.
      - The probe: 10 records of about 400 bytes, `maxRecords: 5`, `maxBytes: 2200`: every record r0–r9 is exported, in order, with continuous sequence numbers, and `verifyAuditBatch` passes over every batch.
      - (Added at execution.) `pageOffset` is optional on both `AuditCursor` and `AuditCursorSaveInput` (the exporter always sets it), so the compat gate sees an additive field. A held page whose token no longer matches the loaded cursor (another exporter moved it) is dropped and the cursor's page is read. A non-empty page that yields no batch (`maxRecords` below 1) stays held instead of being dropped.
    - Performance: No extra source read in one process; one re-read after a restart mid-page.
    - Code Quality: One code path for both cuts (bytes and records); the held page is the existing `uncommitted` map entry with its tail.
    - Security: The audit chain is complete again: a record cannot fall out of the export while the chain verifies. Failing closed on a source that cannot re-serve keeps the gap visible.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/policy/audit-export.ts:61-111,272-300,307-485`
      - `packages/extensions/governance/src/policy/__tests__/audit-export.test.ts`; `packages/extensions/governance/README.md` (audit export)
    - Options Considered:
      - Fail the batch when a page does not fit — rejected: one large record and a small budget would stop the export for good.
      - Read with a smaller `limit` after a cut — rejected: the token is one-shot; the exporter cannot re-read a token it already consumed in this process.
      - Require per-item cursors from the source — rejected: a breaking change to every host source; `pageOffset` works with today's sources.
    - Chosen Approach:
      - Hold the tail, persist an offset, fail closed when it cannot be honoured.
    - API Notes and Examples:
      ```ts
      export interface AuditCursor {
        // …existing fields
        /** Items of the page at `cursor` already exported; 0 when the page is untouched. */
        readonly pageOffset?: number;
      }
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/policy/audit-export.ts`
      - `packages/extensions/governance/src/policy/__tests__/audit-export.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive optional field; at execution: no change, the baseline lists export names only)
      - `packages/extensions/governance/README.md` (host cursor stores must keep `pageOffset`), `CHANGELOG.md`
      - `packages/hosts/host-builder/data/api.json`, `errors.json` (regenerated by `bun scripts/host-builder-index.mjs`; added at execution)
    - References:
      - ext-policy G2; probe `probes/ext-policy/gov3.ts`; REPORT §2.1 row 5, §5 (`exportNext`)
  - Test Cases to Write:
    - `byte_budget_cut_exports_every_record` (probe gov3): all ten ids exported, sequences 1–10, chain verifies. Fails on today's tree (r2–r4, r7–r9 missing).
    - `record_cap_truncation_keeps_the_tail` (a source that returns more than `limit`).
    - `restart_mid_page_resumes_at_the_offset`: a new exporter on the same cursor store and a re-readable source exports the tail once, with no duplicate sequence.
    - `restart_mid_page_on_one_shot_source_fails_closed`: `ERR_PRISM_POLICY_AUDIT_STATE`, cursor unchanged.
    - `cursor_without_page_offset_loads_as_zero`.
    - The existing audit-export tests (retry replays the same batch id, WORM ack mismatch, SIEM pending) stay green.
    - (Added at execution.) `a failed batch on a held tail replays with its own budgets`: a WORM failure on the second (tail) batch, then a retry with `maxRecords: 1`, gives the same batch id and record count as an undisturbed run.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a cursor field and a source contract sentence
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: audit export — the offset and the restart rule
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed (Security note: records could be dropped)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - `audit-export.ts`: the `uncommitted` entry is now `{ token, page, budgets? }`. `buildBatch` takes the page's unexported items (`page.items.slice(pageOffset)`) and stops at `maxRecords` inside the loop, the same `break` as the byte cut, so the old post-loop truncation is gone (one code path). `exportNext` saves the page's own token with `pageOffset = offset + exported` while the page has a tail, and keeps the tail held (with no budgets, so the next call's budgets apply); once the last item is exported it saves `page.nextCursor` (or the old token on a final page) with `pageOffset: 0` and drops the held page. A failed batch replays with the budgets stored at build time. After a restart with `pageOffset > 0` and no held page, it re-reads the token and fails with `ERR_PRISM_POLICY_AUDIT_STATE` ("the source no longer serves a partly exported page") when the page has `pageOffset` items or fewer; a loaded `pageOffset` that is not a non-negative integer fails the same way. `retryPendingSiem` carries `pageOffset` through its save. `createMemoryAuditCursorStore` stores `pageOffset` (`?? 0`). `AuditPageSource`'s doc states the one re-read after a restart.
    - Finding at execution: a required `pageOffset` on `AuditCursorSaveInput` is a compat break in the gate (`./governance#AuditCursorSaveInput`), so it is optional on both types, as the API note shows for `AuditCursor`; the criteria were amended. No baseline file change (it lists export names, not members).
    - Probe `code-reviews/2026-12-05-non-memory/probes/ext-policy/gov3.ts`: before `exported: r0,r1,r5,r6 | missing: r2,r3,r4,r7,r8,r9`; after six batches (seq 1–2, 3–4, 5, 6–7, 8–9, 10), `exported: r0,…,r9 | missing:` (none).
    - Tests: `audit-export.test.ts` gains the describe "a budget cut keeps the page tail" (6 tests). On the HEAD `audit-export.ts`, 5 fail; `cursor_without_page_offset_loads_as_zero` passes both ways (it pins the 0.14.x read). Audit-export file 19 pass; `@arnilo/prism-extensions` `bun run test` 1250 pass, 0 fail; `src/__tests__/docs.test.ts` + `host-builder-kit.test.ts` green; `bun run typecheck` green; Biome clean on the touched files (the existing `policy.test.ts` import-order error is untouched).
    - `bun scripts/release.mjs gate`: no compat finding for this task. It still reports release-time items that predate it (version bumps since v0.14.2, the kernel size budget, the `@arnilo/prism-ai` tarball budget); those belong to the release task.
    - Host-builder index regenerated (`api.json` members of `AuditCursor`/`AuditCursorSaveInput`; `errors.json` line numbers; `ERR_PRISM_POLICY_AUDIT_STATE` now cites the `AuditPageSource` doc comment as its first occurrence).
    - Docs: governance README gains an "Audit export" section (budgets, held tail, `pageOffset`, restart rule, host cursor stores must keep `pageOffset`); `CHANGELOG.md` `[Unreleased]` "Security, fixed" bullet. No sweep. Later tasks: none invalidated.

- [x] Task 8: Retention and `deleteSession` respect scope and every legal hold
  - Acceptance Criteria:
    - Functional:
      - Both stores delete a session through one internal function per store, used by `deleteSession` and by `applyRetention` for every candidate, in one transaction per session:
        1. for `deleteSession` and caller-named `candidates`, the scope check `deleteSession` already uses (`sqliteSessionInScope`, `postgresSessionInScope`: every entry carries the caller's named owner keys); ids found by retention discovery are already owner-column-scoped and skip this step, so entry-less sessions still expire (Task 1 (e));
        2. a hold check by `resource_kind = 'session' AND resource_id = $id` with **no** owner filter, so a hold placed under any scope blocks the delete, served by a new `prism_legal_holds_resource_idx (resource_kind, resource_id)` (migration 014 in both stores, added to the Postgres expected-index list `ddl.ts:542`; the existing index leads with owner columns; Task 1 (e));
        3. the row deletes in the existing order.
      - `applyRetention({ candidates })`: a candidate outside the caller's scope (or absent) is neither deleted nor listed in `skippedHeld`; it appears in no output field, so the result does not reveal another tenant's ids. A held candidate inside the scope is listed in `skippedHeld`. Discovery without `candidates` is unchanged (owner columns, SK-2, are plan 246's fix).
      - `deleteSession` on a held session throws `PersistenceLifecycleError` with code `ERR_PRISM_SESSION_HELD`, names the session id (not the hold reason), and deletes nothing; `agent.sessions.delete` passes the error through (`src/agent/sessions.ts:79` only maps `false` to `SessionNotFoundError`). An absent or out-of-scope session still returns `false`.
      - Races: Postgres locks the session row (`SELECT … FOR UPDATE`) at the start of the delete transaction, and `putLegalHold` for a session resource takes the same row lock before its insert, so a hold placed during a delete either blocks it or waits for it. SQLite runs the delete as an immediate transaction.
      - The kernel's fork cleanup (`src/agent-session/session.ts:1857`, which already catches and treats failure as "not removed") is unchanged.
      - (Added at execution.) The shared delete returns `"deleted" | "missing" | "held"`; `deleteSession` turns `"held"` into the error and retention into `skippedHeld`. A discovered id whose row is already gone is `"missing"` (neither list).
    - Performance: One extra indexed hold lookup per deleted session (the holds table is indexed on resource); retention's per-session statements become one transaction each on Postgres (today each statement is its own round trip, uncommitted as a unit).
    - Code Quality: One delete function per store; `applyRetention` no longer carries its own copy of the delete statements.
    - Security: A tenant can no longer delete another tenant's session by id, and a legal hold blocks every delete path, as `docs/host-security.md:185` states.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/store-sqlite/src/lifecycle.ts:33-175`, `persistence.ts:768-775,1215-1273`
      - `packages/extensions/store-postgres/src/lifecycle.ts:20-165`, `persistence.ts:872-904`
      - `packages/extensions/store-codecs/src/lifecycle.ts:30` (`PersistenceLifecycleError`)
      - `src/agent/sessions.ts:70-82`, `src/contracts-core/session.ts:92`, `docs/agent.md:453`, `docs/host-security.md:185`
    - Options Considered:
      - Filter candidates through the owner columns — rejected: those columns are never written for kernel sessions (SK-1, plan 246), so every tenant-scoped retention would delete nothing; the entry-scope rule is the one `deleteSession` and the kernel use.
      - Return `false` for a held session — rejected: the kernel turns `false` into `SessionNotFoundError`, which would tell a host the session does not exist.
      - Report out-of-scope candidates in a new `skippedScope` field — rejected: it confirms that a foreign id exists.
    - Chosen Approach:
      - One scoped, hold-checked, transactional delete per store, shared by both paths.
    - API Notes and Examples:
      ```ts
      await store.deleteSession("sess-A", { tenantId: "tenantA" });
      // held → throws PersistenceLifecycleError { code: "ERR_PRISM_SESSION_HELD" }
      await store.lifecycle.applyRetention({ tenantId: "tenantA", policy, candidates: ["sess-B"] });
      // sess-B belongs to tenantB → { deleted: [], skippedHeld: [] }
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-sqlite/src/{lifecycle,persistence,ddl,migrations}.ts`, new `session-delete.ts`, `src/__tests__/{lifecycle,sqlite-persistence,evaluations}.test.ts`
      - `packages/extensions/store-postgres/src/{lifecycle,persistence,ddl,migrations}.ts`, new `session-delete.ts`, `src/__tests__/{postgres-integration,postgres-persistence,event-source.integration}.test.ts`
      - `packages/extensions/store-codecs/src/persistence-schema.ts` (migration 014 step, index in the model, `PERSISTENCE_SCHEMA_VERSION` 14), `src/__tests__/persistence-schema.test.ts` (at execution: the error code stays inline, no constant)
      - `scripts/drill-migration-rollback.mjs` (inverts 014), `scripts/phase22-security.test.mjs`, `scripts/compat-baseline/arnilo__prism-extensions.txt` (added at execution)
      - `packages/hosts/host-builder/data/errors.json` (regenerated, new code)
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`, `docs/agent.md` (`delete(id)` row: a held session rejects with `ERR_PRISM_SESSION_HELD`), `docs/migration.md` (added at execution), `CHANGELOG.md`
    - References:
      - stores-knowledge SK-S1, stores-knowledge SK-S2; probe `probes/stores-knowledge/sqlite-probe.ts`; REPORT §2.1 row 6, §2.2, §3.3
  - Test Cases to Write:
    - `retention_candidates_cannot_cross_tenants` (probe): tenantB's `sess-B` under a tenantB hold, tenantA calls `applyRetention({ candidates: ["sess-B"] })` → `deleted: []`, `skippedHeld: []`, entries intact. Fails on today's tree (`deleted: ["sess-B"]`).
    - `retention_skips_a_hold_placed_under_another_scope`: `sess-A` in tenantA, hold placed under another scope (`{ userId: "ops" }`; an unscoped hold is rejected by `assertOwnershipRequired`) → `skippedHeld: ["sess-A"]`.
    - `delete_session_refuses_a_held_session` (probe): `deleteSession("sess-A", { tenantId: "tenantA" })` throws `ERR_PRISM_SESSION_HELD`, entries intact. Fails on today's tree (`true`, 0 entries).
    - `agent_sessions_delete_surfaces_the_hold`: through `createAgent` with the SQLite store.
    - `released_hold_allows_delete`.
    - Postgres twins of the four store tests in `postgres-integration.test.ts`, plus `hold_and_delete_serialize` (two connections: a hold inserted while a delete holds the row lock waits, and the session survives or the hold lands after a completed delete with no orphan).
    - `storeConformance` stays green on both stores.
    - (Added at execution.) `retention_discovery_skips_a_foreign_hold_and_expires_entry_less_sessions` (both stores): discovery deletes an entry-less expired session and skips one held under `{ userId: "ops" }`. `legal_hold_resource_index_is_migration_014` (store-codecs).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new error code on `deleteSession`; retention semantics
    - Docs pages to create/edit:
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`: deletion and retention — scope and holds
      - `docs/agent.md`: the `delete(id)` row
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - One delete per store in a new module: `store-sqlite/src/session-delete.ts` (`deleteSqliteSession`, an immediate `db.transaction`) and `store-postgres/src/session-delete.ts` (`deletePostgresSession`: BEGIN → `SELECT … FOR UPDATE` on the session row → scope check → hold check → the 11 deletes → COMMIT; a refusal rolls back). Each runs (1) the entry-scope check unless `checkScope: false`, (2) `SELECT 1 FROM prism_legal_holds WHERE resource_kind = 'session' AND resource_id = ?` with no owner filter, (3) the deletes in `deleteSession`'s existing order, and returns `"deleted" | "missing" | "held"`. The entry-scope helpers (`entryScopeFilters`, `pushEntryScopeFilters`, the in-scope checks) moved there from `persistence.ts`, which imports them for listing. `deleteSession` throws `PersistenceLifecycleError("session <id> is under a legal hold", "ERR_PRISM_SESSION_HELD")` on `"held"`. Both `applyRetention`s lost their owner-filtered hold read and their own delete statements; they call the shared delete per id with `checkScope: input.candidates !== undefined`. Postgres `putLegalHold` now runs in a transaction that locks the session row (`lockPostgresSessionRow`) before the insert when `resourceKind === "session"`.
    - Migration `014_legal_hold_resource_index` (store-codecs contract + `LEGAL_HOLDS_RESOURCE_INDEX` in the schema model; SQLite `MIGRATION_014_LEGAL_HOLD_RESOURCE_INDEX`, Postgres `buildMigration014Ddl`; both `ADAPTER_INDEX_NAMES`). `PERSISTENCE_SCHEMA_VERSION` 13 → 14. Step 001's checksum is built from the whole model, so the new index is filtered out of the 001 content like every later index; checksums of 001–013 are byte-identical before and after (checked).
    - Finding at execution: the old `applyRetention` deleted entry-less caller-named candidates. Three existing tests relied on it (SQLite and Postgres "delete never resurrects" CAS tests, Postgres "purges event counters", `scripts/phase22-security.test.mjs` T2); each now stamps one in-scope entry before retention, per the criteria. `docs/migration.md` gains a 0.14.x → 0.15.0 section telling hosts to let discovery expire entry-less sessions.
    - Tests: SQLite `lifecycle.test.ts` "scope and every legal hold" (6 tests) — all 6 fail with HEAD's `lifecycle.ts`/`persistence.ts` and pass now. Postgres `postgres-integration.test.ts` "deletion respects scope and every legal hold" (6 tests, including `hold_and_delete_serialize`: a hold waits on a held row lock; a delete waits on an in-flight hold and then throws `ERR_PRISM_SESSION_HELD`) — all fail on HEAD's files, pass now. Migration-history tests that rewind to 10/11/12 also drop 014 (SQLite, Postgres, event-source); counts that pinned 13 read the contract length. `scripts/drill-migration-rollback.mjs` now inverts 014 (drop index + history row) and passes on SQLite and Postgres.
    - Runs: `@arnilo/prism-extensions` `bun run test` 1256 pass, 1 fail (`guardrail-packs` `worst_case_input_scans_inside_the_budget`, a timing test that passes alone; unrelated). `bun run test:postgres:run` against a throwaway `pgvector:pg16` podman container: extensions 65/0, hosts 2/0, phase conformance 5/0 (exit 0); `storeConformance` green on both stores. `phase22-security.test.mjs` 4/0. `src/__tests__/agent-surface.test.ts` + `docs.test.ts` 80/0; host-builder tests green; `host-builder-index --check` fresh; `bun run typecheck` green; Biome clean on the touched files (pre-existing import-order findings elsewhere untouched).
    - Baseline diff (`scripts/compat-baseline/arnilo__prism-extensions.txt`, hand-edited to this task's lines only, because `--update-baseline` would also absorb the memory-system shape change that is not this task's): `PERSISTENCE_SCHEMA_VERSION = 13` → `14`; `prism_legal_holds_resource_idx` added to both `ADAPTER_INDEX_NAMES`; `+ ./store-codecs LEGAL_HOLDS_RESOURCE_INDEX`. No removals. The gate then reports no compat finding for this task.
    - Budgets: the export-count gate (`scripts/budget-gate.test.mjs`) counts every exported name under `src/`; this task adds 8 to `@arnilo/prism-extensions` (`LEGAL_HOLDS_RESOURCE_INDEX`, `MIGRATION_014_LEGAL_HOLD_RESOURCE_INDEX`, `buildMigration014Ddl`, `deleteSqliteSession`, `entryScopeFilters`, `deletePostgresSession`, `lockPostgresSessionRow`, `pushEntryScopeFilters`), measured 1563 vs ceiling 1554 together with Task 5's `parseHooksConfig`. As with Task 7's release-time items, the rebaseline (with a reason entry) belongs to the release task (plan 252); the gate already fails there on the memory-system surface. Retired-name sweep: its one hit (`parseHooksConfig` in `apps/prism-agent/src/host/coding.ts`) predates this task.
    - Host-builder index regenerated (`ERR_PRISM_SESSION_HELD` in `errors.json`, first cited at the Postgres `deleteSession`; `api.json` store exports). Docs: both store READMEs (deletion and retention: scope, holds, row lock, migration 014), `docs/agent.md` `delete(id)` row, `docs/migration.md` section, `CHANGELOG.md` `[Unreleased]` Security bullet. `docs/host-security.md:185` ("Hold always blocks delete") is now true as written; no edit.
    - Later tasks: none invalidated. Plan 246's owner-column migration is 015 (recorded in Task 1 (e)); its `applyRetention` discovery change (SK-2) now goes through `deleteSqliteSession`/`deletePostgresSession` and needs no second hold check.

- [x] Task 9: One approval is one execution, and one suspension resumes once
  - **Re-cut accepted and executed (2026-12-06).** The owner's instruction to complete Task 9 was taken as acceptance of the re-cut proposed in Task 1 (e). The criteria below are the re-cut: S1 consumes per pending entry (no replay window), and K1 builds the claim with a pure `runCheckpointValue(stored)`. The original replay-window text is replaced.
  - Acceptance Criteria:
    - Functional:
      - **S1.** `resumedAsk` (`src/agent-session/session/assemble.ts`) matches a resumed decision only while the pending entry (keyed by its `approvalId`, falling back to the call id for the legacy single `pending`) has live durable status `ready`. The existing `ready→dispatched` mark (`tool-round.ts` `beforeExecute`) spends it on execution, which keeps the two-round gate's rewrite match. The external-driver `ask` (`run-controller.ts`, `consume: true`) spends it when it answers allow, recorded in `RoundContext.consumedResumed`, because that path has no kernel dispatch. After that, a call with the same id and arguments is a fresh call: it asks (or suspends) like any other. `allow_for_run` and `reject_for_run` stay sticky for the run, as today.
      - **K1.** `prepareResume` claims the suspension before it returns: it appends a `run_checkpoint` entry for the suspended run's id (status `running`, the stored counters, deadline, tool grant, loop state, stall window and session limits, built by a pure `runCheckpointValue(stored)` in `persist.ts` and saved through `saveAgentRunState`) whose parent is the branch leaf it just read. The append is always tip-checked, also after `checkout()`, and carries the run's narrowed ownership stamp so the resumed run's scope check holds. A tip conflict is reported as `AgentDecisionError("ERR_PRISM_DECISION_STALE", "suspension already claimed by another resume")`. The claim happens after every validation (decisions, fingerprint) and before `restoreRunSessionState`, before `decision.resolved` is emitted and before any approved call runs.
      - Two concurrent `resume()` calls on the same session object are serialised before the first `await` (an in-flight claim promise on the session); the second fails with `ERR_PRISM_DECISION_STALE` and emits nothing.
      - After a crash between the claim and the end of the replay, the branch tip is the claim, so `pendingSuspensionOf` returns nothing (no second resume) and `session.continue()` takes over. With `durability: "turn"` it restores the claim through `continuationCheckpoint` and continues under the suspended run's id; otherwise it starts a new run. An approved call that had not settled is answered by the existing continuation path (`tool_call_outcome_unknown` with an effect store that recorded the dispatch, else `tool_call_interrupted`), never re-executed.
      - The guarantee across handles needs a store with `tipCheck` (memory, SQLite, Postgres; JSONL within one store instance). `docs/agent.md` says so.
      - Neither fix keys anything new on a tool-call id beyond the pending entry the suspension recorded, and both hold when a provider repeats `call_0` (plan 243 is not required).
    - Performance: One extra store append per resume (the claim). No change for runs that are not resumes.
    - Code Quality: No new entry kind and no new error code. The claim reuses the `run_checkpoint` entry and `saveAgentRunState`; `resumedAsk` reads the live entry status, plus a consumed set on the round context (driver path only), not on the session.
    - Security: Closes two approval bypasses: one `allow_once` can no longer authorise repeated executions, and a retried approval webhook or a second worker can no longer run an approved tool twice.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session/assemble.ts:113-215,827-910`; `src/agent-session/session/tool-round.ts:392-411,610-652`; `src/loop/run-controller.ts:397-450`
      - `src/agent-session/session.ts:737-866,1053-1058,1574-1631`; `src/suspended-run.ts:107-119`; `src/agent-session/session/persist.ts:189-247`; `src/agent-session/continue.ts:28-48`; `src/agent-approval.ts:268-273`
      - `docs/agent.md` (resume, `:254`, `:564`), `docs/host-security.md:249` ("a valid `allow_once` applies exactly once")
    - Options Considered:
      - **S1:** match by call id and arguments but clear the decision on first match — rejected: the gate runs `tool.call` in two rounds, and a rewrite in round 2 is matched again by design; the replay window is the precise scope. Wait for plan 243's unique ids — rejected: the fix must hold on its own, and the bypass is an approval matched outside the replay, which unique ids alone would hide rather than bound.
      - **K1:** a new `resume_claim` entry kind — rejected: a new `SessionEntryKind` is a store contract change every store and the conformance suite must learn, and `run_checkpoint` already carries a running run's state that `continue()` understands. Claim in memory only (a `createMemoryRunStateCell`, as today) — rejected: that is the defect; the guard must be in the store. Run the replay inside a store lease — rejected: no lease contract exists for sessions, and the tip check already is one.
    - Chosen Approach:
      - (Re-cut) The pending entry's live status bounds the resumed `allow_once`; a tip-checked `run_checkpoint` is the durable claim. The replay window was dropped: the driver `ask` reaches `resumedAsk` outside the replay (Task 1 (e) S1).
    - API Notes and Examples:
      ```ts
      // two workers, one store
      const [a, b] = await Promise.allSettled([collect(s1.resume(allow)), collect(s2.resume(allow))]);
      // exactly one fulfils; the other rejects with ERR_PRISM_DECISION_STALE; the tool ran once
      ```
    - Files to Create/Edit:
      - `src/agent-session/session/assemble.ts` (`resumedAsk`, `resolveAskDecisions` `consume`), `src/loop/run-controller.ts` (driver `ask` passes `consume: true`), `src/agent-session/session/types.ts` (`consumedResumed`), `src/agent-session/session.ts` (`prepareResume` guard, `claimSuspension`, `appendClaim`, forced tip), `src/agent-session/session/persist.ts` (`runCheckpointValue`, `runCheckpointEntry`), `src/contracts-run-state.ts` (`resume` doc)
      - `src/__tests__/resume-once.test.ts`, `packages/extensions/store-sqlite/src/__tests__/resume-once.test.ts` (created); `src/__tests__/loop-state.test.ts` (fixture shares its provider across the two "processes"); `src/__tests__/session-resume.test.ts`, `src/__tests__/resume-gate-integrity.test.ts` unchanged and green
      - `docs/agent.md` (resume: the claim, the store requirement, `ERR_PRISM_DECISION_STALE` on a second resumer), `CHANGELOG.md`
      - `scripts/budgets.json` (kernel source lines and bytes, only if the gate reports growth; with a dated reason)
    - References:
      - kernel-run S1, kernel-run K1; probes `probes/kernel-run/p1b.ts` (A: double resume; B: `allow_once` reused), `p1-double-resume.ts`; REPORT §2.2 rows 1–2, §3.4; plan 243 (unique ids, independent)
  - Test Cases to Write:
    - `allow_once_runs_once_when_the_provider_repeats_the_call_id` (probe B): a provider that emits `call_0` with the same arguments for three turns under `askEveryTool()`; one `allow_once` gives one execution, then a `decision.pending` (the run suspends again). Fails on today's tree (three executions, no pending). Tested from the default loop and from a custom loop that calls `executeTools`.
    - `rewrite_in_round_two_still_matches_the_resumed_decision`: the plan 177 Task 3 case stays green inside the replay.
    - `two_handles_resume_once` (probe A): two agents over one memory store resume together; one fulfils, one rejects `ERR_PRISM_DECISION_STALE`, the tool ran once, no `decision.resolved` from the loser. Fails on today's tree (two executions, then `session_conflict`).
    - `same_handle_concurrent_resume_is_refused`.
    - `two_handles_resume_once_on_sqlite`: the same over the SQLite store (in `packages/extensions/store-sqlite/src/__tests__/`).
    - `crash_after_claim_continues_not_resumes`: claim appended, process "dies" (no replay); `resume()` reports `ERR_PRISM_DECISION_STALE`; `continue()` restores the claim and answers the approved call as outcome-unknown.
    - `sticky_allow_for_run_still_applies_after_replay`.
    - Added at execution: `checkout_to_a_resumed_suspension_cannot_resume_it_again` (a handle on the old leaf sees the suspension as its tip; the forced tip append conflicts) and `the_claim_is_a_running_checkpoint_on_the_branch` (the claim's parent, run id, status, no pending calls).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — resume semantics (one execution per `allow_once`; a claim entry on the branch; a second resumer fails stale)
    - Docs pages to create/edit:
      - `docs/agent.md`: resume section (API page structure: outputs and security notes)
      - `docs/migration.md`: a 0.15.0 section (one execution per `allow_once`, the claim entry, a stale second resumer)
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - **Re-cut.** The owner asked for Task 9 to be completed, which was taken as acceptance of the re-cut in Task 1 (e). The criteria above were rewritten to it.
    - **Reproduced first.** Probes `p1b.ts` and `p1-double-resume.ts` on the tree before the change: (A) two handles, two executions for one approval, then `session_conflict`; (B) `call_0` repeated three turns, three executions from one `allow_once`, no `decision.pending`. After the change: (A) one execution, the loser `ERR_PRISM_DECISION_STALE`; (B) one execution, then `run.suspended` with one `decision.pending`.
    - **S1** (`assemble.ts`): `resumedAsk` finds the pending entry only while its live status is `ready` (`ctx.resumed` is the same object as `session.activeDurable`, so `.state` is the live state the `beforeExecute` mark rewrites), and returns `undefined` (a fresh call) once the key is in `ctx.consumedResumed`. `resolveAskDecisions` takes `consume`; the driver path (`run-controller.ts`) passes `consume: true`, so an allowed vendor re-ask spends the entry. `RoundContext.consumedResumed` is a new `Set<string>` built in `assembleRoundContext`. A replayed `reject_once` entry stays `ready`, so a repeat of a rejected call is still denied without asking (fail closed; not spent).
    - **K1** (`session.ts`, `persist.ts`): `prepareResume` sets `resumeClaiming` synchronously (a second resume on the handle throws stale before any await) and calls `claimSuspension`. It reads the branch, checks scope, finds the suspension, resolves the decisions, checks the fingerprint, then saves `runCheckpointValue(stored)` through `saveAgentRunState` and appends it with `appendClaim`. `appendClaim` sets `parentId` to the current leaf, forces `tip: true` in `appendNow` (new `forceTip` argument), and maps `SessionAppendConflictError` to `AgentDecisionError("ERR_PRISM_DECISION_STALE", "suspension already claimed by another resume")`. `restoreRunSessionState` moved after the claim. `writeRunCheckpoint` now builds its entry through the shared `runCheckpointEntry`.
    - **Finding at execution (scope stamp).** The first claim had no owner stamp, because `appendNow` stamps `activeOwnership ?? scope` and no run is active yet. So a channel resume with `ownership` failed its own run's scope check (`SessionNotFoundError`; the channels suites went red). The claim now carries `ownershipStamp(narrowScope(...))`. Criteria amended.
    - **Finding at execution (fixtures).** `loop-state.test.ts` `per_run_loop_state_survives_suspend_and_resume` built a fresh provider for the second "process". That provider re-emitted `c1` after the resume, and the test passed only through the reused `allow_once`. The fixture now shares one provider across both agents (`agentWith(..., provider)`). The channels suites needed no change once the stamp was fixed. `session-resume` and `resume-gate-integrity` were unchanged and green.
    - **Crash path.** `crash_after_claim_continues_not_resumes` kills every append from the tool-result row on (a real crash writes nothing more). The claim is then the tip, `resume` is stale, and `continue()` under `durability: "turn"` completes under `first.runId` with one execution; the call is answered `tool_call_interrupted` (no effect store). With a store that fails one append and then recovers, the dying run writes its own `tool_call_not_dispatched` row first. That label is inaccurate for a call that ran, but it predates this task (run-failure settlement, `syntheticFailureResult`), so it is recorded for Further Actions.
    - Tests: `src/__tests__/resume-once.test.ts` 9 tests, 7 fail on the HEAD kernel files (the rewrite and sticky cases are regression guards and pass both ways). `store-sqlite/src/__tests__/resume-once.test.ts` `two_handles_resume_once_on_sqlite` passes. The resume, loop-state and driver-conformance suites: 40/0. `packages/hosts/channels`: 150/0. `docs.test.ts`: 69/0. `security:threat-suites`: 52/0. `bun run typecheck`: green. Biome: clean on the new files; the import-order findings in `persist.ts`, `types.ts` and `loop-state.test.ts` were there before and were left alone.
    - Full `bun run test` (exit 1). Every failing test is a repo gate that was red before this task: `ranges` bumps, limit inventory (hooks-json and memory constants), lint, phase54/package-truth, live-matrix doc, retired-name sweep (`parseHooksConfig`), dead-export table, release tooling, the host-builder eval lock (re-registered only at release), and tarball budgets. Also load-sensitive flakes that pass alone: `field-policy` microbenchmark, `leak-processes`, remote `conformance` timing, `branch_read_cost_is_linear_in_depth`, guardrail `worst_case_input_scans_inside_the_budget`.
      - Two gate rows were from this task. The non-null-assertion budget (`src` 550 vs 542, plus 3 sites outside the allowlist) was fixed by removing every `!` from the two new test files.
      - The other is the kernel size budget: this task's share is +110 source lines and +2 root exports (`runCheckpointValue`, `runCheckpointEntry`). The kernel was already about +24 lines over from other uncommitted kernel work (Task 3's notes record it red). As in Task 8, the rebaseline with a dated reason goes to plan 252, not here, so it does not absorb work that is not this plan's.
    - Host-builder index regenerated: `errors.json` now samples `ERR_PRISM_DECISION_STALE` from the claim. The `api.json` regeneration also absorbed memory-system surface from uncommitted plan 220 work. `--check` is fresh.
    - No compat baseline change: the new exports are not public subpaths, and the gate shows no compat finding. No sweep: nothing retired.
    - Docs: `docs/agent.md` (the resume fail-closed list; one execution per `allow_once`; new "One suspension resumes once" section: claim, `tipCheck` requirement, crash and `continue()`; cost line), `docs/migration.md` (0.15.0 section), `CHANGELOG.md` `[Unreleased]` Security bullet, and the `Session.resume` doc in `contracts-run-state.ts`. `docs/host-security.md:249` ("a valid `allow_once` applies exactly once") is now true as written; no edit.
    - Not run here: Postgres. No store code changed, and the claim relies on Postgres's existing `tipCheck`, which the Task 8 run (`test:postgres:run` exit 0) covered. A Postgres twin of `two_handles_resume_once` is a Further Action.
    - **Follow-up fix (2026-12-06, owner request): a call that ran keeps its outcome.** The crash path above found that `dispatchToolCallsInOrder` (`src/loop/dispatch.ts`) answered a call `tool_call_not_dispatched` when the call had run and only its result append failed. The serial catch passed that call to `settleUnanswered`. The parallel tail stopped at the first failed append, so the sibling calls' results were never written. Now `settleRanCall` retries the real result once, else writes `tool_call_outcome_unknown` (no second `tool.completed`). The serial path then settles from the next call; the parallel path answers every call and rethrows the store's error. Tests: three in `loop-dispatch.test.ts` (`ran_call_keeps_its_result_after_a_failed_append` serial and parallel, `ran_call_falls_back_to_outcome_unknown_when_its_result_cannot_be_written`) and `a_recovered_store_keeps_the_result_of_a_call_that_ran` in `resume-once.test.ts`. All four fail on the HEAD `dispatch.ts` and pass now. `bun test src` (kernel only): 2450 pass, 1 fail, `host_adapter_passes_adapter_conformance`, which hits the 5 s default timeout and passes under its package's `--timeout=0`. Docs: `docs/tools.md` ("A call always has a result"), `docs/loop.md`, and a `CHANGELOG.md` Fixed bullet. Backlog entry removed.
    - Plan 243: the fix keys only on the pending entry (`approvalId`, or the call id for legacy `pending`) and holds with repeated provider ids, as Task 1 (g) asks. Plan 243 Task 2 must keep `consumedResumed` and the `resumedAsk` lookup keyed that way.

## Verification (whole plan)

- `timeout 900 bun run build:core`
- `timeout 900 bun run typecheck`
- `timeout 900 bun run --filter @arnilo/prism-tools test`
- `(cd packages/extensions && timeout 900 bun test)`
- `timeout 900 bun run --filter @arnilo/prism-agent test`
- `timeout 900 bun test src/__tests__/resume-once.test.ts src/__tests__/session-resume.test.ts src/__tests__/resume-gate-integrity.test.ts`
- `env -u CLAUDECODE timeout 1800 bun run test:postgres` (Postgres via podman; Task 8)
- `timeout 600 bun run security:threat-suites`
- `timeout 600 bun scripts/host-builder-index.mjs --check`
- `timeout 900 bun test --timeout=0 src/__tests__/docs.test.ts`
- `timeout 3000 bun run test`
- `timeout 900 bun scripts/release.mjs gate`

### Results (2026-12-06)

Run at the end of Task 9, over the uncommitted tree.

- `bun run typecheck` (includes `build:core`): green.
- `bun run test` (all workspaces): every suite passes except the repo gates listed in Task 9's notes. Those were red before this plan or belong to the release (plan 252); the rest are load-sensitive flakes that pass alone.
- `src/__tests__/resume-once.test.ts`, `session-resume.test.ts` and `resume-gate-integrity.test.ts`: green.
- `test:postgres:run`: exit 0 at Task 8 (extensions 65/0, hosts 2/0, conformance 5/0). Not re-run after Task 9, which changed no store code.
- `security:threat-suites`: 52/0. `host-builder-index --check`: fresh after the regeneration. `docs.test.ts`: 69/0.
- `release.mjs gate`: exit 1. It reports no compat break; the one additive line is Task 7's optional `pageOffset`. Also red:
  - `ranges` version bumps;
  - the `@arnilo/prism-ai` tarball budget;
  - the kernel size budget (packed +18672, unpacked +56293, root exports +2, source lines +134; Task 9's share is +110 lines and +2 exports).
  All three are release work for plan 252.

## Compromises Made

- **Budget rebaselines deferred to plan 252.**
  - Task 8 added 8 exports to `@arnilo/prism-extensions` (measured 1563 vs ceiling 1554, with Task 5's `parseHooksConfig`).
  - Task 9 added 2 kernel root exports and about 110 kernel source lines.
  - The kernel and `prism-ai` budgets were already red from other uncommitted work. Rebaselining here would have absorbed growth that is not this plan's.
  - Implication: `budget-gate` stays red until plan 252 rebaselines with dated reasons.
- **Compat baselines hand-edited (Task 8).** `--update-baseline` would also have taken in the memory-system shape change. Plan 252 must regenerate the baselines on the release tree.
- **Retired-name sweep hit `parseHooksConfig`** (Task 5, `apps/prism-agent/src/host/coding.ts`). It is left red for the release sweep.
- **A replayed `reject_once` stays matchable (Task 9).** A later repeat of a rejected call with the same id and arguments is denied without asking. This fails closed and is kept.
- **The cross-handle resume guarantee needs `tipCheck` (Task 9).** On the JSONL store across instances, or on a third-party store without `tipCheck`, two processes can still both claim. `docs/agent.md` says so.
- **No 0.14.4 patch (owner, 2026-12-06).** TC-S1, TC-S2 and kernel S1 stay exposed in the published 0.14.3 until 0.15.0, which ships directly once every Phase 20 fix is in (plan 252).

## Further Actions

- **P1, plan 252: rebaseline the budgets.** Kernel size and root exports, `@arnilo/prism-extensions` export count, `prism-ai` tarball, non-null-assertion totals from the memory work. Each needs a dated reason. Then regenerate the compat baselines and re-register the host-builder eval lock on the release tree.
- **P2: a Postgres twin of `two_handles_resume_once`.** The claim's guarantee rests on the store's `tipCheck`; SQLite and memory are tested, Postgres only through the generic tip-check conformance.
- **Done (2026-12-06): the label a failed run writes for a call that ran.** Found by Task 9's crash test. Fixed in `src/loop/dispatch.ts`: a call whose result row failed to append gets its real result retried once, else `tool_call_outcome_unknown`; never `tool_call_not_dispatched`. The parallel path also keeps appending its siblings' results. See Task 9's notes.
- **P2, plan 243: keep the S1 keys.** `consumedResumed` and `resumedAsk` must stay keyed by `approvalId` (or the kernel id), never the provider id.
- **P1, plan 252: release 0.15.0 directly** after every Phase 20 fix lands (owner, 2026-12-06: no 0.14.4 patch).
- **P2: a local-path push remote runs `receive-pack` under the remote's own config** (Task 1 note, Task 3). No preflight sees that config. It was meant for plan 242's forge review, which did not take it; recorded in plans/backlog.md by plan 252 Task 4 (2026-12-09).
