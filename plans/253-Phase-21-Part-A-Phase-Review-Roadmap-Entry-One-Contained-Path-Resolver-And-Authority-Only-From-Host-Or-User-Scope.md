# Phase 21 Part A — phase review, the Phase 21 roadmap entry, one contained-path resolver, and authority only from host or user scope

## Objectives

- Review the contracts the whole of Phase 21 touches before any of its plans changes code, and write the Phase 21 roadmap entry (post-0.15.0 hardening).
- **One contained-path resolver (REPORT §3.1).** A check that resolves a path one way and a tool that resolves it another is the root of the worst coding-tool hole of the 2026-12-05 review and recurs in four other packages. Today there are at least seven copies of "is this path inside the root": the kernel's `isPathInside`/`isPathInsideReal` (`src/node/trust.ts:13-49`), the coding package's `security/path-containment.ts:8-55`, the hard-deny checker (`packages/tools/coding/src/hard-deny.ts:33-62`), `resolveContainedMutationPath` (`agent/mutation-path.ts:26-51`), `resolveRepoPath` (`agent/repository/path.ts:30-62`), the driver-kit's string-only `contain` (`src/driver-kit/materialize.ts:36-41`), and host-builder's `containedPath` (`packages/hosts/host-builder/src/install/install.ts:93-117`). Each returns a boolean or a path computed differently from the path the caller then opens. This plan adds one kernel helper that returns the realpath-resolved, contained path, used by the check and by the tool, and fixes its instances:
  - **tools-coding TC-S6.** `resolveContainedMutationPath` returns a missing path or a symlink after a lexical check only (`mutation-path.ts:35-51`), so with `ws/dirlink -> ../out`, a `move` to `dirlink/new` and a `delete` of `dirlink/vlink` resolve as contained. The package hook catches it; a host that builds `createCodingTools(cwd, …)` directly does not.
  - **tools-work TW-S2.** `resolveSandboxPath` is lexical (`packages/tools/work/src/tools/filesystem.ts:12-21`) and the package's filesystem (`tools/local-filesystem.ts:10-33`) supplies no `assertPathInsideRoots`, so with `root/link -> ../outside`, `office_generate {outputPath:"link/escaped.docx"}` writes outside the root and `office_parse` reads it back.
  - **tools-work TW-S3.** `m365_file_draft_upload` and `gws_file_draft_upload` take a model-supplied `filePath` that is any host path (`connectors/file-bytes.ts:77-80`, schema `m365-tools.ts:191`, `gws-tools.ts:191`), and the CLI adapters pass it to the vendor binary at execution (`microsoft365.ts:158-159`, `google-workspace.ts:235`) without re-checking the approved content hash.
  - **kernel-plumbing KP-S4 + KP-3.** `RunDirectory.overlay` writes each overlay file through `contain`, a pure string check (`src/driver-kit/materialize.ts:36-41,76-77`): a worktree symlink `.vendor/hooks.json -> <outside>` makes the overlay overwrite the outside file, and dispose removes only the link. An overlay path that already exists in the worktree (a tracked `.vendor/settings.json`) is overwritten and then deleted on dispose (`:88`).
  - **host-builder-app S2.** `prism-host-builder install` checks the skill directory with `containedPath` but writes and removes each file with a bare `join` (`install.ts:220-224`), so a checked-in `references` symlink receives seven `.md` files outside the project, and stale removal (`rmSync`, `:221`) deletes through it.
  - **stores-knowledge SK-S3.** The wiki store accepts any string as a source's `path` (`packages/knowledge/wiki/src/store.ts:421-422`) and `sourceText` reads `join(root, record.path)` (`:476-480`), so a checked-in `sources/x/source.json` with `"path": "../../../../home/u/.ssh/id_rsa"` returns that file.
- **Workspace content treated as host configuration (REPORT §3.2).** Write the rule "fields that grant authority come only from host or user scope, never from the project directory" into the kernel docs and the package conformance kit, give it a kernel mechanism, and fix its instances:
  - **kernel-plumbing KP-S3.** `trustProject` receives name, version and capabilities only (`src/manifest/load.ts:13-21,43-52`); a project override is shown with the user entry's own version and capabilities, so `enabled: false` on the user's guardrail package, a re-pointed `slots.credentials`, or an overridden driver `binary` is invisible.
  - **kernel-plumbing KP-S5.** A skill description reaches the system-role catalog with newlines intact (`src/skill-disclosure.ts:116-120`), and a skill name has no length cap (`src/contribution-parsing.ts:489,522-526`).
  - **kernel-plumbing KP-S8.** `prism config` imports a project package's module (`src/manifest/maintain.ts:116-120,159`) with no trust gate, while `prism verify` requires `--trust-project` (`src/cli-manifest.ts:253-255`); `prism add` imports the module in the CLI process, with the registry tokens in its environment, before it prints the capabilities (`src/manifest/install.ts:250-260`, `src/cli-manifest.ts:170-176`).
  - **ext-policy S6.** The MCP stdio fingerprint hashes env keys but not values (`packages/extensions/mcp/src/trust.ts:56-65`), the prompt shows only the command (`:159-164`), and the tool identity digest omits the description (`bridge.ts:277-281`).
  - **tools-work OA-S3.** With a remote `source` and no `baseUrl`, the OpenAPI document's own `servers[0].url` decides where configured header secrets go (`packages/tools/openapi/src/index.ts:88-91`); `limits.maxRetries` retries `POST`/`PUT`/`PATCH`/`DELETE` with no idempotency header (`execute.ts:163-185`).
  - **REPORT §3.2 (found while drafting plan 241).** The reference host reads its host config from `<cwd>/prism-agent.json` by default (`apps/prism-agent/src/cli/run.ts:18-19`), so a workspace that is also the cwd can ship its own host config, and an agent with `approval: "edits"` can write it.

## Expected Outcome

- `roadmap.md` has a Phase 21 entry (Parts A–O, plans 253–267) and an Order line; this plan's review records every Phase 21 contract and the corrections later plans need.
- `@arnilo/prism` exports `resolveContainedPath` (async), `resolveContainedPathSync`, `createContainedPathResolver` and `PathContainmentError`. Each returns the path to operate on — realpath-resolved, or lexical for a container root — or a typed refusal. The kernel's `isPathInsideReal` and the coding package's four containment copies are gone; every caller uses the helper, and a check and its tool call the same function on the same input.
- Every instance listed above is closed by a named test that starts from its probe scenario.
- A package config schema can mark a top-level key `"x-prism-authority": true`. The loader refuses such a key when its value comes from the project manifest (`config_scope_denied`), before `setup`; `prism config --project` refuses it before writing. `packageConformance` checks the rule. The shipped packages mark their authority-granting keys; MCP's ad hoc `trusted` warning is replaced by the kernel rule.
- `trustProject` sees, per project entry, whether it installs or overrides, its config key names, `enabled`, `optional`, and the project's `slots`, plus a digest of the manifest bytes a host can key a persisted answer on.
- Skill catalog lines are single-line and bounded; `prism config` on a project-scoped package needs `--trust-project`.
- The MCP trust fingerprint and prompt cover env values (literal) and ref names; a tool whose description or annotations change after listing is refused at call as "definition changed".
- OpenAPI refuses a spec that sets `headers` without `baseUrl`, and retries an unsafe method only when it sends an idempotency key.
- The reference host refuses to start when its host config file lies inside its configured workspace.

This plan implements roadmap **Phase 21 Part A** (owner decision 2026-12-05: every finding of `code-reviews/2026-12-05-non-memory` below high severity is planned and released after 0.15.0). Phase 21 does not exist in `roadmap.md` yet: Task 2 writes it. The plan adds kernel exports and a config-schema keyword, retires a kernel export, and changes the manifest trust request, so **Task 1 is the phase review**, and it covers the contracts of every Phase 21 plan, not only this one. **Released after 0.15.0; no version bump or publish.** Which release carries Phase 21 is an owner decision recorded in Task 2.

Dependencies on Phase 20 (all must be complete, since 0.15.0 ships first): plan 241 Task 3 makes the coding root check resolve `~`, `@` and `file://` with the tools' own `resolveToCwd`/`resolveReadPath` (tools-coding TC-S1); Task 4 below replaces that local fix with the kernel resolver and keeps 241 Task 3's tests green. Plan 241 Task 4 adds the `.git/` write deny and the git config preflight (TC-S2); plan 242 Task 3 folds the `.git/` deny into protected paths (TC-S4), Task 1 makes atomic writes follow symlinks to their realpath, and Task 5 adds a lexical root check for container sandboxes (TC-D4). Plan 241 Task 5 makes hooks-json `allowCommands`/`env` factory-only (ext-policy S1); Task 9 below generalises that move into the kernel rule. Plan 251 edits the work connector helpers (tools-work TW-1) and the OpenAPI executor (OA-S1); Tasks 5 and 14 build on what it leaves there. The wiki store is reworked by memory-track plan 222 (not yet run); Task 8 fixes today's `store.ts` and names the rule plan 222 must keep.

The probe scripts that reproduced these findings are in the git-ignored `code-reviews/2026-12-05-non-memory/probes/`, so each task restates its scenario and turns its probe into a named test first.

Cost knobs: none added. The resolver costs one `realpath` per root (cached per resolver) and at most one `lstat`/`realpath` walk per path argument, the same order as today's checks.

## Tasks

- [ ] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line` from today's tree:
      - (a) **This plan's seams.**
        - Every path-containment function in `src/` and `packages/` (`timeout 60 git grep -nE "isPathInside|realpathNearest|containedPath|resolveContained|resolveRepoPath|resolveSandboxPath|function contain\b"`), what it returns (boolean or path), whether it follows links, how it handles a missing target, and every caller (`graft callers <sym> --depth all`). Include `packages/tools/browser/src/uploads.ts:34-61` (a further copy, owned by plan 264) and `packages/extensions/context-files/src/{instructions,nested}.ts` (callers of the kernel's `isPathInside`/`isPathInsideReal`).
        - The coding package after plans 241 and 242: `targets.ts` (the resolver choice per tool from 241 Task 3), `hard-deny.ts` (the containment checker, the `.git/` rule or the protected-path matcher, the container-root lexical check), and which tools call which resolver (`read`, `write`, `edit`, `delete`, `move`, `glob`, `grep`, `ls`, `diagnostics`, `language/intelligence.ts:391,629`, `agent/effects.ts:44-99`).
        - The published exports this plan retires or adds: `isPathInsideReal` in `scripts/compat-baseline/arnilo__prism.txt:664`; `isPathInside`, `isPathInsideReal`, `assertPathInsideRoots`, `realpathNearest`, `resolveRepoPath`, `resolveContainedMutationPath` in `scripts/compat-baseline/arnilo__prism-tools.txt` (`./coding`), and every docs page that names them (`docs/coding-security.md`, `docs/settings-auth-trust-security.md`, `packages/tools/coding/README.md:127,338`).
        - The config provenance path: `resolvePackageConfig` (`src/packages/config.ts:90-144`, per-top-level-key `sources`), where the loader passes `manifestScopes` (`src/packages/loader.ts:390`), `configure` (`src/manifest/maintain.ts:147-165`), `PackageAPI.configSources` (`src/packages/api.ts:134`), and the two package readers of it (`packages/extensions/mcp/src/package.ts:211-216`, `trust.ts:141-142`).
        - The schema keyword list (`src/packages/schema.ts:79-95`) and its keyword checks (`:214-228`), so the new keyword follows `x-prism-secret`.
      - (b) **Every other Phase 21 plan's contract**, one line each with the cited seam, so a plan that assumed a different seam is named now:
        - 254 (ownership end to end): `PackageAPI.credentials.resolve` overloads (`src/packages/api.ts:216-226`), the kernel request token (`src/packages/loader.ts:796-830`), `SessionContext` (`src/session-context.ts:9-35`), the `decision.resolved` event (`src/contracts-protocol.ts:384-389`), and whether plan 245 Task 6 (credentials `store`/`delete` request argument) landed or was dropped by the owner.
        - 255 (kernel run path remaining) and 256 (kernel plumbing remaining): the kernel seams they name (subscriber lists, session idle eviction, `disable.packages`, `packages.instances`, the driver-kit signal ladder), and whether any of them edits `src/driver-kit/materialize.ts` or `src/manifest/*` after Tasks 6, 9–11 here.
        - 257 (providers remaining): `registerKeyedProvider` in provider-kit; it must keep the request threading plan 254 adds to kilo and System One.
        - 258 (coding tools remaining): every task that touches containment (TC-S5 `native` sandbox ask, TC-S7 glob matcher, TC-S8 command rules) must use the resolver from Task 3.
        - 259–265: the package seams each names (policy packages, orchestration, stores and knowledge, protocol hosts and the host kit, channels and evals, web and browser, work and OpenAPI), one line each.
        - 266 (host-builder, reference host, templates, examples): `apps/prism-agent/src/host/config.ts` (Task 15 here edits the config loader; plan 266 Task 2 replaces the validator with a schema) and `packages/hosts/host-builder/src/install/install.ts` (Task 7 here).
        - 267 (hygiene and complexity): the Biome complexity ceiling and the kernel util subpath; whether the resolver belongs in that subpath (expected: no — it is a root export beside `isPathInside`).
      - (c) For each Scope bullet of Part A: expressible with what exists, or a kernel addition (kind, payload, result, combination rule, error policy, firing primitive). Expected additions: the resolver functions and `PathContainmentError` (a pure function, no hook), the `x-prism-authority` schema keyword and the `config_scope_denied` load error, and new optional fields on `ManifestTrustRequest`. No hook, slot or primitive.
      - (d) **Kernel placement proof** for the resolver: no hook, slot, `PackageAPI` member or `RunController` primitive can express a pure path function; it is needed by at least two packages (coding, work, host-builder, wiki) plus the kernel's own driver-kit and contribution discovery.
      - (e) **Assumptions the later tasks make**, each confirmed or corrected:
        - Task 3: `fs.promises.realpath` and `fs.realpathSync` agree on every case in the test table on Linux and macOS (case-insensitive volumes resolve case); the kernel root barrel stays under the size budget (`scripts/budgets.json`).
        - Task 4: which coding tools must act on a symlink itself rather than its target (`delete` and `move` of a link remove or move the link; `write`/`edit` follow it after plan 242 Task 1), so the resolver's `final: "nofollow"` mode is used exactly there.
        - Task 5: whether plan 251 kept `filePath` in the model-facing upload schemas and how drafts persist it (`packages/tools/work/src/connectors/drafts.ts`).
        - Task 6: every caller of `RunDirectory.overlay` (`packages/hosts/driver-process/src/driver.ts:207`, the adapter template, tests) and whether any adapter relies on overwriting a tracked file.
        - Task 9: the list of authority-granting top-level config keys per shipped package (a starting list is in Task 9), and whether any shipped manifest, example or test sets one of them from a project manifest today.
        - Task 10: every caller of `ManifestTrustRequest` (`timeout 60 git grep -n "trustProject"`), so the added fields break no host.
        - Task 11: whether `importDefinition` can run in a child `bun` process and return name, version and capabilities as JSON, and how long that adds to `prism add`.
      - (f) A verdict. A finding that invalidates a task stops the plan for a re-cut; a finding that changes another Phase 21 plan is written as "Plan NNN assumed X; the code does Y" for that plan's executor.
    - Performance: n/a — read-only.
    - Code Quality: Each correction is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: Records which instances are reachable from model output alone (TC-S6 through a host that skips the hook, TW-S2/TW-S3, SK-S3 through a checked-in wiki) and which need a cloned workspace (KP-S3, KP-S4, KP-S5, S2, the host config file), for the CHANGELOG's Security section.
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/REPORT.md` §3.1, §3.2, §5, §6; area reports `tools-coding.md` (TC-S6), `tools-work.md` (TW-S2, TW-S3, OA-S3), `kernel-plumbing.md` (KP-3, KP-S3, KP-S4, KP-S5, KP-S8), `host-builder-app.md` (S2), `stores-knowledge.md` (SK-S3), `ext-policy.md` (S6)
      - `roadmap.md` §1.4, §2.6 (`PackageAPI`), §2.7 (manifest and trust), Phase 19 entry (`:2527-2589`), "Out of scope" (`:2632-2650`)
      - Plans 241 (Tasks 1, 3–5), 242 (Tasks 1, 3, 5), 245 (Task 6), 246 (Tasks 1–2), 247 (Task 7) for the seams Phase 21 builds on
      - Plan 225 Task 1 and plan 241 Task 1 (the shape of a phase review)
    - Options Considered:
      - Review only this plan's seams — rejected: plans 254–267 share seams with this plan (coding containment, manifest trust, the reference host config) and the brief asks for one review of the phase.
      - Skip the review — rejected: Tasks 3, 9 and 10 add or retire kernel exports and a schema keyword, which later plans depend on.
    - Chosen Approach:
      - Read the code, write the inventory and corrections into this task's note, then confirm or re-cut Tasks 3–15.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers isPathInsideReal --depth all
      timeout 60 graft callers resolveContainedMutationPath --depth all
      timeout 60 graft callers resolvePackageConfig --depth all
      timeout 60 git grep -n "trustProject" -- src packages apps examples
      ```
    - Files to Create/Edit:
      - `plans/253-…md`: the task note only
    - References:
      - REPORT §3.1, REPORT §3.2; tools-coding TC-S6, tools-work TW-S2, tools-work TW-S3, kernel-plumbing KP-S4, kernel-plumbing KP-3, host-builder-app S2, stores-knowledge SK-S3, kernel-plumbing KP-S3, kernel-plumbing KP-S5, kernel-plumbing KP-S8, ext-policy S6, tools-work OA-S3
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: Roadmap amendment — Phase 21, post-0.15.0 hardening (docs only)
  - Acceptance Criteria:
    - Functional:
      - `roadmap.md` Part 4 gains **Phase 21 — Post-0.15.0 hardening** after Phase 20, with:
        - **Goal.** Every remaining finding of the 2026-12-05 non-memory review (medium, low, performance, complexity, simplification, dead code, repository hygiene) is fixed.
        - **Why.** Phase 20 shipped the critical and high findings in 0.15.0. Owner decision 2026-12-05: the rest is planned too and released after 0.15.0. Two review patterns are fixed at the pattern level here, not per instance: one contained-path resolver (REPORT §3.1) and authority only from host or user scope (REPORT §3.2).
        - **Scope**, one outcome per part:
          - **A** — phase review and roadmap entry; one kernel contained-path resolver used by every check and the tool it guards; authority-granting config fields come only from host or user scope; the project trust prompt shows what a project changes; skill catalog lines cannot inject; MCP trust covers env values and tool descriptions; OpenAPI credentials go only to a host-named server; the reference host refuses a host config inside its workspace.
          - **B** — ownership end to end: credentials resolved and written for a principal from tool calls as well as model calls, principal-namespaced keyring refs, ownership passed through the MCP server and checked per method in `remote`, RAG retrieval scoped to the session's owner, a per-tenant governance ledger, and a two-principal conformance leg over every store and host library.
          - **C** — kernel run path: the remaining run-path findings (closed subscribers, session idle eviction, per-run state, run-path cost).
          - **D** — kernel plumbing: the package loader, manifest, CLI, skills and driver-kit findings.
          - **E** — providers: the remaining provider findings, a media resolution cache, and one keyed-provider registration kit.
          - **F** — coding tools: the remaining coding findings, ripgrep with `.gitignore` when present, and the dead approval module.
          - **G** — policy and integration packages: governance, hooks-json, keyring, MCP and observability findings, and an OPA decision cache.
          - **H** — orchestration: workflows, delegate, advisor, router and context packages, and one transcript-rendering helper.
          - **I** — stores and knowledge: the remaining store, RAG and wiki findings, and one store dialect object.
          - **J** — protocol hosts: the remaining host-library findings and the host kit that replaces their copies.
          - **K** — channels and evals: the remaining findings and a channel adapter kit.
          - **L** — web and browser: the remaining findings.
          - **M** — work, OpenAPI, computer-use and research tools: the remaining findings, connector helpers, and the dead subpaths.
          - **N** — the host-builder library, the reference host, the templates and the examples.
          - **O** — repository hygiene and complexity: a cognitive-complexity ceiling that ratchets down, a kernel util subpath, dead exports, named error swallows, and a config-key-is-read conformance check.
        - A part-to-plan table: A 253, B 254, C 255, D 256, E 257, F 258, G 259, H 260, I 261, J 262, K 263, L 264, M 265, N 266, O 267 (the only plan numbers in the phase body).
        - **Depends on.** Phase 20 complete and 0.15.0 published. Part B builds on Phase 20's credentials write context, written owner columns and principal-derived host scopes. Parts that touch a seam Part A changes (path containment, package config provenance) run after Part A.
        - **Out of scope.** The review's feature suggestions go to Phase 22 (entry written by plan 268 Task 2). Three suggestions conflict with "Out of scope" and are not planned: out-of-process packages, any TUI, vendor adapters. No Phase 21 plan bumps a version or publishes.
        - **Release.** Phase 21 ships in a release after 0.15.0 whose version and timing the owner decides (recorded here as open until decided).
        - **Done.** Each of Parts A–O has its plan complete, with every probe that reproduced a finding turned into a named test; `release:gate` is green.
      - "Order" gains: Phase 21 follows Phase 20 (0.15.0 published). Part A first; then Parts B–O in plan-number order (254 → 267).
      - The header's `Updated:` line names the 2026-12-05 owner decision for Phase 21 (the Phase 20 text plan 241 Task 2 wrote stays, as "Previously" where it becomes older).
    - Performance: n/a — docs only.
    - Code Quality: Scope entries state outcomes, not tasks; no plan numbers in the phase body beyond the part-to-plan table; no finding ids in the roadmap.
    - Security: n/a — docs only.
  - Approach:
    - Documentation Reviewed:
      - `roadmap.md:1-10` (header), the Phase 20 entry plan 241 Task 2 writes, `:2591-2621` (Order), `:2632-2650` (Out of scope)
      - Plan 241 Task 2 (the Phase 20 entry), plan 225 Task 2
    - Options Considered:
      - Fold Phase 21 into Phase 20 — rejected: Phase 20 is released as 0.15.0 and its Done list is met.
      - One entry per plan — rejected: fifteen plans would each start by editing the same section.
    - Chosen Approach:
      - One Phase 21 entry written here; each later Phase 21 plan cites "roadmap Phase 21 Part X".
    - API Notes and Examples:
      ```markdown
      ### Phase 21 — Post-0.15.0 hardening
      **Goal.** Every remaining finding of the 2026-12-05 non-memory review is fixed.
      ```
    - Files to Create/Edit:
      - `roadmap.md`: header `Updated:` line, Phase 21 entry, Order paragraph
    - References:
      - `code-reviews/2026-12-05-non-memory/REPORT.md` §3–§6; owner decision 2026-12-05
  - Test Cases to Write:
    - none new; `bun test --timeout=0 src/__tests__/docs.test.ts` and `scripts/phase24-truth.test.mjs` stay green
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `roadmap.md`: as above
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: The kernel contained-path resolver
  - Acceptance Criteria:
    - Functional:
      - New module `src/node/contained-path.ts`, exported from the root barrel beside `isPathInside` (`src/index.ts:344`):
        - `resolveContainedPath(input, options): Promise<ContainedPath>` and `resolveContainedPathSync(input, options): ContainedPath`, one algorithm with two I/O drivers.
        - `createContainedPathResolver(options)` returns `{ resolve(input, perCall?) }` that realpaths the roots once per resolver and reuses them, for hooks that decide many calls (the role `createContainmentChecker` plays in `hard-deny.ts:42-62` today).
        - `PathContainmentError` (`code: "ERR_PRISM_PATH_CONTAINMENT"`, `reason`), thrown by `requireContainedPath(...)` for callers that want a throw.
      - Options: `roots` (one or more absolute paths; empty fails closed), `base` (where a relative `input` resolves; default `roots[0]`), `links: "follow" | "refuse" | "lexical"` (default `"follow"`), `final: "follow" | "nofollow"` (default `"follow"`), `mustExist` (default `false`), and `fs` (an injectable `{ lstat, realpath }` slice for tests and for the driver-kit's `MaterializeFs`).
      - Algorithm. The input is resolved against `base` (no prefix expansion: `~`, `@` and `file://` stay the caller's rule, so the coding package keeps `resolveToCwd`). Then:
        - `"lexical"`: no filesystem access; the normalised path must be inside a normalised root. For container roots (`/workspace`) that do not exist on the host.
        - `"follow"`: every existing component is resolved through `realpath` and must stay inside a realpathed root; for a missing tail the nearest existing ancestor is realpathed and the tail joined (`realpathNearest`'s rule, `packages/tools/coding/src/security/path-containment.ts:21-36`), so a create under a linked directory is checked against the link's target. With `final: "nofollow"`, the last component is `lstat`ed and, if it is a symlink, kept as the link's own path while its parent is realpathed and contained (a `delete`/`move` of a link acts on the link).
        - `"refuse"`: any existing component that is a symlink, between the root and the target inclusive, is refused (`link_refused`).
        - A dangling symlink as the final component is refused (`dangling_link`) unless `final: "nofollow"`.
      - Result: `{ ok: true, path, root, relative, exists }`, where `path` is the path to operate on, or `{ ok: false, reason, input }` with `reason` one of `outside_roots`, `root_unresolvable`, `dangling_link`, `link_refused`, `not_found` (`mustExist`), `unresolvable` (any error other than `ENOENT`/`ENOTDIR`). Never throws for a filesystem error; `requireContainedPath` throws `PathContainmentError` naming the input and the reason, never file content.
      - Retirement: `isPathInsideReal` is removed from `src/node/trust.ts` and the root barrel; its callers (`src/node/contribution-discovery.ts:97,129,145,197,200`, `packages/extensions/context-files/src/instructions.ts:57`) and `createPathTrustPolicy` (`trust.ts:51-62`) use `resolveContainedPath`. `isPathInside` (pure, lexical) stays. No alias.
    - Performance: Roots are realpathed once per `createContainedPathResolver`. `"follow"` costs one `realpath` for an existing target and one `realpath` plus an ancestor walk only for a missing one; `"refuse"` costs one `lstat` per component below the root. Import cost: `node:fs`, `node:fs/promises`, `node:path` only.
    - Code Quality: One algorithm, two thin drivers; a table-driven test runs every case through both. The kernel stays free of package names.
    - Security: The result is the path to use, so a caller cannot check one path and open another. Every failure is a refusal: an unresolvable root or target is outside.
  - Approach:
    - Documentation Reviewed:
      - `src/node/trust.ts:1-62`; `src/node/contribution-discovery.ts:90-205`; `packages/extensions/context-files/src/instructions.ts:50-60`, `nested.ts:254-367`
      - `packages/tools/coding/src/security/path-containment.ts:1-55`, `src/hard-deny.ts:33-62`, `agent/mutation-path.ts:1-51`, `agent/repository/path.ts:25-62`
      - `src/driver-kit/materialize.ts:9-41`; `packages/hosts/host-builder/src/install/install.ts:84-117`
      - `docs/settings-auth-trust-security.md`, `docs/coding-security.md` (pages naming `isPathInsideReal`)
      - Node `fs.realpath`/`fs.lstat`/`fs.realpathSync` (Bun implements the same API)
    - Options Considered:
      - Keep a boolean `isPathInsideReal` and fix each caller — rejected: a boolean lets the caller open a different path from the one checked, which is the defect class.
      - Put the helper in the coding package and import it elsewhere — rejected: work, host-builder, wiki and the kernel's own driver-kit and discovery need it, and a package may not be a kernel dependency.
      - Expand `~`/`@`/`file://` inside the kernel helper — rejected: those are a model-facing convention of the coding tools; the kernel helper takes a path and the coding package expands before calling it, in one shared function (Task 4).
      - Open files with `O_NOFOLLOW` instead of resolving — rejected as the only measure: it protects the last component only; a linked directory higher up still escapes. Task 5 adds it as defence in depth where the package opens the file itself.
    - Chosen Approach:
      - One kernel function returns the contained path; checks and tools both call it.
    - API Notes and Examples:
      ```ts
      import { createContainedPathResolver, resolveContainedPath } from "@arnilo/prism";
      const r = await resolveContainedPath("link/escaped.docx", { roots: ["/srv/ws"] });
      // { ok: false, reason: "outside_roots", input: "link/escaped.docx" }
      const contain = createContainedPathResolver({ roots: ["/workspace"], links: "lexical" });
      await contain.resolve("src/a.ts"); // { ok: true, path: "/workspace/src/a.ts", root: "/workspace", relative: "src/a.ts", exists: false }
      ```
    - Files to Create/Edit:
      - `src/node/contained-path.ts`: new
      - `src/node/trust.ts`: remove `isPathInsideReal`; `createPathTrustPolicy` uses the resolver
      - `src/index.ts`: exports
      - `src/node/contribution-discovery.ts`, `packages/extensions/context-files/src/instructions.ts`: callers
      - `src/__tests__/contained-path.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt` and `scripts/compat-baseline/arnilo__prism-extensions.txt` (if context-files' surface changes; expected not): regenerate with `bun scripts/release.mjs gate --update-baseline`; the diff and its attribution go in the task note
      - `scripts/retired-names.json`: regenerated with `bun scripts/retired-names.mjs --generate` (`isPathInsideReal` from `@arnilo/prism`); `scripts/retired-names.test.mjs` green
      - `src/__tests__/public-export-contract.test.ts`: the root-export freeze, updated deliberately
      - `scripts/budgets.json`: only if the kernel size gate reports growth, with a dated reason
      - `packages/hosts/host-builder/data/api.json`: regenerate with `bun scripts/host-builder-index.mjs`
      - `docs/settings-auth-trust-security.md` (the path-trust section), `CHANGELOG.md`
    - References:
      - REPORT §3.1; tools-coding TC-S6 (the `final: "nofollow"` case); kernel-plumbing KP-S4 (the `"refuse"` case); plan 242 Task 5 (the `"lexical"` case for container roots)
  - Test Cases to Write:
    - `contained_path_table` (both drivers): in-root file; `..` escape; absolute outside path; in-root symlink to an outside file; in-root directory symlink with a missing tail (TC-S6's `dirlink/new`); a symlink as the final component with `final: "nofollow"` whose parent is a linked directory (TC-S6's `dirlink/vlink` → `outside_roots`); a symlink final component inside (`nofollow` → kept as the link's path); dangling final link; `links: "refuse"` over a linked intermediate directory (`link_refused`); `links: "lexical"` for a root that does not exist; a missing root (`root_unresolvable`); two roots where the second contains the target. Fails if any driver disagrees with the table.
    - `result_path_is_the_path_to_open`: for a linked in-root file, `path` equals `realpath(target)`.
    - `resolver_realpaths_roots_once`: a spy `fs.realpath` is called once per root across ten resolves.
    - `non_enoent_error_is_unresolvable_not_outside_success`: an injected `EACCES` yields `unresolvable`.
    - `context_files_and_discovery_use_the_resolver`: the existing `contribution-discovery` and `context-files` suites stay green; a symlinked `SKILL.md` outside the scan root is still excluded.
    - `is_path_inside_real_is_retired`: `no_retired_name_in_live_tree` passes with the new retired name.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — four new root exports, one removed
    - Docs pages to create/edit:
      - `docs/settings-auth-trust-security.md`: the resolver replaces `isPathInsideReal`, with the API page sections for it (inputs, result, failure reasons, example)
      - `CHANGELOG.md`: `## [Unreleased]`, Added and Removed
    - `docs/index.md` update: no (the page's scope sentence already covers trust and path policy)
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: The coding package checks and acts on one resolved path
  - Acceptance Criteria:
    - Functional:
      - The coding package expands the model's path forms (`~`, `@`, `file://`, the Unicode-space and macOS variant fallbacks) in one function, `expandCodingPath(name, value, cwd)` (built from 241 Task 3's per-tool choice of `resolveToCwd`/`resolveReadPath`), and then calls the kernel resolver. `coding.targets` returns the expanded paths, as 241 Task 3 left it.
      - The hard-deny hook's containment check (`hard-deny.ts:42-69`) uses `createContainedPathResolver` per roots array (`links: "follow"`, or `"lexical"` for a container root as plan 242 Task 5 decided), and `final: "nofollow"` for `delete` and `move` (both sides). Plan 242 Task 3's protected-path matcher reads the resolver's `path` instead of its own `realpathNearest` call, so containment and protection see the same path.
      - Every tool that writes, moves or deletes calls the same resolver with the same options at execution and operates on the returned `path`: `write`, `edit`, `delete`, `move`, `effects.ts` (`:44-99`), and `language/intelligence.ts:391,629`. `read`, `ls`, `glob` and `grep` start paths (`resolveRepoPath`) use it with `mustExist: true`. A refusal becomes the tool's existing error result (`path escapes workspace root: <input>`), so a host that builds `createCodingTools` without the package hook gets the same containment as the package.
      - The TC-S6 scenario now fails closed in both places: with `ws/dirlink -> ../out`, `move {from:"a.txt", to:"dirlink/new"}` and `delete {path:"dirlink/vlink"}` are denied by the hook, and the same calls through `createCodingTools(cwd, { shellAvailable: false })` with no hook return an error result and leave `../out` untouched.
      - Retirement: `security/path-containment.ts` (`isPathInside`, `isPathInsideReal`, `realpathNearest`, `assertPathInsideRoots`), `agent/mutation-path.ts` (`resolveContainedMutationPath`) and the private checker in `hard-deny.ts` are deleted. `resolveRepoPath` keeps its name and return shape (it is a public `./coding` export used by the repository functions) but its body calls the kernel resolver. No alias for the deleted exports.
      - Plan 241 Task 3's tests (`root-prefix-escape.test.ts`) and Task 4's `.git/` tests, plan 242 Task 1's symlink ordering test, Task 3's protected-path tests and Task 5's container-root tests all stay green.
    - Performance: Unchanged per call: the hook resolves each path once (as today), and each tool resolves its own target once.
    - Code Quality: One expansion function and one kernel resolver; four local containment copies deleted.
    - Security: The tool can no longer act on a different path than the hook checked, and a host that skips the hook still gets containment.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/hard-deny.ts:25-83`, `src/targets.ts:90-110` (after plan 241 Task 3), `agent/mutation-path.ts:1-51`, `agent/delete.ts:114`, `agent/move.ts:94-100`, `agent/effects.ts:44-99`, `agent/language/intelligence.ts:391,629`, `agent/repository/{path,list,glob,search}.ts`, `security/index.ts:105-106`
      - `packages/extensions/approval/src/index.ts:161-180` (reads `coding.targets`; unchanged shape)
      - Plans 241 Tasks 3–4, 242 Tasks 1, 3, 5
    - Options Considered:
      - Keep the hook-only check and leave the tools lexical — rejected: TC-S6 shows the tools are the boundary for hosts that use `createCodingTools` directly, and REPORT §3.1 asks for the check and the tool to use one function.
      - Have the hook rewrite the arguments to the resolved path (a `tool.call` rewrite) — rejected: a rewrite changes what the model sees in its own call history and is visible to every later handler; resolving again in the tool is cheap and keeps the arguments as sent.
    - Chosen Approach:
      - One expansion function, one kernel resolver, called by the hook and by each tool.
    - API Notes and Examples:
      ```ts
      // packages/tools/coding/src/paths.ts
      export function expandCodingPath(name: string, value: string, cwd: string, hostReads: boolean): string;
      const contained = createContainedPathResolver({ roots, links: containerRoot ? "lexical" : "follow" });
      const r = await contained.resolve(expandCodingPath("move", to, cwd, true), { final: "nofollow" });
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/paths.ts`: new (`expandCodingPath`, moved from `targets.ts`)
      - `packages/tools/coding/src/{targets,hard-deny,protected-paths,index}.ts`
      - `packages/tools/coding/src/agent/{delete,move,write,edit,effects}.ts`, `agent/language/intelligence.ts`, `agent/repository/path.ts`, `agent/index.ts`, `security/index.ts`
      - Delete `packages/tools/coding/src/security/path-containment.ts`, `agent/mutation-path.ts` and their tests (moved into the new tests)
      - `packages/tools/coding/src/__tests__/containment-one-resolver.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: removals attributed to this task; `scripts/retired-names.json` regenerated
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `packages/tools/coding/README.md` (`:127`, `:338`, "Cost, security, and failure behavior"), `docs/coding-security.md`, `CHANGELOG.md`
    - References:
      - tools-coding TC-S6; probe `probes/tools-coding/p9.ts`; REPORT §3.1; plans 241 (TC-S1, TC-S2) and 242 (TC-S3, TC-S4, TC-D4)
  - Test Cases to Write:
    - `move_and_delete_through_dir_link_are_refused` (the probe, both through the hook and through `createCodingTools` with no hook): fails on today's tree for the no-hook leg.
    - `delete_of_an_in_root_link_removes_the_link`: `ws/vlink -> /etc/hostname`; `delete vlink` removes the link, the target is untouched.
    - `write_through_in_root_link_writes_the_target`: plan 242 Task 1's behavior through the resolver.
    - `hook_and_tool_resolve_the_same_path` (table over every coding tool name and the eleven prefixed inputs of 241 Task 3): the hook's resolved path equals the tool's; fails if either side expands differently.
    - `container_root_is_lexical`: with a `/workspace` root that does not exist on the host, `read src/a.ts` is allowed and `read ../etc/passwd` is denied.
    - `retired_coding_containment_exports_are_gone`: the retired-names sweep.
    - Tool conformance and `bun run --filter @arnilo/prism-agent test` stay green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — exports removed; tools enforce containment without the hook
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: containment paragraph (one resolver, tools contain on their own), the removed exports
      - `docs/coding-security.md`: same
      - `CHANGELOG.md`: `## [Unreleased]`, Security and Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Work tools contain every path, and uploads read only contained, hash-checked files
  - Acceptance Criteria:
    - Functional:
      - `resolveSandboxPath` (`packages/tools/work/src/tools/filesystem.ts:12-21`) calls the kernel resolver with `roots: [filesystem.root]`, `links: "follow"`, and returns the resolved `path`. `WorkSandboxFilesystem.assertPathInsideRoots` is removed: every backend gets containment from the resolver, not from an optional member. A backend whose root is not a host path (a remote sandbox) sets `rootKind: "remote"`, which selects `links: "lexical"`.
      - `createLocalWorkFilesystem` opens reads and writes with `O_NOFOLLOW` on the resolved path, so a link swapped in between the check and the open fails with `ELOOP` instead of being followed.
      - TW-S2 scenario: with `root/link -> ../outside`, `office_generate {outputPath:"link/escaped.docx"}` returns `ERR_PRISM_WORK_INPUT` "path escapes the configured root" and writes nothing; `office_parse {path:"link/escaped.docx"}` is refused the same way; `*_file_get {destPath}` and `sandboxPath` uploads likewise.
      - TW-S3: `filePath` leaves the model-facing parameters of `m365_file_draft_upload` and `gws_file_draft_upload` (`m365-tools.ts:191`, `gws-tools.ts:191`); the model names a host file only as `sandboxPath` (contained under `root`) or an `artifact`. A draft built from `sandboxPath` without an artifact store records the resolved, contained `filePath` and its `contentHash`, as today (`tool-helpers.ts:98-102`).
      - At execution, the CLI adapters (`microsoft365.ts:150-161`, `google-workspace.ts:229-236`) re-resolve the draft's `filePath` through the resolver, read it with the byte cap, check `assertContentHash`, write the verified bytes to a private `0600` temp file, and pass that temp file to the vendor binary; the temp file is removed after the call. A changed file fails with `ERR_PRISM_WORK_DRAFT_DIGEST` and sends nothing. The HTTP adapters already check the hash (`microsoft365-http.ts:294`, `google-workspace-http.ts:287`); they also re-resolve the path.
      - `readUploadBytes` (`file-bytes.ts:62-81`), which host code may call directly, takes the filesystem and resolves `filePath` through it; a call with no filesystem refuses `filePath`.
    - Performance: One resolve per path argument; one extra temp-file write per CLI upload (bounded by the existing upload byte cap).
    - Code Quality: The work package has no containment code of its own; the optional `assertPathInsideRoots` member is deleted with no alias.
    - Security: A symlink in the root (from a checked-out repo or from `work_exec`) can no longer carry a read or write outside it; an injected instruction can no longer draft an upload of `~/.aws/credentials`; a file changed after approval is not sent.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/tools/{filesystem,local-filesystem,office}.ts`; `connectors/{tool-helpers,file-bytes,microsoft365,google-workspace,microsoft365-http,google-workspace-http,m365-tools,gws-tools}.ts`; `src/index.ts:240-255`
      - `packages/tools/work/README.md` ("file tools stay inside `root`")
      - Plan 251 (tools-work TW-1, connector writes) for the execution path it leaves
    - Options Considered:
      - Keep `filePath` and contain it under `root` — rejected: it would duplicate `sandboxPath` exactly; one parameter is clearer for the model and for review.
      - Pass the original path to the CLI after the hash check — rejected: the vendor binary reads the file again after the check, so the race stays open; the private copy closes it.
    - Chosen Approach:
      - Kernel resolver for every path, `O_NOFOLLOW` on open, `sandboxPath`/`artifact` as the only model-facing sources, and a verified private copy for CLI uploads.
    - API Notes and Examples:
      ```jsonc
      // m365_file_draft_upload arguments after this task
      { "folderUrl": "…", "sandboxPath": "reports/q4.xlsx", "name": "q4.xlsx" }
      ```
    - Files to Create/Edit:
      - `packages/tools/work/src/tools/{filesystem,local-filesystem}.ts`
      - `packages/tools/work/src/connectors/{tool-helpers,file-bytes,microsoft365,google-workspace,microsoft365-http,google-workspace-http,m365-tools,gws-tools}.ts`
      - `packages/tools/work/src/__tests__/path-containment.test.ts`, `src/connectors/__tests__/upload-source.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (`./work`: `WorkSandboxFilesystem` changes, `readUploadBytes` signature): regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `packages/tools/work/README.md`, `CHANGELOG.md`
    - References:
      - tools-work TW-S2, tools-work TW-S3; probe `probes/tools-work/` (office link escape); REPORT §3.1; plan 251 (TW-1)
  - Test Cases to Write:
    - `office_generate_through_dir_link_is_refused` (the probe): fails on today's tree (the file is written outside).
    - `office_parse_through_dir_link_is_refused`, `file_get_dest_through_link_is_refused`.
    - `swapped_link_after_check_fails_with_eloop`: a link created between resolve and open (injected) is not followed.
    - `upload_tools_offer_no_file_path`: the two tool schemas have no `filePath`; a call with it fails schema validation.
    - `cli_upload_sends_a_verified_private_copy`: change the source after approval → `ERR_PRISM_WORK_DRAFT_DIGEST`, the fake CLI is not spawned; unchanged → the fake CLI receives a `0600` temp path that is gone after the call.
    - `read_upload_bytes_without_filesystem_refuses_file_path`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a tool parameter removed, a filesystem interface member removed, upload execution reads a verified copy
    - Docs pages to create/edit:
      - `packages/tools/work/README.md`: file tools and uploads (sources, containment, the verified copy)
      - `CHANGELOG.md`: `## [Unreleased]`, Security (breaking for the upload tool schema)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: Driver overlays never write through a link and never replace a worktree file
  - Acceptance Criteria:
    - Functional:
      - `RunDirectory.overlay` (`src/driver-kit/materialize.ts:68-83`) resolves each overlay path with the kernel resolver (`roots: [worktree]`, `links: "refuse"`, `fs` from `MaterializeFs`). A symlink anywhere between the worktree and the file fails the overlay with `DriverError("profile_invalid", "overlay path passes through a symbolic link: <rel>")` before anything is written.
      - An overlay path that already exists in the worktree fails with a new code `DriverError("overlay_conflict", "overlay would replace an existing worktree file: <rel>")`, before anything is written; a partially written overlay is rolled back (files written so far are removed, the exclude block is not added).
      - `RunDirectory.writeFile` under the private run directory keeps its string check and gains the `"refuse"` resolve as well (the run directory is ours, but the check is the same function).
      - `dispose` removes only files this overlay created (recorded with `exists: false` at write), so it can never delete a tracked file.
      - `DriverErrorCode` gains `overlay_conflict` (`src/driver-kit/errors.ts:1-34`); `docs/drivers.md` lists it.
      - Scenarios: (probe p5, KP-S4) worktree holds `.vendor/hooks.json -> <outside file>`; today the overlay overwrites the outside file and dispose removes only the link; after the fix the overlay throws `profile_invalid` and the outside file is unchanged. (probe p5, KP-3) the repo tracks `.vendor/settings.json` and the adapter overlays the same path; today the tracked file is gone after the run; after the fix the run fails with `overlay_conflict` and the file is intact.
    - Performance: One `lstat` per path component per overlay file, at run start only.
    - Code Quality: `contain` is replaced by the resolver; no second containment helper in the driver-kit.
    - Security: A worktree cannot redirect an overlay write outside itself, and a run cannot destroy a tracked file.
  - Approach:
    - Documentation Reviewed:
      - `src/driver-kit/materialize.ts:1-107`, `src/driver-kit/errors.ts`, `src/driver-kit/git-exclude.ts`
      - `packages/hosts/driver-process/src/driver.ts:145,207`; `examples/adapters/` (the adapter template's overlays)
      - `docs/drivers.md` (error table)
    - Options Considered:
      - Back up and restore a pre-existing file — rejected: a crash between write and restore loses the user's file, and a vendor binary may rewrite the overlay file during the run; refusing is the only answer that never loses data.
      - Open with `O_NOFOLLOW` only — rejected: protects the final component only (`.vendor` itself can be the link).
    - Chosen Approach:
      - Resolve with links refused, refuse existing targets, and remove only what was created.
    - API Notes and Examples:
      ```ts
      await dir.overlay(worktree, [{ path: ".vendor/settings.json", content }]);
      // tracked .vendor/settings.json → DriverError { code: "overlay_conflict" }
      ```
    - Files to Create/Edit:
      - `src/driver-kit/materialize.ts`, `src/driver-kit/errors.ts`
      - `src/__tests__/driver-kit-materialize.test.ts` (or the existing materialize test file; tentative name)
      - `scripts/compat-baseline/arnilo__prism.txt` (`./driver-kit` `DriverErrorCode` literal gains `overlay_conflict`): regenerate, diff in the note
      - `packages/hosts/host-builder/data/errors.json`: regenerate
      - `docs/drivers.md`, `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-S4, kernel-plumbing KP-3; probe `probes/kernel-plumbing/p5.ts`; REPORT §3.1
  - Test Cases to Write:
    - `overlay_refuses_a_linked_target` (probe p5 KP-S4): fails today (the outside file is overwritten).
    - `overlay_refuses_a_linked_parent_directory`.
    - `overlay_refuses_an_existing_tracked_file` (probe p5 KP-3): fails today (the tracked file is deleted on dispose).
    - `failed_overlay_rolls_back_written_files_and_exclude`.
    - `dispose_removes_only_created_files`.
    - The driver-process suite and `bun examples/adapters/conformance.ts` stay green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new driver error code; overlays refuse links and existing files
    - Docs pages to create/edit:
      - `docs/drivers.md`: overlays (refusals, `overlay_conflict` row)
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: `prism-host-builder install` contains every file it writes or removes
  - Acceptance Criteria:
    - Functional:
      - `install.ts`'s private `containedPath` is replaced by `resolveContainedPathSync` (`links: "follow"`) for the skill directory and the config files, as today, and is also applied to every path `applySkill` writes (`writeAtomic(join(plan.dir, file.path), …)`, `:222-223`) and removes (`rmSync(join(plan.dir, path))`, `:221`, with `final: "nofollow"` so a stale link is removed as a link), and to every path `diskHash` reads (`:172-184`).
      - A refusal fails the install with `HostBuilderError("ERR_PRISM_HOST_BUILDER_INSTALL_ROOT", "<rel> resolves outside the project root …")` before any file is written or removed: the plan is checked whole, then applied.
      - `writeAtomic` writes its temp file in the resolved directory.
      - Scenario (probe `install-probe.ts`): a repository checks in `.claude/skills/prism-host-builder/.prism-host-builder.json` with `files: []` and the hash of nothing, and `references` as a symlink to a directory outside the project. Today `install --target claude` reports `upgraded` and writes seven `.md` files into the link target; after the fix it fails with `ERR_PRISM_HOST_BUILDER_INSTALL_ROOT` and the outside directory is unchanged. With a non-empty `files` list, stale removal no longer deletes through the link.
    - Performance: One sync resolve per file (about twenty files).
    - Code Quality: No containment helper left in host-builder.
    - Security: A checked-in stamp and link cannot make the installer write or delete outside the project.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/host-builder/src/install/install.ts:84-224,326-370`; `bin/prism-host-builder.ts` (install command)
      - `packages/hosts/host-builder/README.md` (install section)
    - Options Considered:
      - Refuse any symlink under the skill directory — rejected: following an in-project link is legitimate (a monorepo that links skills); containment of the resolved path is the rule.
    - Chosen Approach:
      - Resolve every write, read and remove path, check the whole plan before applying it.
    - API Notes and Examples:
      ```bash
      prism-host-builder install --target claude   # ERR_PRISM_HOST_BUILDER_INSTALL_ROOT: references/… resolves outside the project root
      ```
    - Files to Create/Edit:
      - `packages/hosts/host-builder/src/install/install.ts`
      - `packages/hosts/host-builder/src/__tests__/install.test.ts` (the existing install test file; new cases)
      - `packages/hosts/host-builder/README.md`, `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - host-builder-app S2; probe `probes/host-builder-app/install-probe.ts`; REPORT §3.1
  - Test Cases to Write:
    - `install_refuses_a_linked_references_directory` (the probe): fails today.
    - `stale_removal_does_not_follow_a_link`.
    - `in_project_link_is_followed`: a skill directory linked to another directory inside the project installs.
    - `refusal_writes_nothing`: the outside and inside trees are byte-identical after the failure.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a refusal on linked paths
    - Docs pages to create/edit:
      - `packages/hosts/host-builder/README.md`: install, "Cost, security, and failure behavior"
      - `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: The wiki reads only its own source extracts
  - Acceptance Criteria:
    - Functional:
      - `loadSources` (`packages/knowledge/wiki/src/store.ts:409-436`) accepts a `source.json` only when its `path` equals `sources/<dir>/extract.md` for the directory it was read from and `id` matches `SOURCE_ID`; any other `path` skips the record with one `warn` per load naming the directory (not the path value).
      - `putSource` (`:466-473`) applies the same rule (today `startsWith("sources/")` and `endsWith("/extract.md")` accept `sources/../../x/extract.md`).
      - `sourceText` (`:474-478`) resolves `join(root, record.path)` with the kernel resolver (`roots: [root]`, `links: "follow"`, `mustExist: true`) and returns `undefined` on any refusal, so a linked `extract.md` that points outside the wiki is not read.
      - Plan 222 (memory track, wiki rework) must keep this rule; the task note adds a line to plan 222's review inputs only if that plan is still unexecuted (a note, not an edit to plan 222's tasks).
    - Performance: One resolve per `sourceText` call.
    - Code Quality: The path rule is one function used by load and put.
    - Security: A checked-in wiki directory can no longer make the wiki return an arbitrary host file as source text.
  - Approach:
    - Documentation Reviewed:
      - `packages/knowledge/wiki/src/store.ts:405-500`; `packages/knowledge/wiki/src/ontology/port.ts:890,918` (the `sourceText` readers)
      - `packages/knowledge/wiki/README.md`; plan 222 (wiki outside memory)
    - Options Considered:
      - Only reject `..` segments — rejected: an absolute path or a path into another source's directory would still pass; the exact shape is known.
    - Chosen Approach:
      - Exact path shape at load and put, plus a contained read.
    - API Notes and Examples:
      ```json
      { "id": "src-1", "path": "sources/src-1/extract.md", "title": "…" }
      ```
    - Files to Create/Edit:
      - `packages/knowledge/wiki/src/store.ts`
      - `packages/knowledge/wiki/src/__tests__/store-sources.test.ts`: new
      - `packages/knowledge/wiki/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-S3 (rated LIKELY: how much source text reaches the model was not verified; the read itself is confirmed by code); REPORT §3.1; plan 222
  - Test Cases to Write:
    - `traversal_path_in_source_json_is_skipped` (the scenario): `sources/x/source.json` with `"path": "../../../../etc/hostname"`; `sourceText("x")` is `undefined`. Fails today (returns the file).
    - `put_source_refuses_dot_dot`.
    - `linked_extract_outside_the_wiki_is_not_read`.
    - The wiki suite stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — malformed sources are skipped
    - Docs pages to create/edit:
      - `packages/knowledge/wiki/README.md`: sources (the path rule)
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: Authority-granting config comes only from host or user scope
  - Acceptance Criteria:
    - Functional:
      - **Schema keyword.** A top-level property of a package config schema may declare `"x-prism-authority": true`. The schema checker accepts it only as a boolean on a direct child of the root `properties` (a nested use fails with `config_schema_unsupported`, because provenance is tracked per top-level key, `src/packages/config.ts:133-142`).
      - **Load rule.** `resolvePackageConfig` throws `PackageLoadError("config_scope_denied", "Package <name> config key <key> grants authority and cannot be set by the project manifest.", { package, path: "/<key>" })` when a key marked `x-prism-authority` has source `"project"`. The check runs after validation, before `setup`. Sources `default`, `user`, `code` and `host` pass. The error names the key, never the value.
      - **Write rule.** `configure` (`src/manifest/maintain.ts:147-165`) runs the same check, so `prism config <name> <key>=<value> --project` for a marked key fails with `ManifestError("config_scope_denied", …)` and the project manifest is not written.
      - **Kernel docs.** `docs/packages.md` (config schema section, beside `x-prism-secret`, `:439-476`) states the rule: fields that grant authority — allow-lists, trust lists, approval modes, sandbox and guard switches, roots, egress allowances, credential env maps — come only from host or user scope, never from the project directory, and a package marks them `x-prism-authority`. `docs/host-security.md` ("Extension and configuration notes") and `docs/manifest.md` (project scope) state what a project manifest can and cannot set.
      - **Conformance.** `packageConformance` (`src/testing/package-conformance.ts:24-30`) gains the check `authority_fields_refused_from_project`: for each marked key, it resolves the package's config with that key supplied in a project-scope manifest layer and expects `config_scope_denied`; with the key from a user-scope layer it expects success. A package with no marked key passes trivially.
      - **Shipped packages.** Task 1 (e) fixes the list; the starting list, to be marked in this task: coding `root`, `roots`, `sandbox`, `guard`, `commandRules`, `egress`, `shell`, `readOnly` (`packages/tools/coding/src/config.ts:177-310`); approval `mode`, `roots`, `rules` (`packages/extensions/approval/src/config.ts:34-41`); governance `rules` and policy sources (`packages/extensions/governance/src/config.ts:148`); mcp `trusted`, `allow`, `allowedOrigins` (`packages/extensions/mcp/src/config.ts:164-186`); model-router `allow`; web `domains`; browser's network allowances; work `root`, `connectors`; openapi `specs`; context-files `root`/`roots`; RAG's remote-model and loopback allowances. Each marked key's README Configuration row says "host or user scope only".
      - **MCP.** The package's own provenance branch (`packages/extensions/mcp/src/package.ts:211-216`, "trusted MCP fingerprints from project manifest are ignored") is deleted: a project-scope `trusted` now fails the load through the kernel rule. `trust.ts:141-142` (servers from the project prompt for trust) is unchanged: `servers` is not an authority field, and its prompt is how a project server is trusted.
    - Performance: One pass over the top-level keys after validation.
    - Code Quality: One kernel rule, enforced at load and at write, tested by the conformance kit; no package keeps its own provenance check for an authority field.
    - Security: A trusted-but-hostile project manifest can no longer widen roots, turn a guard off, set an approval mode, allow-list servers or commands, or name secrets for an env map. Plan 241 Task 5 already moved hooks-json's `allowCommands`/`env` out of config; this rule covers every other package.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/config.ts:1-144`, `src/packages/schema.ts:20-35,79-95,214-228`, `src/packages/errors.ts:1-40`, `src/packages/loader.ts:380-395`
      - `src/manifest/maintain.ts:100-170`, `src/manifest/merge.ts:100-135` (per-key `scopes`)
      - `src/testing/package-conformance.ts:1-200`
      - `packages/extensions/mcp/src/package.ts:205-220`, `trust.ts:130-180`
      - `docs/packages.md:430-480`, `docs/host-security.md:140-155`, `docs/manifest.md`
      - Plan 241 Task 5 (hooks-json trust fields to the factory)
    - Options Considered:
      - Drop the project value and fall back with a warning (MCP's behavior today) — rejected: a silent fallback hides the attempt and gives each package a different behavior; failing the load names the key.
      - A list of authority keys kept in the kernel — rejected: the kernel never names a package; the package declares its own keys in its schema.
      - Mark nested fields — rejected: provenance is per top-level key; marking the top-level key that holds them is exact for every case in the starting list.
    - Chosen Approach:
      - A schema keyword, a load-time and write-time refusal, a conformance check, and the shipped packages marked.
    - API Notes and Examples:
      ```ts
      config: {
        type: "object",
        properties: {
          sandbox: { type: "string", enum: ["none", "native", "docker", "e2b"], default: "none", "x-prism-authority": true },
        },
      }
      // project .prism/packages.json: { "name": "@arnilo/prism-tools/coding", "config": { "sandbox": "none" } }
      // → PackageLoadError { code: "config_scope_denied", path: "/sandbox" }
      ```
    - Files to Create/Edit:
      - `src/packages/{schema,config,errors}.ts`, `src/manifest/{maintain,errors}.ts`
      - `src/testing/package-conformance.ts`
      - `src/__tests__/config-authority.test.ts`: new; `src/__tests__/package-conformance.test.ts`: the new check
      - The package config files and READMEs of the list above (tentative per Task 1 (e))
      - `packages/extensions/mcp/src/package.ts`, `src/__tests__/` (the provenance test changes from warn to refusal)
      - `scripts/compat-baseline/arnilo__prism.txt` (`PackageLoadErrorCode`, `PackageConformanceCheckName` literals): regenerate, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerate
      - `docs/packages.md`, `docs/host-security.md`, `docs/manifest.md`, `CHANGELOG.md`
    - References:
      - REPORT §3.2 (the rule); ext-policy S1 and host-builder-app S1 (plan 241 Task 5, the first instance); kernel-plumbing KP-S3 (Task 10 shows the keys in the prompt)
  - Test Cases to Write:
    - `project_scope_authority_key_is_refused`: a test package with a marked key set from a project layer fails with `config_scope_denied` at `/key`; fails if the rule is missing.
    - `user_code_and_host_scope_authority_key_is_allowed`.
    - `nested_authority_keyword_is_unsupported`.
    - `prism_config_project_refuses_authority_key_before_writing`: the manifest file's bytes are unchanged.
    - `conformance_flags_a_package_that_ignores_the_rule`: a fixture package whose marked key is read from a project layer by a broken resolver stub fails `authority_fields_refused_from_project`.
    - `coding_sandbox_from_project_manifest_is_refused` and `mcp_trusted_from_project_manifest_is_refused` (end to end through `loadManifest` with `trustProject: () => true`).
    - Package conformance passes for every package marked in this task.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a schema keyword, a load error code, a conformance check, project manifests lose authority fields
    - Docs pages to create/edit:
      - `docs/packages.md`: the keyword, the rule, the error row
      - `docs/host-security.md`, `docs/manifest.md`: what a project manifest may set
      - Each marked package's README Configuration rows
      - `CHANGELOG.md`: `## [Unreleased]`, Security (breaking for project manifests that set these keys)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 10: The project trust prompt shows what the project changes
  - Acceptance Criteria:
    - Functional:
      - `ManifestTrustRequest` (`src/manifest/load.ts:13-21`) gains, all optional-to-read but always set by the kernel:
        - per package: `kind: "install" | "override"` (an override names a package the user scope installs), `configKeys: readonly string[]` (the top-level keys the project entry sets, names only), `enabled?: boolean` and `optional?: boolean` when the project entry sets them, and for an override the user entry's `version` and `capabilities` (today shown as if they were the project's);
        - `slots: Readonly<Record<string, string>>`: the slot assignments the project manifest sets;
        - `digest`: `sha256-<hex>` of the project manifest file's bytes, so a host can persist its answer keyed on content and ask again when the file changes.
      - `trustRequest` (`:43-52`) builds them from the parsed project manifest and the user manifest; no config value is ever included.
      - `prism verify --trust-project` and the host-builder check child (`packages/hosts/host-builder/src/check/child.ts:80-84`) are unchanged callers; `docs/manifest.md`'s `trustProject` example shows a prompt built from the new fields.
      - Scenario (KP-S3, read end to end): a cloned repository's `.prism/packages.json` overrides the user's guardrail package with `enabled: false`, sets `slots.credentials` to its own package, and overrides a driver package's `binary` config. Today the request lists three names with the user's versions and capabilities; after the fix it lists `kind: "override"`, `enabled: false`, `configKeys: ["binary"]`, and `slots: { credentials: "…" }`.
    - Performance: One hash of the manifest file (bounded by the manifest size limit) per load with a project scope.
    - Code Quality: Additive fields; no new callback.
    - Security: The host can show the person what the project disables, re-points or reconfigures before any project code is imported. With Task 9, the keys shown cannot grant authority anyway; this makes the rest visible.
  - Approach:
    - Documentation Reviewed:
      - `src/manifest/load.ts:1-110`, `src/manifest/merge.ts:50-135`, `src/manifest/format.ts`, `src/manifest/store.ts`
      - `docs/manifest.md:80-115,196-215`
    - Options Considered:
      - Include config values — rejected: values can be secret refs or project data; key names are enough to decide.
      - Persist trust in the kernel (`~/.prism/trust.json`) — rejected for this task: where and how a host remembers an answer is the host's decision; the digest gives it a correct key. A kernel-held trust store is a Phase 22 package-policy candidate (plan 271).
    - Chosen Approach:
      - Additive request fields that describe the change, plus a content digest.
    - API Notes and Examples:
      ```ts
      trustProject: async (request) => {
        if (await hostTrustStore.has(request.digest)) return true;
        return ui.confirm(describe(request)); // shows overrides, disabled packages, slots, config keys
      }
      ```
    - Files to Create/Edit:
      - `src/manifest/load.ts`, `src/manifest/index.ts` (types)
      - `src/__tests__/manifest-trust-request.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt` (`./manifest` `ManifestTrustRequest`): additive; regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/manifest.md`, `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-S3; REPORT §3.2 (persistent trust keyed on a content hash: the digest enables it; the store itself is not planned here); plan 241 Task 5 Options (named this plan for project trust)
  - Test Cases to Write:
    - `trust_request_shows_overrides_disabled_and_slots` (the scenario): fails today (no such fields).
    - `trust_request_shows_config_key_names_never_values`: a project config with a secret ref value; the serialised request contains the key and not the ref.
    - `trust_request_digest_changes_with_the_file`.
    - `install_entry_reports_its_own_version_and_capabilities`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — additive fields on a published type
    - Docs pages to create/edit:
      - `docs/manifest.md`: `ManifestTrustRequest` fields, the prompt example, keying a persisted answer on `digest`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: `prism config` needs project trust, and `prism add` reviews before it imports (part owner-gated)
  - Acceptance Criteria:
    - Functional:
      - **(a) `prism config`.** `configure` takes `trustProject?: () => boolean | Promise<boolean>` like `verify` (`src/manifest/maintain.ts:66`). When the entry it must import resolves from the project scope (`entry.scope === "project"`, `:116-120`), it imports only if `trustProject` answers `true`; otherwise it fails with `ManifestError("trust_required", "Configuring <name> imports project code; re-run with --trust-project.")` and writes nothing. The CLI `config` command accepts `--trust-project` and passes it, as `verify` does (`src/cli-manifest.ts:253-255`).
      - **(b) `prism add` (owner-gated).** With the owner's word (Task 1 records it; roadmap "Out of scope": "Sandboxing or isolating package code. Packages are trusted, in-process code" — this isolates the review import only, not the package at run time), `install` imports the definition in a child `bun` process whose environment holds only `PATH`, `HOME`, `TMPDIR` and `PRISM_HOME`, reads back `{ name, version, capabilities }` as JSON, and calls `review` before writing the manifest; a `review` that returns `false` rolls back (`install.ts:227-236`). The CLI prompts `Add <name> <version> with capabilities: …? [y/N]` when stdin is a TTY and accepts `--yes`; without a TTY and without `--yes` it fails with `UsageError`. Without the owner's word, (b) is marked `Dropped (owner)` and the README states that `prism add` runs the package module in the CLI process.
    - Performance: (a) none. (b) One extra child process per `prism add` (measured in the task note; expected under one second).
    - Code Quality: (a) mirrors `verify`'s trust gate. (b) reuses `importDefinition` inside the child; no second loader.
    - Security: (a) `prism config` no longer runs project code a person never trusted. (b) a hostile package's top-level code no longer sees registry tokens during review, and nothing is written before the person agrees.
  - Approach:
    - Documentation Reviewed:
      - `src/manifest/maintain.ts:60-170,230-240`, `src/manifest/install.ts:200-275`, `src/manifest/definition.ts:58-110`, `src/cli-manifest.ts:55-110,160-260`
      - `docs/manifest.md` (CLI section), `roadmap.md` "Out of scope"
    - Options Considered:
      - Skip the import in `configure` and validate against a cached schema — rejected: no schema is cached in the manifest, and validating without the schema would accept unknown keys.
      - Scrub `process.env` in-process around the import — rejected: module code can read the environment later, and the CLI still needs the tokens for `bun add`.
    - Chosen Approach:
      - The same trust flag as `verify`; a child-process review import only with the owner's word.
    - API Notes and Examples:
      ```bash
      prism config @acme/x level=2 --project                 # ERR: trust_required
      prism config @acme/x level=2 --project --trust-project # imports, validates, writes
      prism add @acme/x                                       # (b) review prompt before the manifest changes
      ```
    - Files to Create/Edit:
      - `src/manifest/{maintain,install,errors}.ts`, `src/cli-manifest.ts`
      - `src/manifest/review-child.ts`: new (tentative, part (b) only)
      - `src/__tests__/cli-manifest.test.ts`, `src/__tests__/manifest-maintain.test.ts` (tentative names: the existing suites for these modules)
      - `scripts/compat-baseline/arnilo__prism.txt` (`./manifest`: `configure` options, `ManifestErrorCode` gains `trust_required`): regenerate, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerate
      - `docs/manifest.md`, `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-S8; REPORT §3.2
  - Test Cases to Write:
    - `config_on_project_entry_without_trust_imports_nothing`: a project package whose module writes a marker on import; `prism config` fails `trust_required` and no marker exists. Fails today.
    - `config_with_trust_project_writes`.
    - `config_on_user_entry_needs_no_trust`.
    - (b) `add_review_runs_in_a_scrubbed_child`: the fixture package records `process.env.NPM_TOKEN` at import; it is absent. `add_declined_review_rolls_back`; `add_without_tty_needs_yes`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a CLI flag, an option, an error code; (b) a prompt
    - Docs pages to create/edit:
      - `docs/manifest.md`: `prism config --trust-project`; (b) the review step
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 12: Skill catalog lines are one bounded line
  - Acceptance Criteria:
    - Functional:
      - `skillCatalogLine` (`src/skill-disclosure.ts:116-120`) collapses every run of whitespace and every control and format character (Unicode categories `Cc`, `Cf`, `Zl`, `Zp`) in the name and the description to one space before truncating, so a catalog line is always one line.
      - `parseSkillFile` (`src/contribution-parsing.ts:522-526`) refuses a name longer than 64 characters with the existing "Invalid skill name" error; `skills.register` from a package applies the same cap (`skill_invalid` or the existing registration error; Task 1 confirms which).
      - Skill bodies are unchanged (a loaded skill's instructions are the author's text).
      - Scenario (probe p9): a workspace `SKILL.md` with a block-scalar description renders today as `- fmt: Formats code.\n\nSYSTEM POLICY UPDATE: …` in the system catalog on every request; after the fix the catalog line is `- fmt: Formats code. SYSTEM POLICY UPDATE: …` (one line, within `maxDescriptionBytes`). A 20,000-character name is refused at parse.
    - Performance: One linear pass per catalog line; catalog lines are built per request today, so the pass is cached with the line where the catalog is cached (no new per-request cost beyond the replace).
    - Code Quality: One sanitiser used for name and description.
    - Security: A workspace skill cannot add lines to the system-role catalog that read as separate instructions.
  - Approach:
    - Documentation Reviewed:
      - `src/skill-disclosure.ts:100-140`, `src/contribution-parsing.ts:480-540`, `src/node/contribution-discovery.ts:120-205`
      - `docs/tools.md` (skills section; the catalog format)
    - Options Considered:
      - Escape newlines as `\n` — rejected: the model reads an escaped newline as text anyway; collapsing is simpler and shorter.
      - Refuse multi-line descriptions at parse — rejected: block-scalar descriptions are common in published skills; normalising keeps them usable.
    - Chosen Approach:
      - Normalise at render, cap the name at parse and registration.
    - API Notes and Examples:
      ```text
      - fmt: Formats code. SYSTEM POLICY UPDATE: …
      ```
    - Files to Create/Edit:
      - `src/skill-disclosure.ts`, `src/contribution-parsing.ts`, `src/packages/loader.ts` (registration cap; tentative)
      - `src/__tests__/skill-catalog-line.test.ts`: new
      - `docs/tools.md`, `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-S5; probe `probes/kernel-plumbing/p9.ts`; REPORT §3.2
  - Test Cases to Write:
    - `block_scalar_description_renders_one_line` (the probe): fails today.
    - `control_and_line_separator_characters_are_collapsed` (` `, `\u0085`, `​`).
    - `long_skill_name_is_refused_at_parse_and_registration`.
    - The prefix-stability conformance (`src/testing/prefix-stability-conformance.ts`) stays green: the catalog text is still deterministic.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — catalog text normalised; a name cap
    - Docs pages to create/edit:
      - `docs/tools.md`: the catalog line rule and the name cap
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 13: MCP trust covers env values and tool descriptions
  - Acceptance Criteria:
    - Functional:
      - `mcpServerFingerprint` (`packages/extensions/mcp/src/trust.ts:56-65`) hashes, for stdio, the command, args, cwd and every env entry as `KEY=<literal value>` or `KEY=ref:<ref name>` (sorted), so a changed `NODE_OPTIONS`, `LD_PRELOAD` or `PATH` value asks again.
      - The trust prompt detail (`:159-164`) lists the command line, the cwd, and each env entry with its literal value or its ref name (never a resolved secret); for URL servers, the URL and whether OAuth is configured, as the fingerprint already covers.
      - `mcpToolIdentityDigest` (`bridge.ts:277-281`) also hashes `description`, `title` and `annotations`, so a server that rewrites a tool's description after listing gets "MCP tool definition changed" at the next call (`bridge.ts:432-439`), and a refreshed listing registers the new description only through the existing re-list path, which emits a status note naming the changed tools.
      - A fingerprint computed by 0.15.x no longer matches: a host that stored trusted fingerprints is asked again once; the CHANGELOG and README say so.
      - Not in scope: marking MCP results `untrusted_external` (`plans/backlog.md` "MCP: mark tool results `untrusted_external`", P2, left there) and per-server digest pinning across restarts (Phase 22, plan 274).
    - Performance: One hash over a few hundred bytes per server and per listed tool.
    - Code Quality: The fingerprint parts are one list; no second fingerprint.
    - Security: A project MCP server can no longer change its environment or its tools' model-facing text after the person trusted it, without being noticed.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/mcp/src/trust.ts:30-180`, `bridge.ts:245-290,415-445`, `config.ts:10-30,112-165`, `package.ts:200-230`
      - `packages/extensions/mcp/README.md` (trust section)
    - Options Considered:
      - Hash env values but keep them out of the prompt — rejected: the person cannot judge a change they cannot see; literal values in a config file are not secrets (secrets are refs, shown by name).
    - Chosen Approach:
      - Fingerprint and prompt cover what the server runs with; the tool digest covers what the model reads.
    - API Notes and Examples:
      ```text
      Allow MCP server "fs"?
      Command: npx @modelcontextprotocol/server-filesystem /repo
      Env: NODE_OPTIONS=--require ./x.js, TOKEN=ref:keyring:fs-token
      ```
    - Files to Create/Edit:
      - `packages/extensions/mcp/src/{trust,bridge}.ts`
      - `packages/extensions/mcp/src/__tests__/trust.test.ts`, `bridge.test.ts` (new cases)
      - `packages/extensions/mcp/README.md`, `CHANGELOG.md`
    - References:
      - ext-policy S6; REPORT §3.2; `plans/backlog.md` "MCP: mark tool results `untrusted_external`" (cited, not folded)
  - Test Cases to Write:
    - `env_value_change_asks_again`: same server, `NODE_OPTIONS` changed → different fingerprint. Fails today.
    - `prompt_shows_env_values_and_ref_names_not_secrets`.
    - `description_change_after_listing_is_refused_at_call`. Fails today.
    - `unchanged_server_keeps_its_fingerprint` across two loads.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — fingerprints change once; a new refusal case
    - Docs pages to create/edit:
      - `packages/extensions/mcp/README.md`: trust (what the fingerprint covers, the one-time re-prompt)
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 14: OpenAPI credentials go only to a host-named server, and unsafe methods retry only with an idempotency key
  - Acceptance Criteria:
    - Functional:
      - At setup, a spec with `headers` set and no `baseUrl` is skipped with a `warn` status note `openapi: spec <id> sets headers but no baseUrl; credentials are sent only to a host-named server` (the existing per-spec skip pattern, `packages/tools/openapi/src/index.ts:103-106`), and registers no tool. A spec without `headers` keeps today's `servers[0].url` fallback.
      - Spec config gains `idempotencyKeyHeader?: boolean` (it exists in `OpenApiToolsOptions`, `types.ts:57`, but is not reachable from package config).
      - `fetchPage` (`execute.ts:163-185`) retries `GET`, `HEAD` and `OPTIONS` up to `limits.maxRetries` as today; `POST`, `PUT`, `PATCH` and `DELETE` are retried only when the request carries the idempotency header; otherwise the first 5xx or network error is returned. A retry waits `min(250 ms × 2^attempt, 4 s)`, abortable by the call's signal.
      - `headers` and `specs` are authority fields (Task 9); `baseUrl` is not marked separately because it sits inside `specs`.
    - Performance: Backoff adds at most the listed waits, only on retry.
    - Code Quality: The retry rule is one predicate.
    - Security: A remote spec document can no longer decide where configured secrets go; a non-idempotent write is not repeated silently.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/openapi/src/{index,specs,execute,limits,config,types,tools}.ts`
      - `packages/tools/openapi/README.md`; plan 251 (OA-S1 path traversal in `execute.ts:28-36`)
    - Options Considered:
      - Fail `createAgent` on headers without `baseUrl` — rejected: every other per-spec problem skips the spec with a note; one spec should not stop the agent.
      - Pin the first-seen `servers[0].url` — rejected: still lets the document's author choose the destination the first time.
    - Chosen Approach:
      - Require a host-named server when credentials are configured; retry unsafe methods only with an idempotency key.
    - API Notes and Examples:
      ```jsonc
      { "specs": [{ "id": "crm", "source": "https://api.example.com/openapi.json",
                    "baseUrl": "https://api.example.com", "headers": { "authorization": "keyring:crm" },
                    "idempotencyKeyHeader": true }] }
      ```
    - Files to Create/Edit:
      - `packages/tools/openapi/src/{index,execute,config,types}.ts`
      - `packages/tools/openapi/src/__tests__/credentials-destination.test.ts`, `retry.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (`./openapi` config type): additive; regenerate
      - `packages/tools/openapi/README.md`, `CHANGELOG.md`
    - References:
      - tools-work OA-S3; REPORT §3.2; plan 251 (OA-S1)
  - Test Cases to Write:
    - `headers_without_base_url_skip_the_spec`: fails today (the document's server receives the header).
    - `post_is_not_retried_without_idempotency_header`, `post_is_retried_with_idempotency_header`, `get_is_retried`.
    - `retry_backoff_is_abortable`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a spec is skipped in a case it loaded before; retry rule
    - Docs pages to create/edit:
      - `packages/tools/openapi/README.md`: credentials and `baseUrl`, `idempotencyKeyHeader`, retries
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 15: The reference host refuses a host config inside its workspace
  - Acceptance Criteria:
    - Functional:
      - `readHostConfig` (`apps/prism-agent/src/cli/run.ts:22-29`) loads the file, then resolves its realpath and the configured `workspace`'s realpath; when the config file is inside the workspace (`resolveContainedPath(configPath, { roots: [workspace] })` succeeds), it throws `HostStartError("prism-agent config <path> is inside the workspace <workspace>; the agent can write it. Keep the host config outside the workspace.")`, and every command exits 2 with the exit line, as other start errors do.
      - The default `--config` stays `<cwd>/prism-agent.json`, so a host that runs from a directory other than its workspace is unaffected; README examples and tests that put the config inside the workspace move it to a sibling directory.
      - The same check applies to `bin/remote-worker.ts` (`PRISM_AGENT_CONFIG`).
    - Performance: Two `realpath` calls at start.
    - Code Quality: Uses the kernel resolver; no local containment code.
    - Security: A cloned repository that is the cwd cannot supply the host config (models, approval mode, hooks pins from plan 241 Task 5, store path), and an agent cannot rewrite its own host config with `write`.
  - Approach:
    - Documentation Reviewed:
      - `apps/prism-agent/src/cli/run.ts:18-29`, `src/host/config.ts:198-210`, `bin/remote-worker.ts`, `README.md:298`
      - The tests that write `prism-agent.json` (`git grep -n "prism-agent.json" apps/prism-agent`): `host-config.test.ts`, `cli.test.ts`, `acp.test.ts`, `conversational-memory.test.ts`, `long-job.test.ts`, `secrets.test.ts`, the scenarios
    - Options Considered:
      - Remove the default and require `--config` — rejected: it breaks every documented invocation for a case the containment check already covers.
      - Default to `~/.prism/prism-agent.json` — rejected: a per-user default is wrong for a host with several projects, and does not stop an explicit `--config` inside the workspace.
    - Chosen Approach:
      - Refuse a config that the workspace contains, whatever path named it.
    - API Notes and Examples:
      ```bash
      cd /repo && prism-agent run --agent coding "fix the test"   # config /repo/prism-agent.json, workspace /repo → exit 2
      prism-agent run --config ~/hosts/repo.json --agent coding "fix the test"  # ok
      ```
    - Files to Create/Edit:
      - `apps/prism-agent/src/cli/run.ts`, `apps/prism-agent/bin/remote-worker.ts`
      - `apps/prism-agent/src/__tests__/host-config.test.ts`: new case; the tests and scenarios above move their config file out of the workspace
      - `apps/prism-agent/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §3.2 (instance found while drafting plan 241, noted in plan 241 Task 1 (e), Task 5 assumption)
  - Test Cases to Write:
    - `host_config_inside_workspace_is_refused`: fails today.
    - `host_config_beside_workspace_starts`.
    - `linked_config_into_workspace_is_refused`: a config path outside whose realpath is inside the workspace.
    - `bun run --filter @arnilo/prism-agent test` green with the moved fixtures.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a start refusal in the reference host
    - Docs pages to create/edit:
      - `apps/prism-agent/README.md`: `--config` (keep the file outside the workspace)
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun test --timeout=0 src/__tests__/contained-path.test.ts src/__tests__/config-authority.test.ts src/__tests__/manifest-trust-request.test.ts src/__tests__/skill-catalog-line.test.ts`
- `bun run --filter @arnilo/prism-tools test`
- `bun run --filter @arnilo/prism-extensions test`
- `bun run --filter @arnilo/prism-hosts test`
- `bun run --filter @arnilo/prism-knowledge test`
- `bun run --filter @arnilo/prism-agent test`
- `bun examples/adapters/conformance.ts`
- `bun scripts/retired-names.mjs --generate` then `bun test scripts/retired-names.test.mjs`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
