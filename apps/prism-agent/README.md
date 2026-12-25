# Prism Agent

A private reference host for testing and proof. It shows that a realistic headless, multi-agent host can be built from published packages and public APIs alone, and it finds SDK gaps before the 0.13.0 freeze. It is **not an API**: its agents, prompts, and config belong to it and can change at any time. Hosts copy from it; they never depend on it.

The walkthrough below follows the roadmap's host layout rule (§2.13.1): the SDK kernel, native packages and host libraries, and the host each own a different kind of decision.

## Where things go

| Layer | In this repo | A thing belongs here when |
| --- | --- | --- |
| **SDK kernel** (`@arnilo/prism`) | the loop, hooks, slots, sessions, store, events, host port, driver kit | the default loop or the package system cannot work without it |
| **Native packages and host libraries** | `tools-coding`, `tools-research`, `memory-*`, `approval`, `workflows`, `driver-process`, `remote`, `headless`, `acp`, `channels` | any harness or host could want it, whatever the product |
| **The host** | `apps/prism-agent/` — which agents exist, their package sets, the workflow and gates, routing, vendor adapters, deployment | it is an opinion about one product |

Nothing sits between the host and the SDK. The host imports only `@arnilo/prism`, its public subpaths, and published packages; a repo test (`reference_host_imports_only_public_surface`) fails closed on anything else, including the retired flat 0.12 names.

## The agents and their packages

Every agent is one `createAgent` call with a package list. The host code for each agent lives in `src/host/`:

| Agent | Source | Why it has these packages |
| --- | --- | --- |
| orchestrator | [`src/host/orchestrator.ts`](src/host/orchestrator.ts) | `workflows` for the graph, `delegate` for a research child (a tool-less session linked to the calling session, stored in the shared SQLite file), and one `definePackage` that registers the host's `build` command |
| coding | [`src/host/coding.ts`](src/host/coding.ts) | `tools-coding` to edit the workspace, `approval` to gate writes, `context-files` and `hooks-json` for repo context, `context-engineering` for accounting, and `memory-system` as the compaction system (session memory: STM on every session); with `memory` set, the same package adds long-term memory; with `compaction: "llm"`, `@arnilo/prism-extensions/compaction` and folding instead (and `@arnilo/prism-knowledge/wiki` when `ontology` is on, with or without `memory`) |
| research | [`src/host/research.ts`](src/host/research.ts) | `tools-web`, `tools-browser`, `tools-research` (the citation ledger and `run.end` check), session memory as the compaction system (or `@arnilo/prism-extensions/compaction` with folding under `compaction: "llm"`), and accounting with a 20% block cap; `memory-rag` only when `embeddings` is set, and long-term memory only when `memory` is set. Its browser tools take `web.egress` too, and deny every navigation until it has `proxies`. Without per-tenant proxies, `toolsBrowser(...)` in `src/host/research.ts` must be given `containedProxy` (production) or `directEgress: true` (local development) to browse |
| external | [`src/host/external.ts`](src/host/external.ts) | a host-owned adapter over `driver-process`, for a vendor CLI the host does not control |
| remote | [`src/host/remote.ts`](src/host/remote.ts) | `connectAgent`, reaching a worker served from a second process |

The coding worker, in full shape:

```ts
import { createAgent } from "@arnilo/prism";
import { approvalPackage } from "@arnilo/prism-extensions/approval";
import { sqliteStore } from "@arnilo/prism-extensions/store-sqlite";
import { toolsCoding } from "@arnilo/prism-tools/coding";

const agent = await createAgent({
  name: "coding",
  model: config.models.coding,
  principal: { kind: "user", id: "prism-agent" },
  ownership: { tenantId: "prism-agent", userId: "prism-agent" },
  packages: [
    sqliteStore({ path: config.storePath }),
    toolsCoding({ root: config.workspace, principal: { id: "prism-agent" } }),
    approvalPackage({ mode: config.approval }),
    memorySystem({ enabled: true }), // session memory: STM records and compacts every session
  ],
});
```

One compaction system runs per agent: session memory by default, or `@arnilo/prism-extensions/compaction` under `compaction: "llm"`. Listing both fails `createAgent`. The orchestrator registers the build graph as a host command, not a model-visible tool:

```ts
import { createAgent, definePackage } from "@arnilo/prism";
import workflows, { workflowCommand } from "@arnilo/prism-extensions/workflows";

const orchestrator = await createAgent({
  name: "orchestrator",
  model: config.models.orchestrator,
  packages: [
    workflows,
    definePackage({
      name: "@prism-agent/build-command",
      version: "0.0.0",
      requires: { api: 2 },
      setup: (prism) => {
        prism.commands.register(workflowCommand(prism, "build", () => buildWorkflow(config, workers)));
      },
    }),
  ],
});
```

Config is refs, paths, and modes only. Its JSON Schema is [`src/host/config-schema.ts`](src/host/config-schema.ts); `loadHostConfig` ([`src/host/config.ts`](src/host/config.ts)) loads and checks it through `@arnilo/prism-hosts/kit` (`defineHostConfig` / `loadHostConfig`), and `writeHostConfigSchema` writes [`prism-agent.schema.json`](prism-agent.schema.json). Save this example as a host-owned file beside the workspace, for example `/srv/prism/prism-agent.json`. Relative paths in the file (`storePath`, `workspace`, `external.profilesRoot`, and a binary given as a path) resolve against the file's directory, not the process working directory, so the example works from any cwd. A bare binary name (`"stream-cli"`) stays a `PATH` lookup.

For editor completion and checks, point `$schema` at [`prism-agent.schema.json`](prism-agent.schema.json) (the app is private, so use its repo path). The file is generated from the schema module by `bun apps/prism-agent/scripts/write-config-schema.ts`; a test fails when it is stale. The loader ignores `$schema`.

```jsonc
{
  "$schema": "/abs/path/to/prism/apps/prism-agent/prism-agent.schema.json",
  "models": {
    "orchestrator": { "provider": "anthropic", "model": "claude-sonnet-4" },
    "coding": { "provider": "anthropic", "model": "claude-sonnet-4" },
    "research": { "provider": "openai", "model": "gpt-5" }
  },
  "storePath": ".prism/sessions.db",
  "workspace": "./workspace",
  "approval": "ask",
  "web": { "backend": "brave", "apiKey": "env:PRISM_WEB_API_KEY" },
  "gate": { "command": ["bun", "test"], "timeoutMs": 900000 },
  "schedule": { "tz": "UTC", "brief": { "cron": "0 9 * * *", "prompt": "Write the morning brief." } }
}
```

`web.apiKey` is a reference (`env:` or `keyring:`), never a literal. The host passes a literal through so the package's own ref-only check rejects it — the config loader does not re-implement that check.

`web.backend` accepts every `tools-web` backend name (`brave`, `exa`, `firecrawl`, `obscura`, `native`, `searxng`,
`tavily`, `kagi`): the host schema reads the enum from the package's own config schema, so a new backend needs no host
edit. `web` also takes `searxngOrigin` for a self-hosted instance, and three optional blocks passed
straight to the package:

| Field | Type | Description |
| --- | --- | --- |
| `web.fetch` | `{ backend?: "native" \| "firecrawl" \| "off", apiKey?: ref }` | The fetch half when `backend` is a keyed search backend. Unset means the package default, the keyless `native` backend, so the research worker can read what it searches for. |
| `web.egress` | `{ allow?, block?, allowCidrs?, denyCidrs?, allowLoopback?, allowPrivate?, proxies? }` | The host's egress policy for search results, every fetch path and the browser: hosts, address ranges, and a proxy per tenant. The browser navigates only when `proxies` covers the session's tenant. The model cannot widen it. The fields are described in [host security](../../docs/host-security.md#egress-policy); `proxies.*.auth` is an `env:` or `keyring:` ref. |
| `web.cache` | `{ ttlSeconds: number, maxEntries?: number, maxBytes?: number }` | Opt-in per-session page cache. Off unless present; entries are dropped when the session closes and never persisted. |

`sessionLimits` (`{ maxCost?, maxTotalTokens?, maxRuns?, deadline? }`, each `null` to disable) is a budget across
every run of one session, on every worker, that survives a restart (`AgentConfig.sessionLimits`). Unset by default:
each run keeps only its own limits. It is the spend guard for long jobs, where run limits may be `null`. The loader
checks its keys; `createAgent` validates the values and fails closed.

`sandbox` (`"none" | "native" | "docker" | "e2b"`, default `"none"`) is the coding worker's shell and file backend,
passed to `tools-coding`'s `sandbox`; `e2b` (`{ apiKey: ref, template? }`) carries the key ref for `"e2b"`. `"native"`
needs the platform's `unshare` support; a backend the package cannot build withholds `shell` with a warning instead of
running it on the host. `"docker"` is refused at start: it needs a host-built runner and digest-pinned image, which this
host does not wire. `approval: "auto"` with `sandbox: "none"` runs every tool on the host without a prompt, so the
coding worker refuses to start (`HostStartError`, exit 2) unless the config also sets `allowUnsandboxedAuto: true`:

```jsonc
{ "approval": "auto", "sandbox": "e2b", "e2b": { "apiKey": "env:E2B_API_KEY" } }
```

`hooks` (`{ allowCommands?: { [command]: pin }, env?: { [name]: ref } }`) is the trust for the workspace's
`.prism/hooks.json`, which the coding worker reads for hook definitions only. A pin is
`hookCommandHash(handler, { cwd: workspace })` from `@arnilo/prism-extensions/hooks-json`; it covers the argv and the
bytes of any workspace script it names, so an edited script stops running. `env` values are `env:` / `keyring:` refs.
The coding worker does not start (`HostStartError`) when the workspace file itself sets `allowCommands` or `env`, or
when it runs a command with no matching pin; the error names the command and the `hooks.allowCommands` entry to add.
A cloned repository, or a model with `approval: "edits"` that writes the file, therefore cannot run a command.
`"all"` is not accepted here.

`manifest` (`{ project?: "ask" | "skip" | "trust" }`, default `"ask"`) controls project manifest trust. Every
agent factory (coding, research, orchestrator) calls `loadManifest({ root: config.workspace, policy, trustProject })`
from `@arnilo/prism/manifest` and appends the returned packages to its coded packages, once per agent start;
with no manifest the load adds nothing. The user scope (`$PRISM_HOME/packages.json`, else
`~/.prism/packages.json`) always loads. The project scope (`<workspace>/.prism/packages.json`) loads only
when `trustProject` answers true. The user's package policy (`$PRISM_HOME/policy.json`) applies to both scopes; a
refused package fails the start as `policy_denied`:

- `"ask"` (default): with a host UI (`deps.host.ui` or `deps.ui`), a `confirm` prompt shows the project
  manifest path and each package's kind (`install` or `override`), version, capabilities, config key names,
  `disabled`/`optional` flags, and the slot assignments — never config values. A `true` answer is remembered
  in `createTrustStore()` (`<PRISM_HOME>/trust.json`, keyed on the project real path and manifest digest).
  Without a host UI the project scope is skipped.
- `"skip"`: skips the project scope without asking.
- `"trust"`: loads the project scope without asking. It comes only from the host config, which must sit
  outside the workspace (`readHostConfig` refuses one inside it); the workspace manifest cannot set it.

A manifest entry naming a package the host already lists in code is refused at start with `HostStartError`
naming the package.

The schema refuses an unknown key at any level (a typo in `approval` or `hooks` fails the start instead of being
ignored) and checks types and enums; errors read `prism-agent config <field> <reason>` and exit 2. `web.egress` and
`web.cache` reuse the package's schema; other range checks stay with the package, which fails the package load with a
field-naming error. The research worker follows the host's `approval` mode; under `ask` its allow-list
(`web_fetch`, `web_search`, `rag_search`, `cite`, `memory.recall`, `memory.read`) runs without a prompt, and `deny` refuses
those too. It has no shell, so the unsandboxed-`auto` acknowledgement is a coding-worker rule only. Obscura's native
`obscura_fetch`/`obscura_scrape` stay unregistered (`nativeTools: false`), so a host that configures Obscura gets the same two web
tools as every other backend.

## Memory

> The default coding and research workers load `@arnilo/prism-memory-system` (stable since 0.14.0) as their compaction
> system: session memory. `memory` adds its long-term memory (`ltm`, experimental), with rehearsal off. `ontology`
> and `embeddings` load `@arnilo/prism-knowledge` (experimental): the wiki, and `memory-rag` with `rag_search` on the
> research worker.

`memory: "conversational"` (off by default) installs `@arnilo/prism-memory-system` on the research and
coding workers with long-term memory on the conversational preset (`ltm: { preset }`). The preset archives each completed exchange verbatim,
injects recalled exchanges for the turn's task, enables `memory.recall`/`memory.read`, and makes no
write-path model or embedding call; retrieval is lexical. `memory.recall` and `memory.read` join the
research worker's prompt-free allow-list; `memory.forget` and the other writes still ask.

`memory: "coding"` selects the coding preset: the same exchange archive and read tools, plus a
standing-decision kind. A user turn with a lasting-rule cue (`from now on`, `always`, `we decided`,
`use X instead of Y`, `no, do X`) is captured as a **proposed** decision and never silently active;
the host UI asks once to confirm it, and use across two sessions can also activate it. Active project
decisions take the pinned-core slice (decisions first, then preferences), and path-scoped decisions
reach the turn through at most three path cues. The option makes no decision-model or other
generative write call; a decision model is opt-in plan 202 Task 12.

**Skill graduation** (plan 220 Task 3). With `memory` set, the coding worker lists `<workspace>/.prism/skills` in
`skills.dirs` (created at start) and provides the memory system's accept handler (`memory.system.onSkillAccepted`,
`src/host/skills.ts`). `memory:skills:propose` shows each mature procedure's `SKILL.md` draft through the host UI; on
accept the host writes `<workspace>/.prism/skills/<name>/SKILL.md`. It refuses a name an effective skill or an existing
directory already has (`skill_conflict`, nothing overwritten) and any name outside `[a-z0-9-]`. The new skill joins the
catalog when the host reloads the agent at the next idle point (the end of a run with no other run active), never
mid-run; a new agent reads the directory too. Removing a skill is deleting its directory; forgetting the procedure in
memory leaves the skill in place.

`ontology: true` (off by default) adds `@arnilo/prism-knowledge/wiki` on the research and coding workers. The wiki
is knowledge outside memory: it keeps concepts, claims and ingested sources in its own store under
`<workspace>/.prism/wiki`, and with `memory` on it reads the fabric's notes read-only (`memory.ltm`). A
background pass consolidates that evidence into concepts that cite it, `wiki.search` returns concepts
with their cited claims, `wiki.read` drills down, and `wiki_ingest` stages sources under the wiki's root.
Forgetting a cited memory note removes the claims that rested on it. The pass is extra model calls: it
runs on `ontologyModel` (a model ref, never a key) when the config names one and on the worker's own
model otherwise. The host adds the package and nothing else. The wiki is unmeasured, which is why it is
not the default.

`compaction` picks the workers' compaction system; one runs per agent. `"session-memory"` (the default) lists the memory
system with every session on (`enabled: true`): STM records the session and is the only compaction, on its two triggers.
`memory` adds long-term memory to it, with rehearsal off until memory beyond the session is worked on. `"llm"` opts into LLM compaction
(`@arnilo/prism-extensions/compaction`) with tool-result folding; the memory system then loads only with `memory`, and
only records and recalls (`context: { compaction: false }`).

The markdown store lives under `<dirname(storePath)>/memory`, inside the host's data directory, and
the fabric jails it to that `tools.root`. Exchanges are shared by every session on one store: the
fabric takes its tenant from `scopes.tenantId` (default `prism`) and its user scope from a fixed
`user` resource id, not from the session principal. A host that serves several principals therefore
keeps one store, and one tenant, per principal. The option is a storage decision, which is why the
default is off; plan 202 owns the safety verdict.

## Context management

Both workers size their gates from one table, [`src/host/context-budgets.ts`](src/host/context-budgets.ts).
A key is `provider/model`; the number is the effective input budget measured by plan 194 Task 6, and
the entry's comment names its evidence file.

| Model | Measured budget | Fold batch (`clearAtLeastTokens`) | Compaction trigger | Session memory `compactAfterRun` (`compaction: "session-memory"`) |
| --- | ---: | ---: | --- | --- |
| `opencode-go/mimo-v2.5` | 96,000 | 9,600 (10%) | `threshold_tokens` 96,000 | `{ maxTokens: 96,000 }` |

An unlisted model gets `input_ratio` 0.6 of its input cap, the package's 4,096-token fold batch, and
one `info` status note per agent. The coding worker uses the `coding` compaction profile; the research
worker uses `default` and caps injected blocks at 20% of the input cap. Add a measured row before a
release pins a new model.

The fold rewrites old tool results only when the pending batch reaches `clearAtLeastTokens`, so the
provider prefix holds between batches. Cost: one cache miss per fold batch and one per compaction
(the compaction slot's summary call, or the kernel's deterministic compactor); requests between
those points reuse the prefix.

## The workflow graph

[`src/host/workflow.ts`](src/host/workflow.ts) is one declarative graph: a research brief, a `fanOut` across the coding, external, and remote workers, a deterministic `gateNode`, a `humanGate`, and a report. No engine lives in the host.

```ts
import { agentNode, defineWorkflow, fanOut, gateNode, humanGate } from "@arnilo/prism-extensions/workflows";

const graph = defineWorkflow({
  id: "prism-agent.build",
  revision: "1",
  limits: { maxSupersteps: 24 },
  nodes: {
    brief: agentNode({ agent: workers.research, input: () => "Write the research brief." }),
    slices: fanOut({
      items: () => ["coding", "external", "remote"],
      route: (item) => agentNode({ agent: sliceAgent(workers, item), input: () => `Implement the ${String(item)} slice.` }),
    }),
    tests: gateNode({ activation: "any", check: () => runGateCommand(config), onFail: "coding", maxIterations: 2 }),
    signoff: humanGate({ request: { kind: "confirm", title: "Ship the change?" }, onFail: "tests" }),
    report: agentNode({ agent: workers.research, input: () => "Write the report and cite the ledger." }),
  },
  edges: [
    ["brief", "slices"],
    ["slices", "tests"],
    ["tests", "coding"],
    ["coding", "tests"],
    ["tests", "signoff"],
    ["signoff", "report"],
  ],
});
```

The gate is a fixed argv from config, never a shell string and never model output. It runs asynchronously with `workspace` as its working directory, so scheduler leases, ACP stdio and the remote worker keep running while it does. `gate.timeoutMs` (default 600,000; 1,000–3,600,000) bounds it; the timeout or the run's abort kills its whole process group. Exit 0 passes; a spawn error, a non-zero exit, a timeout or an abort is a failed gate, and the `tests → coding → tests` back edge owns the retry (bounded by `maxIterations`). The host starts the graph by running its own `build` command on the orchestrator's session (`agent.commands.run("build", {}, { session })`); the graph is not a model-visible tool.

## External and remote workers

The **external worker** runs a vendor CLI through a host-owned adapter. That adapter ([`src/adapters/stream-cli.ts`](src/adapters/stream-cli.ts), a copy of the offline reference `examples/adapters/stream-cli.ts`) speaks the reference `stream-cli` JSONL wire, so `external.binary` must be a CLI that speaks it; it cannot drive a real vendor CLI such as `claude`, which is why the config example above leaves `external` out. The scenarios drive it with a scripted fake CLI. `createProfiles` must run first — a run without a lease fails `profile_invalid` — and the agent lists the store and the driver package, with no `loop:` or `store:` field:

```ts
import { createProfiles } from "@arnilo/prism/driver-kit";
import { adapterDriver, processDriver } from "@arnilo/prism-hosts/driver-process";

await createProfiles({ root: profilesRoot, driver: adapterDriver(hostStreamCli) }).create("external", {
  mode: "key",
  principal: "prism-agent",
});

const agent = await createAgent({
  name: "external",
  packages: [sqliteStore({ path: config.storePath }), processDriver(hostStreamCli)],
});
```

The **remote worker** is a second Bun process (`bin/remote-worker.ts`) that serves one agent over stdio with `serveAgent`. The host connects with `connectAgent` and lends its own `HostUi` and store:

```ts
import { connectAgent } from "@arnilo/prism-hosts/remote";

const agent = await connectAgent(
  {
    kind: "stdio",
    command: [process.execPath, REMOTE_WORKER_BIN],
    env: { PRISM_AGENT_CONFIG: configPath },
  },
  { host: { ui }, mirror: store, endpointId: REMOTE_ENDPOINT },
);
```

**Attribution.** Tools the remote process runs are gated by the remote's policy, so their events carry `origin.remote` and `executedBy: "external"` and never claim the host's gate. The host's own `tool.call` hook sees no event for them, which is how the scenarios prove the boundary. The host store mirrors the remote session one entry per completed message.

## HostUi routing

[`src/host/host-ui.ts`](src/host/host-ui.ts) routes every human request — an approval, a selection, a free-text input, a notice, a terminal request — through `routeHostUi`: the attached client, then a paired channel, then the fail-closed policy default.

```ts
import { policyDefault, routeHostUi } from "@arnilo/prism-hosts/headless";

const ui = routeHostUi([
  { name: "client", ui: client, kinds: ["confirm", "select", "input", "notify", "terminal"] },
  { name: "channel", ui: channel, kinds: ["confirm", "select", "input"] },
  policyDefault(),
]);
```

`secret` is in neither list: the credentials slot owns it, so no route ever sees a secret value. A request no route answers suspends the run durably, and an answer from any route resumes it. The answer log records route, kind, and status only — never a value.

## Serving over AG-UI

`prism-agent serve` serves the orchestrator, coding and research agents over `@arnilo/prism-hosts/ag-ui` on
`Bun.serve`, one route per agent:

```bash
prism-agent serve [--config <file>] [--port <n>]
```

`POST /ag-ui/orchestrator`, `POST /ag-ui/coding` and `POST /ag-ui/research` accept an AG-UI run body and a
bearer key. Each key is a secret ref (`env:NAME` or `keyring:name`; a literal is refused at load) mapped to
an ownership scope and principal:

```jsonc
{
  "serve": {
    "hostname": "127.0.0.1",
    "port": 8787,
    "keys": [
      { "key": "env:ACME_KEY", "tenantId": "acme", "userId": "ops" },
      { "key": "env:GLOBEX_KEY", "tenantId": "globex", "userId": "ops", "agents": ["coding"] }
    ]
  }
}
```

The server binds `127.0.0.1` unless `serve.hostname` sets another address; `--port` overrides `serve.port`
(default 8787). `GET /healthz` answers 200 while the process runs; `GET /readyz` answers 200 until the
lifecycle starts draining, then 503 with `{ "status": "draining" }`. On a loopback bind, the server also applies
the kit's Host/Origin gate.

Every request's `Authorization: Bearer <key>` is compared by `bearerMatches` (constant-time, against every
configured key). No or wrong key answers 401; a key whose `agents` list omits the route's agent answers 403.
A matched key's `{ tenantId, userId }` becomes the run's ownership scope and principal; the request body
cannot set either. With no `agents` field a key reaches all three agents. Agents are constructed once,
shared across requests, and carry no agent-level ownership, so sessions are scoped per key by the AG-UI
handler and its bounded session registry. Thread ids are still client-supplied: a second key asking for
another tenant's thread id gets the same 404 (`ERR_PRISM_AG_UI_NOT_FOUND`) as an absent thread. Approvals
suspend as AG-UI interrupts and resume through `session.resume` over the durable suspension. `agent.inspect()`
and config loading never print key values. `serve` creates one `HostLifecycle`; on `SIGTERM`/`SIGINT` the
command starts `drain()`, lets in-flight AG-UI runs finish (or aborts them with `host_draining` after the
bound), then closes the listener, the AG-UI handlers and the agents, and exits 0.

## Enterprise profile

`profile` is opt-in: `"default"` (the default) loads none of the enterprise packages or hooks. `"enterprise"` adds
three packages to the orchestrator, coding and research workers:

| Package | What it wires |
| --- | --- |
| `@arnilo/prism-extensions/governance` | Inline policy from the host config's `governance` block (real `GovernanceConfig` / `GovernanceRule` schema), with an in-memory audit ledger by default (`audit: { store: "memory" }`). `audit: { store: "service" }` keeps the ledger in the session file (`storePath`), where all agents append to one chain per tenant. Every tool call is evaluated and audited; a `deny` blocks the call and an `approval` outcome asks or suspends. |
| `@arnilo/prism-extensions/observability` | Observe handlers over the agent event catalog (`serviceName: "prism-agent"`). The package builds no exporter; the host drives spans itself. |
| `@arnilo/prism-extensions/guardrail-packs` | `output-secrets` with `{ stages: ["output", "tool_result"], action: "redact" }` and `injection-markers`. Secret-shaped material in model output and tool results is replaced with `[redacted:<rule id>]` before it reaches the transcript or next provider turn. |

```jsonc
{
  "profile": "enterprise",
  "sandbox": "native",
  "governance": {
    "rules": [
      { "tools": ["shell"], "outcome": "deny" },
      { "effects": ["external"], "outcome": "approval" },
      { "scopes": ["ops"], "tools": ["deploy"], "outcome": "allow" }
    ]
  }
}
```

The `governance` object is validated by the schema module (unknown keys and invalid outcomes are refused by
`loadHostConfig`; cross-field rule errors and an unreachable/invalid policy fail `createAgent` closed). When
`governance.rules` is omitted the profile policy defaults to `default: "allow"`, requires approval for `external`
and `network` effects, and denies `shell` when `sandbox` is `"none"`. Enterprise coding workers also require a
sandbox: start fails with `HostStartError` (`profile "enterprise" requires a coding sandbox`) unless `sandbox` is
`"native"` or `"e2b"` (the `"none"` default is refused at the coding factory, and `"e2b"` needs its `e2b.apiKey`
block, so a host config cannot disagree with the policy). The host config must live outside the workspace, so no profile, policy or sandbox setting can come from
the workspace or a project manifest.

Host telemetry setup is `createHostTelemetry()` in `src/host/profile.ts`. It creates
`createInMemoryTelemetry()` plus `createOpenTelemetryInstrumentation()` and exposes observer hooks; `startServeHost`
creates one when none is passed and returns it as `host.telemetry`. Spans carry `prism.run_id`; the server binds each
request's thread to the matched key's tenant, so `host.telemetry.runTenants[runId]` records the tenant context
until Plan 273 adds tenant span attributes. Governance audit records carry the tenant and user ownership on the
default memory ledger. The deterministic scenario uses the same wiring and asserts both.

`mcp`, `router` and `devtools` are optional profile entries, off unless their config section is present under
`profile: "enterprise"`:

- `mcp`: passed to `mcp(config)` on every agent (`@arnilo/prism-extensions/mcp`).
- `router`: passed to `modelRouter(config)` on every agent (`@arnilo/prism-extensions/model-router`).
- `devtools`: starts `@arnilo/prism-hosts/devtools` under `serve`; `{ agent?: "orchestrator" | "coding" | "research", hostname?, port?, token?, allowedHosts?, allowedOrigins?, keepAliveMs?, maxStalledMs?, maxPageSize? }`. `agent` defaults to `coding`; `token` is an `env:` ref. The inspector closes with the server.

**Cost.** Under `enterprise`, every tool call runs the governance rule match plus one audit append, the guardrail
pack scans model output and tool results (linear in the configured scan bound), and each observed event records a
span/metric operation. The `default` profile loads none of these packages and pays none of this per-call cost.

## Scheduling

[`src/host/schedule.ts`](src/host/schedule.ts) declares fixed targets over the store's `checkpoints` and `leases` services. Cron strings and prompts come from config, never model output.

```ts
import { createScheduler } from "@arnilo/prism-hosts/headless";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";

const persistence = createSqlitePersistence({ filename: config.storePath });
const scheduler = createScheduler({
  checkpoints: persistence.checkpoints,
  leases: persistence.leases,
  ownership: { tenantId: "prism-agent", userId: "prism-agent" },
  targets: { brief: { kind: "agent", agent: research, input: config.schedule.brief.prompt } },
});
await scheduler.schedule({ id: "brief", target: "brief", cron: config.schedule.brief.cron, tz: "UTC" });
```

Scheduler and target agents share one ownership scope; the scheduler refuses a target in another. A `schedule.build` target starts the build workflow command. Missed firings follow the configured `skip` or `run-once` policy. Schedules persist in the store. On start, a stored schedule whose cron and zone match the config is kept as is; an edited `cron` or `tz` replaces it, with `prism-agent schedule <id> updated: <old> → <new>` on stderr. The `schedule` command runs until `SIGTERM` or `SIGINT`, drains the scheduler's `HostLifecycle` (no new claims;
running firings finish or record `reason: "host_draining"` after the bound), then exits 0.

## Entry points

[`bin/prism-agent.ts`](bin/prism-agent.ts) dispatches eight commands:

```bash
prism-agent run [--agent orchestrator|coding|research] [--config <file>] [--session <id>] <prompt>
prism-agent resume --session <id> [--config <file>] [--agent <name>] [--decision <approvalId>=allow|deny]...
prism-agent acp [--agent orchestrator|coding|research] [--config <file>]
prism-agent schedule [--config <file>]
prism-agent recover [--agent orchestrator|coding|research] [--config <file>]
prism-agent sessions [--agent orchestrator|coding|research] [--config <file>] [--suspended] [--limit <n>]
prism-agent pending [--session <id>] [--config <file>]
prism-agent serve [--config <file>] [--port <n>]
```

`--config` defaults to `./prism-agent.json`. Keep the file outside the configured workspace. The CLI follows symlinks and exits with code 2 if the config resolves inside the workspace or its location cannot be verified. A relative `--config` resolves from the process working directory; relative paths inside the file resolve from the file's directory. Credential values stay refs in the file.

`run` and `resume` write each kernel `AgentEvent` as one JSON line, then a final `{"type":"prism-agent.exit","code":N}`. Every command ends its stdout with that exit line, whatever the outcome (`acp` writes it to stderr once the editor owns stdout). The host does no redaction or reshaping: the JSONL is the kernel's own event catalog. A research run, fresh or resumed, then calls `research.verify` and folds the citation verdict into the exit code. When the reader is slower than the run, the writer waits for the pipe to drain, and the process ends by exit code, so the end of a large stream is never cut.

| Code | Meaning |
| --- | --- |
| 0 | Completed |
| 1 | The run failed |
| 2 | Usage or config error, including a `createAgent` rejection |
| 3 | Suspended. The pending approval ids are in the kernel events, not a host object |
| 4 | A completed research run whose `research.verify` verdict is `failed`. `pending` is not 4 |
| 130 | Interrupted by `SIGINT` |
| 143 | Interrupted by `SIGTERM` |

Precedence is `2 > 3 > 1 > 4 > 0`; a signal overrides all but 2. Any error that is not a usage or config error writes its message to stderr and exits 1.

**Signals.** The first `SIGINT` or `SIGTERM` aborts the run through the kernel (the ledger records it `aborted`, and the coding worker's shell children are killed with it), disposes the agent, closes the stores, writes the exit line and exits 130 or 143. A second signal exits at once with the same code and no further output. `schedule` instead starts the shared lifecycle drain, stops the scheduler, lets in-flight firings settle
(or records them failed `host_draining` after the bound) and exits 0. `resume` without `--agent` uses the session actor written at `run`.

`recover` is the startup sweep for runs a dead process left behind. It needs the opt-in `recovery` block in the config (`{ "recovery": { "olderThanMs": 60000 } }`), which also gives every worker a SQLite run ledger on `storePath` ([`src/host/store.ts`](src/host/store.ts)). It lists the ledger's `running` rows in the agent's ownership scope with `findInterruptedRuns`, keeps the sessions whose actor is `--agent`, and calls `continueInterrupted` ([`@arnilo/prism-hosts/headless`](../../packages/hosts/headless/README.md#recovering-interrupted-runs)). It writes one `{"type":"prism-agent.recovery","sessionId","runId","status"}` line per run (`skipped` lines carry a `reason`), then the exit line. Exit codes follow the table above over the continued runs; nothing to continue exits 0. Without the block, `recover` exits 2 and no ledger is written.

`sessions` prints one JSONL `SessionSummary` line per session (`--agent` filters by the session's actor, `--suspended` lists only sessions whose branch tip is a pending suspension, `--limit` is 1–100). `pending` prints one JSONL decision line `{ "sessionId", "approvalId", "kind", "tool?", "summary" }` per pending decision; without `--session` it reads the suspended sessions through `sessions.list({ suspended: true })`, and with `--session` it reads that session's tip through `sessions.pending`. Both apply the host's ownership scope and end with the exit line.

`acp` speaks ACP over stdio only, for manual interactive testing from an ACP-capable editor. A Zed `settings.json` entry:

```jsonc
{
  "agent_servers": {
    "Prism Agent": {
      "command": "bun",
      "args": ["/abs/path/to/prism/apps/prism-agent/bin/prism-agent.ts", "acp", "--config", "/abs/path/prism-agent.json"]
    }
  }
}
```

The host has no TUI and depends on no terminal UI library; the editor owns the other half of the stream.

## Running the scenarios offline

The scenarios are deterministic and network-free. They run with the package suite:

```bash
bun run --filter @arnilo/prism-agent test
```

The same leg runs in `release:gate` after the client-neutrality check, and `run-all-tests` picks the app up through the workspace glob. Every scenario uses the mock provider and scripted CLIs; a missing fixture fails the test rather than skipping it. The suite is also asserted to contain no `test.skip` and to read no secret environment variable.

| Scenario | What it proves |
| --- | --- |
| orchestrated workflow | the graph runs end to end, each worker's events carry the right `origin`, and a failed gate takes its back edge once |
| approval | the coding worker's write is denied or allowed by the host's answer |
| external worker | vendor-CLI events carry `executedBy: "external"` and never reach the host gate |
| remote worker | remote events carry `origin.remote` and `executedBy: "external"`, the session is mirrored, and the remote approval is answered by the host's `HostUi` |
| headless approval | a run suspends, a channel answers, and a fresh process resumes and completes |
| scheduled run | a firing fires once per tick across two processes, under both missed policies |
| recover after crash | a coding run is killed after its tool round, `prism-agent recover` finishes it with no new user message, and a second sweep skips it |
| long job | a 30-run coding job through `runAgentJob` ([`src/scenarios/long-job.ts`](src/scenarios/long-job.ts)) dies inside run 12; a fresh worker over the same SQLite file resumes it with `resumeAgentJob`, continues the in-flight run without re-running its tool, and finishes on `done`, with `sessionLimits` counting all 30 runs across both processes |
| one-shot JSONL | the event stream matches a golden file |
| research citations | every cited source resolves to a ledger entry, and an unresolved citation fails `run.end` |
| secrets | a credential ref never reaches the event stream, and a literal is rejected by the package |
| serve | two keys on one AG-UI server are separate tenants; each tenant's thread answers 404 to the other |
| enterprise profile | one two-tenant coding run on the mock provider: a governance deny is audited with the tenant, a tool-result secret is redacted by the guardrail pack, a span carries `prism.run_id` with host-bound tenant context, and the coding worker uses the configured `native` sandbox |

**The gap log.** A seam the host needs and the SDK lacks is never worked around. It is either added to the SDK inside the task that found it, or recorded in the Phase 12 plan's `## Gap log` table with the disposition `fixed in <file> (<test>)` or `backlog: <title> — <reason>`. Phase 12 is not done while a row is open, and a grep over `apps/prism-agent/` must find no workaround (a type-erasing `any` cast, a reach into package internals, or reimplemented package logic). The log is currently empty: every Phase 12 scenario is expressible with what the SDK ships.

## The live provider journey

`src/__tests__/live-provider-journey.test.ts` is the release's tier-2 check ([Release acceptance on live providers](../../docs/live-testing.md#release-acceptance-on-live-providers)). It runs ten scenarios against a real provider: the stream contract, the tool loop with thinking replay, approval suspend and resume across two processes, gate integrity on a modified resume, a rewrite re-gated by the coding hard-deny, ownership isolation, limits, LLM compaction, a remote host with two principals, and abort. Agents are built only with `createAgent` and first-party packages, in a temporary git repository.

One file serves every provider. `src/__tests__/live/fixture.ts` is the only module that names one: it maps `PRISM_LIVE_JOURNEY_PROVIDER` to a provider package, its key, and its model variable. A hermetic test checks that the scenario file and the resume child (`src/__tests__/live/resume-child.ts`) never name a provider.

| `PRISM_LIVE_JOURNEY_PROVIDER` | Key | Model variable (default) |
| --- | --- | --- |
| `hyper` | `HYPER_API_KEY` | `PRISM_LIVE_HYPER_JOURNEY_MODEL` (`deepseek-v4-pro`) |
| `opencode-go` | `OPENCODE_GO_API_KEY` | `PRISM_LIVE_OPENCODE_GO_JOURNEY_MODEL` (`mimo-v2.5`) |
| `commandcode` | `COMMAND_CODE_API_KEY` | `PRISM_LIVE_COMMANDCODE_JOURNEY_MODEL` (`Qwen/Qwen3.7-Flash`) |
| `ollama-cloud` | `OLLAMA_API_KEY` | `PRISM_LIVE_OLLAMA_CLOUD_JOURNEY_MODEL` (`gemma4:31b`) |

The suite skips with a reason unless `PRISM_LIVE_PROVIDER_TESTS=1`, `PRISM_LIVE_RELEASE_JOURNEY=1`, the provider switch, and that provider's key are all set:

```bash
PRISM_LIVE_RELEASE_JOURNEY=1 PRISM_LIVE_JOURNEY_PROVIDER=hyper \
  bun --env-file="$PRISM_LIVE_ENV_FILE" test --timeout=0 src/__tests__/live-provider-journey.test.ts
```

The release gates T2 on Command Code and Ollama Cloud (owner decision, 2026-11-08). The live matrix rows `release/journey-commandcode` and `release/journey-ollama-cloud` run `bun run test:live:journey:commandcode` and `bun run test:live:journey:ollama-cloud`, and those scripts set the provider switch. The strict release run is:

```bash
PRISM_LIVE_STRICT=1 PRISM_LIVE_RELEASE_JOURNEY=1 PRISM_LIVE_FILTER=release/journey- bun run test:live
```

**Budget.** Each provider's full run may make at most 36 provider requests and use at most 80k input tokens. Every run also carries `limits` (`maxTurns: 6`, `maxInputTokens: 20_000` unless a scenario narrows them). Two counters enforce the request ceiling: a `model.call` hook counts every agent turn and its input tokens, and a counting `fetch` handed to the provider package counts every HTTP request, including the compaction summary call and the catalog lookup. A request past a ceiling is refused before it is sent, and the scenario fails. Each scenario times out after 120 s. The suite prints one `[journey]` line per scenario with its requests, input tokens, and duration, for the acceptance evidence.

**Leak scan.** After every scenario the suite checks for the provider's key (the substring rule of `assertNoSecretLeak`) in: every event, `agent.inspect()`, every SQLite row, the remote client's events and host-UI requests, the resume child's stdout and stderr, and every thrown error.

## Building a host with an agent

The reference host's code does not change for this. A Prism agent can also be the *builder* of a host: [`@arnilo/prism-hosts/host-builder`](../../packages/hosts/host-builder/README.md) installs a skill and serves lookup and check tools over MCP, and [`examples/host-builder-agent.ts`](../../examples/host-builder-agent.ts) wires an agent with `tools-coding`, `contextFiles` and `@arnilo/prism-extensions/mcp` to them on the mock provider. The host starts the MCP server with its own flags (`--root`, `--entry`), never from model output.

## Gating a host release on evals

`evals/dataset.ts` and `src/evals/suite.ts` evaluate the coding and research workers with `@arnilo/prism-hosts/evals` across 12 items (`dev` and `heldout` splits, `trials: 4`, `timeline: "metadata"`), scoring `approval_before_effect` (using `agent.tools`), `citation_integrity`, `createStateMatchScorer` over the workspace files, and `task_success` (including `web_fetch` prompt-injection items built from `createInjectionDataset`).

```ts
import { assertEvaluationThreshold } from "@arnilo/prism-hosts/evals";
import { loadHostEvalBaseline, reconstructReportFromRecord, runHostEvalSuite } from "./src/evals/suite.js";

const baseline = loadHostEvalBaseline();
const report = await runHostEvalSuite();

assertEvaluationThreshold(report, {
  requireInvariants: true,
  minimumPassHatK: {
    task_success: { k: 4, minimum: 0.9 },
    state_match: { k: 4, minimum: 0.9 },
  },
  maximumRegression: {
    baseline: reconstructReportFromRecord(baseline),
    delta: 0.05,
  },
});
```

`src/__tests__/evals.test.ts` checks invariants, `pass^4`, dataset content-hash parity, and regression against `evals/baseline.json` on every `bun run test` and `bun run release:gate` run without rewriting the baseline. To update `evals/baseline.json` deliberately after a dataset or scorer change, run `bun run --filter @arnilo/prism-agent eval:baseline`. The opt-in `release/eval-gate` row in `scripts/live-matrix.json` runs the `heldout` split against Hyper (`PRISM_LIVE_EVAL_GATE_MANUAL=1`) under a 2M input-token ceiling and appends the `ExperimentReportRecord` to the SQLite experiment store.
