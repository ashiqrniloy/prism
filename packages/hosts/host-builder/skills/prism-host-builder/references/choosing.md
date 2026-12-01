# Choosing what to use

Each section is a decision. Pick the first branch that fits, then read the README it names. Package names, config and
defaults live in the README, not here: they change, and the README is version-exact.

## Which host library

A host library serves or drives an agent from outside. It is imported by host code and is never listed in `packages`.
The index is `node_modules/@arnilo/prism/docs/index.md` under "Host libraries".

- No UI, jobs, cron, or answers arrive from chat or another process: `@arnilo/prism-hosts/headless` routes `HostUi`
  requests and schedules agent or workflow runs. Example: `examples/headless-host.ts`.
- An editor speaks the Agent Client Protocol: `@arnilo/prism-hosts/acp` (`serveAcp`). Example: `examples/acp.ts`.
- A browser UI speaks AG-UI over SSE: `@arnilo/prism-hosts/ag-ui`. Example: `examples/ag-ui-server.ts`.
- An MCP client should call the agent: `@arnilo/prism-hosts/mcp-server` (`serveMcp`). Example: `examples/mcp-server.ts`.
  To hand a vendor agent your tools instead, use `serveTools`; example: `examples/serve-tools.ts`.
- People talk to it in Telegram or Signal: `@arnilo/prism-hosts/channels`. Examples: `examples/telegram-agent.ts`,
  `examples/signal-agent.ts`.
- Another process or machine calls it: `@arnilo/prism-hosts/remote` serves and connects (`prism.remote/1`). Examples:
  `examples/remote-agent-server.ts`, `examples/remote-agent.ts`.
- You want to see events and state while developing: `@arnilo/prism-hosts/devtools` (a loopback inspector; do not expose it).
- You are scoring behavior: `@arnilo/prism-hosts/evals`. Example: `examples/evals.ts`.

Several can serve the same agent. Each needs the host to answer approvals, so settle the approval route first
(see "Approval" below).

## Which store

The `store` slot holds sessions. The kernel default is in memory and lost on exit.

- Single process, a file is enough: `@arnilo/prism-extensions/store-jsonl`.
- Single machine, queries, durable approvals and resume: `@arnilo/prism-extensions/store-sqlite`. Example:
  `examples/sqlite-resume.ts`.
- Several processes or machines, backups, enterprise state: `@arnilo/prism-extensions/store-postgres`. Read
  `node_modules/@arnilo/prism/docs/operations.md` before you rely on it.
- A product database of your own: implement `SessionStore` and run `storeConformance`. Example:
  `examples/custom-session-store.ts`. Details in `node_modules/@arnilo/prism/docs/slots.md`.

`@arnilo/prism-extensions/store-codecs` is a shared library, not a store. Do not list it.

## Slot owners and compaction

There are four slots: `loop`, `compaction`, `store`, `credentials`. Each holds one implementation. Two packages that
provide one slot with no assignment fail the load (`ERR_PRISM_SLOT_CONFLICT`). Assign the owner by package name in
`slots`, as `node_modules/@arnilo/prism/docs/slots.md` shows.

- Need long sessions to stay coherent (the default choice): session memory, `@arnilo/prism-memory-system` with
  `enabled: true`. STM records the session and compaction removes only what it recorded; `memory.recall` returns originals.
  It installs off: without `enabled: true` no session uses it. Example: `examples/session-memory.ts`.
- Need a plain summary instead: `@arnilo/prism-extensions/compaction`, one model call per compaction. It replaces
  session memory. One compaction system runs per agent: listing both fails `createAgent`, unless the memory system
  sets `context: { compaction: false }` (to keep its long-term memory). Example: `examples/compaction.ts`.
- Need a different loop (workflow, external agent): `slots.loop`, or a package that claims it
  (`@arnilo/prism-extensions/workflows`, `@arnilo/prism-hosts/driver-process`). Example: `examples/custom-loop.ts`.

## The experimental memory parts

`@arnilo/prism-memory-system` is stable for its session tier (STM, session compaction, `memory.recall`'s session tier). Its `rehearsal`, `scope`,
`ltm` and `sleep` config are experimental, and `@arnilo/prism-knowledge/wiki` and `/rag` ship on the `experimental`
dist-tag. Experimental parts may change in any release; a `^0.14.0` range never matches a prerelease, so
opt in by tag:

```bash
bun add @arnilo/prism-knowledge@experimental
```

Say in your report when the host depends on an experimental part. Examples: `examples/long-term-memory.ts`,
`examples/memory-and-wiki.ts`.

## Approval and governance

- Ask a person before a write, a shell command or a delete: `@arnilo/prism-extensions/approval`, with a `mode` (`deny`, `ask`,
  `edits`, `auto`). Examples: `examples/approval.ts`, `examples/coding-approval.ts`. With no `host.ui`, an ask
  suspends the run durably instead of running the tool: `examples/durable-approval.ts`.
- Per-user policy, identity, an audit ledger: `@arnilo/prism-extensions/governance`. Examples: `examples/governance-deny.ts`,
  `examples/enterprise-policy-audit.ts`.
- Prompt-injection and PII checks on inputs, tool results and model output: `@arnilo/prism-extensions/guardrail-packs`.
  Example: `examples/guardrail-packs.ts`.
- Cost caps and failover across models: `@arnilo/prism-extensions/model-router`. Example: `examples/model-router.ts`.

Approval gates a call; it does not sandbox a tool. Isolation is the host's job (`references/security.md`).

## Which provider

There is no default. List exactly one provider package per vendor you call and name the model as
`provider/model` or a `ModelSpec`. Read the provider's README for credentials: they are `env:` or `keyring:` refs,
or a login flow that stores them for you through the `credentials` slot.

- A vendor package exists under "Providers" in `docs/index.md`: use it.
- It does not: write a provider on `@arnilo/prism/provider-kit`. Example: `examples/custom-provider.ts`.
- A gateway you operate (LiteLLM, OpenRouter, Kilo): use that gateway's package, and let the gateway pick the vendor.
- Offline tests: `mockProvider` from `@arnilo/prism/testing`.

```ts
import { createAgent, providerDone, providerTextDelta } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";

const agent = await createAgent({
  model: { provider: "mock", model: "demo" },
  packages: [mockProvider([[providerTextDelta("ok"), providerDone()]])],
});
const listed = agent.inspect();
await agent.dispose();
export { listed };
```
