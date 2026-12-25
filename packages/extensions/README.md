# Prism extensions

Context, credentials, integrations, policy and durable stores for Prism agents.

```sh
bun add @arnilo/prism @arnilo/prism-extensions
```

Import only the subpaths your host lists. Each default export is a Prism package except `store-codecs` and `workflows/testing`, which are libraries. The bundle root has no export.

| Subpath | Package page |
| --- | --- |
| `@arnilo/prism-extensions/context-engineering` | [context-engineering](context-engineering/README.md) |
| `@arnilo/prism-extensions/context-files` | [context-files](context-files/README.md) |
| `@arnilo/prism-extensions/keyring` | [keyring](keyring/README.md) |
| `@arnilo/prism-extensions/advisor` | [advisor](advisor/README.md) |
| `@arnilo/prism-extensions/delegate` | [delegate](delegate/README.md) |
| `@arnilo/prism-extensions/hooks-json` | [hooks-json](hooks-json/README.md) |
| `@arnilo/prism-extensions/mcp` | [mcp](mcp/README.md) |
| `@arnilo/prism-extensions/observability` | [observability](observability/README.md) |
| `@arnilo/prism-extensions/workflows` | [workflows](workflows/README.md) |
| `@arnilo/prism-extensions/schedules` | [schedules](schedules/README.md) |
| `@arnilo/prism-extensions/approval` | [approval](approval/README.md) |
| `@arnilo/prism-extensions/governance` | [governance](governance/README.md) |
| `@arnilo/prism-extensions/guardrail-packs` | [guardrail-packs](guardrail-packs/README.md) |
| `@arnilo/prism-extensions/model-router` | [model-router](model-router/README.md) |
| `@arnilo/prism-extensions/store-codecs` | [store-codecs](store-codecs/README.md) |
| `@arnilo/prism-extensions/store-jsonl` | [store-jsonl](store-jsonl/README.md) |
| `@arnilo/prism-extensions/store-postgres` | [store-postgres](store-postgres/README.md) |
| `@arnilo/prism-extensions/store-sqlite` | [store-sqlite](store-sqlite/README.md) |
| `@arnilo/prism-extensions/compaction` | [compaction](compaction/README.md) |

`@arnilo/prism-extensions/workflows/testing` exports workflow test helpers.

## Optional peers

Install these only for the subpath you use:

| Subpath | Install |
| --- | --- |
| `governance` (Cedar policies) | `bun add @cedar-policy/cedar-wasm` |
| `keyring` (OS backend) | `bun add @napi-rs/keyring` |
| `keyring` (AWS Secrets Manager) | `bun add @aws-sdk/client-secrets-manager` |
| `keyring` (Google Secret Manager) | `bun add google-auth-library` |
| `mcp` | `bun add @modelcontextprotocol/client zod` |
| `observability` | `bun add @opentelemetry/api`; `export` also needs the five SDK packages in [Exporting with OTLP](observability/README.md#exporting-with-otlp) |
| `store-postgres` | `bun add pg` |

Without the peer, package setup records a status note and registers no integration. Governance is the exception: with `cedar` configured and the peer missing, `createAgent` fails. Keyring preserves its fail-closed resolver: `keyring:` reads return undefined, writes refuse, and `env:` refs still delegate. Its encrypted-file backend needs no native peer, and its Vault backend needs no peer at all. The AWS and Google peers are loaded on the first read, so a missing one is noted then, not at setup. A supplied Postgres pool needs no `pg` peer. Observability also needs a host-owned telemetry SDK to export data.
