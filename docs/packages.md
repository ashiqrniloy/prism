# Packages

> This page covers the whole package contract: the definition, the
> loader and lifecycle, `requires`, capabilities, configuration, contributions (tools, skills,
> providers, commands, services), models and credentials, session state and background work,
> `disable`, and `agent.inspect()`. A runnable story is in `examples/define-package.ts`.

## Definition and lifecycle

### What it does

A package is a unit of capability: hooks, slot implementations, and services, registered from
`setup`. `definePackage` returns a **callable definition**: `coding({ root })` returns a
`PackageInstance`, and listing the bare definition uses the schema defaults. A listed package is an
active package; the host wires nothing else.

```ts
export default definePackage({
  name: "@acme/plan-execute-verify",
  version: "1.0.0",
  requires: { api: 4 },
  capabilities: ["slot:loop"],
  setup(prism) {
    prism.slots.loop.provide(planExecuteVerify);
  },
});

const agent = await createAgent({ model, packages: [pev, audit({ level: "warn" })] });
```

The definition is validated when `definePackage` runs: `name` must be a module specifier: a lower-case npm name, optionally followed by exported subpath segments (`host` and
`kernel` are reserved for the kernel's own owners), `version` must be semver, `requires.api` must be
an integer when `requires` is present, optional `requires.prism` ranges must parse, every capability
must be known, and `config` must use the supported schema subset. A failure throws `PackageLoadError`
`definition_invalid` (or `config_schema_unsupported`); the loader rejects a definition with no
`requires` at all.

Each subpath segment matches `[a-z0-9][a-z0-9._~-]*`; the complete specifier is at most 214 characters.
Empty segments, `.` / `..`, and trailing slashes are rejected. The full specifier is the package id in
`requires.packages`, `packageConfig`, slot ownership, events and `inspect()`.
A bundle has one root `package.json` with an `exports` entry per package, for example
`"./coding": "./coding/src/index.ts"`. That module's default definition is named
`@acme/tools/coding`. A host lists and configures each subpath separately; unlisted siblings never load.

### Inputs / request

`AgentConfig` gains two fields:

| Field | Type | Description |
| --- | --- | --- |
| `packages` | `readonly PackageInput[]` | Definitions or instances, in load order. |
| `packageConfig` | `Record<string, object>` | Config per package name, layered over instance config and defaults. A name that is not listed fails `config_unknown_key`. |

`def(config, { optional: true })` marks an instance optional: a `setup` failure skips it with a
status note instead of failing the load. `requires` is:

| Field | Meaning |
| --- | --- |
| `api` | The kernel API level the package was written against. Required. The loader rejects a level the kernel does not support with `kernel_api`. |
| `prism` | Optional minimum kernel version. Checked as a semver range; a mismatch is `kernel_range`. |
| `packages` | `{ name: range }`. Those packages must be loaded and are set up first. |
| `services` | Service names some loaded package must `provide` during its `setup`. |

A package loads on any kernel whose supported API levels include its `requires.api`. A `0.Y.0` release may
raise the level, and a package that targets a level the kernel no longer supports fails to load with
`kernel_api`. The stability promise, the additive-vs-breaking rule, and the rules a package follows to stay
compatible with later minors live in [compatibility.md](compatibility.md).

Ranges support `^`, `~`, exact, `>=`, `>`, `<=`, `<`, space-joined comparators (AND), `||`, and
`*`, with the node-semver prerelease rule (a `-0` prerelease bound admits prereleases of the same
version; a release range like `>=0.13.2` does not).
Hyphen ranges, `x`-ranges, bare partials (`1.2`), and dist-tags are rejected. `requires.prism` is only
for a package that needs a fix from a specific release; most packages declare just `requires.api`.

### Instance provenance

`PackageInstance.source` is set only by `loadManifest`: `{ kind: "manifest", scope, assigns? }`. `assigns`
lists the slots the manifest gives this package. They merge under `AgentConfig.slots`, which wins per slot,
so `agent.config.slots` and `inspect().slots` show the merged assignments. `PackageInstanceOptions` has no
`source`, so a package cannot claim to come from a manifest.

### Lifecycle

`createAgent` loads packages in this order, and fails closed at any step:

1. Resolve inputs. A name listed twice is `duplicate_package`.
2. Merge and validate config (see Configuration).
3. Order packages topologically by `requires.packages`, keeping input order otherwise. A cycle is
   `dependency_cycle`, and the message names it.
4. Check `requires`: the kernel API level (`kernel_api`) and the optional minimum version
   (`kernel_range`), then required packages and their versions (`missing_package`).
5. Run each `setup`, in order. A throw is `setup_failed`, naming the package.
6. Run `AgentConfig.hooks` as the inline package `host`, after every listed package.
7. Check required services (`missing_service`). Services are provided during `setup`, so this runs
   after every `setup`.
8. Resolve slots, so two claimants without an assignment fail the load with `SlotConflictError`.

A failure after any `setup` has begun **unwinds**: every package already started is disposed in
reverse order, its `onDispose` callbacks run, and its hook, slot, and service registrations are
removed. No partial contribution survives. An `optional` instance that throws in `setup` is unwound
alone and recorded as the status note `skipped: <message>`. `optional` covers a `setup` throw only: a
failed `requires` check stays fatal.

`agent.dispose()` aborts every active run, closes every open session, then disposes packages in reverse
load order (the `host` hooks first). A throwing `onDispose` callback is reported as a `hook.error` and
does not stop the rest. A second call awaits the first, and a later call is a no-op. Every `createAgent`
call loads its packages again, and a `PackageInstance` is reusable across agents, so an agent re-created
from `{ ...agent.config }` reloads independently.

### `PackageAPI`

| Member | Notes |
| --- | --- |
| `name`, `config`, `configSources` | `config` is validated, deeply frozen, and private to the package. `configSources` maps each top-level key to its origin (`default`, `user`, `project`, `code`, or `host`). |
| `ceilings` | The agent's resolved `AgentConfig.ceilings`, frozen and read-only. A package bounds its own work by them (for example skill file bytes). Only the host sets a ceiling; a package can never raise one. See [limits](limits.md). |
| `packages.instances(names)` | Returns named loaded packages as `PackageInstance`s in load order after setup: detached, deep-frozen copies, so a change cannot reach the loader or `inspect()`. `config` needs `packages`; without it `config` is `undefined` (no throw, so a loaded check works without it). Secret config fields show their `env:` / `keyring:` refs. Throws `state_not_ready` during `setup`. |
| `tools.list()` | The agent's effective tools (host, kernel, package contributions, and what tool sources supply now, minus `disable`) as frozen copies, each with `package`: the registering package's name, or `host` for the host's own tools (as `agent.tools` reports it). It lists every registered tool, not the session-conditional subset (`when`). Throws `state_not_ready` during `setup`. |
| `skills.list()` / `skills.get(name)` | The agent's effective skills (host and package, minus `disable`) as frozen copies; `get` returns `undefined` for an absent or disabled name. Throws `state_not_ready` during `setup`. |
| `hooks` | A `HookRegistrar` bound to the package name. Ids are `<package>:<hook>[#id]`. |
| `slots.<slot>.provide(impl)` | Claims `loop`, `compaction`, `store`, or `credentials`. Needs `slot:<slot>`. `.default` is the kernel default. |
| `tools.register(tool, { when? })` | Adds a tool. A name taken by another package, `AgentConfig.tools`, or the kernel names `load_skill` / `search_tools` is `tool_conflict`. |
| `tools.source(list)` | Registers, during `setup`, a synchronous function that answers the package's current tools. The kernel calls it once at the start of each run, when the run snapshots its tools; see [Tool sources](#tool-sources). |
| `skills.register(skill)` / `skills.addDir(path)` | Adds a skill (`skill_conflict` on a taken name, `skill_too_large` over the 256 KiB body cap). `addDir` records the path and the loader reads `<dir>/<name>/SKILL.md` after `setup` returns, so a read failure fails that package's setup. |
| `providers.register(provider)` | Adds a `ModelProvider`, selected by `AgentConfig.model.provider`. This is the only way to give an agent a provider. A duplicate id is `provider_conflict`. |
| `commands.register(command)` | Adds a `PackageCommand`. A duplicate name is `command_conflict`. |
| `models.client(ref?)` | Needs `models`. A thin client over the agent's provider resolution: `generate(request, options?)` streams one provider turn. `ref` defaults to `AgentConfig.model`. `resolve()` answers the model filled in from its provider's own description (`ModelProvider.models()`; fields the ref sets win), and `generate` sends that resolved model, so a `"provider/model"` ref carries the same `limits`, `capabilities` and `compat` as a configured model. A fulfilled catalog is read once per agent. A rejected `models()` describes that call from the bare ref and is not cached: the catalog is asked again on the next call after 60 s (at most one retry per provider per minute). A ref naming the agent's configured model starts from the configured object. **A call is a model call like a run's:** it fires `model.request` then `model.call` (not `context.build`), with `request.origin = { kind: "package", package }` set by the kernel (a value you pass is replaced), the agent's redactor applied after `model.request`, and a throwing handler failing the call with `HookError`. Pass `{ session }` (the `SessionContext` a hook, tool or command handler received) and the hooks run on that session's bus, the call is reported on its stream, and, while the session has an active run, the call's final usage counts against that run's token and cost limits (priced as [Pricing](models.md#pricing) describes, as the model that answered), appears in `RunResult.usage`, and is written to the run ledger as one `UsageRecord` with scope `package_call`. A breach ends the run with the usual `run.failed { limit }`. Without a session, or between runs, nothing is charged; hooks and the event still fire. Each call emits one kernel `package.event` named `model.call` (`{ package, provider, model, outcome, latencyMs, usage?, kind? }`, no message content), with `usage` priced. `outcome` is `error` when the stream ends with an `error` event; usage the provider reported before that is still charged. `decisions` calls are metered and reported the same way, with `kind: "decision"` (see [Decisions](decisions.md)). `embeddings` are not metered. |
| `models.embeddings(ref?)` | Needs `models`. The model's embeddings adapter (see [Models](models.md)). |
| `models.decisions(ref?)` | Needs `models`. The model's typed decision adapter, with the resolved model id bound (see [Decisions](decisions.md)). |
| `credentials.resolve(ref, caller?)` | Needs `credentials`. Resolves `env:`/`keyring:` refs through the `credentials` slot and returns a `Secret`. The value is added to the agent's secret set. Pass the live tool context unchanged or the provider request to include the call's session, principal and signal. |
| `credentials.store(ref, secret, caller?)` / `credentials.delete(ref, caller?)` | Needs `credentials` **and** `credentials:write`. Writes a rotated credential through the slot, which is the only way a package can persist one (a refresh token rotates, so keeping it in memory loses the login). `env:` refs are never writable (`CredentialRefNotWritableError`, `credential_ref_unsupported`); a slot with no `store` fails closed (`CredentialStoreUnavailableError`, `credential_store_unavailable`); the written value joins the agent's secret set. The caller follows the same rules as for `resolve`. Without the capability both members are `undefined` rather than throwing. |
| `sessions.open(options)` | Needs `sessions`. Opens a child session on this agent, linked to `options.parent.sessionId`, which must name a session of this agent that is open now (usually the tool call's `context.sessionId`). See "Child sessions". Throws `state_not_ready` during `setup`. |
| `state.session(key, initial)` / `state.agent(key, initial)` | Session state persisted as `package_state` entries (needs `session-state`), and process memory. See "Session state and background work". |
| `services.provide / consume / require` | A duplicate is `service_conflict`. `consume` returns `undefined` when absent, and a later package's service is visible at call time. `require` throws `missing_service`. |
| `host.ui.request(...)` | Needs `host-ui`. Answers `unavailable` with no UI attached. `package` is stamped by the kernel. |
| `events.emit(name, data)` | Emits a `package.event` with `package` set by the kernel. `data` must be JSON and is redacted. |
| `status.note(level, message)` | Recorded for `inspect()`, redacted. A package that cannot operate registers nothing and notes why. |
| `log` | The host's `HostPort.log`, with every call redacted and stamped with the package name. A no-op without one. |
| `onDispose(fn)` | Runs on dispose or unwind, in reverse order of registration. |

### Session context

Hook handlers receive `context.session`, a `SessionContext`: `{ id, metadata?, model, depth, parentSessionId?, entries(), background(name, task) }`.
`depth` is the number of parent links between the session and its root (0 for a root) and `parentSessionId` is the
parent's id; both are synchronous, stamped in the session's links entry when it opened and read back when it resumes.
A package that should not act on child sessions (a memory tier, an advisor) skips `depth > 0`.
The kernel binds one view **per owner**, so `entries` (needs `session-state`) and `background` (needs
`background`) are checked against the calling package's capabilities: a package that has not declared
one gets `capability_missing`, while a package that has does not. The `host` and `kernel` owners are
unrestricted. Tool contexts (`context.session`), `when` predicates, and command contexts carry the
same view, bound to the owning package.

`entries()` returns the session's current branch as persisted (already redacted) — the same order a
reopen sees — so a package can page it against its own state. It is one store read per call and never
cached: call it from a background task or a command, not from `context.build`. It reads the branch
first when the session has not, so it never throws `state_not_ready`.

### Child sessions

`sessions.open({ parent, actor?, metadata?, ownership?, seed?, id? })` opens a session on the package's own agent, so a
child runs under the same hooks, packages, store and ledger as its parent, and `agent.sessions.list({ parentSessionId })`
lists it. It goes through the same path as `agent.session`; it reads nothing from the store.

- `parent` is `{ sessionId, delegationId?, workflowRunId? }`. The kernel writes the links entry with `depth` one more
  than the parent's (at most `MAX_SESSION_LINK_DEPTH`, 16). Any other link field is refused.
- The child inherits the parent session's ownership scope. `ownership` may narrow it; a field that changes it throws
  `OwnershipScopeError`.
- `seed` holds `{ kind: "message", message }` (user, assistant or tool) and `{ kind: "summary", summary }` entries, at most
  `MAX_SESSION_SEED_ENTRIES` (512). The kernel stamps their id, chain, session id and scope, and appends them after the
  links entry. Any other shape is a `TypeError`.
- Closing the parent closes its open children first.
- `sessions.open({ parent, id })` reopens a stored child instead: the session must be in the agent's store, in the
  parent's scope, and linked to `parent.sessionId`, otherwise the open throws (`SessionNotFoundError` for a missing or
  out-of-scope one, a `TypeError` for another parent's). The child already open under that parent is returned as is.
  `seed`, `actor` and `metadata` are refused with `id`. This is how a tool's `resumeNested` reaches its suspended
  child after the parent is resumed in a new process; it costs one branch read.

A child's run picks its model, prompt, tools, skills and limits through `RunOptions` (`model`, `systemPrompt`,
`tools.only`, `skills`, `limits`). `chargeTo: context.session` bounds the child by the parent run's budget (see
[Agent](agent.md), "Charging an ancestor run").

```ts
// capabilities: ["sessions"]
const child = await prism.sessions.open({ parent: { sessionId: context.sessionId!, delegationId } });
const result = await child.run(task, { tools: { only: ["read", "grep"] }, skills: false, chargeTo: context.session });
```

The trust boundary is the parent agent: a child gets every loaded package's gates and observers, and can be narrowed
by tool and skill only, never by package set.

### Session state and background work

**Session state.** `prism.state.session(key, initial)` returns a `SessionState<T>` for one package
and key. It needs the `session-state` capability. `get(session)` is synchronous and returns the latest
value on the session's branch, or `initial`; `set(session, value)` is async, appends one
`package_state` entry on that branch, and then makes the value current.

```ts
const om = prism.state.session("om", { enabled: false });
prism.commands.register({
  name: "om",
  description: "Toggle observational memory",
  run: async (_args, { session }) => om.set(session!, { enabled: !om.get(session!).enabled }),
});
```

- **Restore.** A session reads its branch once (before its first run, command, or `close()`) and
  keeps the latest value per `(package, key)`. A reopened session therefore sees what the session had
  when it stopped, a `fork()` carries the value on its branch, and `clone()` copies the entries. After
  `checkout(leafId)` the session re-reads the new branch. Each branch sees its own value.
- **Before the branch is read** a synchronous `get` throws `state_not_ready` instead of returning
  `initial`, so a package never acts on a silently wrong value. Read state from a hook, tool, or
  command: the session has read its branch by then.
- **JSON only, bounded.** A value that is not JSON (a function, class instance, cycle, or non-finite
  number) throws `state_not_json`, and a value over 64 KiB throws `state_too_large`. Values are
  frozen: replace one with `set`, do not mutate it.
- **Redaction.** The agent's redactor and every resolved secret are applied *before* the value is
  persisted, including a `set` between runs, so the stored value is the redacted one. Keep secrets as
  refs; do not put them in state.
- **Cost.** Each `set` is one store append, and every entry counts toward compaction thresholds, so
  heavy state writes pull compaction earlier. Write on change, not per event. `package_state` entries
  never enter the model's message view. A package that never calls `set` adds no writes, and a
  session no package or `session.opened` hook cares about reads nothing extra.
- **Ordering.** The session serializes its appends, so a `set` from a hook or background task that
  overlaps a run's own append is placed after it and nothing is orphaned.

**Per-session log.** `prism.state.log(key)` returns a `SessionLog<T>` for one package and key (needs
`session-state`). Unlike `state.session`, records never overwrite each other: `append(session, value)`
persists one record and `entries(session)` returns the branch's records in append order
(synchronously, like `state.session.get`, and throwing `state_not_ready` before the branch is read).
The same JSON-only, 64 KiB, and redaction rules apply, and each `append` is one store entry, so the
write-cost guidance above applies to a log too. A fork carries the records up to the fork point and
later appends stay on the branch that made them. Only records tagged `op: "append"` join the log: an
entry from before 0.13 (no `op`) reads as a `state.session` value. Each record is one `package_state`
entry on the branch, so a host that reads `session.entries()` sees the same records — which is how a
consumer without the package's `SessionContext` (the memory fabric's observational source, a
projection) folds a package's log. Reach for a log when a package
needs history — observations, an audit trail — rather than one current value.

`prism.state.agent(key, initial)` is process memory for the agent's lifetime (`get()` / `set(value)`),
and it resets to `initial` when the package is disposed. Declaring a key twice in one package throws.

**Background tasks.** `session.background(name, task)` (needs the `background` capability) runs
`task(signal)` and reports it as `background.started`, then `background.completed` or
`background.failed`. `session.close()` waits for tracked tasks up to `limits.backgroundSettleMs`
(default 5,000 ms; `0` aborts at once), then aborts the rest through their `signal`, reports each
`background.failed` with reason `aborted`, and returns. A task that ignores its signal cannot hold
`close()`. A closing session takes no new tasks. Task errors are redacted. `backgroundSettleMs` is
agent-wide: a per-run value is ignored.

When a session closes, the hooks it registered on the shared bus (its guardrail packs) are removed.

### Tools, skills, providers, and commands

Packages never receive a registry, only the owner-bound registrars above. The agent merges what they
register with the host's own `AgentConfig.tools` and `skills` and reads that merged view everywhere
(dispatch, approval, the run bundle, and the durable fingerprint), so `agent.config` stays exactly
what the host passed. A host-supplied registry is never mutated. Every `createAgent` call loads its
packages again, so a `PackageInstance` is reusable across agents and a config cloned from
`agent.config` does not collide with itself.

- **Tool sources.** <a id="tool-sources"></a>A package whose tools change after `setup` (an MCP server's
  live list, a child process that can exit) registers `tools.source(() => tools)` instead of calling
  `register` per tool. Each run calls every source once, when it snapshots its tools, and keeps that set to
  its end; a change applies at the next run. Each answered tool is checked like `register`: a tool without
  a name or `execute`, with invalid `effects` or `timeoutMs`, or whose name is taken (a registered tool, a
  host tool, `load_skill`, or an earlier source's tool) is dropped with one `warn` status note, and a source
  that throws adds no tools that run plus one note. It never fails a run. Source tools are owned by the
  package, appear in `agent.tools`, `inspect()`, and `tools.list()`, pass the same `tool.call` gate, and
  `disable.tools` removes them by name at each snapshot; with a source registered, a `disable.tools` name
  nothing carries yet is kept instead of failing the load with `unknown_disable_id`. They stay out of the
  durable-run fingerprint, so a list change does not stop a suspended run from resuming; the resumed run
  gets its checkpointed grant intersected with what the sources supply then. Cost: one synchronous call per
  source per run start (and per `agent.tools` read); nothing when no package registers a source.
- **Tool visibility.** `when(session)` runs once per turn for each tool that has one, at the same
  point `RunOptions.tools` narrows the turn, so the default loop and a custom loop behave alike. A
  hidden tool is not advertised and is not callable unless `allowHiddenToolCalls` is set. A throwing
  or falsy predicate hides the tool. Predicates must be synchronous and cheap. A package tool's
  `context.session` is the view for its own package, so `background` is capability-checked there too.
- **Skills.** A host that passes an array of skills keeps an array: package skills activate with
  them. A host that passes a `SkillRegistry` keeps a registry, and skills activate on demand as before.
- **Commands.** `agent.commands.list()` returns `{ name, description, package }`.
  `agent.commands.run(name, args, { session })` validates `args` against the command's `args` schema
  (no schema means no arguments), then calls `run(args, { session, host, agent })`. `session` is the
  `SessionContext` for the command's own package, and `host` has the same `host-ui` check as
  `PackageAPI.host`, with `package` and `sessionId` stamped by the kernel. `PackageCommand` replaces
  the retired 0.12 command shape; `run(args, { session, host, agent })` is the only context a command
  gets, and the host-driver seam it used to carry is gone.
- **Credentials.** `credentials.resolve` returns the value to the package and adds it to the agent's
  secret set, so events, status notes, logs, hook errors, and load errors redact it from then on.
  `credentials.store`/`delete` write through the same slot for a package that declares
  `credentials:write` — the OAuth refresh-token path — and a written value joins the set the same way.

### Writing a package skill

A package ships a skill when the job spans several tool calls, or needs a judgment that one tool description
cannot hold. A single-call tool whose description already says when and how needs no skill. A description is sent
on every request and a skill body only when it is loaded, so put "what this tool does" in the description and "how
to do the job" in the skill. Every skill body is a hypothesis: keep it thin, and ship it only if a paired
evaluation shows it helps.

Register a skill directory in `setup` and list it in `package.json` `files`:

```ts
prism.skills.addDir(fileURLToPath(new URL("../skills", import.meta.url)));
```

- **Name.** The package domain first, then the job: `web-research`, `delegating-work`. Lowercase letters, digits and
  hyphens, at most 64, and equal to the directory name (the [Agent Skills](https://agentskills.io/specification)
  rule; the kernel parser accepts more, the gate does not). No two packages ship the same name.
- **Description.** When to use it, then what it covers, in at most 300 bytes. It is the skill's one catalog line.
- **Body.** A short procedure, the decision points, how to recover from a failure, and when to stop, in at most
  8 KiB. Put detail in `references/<topic>.md` beside `SKILL.md`.
- **`requiresTools`.** `metadata.prism-requires-tools: web_fetch web_search`, a space-separated list. A request
  whose tool list lacks any of them hides the skill instead of failing the run (see
  [Tools](tools.md#skills-that-need-tools)). Name only tools that are always present, and only ones this package or
  a package it declares in `requires.packages` registers.
- **Optional tools.** A tool outside `requiresTools` may be backticked only under a heading of the form
  ``If `web_extract` is available``, so the section is inert text when the tool is off.
- **Never.** A secret or an `env:` / `keyring:` ref, a URL to a private system, or a host product opinion.

`scripts/package-skills-conformance.mjs` enforces this on the real packages (it runs in `release:gate`). It builds
each package that ships skills on a mock-provider agent under its fullest test config, and fails a skill that does
not parse, is over a cap, requires an unregistered tool, names a retired tool (`scripts/retired-tool-names.json`) or
an unregistered one, uses an optional tool outside its heading, is missing from `files`, repeats another package's
name, or holds a secret-shaped string. It also fails when the reference host's fullest agent lists more than 16
catalog entries or 3,072 bytes. A package that ships skills and has no fixture in the script fails too. The Hermes
office skills that `tools-work` vendors are the one recorded size exception: their bytes stay pinned to
`vendor-lock.json`, and the package declares their `requiresTools` in code.

### `disable`

`createAgent({ disable: { tools, hooks, commands, skills, packages } })` removes contributions by id after every
package has run `setup`, so no package can re-add one. Tool and skill ids are names (the host's own
count as well as packages'), command ids are names, and hook ids are registration ids
(`@acme/audit:tool.completed`, or `@acme/audit:tool.call#gate`). A disabled hook is not registered, a
disabled tool is neither advertised nor callable, and an id that nothing carries fails the load with
`unknown_disable_id`, so a typo cannot leave a contribution active.

`disable.packages` names listed packages that never load. The loader removes them before ordering, so
a disabled package's `setup` never runs: it registers no tool, hook, provider or service, claims no slot,
spawns nothing, reads no credential, and has no `onDispose` to run. A package that `requires.packages` a
disabled one fails with `missing_package`, and one that `requires.services` a service only the disabled
package provides fails with `missing_service`, as if it were absent. `inspect()` lists the package with
status `disabled`, and `packages.instances([name])` throws `package_disabled`.

```ts
createAgent({ packages: [store(), coding()], disable: { packages: ["@arnilo/prism-extensions/store-sqlite"] } });
agent.inspect().disabled.packages; // ["@arnilo/prism-extensions/store-sqlite"]
```

### Inspecting an agent

`agent.inspect()` returns a snapshot of what loaded, built from the loader's records with no I/O.

```ts
const view = agent.inspect();
view.hooks["tool.call"]; // [{ id: "@acme/audit:tool.call", owner: "@acme/audit", priority: 0 }, { id: "host:tool.call", … }]
view.slots.loop;         // "kernel" | a package name | "host"
```

| Field | Holds |
| --- | --- |
| `packages` | `{ name, version, capabilities, optional, status, source, configSources, config }` in load order. `source` is `code` (the host listed it), `manifest:user`, or `manifest:project` (`loadManifest` built it). `status` is `loaded`; `skipped` for an `optional` instance whose `setup` threw (it holds no contribution); or `disabled` for one `disable.packages` named (its `setup` never ran). `configSources` maps each key to `default`, `manifest`, `code`, or `host`. |
| `tools`, `skills`, `commands` | `{ name, package }`, where `package` is `host` for the host's own. A disabled host tool or skill is not listed. |
| `hooks` | Per hook name, registrations in execution order (`{ id, owner, priority }`). A session's own guardrail-pack hooks are not listed. |
| `slots` | Per slot, its owner: `kernel` (the default), a package name, or `host`. |
| `disabled` | The ids named in `AgentConfig.disable`. Every one took effect, or the load would have failed. |
| `statusNotes` | `{ package, level, message, at }`, including `skipped: …` notes. |

The result is a deep-frozen plain JSON object: it round-trips through `JSON.stringify`, and a later
change does not alter an earlier snapshot. A secret config field shows its `env:` / `keyring:` ref,
never a resolved value, and the agent's redactor (plus every value `credentials.resolve` returned)
masks anything else, such as a secret that sits in a non-secret field or a status note.

### Capabilities

Declared capabilities are enforced on the SDK-mediated members; they document intent and gate SDK
access. They are not a process sandbox. A call without the capability throws `PackageLoadError`
`capability_missing`, naming the member and the capability.

A package whose parts a host can turn off may also define `capabilitiesFor(config)`. The loader calls it once per
instance with the validated config (defaults applied), and the instance holds only the capabilities it returns, which is
also what `inspect().packages[].capabilities` reports. `capabilitiesFor` can only narrow: the result must be a
subset of `capabilities` (the set a manifest records), so a capability outside it, a result that is not an array, or a throw fails the
load with `definition_invalid`. Defining `capabilitiesFor` without `capabilities` is `definition_invalid` too.
The narrowing applies the same way to a package `loadManifest` loads and to one `packageConformance` tests.
`@arnilo/prism-memory-system` uses it so that a component turned off declares nothing.

| Capability | Gates |
| --- | --- |
| `slot:loop`, `slot:compaction`, `slot:store`, `slot:credentials` | `slots.<slot>.provide` |
| `host-ui` | `host.ui.request` |
| `background` | `SessionContext.background` |
| `models` | `models.client`, `models.embeddings`, `models.decisions` |
| `credentials` | `credentials.resolve` |
| `credentials:write` | `credentials.store`, `credentials.delete` (both are `undefined` without it) |
| `sessions` | `sessions.open` |
| `packages` | `config` in `packages.instances` results (another package's resolved config; `undefined` without it) |
| `session-state` | `state.session`, `state.log`, `SessionContext.entries` |

### Errors

Besides the configuration codes below, `PackageLoadError.code` is one of `definition_invalid`,
`kernel_api`, `kernel_range`, `missing_package`, `missing_service`, `service_conflict`, `dependency_cycle`,
`duplicate_package`, `capability_missing`, `setup_failed`, `tool_conflict`, `skill_conflict`,
`skill_too_large`, `provider_conflict`, `command_conflict`, `unknown_command`, `command_args_invalid`,
`unknown_disable_id`, `state_not_json`, `state_too_large`, and `state_not_ready`. A slot conflict stays
`SlotConflictError`, and a slot assigned to a package that did not provide it is `UnknownSlotOwnerError`. `setup_failed` carries a redacted message and does not keep the raw
third-party `cause`.

A package that fills the `loop` slot with a vendor coding-agent binary is built with the [driver kit](drivers.md) rather than by hand.

## Configuration

### What it does

A package declares a `config` JSON Schema. Before `setup` runs, the kernel resolves that package's
config from three layers, validates the result against the schema, and applies schema defaults. The
package gets one validated, JSON-only object. It never sees another package's config.

Layers, lowest precedence first:

1. schema `default` values
2. the manifest layer: the config of an instance `@arnilo/prism/manifest`'s `loadManifest` built
3. the code layer: the config a listed instance carries (`coding({ root })`)
4. `AgentConfig.packageConfig[<package name>]`

An instance has either the manifest layer or the code layer, never both. See [manifest.md](manifest.md).

Objects deep-merge and arrays and scalars replace. For each top-level key the kernel records where
the winning value came from (`default`, `manifest`, `code`, or `host`), so `agent.inspect()` can show config
sources without showing values.

A package with no `config` schema accepts no config: any supplied key fails closed.

### Inputs / request

The schema is a small, explicit subset of JSON Schema. The kernel has no runtime dependency and
rejects every keyword it does not implement, so a schema can never pass a check it did not get.

| Keyword | Notes |
| --- | --- |
| `type` | One of `string`, `number`, `integer`, `boolean`, `object`, `array`, `null`. A single value, not an array. |
| `properties`, `required` | Declared keys. `required` is checked after defaults. |
| `additionalProperties` | `false` (the default), `true`, or a schema for undeclared keys. |
| `items` | A single schema, applied to every element. `minItems` and `maxItems` bound the length. |
| `enum`, `const` | Compared by JSON equality. |
| `default` | Applied when the key is absent. It must itself satisfy the schema. |
| `minimum`, `maximum` | Inclusive, for numbers. |
| `minLength`, `maxLength` | For strings. |
| `pattern` | At most 256 characters, matched with the `u` flag. A string over 4,096 characters is refused without running the pattern, so a schema cannot become a ReDoS vector. |
| `oneOf`, `anyOf` | Exactly one, or at least one, branch must match. |
| `title`, `description` | Annotations. |
| `x-prism-secret` | `true` marks a string field that holds a credential ref (below). |
| `x-prism-stability` | `contract` or `tuning`; documentation only, ignored by validation (a package README explains it). |
| `x-prism-authority` | `true` marks a top-level key that grants authority: only host, code, or user scope may set it (below). Allowed only on a direct child of the root `properties`. |
| `examples` | An array of sample values; documentation only. `packageConformance` uses `examples[0]` for an `x-prism-authority` key with no `default`. |

Not supported, and rejected with `config_schema_unsupported`: `$ref` and `$defs`,
`patternProperties`, `allOf`, `not`, `if`/`then`/`else`, `format`, `uniqueItems`, `multipleOf`,
`exclusiveMinimum`/`exclusiveMaximum`, `minProperties`/`maxProperties`, `dependencies`, an
array-valued `type`, tuple-form `items`, and any other `x-*` key beyond the three above. `x-prism-authority` below the top level, or with a non-boolean value, gets the same code. A malformed supported keyword
(for example `"minLength": -1`) gets the same code.

Config is JSON only. A function, class instance, symbol, bigint, non-finite number, or cyclic value
is `config_invalid`, and so is a `__proto__`, `constructor`, or `prototype` key. An `undefined`
object property counts as absent, as it does for `JSON.stringify`. Options that cannot be JSON (a
fetcher, a callback, a credential function) are bound by the package's own factory closure, for
example `wiki({ fetch })`, not passed through config.

### Outputs / response / errors

`createAgent` fails closed with a `PackageLoadError`. Its `code` is stable, `package` names the
package, and `path` is a JSON pointer into the config.

| `code` | When |
| --- | --- |
| `config_unknown_key` | A key the schema does not declare, at any depth where `additionalProperties` is `false`. |
| `config_invalid` | A type, enum, const, range, length, pattern, `required`, or shape violation, or a non-JSON value. |
| `secret_literal` | A value in an `x-prism-secret` field that is not an `env:` or `keyring:` ref. |
| `config_schema_unsupported` | The package's schema uses a keyword outside the subset. |
| `config_scope_denied` | The project manifest set a key the schema marks `x-prism-authority`. The check runs after validation, before `setup`, and names the key, never the value. |

Messages name the path and the rule, never the value. A literal secret is not in the message, the
`path`, or `JSON.stringify(error)`.

### Request/response example

```ts
const config = {
  type: "object",
  properties: {
    backend: { type: "string", enum: ["brave", "exa"], default: "brave" },
    apiKey: { type: "string", "x-prism-secret": true },
  },
  required: ["apiKey"],
} satisfies JsonSchema;

// packageConfig: { "@acme/web": { apiKey: "env:SEARCH_KEY" } }
//   → { backend: "brave", apiKey: "env:SEARCH_KEY" }, sources { backend: "default", apiKey: "host" }
// packageConfig: { "@acme/web": { apiKey: "sk-live-…" } }
//   → PackageLoadError { code: "secret_literal", path: "/apiKey" }
// packageConfig: { "@acme/web": { apiKey: "env:SEARCH_KEY", bakend: "exa" } }
//   → PackageLoadError { code: "config_unknown_key" }
```

### Extension and configuration notes

- A field that holds a credential sets `"x-prism-secret": true` and has type `string`. Accepted
  refs match `^(env|keyring):[A-Za-z0-9_.\-/]+$`. The package resolves the ref at use time through
  the credentials slot; the value never enters config.
- A `default` for a secret field must be a ref too.
- **Authority comes only from host or user scope.** Fields that grant authority — allow-lists, trust
  lists, approval modes, sandbox and guard switches, roots, egress allowances, commands and their
  arguments, storage locations, and credential env maps — come only from host code, a code instance, or
  the user manifest, never from the project directory. A package marks each such top-level key
  `"x-prism-authority": true`. The loader refuses the key when the project manifest layer sets it
  (`config_scope_denied`), even when a host value for the same object key wins the merge, so a host
  part cannot launder a project part. `prism config --project` refuses it before writing and points to
  `--user`. Mark the top-level key that holds a nested authority field: provenance is per top-level key.
  `packageConformance` checks the rule (`authority_fields_refused_from_project`) with the key's
  `default` or `examples[0]`, so a marked key needs one of them.
- Config is validated once per `createAgent`, in time linear in its size. A schema object is
  checked and compiled once and cached, so reusing one definition across agents costs nothing.

### Security and performance notes

- Config, the source map, and errors carry paths and rules, never values.
- A literal secret is rejected before any package code runs.
- Validation bounds the schema depth (32), the value depth (64), the pattern length, and the
  length of a string tested against a pattern.

### Related APIs

- `PackageLoadError`, `PackageLoadErrorCode`, and `JsonSchema`, exported from `@arnilo/prism`.
- [Slots](slots.md): the `credentials` slot resolves the refs that secret fields hold.
- [Hooks](hooks.md): the hook catalog, registration ids, and the session, status, and background events.
- `agent.inspect()`, `agent.commands`, and `agent.dispose()` on the `Agent` returned by `createAgent`.
- `examples/define-package.ts`: two packages, state across a fork and a reopen, a background task, and `inspect()`.

## Frozen surface

A rename, addition, or removal fails `src/__tests__/package-api-freeze.test.ts`, and the failure names this page.

`PackageAPI` members: `name`, `config`, `configSources`, `ceilings`, `packages`, `hooks`, `slots`, `tools`, `skills`, `providers`, `commands`, `models`, `credentials`, `state`, `services`, `sessions`, `host`, `events`, `status`, `log`, `onDispose`.

`Capability`: `models`, `host-ui`, `session-state`, `background`, `credentials`, `credentials:write`, `sessions`, `packages`, `slot:loop`, `slot:compaction`, `slot:store`, `slot:credentials`.

`AgentConfig` package fields: `packages`, `packageConfig`, `disable`.

`PackageLoadError` codes: `config_unknown_key`, `config_invalid`, `secret_literal`, `config_schema_unsupported`, `config_scope_denied`, `definition_invalid`, `kernel_api`, `kernel_range`, `missing_package`, `missing_service`, `service_conflict`, `dependency_cycle`, `duplicate_package`, `capability_missing`, `setup_failed`, `tool_conflict`, `skill_conflict`, `skill_too_large`, `provider_conflict`, `command_conflict`, `unknown_command`, `command_args_invalid`, `unknown_disable_id`, `state_not_json`, `state_too_large`, `external_state_limit`, `state_not_ready`, `unknown_package`, `package_disabled`, `self_instance`, `registration_closed`.
