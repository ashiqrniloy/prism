# Changelog

## [Unreleased]

## [0.17.0-experimental.0] (release candidate)

### Changed

- `./wiki` (plan 277 Task 5): `url` ingest stages what `web.fetch` returns as Markdown when the URL ends in anything but `.md`, `.txt`, `.html`, `.htm` or `.csv`. URLs ending in `.pdf`, `.js` or `.yaml` work now, and a `.json` URL is staged as `.md`.
- `./rag` (plan 267 Task 4): imports `clipUtf8` from the kernel's `@arnilo/prism/util` instead of its own copy (same behavior). Needs the kernel release that ships `@arnilo/prism/util`; the release that publishes Phase 21 raises the `@arnilo/prism` peer range with the kernel version.

### Fixed

- `./rag` (**Behavior-changing**, plan 261 Task 11): a re-index deletes files that are gone (`IndexSourcesResult.deleted`), only for records a fully enumerated configured source marked (`metadata.ragIndexSource`, `RAG_INDEX_SOURCE_KEY`); unreadable sources, skipped files and other writers' records are kept, colliding source ids are skipped, one caller's abort no longer aborts the shared index, `rag:reindex` replaces the cached index and never overlaps it, and `replaceSource` rebuilds an unchanged digest indexed by a different embedder.

### Performance

- `./rag` (plan 261 Task 11): unchanged files are skipped by SHA-256 digest (no embed call), and `indexConcurrency` (default 4, 1–32) documents are indexed at once.

### Enterprise integrations and one egress policy (plan 274)

#### Added

- `./rag`: `indexing: "background"` indexes sources from a timer once the agent is created, and `intervalMs` (at least 60,000) repeats the pass. The default stays `"lazy"`. Both keys are refused from a project manifest. In background mode `rag_search` results carry `index: "ready" | "indexing"`.
- `./rag`: the `rag:status` command returns the overall index state and one entry per configured source (state, files, chunks, skipped files, code, message). A host `IngestionStatusStore` provided as the `rag.status` service receives one row per document.
- `./rag`: `indexSources` takes `onProgress` and `statusStore`. `replaceSource`, `replaceDocument` and `syncKnowledge` take `statusError`, which sets the error text written to the status store. `syncKnowledge` takes `maxRetryWaitMs`.
- `./rag`: `connectors` config. Google Drive, git, Confluence Cloud, or a host-provided `KnowledgeConnector` service, synced incrementally with access grants and deletions. Needs `authorizationFor` and a vector store with access grants; otherwise connectors are skipped with a note. Host or user scope only.
- `./rag`: `rag:sync` command, registered when `connectors` is set. It syncs every connector, or one by `id`, to the end.
- `./rag`: connector cursors are saved in the `rag.checkpoints` service, or else `checkpoints`, when the vector store is durable.
- `./rag`: `rag:status` lists each connector after the sources, with its state, counts and error code.
- `./rag`: `syncKnowledge` takes `onApplied`, called with a `KnowledgeChangeResult` (source id, outcome, chunk count) after each change.
- `./rag`: A connector page may report `rows`, the entries it read, so that a page without an indexable document does not count as empty.
- `./rag`: `google-drive` and `confluence` connectors take `requestTimeoutMs` (default 30,000), which bounds one request including its body. `createGoogleDriveConnector` takes it too.
- `./rag`: The number of `connectors` and of Confluence `spaceKeys` has no fixed limit. Confluence spaces are read in batches of 100.
- `./rag`: The Google Drive connector reads the permissions of files in shared drives, which Drive does not list with the file. Before, such files were always withheld.

#### Changed

- `./rag`: `createGoogleDriveConnector` withholds a file that is over `maxResponseBytes` or cannot be parsed; before, it failed the sync at the same cursor every time. Migration: to find such files, look for `freshness: "unavailable"` in the ingestion status instead of catching `RagLimitError`.
- `./rag`: `syncKnowledge` fails with `RagSyncThrottleError` when a single retry wait is over 60 seconds; before, it waited as long as the server asked. Migration: pass a larger `maxRetryWaitMs`. The cursor is kept, so the next sync resumes.
- `./rag`: `SyncKnowledgeOptions.checkpoints` needs only `loadCheckpoint` and `saveCheckpoint`. A custom `sleep` also receives the abort signal.
- `./rag`: disposing the agent aborts a running index pass, waits at most 5 seconds for it, and closes the Postgres vector store the package opened.
- `./rag`: the Google Drive connector accepts a `Retry-After` header that holds an HTTP date, and refuses a `baseUrl` with a query. Migration: remove the query string from a custom Drive `baseUrl`.
- `./rag`: `syncKnowledge` withholds a document that is over a limit, or whose grants the store refuses, and goes on. Before, the sync failed.
- `./rag`: `syncKnowledge` ends lost access before it stores changed text, so a failing embedder or status store no longer delays a revocation.
- `./rag`: Without `authorizationFor`, `rag_search` and the `context` hook leave out documents that a connector stored in an earlier run.
- `./rag`: A connector sync fails when the server repeats a cursor or returns 100 pages in a row without an entry.
- `./rag`: A Google Drive file that changes to a type that is not indexed is deleted from the index. A 400 or 410 for one file withholds that file and no longer restarts the listing.
- `./rag`: `syncKnowledge` applies every deletion, withheld document and narrowed grant of a page before it embeds new text, so a revocation no longer waits for the embedder. Of several changes to one document on a page, only the last text is embedded.
- `./rag`: the Google Drive connector lists a shared drive again when its members or settings change, and every `fullListEvery` syncs (new option and config key, default 24 with `driveId`). Files of a shared drive are withheld unless `driveId` names that drive.
- `./rag`: a listing that failed on one page goes on from that page instead of starting over (within the same process).
- `./rag`: in background mode, connectors keep syncing at their own times after a failed index pass.

#### Fixed

- `./rag`: one file whose name has a space or starts with a dot no longer fails the whole index; it is skipped with a note.
- `./rag`: with `folderId` set, `createGoogleDriveConnector` no longer indexes changed files outside that folder; it deletes them from the index.
- `./rag`: `createGoogleDriveConnector` requests a permission's `domain`, so `resolveAccess` can map domain shares.
- `./rag`: `syncKnowledge` removes the ingestion status row of a deleted document, and an aborted `signal` ends a retry wait at once.
- `./rag`: HTML with many `script` or `style` elements, PDF text with many brackets, and `**` globs on long paths are handled in linear time.
- `./rag`: Unchanged documents keep their byte and chunk counts in the ingestion-status store.
- `./rag`: NUL characters are removed from synced text.
- `./rag`: connectors sync also in an index pass whose sources failed, so one file that cannot be embedded no longer holds back their revocations, deletions and new documents. A configured `google-drive` connector deletes stored files that a repeated full listing (a member change, or every `fullListEvery` syncs) no longer names.

#### Security

- `./rag`: status notes and `rag:status` show a source URL without credentials, query and fragment, and index failures as error codes, never the embedder's message.
- `./rag`: connector tokens are refs only. Google Drive and Confluence requests go over https to public addresses, without following redirects or server-supplied links, and reported errors carry a code or HTTP status, never a response body.

## [0.16.0-experimental.0] (2026-12-15)

- **Breaking (plan 260.1 Task 5):** `./rag` and `./wiki` now target kernel API level **3** (`requires: { api: 3 }`).

### Added

- `./rag` (plan 254 Task 9): `scope.tenantFrom: "config" | "session"` (default `"config"`) scopes `rag_search` and `context.build` to `SessionContext.ownership.tenantId` (failing closed with `"no knowledge scope for this session"` when absent), and `memoryRag(config, options)` accepts code-only `RagPackageOptions` (`authorizationFor` for verified per-retrieval `RagAccessConstraint` ACL enforcement and optional `store`). Setup fails closed when `authorizationFor` is used with a store that does not declare `authorization: "acl"` and `checkSourceAccess`; missing, throwing, invalid, or cross-tenant ACL constraints deny retrieval.

### Security

- `./rag` (**Behavior-changing**, plan 253 Task 9): `reranker`, `sources`, `store` and `scope` are `x-prism-authority` keys, refused from a project manifest (`config_scope_denied`).
- `./wiki` (**Behavior-changing**): the markdown store reads only its own source extracts (plan 253 Task 8). A `source.json` whose `path` is not `sources/<dir>/extract.md` for its own directory is skipped with one `warn` per load, `putSource` refuses the same shapes, and `sourceText` reads through the kernel's `resolveContainedPath`, so a linked extract outside the wiki root is not read. `createMarkdownWikiStore` gains an optional `warn` callback.

## [0.15.0-experimental.0] - 2026-12-09

Experimental prerelease line (`experimental` dist-tag). Moves peer and dependency ranges to `^0.15.0` (`@arnilo/prism`, `@arnilo/prism-tools`, `@arnilo/prism-memory-system`).

- `./rag` (**Fixed**): one unreadable, oversized, compressed-PDF, or non-UTF-8 document no longer fails the entire `indexSources` pass; failing files are skipped and reported in `IndexSourcesResult.skippedFiles` and `onSkip` (plan 246 Task 8).
- `./rag` (**Fixed**): `indexSources` no longer advances the scope generation per file, which had hidden earlier files indexed in the same pass (plan 219.1 Task 3).

## [0.14.0-experimental.1] - 2026-11-27

- Depends on `@arnilo/prism-memory-system` `^0.14.1` (was `^0.14.0`), the memory release cut with `@arnilo/prism` 0.14.2. No source change.

## [0.14.0-experimental.0] - 2026-11-23

### 0.13.0-experimental.0

Consolidated experimental knowledge capabilities into one bundle (plan 224 Task 8).
