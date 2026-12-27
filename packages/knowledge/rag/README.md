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

`rag:reindex` re-reads every source on demand. It waits for a running index first and then becomes the cached
index, so two index runs never overlap. `rag:status` reports what is indexed; see [Indexing](#indexing).

## Configuration

| Key | Meaning |
| --- | --- |
| `sources` | `{ path, glob?, maxFiles? }` local files or `{ url }` HTTP(S) pages. `maxFiles` (default 4,096) bounds one directory walk; reaching it fails the source. Host or user scope only. |
| `embeddings` | `{ model, dimensions?, batchSize? }` builds an `Embedder` over the model's kernel embeddings adapter, or `{ service }` consumes another package's `Embedder`. |
| `store` | `"memory"` (default) or `{ postgres: { connection, schema?, table? } }`. `connection` is a ref. Host or user scope only. |
| `context` | Register the `context.build` block. Default `false`. |
| `scope` | `{ tenantId?, resourceId?, corpusId?, tenantFrom? }`; defaults `prism`/`rag`/`default` and `tenantFrom: "config"`. With `tenantFrom: "session"`, retrieval uses `SessionContext.ownership.tenantId` and fails closed when absent. Host or user scope only (`x-prism-authority`). |
| `topK` | Hits per retrieval. |
| `indexing` | `"lazy"` (default) indexes on the first retrieval. `"background"` starts once the agent is created. Host or user scope only. |
| `intervalMs` | Background mode only: milliseconds between the end of one index pass and the start of the next, at least 60,000. Unset means one pass at start. Host or user scope only. |
| `connectors` | Knowledge sources synced incrementally with their access grants: Google Drive, git, Confluence, or a host service. See [Connectors](#connectors). Host or user scope only. |
| `indexConcurrency` | Documents an index pass loads, parses and embeds at once, 1–32. Default 4. Store commits stay one at a time. |
| `reranker` | `{ kind: "none" \| "fake" \| "local" \| "tei" \| "openai-compatible" \| "voyage", … }`. A hosted `apiKey` is a ref. Host or user scope only. |

## Indexing

`createAgent` never indexes and makes no network request. When the index is built depends on `indexing`:

| | `"lazy"` (default) | `"background"` |
| --- | --- | --- |
| Starts | on the first `rag_search` or `context.build` retrieval | from a timer, once every package has finished setup |
| First retrieval | waits for the whole index | joins the running pass, or answers at once if it is done |
| Embedding cost | nothing until something is searched | every new or changed file at each agent start, searched or not |
| Repeats | on `rag:reindex` | on `rag:reindex`, and every `intervalMs` when set |

```ts
memoryRag({ sources: [{ path: "./docs" }], embeddings: { model }, indexing: "background", intervalMs: 3_600_000 });
```

- A retrieval waits only until the first pass finishes. A later timed pass runs beside the finished index, and
  retrieval answers from it at once. `rag_search` results then carry `index: "indexing"`, which tells the model that a
  new or changed document may be missing, and `index: "ready"` otherwise. Lazy mode adds no such field.
- `rag:reindex` replaces the index in both modes, so retrievals wait for it.
- If the first pass or a reindex fails, the next retrieval (or the next interval of the sources) tries again. Connectors
  still sync at their own times, also in a pass whose sources failed. If a timed pass fails, retrieval keeps answering from the index as it stands.
  Either way one `warn` note names the error code, and is not repeated until a timed pass over the same items has succeeded.
- Disposing the agent clears the timers and aborts the running pass. It waits at most 5 seconds for an embedder that
  ignores the abort.
- A pass runs outside any session, so no principal is known. With the keyring package's `namespace: "principal"`, list
  the embedding key under `shared`; otherwise it does not resolve.

`rag:status` returns the overall state and one entry per configured source:

```json
{
  "state": "ready",
  "sources": [
    { "id": "./docs", "kind": "path", "state": "partial", "files": 119, "chunks": 640, "skippedFiles": 1,
      "code": "files_skipped", "message": "1 skipped; first: scan.pdf: compressed PDFs require a host parser",
      "updatedAt": "2026-01-01T09:30:00.000Z" }
  ]
}
```

- **Overall**: `idle` (no pass has started), `indexing`, `failed` (the last pass threw), `ready` (anything else, also
  when files were skipped).
- **Connectors** follow the sources, with their `id` and `kind`. Their counts describe the latest sync, not the whole
  corpus, and `skippedFiles` counts withheld documents. `partial` with code `more_pages` means that pages are waiting.
- **Per source**: `pending`, `indexing`, `indexed`, `partial` (some files skipped), `skipped` (nothing to index: no
  `web.fetch`, no matching file), `failed` (unreadable, every file skipped, or the pass stopped first).
- A status holds paths, counts, error codes and skip reasons, never document text or an embedder's message. A URL is
  shown without credentials, query and fragment.

For a durable per-document status, provide an `IngestionStatusStore` as the `rag.status` service. Each document writes
`pending`, then `indexed` or `failed` with an error code; a deleted document's row is removed. An unchanged document
writes both rows on every pass, so a database store sees two writes per document per interval. A store that throws fails
the pass.

A file is indexed under its relative path, which may hold only letters, digits and `._:/-`, must start with a letter or
digit, and may be at most 256 characters long. A file such as `my notes.md` or `.hidden.md` is skipped with a note.

## Connectors

A connector copies documents from another system, with their access grants, and later reads only what changed. A document
deleted there is deleted from the index.

```ts
memoryRag(
  {
    embeddings: { model },
    connectors: [
      { id: "handbook", kind: "git", path: "/srv/repos/handbook", glob: "**/*.md", grants: { groupIds: ["staff"] } },
      {
        id: "eng", kind: "confluence", baseUrl: "https://corp.atlassian.net", email: "bot@corp.example",
        token: "env:CONFLUENCE_TOKEN", spaceKeys: ["ENG"], grants: { groupIds: ["eng"] },
      },
      {
        id: "drive", kind: "google-drive", token: "keyring:drive",
        access: { users: { "alice@corp.example": "alice" }, domains: { "corp.example": "staff" } },
      },
      { id: "s3", kind: "service", service: "acme.s3" },
    ],
  },
  { authorizationFor }, // required, see below
);
```

**`authorizationFor` is required.** The store filters by grant only when a retrieval passes an access constraint, and only
the host can say who a session's user is. Without `authorizationFor`, or on a store without `authorization: "acl"`, every
connector is skipped with a `warn` note, and `rag_search` and the `context` hook leave out every document a connector
stored in an earlier run. With `authorizationFor` set, files from `sources` need grants too
(`store.setSourceAccess`); a file without one is found by nobody.

Keys every connector takes:

| Key | Meaning |
| --- | --- |
| `id` | Lowercase letters, digits and `-`, at most 32 characters. Part of every source id. Unique. |
| `intervalMs` | Background mode: milliseconds between two syncs, at least 60,000. Default the package's `intervalMs`. |
| `pageSize` | Changes read per page, default 50. The cursor is saved after each page. |
| `maxPages` | Pages an index pass reads while retrieval waits for it, default 8. |

Keys of each kind (`*` = required):

| Kind | Keys | Source id |
| --- | --- | --- |
| `git` | `path`\*, `grants`\*, `ref` (default `HEAD`), `glob` | `git:<id>/<path>` |
| `confluence` | `baseUrl`\*, `token`\*, `spaceKeys`\*, `grants`\*, `email`, `fullListEvery` (default 24), `requestTimeoutMs` | `confluence:<id>/<page id>` |
| `google-drive` | `token`\*, `access`\* (`users`, `groups`, `domains`), `driveId`, `folderId`, `fullListEvery` (default 24 with `driveId`), `requestTimeoutMs` | `drive:<id>/<file id>` |
| `service` | `service`\* | `service:<id>/<the connector's own id>` |

`requestTimeoutMs` (default 30,000) is the time one request may take, its body included. A request over it fails the sync.

A name that a source id cannot hold, such as a path with a space, is replaced by `sha256-<hash>`. For git the real path is
in the chunk's `path` metadata, cut at 1,024 bytes like a Confluence `title`.

### When a connector syncs

- Connectors run after `sources`, one at a time, in the same queue as every index pass.
- A pass that retrieval waits for (the first one, and `rag:reindex`) reads at most `maxPages` per connector. In background
  mode the rest is read right after it, while retrieval already answers. When that fails, it is tried again after a minute,
  and after each further failure the wait doubles, up to an hour. A finished page starts it at a minute again. In lazy mode the rest waits for `rag:sync`.
- `rag:sync` syncs every connector to the end, and `rag:sync` with `{ "id": "eng" }` only that one. It returns the state
  and the counts of each. A timed pass also reads to the end.
- A failing connector never fails the index or another connector. It is `failed` in `rag:status`, one `warn` note names
  the error code, and the next sync goes on from the last finished page. A first or full listing starts over when the
  process restarted in between.
- A sync fails when the server hands out a cursor a second time, or 100 pages in a row without an entry.
- A document over a limit (1 MiB, 2,048 chunks, 16 KiB of metadata), or with more groups or readers than the store accepts,
  is withheld, and the sync goes on. `rag:status` counts it under skipped files.
- Each page first ends the access its changes take away, for every document on it, and embeds new text after that. So a
  revocation applies even if the embedder is down. Pages behind one that failed wait until it succeeds.

### Cursors

With the in-memory vector store, cursors live in the process too, and a restart reads everything again. With a Postgres
store, or a `store` passed in code, the package saves cursors in the `rag.checkpoints` service, or else in `checkpoints`,
which the SQLite and Postgres session stores provide.

- Without either service, `git` and `confluence` list everything again after a restart. An unchanged document is not
  embedded again, and a missing one is deleted. `google-drive` and `service` connectors are skipped instead.
- Changing what a connector reads or grants (`glob`, `ref`, `spaceKeys`, `grants`, `access`, the embedding model) starts a
  new listing, also when you change it back. The listing reaches unchanged documents too. Changing the token or an interval
  does not start one. In lazy mode the first pass lists only `maxPages` pages, so run `rag:sync` after you narrow grants:
  until the listing has reached a document, its old grants apply.
- A cursor over an emptied store is dropped, and the connector lists everything again.
- After the embedding model changed, retrieval fails until a sync has replaced the old vectors. Run `rag:sync` once.
- Removing a connector from the config leaves its documents in a durable store.

### Git

- Indexes the committed files of `ref`, not the working tree. Nothing is fetched: update the clone yourself.
- `path` must be the repository's top level or a bare repository, and must belong to the user the agent runs as.
- Symlinks, submodules and paths over 4,096 bytes are not indexed. A file over 1 MiB, or one that cannot be parsed, is withheld.
- Needs `@arnilo/prism-tools`, whose git runner refuses a repository whose own config names a program to run.

### Confluence Cloud

- With `email`, `token` is an API token (Basic authentication). Without it, `token` is an OAuth access token (Bearer). For
  a scoped token use the base URL `https://api.atlassian.com/ex/confluence/<cloudId>`. Data Center is not supported.
- OAuth scopes: `read:page:confluence`, `read:space:confluence`, `read:content.metadata:confluence`, and
  `read:folder:confluence`, `read:whiteboard:confluence`, `read:database:confluence` when pages sit below such items.
- **Restrictions.** `grants` apply to every page that is open. A page is withheld when it, or anything above it, is
  view-restricted, or when an item above it cannot be checked. Space permissions are not read: grant only groups that may
  read the whole space.
- **Delay.** Confluence does not report deleted pages or changed restrictions as page changes. Both are found by a sync
  that lists every page, which runs after `fullListEvery` syncs. Until then a deleted or newly restricted page stays
  readable. Lower `fullListEvery` to shorten that time.
- A space that cannot be found fails the sync; its pages are not deleted.
- One request can name 100 spaces. More are read in batches of 100, each with its own requests.

### Google Drive

- `access` maps Drive permissions: `users` by email address to a principal id, `groups` by email address and `domains` by
  domain to a group id. The rules for permissions that are not listed are under [Google Drive sync](#google-drive-sync).
- Google access tokens expire after about an hour. The ref is resolved for every request, so keep it current with a
  credential package; a fixed `env:` value fails once it expires.

- **Shared drives.** Set `driveId`. Files of a shared drive are withheld without it, because Drive then does not report who
  left the drive. With it, any change to the drive's members or settings makes the same sync list every file again, so a
  removed member loses access once that listing has reached a file. A change made during a listing waits for the next sync.
- **Delay.** A member added to or removed from a folder of a shared drive changes the files in it without a change per file.
  Such access is found by a sync that lists every file, which runs every `fullListEvery` syncs. Until then a removed
  member can still find those files. Lower `fullListEvery` to shorten that time; each listing downloads every file.

### Service

`service` names a `KnowledgeConnector` that another package provides, for S3 or any system you read with its own SDK. It
must report deletions itself, and set the grants of every document. Every index pass waits for its calls, so it must put a
timeout on its own requests.

### Cost per sync

| Kind | Nothing changed | Per new or changed document | Full listing |
| --- | --- | --- | --- |
| `git` | a few local git processes | none beyond the page's | one read of the tree, then changed files only |
| `confluence` | 2 requests per 100 spaces, plus about 2 for the newest page | up to 3 requests, plus 1 per item above it (each item asked once per sync) | the same without the page body for stored pages |
| `google-drive` | 1 request | 1 download, plus 1 request for the permissions in a shared drive | 1 request per page of files and 1 download per file, plus 1 for the permissions of each file in a shared drive |

Embedding calls happen only for new and changed documents. Each listed document costs one grant write, a changed one two, plus
one access check per reader and group it names.

## Google Drive sync

`createGoogleDriveConnector` feeds `syncKnowledge`, which writes documents and their access grants into an ACL-capable
vector store.

- **Access.** `resolveAccess` maps each Drive permission (`type`, `emailAddress`, `domain`, `role`) to a principal or a
  group. An unmapped `anyone` or `domain` permission withholds the file. An unmapped `user` or `group` is ignored, and
  the mapped permissions still apply. A file with no mapped permission is withheld. Drive does not list the permissions of a
  file in a shared drive with the file, so the connector requests them, 100 at a time. A file with more than 1,600 is
  withheld.
- **Shared drives.** `driveId` names the shared drive to index. A shared drive's file is withheld without it. A change to
  the drive's members or settings starts a new listing, and so does every `fullListEvery`-th sync (default 24 with
  `driveId`, never without it). A connector from `connectors` config then deletes each stored file the listing does not
  name. `syncKnowledge` with your own `createGoogleDriveConnector` deletes only the files Drive reports as changed.
- **One folder.** `folderId` indexes the direct children of that folder, not its subfolders. A changed file outside the
  folder is deleted from the index, so a file moved out disappears. Source ids are `drive:<fileId>`, so do not point two
  `createGoogleDriveConnector` instances with different folders of one drive at the same corpus: each deletes what the
  other indexed. Connectors from `connectors` config have the connector id in the source id and do not collide.
- **Bad files.** A file over `maxResponseBytes` (default 1 MiB) or one that cannot be parsed is withheld, and the sync
  goes on. A listing page over the limit still fails the sync. A file that Drive refuses to hand over is withheld, and one
  whose type is no longer indexed is deleted.
- **Throttling.** `syncKnowledge` waits as long as the server's `Retry-After` asks, doubled per attempt. A single wait
  over `maxRetryWaitMs` (default 60 seconds) fails the sync with `RagSyncThrottleError`; the cursor is kept, so the next
  sync resumes. An aborted `signal` ends a wait at once.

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
- `rag:reindex` and `rag:status` commands — see [Indexing](#indexing).
- `rag:sync` command, registered when `connectors` is set — see [When a connector syncs](#when-a-connector-syncs).
- `rag.checkpoints` service, else `checkpoints` (optional, consumed) — a `CheckpointStore` for connector cursors.
- The service each `kind: "service"` connector names (consumed) — a `KnowledgeConnector`.
- `rag.status` service (optional, consumed) — a host `IngestionStatusStore` for per-document status.
- `embeddings` service — the configured `Embedder`; long-term memory in `@arnilo/prism-memory-system` consumes it.
- `context.build` — registered only when `context: true`; retrieved blocks stay `untrusted`, `inert`, and `injectionCapable`.

## Cost, security, and failure behavior

- **Cost.** Embedding calls happen per indexed chunk batch and per query — never per turn unless
  `context: true`, which adds one retrieval (one query embedding plus an optional rerank request) per
  turn. Indexing runs once, on the first `rag_search` or `context.build` call; with
  `indexing: "background"` it runs at every agent start and every `intervalMs`, searched or not
  ([Indexing](#indexing)). `createAgent` makes no network request. The local reranker runtime (`@huggingface/transformers`) is imported only
  when a local reranker is configured.
- **Re-indexing.** Each index pass reads every file, hashes it (SHA-256 of the bytes and the source),
  and embeds only files whose digest or embedder changed: an unchanged 500-file corpus costs 500 reads
  and no embed call. `indexConcurrency` documents run at once (default 4); raising it trades embedder
  request rate for indexing time. After a pass with no abort and no failure, the package lists the
  corpus once (`listByThread`) and deletes the files a configured source indexed before but no longer
  produces, including the last file of an emptied directory. It never deletes a source whose path is
  missing or unreadable, a file that was skipped, records another writer put in the same corpus
  (chunks without its `ragIndexSource` marker), or records of a source no longer configured. A store
  without `listByThread` gets one `warn` note, and deleted files stay indexed. When two sources produce
  the same source id, the later file is skipped with a note. One caller's abort ends only that
  caller's wait; the shared index keeps running for the others.
- **Size checks before reads.** Source indexing loads local files through `createResourceDocumentLoader` and URLs
  through `createWebFetchDocumentLoader`. A local file is `stat`ed first: one larger than `maxDocumentBytes`
  (1 MiB) is skipped without being opened, so a 2 GiB file in a source folder costs one `stat`. A file
  under the limit is read through a stream capped at the same size, which also bounds a file that grows
  after the `stat`. A URL source must be a public `http(s)` URL without credentials (no IP literal,
  `localhost` or `.local` host), and the `web.fetch` result must be marked `untrusted`; otherwise the URL is
  skipped with a note. The Google Drive connector refuses a `Content-Length` above `maxResponseBytes` before
  reading, and cancels a body that streams past the cap; it withholds such a file.
- **Filtered retrieval.** The vector store has no metadata filter, so `retrieveContext(query,
  { filter })` filters the fused candidates. When fewer than `topK` of them match, each leg is queried
  again with four times as many candidates (`queryCandidates × 4^k`, at most four rounds). It stops
  early once `topK` match or every leg returns fewer rows than it asked for. A selective filter
  therefore costs up to three extra store queries per leg and scope (and one tombstone read per round
  on stores with lineage). Each query is capped at `maxFilterCandidates` candidates (default 4,096,
  at least `queryCandidates`; host only). The rounds run are reported as `rag.filter_rounds` on the
  `rag_request` span. A query without `filter` runs one round, as before.
- **Connector requests** go only to the configured `baseUrl` (or Google's API) over https, to public addresses, and never
  follow a redirect or a link the server returned. An error in a status or note names a code or an HTTP status, never a
  response body.
- **Secrets stay refs.** The hosted-reranker `apiKey`, connector `token`s and the Postgres `connection` are `env:` /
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
- **One bad document is skipped.** A file or URL that cannot be named, read, parsed or chunked (a
  compressed PDF, a file over the 1 MiB document limit, non-UTF-8 text, a fetch failure) is skipped:
  every other document is still indexed, `indexSources` counts it in `skippedFiles`, and `onSkip`
  gets a reason that starts with the document's `sourceId` and carries the error's own message, never
  file content. The package writes the first 16 skips of an index pass as `warn` status notes and
  folds the rest into one `rag: N more files skipped` note; a timed background pass writes none, and
  `rag:status` still counts its skips. Embedder errors, vector-store errors and
  aborts are not skipped: they still fail the index, so an embedder outage never looks like an empty,
  healthy index.
- **Fail closed.** An unknown reranker kind, an unresolvable ref, or a model without
  `capabilities.embeddings` writes a `warn` status note and registers nothing rather than running
  half-configured.

## License

MIT

## Live-account status (0.17.0)

D6 approved no live Google Drive shared-drive or Confluence Cloud test accounts for 0.17.0. Member and folder-permission removal on a Google shared drive and Confluence Cloud sync are covered by the hermetic connector suites (`connector-recovery.test.ts`, `confluence-connector.test.ts`), not a live account; `google-drive-live.test.ts` skips without `PRISM_TEST_DRIVE_ACCESS_TOKEN`.
