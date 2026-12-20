# Changelog

## [Unreleased]

### Added

- `./rag` (plan 254 Task 9): `scope.tenantFrom: "config" | "session"` (default `"config"`) scopes `rag_search` and `context.build` to `SessionContext.ownership.tenantId` (failing closed with `"no knowledge scope for this session"` when absent), and `memoryRag(config, options)` accepts code-only `RagPackageOptions` (`authorizationFor` for verified per-retrieval `RagAccessConstraint` ACL enforcement and optional `store`). Setup fails closed when `authorizationFor` is used with a store that does not declare `authorization: "acl"` and `checkSourceAccess`; missing, throwing, invalid, or cross-tenant ACL constraints deny retrieval.

### Security

- `./rag` (**Behavior-changing**, plan 253 Task 9): `reranker`, `sources`, `store` and `scope` are `x-prism-authority` keys, refused from a project manifest (`config_scope_denied`).
- `./wiki` (**Behavior-changing**): the markdown store reads only its own source extracts (plan 253 Task 8). A `source.json` whose `path` is not `sources/<dir>/extract.md` for its own directory is skipped with one `warn` per load, `putSource` refuses the same shapes, and `sourceText` reads through the kernel's `resolveContainedPath`, so a linked extract outside the wiki root is not read. `createMarkdownWikiStore` gains an optional `warn` callback.

### Fixed

- `./rag` (**Behavior-changing**, plan 261 Task 11): a re-index deletes files that are gone (`IndexSourcesResult.deleted`), only for records a fully enumerated configured source marked (`metadata.ragIndexSource`, `RAG_INDEX_SOURCE_KEY`); unreadable sources, skipped files and other writers' records are kept, colliding source ids are skipped, one caller's abort no longer aborts the shared index, `rag:reindex` replaces the cached index and never overlaps it, and `replaceSource` rebuilds an unchanged digest indexed by a different embedder.

### Performance

- `./rag` (plan 261 Task 11): unchanged files are skipped by SHA-256 digest (no embed call), and `indexConcurrency` (default 4, 1–32) documents are indexed at once.

## [0.15.0-experimental.0] - 2026-12-09

Experimental prerelease line (`experimental` dist-tag). Moves peer and dependency ranges to `^0.15.0` (`@arnilo/prism`, `@arnilo/prism-tools`, `@arnilo/prism-memory-system`).

- `./rag` (**Fixed**): one unreadable, oversized, compressed-PDF, or non-UTF-8 document no longer fails the entire `indexSources` pass; failing files are skipped and reported in `IndexSourcesResult.skippedFiles` and `onSkip` (plan 246 Task 8).
- `./rag` (**Fixed**): `indexSources` no longer advances the scope generation per file, which had hidden earlier files indexed in the same pass (plan 219.1 Task 3).

## [0.14.0-experimental.1] - 2026-11-27

- Depends on `@arnilo/prism-memory-system` `^0.14.1` (was `^0.14.0`), the memory release cut with `@arnilo/prism` 0.14.2. No source change.

## [0.14.0-experimental.0] - 2026-11-23

### 0.13.0-experimental.0

Consolidated experimental knowledge capabilities into one bundle (plan 224 Task 8).
