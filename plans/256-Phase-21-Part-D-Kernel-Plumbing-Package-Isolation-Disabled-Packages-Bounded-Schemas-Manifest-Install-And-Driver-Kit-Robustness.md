# Phase 21 Part D — kernel plumbing: package isolation, disabled packages, bounded schema patterns, manifest install and load, and driver-kit robustness

## Objectives

- Keep the capability narrowing a manifest-loaded package declares (kernel-plumbing KP-S2). `definitionFromExport` rebuilds the definition field by field and drops `capabilitiesFor` (`src/manifest/definition.ts:37-45`); the conformance kit's wrapper does the same (`src/testing/package-conformance.ts:121-129`).
- Stop any package from reading and mutating another package's resolved config (KP-S6). `packages.instances` needs no capability and returns the loaded entry's own config object inside a shallow freeze (`src/packages/loader.ts:1085-1122`).
- Make `disable.packages` disable a package (KP-4). Today it only removes the package's tools, sources, skills, commands and hooks after `setup` ran (`loader.ts:1343-1367`); its slot claim (resolved at `:1411-1413`, before `applyDisable` at `:1416`), provider and services stay, `onDispose` never runs, and `inspect()` shows it `loaded` with no `disabled.packages` key (`src/agent/inspect.ts:118-123`).
- Redact a package's `host.ui` text before it reaches the host (REPORT §2.2: found while drafting Phase 20; the loader forwards `title`, `detail`, labels and `message` unredacted, `loader.ts:565-596`).
- Stop a tool-argument `pattern` from blocking the event loop (KP-S1): a schema `pattern: "^(a+)+$"` with a 28-character argument took 4.4 s (`src/packages/schema.ts:230-239`, `:376-378`).
- Read skill files only after a size and type check, with fewer filesystem calls (KP-S9, KP-C4).
- Fix `prism add` validation order, rollback errors and re-adding one tarball path (KP-11, KP-12), and the manifest load's hashing cost and blind spots (KP-C3, KP-S7, KP-C2).
- Make `prism relay mcp` exit when the broker goes away (KP-5).
- Fix the driver kit: request handlers that block the JSON-RPC read loop (KP-10), a fixed 1 MiB line limit that kills a run (KP-2), a cached sign-in that never clears (KP-6), a 5-second bound on human approvals (KP-13), materialized skills that corrupt binaries and lose exec bits (KP-7), an unlocked shared `info/exclude` (KP-9), vendor process groups left behind on host exit (KP-8), and redaction needles with no floor (KP-S10).
- Close a leaked provider stream on package-call retries (KP-C5), split `loadPackages` (KP-C1), remove the retired `install.sh` (KP-14, KP-S11), and remove the area's duplicates and dead code.

## Expected Outcome

- A package installed through `prism add` and loaded through the manifest holds the capabilities its `capabilitiesFor(config)` returns, as it does when the host lists it in code; the conformance kit tests the narrowed package.
- `packages.instances(names)` returns deep-frozen clones. A package sees another package's `config` only when it declares the new `packages` capability; secret fields show their refs.
- A package named in `disable.packages` does not run `setup`, claims no slot, provides nothing, and `inspect()` lists it with status `disabled` and under `disabled.packages`.
- `host.ui` requests from packages reach the host with their display text redacted by the agent's redactor.
- In tool-parameter schemas (tolerant mode, including MCP tool schemas), a `pattern` with a nested unbounded quantifier, an alternation under an unbounded quantifier, or a backreference is ignored and reported as an ignored keyword; every other pattern is applied as today.
- `prism add pkg --version 1.x` fails before `bun add` runs; a rollback failure is attached as the error's `cause`; re-adding the same `file:/abs/pkg.tgz` succeeds.
- A manifest load hashes each dependency directory once per load and roots concurrently; installed optional dependencies are in the closure hash.
- The relay exits when the broker closes; the JSON-RPC peer never blocks reads on a request handler; an oversize vendor line is reported as invalid and reading continues; the line limit is configurable; an `auth` limit signal persists `signedIn: false`; approvals wait on their own bound; materialized skills keep bytes and the owner exec bit; concurrent exclude writes keep every block; a normal host exit stops the vendor's process group; only declared secrets are redaction needles.
- `install.sh` and its test are gone.

This plan implements roadmap **Phase 21 Part D** (entry written by plan 253 Task 2; Phase 21 does not exist in `roadmap.md` until that task lands). **Released after 0.15.0; no version bump or publish.** It changes kernel contracts — a new capability, `disable.packages` semantics, `AgentInspection.disabled.packages`, the redaction of `host.ui` requests, tolerant-mode `pattern` handling, `RunDirectory.writeFile` accepting bytes, `JsonRpcPeerOptions` request handling, the hook relay's timeouts and the process driver's launch plan — so **Task 1 is the phase review**. Dependencies: plan **247** Task 9 (the JSON-RPC peer awaits `onNotification`) before Task 11, which edits the same read loop; plan **253** (KP-3 and KP-S4 change `src/driver-kit/materialize.ts`, KP-S8 changes `src/manifest/install.ts` and `src/cli-manifest.ts`, KP-S3 changes `src/manifest/load.ts`/`merge.ts`, KP-S5 changes skill parsing) before Tasks 7, 8, 9 and 13, which edit the same files. Plan **244** Task 6 states that package `host.ui` requests are not redacted; after Task 5 here they are, and 244's tests (no secrets in their prompts) stay green. Not in this plan: KP-1 (plan 247 Task 9); KP-3, KP-S3, KP-S4, KP-S5, KP-S8 (plan 253); the driver run sweep at startup (pidfile and stale-run cleanup, plan 276, which pairs with Task 14 here). The probes are in the git-ignored `code-reviews/2026-12-05-non-memory/probes/kernel-plumbing/`; each task restates its scenario and turns the probe into a named test first.

Cost knobs: Task 9 hashes installed optional dependencies (more bytes hashed per load when they are present, fewer repeats overall). Task 12's approval bound is a host setting with a documented default. No new model calls.

## Tasks

- [x] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line` from the tree after plans 247 and 253:
      - (a) **Definition rebuilders.** Every place a `PackageDefinition` is rebuilt from another (`src/manifest/definition.ts:37-45`, `src/testing/package-conformance.ts:121-129`, `packages/hosts/driver-process/src/driver.ts:105-107` which spreads `pkg`, any other `definePackage({ ...`), and which fields each copies.
      - (b) **`packages.instances` callers** (today `packages/extensions/delegate/src/runtime.ts:250`, which reads no config) inside and outside `packages/memory/**`, and what each reads.
      - (c) **`disable.packages`.** The load order (`loader.ts:1377-1417`): when slots resolve, when services are checked, when `applyDisable` runs; what a disabled package's provider, services and `onDispose` do today; every test and doc that names `disable.packages`.
      - (d) **`host.ui`.** Every field of each `HostUiRequest` kind (`src/host/types.ts:3-78`), which are display text and which are data the host acts on (`url`, `command`, `value`, `ref`, `env`, `cwd`, option `value`), and which redactor the loader can reach (`secrets`, `packages.redactor`).
      - (e) **Tolerant-mode patterns.** Every first-party tool schema `pattern` (2026-12-05: `packages/tools/work/src/documents/model-schema.ts:43`, `:56`, `:68`, `:77`; `packages/tools/web/src/controls.ts:100-101`; `packages/tools/work/src/connectors/tool-helpers.ts:48`; `src/provider-kit/systemone-provider.ts:244`) and whether each passes Task 6's shape rule.
      - (f) **Manifest install and load.** `resolveSpec`/`install` (`src/manifest/install.ts:146-275`) and `parseRange` (`src/packages/semver.ts`), how plan 253 left the import step (child process), `hashPackageClosure` and its cache (`src/manifest/integrity.ts:200-305`), `verifyInstalled` (`src/manifest/load.ts:122-145`).
      - (g) **Driver kit.** `createJsonRpcPeer` as plan 247 left it; every caller and its `maxConcurrentRequests`; `readJsonl` callers and their `maxLineBytes`; `createProfileGuard.noteLimit` and `profiles` writes (`src/driver-kit/guard.ts:100-175`); the hook relay's `withTimeout` (`src/driver-kit/broker.ts:98-140`) and its callers; `copyTree` and `RunDirectory.writeFile` (`src/driver-kit/materialize.ts:50-140`); `writeExcludeBlock` (`src/driver-kit/git-exclude.ts:105-134`); the driver's spawn, abort and cleanup (`packages/hosts/driver-process/src/driver.ts:255-275`, `abort.ts`); `redactedStderr` (`src/driver-kit/process/stderr.ts`); `signalLadder` callers (`examples/external-agent.ts:300`, `:307`, `examples/serve-tools.ts:297`).
      - (h) **Contracts touched**, each classified as *expressible with what exists* or *kernel addition*: the `packages` capability; `disable.packages`; `AgentInspection.disabled.packages` and status `disabled`; `host.ui` redaction; tolerant `pattern`; `RunDirectory.writeFile(bytes, mode)`; `JsonRpcPeerOptions` (requests never awaited inline; `maxLineBytes` and oversize as invalid); `HookRelayOptions` decision timeout; `ProcessDriverConfig.maxLineBytes`; `LaunchPlan.secretEnv`. Expected: changes to existing kernel and host-library types; no new hook, slot or primitive.
    - Performance: n/a — read-only.
    - Code Quality: Each finding that changes Tasks 2–18 is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: Records which of these are reachable from a cloned repository or a vendor process alone (no host misconfiguration), for the CHANGELOG's Security section.
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/areas/kernel-plumbing.md` (all of Defects, Security, Complexity, Simplification); REPORT §2.2, §3.7, §3.9, §5, §6.2
      - `docs/packages.md` (`PackageAPI`, capabilities, `packages.instances` at `:115`), `docs/manifest.md`, `docs/drivers.md`, `docs/host.md`, `docs/agent.md` (`disable`, `inspect`)
      - Plans 247 Tasks 1, 9; 253 (its KP tasks); 244 Task 6
    - Options Considered:
      - Skip the review because each fix is small — rejected: Tasks 3, 4, 5 and 6 change what packages and hosts may rely on, and three files are also edited by plans 247 and 253.
    - Chosen Approach:
      - Read, record, then confirm or re-cut Tasks 2–18.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers createJsonRpcPeer --depth all
      timeout 60 graft grep "definePackage({"
      timeout 60 graft grep "packages.instances"
      ```
    - Files to Create/Edit:
      - `plans/256-…md`: the task note only
    - References:
      - kernel-plumbing KP-2, KP-4, KP-5, KP-6, KP-7, KP-8, KP-9, KP-10, KP-11, KP-12, KP-13, KP-14, KP-S1, KP-S2, KP-S6, KP-S7, KP-S9, KP-S10, KP-S11, KP-C1, KP-C2, KP-C3, KP-C4, KP-C5; REPORT §2.2 (package `host.ui` redaction)
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - Read against the working tree at HEAD 8adbf977 plus the uncommitted work of plans 253–255 (all their tasks checked). Plans 247 (all tasks) and 253 (all tasks) are done, so every dependency named in the header is met. Line numbers below are from that tree; `src/packages/loader.ts` is 1,497 lines.
    - **(a) Definition rebuilders.** `definePackage` accepts exactly `name`, `version`, `description`, `requires`, `capabilities`, `capabilitiesFor`, `config`, `setup` (`src/packages/api.ts:284-299`; copied and attached enumerable at `src/packages/define.ts:130-142`; `validate` rejects `capabilitiesFor` without `capabilities`, `define.ts:94-97`). Rebuilders:
      - `src/manifest/definition.ts` — the function is `toPackageDefinition` (`:22-51`, `field()` guard `:12-14`, rebuild `:37-45`, called from `importDefinition` `:142`); there is no `definitionFromExport`. Copies name (checked against the specifier, `:34`), version, description, requires, capabilities, config, setup. **Drops `capabilitiesFor`.** Two first-party packages declare it: `packages/extensions/mcp/src/package.ts:148`, `packages/extensions/guardrail-packs/src/index.ts:235`.
      - `src/testing/package-conformance.ts` `recordingInstance` (`:92-140`, `definePackage` `:130-138`): copies name, version, description, requires, capabilities, config; wraps setup. **Drops `capabilitiesFor`**, and also drops the instance's `source` (`:139` passes only `optional`).
      - `packages/hosts/driver-process/src/driver.ts:106-108`: `definePackage({ ...pkg, capabilities: [...], setup })` — the spread copies every enumerable field, but its source `driverPackage` (`src/driver-kit/define.ts:287-322`) never sets `capabilitiesFor` (a `DriverDefinition` has no such field), so nothing is lost and nothing can be.
      - No other rebuild in `src/`, `packages/`, `apps/`, `examples/`; every other `definePackage({` builds a fresh definition.
    - **(b) `packages.instances`.** Implementation `loader.ts:1088-1125` (inside `createApi` `:1059-1303`): throws `state_not_ready` (`:1089`), `self_instance` (`:1095`), `package_disabled` (`:1100`), `unknown_package` (`:1105`); returns `Object.freeze({ definition, config: e.config, optional, source? })` (`:1112-1123`) — a shallow freeze over the loader's live `Entry.config` (never frozen: `src/packages/config.ts:157` freezes only `sources`), the same object `describe()` (`:1437`) and `inspect()` report. No capability check. The caller's own config is already `deepFreeze(cloneJson(...))` (`:1084`; helpers `:272-282`). Callers: only `packages/extensions/delegate/src/runtime.ts:250`, which discards the result (a loaded/disabled check). None in `packages/memory/**`, `apps/`, `examples/`. Tests that read `config` through it: `src/__tests__/package-loader.test.ts:1016-1027`, `:1102`, and `:1146` (asserts `config.apiKey === "env:MY_API_KEY"`). Docs: `docs/packages.md:116`, `api.ts:145-148`. `inspect()` shows refs because config holds only refs (`src/agent/inspect.ts:25`), then JSON-clones, redacts and deep-freezes the listing (`:137-141`).
    - **(c) `disable.packages`.** `loadPackages` (`:341-1497`): order built `:393` (`orderPackages` `:311-334`), `requires` check `:396-435`, setup loop (step 6) `:1380-1396` (setup `:1385`), `missing_service` check `:1400-1411`, slots resolve (step 7) `:1414-1416`, `applyDisable` (step 8) `:1418-1419` (defined `:1323-1371`; `packages` loop `:1346-1369`), `setupComplete` `:1420`. For a package `applyDisable` removes tools, tool sources, skills, commands and hooks (`bus.removeOwner`) and adds it to `disabled.packages`. It keeps: its provider (`providerEntries`; only `teardown` `:517` removes it), its services (`:505`), its slot claim (`:504`, already resolved), `onDispose` (state stays in `started`, `:1427`, `:1490-1495`), and its place in `loaded` (counts toward `capabilities` `:1429`, `resolvesCredentials` `:1428`, status `"loaded"` `:1442`). `inspect()` status union is `"loaded" | "skipped"` (`inspect.ts:20`); `AgentInspection.disabled` has tools/skills/commands/hooks only (`:58-63`, baseline `arnilo__prism.txt:31`). `AgentDisable` already has `packages?` (`src/contracts-core/agent.ts:158-164`); the `AgentConfig.disable` doc comment (`:142-148`) omits it. Mentions: test `package-loader.test.ts:1043` only; docs none — `docs/packages.md:330-337` and host-builder `pitfalls.md:32` document `disable` without `packages`.
    - **(d) `host.ui`.** `src/host/types.ts`: base `package?`, `sessionId?` (`:4-7`, kernel-set and overwritten, `loader.ts:553`, `:586`). Display text: confirm `title`/`detail` (`:11-12`); select `title`/`detail` and option `label` (`:15-26`); input `title`/`detail`/`placeholder` (`:30-32`); secret `title`/`detail` (`:39`, `:41`); open-url `title` (`:46`); notify `message` (`:53`); terminal `title` (`:64`). Data: option `value`, input `value`, secret `ref`, `url`, terminal `command`/`env`/`cwd`, notify `level`, `multiple`. `hostFor` (`:563-597`) forwards `{ ...request, package, sessionId }` unredacted (`:586`); `askSecret` (`:535-561`) forwards unredacted (`:553`). In scope: `redact`/`redactValue` (`:347-348`) = `options.redactor` then the `secrets` array (`:346`, the same array `create-agent.ts:112` passes), which `resolveCredentialRef` (`:833`), `writeCredentialRef` (`:855`) and `askSecret` (`:558`) push run-resolved secrets into — so `redact` already covers run-time secrets. The kernel confirm (plan 255 Task 10, `src/agent-session/session/assemble.ts:126-140`, `:230-235`) redacts the argument preview but **not** the hook-supplied `reason` in `detail`. The approval package (`packages/extensions/approval/src/index.ts:136-150`, `:179`) does not redact; its tests assert the raw detail (`approval.test.ts:522`, `:543`) with no secret in it.
    - **(e) Tolerant patterns.** `schema.ts`: pattern compile `:244-254` (`MAX_PATTERN_LENGTH` 256, `new RegExp(..., "u")`), apply `:390-393` (`MAX_PATTERN_INPUT` 4096), tolerant compile `compileToolSchema` `:552-565` (a compile throw makes the *whole subschema* permissive and noted, `:181-197`); no shape check exists. `noteIgnoredSchemaKeywords` `loader.ts:719-724`, called `:625`, `:709`, `:1378`. Every first-party pattern passes the rule:
      - Tool parameters (tolerant): `packages/tools/web/src/controls.ts:100-101` `^[A-Za-z]{2}$`; `packages/tools/work/src/connectors/tool-helpers.ts:48` `^[0-9a-f]{64}$`; `packages/knowledge/wiki/src/tools/knowledge.ts:147-149` `^[0-9a-f]{12}$`, `^[a-z0-9.-]{1,64}$`; `packages/memory/system/src/session/workers/rehearsal.ts:455`, `:458`, `:469`, `:624` (same two shapes).
      - Not the kernel compile: `packages/tools/work/src/documents/model-schema.ts:43`, `:56`, `:68`, `:77` are Ajv-validated `SHARED_DEFS` (`:413-418`); `src/provider-kit/systemone-provider.ts:245` `^/` is a strict config schema. Strict config/command schemas (`^(env|keyring):…`, bedrock, openrouter, coding, openapi, memory `ltm`) also all pass.
    - **(f) Manifest install and load.**
      - `src/manifest/install.ts`: `VERSION_RANGE` `:42` is a character filter that accepts `latest`, `1.x`, `>=0.13`, `^1 || ^2`; `resolveSpec` `:245-293` (file tarball → `{ add }` with no name `:263`; directory → `bun pm pack` to a random name `:264-274`, outside `install`'s `try`); `install` `:305-370`: `bun add` `:334`, `changedDependency` `:335-338` (the "no installed npm root could be identified" failure), `hashPackageClosure` `:343`, `reviewImport` `:346` (plan 253 Task 11: the import runs in `src/manifest/review-child.ts` as a detached child with a 4-name env and a 60 s bound, `:143-208`), the `options.review` prompt `:356`, `writeManifest` `:364`, `catch { await rollback(); throw }` `:366-369` with `rollback` `:323-332` not in its own `try`. `parseRange` (`src/packages/semver.ts:111-133`; rejects x-ranges, partials, dist-tags, `>= 1.2.3`) is reached only through `writeManifest` → `parseManifest` (`store.ts:86`, `format.ts:127-131`), so a bad range fails as `manifest_invalid` **after** `bun add`, the hash, the child import and the user review prompt. Tests inject only a fake `bun` executable (`InstallLocation.bun`, `:21`); `install_failed_redacts_stderr_and_names_missing_bun` (`manifest-install.test.ts:242-260`) currently passes on the *rollback* error that masks the `bun add` one.
      - `src/manifest/integrity.ts`: `hashPackageTree` `:94-127`, `hashPackageClosure` `:192-308` (BFS, `dependencies` + non-optional peers, **`optionalDependencies` ignored entirely**, serial tree hashes `:289-300`, sorted by name `:302`); no module cache; `verifyInstalled` lives here (`:314-356`, not in `load.ts`) with a per-call cache keyed `[packagesDir, root]` (`:323`). `walk` descends into nested `node_modules`, so a dependency nested under its parent is hashed inside the parent tree and again as a member — part of today's hash, which Task 9 must keep.
      - `src/manifest/load.ts:113-190`: one cache per `loadManifest` (`:155`), a serial loop of `verifyInstalled` (`:169`) then in-process `importDefinition` (`:179`) per entry; a dependency shared by two roots is hashed twice. `importDefinition` (`definition.ts:58-155`): inline exports resolution `:94-137`, tested only through `install` (`module-specifier.test.ts:186+`, `:205-219`).
    - **(g) Driver kit.**
      - `createJsonRpcPeer` (`src/driver-kit/process/json-rpc.ts`): notifications awaited (`:65-67`, plan 247); requests go `void handle` only when `concurrency > 1` (`:113-123`), else `await handle` (`:124`); the option doc (`:26`) promises the opposite. Callers: production `packages/hosts/driver-process/src/transports/json-rpc.ts:92-95` with `maxConcurrentRequests: 8` (so the shipped driver does not deadlock; the kit default does); tests `src/driver-kit/__tests__/helpers.test.ts:50`, `:59`, `:71`, `:250` (default), `:189`, `:220` (2), `src/__tests__/driver-primitives.test.ts:285`, `:305`.
      - `readJsonl` (`process/jsonl.ts:20-73`): already yields `{ kind: "invalid", raw }` for bad JSON (redacted, 256-char preview); throws `jsonl_line_too_long` at `:28-30` (checks `:55`, `:64`, `:69`) and builds the whole line string before the size check (`:54`). Callers: the peer (`:107`, 1 MiB), `src/driver-kit/broker.ts:179` (`maxBodyBytes`), `transports/jsonl-stream.ts:9` (1 MiB). `ProcessDriverConfig` (`adapter.ts:20-28`; schema `driver.ts:76-87`) has no `maxLineBytes`.
      - Guard: the function is **`createPolicyGuard`** (`src/driver-kit/guard.ts:78`), not `createProfileGuard`. `noteLimit` `auth` (`:164-170`) updates only the in-memory `seen`; `acquire` (`:115-163`) re-reads `profiles.read` (`:117`) and `checkAuth` (`:102-112`) skips the status command when the stored record says signed in. `profiles.ts:52-65` has **no public write**; the internal `write` (`:131-134`) is non-atomic and only `status`/`login` persist `auth`.
      - Broker: the options type is **`CallbackBrokerOptions`** (`broker.ts:43-55`, `timeoutMs` required); `withTimeout` `:98-111`, one caller `answerHook` `:132` (socket `:175`, HTTP `/hook` `:205`); `dispatch` (`:113-126`) runs `run.ask` inside the same bound, and driver-process queues the ask (`turn.enqueue`, `driver.ts:158`), so queue wait counts too. Values: driver-process `DEFAULT_HOOK_TIMEOUT_MS` 5,000 (`driver.ts:33`, `:175`; adapter `hooks.timeoutMs` `adapter.ts:116`, validated `:190-200`); examples `external-agent.ts:198`, `serve-tools.ts:194`; `src/testing/__tests__/reference-driver.ts:129`. The JSON-RPC `onRequest` ask (`transports/json-rpc.ts:120`) is unbounded.
      - `materialize.ts` (plan 253 Task 6 version): `RunDirectory` `:17-25`, `writeFile(rel, content: string)` `:20` (0600, `:75-78`); `copyTree` `:166-178` reads `utf8` (`:175`), loses modes, `MAX_FILES` 256 per skill (`:164`, `:206`), no byte cap.
      - `git-exclude.ts`: `writeExcludeBlock` `:106-136`, `writeLines` `:76-79` (`fs.writeFile` in place, 0644, no lock); `dispose` `:128-134` the same.
      - Driver: spawn `driver.ts:267-272` (`detached: PROCESS_GROUPS`), stderr `:279`, shutdown `:288`, abort listener `:290-294`, `finally` `:349-361`; no process-wide exit handler. Needles `:209-213`: broker token, **every** `plan.env` value, protected env values; the served MCP env (`:217`) is not a needle, and `redact` is the identity until `:214`. Status note `JSON.stringify(inspection)` `:123`, cut by `MAX_NOTE_LENGTH` 1,024 (`loader.ts:220`, `:483`). Group ladder `abort.ts:75-81` (`signalGroup` `:26-40`).
      - `redactedStderr` (`process/stderr.ts:9-27`): per-chunk, no carry-over; `maxBytes` counts characters. `signalLadder` (`process/signals.ts:12-27`) signals the leader only; callers `examples/external-agent.ts:300`, `:307`, `examples/serve-tools.ts:297`, their host-builder copies (same lines), `src/testing/__tests__/reference-driver.ts:192`, `:199`, test `helpers.test.ts:100`.
      - Relay: `relayMcp` (`src/cli-relay.ts:101-132`): `pipeStdin` (`:134-137`) started with `void` (`:109`), `close` only resolves (`:130`), the error handler prints on every failed write (`:127-129`). There is no `src/__tests__/cli-relay.test.ts`; relay tests are `src/driver-kit/__tests__/relay.test.ts`, `broker.test.ts:73`, `cli-bin.test.ts:48`.
    - **Task 18 inputs.** JSON helpers: `src/config.ts:39-123` (rejects `__proto__`/`prototype`/`constructor` keys and non-plain objects — the strictest), `src/packages/config.ts:56-63` (`merge`), `schema.ts:320-327` (`cloneJson`), `loader.ts:272-282`, `inspect.ts:83-89` (`deepFreeze`). `merge` and `schema.ts` `cloneJson` assign keys without a check, but every input reaches them through `toJsonValue`, which already rejects `UNSAFE_KEYS` (`schema.ts:352`), so there is no live prototype-pollution path; the merge keeps the strict check. `MANIFEST_COMMANDS` (`src/cli-manifest.ts:14-24`) has no caller and is **not** on a public subpath or in the compat baseline. Quoted-scalar decoders: `parseQuoted` (`src/contribution-parsing.ts:186-239`) and `decodeQuoted` (`:259-301`). Conformance proxy (`package-conformance.ts:92-128`) records `models.client`/`embeddings`, `credentials.resolve`, `state.session`, `host.ui`, `sessions.open`, `slots.*.provide` — not `models.decisions`, `credentials.store`/`delete`, `state.log`; the `unavailable_fails_closed` leg (`:358-383`) disposes only on success.
    - **(h) Contracts touched.** All are changes to existing kernel or host-library types; no new hook, slot or primitive:
      - `packages` capability — kernel addition to `Capability`/`CAPABILITIES` (`capabilities.ts:8-33`); the manifest schema enumerates `CAPABILITIES` (`src/manifest/schema.ts:37`, `maxItems` 16; `manifest/schema.json` is build output, git-ignored), so no schema file edit.
      - `disable.packages` — expressible: `AgentDisable.packages` exists; semantics change only.
      - `AgentInspection.disabled.packages` and status `disabled` — kernel type change (baseline lines 31 and the status union).
      - `host.ui` redaction — expressible (loader-internal; `redact` is in scope).
      - Tolerant `pattern` — expressible (schema-internal).
      - `RunDirectory.writeFile(bytes, { mode })` — kit type change.
      - `JsonRpcPeerOptions` (requests off the loop; oversize as invalid) and `ReadJsonlOptions.oversize` — kit type change.
      - Decision timeout — kit type change on **`CallbackBrokerOptions`** (not `HookRelayOptions`) plus the adapter's `hooks.decisionTimeoutMs`.
      - `ProcessDriverConfig.maxLineBytes`, `LaunchPlan.secretEnv` — host-library type changes.
      - A profile sign-out write — kit addition to the profiles API (Task 12).
    - **Security: reachable from a cloned repository or a vendor process alone.**
      - Cloned repository: KP-S9 (a workspace `.prism/skills/x/SKILL.md` that is a FIFO hangs start; one that is a directory fails the scan with `EISDIR`; a multi-GB file is read whole).
      - Vendor process: KP-2 (one long stdout line fails the run), KP-S10 (stderr split across chunks leaks a secret; ordinary env values corrupt the stored session id), KP-8 (the group outlives the host).
      - A third-party package or MCP server the host installed, not a repository alone: KP-S1, KP-S2, KP-S6, host-ui text (§2.2).
      - Host configuration needed: KP-4, KP-S7.
    - **Re-cuts (each applied to the task's text below):**
      - Task 2 assumed `definitionFromExport`; the code calls it `toPackageDefinition` (`definition.ts:22-51`), and the conformance wrapper also drops `source`. Task 2 now names `toPackageDefinition` and passes `source` through. It also assumed the driver spread needed a pinning test; `driverPackage` has no `capabilitiesFor`, so the driver test is dropped.
      - Task 3 assumed no test reads another package's `config`; `package-loader.test.ts:1016-1027`, `:1102`, `:1146` do. Task 3 changes those fixtures to declare `packages`. No manifest schema file edit (the schema derives from `CAPABILITIES`).
      - Task 4 assumed the filter sits "before step 6 (`:1377`)"; it must sit before the order and `requires` check (`:393`, `:396-435`), so a package that `requires.packages` a disabled one fails closed like a missing one. It also assumed `docs/agent.md` documents `disable`; it is `docs/packages.md:330-337` (and host-builder `pitfalls.md:32`). Both are added.
      - Task 5 assumed the kernel confirm "already redacts"; it redacts the preview but not the hook `reason` (`assemble.ts:233`). Task 5 now redacts that too.
      - Task 6 assumed a rejected pattern is skipped alone; today a tolerant compile error makes the whole subschema permissive (`schema.ts:181-197`). Task 6 skips the `pattern` only. The first-party pattern table is extended (wiki, rehearsal).
      - Task 7 assumed a `skill_invalid` code; none exists. A non-regular file is skipped, a directory entry no longer fails the scan, and oversize keeps `skill_too_large`; no new error code. Discovery has no injectable fs: the call-count test threads `ContainedPathOptions.fs` through `containedIn`, or Task 7 uses one `createContainedPathResolver` (`src/contained-path.ts:289`) per scan.
      - Task 8 assumed the bad range fails before import "by `writeManifest`"; it fails at `writeManifest` only after the child import and the user review prompt. Validating in `resolveSpec` also fixes the error code (`install_failed`, not `manifest_invalid`). The existing redaction test must assert the `bun add` error with the rollback error as `cause`. Bun injection is by fake executable only.
      - Task 9: `verifyInstalled` is in `integrity.ts`, not `load.ts`; only verification runs concurrently, and imports stay serial in manifest order. The nested-`node_modules` double coverage stays, so stored hashes still verify.
      - Task 10's test file does not exist; the new cases go in `src/driver-kit/__tests__/relay.test.ts`, or the created `cli-relay.test.ts` spawns `bun src/cli.ts relay mcp` as planned.
      - Task 11: the production driver already uses concurrency 8; the deadlock is the kit default. Skip mode must check the size before it concatenates (`jsonl.ts:54`). `broker.ts:179` keeps `"fail"`.
      - Task 12 assumed `createProfileGuard`, `HookRelayOptions` and an optional profiles write; the code has `createPolicyGuard`, `CallbackBrokerOptions` and no public write. Task 12 adds one profiles method (`markSignedOut(name)`, atomic temp + rename) and puts `decisionTimeoutMs` on `CallbackBrokerOptions`; the queue wait counts against the decision bound.
      - Task 14 adds the served MCP env's token to the needles if it is not the broker token, and keeps the `reference-driver.ts` test copy on the ladder it needs.
      - Task 15 assumed the iterator is not closed; `open()` already awaits `iterator.return?.()` before the throw (`loader.ts:953-955`, since plan 225), with no test pinning it. Task 15 shrinks to swallowing a throwing `return()` (today it replaces the provider error) plus the regression test, in `src/__tests__/package-model-calls.test.ts`.
      - Task 16 line ranges updated: `loadPackages` `:341-1497`, `generatePackageCall` `:912-1042`, `createApi` `:1059-1303`, `snapshotSourceTools` `:655-716`, `applyDisable` `:1323-1371`, `hostFor` `:563-597`.
      - Task 17 confirmed: hits are `install.sh`, `scripts/install-sh.test.mjs`, `scripts/run-all-tests.mjs:49`, `.agents/skills/prism-execution/references/lab.md:33`, `:46` (`.claude/skills` is a symlink to the same file), and `CHANGELOG.md:984-985` (history, kept).
      - Task 18: `MANIFEST_COMMANDS` is not public, so there is no compat-baseline diff. The JSON merge needs no new safety behavior; the strict key check is shared.
    - Handed elsewhere (Further Actions at plan close): the JSON-RPC `onRequest` ask in driver-process has no bound (`transports/json-rpc.ts:120`); a directory `prism add` leaves its packed tarball when the install fails (`install.ts:264-274` sits outside `try`); `info/exclude` symlink not checked (Task 13's temp + rename replaces rather than follows it).

- [x] Task 2: One definition copier keeps `capabilitiesFor` on every rebuild
  - Acceptance Criteria:
    - Functional:
      - `src/packages/define.ts` gains an internal (not exported from the package root) `definitionFields(source)` that returns every field `definePackage` accepts except `setup` (`name`, `version`, `description`, `requires`, `capabilities`, `capabilitiesFor`, `config`). `toPackageDefinition` (`src/manifest/definition.ts:22-51`, rebuild `:37-45`, reading through its `field()` guard `:12-14`) and the conformance wrapper (`src/testing/package-conformance.ts:130-138`) build their definitions from it, so a field added to `definePackage` later is copied by both. The conformance wrapper also passes the instance's `source` through (today `:139` drops it).
      - Scenario (probe `kernel-plumbing/p1.ts`): a package declares `capabilities: ["credentials", "host-ui"]` and `capabilitiesFor: (config) => config.ui ? [...] : ["credentials"]`. Loaded in code with `ui: false`, it holds `credentials` only. Installed and loaded through the manifest, today the rebuilt definition has `capabilitiesFor: undefined` and the package holds both. After the fix both paths hold `credentials` only, and `packageConformance` reports the narrowed set.
      - `driver-process` (`driver.ts:106-108`) spreads the kit definition; `driverPackage` (`src/driver-kit/define.ts:287-322`) never sets `capabilitiesFor`, so it needs no change and no test (Task 1).
    - Performance: n/a.
    - Code Quality: One copier; the three field lists are gone.
    - Security: The MCP and guardrail-packs packages installed by `prism add` hold only the capabilities their config needs, as the roadmap's capability model promises.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/define.ts:80-145`; `src/manifest/definition.ts:20-60`; `src/testing/package-conformance.ts:90-135`; `packages/hosts/driver-process/src/driver.ts:100-123`
      - `docs/packages.md` (capabilities, `capabilitiesFor`)
    - Options Considered:
      - Add `capabilitiesFor` to the two lists — rejected: the next field would be dropped the same way.
      - Export the copier for host libraries — rejected: the one host-library rebuilder already copies by spread; no caller needs it.
    - Chosen Approach:
      - One internal copier used by both kernel rebuilders.
    - API Notes and Examples:
      ```ts
      definition = definePackage({ ...definitionFields(exportedView), setup: field(exported, "setup") as never });
      ```
    - Files to Create/Edit:
      - `src/packages/define.ts`, `src/manifest/definition.ts`, `src/testing/package-conformance.ts`
      - `src/__tests__/manifest-capabilities-for.test.ts` (created); `src/__tests__/package-conformance.test.ts` (existing; new case)
      - `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-S2; kernel-plumbing simplification ("three field-by-field definition rebuilders"); probe `kernel-plumbing/p1.ts`
  - Test Cases to Write:
    - `manifest_loaded_package_keeps_capabilities_for` (probe p1): fails today (both capabilities held).
    - `conformance_tests_the_narrowed_package`.
    - `conformance_wrapper_keeps_instance_source`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — manifest-loaded packages now hold narrowed capabilities
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - `src/packages/define.ts`: internal `definitionFields(source)` reads the `DEFINITION_FIELDS` list (every `PackageDefinitionInput` key but `setup`), skipping undefined values. A `satisfies` clause plus a compile-time `MissingDefinitionField` check fail typecheck if the input type gains a field the list lacks. Not exported from any index (no baseline change; release gate not needed).
    - `toPackageDefinition` is now `definePackage({ ...definitionFields(exported), name, setup })`. `name` is still the checked specifier.
    - Conformance `recordingInstance` is now `definePackage({ ...definitionFields(source), setup: wrapped })`. A manifest instance goes back through `bindManifestInstance`, so its `source` is kept.
    - Amendment, needed for "`packageConformance` reports the narrowed set": `capabilities_cover_usage` now compares recorded usage against the capabilities the loader granted (`inspect().packages[].capabilities` from the second load). Before, it used the declared set, so touching `prism.host.ui` with the capability narrowed out still passed the check. If the load fails, it falls back to the declared set. The unused `Capability` import is gone. Biome's import-order fix in `package-conformance.ts` was an error already present at HEAD.
    - Tests: `src/__tests__/manifest-capabilities-for.test.ts` (`manifest_loaded_package_keeps_capabilities_for`: in code and through `install` + `loadManifest`, both hold `["credentials"]`); `package-conformance.test.ts` gained `conformance_tests_the_narrowed_package` and `conformance_wrapper_keeps_instance_source` (`prism.configSources.greeting === "user"`). All three fail with the old rebuilders, checked by swapping in the HEAD code.
    - Checks: `bun run typecheck` green. Manifest/package/conformance kernel suites 268/0. Every package suite that calls `packageConformance` (store-postgres excluded) 547 pass / 0 fail / 1 skip; nothing first-party broke under the stricter check. host-builder 82/0; docs tests 71/0. `bun test ./src/__tests__` 2473 pass / 2 fail. Both failures come from other uncommitted work in the tree, not this task: `host_libraries_import_only_allowlisted_kernel_names` (modified `packages/hosts/mcp-server/src/serve.ts` imports `SessionNotFoundError`) and the network-free guard (untracked `packages/tools/openapi/src/__tests__/credentials-caller.test.ts` references `globalThis.fetch`).
    - Docs: CHANGELOG Security entry; `docs/testing.md` `capabilities_cover_usage` row (held set); `docs/packages.md` says narrowing applies to manifest-loaded and conformance-tested packages.
    - No retired names, so no sweep.

- [x] Task 3: `packages.instances` returns frozen copies, and another package's config needs a capability
  - Acceptance Criteria:
    - Functional:
      - New capability `packages` (added to `Capability` and `CAPABILITIES`, `src/packages/capabilities.ts:8-33`): "read other packages' resolved config through `packages.instances`".
      - `packages.instances(names)` returns, for each named package, a deep-frozen clone: `definition` (the frozen definition, as today), `optional`, `source`, and `config` only when the caller declares `packages`; without it `config` is `undefined` (no throw, so a caller that only checks a package is loaded keeps working). In the returned config, every `x-prism-secret` field shows its ref, as `inspect()` does.
      - The returned object shares no reference with the loader's entry: mutating it throws (frozen) and cannot change what `inspect()` reports.
      - Scenario (probe `kernel-plumbing/p10.ts`): a package with no capabilities calls `packages.instances(["victim-pkg"])`, reads `config.webhookUrl` (`…/hook?token=abc123`, not marked secret) and sets it to `"tampered"`; `inspect()` then reports `"tampered"`. After the fix the read returns `config: undefined` and nothing can be written.
      - The delegate package (`packages/extensions/delegate/src/runtime.ts:250`) needs no change; Task 1 (b) found no other non-test caller. The loader tests that read another package's `config` (`src/__tests__/package-loader.test.ts:1016-1027`, `:1102`, `:1146`) declare `packages` in their fixtures.
    - Performance: One structured clone per named package per call (callers pass one or two names).
    - Code Quality: The clone and freeze reuse the loader's existing `cloneJson`/`deepFreeze` (Task 18 merges the copies).
    - Security: Cross-package config reads become a declared, reviewable capability; mutation is impossible.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/loader.ts:1079-1123`, `:274-284` (`cloneJson`, `deepFreeze`); `src/packages/capabilities.ts`; `src/agent/inspect.ts:79-110` (secret refs in config)
      - `docs/packages.md:115`, capabilities table
    - Options Considered:
      - Never return `config` — rejected: a policy package that audits other packages' settings is a real use; a declared capability makes it visible in the manifest.
      - Throw without the capability — rejected: the delegate package calls `instances` only as a loaded check and would break.
    - Chosen Approach:
      - Frozen clone always; config behind `packages`.
    - API Notes and Examples:
      ```ts
      definePackage({ name: "@acme/audit", capabilities: ["packages"], setup(prism) { prism.packages.instances(["@acme/x"])[0].config; } });
      ```
    - Files to Create/Edit:
      - `src/packages/capabilities.ts`, `src/packages/loader.ts`, `src/packages/api.ts` (doc comment on `instances`)
      - none in the manifest schema: `src/manifest/schema.ts:37` derives its enum from `CAPABILITIES` (Task 1 (h)); `manifest/schema.json` is regenerated by the build
      - `src/__tests__/package-loader.test.ts` (fixtures at `:1016-1027`, `:1102`, `:1146` declare `packages`)
      - `src/__tests__/package-instances-isolation.test.ts` (created)
      - `src/__tests__/package-api-freeze.test.ts` (`FROZEN_CAPABILITIES` gains `packages`; added during execution)
      - `scripts/compat-baseline/arnilo__prism.txt` (the `Capability` union widens; `bun scripts/release.mjs gate --update-baseline`, diff in the task note)
      - `packages/hosts/host-builder/data/api.json` (regenerate)
      - `docs/packages.md` (capabilities table, `instances` row), `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-S6; probe `kernel-plumbing/p10.ts`
  - Test Cases to Write:
    - `instances_without_capability_hides_config` (probe p10): fails today (config readable).
    - `instances_result_cannot_mutate_loader_state`: fails today (`inspect()` shows `"tampered"`).
    - `instances_with_capability_shows_secret_refs_only`.
    - `delegate_inherit_check_still_works` (delegate suite stays green).
    - Package conformance passes for every first-party package (none declares `packages`).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new capability, `instances` result shape
    - Docs pages to create/edit:
      - `docs/packages.md`: capabilities table and `packages.instances` row
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - `src/packages/capabilities.ts`: `packages` added to `Capability` and `CAPABILITIES` (after `sessions`). The manifest schema derives its enum from `CAPABILITIES`, so no schema edit.
    - `src/packages/loader.ts` `instances`: each result is `Object.freeze({ definition, config, optional, source })`. `config` is `deepFreeze(cloneJson(e.config))` when the caller's held capabilities (after `capabilitiesFor` narrowing) include `packages`, otherwise `undefined`. `source` is a deep-frozen clone too. Every call returns fresh copies. `entry.config` already holds secret refs (the same object `inspect()` lists), so refs show as they do in `inspect()` with no extra redaction step. `PackageInstance.config` was already typed `… | undefined`, so the type is unchanged. `api.ts` doc comment updated.
    - Tests: `src/__tests__/package-instances-isolation.test.ts` covers `instances_without_capability_hides_config`, `instances_result_cannot_mutate_loader_state` (a top-level and a nested write both throw; `inspect()` unchanged; a second call gets a new object) and `instances_with_capability_shows_secret_refs_only` (env set to a live value; only the `env:` ref appears). With the old `config: e.config` swapped back in, the first two fail and the third passes, as expected: refs were already shown before. The four loader fixtures (`pkg-b`, `pkg-c`, `custom-loop-pkg`, `consumer-pkg`) declare `packages`.
    - Added during execution: `src/__tests__/package-api-freeze.test.ts` `FROZEN_CAPABILITIES` pins the union, so it gains `packages`.
    - Baseline diff (`arnilo__prism.txt`, only change from this task): `Capability` gains `| "packages"` after `"sessions"`. Before `--update-baseline` the gate's only compat finding was this line. Other baseline diffs versus HEAD come from earlier uncommitted work. `packages/hosts/host-builder/data/api.json` regenerated; `--check` reports fresh.
    - Checks: `bun run typecheck` green. `bun test ./src/__tests__` 2478 pass / 2 fail. Both failures are the ones already present (host surface `SessionNotFoundError` import, network-free guard `credentials-caller.test.ts`; see the Task 2 note). Delegate suite 104/0 (`delegate_inherit_check_still_works`: `runtime.ts:250` only checks the package is loaded). Every package suite that calls `packageConformance` (store-postgres excluded) 547 pass / 1 skip / 0 fail: no first-party package declares `packages`. Docs tests 71/0. The release gate's kernel budget reds (packedBytes/rootExports/sourceLines) were already red from other uncommitted work; this task adds one union member and no export (→ plan 252's budget rebaseline). Biome: the `organizeImports` findings in `api.ts` and `package-loader.test.ts` are in import blocks this task did not touch.
    - Docs: `docs/packages.md` `instances` row, capabilities table row, `Capability` list; CHANGELOG `[Unreleased]` Security entry.
    - No retired names, so no sweep.

- [x] Task 4: `disable.packages` keeps a package from loading at all
  - Acceptance Criteria:
    - Functional:
      - A package named in `disable.packages` is removed from the input before ordering and the `requires` check (`loader.ts:393`, `:396-435`, Task 1 (c)); a loaded package that `requires.packages` a disabled one fails as if it were missing (fail closed). The disabled package therefore never reaches step 6 (`:1380`): its `setup` does not run, so it registers nothing, claims no slot, provides no service and registers no provider. A name that is neither listed nor skipped still fails with `unknown_disable_id`.
      - A loaded package that `requires.services` a service only the disabled package provides fails the load with `missing_service`, as if the provider were absent (fail closed).
      - `inspect()` lists the package with `status: "disabled"` and `disabled.packages` lists the names (`src/agent/inspect.ts:118-123`). `packages.instances([name])` keeps throwing `package_disabled`.
      - `AgentConfig.disable`'s doc comment (`src/contracts-core/agent.ts:143-148`) and `AgentDisable` name `packages`.
      - Scenario (probe `kernel-plumbing/p10.ts`): with `disable: { packages: ["victim-pkg"] }`, today `setup` runs, `onDispose` does not, `inspect()` shows `loaded` and `slots.store` owned by `victim-pkg`. After the fix `setup` does not run, the store slot falls back to its default, and `inspect()` shows `disabled`.
    - Performance: A disabled package costs nothing at load.
    - Code Quality: `applyDisable` no longer handles `packages`; the filter sits where the order is built.
    - Security: A host that disables a package gets no side effect from it (no process spawned, no slot claimed, no credential read).
  - Approach:
    - Documentation Reviewed:
      - `src/packages/loader.ts:341-435`, `:1323-1442`; `src/agent/inspect.ts:20`, `:58-63`, `:91-142`; `src/contracts-core/agent.ts:142-164`
      - `docs/packages.md:330-337` (`disable`), `docs/agent.md` (`inspect`); Task 1 (c)
    - Options Considered:
      - Run `teardown` after `setup` for a disabled package — rejected: `setup` side effects (spawned processes, services another package already consumed, a slot claim) have happened by then.
    - Chosen Approach:
      - Never set up a disabled package.
    - API Notes and Examples:
      ```ts
      createAgent({ packages: [store(), coding()], disable: { packages: ["@arnilo/prism-extensions/store-sqlite"] } });
      agent.inspect().disabled.packages; // ["@arnilo/prism-extensions/store-sqlite"]
      ```
    - Files to Create/Edit:
      - `src/packages/loader.ts`, `src/agent/inspect.ts`, `src/contracts-core/agent.ts`
      - `src/__tests__/disable-packages.test.ts` (created); existing `disable` tests updated where they asserted the old partial behavior
      - `scripts/compat-baseline/arnilo__prism.txt` (`AgentInspection.disabled.packages`, status union; regenerate, diff in the note)
      - `docs/packages.md` (`disable`), `docs/agent.md` (`inspect`), `packages/hosts/host-builder` `pitfalls.md` (the `disable` line; regenerate the index), `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-4; probe `kernel-plumbing/p10.ts`; REPORT §3.9
  - Test Cases to Write:
    - `disabled_package_setup_never_runs` (probe p10): fails today.
    - `disabled_package_claims_no_slot`: fails today (`slots.store` owned).
    - `service_from_disabled_package_is_missing`.
    - `inspect_reports_disabled_packages`.
    - `unknown_disabled_package_fails_the_load` (existing behavior kept).
    - `requiring_a_disabled_package_fails_closed`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `disable.packages` semantics and `inspect()` shape
    - Docs pages to create/edit:
      - `docs/packages.md`: `disable` lists `packages`; `docs/agent.md`: `inspect()` status and `disabled.packages`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed:
      - `src/packages/loader.ts`: after config merge (steps 2–3), `disable.packages` is validated (`disableIds`) against the listed names (`seen`) — an unlisted name throws `unknown_disable_id` — and the named entries are filtered out before `orderPackages` and the `requires` check. `disabled.packages` is that set from the start, so `packages.instances([name])` still throws `package_disabled`. The `packages` branch of `applyDisable` is deleted. `LoadedPackages.disabledPackages` (status `disabled`) is new; `LoadedPackage.status` is `"loaded" | "skipped" | "disabled"`.
      - Config is still merged and validated for a disabled package (cheap, no package code beyond a pure `capabilitiesFor`), so `inspect()` can show its config and a `packageConfig` entry for it is not `config_unknown_key`. Its `setup` never runs, so it claims no slot, provides no service or provider, and has no `onDispose`.
      - `src/agent/inspect.ts`: status union adds `disabled`; disabled packages are listed after skipped ones; `disabled.packages` lists `AgentConfig.disable.packages`.
      - `src/contracts-core/agent.ts`: `AgentConfig.disable` doc comment names `packages`.
      - Tests: `src/__tests__/disable-packages.test.ts` (six cases; five failed before the change, `unknown_disabled_package_fails_the_load` passed — existing behavior kept). `agent-inspect.test.ts` `disabled` assertion gains `packages: []`. `package-loader.test.ts` `package_instances_rejects_unknown_disabled_self` passes unchanged.
      - Docs: `docs/packages.md` (`disable` paragraph + example, `inspect` status), `docs/agent.md` (`inspect()` row), host-builder `pitfalls.md` (`unknown_disable_id` row; index regenerated with `bun scripts/host-builder-index.mjs`), `CHANGELOG.md` Unreleased/Fixed (behavior-changing).
    - Probe `kernel-plumbing/p10.ts` part 2 now prints `setupRan: false | disposed: false | inspect status: [["victim-pkg","disabled"]] | slot store owner: kernel | tools: [] | disabled keys: tools,skills,commands,hooks,packages`. (Part 1 fails because the snoop has no `packages` capability — Task 3's fix.)
    - Baseline diff (`arnilo__prism.txt`, this task): `AgentInspection.disabled` gains `readonly packages: readonly string[]`; `InspectedPackage.status` gains `"disabled"`. The same `--update-baseline` run also swept rows from other uncommitted work in the tree (e.g. `PackageLoadErrorCode` `config_scope_denied` from Task 3, and rows in the ai/extensions/hosts/knowledge/memory-system/tools baselines) — not Task 4's.
    - Checks: `bun run typecheck` green; affected suites (disable-packages, package-loader, agent-inspect, manifest-load, host-builder-kit, docs, coding disable-tools, context-files package, delegate) 262 pass / 0 fail. `bun test src/__tests__ src/testing` 6170 pass / 5 fail, all unrelated in-flight work: host-surface gate (`mcp-server/src/serve.ts` imports `SessionNotFoundError`), network-free guard, three `tools/browser` tests. Release gate budgets (kernel packedBytes/unpackedBytes/rootExports/sourceLines) red pre-existing → plan 252 rebaseline / this plan's verification.
    - No retired name (sweep not needed). No new dependency.
    - Later tasks: Task 16's `applyDisable` → `packages/disable.ts` extraction now covers tools/skills/commands/hooks only; the `disable.packages` filter stays where the order is built (Task 16 must keep it before `orderPackages`). `removeToolSources` is still used by `teardown`.

- [x] Task 5: Package `host.ui` text is redacted before the host sees it
  - Acceptance Criteria:
    - Functional:
      - In `hostFor(...).ui.request` (`src/packages/loader.ts:565-596`), before `requestHostUi`, the display-text fields of a package's request — `title`, `detail`, `message`, `placeholder`, and each option's `label` — pass through the agent's redactor (the one `packages.redactor(config.redactor)` builds, including secrets the credentials slot resolved at run time).
      - Data the host acts on is not changed: `url`, `command`, `env`, `cwd`, `ref`, `value`, and option `value`. Task 1 (d) confirms the field list.
      - The secret-request path (`askSecret`, `:535-561`) gets the same treatment for its `title`/`detail`.
      - The kernel's own approval confirm (`src/agent-session/session/assemble.ts:230-235`) also redacts the hook-supplied `reason` it puts in `detail`; today only the argument preview is redacted (Task 1 (d)).
      - The redactor is the loader's `redact` (`loader.ts:347`), which already layers run-resolved secrets (`secrets`, pushed at `:558`, `:833`, `:855`).
      - Scenario: a package whose resolved API key is `sk-test-123456` sends `confirm { title: "Use key sk-test-123456?" }`. Today the host shows the key. After the fix the host shows `Use key [REDACTED]?`.
    - Performance: One redactor pass over a few short strings per request.
    - Code Quality: One helper `redactUiText(request, redact)` (internal, `src/host/response.ts`); the loader's package paths and the kernel's own ask confirm (plan 255 Task 10) both call it, so both paths hold the same rule.
    - Security: A secret the agent knows never reaches a host UI from a package prompt.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/loader.ts:530-600`; `src/host/types.ts:3-78` (the "untrusted text" note on `HostUiRequestBase`); `docs/host.md`, `docs/credentials-and-redaction.md`
      - Plan 244 Task 6 Security note (the approval package's detail is not redacted today)
    - Options Considered:
      - Redact every string field — rejected: redacting a `url` or `command` breaks what the host must act on.
      - Leave redaction to hosts — rejected: the kernel holds the secret set; hosts do not.
    - Chosen Approach:
      - Kernel-side redaction of display text only.
    - API Notes and Examples:
      ```ts
      const shown = { ...request, title: redact(request.title), ...(request.detail ? { detail: redact(request.detail) } : {}) };
      ```
    - Files to Create/Edit:
      - `src/packages/loader.ts`, `src/agent-session/session/assemble.ts` (the `reason`)
      - `src/__tests__/host-ui-redaction.test.ts` (created)
      - `docs/host.md` (what the kernel redacts), `docs/credentials-and-redaction.md`, `CHANGELOG.md`
    - References:
      - REPORT §2.2 (approval prompt row; this kernel gap found while drafting plan 244 Task 6); ext-orchestration S1 (plan 244)
  - Test Cases to Write:
    - `package_confirm_title_is_redacted`: fails today.
    - `package_select_labels_redacted_values_kept`.
    - `open_url_is_not_altered`.
    - `run_resolved_secret_is_redacted_in_a_later_prompt`.
    - `kernel_confirm_reason_is_redacted`.
    - The approval package suite (plan 244 Task 6) stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — what a host receives
    - Docs pages to create/edit:
      - `docs/host.md`: redaction of package text
      - `docs/credentials-and-redaction.md`: the list of redacted surfaces
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed:
      - `src/host/response.ts`: new internal `redactUiText(request, redact)` (not on any public subpath; no baseline change). It redacts `title`, `detail`, `message`, `placeholder` and each select option `label` when they are strings, and leaves every other field (`url`, `command`, `env`, `cwd`, `ref`, `value`, option `value`, `level`, `multiple`, `package`, `sessionId`) as is.
      - `src/packages/loader.ts`: `hostFor(...).ui.request` and `askSecret` wrap the kernel-stamped request in `redactUiText(..., redact)` before `requestHostUi`. `redact` is the loader's own (agent redactor + the `secrets` array), so secrets `credentials.resolve` returned or `askSecret` stored earlier in the run are masked in a later prompt.
      - `src/agent-session/session/assemble.ts`: the kernel ask confirm goes through `redactUiText` with `session.runScope?.redactor`, so the hook `reason` in `detail` is redacted (the argument preview was already).
      - Tests: `src/__tests__/host-ui-redaction.test.ts` (7 cases: the five planned plus `input_placeholder_and_notify_message_are_redacted_value_kept` and `secret_request_title_and_detail_are_redacted`). With `redactUiText` stubbed to the identity all 7 fail; with the fix all pass.
      - Docs: `docs/host.md` (ask confirm sentence; "Untrusted text" gains the redaction paragraph), `docs/credentials-and-redaction.md` (Security notes: the `host.ui` surface), `CHANGELOG.md` Unreleased/Security.
    - Finding: the run-scope redactor (`packages.redactor(base)`, `loader.ts` `redactor:`) adds the `secrets` array only when some package declares the `credentials` capability (`resolvesCredentials`). The loader's own `redact` always adds it. So the kernel confirm masks a run-resolved secret only in that case, while package prompts always do. In practice the array is filled only through `credentials` or `askSecret` (`host-ui`), so the one gap is a value stored by `askSecret` when no package declares `credentials`. Not fixed here (Task 16 must not change behavior); recorded in Further Actions.
    - Checks: `bun run typecheck` green; biome clean on the touched files; host-ui-redaction, host-ui, ask-preview, ask-resolution, credentials-slot, package-loader, `packages/extensions/approval`: 127 pass / 0 fail (the approval suite is unchanged and green); docs test 71 pass. `bun test src/__tests__ src/testing` (env -u CLAUDECODE): 6175 pass / 7 fail. Five are the unrelated failures from in-flight work recorded in Task 4's notes. The other two are not this task's: `per_run_cost_growth_is_bounded` (untracked in-flight file) passes on its own, and the governance field-policy microbenchmark (`packages/extensions/governance`, already modified in the tree) also fails on its own.
    - No export moved (no baseline diff), no retired name, no new dependency.
- [x] Task 6: A tool-schema `pattern` cannot block the event loop
  - Acceptance Criteria:
    - Functional:
      - When compiling in tolerant mode (tool `parameters`, including MCP tool schemas; `schema.ts:273`), a `pattern` is compiled only if a linear scan of its source finds none of: a group followed by an unbounded quantifier (`*`, `+`, `{n,}`) whose body contains an unbounded quantifier or an alternation; a backreference (`\1`…`\9`, `\k<…>`); a lookbehind containing a quantifier. A rejected pattern drops only the `pattern` keyword (not the whole subschema, which is what a tolerant compile error does today, `schema.ts:181-197`) and is reported through the existing ignored-keyword note (`noteIgnoredSchemaKeywords`, `loader.ts:719-724`), naming the tool and saying "pattern ignored: may backtrack".
      - Strict mode (package and manifest config schemas, host-authored) is unchanged.
      - Every first-party tool pattern Task 1 (e) lists passes the scan and is still applied.
      - Scenario (probe `kernel-plumbing/p2.ts`): a tool whose schema has `pattern: "^(a+)+$"`, called with 28 `a`s and a `!`. Today validation blocks for 4.4 s (26 characters: 2.3 s). After the fix validation returns within 10 ms and the note names the ignored pattern.
    - Performance: Validation of a tool call is linear in the argument size for every pattern that is applied.
    - Code Quality: One scanner function in `src/packages/schema.ts`, data-driven tests per rejected shape. The coding package's own command-rule scan (plan 233 Task 1) is not merged here; Further Actions may propose one kernel helper.
    - Security: An MCP server cannot stall every session in the process through a schema.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/schema.ts:120-211`, `:244-254`, `:390-393`, `:552-565`; `src/packages/loader.ts:719-724` (ignored-keyword notes)
      - REPORT §3.7; plan 233 Task 1 (nested-quantifier scan in `packages/tools/coding/src/security/command-rules.ts`)
    - Options Considered:
      - Skip `pattern` in tolerant mode entirely — rejected: first-party tools rely on simple patterns (dates, hashes, country codes) for argument checks.
      - Run the regex with a time budget — rejected: a JavaScript regex cannot be interrupted on the main thread, and a worker per tool call is out of proportion.
      - Lower `MAX_PATTERN_INPUT` — rejected: 28 characters already take seconds.
    - Chosen Approach:
      - Apply only patterns whose shape cannot backtrack exponentially; note the rest.
    - API Notes and Examples:
      ```ts
      isLinearPattern("^(a+)+$");             // false → ignored, noted
      isLinearPattern("^-?(?:0|[1-9]\\d*)(?:\\.\\d+)?$"); // true (bounded `?`)
      ```
    - Files to Create/Edit:
      - `src/packages/schema.ts`
      - `src/__tests__/schema-pattern-safety.test.ts` (created; holds the strict-mode case too, so `package-config.test.ts` needed no edit — its `pattern_is_length_bounded` strict case stays green)
      - `docs/tools.md` (tool parameter schema subset), `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-S1; probe `kernel-plumbing/p2.ts`; REPORT §3.7
  - Test Cases to Write:
    - `nested_quantifier_pattern_is_ignored_in_tool_schema` (probe p2): fails today (4.4 s block); asserts under 10 ms and the note.
    - `first_party_tool_patterns_still_apply`: table over Task 1 (e)'s tool-parameter patterns (web controls, work artifact hash, wiki, rehearsal).
    - `backreference_pattern_is_ignored`, `alternation_under_star_is_ignored`.
    - `config_schema_pattern_unchanged`: strict mode still applies the pattern.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — which tool-schema patterns are enforced
    - Docs pages to create/edit:
      - `docs/tools.md`: the parameter-schema subset
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed:
      - `src/packages/schema.ts`: new exported `isLinearPattern(source)` (module export only; `schema.ts` is not on a public subpath, so no baseline change) plus internal `readQuantifier`. One left-to-right scan with a group stack: escapes skip two characters (`\1`…`\9` and `\k<` reject), a character class is one atom, `(?<=`/`(?<!` mark a lookbehind frame. Each frame tracks unbounded quantifier / alternation / any quantifier, propagated to the parent on `)`. Reject when `)` meets `*`, `+` or `{n,}` and the body holds an unbounded quantifier or alternation (direct or nested), or a lookbehind body holds any quantifier. `{n,m}` and `?` are bounded, so `^(?:a+){2,5}$` is applied.
      - `compileObject`: in tolerant mode only, after the existing `new RegExp` check, a non-linear pattern sets `regex = undefined` and adds `pattern ignored: may backtrack (<path>: "<pattern>")` to `mode.skipped`. Only the keyword is dropped; the subschema's `type`, `required` etc. still check. `noteIgnoredSchemaKeywords` already turns `skipped` into the tool's `info` status note (`tool <name>: argument validation ignores part of its parameters schema (...)`). Strict mode is untouched.
      - Tests: `src/__tests__/schema-pattern-safety.test.ts` (27 cases: the probe p2 scenario with the agent status note, the first-party table, 11 rejected shapes, 11 accepted shapes incl. escaped parens, `[(a+)+]`, lookahead, `\0`, the two named ignore cases and `config_schema_pattern_unchanged`). With `isLinearPattern` stubbed to `true`, 14 fail (the probe case blocked ~0.5 s on this machine, `alternation_under_star_is_ignored` likewise); with the fix 27 pass, probe validation well under 10 ms.
      - Docs: `docs/tools.md` (tolerant-mode bullet: which patterns are ignored and why), `CHANGELOG.md` Unreleased/Security (behavior-changing).
    - Findings: the scan is deliberately conservative — it propagates an alternation from a nested group, so `^((a|b)c)+$` is dropped although it cannot backtrack exponentially; a `\u{10}`-style escape inside a lookbehind reads as a bounded quantifier and is dropped. No first-party tool pattern has a group, so none is affected (Task 1 (e) table, all pass).
    - Checks: `bun run typecheck` green; biome clean on the touched files; schema-pattern-safety, tool-argument-validation, package-config: 54 pass / 0 fail; `packages/extensions` mcp 142 pass; `packages/tools` web 208 pass. `bun test src/__tests__ src/testing` (env -u CLAUDECODE): 6199 pass / 10 fail, none from this task: the five Task 4 lists (host-surface gate, network-free guard, three `tools/browser`), `per_run_cost_growth_is_bounded` and the governance field-policy microbenchmark (Task 5 notes), wiki `retired_wiki_names_absent_repo_wide` (passes alone, load), and the two guardrail-packs timing tests (`detectors_scan_linear_time`, `worst_case_input_scans_inside_the_budget`; `detectors.test.ts` passes alone, `linear-time.test.ts` still fails alone on `destructive-commands` rules; guardrail-packs does not use `schema.ts` and has in-flight edits in `src/config.ts`).
    - No export moved on a public subpath (no baseline diff), no retired name, no new dependency.
- [x] Task 7: Skill discovery checks size and type before reading, with fewer filesystem calls
  - Acceptance Criteria:
    - Functional:
      - Both discovery paths (`src/node/contribution-discovery.ts:128-143` `readSkillEntry`, and `loadSkillDirectory` `:185-221`) check `SKILL.md`'s type and size before reading (as executed: on the handle of a non-blocking `open`, so there is no `stat`-then-`open` window in which a FIFO can be swapped in): not a regular file (FIFO, socket, device, directory) → skipped in both paths, as a missing file is (today a directory fails the scan with `EISDIR` and a FIFO blocks); size over the cap → skipped (workspace scan) or `skill_too_large` (`loadSkillDirectory`, as today) without reading. No new error code (`skill_invalid` does not exist; Task 1 (f)).
      - The read itself is bounded to `maxSkillBytes + 1` bytes, so a file that grows between `stat` and read is still capped.
      - The scan root is resolved once per scan (not per entry), and each entry costs at most one `realpath` for the directory and one for the file (today `stat` + four `realpath` + read per entry, `:72-110`, `:128-143`, `:185-221`; Task 1 (f)). Discovery takes an optional fs through `ContainedPathOptions.fs` or one `createContainedPathResolver` (`src/contained-path.ts:289`) per scan, so the test can count calls.
      - Scenario: a workspace `.prism/skills/x/SKILL.md` that is a FIFO. Today agent start blocks on the read. After the fix it is skipped and start completes.
    - Performance: Fewer syscalls per entry; no whole-file read of an oversize file.
    - Code Quality: One `readBoundedRegularFile(path, max)` helper used by both paths (module-private: the file is the public `./node/contribution-discovery` subpath).
    - Security: A repository cannot stall or exhaust agent start with a FIFO or multi-GB skill file.
  - Approach:
    - Documentation Reviewed:
      - `src/node/contribution-discovery.ts:1-221`; `containedIn` (`:13-16`), `readOptionalFile` (`:161-168`); `src/contained-path.ts` (`ContainedPathFs`, `createContainedPathResolver`)
      - Plan 253 (KP-S5 skill description collapse in `src/skill-disclosure.ts`/`src/contribution-parsing.ts`; this task does not touch parsing)
    - Options Considered:
      - Keep reading whole and check after — rejected: that is the defect.
    - Chosen Approach:
      - Open with `O_NONBLOCK`, `fstat` the handle (type and size), then bounded read; resolve the root once.
    - API Notes and Examples:
      ```ts
      const read = await readBoundedRegularFile(path, maxSkillBytes); // { text } | "absent" (missing / not a regular file) | "too_large"
      ```
      (As executed: a three-way result, not `string | undefined`, because `loadSkillDirectory` must tell oversize, which throws `skill_too_large`, from absent, which is skipped.)
    - Files to Create/Edit:
      - `src/node/contribution-discovery.ts`
      - `src/__tests__/node-contribution-discovery.test.ts` (existing; new cases)
      - `CHANGELOG.md`
      - `scripts/compat-baseline/arnilo__prism.txt` (additive: `DiscoveryOptions.fs`), `packages/hosts/host-builder/data/api.json` + `errors.json` (regenerated)
    - References:
      - kernel-plumbing KP-S9, kernel-plumbing KP-C4; REPORT §3.6
  - Test Cases to Write:
    - `fifo_skill_file_is_skipped` (POSIX only; skip counted for the release skip manifest): fails today (hangs; the test bounds it with a timeout).
    - `oversize_skill_is_skipped_without_reading`: a sparse 1 GiB file; memory stays flat.
    - `skill_dir_reader_rejects_oversize_with_skill_too_large`.
    - `directory_named_skill_md_is_skipped`: fails today (`EISDIR` fails the scan).
    - `discovery_realpath_calls_per_entry_at_most_two` (counted through the injected fs).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — FIFO and oversize skill files are skipped without a read
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed:
      - `src/node/contribution-discovery.ts`: new module-private `readBoundedRegularFile(path, maxBytes)` opens with `O_RDONLY | O_NONBLOCK` (`O_NONBLOCK ?? 0` on Windows), `fstat`s the handle, returns `"absent"` for `ENOENT`/`ENOTDIR` or anything but a regular file, `"too_large"` when `size > maxBytes`, else reads in 64 KiB chunks up to `maxBytes + 1` bytes (a file that grew after the `fstat` still reports `"too_large"`). A FIFO with no writer opens at once under `O_NONBLOCK` and is refused on its type.
      - New module-private `scanRoot(root, fs)`: one `createContainedPathResolver({ roots: [root], fs, mustExist: true })` per scan (root realpath'd once); `entry(dir)` costs one `realpath`; `file(realDir, name, within)` costs one `realpath` plus a lexical containment check against `within`. The per-entry `stat(dir).isDirectory()` is gone: a non-directory entry fails the file `realpath` with `ENOTDIR` and is skipped. Containment semantics kept: the workspace scan checks the file against the entry directory (as before), `loadSkillDirectory` against the supplied root (as before).
      - `scanDirectoryEntries` now does root resolve once → per entry `entry` + `file` → `assertPermission` → `readSkillEntry` (bounded read) or `readManifestEntry` (unchanged `readOptionalFile`). `readEntry` and `containedIn` removed (no other callers). `loadSkillDirectory` uses the same `scanRoot` and reader; oversize keeps `skill_too_large` (now without reading), non-regular files are skipped.
      - `DiscoveryOptions.fs?: ContainedPathFs` (public, additive) so the call-count test can inject a counting `lstat`/`realpath`; `LoadSkillDirectoryOptions` unchanged.
      - Tests (`node-contribution-discovery.test.ts`, new describe `bounded skill reads (plan 256 Task 7)`): `fifo_skill_file_is_skipped` (`it.skipIf(win32)`, 5 s bound, both paths), `oversize_skill_is_skipped_without_reading` (sparse 1 GiB; RSS growth < 64 MiB), `skill_dir_reader_rejects_oversize_with_skill_too_large` (sparse 1 GiB), an at-cap / one-over edge case, `directory_named_skill_md_is_skipped` (both paths), `discovery_realpath_calls_per_entry_at_most_two` (4 skills + 1 stray file: `realpath` ≤ 1 + 2 per entry, `lstat` 0). With the reader stubbed back to the old whole-file `readFile` + `byteLength` check, the FIFO (5 s timeout), sparse-oversize and directory cases fail; 25/25 pass with the fix. The call-count test cannot fail on the old code (old code ignores `fs`); by inspection the old per-entry cost was a `stat`, four `realpath`s and a whole read.
      - `CHANGELOG.md` Unreleased/Security entry.
    - Findings:
      - Behaviour change: `assertPermission` now runs only for entries that have a contained `SKILL.md`/`manifest.json`. Before, a denying policy also threw on a directory with no file. Nothing is loaded from such an entry, so this is not a weaker gate.
      - `readManifestEntry` (tool/instructions kinds) still reads `manifest.json` with an unbounded `readOptionalFile`: a FIFO `manifest.json` would still block and a directory still throws `EISDIR`. Out of Task 7's scope (skills); proposed for Further Actions (bound it with the same reader and a manifest cap).
      - The release skip manifest has no per-platform skip row; the `win32` skip of the FIFO test is recorded here only.
      - The file-growth race (`fstat` then grow) is covered by the `maxBytes + 1` read bound but has no deterministic test.
    - Baseline diff (`bun scripts/release.mjs gate --update-baseline`), `scripts/compat-baseline/arnilo__prism.txt`, one row, additive:
      ```
      - ./node/contribution-discovery DiscoveryOptions	interface DiscoveryOptions { readonly kinds: …; readonly maxSkillBytes?: number; readonly permission?: …; readonly roots?: …; readonly trust?: …; readonly workspaceRoot?: string; }
      + ./node/contribution-discovery DiscoveryOptions	interface DiscoveryOptions { readonly fs?: ContainedPathFs; readonly kinds: …; … }
      ```
      No removals. The gate's remaining reds are the kernel size budgets (`packedBytes`, `unpackedBytes`, `rootExports`, `sourceLines`), already red from earlier tasks' in-flight work (handed to the release plan).
    - Host-builder: `bun scripts/host-builder-index.mjs --check` was already stale (`errors.json`, and `api.json` rows from Tasks 4–5); regenerated, which also records `DiscoveryOptions.fs`. `scripts/host-builder-index.test.mjs` 7 pass; `packages/hosts/host-builder/src/__tests__` 82 pass.
    - Checks: `bun run typecheck` green; biome clean on the touched files; discovery callers (`node-contribution-discovery`, `agent-config-shapes`, `agent-reload`, `package-contributions`, `package-skills`, `skill-availability`, context-files `instructions`) 104 pass / 0 fail. `bun test src/__tests__ src/testing` (env -u CLAUDECODE): 6209 pass / 6 fail, all on Task 6's list of known failures (three `tools/browser`, governance field-policy microbenchmark, host-surface gate, network-free guard).
    - No retired name, no new dependency.
- [x] Task 8: `prism add` validates the version first, reports a failed rollback, and re-adds a tarball path
  - Acceptance Criteria:
    - Functional:
      - **KP-11.** `resolveSpec` (`src/manifest/install.ts:245-293`; `VERSION_RANGE` `:42` accepts every range in the table) runs `parseRange` on `options.version` and on a spec's `@range` before anything else; a range the manifest cannot store (`1.x`, `latest`, `>=0.13`, `^1 || ^2`) fails with `install_failed` naming the range, before `bun add`. Today it fails as `manifest_invalid` at `writeManifest` (`:364`), after `bun add`, the hash, the child import and the user review prompt (Task 1 (f)).
      - `install`'s `catch` (`:366-369`; `rollback` `:323-332`) runs `rollback()` in its own `try`; when rollback throws, the original error is rethrown with the rollback error attached as `cause` (and its message suffixed "rollback also failed: …").
      - **KP-12.** For a `file:` tarball (`resolveSpec` `:263`), the package name is read from the tarball's `package/package.json` (as executed: a module-private streaming tar reader over `node:zlib`, gzip or plain tar, the entry bounded to 1 MiB and the scan to 64 MiB uncompressed; neither `tar` nor `Bun.Archive`, so the kernel needs no external binary and still runs under Node) and returned as `name`, so `install` no longer depends on a changed dependency string; re-adding the same path succeeds and records the same entry.
      - Probe `kernel-plumbing/p7.ts` (the range grammar) becomes the table test for KP-11.
    - Performance: KP-11 saves a full `bun add` plus import on a bad range.
    - Code Quality: One validation point for ranges; no second regex beside `VERSION_RANGE` beyond `parseRange`.
    - Security: A bad range no longer imports package code before failing.
  - Approach:
    - Documentation Reviewed:
      - `src/manifest/install.ts:15-60`, `:143-370`; `src/manifest/review-child.ts`; `src/packages/semver.ts:106-133` (`parseRange`); `src/manifest/store.ts:84-96`, `src/manifest/format.ts:127-131` (`writeManifest` validation)
      - Plan 253 Task 11 (the import runs in `review-child.ts`; this task rebases on it)
    - Options Considered:
      - Let `writeManifest` stay the only check — rejected: it runs after code import.
      - Require a name for `file:` tarballs on the command line — rejected: the tarball already names itself.
    - Chosen Approach:
      - Validate first; keep both errors; read the name from the tarball.
    - API Notes and Examples:
      ```bash
      prism add @acme/pkg --version 1.x   # install_failed: version range "1.x" is not supported (use ^, ~, or an exact version)
      ```
    - Files to Create/Edit:
      - `src/manifest/install.ts`
      - `src/__tests__/manifest-install.test.ts` (existing; new cases: KP-11 table, rollback cause, tarball re-add with a fake `bun` executable through `InstallLocation.bun`; `install_failed_redacts_stderr_and_names_missing_bun` at `:242-260` today passes on the rollback error and is updated to assert the `bun add` error with the rollback error as `cause`)
      - `docs/manifest.md` (accepted ranges), `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-11, kernel-plumbing KP-12; probe `kernel-plumbing/p7.ts`
  - Test Cases to Write:
    - `unsupported_range_fails_before_bun_add` (probe p7 table): fails today (`bun add` runs).
    - `rollback_failure_is_attached_as_cause`.
    - `readding_the_same_tarball_path_succeeds`: fails today ("no installed npm root could be identified").
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — earlier failure for bad ranges; error `cause`
    - Docs pages to create/edit:
      - `docs/manifest.md`: version ranges `prism add` accepts
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed:
      - `src/manifest/install.ts`: `VERSION_RANGE` deleted. New `assertRange(range, scope)` runs `parseRange` (the one range grammar) and fails `install_failed` "Version range \"…\" is not supported (use ^, ~, comparators, or an exact version)". `resolveSpec` checks `options.version` right after the spec shape check (so it covers `file:` specs too, which before recorded `options.version` unchecked until `writeManifest`), and a registry spec's `@range` after the `MODULE_SPECIFIER` check. `parseRange` admits only full-version comparators, so dropping the regex loses no argv safety (`bun add` gets an argument array anyway).
      - `install`'s `catch` runs `rollback()` in its own `try`; on a rollback throw, `withRollbackFailure` appends `(rollback also failed: <rollback message, ≤400 chars>)` to the install error and sets the rollback error as its non-enumerable `cause`. Rollback messages come from `bunStep`, so they are already redacted.
      - KP-12: module-private `readTarballName(path, scope)` sniffs the gzip magic, streams through `createGunzip` (or reads plain tar), walks 512-byte ustar headers (ustar `prefix`, pax `x` `path` records, GNU `L` long names; other entries skipped with a byte counter so a large entry is never buffered whole) and returns the `name` of the first regular `<one dir>/package.json` (npm accepts any top directory, not only `package/`). Refusals are `install_failed` "The file: tarball …" (unreadable, not tar, no `package.json`, over 1 MiB, invalid JSON or name, nothing in the first 64 MiB). `resolveSpec` returns that name for a `file:` tarball, so `install` no longer needs a changed dependency string.
      - Tests (`manifest-install.test.ts`): `unsupported_range_fails_before_bun_add` (p7 table plus `>= 1.2.3`, `1.2`, through `--version`, `@range` and a `file:` spec with `version`; a fake bun records every spawn, none happen; six storable ranges reach `bun add`), `rollback_failure_is_attached_as_cause` (fake bun fails `add`, and `install` when `FAIL_INSTALL` is set; exact message and `cause`, and no `cause` when the rollback succeeds), `readding_the_same_tarball_path_succeeds` (real `bun pm pack` of the hello fixture, installed twice, one entry), `tarball_without_a_package_name_fails_without_spawning` (not-tar bytes, an all-zero tar). `install_failed_redacts_stderr_and_names_missing_bun` now asserts the `bun add` error first and the redacted `bun install rollback` error as `cause` (it passed on the rollback error before). With the three fixes stubbed out, these five fail plus `install_rejects_flag_like_and_url_specs_without_spawning` (its `@acme/tools/x@npm:alias` case then leans on the range check); 20/20 pass with them. An ad-hoc probe (scratchpad only) checked the reader on a pax tar, the same gzipped, and a GNU tgz with a 3 MB entry and a 120-char directory before `package.json`: all three return the name.
      - `docs/manifest.md` (install step 1: the ranges accepted and refused; step 2: tarball name; rollback `cause`), `CHANGELOG.md` Unreleased/Fixed (behaviour-changing).
    - Findings:
      - `withRollbackFailure` replaces any `cause` the install error already had. Install errors are `ManifestError`s without a `cause` today, so nothing is lost now.
      - A `file:` tarball whose `package.json` names a different package than an existing entry is still caught by the existing "installed npm root differs" check (the name now comes from the tarball, the dependency key from Bun).
      - A directory `prism add` still leaves its packed tarball when the install fails (already handed to Further Actions by Task 1).
    - Baseline: no export moved (`install`/`InstallOptions` unchanged); no gate run needed. `bun scripts/host-builder-index.mjs --check` fresh (no new error code).
    - Checks: `bun run typecheck` green; biome clean on touched files; `bun test src/__tests__/manifest*` 67 pass, `cli-manifest` + `manifest-install` 30 pass; `bun scripts/retired-names.mjs` 0 hits. No new dependency.
- [x] Task 9: Manifest load hashes once per dependency, hashes installed optional dependencies, and resolves exports in one tested function
  - Acceptance Criteria:
    - Functional:
      - **KP-C3.** Within one `loadManifest`, `hashPackageTree` results are memoized by real dependency directory, so a dependency shared by N roots is hashed once; roots are verified concurrently with a bound of 4 (`src/manifest/integrity.ts:289-300`, `verifyInstalled` `:314-356`, `load.ts:155-188`); imports stay serial in manifest order. A dependency nested under its parent's `node_modules` stays covered by both the parent tree and its own member hash, as today (Task 1 (f)). The closure hash per root is unchanged (same inputs, same order), so stored `integrity` values still verify.
      - **KP-S7.** `optionalDependencies` and optional peers that are installed (resolvable from the package directory) join the closure and its hash; ones that are not installed are skipped as today. Because this changes the hash of packages with installed optional dependencies, `prism verify` reports them as `integrity_mismatch` once; `docs/manifest.md` and the migration note say to run `prism add` again for those packages. Undeclared hoisted packages stay outside the hash, and `docs/manifest.md` says so.
      - **KP-C2.** The package `exports` resolution inside `importDefinition` (`src/manifest/definition.ts:58-155`: wildcards and conditions) moves to `resolvePackageExport(pkgJson, subpath, conditions)` with its own tests; `importDefinition` calls it.
    - Performance: On a fixture of 4 roots sharing a 3.6 MB dependency tree, `loadManifest` takes at most 40% of today's time (review measured 114 ms for one 3.6 MB tree).
    - Code Quality: The memo lives in a per-load context object, not a module global.
    - Security: Code a package can import through an installed optional dependency is now covered by the integrity check.
  - Approach:
    - Documentation Reviewed:
      - `src/manifest/integrity.ts:30-356`; `src/manifest/load.ts:113-190`; `src/manifest/definition.ts:58-155` (exports `:94-137`); `src/__tests__/module-specifier.test.ts:186-219` (today's exports cases)
      - `docs/manifest.md` (integrity), Task 1 (f)
    - Options Considered:
      - A persistent stat-keyed cache across loads — rejected for this task: a stale-cache bug would silently pass tampered code; Further Actions may revisit with a measurement.
      - Leave optional dependencies out and only document — rejected: an installed optional dependency is importable code the user never reviewed.
    - Chosen Approach:
      - Memoize within a load, hash concurrently, include installed optionals, extract the resolver.
    - API Notes and Examples:
      ```ts
      const context = createClosureHashContext(); // memo by package directory + tree bounds; concurrency 4
      await Promise.all(roots.map((root) => hashPackageClosure(dir, root, scope, { context })));
      ```
    - Files to Create/Edit:
      - `src/manifest/integrity.ts`, `src/manifest/load.ts`, `src/manifest/definition.ts`, `src/manifest/exports-resolve.ts` (created)
      - `src/manifest/maintain.ts` (`verify` shares one context), `src/manifest/index.ts` (exports)
      - `src/__tests__/manifest-integrity.test.ts` (existing; new cases), `src/__tests__/manifest-exports-resolve.test.ts` (created), `src/__tests__/manifest-load-timing.test.ts` (created; `SERIAL_ROOT_FILES` in `scripts/run-all-tests.mjs`), `src/__tests__/public-export-contract.test.ts` (frozen manifest list)
      - `scripts/compat-baseline/arnilo__prism.txt`, `scripts/limits-inventory.json` + `docs/limits.md`, `packages/hosts/host-builder/data/api.json`
      - `docs/manifest.md`, `docs/migration.md` (one line under the next unreleased section), `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-C3, kernel-plumbing KP-S7, kernel-plumbing KP-C2
  - Test Cases to Write:
    - `shared_dependency_is_hashed_once_per_load` (counted through the context's `treesHashed`; there is no fs seam in `integrity.ts`).
    - `closure_hash_unchanged_for_packages_without_optionals`: a stored integrity from before verifies.
    - `installed_optional_dependency_is_hashed`: tampering with it fails verify. Fails today.
    - `manifest_load_time_with_shared_tree` (the performance bound, in the timing stage).
    - `resolve_package_export_conditions_and_wildcards`: table moved from the inline code's cases.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — closure hash covers installed optional dependencies
    - Docs pages to create/edit:
      - `docs/manifest.md`: what the integrity hash covers
      - `docs/migration.md`: re-add packages with installed optional dependencies
      - `CHANGELOG.md`: `## [Unreleased]`, Security and Performance
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed:
      - `src/manifest/integrity.ts`: new `ClosureHashContext` / `createClosureHashContext({ concurrency? })` (memo of tree-hash promises keyed by `[dir, maxTreeFiles, maxTreeBytes]`, a `treesHashed` counter, `concurrency` default `DEFAULT_CLOSURE_HASH_CONCURRENCY` = 4) and `HashPackageClosureOptions.context`. `hashPackageClosure` looks each tree up in the memo before hashing; without a context it behaves as before. Trees inside one closure still hash serially (closures run concurrently). Module-private-to-the-manifest `settleBounded(items, limit, task)` (order-preserving, settles per item). KP-S7: `optionalDependencies` and optional peers join the BFS after the required set; a `package_missing` from `resolveDependencyDir` skips only those; a symlinked optional is still refused. A name in both sets counts as required.
      - `src/manifest/load.ts`: one context per `loadManifest`; enabled entries are verified through `settleBounded` (bound 4), then the serial loop handles each entry's outcome in manifest order (optional `package_missing` → stub, other error → throw, else import). Error order is unchanged; a later entry is now verified even when an earlier import fails (extra work, no behaviour change).
      - `src/manifest/maintain.ts`: `verify` passes one context, so `prism verify` hashes a shared tree once (its loop stays serial).
      - KP-C2: `src/manifest/exports-resolve.ts` `resolvePackageExport(pkgJson, subpath, conditions = DEFINITION_CONDITIONS)` holds the exact-key / longest-prefix wildcard / condition / array / `null` logic moved out of `importDefinition`, which keeps the "no root package export" and "resolved module is an exports target" checks. Both new functions are exported from `@arnilo/prism/manifest`.
      - Tests: `manifest-integrity.test.ts` gains `shared_dependency_is_hashed_once_per_load` (4 roots + shared + leaf → `treesHashed` 6, hashes equal the context-free ones, a fresh context re-reads), `closure_hash_unchanged_for_packages_without_optionals` (hash pinned by running the same fixture against the pre-change code; covers required + non-optional peer + uninstalled optional peer and optional dependency + nested `node_modules` + an undeclared hoisted package), `installed_optional_dependency_is_hashed` (tampering an installed optional dependency or optional peer fails; a hoisted undeclared package does not), `symlinked_optional_dependency_refused`. `manifest-exports-resolve.test.ts` holds the resolver table (16 rows plus a custom-conditions row). `manifest-load-timing.test.ts` (serial timing stage) builds 4 roots over a 3.6 MB tree (120 × 30 KB) and compares best-of-5 `loadManifest` against 4 serial context-free closure hashes: measured 8.1 ms vs 27.9 ms (0.29, bound 0.40).
      - Docs: `docs/manifest.md` § Integrity (what the hash covers, hoisted packages outside, the one-time mismatch, the per-load memo and concurrency); `docs/migration.md` new "0.15.x → next release (unreleased)" section with the re-add line (no such section existed); `CHANGELOG.md` Unreleased/Security (behaviour-changing) and Performance.
    - Findings:
      - A memoized tree failure (symlink, size bound) carries the first root's name in its inner message; `verifyInstalled` still prefixes the entry being verified, so the error names both. Accepted.
      - Prerequisite fix: `module-specifier.test.ts` `registry_subpath_passes_only_root_and_range_to_bun_add` still installed `@latest`, which Task 8 made an unsupported range; it now uses `@^1.0.0`. Task 8's checks did not include `module-specifier.test.ts`.
      - `scripts/host-builder-evals/criteria.lock.json` is out of date (`indexes` from this task's `api.json` change; `skill` was already off before it). It is re-registered only at release.
      - The limits inventory still reports five unlisted constants from earlier uncommitted work (`keyring` `DEFAULT_SHARED_NAMES`, `contribution-parsing` `MAX_SKILL_NAME_LENGTH`, `install.ts` `MAX_TARBALL_MANIFEST` / `MAX_TARBALL_SCAN` / `REVIEW_TIMEOUT_MS`), handed to Task 18 / the release plan. This task's `DEFAULT_CLOSURE_HASH_CONCURRENCY` row was added by hand (policy, 4); `--emit-docs` changed only that row and the counts.
    - Baseline diff (`bun scripts/release.mjs gate --update-baseline`, `arnilo__prism.txt`, additive, no removals):
      ```
      + ./manifest ClosureHashContext  interface ClosureHashContext { readonly concurrency: number; readonly treesHashed: number; }
      ~ ./manifest HashPackageClosureOptions  gains readonly context?: ClosureHashContext
      + ./manifest createClosureHashContext  function createClosureHashContext(options?: { readonly concurrency?: number; }): ClosureHashContext
      + ./manifest resolvePackageExport  function resolvePackageExport(pkgJson, subpath, conditions?): string[]
      ```
      The gate's remaining reds are the kernel size budgets (this task adds one file: `fileCount` +1), already red from earlier tasks and handed to the release plan.
    - Checks: `bun run typecheck` green; biome clean on touched files; `bun test ./src/__tests__ ./src/testing` 2553 pass / 3 fail before the frozen-list fix (the two known failures from earlier task notes, plus `manifest_surface_is_frozen`, fixed: `public-export-contract.test.ts` 40 pass); manifest + module-specifier + cli-manifest suites 95 pass; `scripts/run-all-tests.test.mjs` 20 pass; `host-builder-index` fresh after regeneration; `bun examples/manifest.ts` prints `"tampered":"integrity_mismatch"`. No new dependency, no retired name.

- [x] Task 10: `prism relay mcp` exits when the broker goes away
  - Acceptance Criteria:
    - Functional:
      - On socket `close`, `relayMcp` (`src/cli-relay.ts:101-132`; `pipeStdin` `:134-137`) stops reading stdin (destroys `runtime.stdin`, and ends the `pipeStdin` loop), so the process exits: 0 when the client closed stdin and the broker then ended, 2 otherwise (amended in execution: a broker hang-up reads as `end` on a Unix socket, so `ended` alone cannot tell it from a clean finish). `src/cli.ts` sets `process.exitCode` as today; no `process.exit` is needed once stdin is released, and a test proves the process exits.
      - Scenario (probe `kernel-plumbing/p8.ts`): the broker closes the socket; 4 s later the relay is still running with stdin open. After the fix it exits within 100 ms with code 2.
    - Performance: n/a.
    - Code Quality: The stdin loop is cancellable through one `AbortController`.
    - Security: The vendor no longer talks to an MCP server that will never answer.
  - Approach:
    - Documentation Reviewed:
      - `src/cli-relay.ts:95-140`; `src/cli.ts:1-11`; `docs/drivers.md` (relay)
    - Options Considered:
      - `process.exit(code)` on close — rejected: it skips pending stdout writes; releasing stdin lets the process end naturally.
    - Chosen Approach:
      - Release stdin on socket close.
    - API Notes and Examples:
      ```ts
      socket.on("close", () => { stopStdin(); resolve(ended ? 0 : 2); });
      ```
    - Files to Create/Edit:
      - `src/cli-relay.ts`
      - `src/__tests__/cli-relay.test.ts` (created; spawns `bun src/cli.ts relay mcp` against a test broker; the in-process relay cases stay in `src/driver-kit/__tests__/relay.test.ts`)
      - `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-5; probe `kernel-plumbing/p8.ts`
  - Test Cases to Write:
    - `relay_exits_when_broker_closes` (probe p8): fails today (still running after 4 s).
    - `relay_exits_zero_after_clean_end`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — relay exit behavior
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
      - `docs/drivers.md` (relay paragraph): the relay's exit codes (added in execution)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed:
      - `src/cli-relay.ts`: `relayMcp` owns one `AbortController`; socket `close` aborts it. `pipeStdin(stdin, socket, signal)` reads through the iterator, racing each `next()` against the abort. On abort it calls `stdin.destroy()` when present (a `Readable`), else `iterator.return()`; on a natural end it calls `socket.end()` and resolves `true`. `close` resolves `ended && stdinFinished ? 0 : 2`. `RelayRuntime.stdin` gains an optional `destroy?(): unknown` (`process.stdin` satisfies it). `RelayRuntime` is not a package export (the bin module only), so there is no baseline diff.
      - `src/__tests__/cli-relay.test.ts` (new) spawns `bun src/cli.ts relay mcp` against a test broker: `relay_exits_when_broker_closes` (the broker destroys the socket on the first bytes and stdin stays open; the relay exits 2, measured about 30 ms after the close; the assertion bound is 1,000 ms for load jitter) and `relay_exits_zero_after_clean_end` (a half-open broker answers after the relay ends its side, then ends; exit 0 with the answer on stdout). Against the pre-fix `cli-relay.ts`, both still run after 4 s.
      - `CHANGELOG.md` Unreleased/Fixed (behavior-changing); `docs/drivers.md` relay paragraph documents exit 0/2.
    - Findings:
      - `iterator.return()` on a `Readable`'s async iterator waits for the pending `next()`, so it cannot release stdin while the vendor is idle; `destroy()` is needed. (Checked in Bun 1.4.5.)
      - On a Unix socket, `socket.destroy()` on the broker side reaches the relay as `end` and then `close`, so the old `ended ? 0 : 2` returned 0 for a broker that went away. The clean-exit rule now also requires that stdin finished first; this matches the function's doc ("the client closes stdin and the broker has answered every request"). The in-process relay tests (`relay.test.ts`, `broker.test.ts`) and the driver-process suite were unaffected.
      - The `error` handler still writes "the broker is unreachable" once per socket error (KP-5 note in Task 1); it was not changed here.
    - Checks: `cli-relay.test.ts` passed 5 runs in a row together with `relay.test.ts`, `cli-bin.test.ts` and `broker.test.ts` (23 pass); `src/driver-kit` + `public-export-contract.test.ts` 117 pass; `packages/hosts` driver-process 139 pass; `bun run typecheck` green; biome clean on the touched files. No new dependency, no export moved, no retired name.

- [x] Task 11: The JSON-RPC peer never blocks reads on a request, and an oversize line is reported, not fatal
  - Acceptance Criteria:
    - Functional:
      - **KP-10.** In `createJsonRpcPeer` (`src/driver-kit/process/json-rpc.ts:113-124`, as plan 247 Task 9 left it; the option doc at `:26` promises what the code does not), a server-to-client request is always handled off the read loop (`void handle(message)`), for every `maxConcurrentRequests` including the default 1; a request beyond the limit gets the `-32000 too many concurrent requests` error as today. Notifications keep plan 247's awaited backpressure. The option doc now matches the behavior.
      - Scenario: an `onRequest` that awaits `peer.request()` back to the vendor (or a slow approval) with the default concurrency. Today the read loop awaits it, so the vendor's reply is never read (deadlock). After the fix the reply is read and the request completes.
      - **KP-2.** `readJsonl` gains `oversize: "fail" | "skip"` (default `"fail"`, today's behavior). With `"skip"`, a line over `maxLineBytes` is consumed to its newline without being kept (the size is checked before concatenation; today `jsonl.ts:54` builds the line first) and yielded as `{ kind: "invalid", raw: "<line over N bytes>" }`. The JSON-RPC peer and both process-driver transports use `"skip"`; the broker body reader (`broker.ts:179`) keeps `"fail"`. The shipped driver already runs the peer at concurrency 8 (`transports/json-rpc.ts:92-95`), so KP-10 affects kit users at the default.
      - `ProcessDriverConfig.maxLineBytes` (default 1 MiB, 1024 to 64 MiB, enforced by the driver's config schema) is passed to the `jsonl-stream` transport (`packages/hosts/driver-process/src/transports/jsonl-stream.ts:9`) and to the JSON-RPC peer (`transports/json-rpc.ts`).
      - Scenario: a vendor writes one 2 MiB line (a base64 screenshot) between two normal lines. Today `jsonl_line_too_long` fails the run. After the fix the run continues, the line is counted as invalid capture, and the next line is processed.
    - Performance: An oversize line is never held in memory past `maxLineBytes`.
    - Code Quality: The skip mode lives in `readJsonl`, used by every caller that opts in.
    - Security: A vendor cannot kill a run or exhaust memory with one long line; a request handler cannot freeze the transport.
  - Approach:
    - Documentation Reviewed:
      - `src/driver-kit/process/json-rpc.ts:1-140`; `src/driver-kit/process/jsonl.ts:1-90`; `packages/hosts/driver-process/src/transports/json-rpc.ts:1-120`, `jsonl-stream.ts`; `packages/hosts/driver-process/src/adapter.ts:20-26`
      - `docs/drivers.md` (process transports); plan 247 Task 9
    - Options Considered:
      - Raise the line limit — rejected: any fixed limit has the same failure.
      - Keep awaiting requests at concurrency 1 and document it — rejected: the option doc promises the opposite, and a kit user writing an approval round-trip deadlocks.
    - Chosen Approach:
      - Requests off the loop; oversize as an invalid item; a config field for the limit.
    - API Notes and Examples:
      ```ts
      processDriver(adapter)({ binary: "vendor", maxLineBytes: 8 * 1024 * 1024 });
      ```
    - Files to Create/Edit:
      - `src/driver-kit/process/json-rpc.ts`, `src/driver-kit/process/jsonl.ts`
      - `packages/hosts/driver-process/src/adapter.ts` (config field), `transports/types.ts` (the default and ceiling constants, not exported), `transports/json-rpc.ts`, `transports/jsonl-stream.ts`, `driver.ts` (pass-through and the config schema's `minimum`/`maximum`)
      - `src/__tests__/driver-primitives.test.ts` (existing; new cases), `packages/hosts/driver-process/src/__tests__/line-limit.test.ts` (created), `jsonl-stream.test.ts` (`oversized_jsonl_line_fails_and_cleans_up` removed: it pinned the old behavior)
      - `scripts/limits-inventory.json` (two rows), `docs/limits.md` (regenerated)
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-hosts.txt` (additive; regenerate, diff in the note)
      - `packages/hosts/host-builder/data/api.json` (regenerate)
      - `docs/drivers.md`, `packages/hosts/driver-process/README.md` (configuration table), `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`
    - References:
      - kernel-plumbing KP-10, kernel-plumbing KP-2; plan 247 Task 9 (KP-1)
  - Test Cases to Write:
    - `request_handler_that_calls_back_does_not_deadlock`: fails today (times out).
    - `oversize_line_is_reported_and_reading_continues`: fails today (run fails).
    - `max_line_bytes_config_is_honored`.
    - `default_read_jsonl_still_fails_on_oversize` (other callers unchanged).
    - Driver conformance (`src/testing/driver-conformance.ts`) and the driver-process suite pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — peer request handling, a `readJsonl` option, a driver config field
    - Docs pages to create/edit:
      - `docs/drivers.md`: request handling, line limits
      - `packages/hosts/driver-process/README.md`: `maxLineBytes`
      - `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed:
      - `src/driver-kit/process/json-rpc.ts`: every server request goes `void handle(message)` with the `active >= concurrency` guard (the `concurrency > 1` condition is gone); notifications are still awaited. The peer reads with `oversize: "skip"`, so an oversize line reaches `onInvalid` and the peer keeps reading. Option docs for `onRequest`, `maxConcurrentRequests` and `maxLineBytes` now say this.
      - `src/driver-kit/process/jsonl.ts`: `ReadJsonlOptions.oversize?: "fail" | "skip"` (default `"fail"`). The size check now runs before the line is concatenated in both modes. Skip mode resets `pending`, sets a `skipping` flag that discards chunk text up to the next newline, and yields `{ kind: "invalid", raw: "<line over N bytes>" }`; an oversize unterminated tail also yields it. Oversize items count against `maxLines`.
      - driver-process: `ProcessDriverConfig.maxLineBytes`; config schema `{ type: "integer", minimum: 1024, maximum: 67108864, default: 1048576 }`; `jsonlStream(child, redact, maxLineBytes)` and the JSON-RPC transport pass it on with `oversize: "skip"`. The two constants live in `transports/types.ts`: putting them in `adapter.ts` leaked them as type-only exports through `export type *`.
      - Tests: `driver-primitives.test.ts` gained `request_handler_that_calls_back_does_not_deadlock`, `request_past_the_limit_gets_too_many_concurrent_requests`, `peer_reports_an_oversize_line_and_keeps_reading`, `default_read_jsonl_still_fails_on_oversize`, `skip_mode_discards_an_oversize_line_across_chunks`, `skip_mode_counts_oversize_lines_against_max_lines`. The first two fail against the old read loop (deadlock after 1 s; the second times out). `line-limit.test.ts`: `oversize_line_is_reported_and_reading_continues` (2 MiB line between two notices, jsonl-stream), `max_line_bytes_config_is_honored` (2048), `max_line_bytes_above_the_ceiling_is_rejected`, `json_rpc_oversize_line_is_reported_and_reading_continues`.
      - Docs: `docs/drivers.md` (readJsonl skip mode, peer request handling), driver-process README (config row, transport paragraph), `CHANGELOG.md` Fixed (behavior-changing), `packages/hosts/CHANGELOG.md`; `limits-inventory.json` rows `DEFAULT_MAX_LINE_BYTES` (ceiling, `processDriver(adapter)({ maxLineBytes })`) and `MAX_LINE_BYTES_CEILING` (format: driver config keys other than `binary`/`args`/`cwd` can come from a project manifest, so the ceiling stays); `docs/limits.md` regenerated (it also picked up rows other in-flight tasks had already added to the inventory).
    - Baseline diff (additive, `gate --update-baseline`): `@arnilo/prism ./driver-kit#ReadJsonlOptions` gains `readonly oversize?: "fail" | "skip"`; `@arnilo/prism-hosts ./driver-process#ProcessDriverConfig` gains `readonly maxLineBytes?: number`. No removals. The regenerate also wrote rows other uncommitted tasks had changed (for example `DriverErrorCode` gaining `overlay_conflict`), which are not from this task. `host-builder/data/api.json` regenerated (`--check` fresh).
    - Findings:
      - At the default concurrency 1, a vendor that sends a second request while the first is in flight now gets `-32000` right away; before, the second request waited in the stream behind the first. Kit users who expect overlapping requests set `maxConcurrentRequests`. The shipped driver already uses 8.
      - The driver-process JSON-RPC `onRequest` ask is still unbounded (Task 1 hand-off; Task 12 owns approval bounds).
    - Checks: `driver-primitives.test.ts` 20 pass; `src/driver-kit` + `src/testing` + vendor-neutral + host-builder-kit 135 pass; driver-process 142 pass; `examples/adapters/conformance.ts` all legs pass or skip as before; `bun run typecheck` green; biome clean; `host-builder-index --check` fresh. Not from this task (other uncommitted work in the tree): `release.mjs gate` kernel budget reds (sourceLines +1000, rootExports +78, packed/unpacked bytes, fileCount), and 3 `limits-inventory.test.mjs` failures for unlisted `DEFAULT_SHARED_NAMES`, `MAX_SKILL_NAME_LENGTH`, `MAX_TARBALL_MANIFEST`, `MAX_TARBALL_SCAN`, `REVIEW_TIMEOUT_MS`.

- [x] Task 12: A signed-out profile stays signed out, and an approval waits on its own bound
  - Acceptance Criteria:
    - Functional:
      - **KP-6.** In `createPolicyGuard` (`src/driver-kit/guard.ts:78`), `noteLimit(profile, { code: "auth" })` (`:164-170`) persists `auth: { signedIn: false, checkedAt }` through `options.profiles` (the profile store `acquire` reads at `:117`) via a new profiles method `markSignedOut(name)` (temp file + rename; the profiles API has no public write today, `src/driver-kit/profiles.ts:52-65`, `:131-134`), not only the in-memory `seen` map. The next `acquire` runs the status command (`checkAuth`, `:102-112`) and, if still signed out, fails with `auth_required` and the login hint.
      - Scenario: a vendor token expires; the run fails with an `auth` limit. Today every later run acquires, spawns the vendor and fails `vendor_limit`. After the fix the next acquire fails `auth_required` before spawning.
      - **KP-13.** The hook relay (`withTimeout` `src/driver-kit/broker.ts:98-111`, `dispatch` `:113-126`, `answerHook` `:132`) uses two bounds on `CallbackBrokerOptions` (`:43-55`): `timeoutMs` (transport: decode, observe, stop, encode; required in the kit, 5,000 in driver-process) and `decisionTimeoutMs` for `run.ask` (default 600,000), which also covers the time the ask waits in the turn queue (`driver.ts:158`). The process driver's adapter field `hooks.decisionTimeoutMs` sets it (`packages/hosts/driver-process/src/adapter.ts:116`, validated `:190-200`; `driver.ts:175`). A decision that exceeds its bound answers the fail-closed response, as today.
      - Scenario: an adapter with no `hooks.timeoutMs` and a host UI that answers an approval after 8 s. Today the hook answers fail-closed at 5 s and the later decision is dropped. After the fix the 8 s answer is used.
    - Performance: n/a.
    - Code Quality: The profile write goes through the existing `profiles` interface; no second store.
    - Security: An expired sign-in is surfaced as `auth_required` instead of a loop of failing vendor spawns. A decision still fails closed at its bound.
  - Approach:
    - Documentation Reviewed:
      - `src/driver-kit/guard.ts:75-175`; `src/driver-kit/profiles.ts:52-192` (no public write; Task 1 (g)); `src/driver-kit/broker.ts:43-140`; `packages/hosts/driver-process/src/adapter.ts:110-200`, `driver.ts:160-180`
      - `docs/drivers.md` (profiles, hook relay), `docs/agent-adapters.md`
    - Options Considered:
      - **KP-13:** raise the single timeout — rejected: transport failures (a dead socket) would then take minutes to fail closed.
    - Chosen Approach:
      - Persist the signed-out state; separate transport and decision bounds.
    - API Notes and Examples:
      ```ts
      hooks: { codec, failClosed: { exitCode: 2, stdout: "" }, timeoutMs: 5_000, decisionTimeoutMs: 300_000 }
      ```
    - Files to Create/Edit:
      - `src/driver-kit/guard.ts`, `src/driver-kit/broker.ts`, `src/driver-kit/profiles.ts` (`markSignedOut`)
      - `packages/hosts/driver-process/src/adapter.ts`, `driver.ts`
      - `src/driver-kit/relay-protocol.ts` (descriptor `timeoutMs` doc: the relay's whole wait)
      - `src/driver-kit/__tests__/auth.test.ts`, `broker.test.ts` (existing; new cases: the guard and broker helpers live there, not in `driver-kit.test.ts`), `packages/hosts/driver-process/src/__tests__/hook-timeouts.test.ts` (created)
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-hosts.txt` (additive; regenerate)
      - `scripts/limits-inventory.json` (`DEFAULT_DECISION_TIMEOUT_MS` row), `docs/limits.md` (regenerated), `packages/hosts/host-builder/data/api.json` (regenerated)
      - `docs/drivers.md`, `docs/agent-adapters.md`, `packages/hosts/driver-process/README.md`, `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`
    - References:
      - kernel-plumbing KP-6, kernel-plumbing KP-13
  - Test Cases to Write:
    - `auth_limit_persists_signed_out`: fails today (next acquire spawns).
    - `slow_approval_within_decision_bound_is_used`: fails today (5 s fail-closed).
    - `decision_past_its_bound_fails_closed`.
    - `transport_timeout_still_five_seconds`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new adapter field; persisted sign-in state
    - Docs pages to create/edit:
      - `docs/drivers.md`, `docs/agent-adapters.md`: the two bounds, sign-in state
      - `packages/hosts/driver-process/README.md`
      - `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed:
      - `src/driver-kit/profiles.ts`: `Profiles.markSignedOut(name)` writes `auth: { signedIn: false, method?, checkedAt }` without running the status command (keeps the last `method`; `auth_required` when the profile is missing). The internal `write` is now temp file (`profile.json.<random>.tmp`, through `safeJoin`) + `rename`, removing the temp file if the rename fails, so every record write is atomic, not only the sign-out. `ProfileFs` gains `rename`.
      - `src/driver-kit/guard.ts`: `noteLimit` with `code: "auth"` keeps its sync signature and return value; it adds the profile to an in-memory `signedOut` set and starts `profiles.markSignedOut` (errors swallowed). `acquire` awaits that profile's pending write before `profiles.read`, and `checkAuth` runs the status command when the record is not signed in **or** the profile is in `signedOut` (covers a failed write). A successful acquire clears the set entry.
      - `src/driver-kit/broker.ts`: `CallbackBrokerOptions.decisionTimeoutMs` (default `DEFAULT_DECISION_TIMEOUT_MS` = 600,000). `withTimeout(work, ms)` now wraps each dispatch branch: `run.end()` and `run.observe()` under `timeoutMs`, `run.ask()` under `decisionTimeoutMs`. Decode and encode are synchronous codec calls inside the same try, so a throw still fails closed. The process driver's `ask` is `turn.enqueue(() => run.ask(...))`, so the queue wait is inside the decision bound with no extra code. `createCallbackBroker` rejects a non-positive or non-finite `timeoutMs` / `decisionTimeoutMs` (`driver_definition_invalid`). `relay.json`'s `timeoutMs` = `max(timeoutMs, decisionTimeoutMs) + timeoutMs`, because the relay (`src/cli-relay.ts:74`) waits only that long: with the old value (5 s) the relay would have printed fail-closed before any slow decision arrived.
      - driver-process: `AgentAdapter.hooks.decisionTimeoutMs` (validated positive finite in `assertAdapter`, `bad("hooks")`), passed to the broker only when set.
      - Tests: `auth.test.ts` `auth_limit_persists_signed_out` (fails today: the same guard's next acquire skipped status and succeeded; also checks a second guard, the persisted record keeps `method`, no `.tmp` left, recovery after sign-in), `mark_signed_out_needs_the_profile`; `broker.test.ts` `decision_and_transport_bounds_are_separate` (300 ms ask used under a 100 ms transport bound; stuck observer fails closed fast; descriptor 2,100), `broker_rejects_non_positive_bounds`; `hook-timeouts.test.ts` `slow_approval_within_decision_bound_is_used` (fails today: 100 ms transport bound fail-closes the 400 ms approval), `decision_past_its_bound_fails_closed`, `transport_timeout_still_five_seconds` (defaults: answer used, descriptor 605,000), `invalid_decision_timeout_is_rejected`. The tests use short bounds (100 ms / 400 ms) instead of the plan's 5 s / 8 s scenario, to keep the suite fast; the mechanism is the same.
      - Docs: `docs/drivers.md` (profiles methods + atomic writes, `noteLimit` auth persistence, the two broker bounds and the relay wait), `docs/agent-adapters.md` (hooks row, bounds paragraph), driver-process README, `CHANGELOG.md` Fixed (behavior-changing: `ProfileFs.rename` required, transport bound narrowed), `packages/hosts/CHANGELOG.md`; `limits-inventory.json` row `DEFAULT_DECISION_TIMEOUT_MS` (policy, `createCallbackBroker(run, { decisionTimeoutMs })`), `docs/limits.md` regenerated (counts only).
    - Baseline diff (additive, `gate --update-baseline`): `@arnilo/prism ./driver-kit#CallbackBrokerOptions` gains `readonly decisionTimeoutMs?: number`; `#Profiles` gains `markSignedOut(name: string): Promise<ProfileRecord>`; `#ProfileFs` gains `"rename"` in its `Pick`. `@arnilo/prism-hosts ./driver-process#AgentAdapter` `hooks` gains `readonly decisionTimeoutMs?: number`. No removals. `host-builder/data/api.json` regenerated (`--check` fresh).
    - Findings:
      - A custom `Profiles` implementation or injected `ProfileFs` must now provide `markSignedOut` / `rename` (typecheck catches both; no in-tree implementation other than `createProfiles`).
      - The vendor's own hook timeout (e.g. a CLI's per-hook timeout setting) must be at least `decisionTimeoutMs + timeoutMs`, or the vendor kills the relay first. Adapters configure that in `configure()`; the shipped reference adapters were not changed here. → Further Actions.
      - The driver-process JSON-RPC `onRequest` ask (`transports/json-rpc.ts:121`, Task 11 hand-off) is still unbounded: it is not a relay callback, so `decisionTimeoutMs` does not cover it. → Further Actions.
      - The `DEFAULT_HOOK_TIMEOUT_MS` limits row says `processDriver({ timeoutMs })`; the real setting is `AgentAdapter.hooks.timeoutMs`. Left as is (Task 18 cleanup).
    - Checks: `src/driver-kit` + `src/testing` + `driver-primitives.test.ts` 121 pass; driver-process 146 pass; `cli-relay.test.ts` + host-builder 84 pass; `driver-kit-vendor-neutral` + `host-builder-kit` 18 pass; `examples/adapters/conformance.ts` all legs pass or skip as before; `bun run typecheck` green; biome clean on the touched files. Not from this task (other uncommitted work): `release.mjs gate` kernel budget reds (same rows as Task 11), `limits-inventory.test.mjs` 4 fails from 5 unlisted constants (`DEFAULT_SHARED_NAMES`, `MAX_SKILL_NAME_LENGTH`, `MAX_TARBALL_MANIFEST`, `MAX_TARBALL_SCAN`, `REVIEW_TIMEOUT_MS`), biome import order in `materialize.test.ts`.

- [x] Task 13: Materialized skills keep their bytes and exec bit; exclude blocks survive concurrent writers
  - Acceptance Criteria:
    - Functional:
      - **KP-7.** `copyTree` (`src/driver-kit/materialize.ts:166-178`; `RunDirectory` `:17-25`) reads each file as bytes and writes bytes; a file whose owner exec bit is set is written `0700`, others `0600`. A per-skill byte cap (default 64 MiB total, 16 MiB per file) joins the 256-file cap; over it fails with `profile_invalid` naming the skill. `RunDirectory.writeFile` accepts `string | Uint8Array` and an optional `{ mode }` limited to `0600`/`0700`.
      - Scenario: a skill ships `assets/template.xlsx` and an executable `scripts/run.sh`. Today the vendor gets a UTF-8-mangled xlsx and a non-executable script. After the fix both are byte-identical and the script is executable.
      - **KP-9.** `writeExcludeBlock` and its `dispose` (`src/driver-kit/git-exclude.ts:106-136`; `writeLines` `:76-79`) take an exclusive lock file beside the exclude file (`O_CREAT|O_EXCL`, retried for up to 2 s, stale after 30 s), re-read under the lock, and write through a temp file plus `rename`. A lock not acquired in time fails with `profile_invalid` ("exclude file busy") rather than losing a block.
      - Scenario: two runs in linked worktrees of one repository write their blocks at the same time. Today one block can be lost and that run's overlay files show as untracked. After the fix both blocks are present.
    - Performance: One lock create and remove per exclude write.
    - Code Quality: The exclude file keeps mode `0644`; the lock helper is local to `git-exclude.ts`.
    - Security: The byte cap bounds what a skill can make the kit copy; scripts keep only the owner exec bit (no group/other bits).
  - Approach:
    - Documentation Reviewed:
      - `src/driver-kit/materialize.ts` (whole, after plan 253's overlay changes); `src/driver-kit/git-exclude.ts` (whole)
      - `docs/drivers.md` (skills, overlays)
    - Options Considered:
      - **KP-9:** `git config`-style lock with `index.lock` naming — rejected: git's own lock name would block git commands.
    - Chosen Approach:
      - Bytes and modes in the copier; lock, re-read, atomic write for the exclude file.
    - API Notes and Examples:
      ```ts
      await dir.writeFile("skills/x/scripts/run.sh", bytes, { mode: 0o700 });
      ```
    - Files to Create/Edit:
      - `src/driver-kit/materialize.ts` (holds `RunDirectory`, `:17-25`), `src/driver-kit/git-exclude.ts`
      - `src/driver-kit/__tests__/materialize.test.ts`, `git-exclude.test.ts` (existing or created)
      - `scripts/compat-baseline/arnilo__prism.txt` (`RunDirectory.writeFile`, `MaterializeFs`, `GitExcludeFs`; regenerate)
      - `scripts/limits-inventory.json`, `docs/limits.md` (four new constants; hand-edited)
      - `docs/drivers.md`, `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-7, kernel-plumbing KP-9; plan 253 (KP-3, KP-S4 in the same file)
  - Test Cases to Write:
    - `binary_skill_asset_is_copied_byte_identical`: fails today.
    - `executable_skill_script_keeps_owner_exec_bit`: fails today.
    - `skill_over_byte_cap_fails_profile_invalid`.
    - `concurrent_exclude_writers_keep_both_blocks`: 20 parallel writers in two processes; fails today intermittently (the test runs 20 rounds).
    - `exclude_lock_timeout_fails_closed`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `RunDirectory.writeFile` signature, skill caps
    - Docs pages to create/edit:
      - `docs/drivers.md`: materialized skills (bytes, modes, caps), exclude locking
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed:
      - `src/driver-kit/materialize.ts`: `copyTree` `lstat`s each regular file, checks its size against `MAX_FILE_BYTES` (16 MiB) and the skill's running total against `MAX_SKILL_BYTES` (64 MiB) before the read and again after it (a file that grew), reads bytes, and writes `0700` when the owner exec bit is set, else `0600`. Every cap message names the skill (`skill "<name>" ...`), the 256-file cap included. `RunDirectory.writeFile(rel, content: string | Uint8Array, { mode?: 0o600 | 0o700 })`; any other mode fails `profile_invalid`; the mode is also `chmod`ed after the write, because `writeFile`'s `mode` applies only on create. `MaterializeFs` adds `open` and `rename` (it is passed to the exclude helper as its fs).
      - `src/driver-kit/git-exclude.ts`: `withExcludeLock` (local) takes `<exclude>.prism-lock` with `open(..., "wx")`, retries every 5–20 ms for up to `LOCK_WAIT_MS` (2 s), takes over a lock older than `LOCK_STALE_MS` (30 s, by `mtime`), and fails `profile_invalid` "exclude file busy: another writer holds its lock" on timeout. `writeExcludeBlock` and `dispose` re-read under the lock; `writeLines` writes a `wx` temp file (`<exclude>.prism-<pid>-<hex>.tmp`, `chmod 0644` through the handle) then `rename`s it, removing the temp on failure. `GitExcludeFs` is now `readFile | mkdir | lstat | open | rename | rm` (`writeFile` dropped: no longer used).
      - Tests: `materialize.test.ts` `binary_skill_asset_is_copied_byte_identical`, `executable_skill_script_keeps_owner_exec_bit` (also runs the copied script and rejects mode `0o755`), `skill_over_byte_cap_fails_profile_invalid` (per-file cap with a 16 MiB + 1 sparse file, never read; total cap with five 15 MiB sparse files). `git-exclude.test.ts` `concurrent_exclude_writers_keep_both_blocks` (two `bun` child processes × 20 rounds × 10 parallel writers, odd writers disposing concurrently; asserts exactly the 200 even blocks, mode `0644`, no lock left) and `exclude_lock_timeout_fails_closed` (a fresh lock fails after 2 s with the file untouched; an `mtime` 60 s old lock is taken over). All five failed before the fix (the concurrency test on the first run).
      - `scripts/limits-inventory.json` + `docs/limits.md` (hand-edited, not `--update`): `MAX_FILE_BYTES`, `MAX_SKILL_BYTES` (format, beside `MAX_FILES`), `LOCK_WAIT_MS`, `LOCK_STALE_MS` (format, algorithm parameters); counts 1317 / 568 format / kernel 100 fixed.
      - `docs/drivers.md` (run directory `writeFile` modes, exclude locking, skill bytes/modes/caps); `CHANGELOG.md` Unreleased Fixed; `packages/hosts/host-builder/data` regenerated (`host-builder-index --check` fresh).
    - Baseline diff (`gate --update-baseline`; `arnilo__prism.txt` before/after differs only in these rows, no removals):
      - `./driver-kit#GitExcludeFs`: `Pick<typeof nodeFs, "readFile" | "writeFile" | "mkdir" | "lstat">` → `Pick<typeof nodeFs, "readFile" | "mkdir" | "lstat" | "open" | "rename" | "rm">`
      - `./driver-kit#MaterializeFs`: adds `"open" | "rename"`
      - `./driver-kit#RunDirectory`: `writeFile(rel: string, content: string)` → `writeFile(rel: string, content: string | Uint8Array, options?: { readonly mode?: 0o600 | 0o700; })`
    - Findings:
      - A custom `MaterializeFs`/`GitExcludeFs` must now supply `open`/`rename`/`rm`; tests that spread `node:fs/promises` (the `racing` fixture) are unaffected.
      - The rename replaces an `info/exclude` symlink rather than following it (the Task 1 hand-off stays in Further Actions).
      - Overlay files (`MaterializedFile.content`) stay strings; the layout callback's extra files are strings too. Byte overlays were not needed by any caller.
    - Checks: `src/driver-kit` + `src/testing` + driver-primitives + vendor-neutral + host-builder-kit + public-export-contract + coding `workspace` + driver-process 362 pass / 0 fail; `git-exclude.test.ts` 3 more runs 7/0 each; docs tests 71/0; `live-doc-check` 5/0; `bun run typecheck` green; biome clean on the four touched files. Not from this task: `release.mjs gate` kernel budget reds (same rows as Task 11), `limits-inventory.test.mjs` red only on the 5 constants other tasks left unlisted (`DEFAULT_SHARED_NAMES`, `MAX_SKILL_NAME_LENGTH`, `MAX_TARBALL_MANIFEST`, `MAX_TARBALL_SCAN`, `REVIEW_TIMEOUT_MS`).

- [x] Task 14: The process driver stops its vendor on host exit, redacts only declared secrets, and owns the group signal ladder
  - Acceptance Criteria:
    - Functional:
      - **KP-8 (normal-path part).** While a process-driver run is live, the driver registers one process-wide `exit` handler and `SIGINT`/`SIGTERM`/`SIGHUP` listeners (shared by every live run, removed when the last run ends) that send `SIGTERM` to each live vendor process group (`process.kill(-pid)`), so a host that exits normally or on a signal does not orphan the vendor. Signal listeners re-raise the default behavior after signalling (they do not swallow the host's own shutdown). A host killed with `SIGKILL` still leaves the group; the startup sweep (pidfile per run directory and stale-run cleanup) is plan 276's.
      - **KP-S10.** `LaunchPlan` gains `secretEnv?: readonly string[]`: the names of `plan.env` entries that are secrets. The run's redactor (`driver.ts:209-213`) uses the broker token, the auth modes' protected env, any secret in the served MCP env (`:217`) that is not the broker token, and the values of `secretEnv` names only; other `plan.env` values are not needles. A `secretEnv` name that is not in `plan.env` fails the launch with `profile_invalid`.
      - `redactedStderr` (`src/driver-kit/process/stderr.ts`) keeps a carry-over window of the longest needle's length minus one, so a secret split across two chunks is masked; the window is flushed redacted at end of stream.
      - Scenario: an adapter sets `FOO=1` and `API_KEY=sk-live-…` with `secretEnv: ["API_KEY"]`. Today every `1` in activities, errors and the stored vendor session id becomes `[REDACTED]` (breaking resume). After the fix only the key is masked, including when stderr splits it across chunks.
      - The group-aware ladder (`packages/hosts/driver-process/src/abort.ts:26-81`) moves into the kit as `signalProcessGroupLadder(child, { graceMs })` beside `signalLadder` (`src/driver-kit/process/signals.ts:12`); the driver uses it, and `examples/external-agent.ts` and `examples/serve-tools.ts` (and the host-builder copies) use it for children spawned in their own group; `src/testing/__tests__/reference-driver.ts:192`, `:199` keeps whichever ladder matches how it spawns. `signalLadder` keeps its leader-only contract and its doc says so.
      - The driver's inspection is no longer written as JSON into a status note that the loader cuts at 1,024 characters (`driver.ts:123`, `loader.ts:220`, `:483`); the note names the binary and version, and the full inspection stays on the `driver-process:<name>` service.
    - Performance: Listener registration once per process, not per run.
    - Code Quality: One ladder implementation per contract, both in the kit.
    - Security: Declared secrets stay masked across chunk boundaries; ordinary env values no longer corrupt stored session ids.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/driver-process/src/driver.ts:100-123`, `:200-275`, `abort.ts`; `src/driver-kit/process/stderr.ts`, `signals.ts`; `src/redaction.ts:24`; `examples/external-agent.ts:290-310`, `examples/serve-tools.ts:290-300`
      - `docs/drivers.md`, `docs/agent-adapters.md`; plan 276 (driver run sweep)
    - Options Considered:
      - **KP-8:** pidfile and sweep here — rejected: plan 276 owns the startup sweep feature; this task covers the paths a live process can act on.
      - **KP-S10:** a length floor on every env value — rejected: a short real secret would leak and a long non-secret would still corrupt; declaring secrets is the precise rule.
    - Chosen Approach:
      - Exit hooks for live groups; declared secrets; a carry-over window; one group ladder in the kit.
    - API Notes and Examples:
      ```ts
      return { args, env: { FOO: "1", API_KEY: key }, secretEnv: ["API_KEY"] };
      ```
    - Files to Create/Edit:
      - `packages/hosts/driver-process/src/driver.ts`, `abort.ts`, `adapter.ts` (`LaunchPlan.secretEnv`, validation)
      - `src/driver-kit/process/stderr.ts`, `src/driver-kit/process/signals.ts`, `src/driver-kit/index.ts` (export)
      - `examples/external-agent.ts`, `examples/serve-tools.ts` (regenerate host-builder copies with `bun scripts/host-builder-index.mjs`); `examples/custom-adapter.ts` (read the inspection from the service, not the status note; added during execution)
      - `packages/hosts/driver-process/src/__tests__/host-exit.test.ts`, `fixtures/host-exit/host.ts`, `redaction.test.ts` (created); `src/__tests__/driver-primitives.test.ts` (stderr window); `src/driver-kit/__tests__/helpers.test.ts` (group ladder); `src/__tests__/public-export-contract.test.ts` (frozen kit list); `extend.test.ts`, `json-rpc.test.ts`, `jsonl-stream.test.ts`, `resume.test.ts` (status note; `secretEnv` on their canary secrets)
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-hosts.txt` (additive; regenerate)
      - `docs/drivers.md`, `docs/agent-adapters.md`, `packages/hosts/driver-process/README.md`, `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`
    - References:
      - kernel-plumbing KP-8, kernel-plumbing KP-S10; kernel-plumbing simplification (`signalLadder` leader-only; `driver.ts:122` status note); plan 276 (driver run sweep)
  - Test Cases to Write:
    - `host_exit_terminates_vendor_group`: a child host process starts a run with a long-lived vendor stub, then calls `process.exit`; the stub's group is gone. Fails today.
    - `sigterm_to_host_terminates_vendor_group`.
    - `undeclared_env_value_is_not_redacted_and_secret_split_across_stderr_chunks_is_masked` (driver, one vendor run): fails today (`1` masked).
    - `secret_split_across_stderr_chunks_is_masked` (kit, every split point): fails today.
    - `host_exit_listeners_are_installed_once_and_removed_with_the_last_run`, `group_ladder_stops_the_leader_and_its_descendants` (added during execution).
    - `secret_env_name_not_in_env_fails_launch`.
    - `examples_demos_run_to_completion_and_emit_no_secret` passes with the updated examples.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `LaunchPlan.secretEnv`, a new kit export, exit behavior
    - Docs pages to create/edit:
      - `docs/drivers.md`: the two ladders, host exit, stderr redaction
      - `docs/agent-adapters.md`: `secretEnv`
      - `packages/hosts/driver-process/README.md`
      - `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`: `## [Unreleased]`, Fixed and Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed:
      - `src/driver-kit/process/signals.ts`: one private `ladder(child, graceMs, send, reap)`; `signalLadder` (leader only, doc says so and points at the group ladder) and the new `signalProcessGroupLadder(child, { graceMs })` (each step to `-pid`, SIGKILL to the group once the leader exits) both use it. `signalProcessGroup(child, signal)` is exported too, because the driver's abort steps and hard kill send single group signals; it falls back to the leader on Windows or ESRCH.
      - `src/driver-kit/process/stderr.ts`: `redactedStderr` options gain `secrets?`. It holds back `max(secret length) - 1` raw characters between chunks, moves the cut past any whole secret that crosses it, and flushes the window redacted when the stream ends (also after a broken pipe). Without `secrets` it behaves as before. A `secrets` option was chosen over reading needles off `SecretRedactor`: putting secret values on that object would make them easy to leak through `inspect`/JSON.
      - `packages/hosts/driver-process/src/abort.ts`: the private `signalGroup` and the group ladder are gone (the kit's are used). New `trackGroup(child)` keeps a module-level set of live leader pids; the first one installs `process.on("exit")` and `SIGINT`/`SIGTERM`/`SIGHUP` listeners, the last untrack removes them. Untrack runs after the post-exit group SIGKILL. The signal listener SIGTERMs every live group, then re-raises the signal only when it is the only listener for that signal (it removes all its listeners first), so a host with its own handler keeps control of its shutdown. POSIX only.
      - `driver.ts`: `LaunchPlan.secretEnv` validated (`profile_invalid` naming the missing name). Redactor needles are the broker token, `served.env` values (only the broker token today), the `secretEnv` values and the auth modes' protected env. The same list goes to `redactedStderr`. The status note is now `<adapter>: <binary path> <version>` (or `binary not found`).
      - Examples: `external-agent.ts` and `serve-tools.ts` spawn the vendor `detached` (POSIX) and use `signalProcessGroupLadder`; `custom-adapter.ts` reads `ProcessDriverInspection` from the `driver-process:<name>` service (it parsed the JSON note before). `reference-driver.ts` keeps `signalLadder` (it does not spawn detached). Host-builder copies regenerated.
      - Docs: `docs/drivers.md` (two ladders, `signalProcessGroup`, stderr window, host-exit handling), `docs/agent-adapters.md` (`secretEnv`, trust note), driver-process README (status note, host exit, declared-secret redaction, extension chain only on the service), `CHANGELOG.md` Fixed, `packages/hosts/CHANGELOG.md` (Fixed + behavior-changing Security).
    - Tests: `redaction.test.ts` (2), `host-exit.test.ts` (3: child host `process.exit`, child host SIGTERM (exits by the signal, so the re-raise works), listener counts with two live runs), the kit window test (every split point), `group_ladder_stops_the_leader_and_its_descendants`. With `trackGroup` stubbed out all three host-exit tests fail; the `1`-masking and split-chunk assertions fail on the old redactor by construction.
    - Baseline diff (`gate --update-baseline`, additive, no removals):
      - `arnilo__prism.txt`: `./driver-kit redactedStderr` options gain `readonly secrets?: readonly (string | undefined)[]`; new `./driver-kit signalProcessGroup`, `./driver-kit signalProcessGroupLadder`.
      - `arnilo__prism-hosts.txt`: `./driver-process LaunchPlan` gains `readonly secretEnv?: readonly string[]`.
    - Findings:
      - Behavior change for adapters: a secret passed through `plan.env` without `secretEnv` is no longer masked. No in-repo adapter puts a secret in `plan.env` (the reference/example adapters use protected env); the four test canaries now declare `secretEnv`.
      - The status note no longer carries the extension chain; `extend.test.ts` now checks the note's name and version, and the chain only on the service.
      - `served.env` holds only the broker token today, so its "not the broker token" part of the rule adds no needle yet; it is included so a future served secret is masked.
      - The host-exit tracker is per module instance: two copies of driver-process in one process (two versions installed) keep two listener sets. That is acceptable (still once per copy, not per run).
      - Plan 276 (startup sweep for SIGKILLed hosts) is unchanged.
    - Checks: driver-process 151 pass / 0 fail; `src/driver-kit` + `src/testing` + driver-primitives + vendor-neutral + host-builder-kit + public-export-contract 187 pass / 0 fail; docs tests 71/0 (`examples_demos_run_to_completion_and_emit_no_secret` passes); `external-agent-example.test.ts` 1/0; `examples/adapters/conformance.ts` all legs pass or skip as before; host-builder 82/0; prism-agent `external.test.ts` 4/0; `live-doc-check` 5/0; `host-builder-index --check` fresh; `bun run typecheck` green; biome clean on the touched files. Not from this task: `release.mjs gate` kernel budget reds (same rows as Task 11, plus this task's few lines), `limits-inventory.test.mjs` red on the 5 constants other tasks left unlisted and two stale `materialize.ts` defaults (`16 * MiB`, `64 * MiB`) from Task 13's format change.

- [x] Task 15: A package model call that fails on its first event closes its stream
  - Acceptance Criteria:
    - Functional:
      - Task 1 found `open()` (`src/packages/loader.ts:947-958`) already awaits `iterator.return?.()` before the throw (`:953-955`, since plan 225), with no test pinning it. What remains: a `return()` that throws replaces the provider error; it is now caught and ignored, so the provider's error is the one thrown.
      - Scenario: a provider whose stream yields `error` first, counts open iterators, and whose `return()` throws on the second call; a package call with 3 retries. After the fix 0 iterators stay open and the provider error (not the `return()` error) is reported. Today the count already holds; the error identity fails.
    - Performance: Releases sockets on retry.
    - Code Quality: One `try`/`finally` around the first read.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/loader.ts:910-1040`
    - Options Considered:
      - Rely on garbage collection — rejected: an HTTP stream holds its socket until closed.
    - Chosen Approach:
      - Close the iterator before throwing.
    - API Notes and Examples:
      ```ts
      if (!first.done && first.value.type === "error") { try { await iterator.return?.(); } catch { /* the provider error wins */ } throw toError(first.value.error); }
      ```
    - Files to Create/Edit:
      - `src/packages/loader.ts`
      - `src/__tests__/package-model-calls.test.ts` (existing; new cases)
    - References:
      - kernel-plumbing KP-C5
  - Test Cases to Write:
    - `first_event_error_closes_the_stream`: passes today; pins the plan 225 behavior.
    - `throwing_return_keeps_the_provider_error`: fails today.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed:
      - `src/packages/loader.ts` (`open()` inside `generatePackageCall`): `await iterator.return?.()` became `await Promise.resolve(iterator.return?.()).catch(() => undefined)`, with a one-line comment. A `return()` that throws (or rejects) no longer replaces the provider error. A one-line catch replaced the planned `try`/`finally`, since the close already ran before the throw.
      - `src/__tests__/package-model-calls.test.ts`: new `describe` with its own harness. The provider hands back a hand-built iterator (a generator cannot make `return()` throw), counts open and opened streams, and every stream opens with a retryable `error` event. The retry policy allows three retries with no wait.
      - `CHANGELOG.md` `## [Unreleased]` Fixed: one entry. Not marked behavior-changing: only the error a caller sees changes.
    - Tests: `first_event_error_closes_the_stream` (passes before and after: 4 opened, 0 open). `throwing_return_keeps_the_provider_error` (`return()` throws from the second call on). It fails on the old line, which was put back to check, and passes with the fix. On the old code the last error is `return failed`. The test's policy retries any error, so that run still made four attempts. Under the default policy, a `return()` error has no transient code, so it would also have stopped the retries.
    - Findings: none for later tasks. Task 16 moves `open()` into `packages/package-call.ts` unchanged.
    - Baseline diff: none (no export moved). Sweep: n/a.
    - Checks: `package-model-calls.test.ts` 18/0; with `package-loader.test.ts` and the retry suites 86/0; `bun run typecheck` green; biome clean on both files.

- [x] Task 16: Split `loadPackages`
  - Acceptance Criteria:
    - Functional:
      - `loadPackages` (`src/packages/loader.ts:341-1497`, about 1,150 lines) is split into modules with explicit inputs: `generatePackageCall` (`:912-1042`) → `packages/package-call.ts`; `createApi` (`:1059-1303`) → `packages/package-api.ts`; the tool-source snapshot (`snapshotSourceTools` `:655-716`) → `packages/tool-sources.ts`; `applyDisable` (after Task 4: tools/skills/commands/hooks only; the `disable.packages` filter stays before `orderPackages`) → `packages/disable.ts`; `hostFor` (`:563-597`, after Task 5) → `packages/host-port.ts`. Line numbers are from Task 1; re-read after Tasks 2–5 and 15.
      - Behavior is unchanged: every kernel suite, package conformance, and the reference host suite pass with no expectation edits.
    - Performance: No change.
    - Code Quality: `loader.ts` falls below 500 lines; each extracted function scores at most 40 on Biome's cognitive complexity (plan 267 Task 3's measure).
    - Security: Capability checks stay where they are called (`requireCapability` at each member); a test enumerates the gated members and fails if one loses its check.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/loader.ts` (whole, after Tasks 2–5 and 15); REPORT §5 (`loadPackages` row: KP-4, KP-S6 sat inside)
    - Options Considered:
      - Split before the fixes — rejected: Tasks 3–5 and 15 would then edit moving code.
    - Chosen Approach:
      - Extract after the behavior tasks, one region per module.
    - API Notes and Examples:
      ```ts
      const api = createPackageApi(state, loaderContext); // was the inner createApi closure
      ```
    - Files to Create/Edit:
      - `src/packages/loader.ts`; created: `src/packages/{package-call,package-api,tool-sources,disable,host-port}.ts`, and (added during execution, to get `loader.ts` under 500 lines) `src/packages/{loader-types,registrations,credential-callers,provider-registry}.ts`
      - `scripts/limits-inventory.json`, `docs/limits.md` (the four moved `MAX_*` constants' file column)
      - `src/__tests__/package-api-capability-gates.test.ts` (created)
      - `scripts/budgets.json` (kernel source lines/bytes only if the gate reports growth; dated reason)
    - References:
      - kernel-plumbing KP-C1; REPORT §5
  - Test Cases to Write:
    - `every_gated_package_api_member_requires_its_capability` (table over `PackageAPI` members).
    - Existing suites pass unchanged.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — internal structure
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed:
      - `src/packages/loader.ts` went from 1,498 to 487 lines. `loadPackages` now resolves inputs (`resolveInputs`), filters `disable.packages`, orders, checks `requires` (`checkRequires`), builds the context objects below, runs each `setup` (`setUp`), checks services (`checkServices`), resolves slots, applies `disable`, and returns the `LoadedPackages` view. `describe` is module-level. Public types are re-exported from `loader-types.ts`, so the four importers (`create-agent.ts`, `runtime-registry.ts`, `agent/inspect.ts`, `agent/models.ts`) and the tests did not change.
      - The plan's five modules, each a function with an explicit context argument: `package-call.ts` (`generatePackageCall(ctx, owner, model, request, callOptions)`, body unchanged, including Task 15's `return()` catch); `package-api.ts` (`createPackageApi(state, ctx: PackageApiContext)`, split into per-member builders `slotRegistrar`, `packagesMember`, `modelsMember`, `credentialsMember`, `stateMember`, `servicesMember`, plus `emitPackageEvent` and `decisionEstimateRequest`); `tool-sources.ts` (`createToolSources(ctx)`: register, removeOwner, snapshot, owner, size; the snapshot's `owners` map was the same as `taken` and is merged into it); `disable.ts` (`applyDisable(ctx)` for tools/skills/commands/hooks and `disableIds`; the `disable.packages` filter stays in `loadPackages` before `orderPackages`); `host-port.ts` (`createHostFor(ctx)` with `askSecret` and a new `assertTerminalEnv` helper).
      - Four more modules were needed for the 500-line target (the five above remove about 560 lines): `loader-types.ts` (the public loader interfaces, the internal `Entry`/`State`/`CallerIdentity`, owner constants, `MAX_STATUS_NOTES`/`MAX_NOTE_LENGTH`, and `declareStateKey`/`listNames`/`deepFreeze`/`cloneJson`); `registrations.ts` (`createRegistrations`: tool, skill and command registries with their conflict checks, `noteIgnoredSchemaKeywords`, `removeOwner`, `RESERVED_TOOL_NAMES`, `MAX_COMMAND_NAME`); `credential-callers.ts` (`createCredentialAccess`: caller tokens, `generateFor`, `callerContext`, resolve and write through the credentials slot; `REQUEST_CALLER` stays private to it); `provider-registry.ts` (`createProviderRegistry`: provider registration, `resolveProvider`, `clientModel`, catalog and `describeModel`).
      - `teardown` now calls each module's `removeOwner` in the same order as before (bus, slots, services, tools, sources, skills, providers, commands; skills and commands now go with tools in `registrations.removeOwner`, which changes no observable result since each map is keyed by its own owner).
      - `src/__tests__/package-api-capability-gates.test.ts` (created).
      - `scripts/limits-inventory.json` and `docs/limits.md`: `MAX_COMMAND_NAME` → `registrations.ts`, `MAX_EVENT_NAME` → `package-api.ts`, `MAX_NOTE_LENGTH`/`MAX_STATUS_NOTES` → `loader-types.ts`. Edited by hand; `--emit-docs` gives the same four rows.
    - Tests: `every_gated_package_api_member_requires_its_capability` covers the 4 slot `provide`s, `host.ui.request`, `sessions.open`, `models.client`/`embeddings`/`decisions`, `credentials.resolve`/`store`/`delete` and `state.session`/`log`. Each member must throw `capability_missing` naming its capability when the capability is missing, and must not throw it when the capability is declared. Removing the `models.embeddings` check made it fail; the check was put back. `every_package_api_member_is_classified_as_gated_or_ungated` walks the live API and fails on any function member that is in neither list, so a new member has to be classified. `credentials_write_members_exist_only_with_credentials_write` also passes.
    - Code quality: Biome cognitive complexity, measured with the rule turned on from the CLI (`biome lint --only=complexity/noExcessiveCognitiveComplexity`; it is `off` in `biome.json`): the highest is 27 (`tool-sources.ts` snapshot); `loadPackages` is 17 and `generatePackageCall` 26. Before the split, `loadPackages` was 52, the source snapshot 55 and `generatePackageCall` 39.
    - Findings for later tasks: Task 18's `deepFreeze`/`cloneJson` copy is now in `src/packages/loader-types.ts:213-223`; that task's spans and file list are amended. The kernel budget ceilings were already behind the uncommitted tree before this task (+39,481 packed / +121,395 unpacked / +1 file / +80 exports / +1,226 source lines over the ceilings, measured with only this task reverted). That gap comes from earlier work, and the release plan has to rebaseline it.
    - Baseline diff: no public export moved (barrels unchanged; `loader.ts` re-exports its types), so `--update-baseline` was not run. `scripts/budgets.json`: this task's own growth was measured as the difference between the gate run with the split and the gate run with only the split reverted. The kernel ceilings went up by that amount, with dated reasons: packedBytes 1573735 → 1577622 (+3,887), unpackedBytes 5174034 → 5188548 (+14,514), fileCount 391 → 400 (+9), rootExports 1708 → 1736 (+28, the internal factories and context types; the gate counts every export under `src/`), sourceLines 50658 → 51036 (+378). `exportCounts["@arnilo/prism"]` 1708 → 1736 (+28). Sweep: n/a (nothing retired).
    - Checks: `bun run typecheck` green. Biome is clean on the 10 package files and the new test. `bun test src` (which matches `packages/` too): 8,337 pass and 13 fail, mostly 5 s timeouts under parallel load. Run serially, `run-cost-growth` and the browser package tests pass. Two failures remain, both from other uncommitted work and not from this split: `host-surface-gate` (`packages/hosts/mcp-server/src/serve.ts` imports `SessionNotFoundError`) and `network-free-guard` (`packages/tools/openapi/src/__tests__/credentials-caller.test.ts`). The reference host (`apps/prism-agent`, `--timeout=30000`) passes 84/0. `limits-inventory` is clean for these constants; its 7 remaining findings predate this task. Of `budget-gate.test.mjs`, only the pre-existing gaps above remain.

- [x] Task 17: Delete the retired `install.sh`
  - Acceptance Criteria:
    - Functional:
      - `install.sh` and `scripts/install-sh.test.mjs` are deleted; `scripts/run-all-tests.mjs` (`GATE_FILES`, `:49`) drops the test; `.agents/skills/prism-execution/references/lab.md:33`, `:46` drop the references. The script installed the `prism-code` 0.4.1 binary, a product plan 173 deleted; the reference host is a source workspace with no binary, so there is nothing to repoint it at.
      - A curl of the old raw URL now returns 404 and `curl -f … | sh` runs nothing; the CHANGELOG says so under Removed.
      - KP-S11 (checksum from the same origin, body not wrapped in a function) closes with the file.
    - Performance: Removes one gate test (an HTTPS fixture server and an optional container leg).
    - Code Quality: No reference to `install.sh` remains outside `CHANGELOG.md` history, `docs/history/`, `plans/` and `code-reviews/`.
    - Security: No installer for a retired, unpatched binary is served from `main`.
  - Approach:
    - Documentation Reviewed:
      - `install.sh` (whole), `scripts/install-sh.test.mjs:1-40`, `scripts/run-all-tests.mjs:29-80`; `git grep -n "install.sh\|install-sh"` (2026-12-05: the two files, `run-all-tests.mjs`, `lab.md`, `CHANGELOG.md:789`)
    - Options Considered:
      - Repoint at the reference host — rejected: it is not distributed as a binary.
      - Fix KP-S11 and keep the script — rejected: it would keep serving a retired product.
    - Chosen Approach:
      - Delete.
    - API Notes and Examples:
      ```bash
      timeout 60 git grep -n "install\.sh\|install-sh" -- ':!plans' ':!code-reviews' ':!docs/history' ':!CHANGELOG.md'   # empty
      ```
    - Files to Create/Edit:
      - delete `install.sh`, `scripts/install-sh.test.mjs`; edit `scripts/run-all-tests.mjs`, `.agents/skills/prism-execution/references/lab.md`, `CHANGELOG.md`
    - References:
      - kernel-plumbing KP-14, kernel-plumbing KP-S11; REPORT §6.2
  - Test Cases to Write:
    - `scripts/run-all-tests.test.mjs` stays green with the shorter gate list.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the installer URL is gone
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed:
      - `git rm` of `install.sh` and `scripts/install-sh.test.mjs`. `scripts/run-all-tests.mjs` `GATE_FILES` drops the `scripts/install-sh.test.mjs` row.
      - `.agents/skills/prism-execution/references/lab.md` (`.claude/skills` is a symlink to it): the "Keep" line (`:33`) no longer lists the distribution scripts. It now says the binary build and installer scripts are gone and the reference host has no binary. The `## Tests` bullet for `install-sh.test.mjs` (`:46`) is deleted. `scripts/build-prism-code-binaries.mjs` was already gone, so the line named no live file.
      - `CHANGELOG.md` `## [Unreleased]` Removed: one entry. It names the retired `prism-code` 0.4.1 installer and the old raw URL, which now returns 404, so `curl -fsSL … | sh` fails and runs nothing. KP-S11 closes with the file.
    - Tests: `scripts/run-all-tests.test.mjs` 20/0 with the shorter gate list (the partition check still finds every listed file).
    - Findings: none for later tasks.
    - Baseline diff: none (no export). Sweep: `git grep -n "install\.sh\|install-sh" -- ':!plans' ':!code-reviews' ':!docs/history' ':!CHANGELOG.md'` is empty, apart from graft's generated `graft/` index, which rebuilds on its own.

- [x] Task 18: Remove the area's duplicates and dead code
  - Acceptance Criteria:
    - Functional:
      - One JSON clone/merge/safe-key implementation: `src/config.ts:39-123`, `src/packages/config.ts:56-63` with `src/packages/schema.ts:320-327`, `src/packages/loader-types.ts:213-223` (moved out of `loader.ts` by Task 16), and the `deepFreeze` in `src/agent/inspect.ts:83-89` collapse to one internal module (`src/json-safe.ts`), with the strictest behavior of the copies (Task 1: `src/config.ts` rejects `__proto__`/`prototype`/`constructor` and non-plain objects; the others do not, but their inputs pass `toJsonValue`, which rejects `UNSAFE_KEYS` at `schema.ts:352`, so sharing the strict check changes no accepted input).
      - `MANIFEST_COMMANDS` (`src/cli-manifest.ts:14-24`, already `@deprecated`, "removed at the next breaking cut") is deleted. It has no caller, is not on a public subpath and is not in the compat baseline (Task 1), so there is no baseline diff; `bun scripts/retired-names.mjs --generate` runs and `scripts/retired-names.test.mjs` is green.
      - The two quoted-scalar decoders in `src/contribution-parsing.ts:186-239` and `:259-301` become one (after plan 253's KP-S5 edits to the same file).
      - `src/testing/package-conformance.ts`: the recording proxy (`:92-128`) also records `models.decisions`, `credentials.store`/`credentials.delete` and `state.log`, so the capability check sees them; the `unavailable_fails_closed` leg (`:358-383`) disposes its agent in `finally`.
    - Performance: n/a.
    - Code Quality: No duplicate JSON helpers in the kernel; the conformance kit has no undisposed agent.
    - Security: Conformance now flags a package that uses `credentials.store` or `models.decisions` without declaring the capability.
  - Approach:
    - Documentation Reviewed:
      - `src/config.ts:30-125`; `src/packages/config.ts:50-70`; `src/packages/schema.ts:300-350`; `src/packages/loader-types.ts:205-225` (was `loader.ts:270-290` before Task 16); `src/agent/inspect.ts:79-85`; `src/cli-manifest.ts:10-25`; `src/contribution-parsing.ts:180-305`; `src/testing/package-conformance.ts:60-335`
      - kernel-plumbing "Simplification, duplication, dead code"
    - Options Considered:
      - Leave `MANIFEST_COMMANDS` until a "breaking cut" — rejected: Phase 21 changes the kernel surface anyway (Tasks 3, 4, 11–14), and plan 267 Task 5 sweeps root exports in the same release window.
    - Chosen Approach:
      - One definition each; delete the deprecated constant with its sweep.
    - API Notes and Examples:
      ```ts
      import { cloneJson, deepFreeze, mergeJson, isSafeKey } from "../json-safe.js";
      ```
    - Files to Create/Edit:
      - `src/json-safe.ts` (created); `src/config.ts`, `src/packages/{config,schema,loader-types,loader,package-api}.ts`, `src/agent/inspect.ts`, `src/hooks/json.ts`, `src/session/state.ts` (two more `deepFreeze` copies found during execution), `src/manifest/{merge,maintain}.ts` (the callers of the deleted `packages/config.ts` `merge`), `src/cli-manifest.ts`, `src/contribution-parsing.ts`, `src/testing/package-conformance.ts`
      - `scripts/retired-names.json` (no compat-baseline change: `MANIFEST_COMMANDS` is not public)
      - `src/__tests__/package-conformance.test.ts` (new cases), `src/__tests__/json-safe.test.ts` (created), `src/__tests__/contribution-parsing.test.ts` (quoted-scalar table)
      - `docs/_evidence/dead-export-verification-*.md` (the `MANIFEST_COMMANDS` row's verdict, as `scripts/dead-export-verify.mjs --check` requires), `CHANGELOG.md`
    - References:
      - kernel-plumbing simplification list (JSON helpers, `MANIFEST_COMMANDS`, quoted-scalar decoders, conformance proxy and undisposed agent); kernel-plumbing KP-C1 (helpers inside `loadPackages`)
  - Test Cases to Write:
    - `conformance_flags_undeclared_credentials_store`: fails today.
    - `conformance_disposes_agent_on_failure`.
    - `json_safe_rejects_proto_keys` (the strictest copy's case, now shared).
    - `quoted_scalar_decoding_table` (both former call sites).
    - Added during execution: `conformance_flags_undeclared_state_log`; `rejects the same malformed scalars at both call sites`; `folds a multi-line quoted block scalar once`; json-safe `clones deeply and merges objects while arrays replace` and `deepFreeze freezes nested values and tolerates cycles`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — one deprecated export removed; conformance is stricter
    - Docs pages to create/edit:
      - `docs/testing.md`: what package conformance records
      - `CHANGELOG.md`: `## [Unreleased]`, Removed and Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed:
      - `src/json-safe.ts` (internal, on no subpath) holds `isSafeKey`, `assertSafeKey`, `isPlainObject`, `cloneJson`, `mergeJson` and `deepFreeze`. Removed copies: `src/config.ts` `mergeObjects`/`cloneJsonObject`/`cloneJsonValue`/`isSafeJsonKey`/`isPlainObject` (it keeps its `assertSafeJsonValue` walk, now on `assertSafeKey`); `src/packages/config.ts` `merge` (its callers `src/manifest/merge.ts` and `maintain.ts` import `mergeJson`); `src/packages/schema.ts` `UNSAFE_KEYS`/`isPlainObject`/`cloneJson`; `src/packages/loader-types.ts` `deepFreeze`/`cloneJson` (`loader.ts` and `package-api.ts` import from `json-safe`); the `deepFreeze` copies in `src/agent/inspect.ts`, `src/hooks/json.ts` and `src/session/state.ts`. `cloneJson` is now the strict structural copy everywhere (the loader's was `JSON.parse(JSON.stringify())`).
      - `deepFreeze` freezes the object before recursing, so it is cycle-safe (all four copies recursed first; `hooks/json.ts`'s froze first but had no frozen check). The new test caught the stack overflow.
      - `MANIFEST_COMMANDS` deleted from `src/cli-manifest.ts`. Its row in `docs/_evidence/dead-export-verification-2026-09-03.md` is now `remove` with the deletion noted (it was never in the compat baseline; the old "compat yes" cell predated the 0.13 baseline cut).
      - `src/contribution-parsing.ts`: `decodeQuoted` is gone; flow-sequence items call `parseQuoted(text, line)` and block values `parseQuoted(text, line, parentIndent)` (no `parentIndent` = must close on the line). Pre-existing bug fixed in the same decoder: a quoted block value continued on an indented line appended the trimmed line and then decoded it again (`k: "one⏎  two"` → `one two"two`), and a blank line inside the value failed as unterminated. Neither path had a test.
      - `src/testing/package-conformance.ts`: `gated(target, { member: [capabilities] })` maps each member to the capabilities the loader requires. New records: `models.decisions` → `models`; `credentials.store`/`delete` → `credentials` + `credentials:write`; `state.log` → `session-state`. The `unavailable_fails_closed` agent is disposed in `finally`.
      - Docs: `docs/testing.md` gated-member table (full list, reading counts as use, agents always disposed). `CHANGELOG.md` Unreleased: Removed (`MANIFEST_COMMANDS`), Changed (conformance stricter, behavior-changing; one JSON module, unsafe keys now rejected in package config, manifest merges and schema defaults), Fixed (quoted scalars).
    - Findings for later tasks: none. No first-party package trips the stricter conformance (every `packageConformance` suite passes).
    - Prerequisite (limits inventory, left open by Tasks 8/9/13 and plans 253/254): `scripts/limits-inventory.json` gains five hand-added `format` rows (`install.ts` `MAX_TARBALL_MANIFEST`, `MAX_TARBALL_SCAN`, `REVIEW_TIMEOUT_MS` as `prism add` CLI bounds with no host; `MAX_SKILL_NAME_LENGTH` identifier length; keyring `DEFAULT_SHARED_NAMES` not a limit). `src/driver-kit/materialize.ts` writes `16 * 1024 * 1024` / `64 * 1024 * 1024` instead of `* MiB`, so the inventory reads the defaults again. `--update` was not used (it reorders rows); `--emit-docs` diffed first: additions only. `limits-inventory.test.mjs` 11/0. Task 12's left-over: the `DEFAULT_HOOK_TIMEOUT_MS` row's config now reads `AgentAdapter.hooks.timeoutMs (process driver)`.
    - Baseline diff: none (no public export moved). Sweep: `retired-names.mjs --generate` added `assertPathInsideRoots` and `isPathInsideReal` (plan 253 Task 4/5 removals still uncommitted, not this task; `MANIFEST_COMMANDS` was never published on a subpath, so it adds no row); `retired-names.test.mjs` 7/0. `dead-export-verify.mjs --check` OK.
    - Checks: `bun run typecheck` green; biome clean on the 18 touched files. New tests fail with the old conformance kit (3 fail) and pass with the change. Plan verification test list + `src/driver-kit/__tests__` 223/0; kernel suites touched (manifest, config, inspect, hooks, state, contribution, skill, json-safe, conformance) 466/0; `bun test packages/{extensions,memory,providers,tools,knowledge}` + host-builder 4,571/0; hosts 1,118/0; prism-agent 84/0; docs 71/0; threat suites 52/0; `host-builder-index --check` fresh. `bun test src` (matches packages too): 8,352 pass / 7 fail, none from this task: host-surface gate (`mcp-server/src/serve.ts` imports `SessionNotFoundError`), network-free guard (`openapi` `credentials-caller.test.ts`), three `tools/browser` and `hard_deny_decision_budget` (pass in the package run), docs demos (60 s load timeout; 71/0 alone). `release.mjs gate`: only the kernel budget reds already open from earlier tasks (this task: +1 file, about +2 exports, fewer source lines) → release plan rebaseline.

## Verification (whole plan)

- `timeout 900 bun run build:core`
- `timeout 900 bun run typecheck`
- `timeout 900 bun test --timeout=0 src/__tests__/manifest-capabilities-for.test.ts src/__tests__/package-instances-isolation.test.ts src/__tests__/disable-packages.test.ts src/__tests__/host-ui-redaction.test.ts src/__tests__/schema-pattern-safety.test.ts src/__tests__/node-contribution-discovery.test.ts src/__tests__/manifest-install.test.ts src/__tests__/manifest-integrity.test.ts src/__tests__/cli-relay.test.ts src/__tests__/driver-primitives.test.ts src/__tests__/package-conformance.test.ts`
- `timeout 900 bun test --timeout=0 src/driver-kit/__tests__`
- `timeout 900 bun run --filter @arnilo/prism-hosts test`
- `timeout 900 bun run --filter @arnilo/prism-extensions test`
- `timeout 900 bun run --filter @arnilo/prism-tools test`
- `timeout 900 bun run --filter @arnilo/prism-agent test`
- `timeout 600 bun scripts/retired-names.mjs --generate && timeout 600 bun test scripts/retired-names.test.mjs`
- `timeout 600 bun scripts/dead-export-verify.mjs --check`
- `timeout 600 bun scripts/host-builder-index.mjs --check`
- `timeout 600 bun run security:threat-suites`
- `timeout 900 bun test --timeout=0 src/__tests__/docs.test.ts`
- `timeout 3000 bun run test`
- `timeout 900 bun scripts/release.mjs gate`

- Result (executed 2026-12-13, after Task 18): `build:core`, `typecheck`, the listed test files + `src/driver-kit/__tests__` (223/0), hosts (1,118/0), extensions/tools/memory/providers/knowledge (4,571/0), prism-agent (84/0), `retired-names` (7/0), `dead-export-verify --check` and `--deprecations` (OK once the gitignored `scripts/unused-report.json` is regenerated: a stale copy still listed `MANIFEST_COMMANDS`), `host-builder-index --check` (fresh), threat suites (52/0), docs (71/0), `limits-inventory.test.mjs` (11/0) pass. `bun run test`: 6 of 9 stages pass. The 3 red stages are not from this plan's code: the kernel budget ceilings and per-package export counts (deferred to the release rebaseline, see Compromises); the non-null assertion budget (governance +7, remote +2, providers +2, `src` +5, `mcp-server` ownership test; none in this plan's diff); `biome lint .` (`mcp-server` `serve.ts` / `ownership.test.ts`, `remote` `authorize-method.test.ts`); host-surface gate (`mcp-server` `SessionNotFoundError`); network-free guard (`openapi` `credentials-caller.test.ts`); phase54 package-map and package-truth evidence (other in-flight edits to `docs/_evidence/phase54-package-map.md`); `host_builder_eval_criteria_preregistered` (see Compromises). `release.mjs gate`: only the kernel budget reds.

## Compromises Made

- (Tasks 2–18, priority high.) The kernel size budgets (`packedBytes`, `unpackedBytes`, `fileCount`, `rootExports`, `sourceLines`) and the per-package export count stay red. Task 16 raised the ceilings only by its own measured growth. The rest of the gap comes from this plan's and other Phase 21 plans' uncommitted work, so it has to be measured and rebaselined, with reasons, once in the release plan, not task by task.
- (Task 9, priority medium.) `scripts/host-builder-evals/criteria.lock.json` is out of date after Task 9's `api.json` change (`indexes`; `skill` was already stale), so `host_builder_eval_criteria_preregistered` fails. It is re-registered only at release.
- (Task 9, priority low.) A memoized tree failure (symlink, size bound) carries the first root's name in its inner message. `verifyInstalled` prefixes the entry being verified, so the error names both. Accepted rather than re-hashing per root.
- (Task 10, priority low.) `prism relay mcp` still writes "the broker is unreachable" once per socket error, not once per relay. Left as is because the exit-on-broker-loss fix did not need it.

Recorded in plans/backlog.md.

## Further Actions

- (From Task 1, priority medium.) A directory `prism add` leaves its packed tarball behind when the install fails: the pack step in `src/manifest/install.ts` sits outside the `try` that cleans up. Fix: move the pack inside the `try` (or add a `finally` that removes the tarball), with a test that fails the install after packing.
- (From Task 1, priority low.) `.git/info/exclude` as a symlink is not checked. Task 13's temp-and-rename write replaces the link instead of following it. Decide whether to refuse a symlinked `info/exclude` or write through it, and test that choice.
- (From Task 12, priority medium.) The driver-process JSON-RPC `onRequest` ask (`packages/hosts/driver-process/src/transports/json-rpc.ts:121`) has no bound: a host UI that never answers leaves the vendor's request open for the whole run. Fix: wrap it in the adapter's `hooks.decisionTimeoutMs` (or a JSON-RPC equivalent) and answer the adapter's deny on timeout.
- (From Task 12, priority medium.) The reference adapters do not set the vendor's own per-hook timeout to cover `decisionTimeoutMs + timeoutMs` (605 s by default). A vendor whose default hook timeout is shorter kills the relay before a slow approval arrives. Fix: each adapter's `configure()` writes the vendor's hook timeout from the two bounds, with a conformance leg that reads it.
- (From Task 7, priority medium.) `discoverContributions` still reads a tool/instructions `manifest.json` with the unbounded `readOptionalFile` (`src/node/contribution-discovery.ts` `readManifestEntry`): a workspace `manifest.json` that is a FIFO blocks agent start and one that is a directory fails the scan with `EISDIR`, the KP-S9 defect Task 7 fixed for `SKILL.md`. Fix: read it through `readBoundedRegularFile` with a manifest byte cap (skip non-regular files; skip or fail oversize to match the skill scan).
- (From Task 6, priority low.) The coding package's command-rule nested-quantifier scan (`packages/tools/coding/src/security/command-rules.ts`, plan 233 Task 1) and the kernel's `isLinearPattern` (`src/packages/schema.ts`) do the same job twice. Propose one kernel helper (on a public subpath) that both call, and relax the kernel scan to stop propagating alternation from groups that are not quantified, if a real tool schema needs it.
- (From Task 5, priority low.) `packages.redactor(base)` adds the run `secrets` array only when a package declares `credentials`. A secret stored through `askSecret` when no package declares `credentials` is therefore masked in package prompts (the loader's `redact`) but not in the kernel ask confirm, events, or the store (the run-scope redactor). Fix: always layer `secrets` once the array is non-empty.

Recorded in plans/backlog.md.
