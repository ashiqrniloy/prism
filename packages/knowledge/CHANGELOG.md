# Changelog

## [Unreleased]

## [0.15.0-experimental.0] - 2026-12-09

Experimental prerelease line (`experimental` dist-tag). Moves peer and dependency ranges to `^0.15.0` (`@arnilo/prism`, `@arnilo/prism-tools`, `@arnilo/prism-memory-system`).

- `./rag` (**Fixed**): one unreadable, oversized, compressed-PDF, or non-UTF-8 document no longer fails the entire `indexSources` pass; failing files are skipped and reported in `IndexSourcesResult.skippedFiles` and `onSkip` (plan 246 Task 8).
- `./rag` (**Fixed**): `indexSources` no longer advances the scope generation per file, which had hidden earlier files indexed in the same pass (plan 219.1 Task 3).

## [0.14.0-experimental.1] - 2026-11-27

- Depends on `@arnilo/prism-memory-system` `^0.14.1` (was `^0.14.0`), the memory release cut with `@arnilo/prism` 0.14.2. No source change.

## [0.14.0-experimental.0] - 2026-11-23

### 0.13.0-experimental.0

Consolidated experimental knowledge capabilities into one bundle (plan 224 Task 8).
