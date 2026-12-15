# @arnilo/prism-knowledge/rag

> **Experimental in 0.13.0.** Install with `bun add @arnilo/prism-knowledge@experimental`. Outside the
> [stability promise](https://github.com/ashiqrniloy/prism/blob/main/docs/compatibility.md) of the stable packages: its API,
> config, preset contents and defaults may change or be removed in any release until it graduates.
> Graduation is the memory track's final step, which sets the first stable version.

Retrieval-augmented generation for Prism agents: index local files or URLs, query them with the
`rag_search` tool, optionally inject the result as one `context.build` block, and provide the
`embeddings` service the other memory packages consume.

The package owns the whole 0.12 RAG library — chunking, hybrid retrieval, reciprocal-rank fusion,
reranking (TEI, hosted, local), connectors, knowledge sync, and the ingestion-status store — behind
one entry point. It consumes `web.fetch` from `@arnilo/prism-tools/web` for URL sources and never
fetches a URL itself.

## Install

```bash
bun add @arnilo/prism-knowledge@experimental @arnilo/prism
```

An embedding model comes from a host-registered provider (registered via
`prism.providers.register(...)` or a host provider package); a URL source needs `@arnilo/prism-tools/web` for `web.fetch`.

## Usage

```ts
import { createAgent } from "@arnilo/prism";
import memoryRag from "@arnilo/prism-knowledge/rag";
import hyper from "@arnilo/prism-ai/hyper";

const agent = await createAgent({
  model: "hyper/hyper",
  packages: [
    hyper({ apiKey: "env:HYPER_API_KEY" }),
    memoryRag({
      sources: [{ path: "./docs", glob: "**/*.md" }],
      embeddings: { service: "embeddings" },
      context: false, // the model queries with rag_search; set true to inject one block per turn
    }),
  ],
});
const session = await agent.session();
const answer = await session.run("How does approval protect tool execution?");
```

`rag:reindex` re-reads every source on demand.

## Configuration

| Key | Meaning |
| --- | --- |
| `sources` | `{ path, glob?, maxFiles? }` local files or `{ url }` HTTP(S) pages. `maxFiles` (default 4,096) bounds one directory walk; reaching it fails the source. Host or user scope only. |
| `embeddings` | `{ model, dimensions?, batchSize? }` builds an `Embedder` over the model's kernel embeddings adapter, or `{ service }` consumes another package's `Embedder`. |
| `store` | `"memory"` (default) or `{ postgres: { connection, schema?, table? } }`. `connection` is a ref. Host or user scope only. |
| `context` | Register the `context.build` block. Default `false`. |
| `scope` | `{ tenantId?, resourceId?, corpusId?, tenantFrom? }`; defaults `prism`/`rag`/`default` and `tenantFrom: "config"`. With `tenantFrom: "session"`, retrieval uses `SessionContext.ownership.tenantId` and fails closed when absent. Host or user scope only (`x-prism-authority`). |
| `topK` | Hits per retrieval. |
| `reranker` | `{ kind: "none" \| "fake" \| "local" \| "tei" \| "openai-compatible" \| "voyage", … }`. A hosted `apiKey` is a ref. Host or user scope only. |

## Multi-tenant retrieval and ACLs

By default (`scope.tenantFrom: "config"`), every `rag_search` call and `context.build` retrieval queries the configured `scope`.

On a multi-tenant agent, set `scope.tenantFrom: "session"` so retrieval takes `tenantId` from the calling session's kernel-set `SessionContext.ownership.tenantId` while keeping the configured `resourceId` and `corpusId`. A session with no `ownership.tenantId` fails closed: `context.build` injects nothing, `rag_search` returns `"no knowledge scope for this session"`, and no embedding or store query runs.

For document-level ACLs, use the named `memoryRag(config, options)` factory to pass a code-only `authorizationFor` callback (and optionally a shared `store` instance):

```ts
import { createAgent } from "@arnilo/prism";
import { memoryRag, syncKnowledge } from "@arnilo/prism-knowledge/rag";

const agent = await createAgent({
  model: "hyper/hyper",
  packages: [
    memoryRag(
      {
        embeddings: { service: "embeddings" },
        scope: { tenantFrom: "session", corpusId: "handbook" },
      },
      {
        store,
        authorizationFor: (session) => {
          const tenantId = session.ownership?.tenantId;
          const principalId = session.principal?.id;
          if (!tenantId || !principalId) return undefined;
          return { principalId, tenantId, groupIds: groupsOf(session.principal) };
        },
      },
    ),
  ],
});
```

- **Fail closed at setup.** When `authorizationFor` is set, package setup throws a `RagValidationError` unless the vector store declares `authorization: "acl"` and implements `checkSourceAccess`.
- **Fail closed per retrieval.** If `authorizationFor` returns `undefined`, throws, produces an invalid `RagAccessConstraint`, or returns a `tenantId` that differs from the effective retrieval scope, retrieval is denied with zero hits and no store or embedding call.
- **Indexing scope.** Sources configured in `sources` still index under the configured `scope`. Hosts that index per tenant ingest with `syncKnowledge` or `indexChunks` against each tenant's scope (and grant document ACLs with `store.setSourceAccess`).

## Tools, services, hooks

- `rag_search` (`effects: ["read"]`) — one retrieval per call.
- `embeddings` service — the configured `Embedder`; long-term memory in `@arnilo/prism-memory-system` consumes it.
- `context.build` — registered only when `context: true`; retrieved blocks stay `untrusted`, `inert`, and `injectionCapable`.

## Cost, security, and failure behavior

- **Cost.** Embedding calls happen per indexed chunk batch and per query — never per turn unless
  `context: true`, which adds one retrieval (one query embedding plus an optional rerank request) per
  turn. Indexing runs once, lazily, on the first `rag_search` or `context.build` call; `createAgent`
  makes no network request. The local reranker runtime (`@huggingface/transformers`) is imported only
  when a local reranker is configured.
- **Secrets stay refs.** The hosted-reranker `apiKey` and the Postgres `connection` are `env:` /
  `keyring:` refs resolved through `prism.credentials.resolve`; a literal fails config validation and
  a resolved value never appears in events, `inspect()`, errors, tool results, or persisted entries.
- **Untrusted content.** Retrieved text is stamped `untrusted`, `inert`, and `injectionCapable`; a
  URL source is fetched only through the `web.fetch` service, and a URL source with no service is
  skipped with a note.
- **Bounded.** A local source's file walk stops at `sources[].maxFiles` (default 4,096,
  `DEFAULT_MAX_SOURCE_FILES`); a `rag_search` query is bounded by `maxQueryChars` (default 16,384);
  documents, chunks, results, and rerank bodies are bounded by the `DEFAULT_*` limits, and the host's
  value is the cap ([docs/limits.md](../../../docs/limits.md)); ACL constraints are enforced on
  retrieval results.
- **One bad document is skipped.** A file or URL that cannot be read, parsed or chunked (a
  compressed PDF, a file over the 1 MiB document limit, non-UTF-8 text, a fetch failure) is skipped:
  every other document is still indexed, `indexSources` counts it in `skippedFiles`, and `onSkip`
  gets a reason that starts with the document's `sourceId` and carries the error's own message, never
  file content. The package writes the first 16 skips of an index pass as `warn` status notes and
  folds the rest into one `rag: N more files skipped` note. Embedder errors, vector-store errors and
  aborts are not skipped: they still fail the index, so an embedder outage never looks like an empty,
  healthy index.
- **Fail closed.** An unknown reranker kind, an unresolvable ref, or a model without
  `capabilities.embeddings` writes a `warn` status note and registers nothing rather than running
  half-configured.

## License

MIT
