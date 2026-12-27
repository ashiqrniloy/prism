# @arnilo/prism-memory-system/core

> **Stable** with the `@arnilo/prism-memory-system` bundle since 0.14.0, under the
> [compatibility promise](https://github.com/ashiqrniloy/prism/blob/main/docs/compatibility.md).

The memory contracts, in-memory, SQLite, Postgres, and markdown vector stores, lineage, deletion propagation, source
repointing, recall scoring, limits, and JSON-schema helpers that `@arnilo/prism-knowledge/rag`,
`@arnilo/prism-knowledge/wiki`, and `@arnilo/prism-memory-system` (its session tiers and long-term memory)
share, so three packages cannot drift on how a memory record is scoped, scored, invalidated, or
stored.

This is a **plain library**: it is not an agent package, default-exports no `definePackage`, claims
no slot, and changes nothing on its own. Nothing in the kernel imports it, and installing it with
`prism add` is meaningless — a host gets it transitively through the memory packages.

## Install

```bash
bun add @arnilo/prism-memory-system
```

A host needs it only when it imports a memory package directly; the memory packages depend on it
themselves.

## Usage

```ts
import { createHashEmbedder, createMemoryVectorStore, type VectorStore } from "@arnilo/prism-memory-system/core";
// The Postgres stores are the one heavy dependency, so they live behind a subpath.
const { createPostgresVectorStore } = await import("@arnilo/prism-memory-system/core/postgres");
```

## What it provides

| Export group | Symbols | Purpose |
| --- | --- | --- |
| Contracts | `Memory`, `Embedder`, `VectorStore`, `MemoryScope`, `MemoryVectorRecord`, `MemoryLimits` | The types every memory package implements or consumes. |
| Embeddings | `createHashEmbedder`, `embedBatched`, `HashEmbedderOptions` | The deterministic hash embedder (tests and offline hosts) and bounded batching over any `Embedder`. |
| Vector stores | `createMemoryVectorStore`, `selectAdjacentRecords` | The in-memory vector store with lexical and vector queries. |
| Lexical analysis | `analyzeLexical`, `lexicalFields`, `stemLexical`, `lexicalCoverage`, `lexicalMatches`, `lexicalDice` | The one analyzer every store and lexical leg uses (see [Lexical retrieval](#lexical-retrieval-and-embedding-less-records)). Index, query, and coverage use the same terms. |
| Lexical scoring | `scoreLexical`, `queryLexical`, `mergeLexicalStats`, `resolveLexicalFieldWeights`, `DEFAULT_LEXICAL_FIELD_WEIGHTS` | The one BM25F scorer: stores match and count, this ranks and reports confidence. |
| Postgres (`./postgres`) | `createPostgresVectorStore`, `createPostgresMemoryStores`, `queryPostgres`, `buildMemoryDdl`, `buildVectorSearchDdl`, `qualifyTable`, `quoteIdentifier`, `backfillPostgresLexicalIndex`, `POSTGRES_LEXICAL_BACKFILL_BATCH` | The `pg`-backed vector and memory stores and DDL builders. `pg` loads only here. |
| SQLite (`./sqlite`) | `createSqliteMemoryStores`, `buildSqliteMemoryDdl`, `SqliteMemoryStoresOptions`, `SqliteMemoryStores` | Durable vector memory using Bun SQLite, exact cosine, and an FTS5 match index over the three analyzed fields. Schema version 8. The driver loads only when constructing the stores. |
| Markdown (`./fabric`) | `createMarkdownMemoryStores`, `CreateMarkdownMemoryStoresOptions`, `MarkdownIndexWrite`, `MarkdownMemoryStores`, `MarkdownReconcileReport` | OKF v0.2 markdown files as the canonical store with a derived, rebuildable SQLite index. Notes are human-readable and greppable under `<tenant>/<resource>/<kind-dir>/` (`facts`, `preferences`, `procedures`, `episodes`); control state lives in `.state.json`; `reconcile()`/`rebuild()` re-derive the index, and `updateResourceFile()` writes a resource-level file such as `project.md` under the store lock. |
| Lineage and deletion | `stampLineage`, `recordBlocked`, `listInvalidatedIds`, `revokedIdsAbsent`, `createDeletionPropagator` | Append-only invalidation records, layer ordering, and the deletion propagator over `DeletionPropagationHandler`s. |
| Repointing | `repointSource`, `applySourceRenames` | Move or rename an indexed source without re-embedding. |
| Scoring | `resolveRecallScoring`, `rerankRecallHits`, `deriveEntryImportance` | Composite recall scoring (similarity, recency, importance) with the documented tie-break. |
| Limits and validation | `resolveMemoryLimits`, `estimateTokens`, `validateAgainstJsonSchema`, `mergeJsonObjects`, `assertFiniteVector` | The shared limit defaults (the host's value is the cap), token estimate, and JSON validation the packages bound their inputs with. |
| Errors | `MemoryError`, `MemoryValidationError`, `MemoryValidationCode`, `MemoryLimitError`, `MemoryScopeError`, `MemoryConflictError`, `MemoryAbortError`, `MemoryLexicalIndexRebuildingError` | The one error family every memory package throws. `MemoryLexicalIndexRebuildingError` (`lexical_index_rebuilding`) is a lexical read on a Postgres store whose analyzed index is still backfilling. A `MemoryValidationError`'s `code` is `validation`, or a named code: `working_memory_retired` (a migration error), `episode_immutable` (a write that would modify a stored episode) or `episode_excerpts_too_large` (an episode over `episodes.maxExcerptBytes`). |

## Cost, security, and failure behavior

- **No model calls and no network.** The library embeds only through the `Embedder` it is handed;
  the default `createHashEmbedder` is local and deterministic. The Postgres stores open a connection
  only when a caller constructs one.
- **No secret reads.** The library never reads `process.env`. A Postgres connection, reranker key,
  or connector token is supplied already resolved by the consuming package.
- **`pg` is optional and lazy.** The root entry imports no `pg`; only `@arnilo/prism-memory-system/core/postgres`
  does, and it loads the driver dynamically. An agent that never touches the Postgres store never
  loads it.
- **Bounded by construction.** Every input is checked against the shared `HARD_*` caps before it
  reaches a store, and `assertFiniteVector` rejects a non-finite or wrong-dimension vector.
- **Fail closed.** A scope mismatch, an invalid identifier, a malformed cursor, an unsafe JSON key,
  or a non-JSON merge value throws the typed memory error instead of writing a partial record.
- **Deletion is append-only.** Invalidation is recorded as lineage metadata; a record is never
  mutated in place, so a revoked id stays revoked across layers and a resume.

## Batched lookup

`Memory.get(ids, { signal? })` returns redacted records from the bound tenant/resource/thread,
excluding invalidated, held, and revoked records and enforcing strict consent when configured.
Empty ids return an empty array; duplicates are collapsed; batches cap at 1,000 ids.
The in-memory, SQLite, and Postgres stores implement `VectorStore.getByIds(scope, ids, options)`;
custom stores must supply it for the memory system to read association-index neighbours. Raw store lookup returns stored records;
the `Memory` layer applies consent and invalidation before exposing them.

## Lexical retrieval and embedding-less records

A record may carry `embedding: []` (and no `embedderId`): a lexical-only record. All stores
accept it, skip it in the vector leg, and return `[]` for a vector query with an empty embedding.
The Postgres store allows a NULL embedding column for lexical-only rows.

**One analyzer.** `analyzeLexical(text)` NFKC-normalises and lower-cases the text, then splits it into
words with `Intl.Segmenter` (word granularity), so Chinese, Japanese and Thai text splits into words; where
the segmenter is missing it falls back to Unicode letter/number runs. A Latin-script token needs two or more
characters, drops English stopwords, and is stemmed conservatively (plurals, `-ing`, `-ed`, `-ly`, and a final `e` by
Porter's rules: "generate", "generated" and "generating" are `generat`; "noted" is `note`; "plane" never meets
"plan"); any other script's word is kept whole, single characters included. Every store indexes, and every caller
queries, these terms.

**Analyzer version.** Stores keep analyzed fields, so a change to what `analyzeLexical` writes carries a version
(currently 2, the final-`e` rule). A store opened on fields another version wrote analyzes them again: SQLite (schema
v7, `memory_config.lexical_version`) re-analyzes every row inside the open transaction; PostgreSQL
(`<table>_lex_state`) clears `lex_terms` in one transaction when the store runs migrations and lets the lexical backfill
below write them again, failing lexical reads by name until it ends. A store opened with `skipMigrations` leaves
another version's fields as they are. The association index's term nodes come from the same analyzer, so its version
moved with it and it rebuilds on open.

**Three fields.** `lexicalFields(record)` analyzes a note into `body` (the text), `keys` (the fabric note's
keywords, tags, context, path, key, and an episode's title and files) and `cues` (its `cues.entities`,
`participants` and `questions`). Each field is a space-joined analyzed term stream; repeats stay, for term
frequency.

**Stores match and count; one scorer ranks.** `VectorStore.lexicalQuery({ ...scope, terms })` takes analyzed
terms (`[...analyzeLexical(query)]`), never raw text: a term with anything but letters, marks and digits fails
with `MemoryValidationError`, and terms reach SQL only as bound parameters. It returns every record in the exact
scope that holds any term, after the ACL, invalidation and generation filters, each with its `fields` and
`score: 0`. `VectorStore.lexicalStats(scope, terms)` returns the scope's record count, each field's summed
length and each term's document frequency. `scoreLexical(candidates, terms, stats, weights)` ranks them by BM25F
(k1 1.2, b 0.75; field weights default body 1, keys 3, cues 2):

- `score` is relevance: BM25F over the query's saturation bound Σ idf·(k1+1), in [0,1);
- `coverage` is confidence: the IDF-weighted share of the query terms the record matched, Σ idf(matched) over
  Σ idf(query), in [0,1]. A rare unmatched term lowers it more than a common one, and padding a precise question
  with common words barely moves it.

Order and confidence come from the same terms. Ties break by sequence, then id. `queryLexical(store, query)`
does the match, the stats and the scoring in one call; several scopes' stats merge with `mergeLexicalStats`, so
IDF is taken over the union of the scopes and their scores share one scale. In a very small store an absent
query term has the largest IDF, so confidence there is low.

`queryLexical` returns the top `topK` of every record holding any term, but it does not always fetch them all. It
asks the store for the highest-IDF terms first. A record holding only the terms left out scores below their summed
share of Σ idf, so when the `topK`-th score already beats that share the result is settled; otherwise one more
`lexicalQuery` call adds the terms that score still allows. A store therefore sees one or two `lexicalQuery` calls
per query, each with a subset of the terms. A query with `onDeniedSources` is fetched whole, in one call.

**Slim reads decode only what is returned (plan 219.3 Task 9).** A store may also offer `lexicalMatch(query)`: the
same match, returning each record's `id` and `fields` only. It may include records the full query would hide.
`queryLexical` scores those rows and walks them by score, reading whole only the records that can reach the top
`topK`. It reads them by id through `lexicalQuery({ ...query, ids, skipMatch: true })`, which skips the term match
but still applies the ACL, invalidation and generation filters. A hidden record is skipped and the walk goes on
until `topK` visible records are held and the next score is lower, so the result equals the full read's, ties
included. Every bundled store implements it:

- SQLite and the markdown index select the id and the three fields and parse no record JSON, except once for a packed note.
- Postgres keeps every predicate in SQL and selects four columns.
- The in-memory store skips building the hit.

A store without `lexicalMatch`, or a query with `onDeniedSources`, is read through `lexicalQuery` as before. The
measured gain is in `docs/performance.md`.

| Store | Match | Statistics |
| --- | --- | --- |
| In-memory | scans the scope's analyzed fields (cached per record) | computed directly |
| SQLite and the markdown index | contentless FTS5 (`tokenize='ascii'`) over `lex_text`, `lex_keys`, `lex_cues`, matching stored terms exactly | per-term counts over the exact scope, cached per scope until a write (own, or another connection's `PRAGMA data_version`) |
| Postgres | `lex_terms && $terms` over a GIN-indexed `TEXT[]` of the distinct analyzed terms, beside `lex_body`, `lex_keys`, `lex_cues` | one indexed count per term, cached per scope until this store writes |

Every store declares `lexicalModes: ["fts", "bm25"]`.

`createMemory` derives its retrieval mode from the embedder: an embedder means `hybrid`
(vector + lexical fused with `fuseRankings`), no embedder means `lexical` (the store's
`lexicalQuery` alone). The mode is exposed as `Memory.retrieval`. `minSimilarity` checks the
active mode's [0,1] similarity: vector cosine before fusion in hybrid mode, IDF-weighted
confidence (`coverage`) in lexical mode. Hybrid hits expose the vector cosine as `similarity` and their retrieval leg;
lexical hits expose `coverage`.
`fuseRankings` exposes each candidate's RRF `score` separately from the original hit score.

## Directory aggregates

`Memory.countByKind({ asOf?, signal? })` and `Memory.topTags({ asOf?, limit?, signal? })` summarize the
bound thread's active fabric notes (`metadata.fabric.kind`) for the fabric's memory directory. A note is
active when it is inside its `validFrom`/`validTo` window at `asOf` (default now; a malformed timestamp
excludes it), has visible consent, is not invalidated, and is not `metadata.status: "candidate"`.
`topTags` unions each note's `tags` and `keywords`, counts a tag once per note, and orders by count
descending then tag ascending; `limit` defaults to 20 and caps at 500.

The in-memory store scans; SQLite and Postgres run one `GROUP BY` (SQLite over `json_extract` /
`json_each`, Postgres over `jsonb`). Both are optional `VectorStore` members (`countByKind`, `topTags`);
a custom store without them makes the `Memory` methods throw `MemoryScopeError`, and the directory
then omits counts. The shared memory conformance suite checks all three stores against the same fixture.

## Lifecycle scan, resources, and the scope clock

Three optional `VectorStore` members serve the fabric's maintenance pass (plan 188.4):

- `scanMetadata({ scope, limit, cursor? })` pages `{ id, metadata, createdAt, lastAccessedAt }` over
  every thread of one resource, ordered by `(threadId, id)`. It never returns text or embeddings, so
  a pass over a project costs metadata only. `scope` is `{ tenantId, resourceId }` — no thread — and
  `nextCursor` is opaque. Rows follow export rules: explicit `consent.visible: true` and not blocked
  by an invalidation (a legal hold or a forgotten derived note stays out).
- `listResources({ tenantId, prefix? })` returns the distinct resource ids of a tenant, optionally
  narrowed to a literal id prefix, for scope widening across projects.
- `scopeCounter.get` / `scopeCounter.increment({ tenantId, resourceId, name })` is one atomic,
  non-negative integer per resource. The only name is `"sessions"`: the fabric ticks it once per
  session per active scope, so decay and archival count sessions worked rather than calendar days.

Each is optional, and the shared conformance suite skips the blocks a store does not declare. The
fabric's `maintain()` fails closed with `MemoryValidationError("maintenance requires scanMetadata")`
on a store without the scan; recall and writes are unaffected. SQLite keeps the counter in
`memory_scope_counter` and mirrors `status`, `storage` (`importance`), and `last_use_ordinal` as
columns so the scan never parses record JSON; schema v3 migrates a v2 index and backfills those
columns. The markdown store keeps the counter in `<resource>/.state.json` (the index cannot rebuild
it) and delegates the scan and listing to its index. Postgres adds
`<table>_scope_counter` with `CREATE TABLE IF NOT EXISTS`, so reopening is idempotent.

## SQLite persistence

```ts
const { createSqliteMemoryStores } = await import("@arnilo/prism-memory-system/core/sqlite");
const stores = await createSqliteMemoryStores({ path: "./memory.sqlite", dimensions: 64 });
// Pass stores.vectorStore to the memory consumer.
// Close after all memory operations finish.
stores.close();
```

Requires Bun >=1.4.4 and an existing parent directory. New files use mode 0600; existing
file permissions are preserved. Unknown schemas and corrupt files fail with
`MemoryValidationError`. Optional dimensions are persisted and checked on reopen.
Each write batch commits atomically. Scope, ACLs,
invalidation (including legal holds), generation pointers, consent metadata, and share
grants survive reopening. Share grants are isolated by tenant, resource, and parent thread.

Vector search scores every row in the exact scope: O(rows × dimensions) for cosine
scoring, followed by sorting. This is intended for about 50k notes per scope; use
Postgres+pgvector beyond that scale. Lexical search matches analyzed terms through the FTS5
index, each bound as a quoted literal joined with OR, never as FTS syntax; `scoreLexical`
ranks the matches. Both searches apply ACL and invalidation filters before selecting topK.

Schema version 5 (plan 219.1 Task 3) splits the lexical index into the three analyzed fields.
Opening a version 2, 3 or 4 file migrates it in one transaction: it adds `lex_cues`, re-analyzes
every row, and rebuilds the FTS5 table. A newer version fails with `MemoryValidationError`. The caller controls path containment; this library does
not enforce a filesystem root.

Schema version 8 (plan 223.1 Tasks 3 and 4) stores each thing once:

- the note text has no column of its own, and the record leaves out what its row holds already: the id, the scope, an
  empty embedding, and `metadata.generated.sourceEntryIds` when `metadata.fabric.sourceEntryIds` is the same list;
- association edges are pairs of numbers over one table of names, and a name goes with its last edge;
- the FTS5 table (`content=''`, `contentless_delete=1`, `detail=none`) keeps no copy of the analyzed fields and no
  positions, because it only answers which notes hold a term. It needs SQLite 3.43 or later, which Bun brings on Linux
  and Windows; on macOS Bun may load the system's library.

The store puts all of it back on every read, so records are as they were written. The layout is not an interface: read
notes through the store, not by SQL. `record.$.metadata` is plain JSON in every row; `$.text` is absent from a packed one
(below). The table declares its integer key, `row_key`, and the indexes point at it, because SQLite may renumber
undeclared row ids on `VACUUM`. Opening a version 2-7 file writes every note again in the open transaction, so an
interrupted migration leaves the old file as it was, and then gives the freed pages back. The first open of a file is therefore slower, once. No process with an
older version of this package can use the file afterwards. When another connection holds the file for more than 5 s, an
open fails with an error that says so, and the markdown store keeps its index instead of rebuilding it.

`vectorStore.compact(scope)` packs the scope's notes (every thread of the resource when `threadId` is left out) and
returns `{ packed, bytesBefore, bytesAfter }`. It loses nothing: every read, search, score, page and export answers the
same after it, and neither a sequence nor the `changes` counter moves. What it does and costs:

- A note's text is deflated against a dictionary of up to 12,000 characters of its thread's latest texts, and its
  analyzed fields are dropped; the full-text index keeps the terms. The fields are worked out again when a search matches
  the note, and remembered, up to 16 million characters per open store. So the first searches after an open are slower by
  roughly 0.05-0.1 ms per matching note, and later ones by the few texts they return. A search that matches more text
  than is remembered works the fields out every time.
- A note written again, for any reason, is stored plain. The next call packs only the plain notes. The write that packs
  is up to 256 notes long; other work of the process runs in between, and an aborted `signal` stops there. Notes packed
  so far stay packed and the call returns what it did.
- The dictionary holds note text. Deleting or rewriting a note whose text is in it builds the dictionary again and packs
  its notes again in the same transaction, up to about 4,300 of them (a few hundred milliseconds); any other delete costs
  what it did. A dictionary never holds text of another thread. A text longer than 12,000 characters is packed without
  one, so that work stays bounded.
- Packing is not encryption. A forgotten text leaves the file, its packed copy and the dictionary with it
  ([Forgotten text](#forgotten-text)).
- A packed text carries a checksum. A damaged one, or one whose dictionary is missing or not its own, fails with
  `MemoryValidationError` code `packed_text_corrupt`, naming the note, in every read that needs the text. The note can
  still be deleted or written again, and `compact` packs the others without a damaged dictionary. Through `createMemory`,
  `forget`, `correct` and `applyRetention` work on it and on every other note of its thread; `setConsent` works on the
  others. `getByThread` and `listByThread` take `text: false` for a caller that reads no text: a store may then answer `""`.
- The file itself gets smaller at the next `reclaimSpace()`.

The markdown store packs only its derived index. The in-memory and Postgres stores have no `compact`; Postgres compresses
long values itself.

`vectorStore.reclaimSpace()` gives the space deleted and packed notes held back to the disk and returns `{ freedBytes }`. SQLite
keeps those pages for later writes otherwise, so deleting notes alone never makes the file smaller. It merges the
full-text index, which holds a deleted note's terms until then, and runs `VACUUM`. In WAL mode it also checkpoints the
log; if a reader holds the log, the file shrinks at the next checkpoint instead. `VACUUM` rewrites the whole file: call
it from upkeep, not after each delete. It blocks the process while it runs and needs free disk space of up to twice
the file's size. It does nothing and returns 0 when less than a fifth of the
pages are free and packing has saved less than a twentieth of the file since the last rewrite (packing leaves its room
inside pages that stay in use, so the store counts it apart) and no forgotten text waits to be erased (below), when another connection is reading or writing (it does not wait), or when the disk is too full for the
copy. The markdown store reclaims its derived index the same way. The Postgres store leaves this to autovacuum and,
like the in-memory store, has no such method.

### Forgotten text

**Forget erases the note from the live database file; it does not reach backups, snapshots, exports, the session
transcript or old disk blocks.** This holds for the SQLite store and for the markdown store's files and index. It is not
encryption or a secure wipe of the disk: a file system or an SSD may keep the blocks that were written over.

**Postgres is not covered.** A deleted row stays in the table's files as a dead row until `VACUUM` has run, and also in
the write-ahead log, on replicas and in base backups. Those are the database administrator's to manage.

What is erased: the note's text in every form the store keeps it (the record, the analyzed search fields, the packed
copy, the dictionary its text was in, its words in the search index), its metadata, and the names (people, things) that
only this note used. What stays: the note's id, scope, date and reason in the deletion record, and any other note
that says the same.

| Action | The text |
| --- | --- |
| `forget`, `applyRetention`, the store's `delete` | erased before the call returns |
| `correct` | the old text and its words are erased before the call returns; tags, keywords and cues stay as they are |
| Any other write that replaces a note's text (`upsert`) | the old text is overwritten; its words can stay in the search index, and a copy in an unused part of a page, until the next `reclaimSpace()`. In a file over 64 MiB that copy can stay until the first `reclaimSpace()` after a forget |
| `setConsent({ visible: false })`, a legal hold, `createDeletionPropagator` | kept: these hide a note and can be undone. Call `forget` to erase it |

How it works, and what it costs:

- Every connection sets `PRAGMA secure_delete=ON`, so SQLite writes zeros over what it deletes.
- A deletion merges the full-text index once per call, in its own transaction. A batch of any size pays once. A caller
  that deletes in several calls passes `erase: "later"` to all but the last (`VectorWriteOptions`); `forget` does.
- `secure_delete` misses one case: when SQLite moves rows between pages it can leave a copy in the unused part of a page.
  So after the commit the store reads through the file, and rewrites it (`VACUUM`) when it finds such a copy. In a test
  with many changing notes about one forget in thirteen needed that; when every note names many people or things no other
  note does, most can.
- In WAL mode the store then empties the log into the file.
- Measured 2026-12-26 on a busy machine (Bun 1.4.5, Linux x64), median of 40 deletes on a memory disk, with this work
  against without it: 7 ms against 1 ms at 300 notes (0.7 MB), 176 ms against 66 ms at 10,000 notes (19 MB). On an SSD at
  300 notes it was 49 ms against 15 ms. A forget that also rewrites the file adds about 0.1 s per 20 MB. The merge leaves
  some free pages, which later writes use: over 200 forgets at 10,000 notes the file grew once, by about 5%, and then
  stayed that size. An ordinary write pays one small read.
- A file over 64 MiB is not read through or rewritten at once, because that would block the process too long and take as
  much memory. The deleted rows, dictionary and words are gone at once there too, but a possible copy in an unused part
  of a page goes only at the next `reclaimSpace()`, which then rewrites the file. Sleep's `pack` job calls it; a host
  without Sleep should call it from its own upkeep.
- In WAL mode another connection that is reading delays the erasing and not the forget: the note is gone from every
  read, and the file keeps a mark that the next write, open, `close()` or `reclaimSpace()` acts on. A step waits for
  the other connection for at most about 50 ms, so each write in that time can take that much longer. A disk with no
  room for the rewrite does the same, and each write then tries the rewrite again.
- In the default journal mode SQLite lets nobody write while another connection is inside a read transaction, and in
  either mode only one connection writes at a time. A forget waits 5 seconds for it, like every write, and then fails
  with `SQLITE_BUSY`; nothing is deleted, so call it again. It also fails, with `SQLITE_FULL`, on a disk with no room
  at all.

A file written before this version can hold text forgotten long ago, so it is rewritten once. A version 2-7 file is
rewritten in the open that migrates it, whatever its size: that open writes every note again anyway. A version 8 file
that was never cleaned is rewritten on open up to 64 MiB, and at the next `reclaimSpace()` above that. If the file is busy or the disk
full, the store opens as usual and does it later. The rewrite needs free disk space of up to twice the file's size.

In the markdown store a forget deletes the note's file, rewrites `index.md` and the file map at once (also with
`indexWrite.coalesceMs`), and erases the note from the derived index as above. `log.md` keeps the id and no text. A
temporary copy a crash left behind is deleted at the next open. `rules.md` is written again when the rules block is next
built. If you keep the directory in git, its history keeps the old files.

## Postgres lexical index

The Postgres store indexes the same analyzed fields as every other store (plan 219.1 Task 3): `lex_body`,
`lex_keys`, `lex_cues` (TEXT) and `lex_terms` (the distinct terms, `TEXT[]`, GIN-indexed). PostgreSQL's text
parser never sees the raw text, so a term matches exactly what `analyzeLexical` wrote. `buildVectorSearchDdl`
drops the old `text_tsv` and `note_subject_tsv` columns and their indexes.

A table written before these columns existed is backfilled on open, when the store runs migrations (the default),
in the background, in batches of `POSTGRES_LEXICAL_BACKFILL_BATCH` (500) rows; each batch reads only rows whose
`lex_terms` is still NULL, so a stopped backfill resumes where it stopped. Until no such row remains, `lexicalQuery`
and `lexicalStats` fail with `MemoryLexicalIndexRebuildingError` (`lexical_index_rebuilding`), never a silently
partial result, and `memory.recall` reports that failure by name. `close()` waits for a running backfill. A store
opened with `skipMigrations` never backfills; run `backfillPostgresLexicalIndex(pool, { schema, table, batchSize })`
until it returns `remaining: false`.

## Markdown stores (`./fabric`)

```ts
const { createMarkdownMemoryStores } = await import("@arnilo/prism-memory-system/core/fabric");
const stores = await createMarkdownMemoryStores({ root: "./memory/notes" });
// stores.vectorStore satisfies the same contract as the SQLite store.
// stores.reconcile() re-indexes changed files; stores.rebuild() re-indexes every file.
await stores.close();
```

The files are canonical and the SQLite index at `<root>/.index.sqlite` is a derived, rebuildable
cache. Each durable record is an OKF v0.2 markdown file at
`<root>/<tenant>/<resource-path>/<dir>/<slug>--<id8>.md`, where `<resource-path>` is `resourceId`
split on `/` (1–4 validated, percent-escaped segments) and `<dir>` is `facts`, `procedures`,
`episodes`, or `entries` (`archive/<dir>` for superseded, expired, `status: archived`, or
invalidated notes). The thread is never a path segment: it is `prism.thread_id` in the frontmatter
and an index column, and every query still filters by it. `file`-kind records are index-only; the
user's file is the source and file reconcile re-derives them.

Frontmatter carries the OKF fields (`type`, `title`, `description`, `tags`, `keywords`, `status`,
`valid_from`, `valid_to`, `supersedes`, `sources[]`, `generated`) plus a `prism:` map with `id`,
`scope`, `thread_id`, `sequence`, `created_at`, `importance`, `consent`, `last_accessed_at`,
`embedder_id`, `generation`, `flags`, and the remaining record metadata. An editable OKF field wins
over its `prism` duplicate on read, and records round-trip exactly. Values are emitted as JSON (a
YAML 1.2 subset) and parsed with `Bun.YAML`. Embeddings are never written to files; with
`dimensions` set they live only in the index, so a rebuild without an embedder leaves them empty and
recall degrades to lexical.

Long-term working memory was removed in 0.13.0 (plan 216 Task 7): a store that still holds a
`<resource-path>/working/<thread>.md` note fails to open with `MemoryValidationError` code
`working_memory_retired`, naming the file and how to export it; move the `working/` directory out of the
root to reopen. The SQLite and Postgres drivers no longer create a `working_memory` table and never read
one an older version left. Control state — invalidations, ACL grants, share
grants, and generation pointers — is `<resource-path>/.state.json`, keyed by thread inside and
written atomically; it is the source of truth and is replayed into a rebuilt index.

Writes take a cross-process `<root>/.lock` (`open wx`, 5 s retry, stale after 30 s when the owner
pid is gone) and are queued in-process. A write puts the file first (temp file + `rename`) and then
the index transaction; a delete unlinks the file then the row. `index.md` (OKF §8 root) and `log.md`
(newest first, ids and verbs only, capped at 2,000 entries with older ones rotated to
`log-<yyyy>.md`) are rewritten under the lock after each batch; their bytes depend only on the entries, and an
edit to `log.md` made outside the store is kept. `indexWrite: { coalesceMs }` (default `"each-batch"`) defers the
`index.md` write: a write first creates `<root>/.index.pending`, and the file is then written at most once per
interval, on `flush()`, on `close()`, and on `reconcile()`/`rebuild()`, which also remove the marker. The store keeps
its `.lock` until the deferred write, so no other process writes in between; `coalesceMs` must be below `lock.staleMs`,
and another writer can wait up to `coalesceMs`. A delete or a correction writes `index.md` at once. The trade: a reader of `index.md` may see it up to `coalesceMs` behind.
A crash leaves the marker, and the next open writes the index from the derived map. The bytes are the same in both
modes; notes, `log.md` and the derived index are written as before. The derived path → entry map is `<root>/.index-files.json` (a
snapshot) plus `<root>/.index-files.journal.jsonl`, to which each write appends only the entries it changed. Open
replays the journal onto the snapshot; reconcile, rebuild, a journal longer than the map, and a write that removes an
entry (so a deleted note's title and description do not stay behind) fold it back into the snapshot; an edit appends. A torn, unparsable or newer-version journal is never trusted: the map is dropped and the open rebuilds the
index from files. Open creates (or migrates to) the index in the current SQLite schema and reconciles in bounded batches; a missing or
corrupt index is rebuilt from files plus `.state.json`. The two map files are derived, like the index, and are never
exported.

Every path resolves under `root` with a `realpath` check, files are written `0o600` and directories
`0o700`, and `log.md` never contains note text. Legal-hold notes refuse `forget` and keep their files.

### Notes written by a newer version

A note file whose `prism.metadata.fabric.v` is above 1 is **unreadable** to this version. The store indexes it
(so its id resolves and an explicit delete works) but never parses it further: the whole file is kept in
`metadata.okf.raw`, every writer re-emits those exact bytes, and the file is not rewritten, renamed, moved,
archived or evicted by reconcile, rebuild, a tombstone, `memory:export` or `memory:import`. The package that owns
the metadata can add reasons through `classifyNote(record)` (the fabric adds `invalid-fabric`).
`stores.reconcile()` and `stores.rebuild()` report `unreadable` and `unreadableReasons`, and
`stores.unreadable()` returns the same counts. A store whose `.index-files.json` predates this version learns
which files are unreadable on the next `rebuild()`.

`reviewEdit(record, previous)` is the owning package's chance to look at a note whose file changed outside the store,
before it is indexed. `previous` is the indexed version the edit replaces, when there is one. Return `undefined` to
index the file as parsed, `{ record }` to index a reviewed version and write it back to the same file, or
`{ reject: { verb, note } }` to keep `previous` indexed, leave the file as written, count it in `malformed` and log
`verb` (with `note`) against the writer `human` once, until the file changes. It is never called for an unreadable note. The
fabric uses it to review a person's edit to a concept note.

Top-level frontmatter keys this version does not know are kept in `metadata.okf.extra` and written back on every
render, so a readable note edited by a newer version keeps them through a touch, an edit or an import.

## Compatibility

> The bundle graduated at 0.14.0, so this contract sits under the kernel's
> [compatibility promise](https://github.com/ashiqrniloy/prism/blob/main/docs/compatibility.md).

At API level 1 the export names and signatures in [Stable exports](#stable-exports), the `VectorStore` and
`Embedder` contracts, the DDL builders and the note-file rule below are frozen for the whole `0.13.x` line and every
later minor version (the same promise plan 185 Task 5 makes for the kernel).

- `VectorStore` requires exactly `upsert`, `query` and `delete`. Every later capability is an optional method or a
  declared flag (`lexicalModes`, `authorization`, `lineage`, `scopeCounter` are the existing pattern), never a new
  required member, so a store written against 0.13.0 keeps working. A consumer that needs an optional method names it
  when it is absent (`MemoryScopeError: … requires a getByThread-capable vector store`; the fabric turns a missing
  `scanMetadata` into a setup status note and a `no_scan` maintenance result) instead of acting on nothing.
- `Embedder` is `id`, `dimensions`, `embed`, and the optional `available` probe. Nothing is added to it.
- A note file is read by one rule: an unknown key is kept, an unreadable note is kept as written (above), and nothing
  deletes what it cannot read. Only an explicit `memory.forget` or a store-level delete by id removes it.

`src/__tests__/store-contract.test.ts` pins both interfaces at the type level.

### May change in a minor version

- The memory-package shared helpers listed under [Stable exports](#stable-exports); they exist for sibling packages,
  not for a host.
- Scoring, ranking, limits, cursor encodings and internal constants.

### Needs a new name or an explicit opt-in

- A new required `VectorStore` or `Embedder` member, or a new export name. A capability is added as an optional member
  or a declared flag, never by changing an existing required one.
- A change to the note file format that older versions could not keep as written.

### Stable exports

`src/__tests__/root-exports.test.ts` freezes the barrels. Adding or removing a name is a deliberate API decision.

- **Stable (API level 1).** From the root: the six error classes (`MemoryError`, `MemoryAbortError`,
  `MemoryConflictError`, `MemoryLimitError`, `MemoryScopeError`, `MemoryValidationError`), `createHashEmbedder`,
  `createMemoryVectorStore`, `createDeletionPropagator`, `listInvalidatedIds`, `revokedIdsAbsent`, `repointSource`,
  `applySourceRenames`, and every contract type. From the subpaths: `createMarkdownMemoryStores` (`./fabric`),
  `createSqliteMemoryStores` and `buildSqliteMemoryDdl` (`./sqlite`), and the Postgres stores, DDL builders,
  `qualifyTable`, `quoteIdentifier`, `queryPostgres`, `DEFAULT_MEMORY_SCHEMA` and `DEFAULT_VECTOR_TABLE` (`./postgres`).
- **Memory-package shared helpers — no host promise.** The rest of the root (`assert*`, `lexical*`, `fuseRankings`,
  `redactJson`, `scopeKey`, `stampLineage`, `resolveMemoryLimits`, `RECALL_OVERSAMPLE`, and so on) exists because
  `memory-fabric`, `memory-rag`, `memory-wiki` and `memory-compaction` import it. A host should not. They may change in
  a minor version.
- **Not exported.** Tuning constants (`DEFAULT_*`, `HARD_*` other than the three above), cursor codecs, directory
  scanning, lineage parsing and the Postgres identifier validator are package-internal.

## License

MIT

## Scoring and shared context

Unrated importance is neutral `0.5`. With `recencyWeight > 0`, `halfLifeMs` is required;
`recencyBasis` defaults to `"accessed"` and decays from `lastAccessedAt`, falling back to
`createdAt`. Choose `"created"` to retain creation-based decay.

`Memory.touch(ids)` marks used entries with one batched upsert and preserves their content,
consent, and importance. Recall never touches automatically: passive injection must not
reinforce irrelevant memories. Call touch only for explicit recall or cited ids when using
access-based recency (at most one write batch per recall and one per turn with citations).

`fuseRankings(lists, { k: 60 })` merges `{ hits, leg: "vector" | "lexical" }` rankings by RRF;
`k` defaults to 60. Scope is part of identity, ties are deterministic, and the first hit's
original score is preserved. This replaces RAG's `fuseReciprocalRank` export.

`withTailContext(draft, blocks)` inserts one system message before the latest user message,
or appends when there is no user. It preserves the prefix and later tool rounds and attaches
`metadata.contextBlocks` with each block's title, source, itemIds, and token estimate.
Pass source/itemIds/tokens in each block's metadata; absent tokens are estimated.
Apply it on every model call with a `context.build` hook priority below `-1000`, after
context engineering's fold/budget handler. The helper changes only the provider view.
