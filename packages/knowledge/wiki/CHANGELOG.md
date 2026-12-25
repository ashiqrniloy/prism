# Changelog

## [Unreleased]

- **Wiki accumulation coverage and bounded curator pass concurrency (plan 222 Task 5).**
  - *Metadata-first unbound scanning and specificity-aware clustering:* `WikiOntologyPort` gains optional `pendingMeta?(scope, options)` (`OntologyNoteMeta`, `OntologyPendingMetaOptions`, `MAX_UNBOUND_SCAN_PAGES = 8` × 500 rows), avoiding body reads for notes with stored keywords and caching derived keywords for plain notes, with backwards-compatible fallback to `pending()` when absent. `planScope` / `keywordClusters` suppresses stop-like keywords and (>25% doc-share) broad buckets when narrower clusters meet `minNotes`, ranks candidate clusters by IDF-weighted specificity, and filters already-declined clusters before capping at `MAX_CLUSTERS = 4`.
  - *Bounded in-pass concurrency:* `runWikiPass` runs up to 3 independent due items concurrently per scope (internal constant; no new config field) while serializing store mutations (`applyConceptEdits`, `bind`, `settle`, `.wiki-state.json`) and re-checking new subject slugs under a per-scope lock, propagating `AbortSignal` across all in-flight calls and accumulating tallies and declined keys in deterministic planned order.

- **Curator declined-attempt persistence and passive pointer fidelity (plan 222 Task 4).**
  - *Persisted declined attempts:* `WikiScopeState` gains optional `declined?: readonly string[]`, persisted per scope in `<scope>/.wiki-state.json` and bounded to 256 opaque attempt keys (FIFO/LRU eviction; malformed entries ignored fail-closed). `runWikiPass` / `createCurator` hydrates persisted keys before planning and writes back only when a pass declines new attempts, preventing re-curation of identical declined clusters across restarts.
  - *Tool-kind-aware path pointer tracking:* `createWikiPointer` tracks touched workspace paths by declared `ToolKind` (`"read" | "edit" | "delete" | "move"`, ignoring `memory.*`, `wiki.*`, and `wiki_ingest`), falling back to `read`/`edit`/`write`/`read_file`/`write_file` when `kind` is absent.
  - *Single-token pointer precision and wording:* `conceptInPlay` still matches `appliesTo` globs and multi-token names directly, while single-token subject/title/alias matches now require at least one additional distinct turn token overlapping the concept's non-stale claims/body. The `wiki:pointer` block uses advisory wording (`"A wiki concept may be relevant; read it with wiki.read if useful:"`) while keeping `conceptPointerLine` unchanged.

- **The wiki on the final long-term memory (plan 222 Task 1).** Behavior-changing:
  - *Verified evidence only.* A candidate memory note (Rehearsal's and Sleep's writes until use verifies them) is no longer pending, bound, counted by the co-read or accumulation trigger, or accepted as a new citation (`not a readable active note`). Claims that already cite a note memory later demotes to candidate stay.
  - *Every memory change reaches the claims, with no model call.* Sleep's conflict supersession (`retired`) marks the citing claim stale (queued for repair, not rendered); a duplicate merge repoints the citation to the survivor through the merged note's `mergedInto`; an archive keeps the claim, which reads end with `[archived evidence]`; forget and revoke retract as before. Before, a superseded, merged or archived note all marked their claims stale.
  - *The lineage reconcile* (every cited id read back) now runs at the start of every `wiki:consolidate` as well as on open, so a pass scheduled after `memory:sleep` sees Sleep's changes. `refresh({ lineage })`.
  - `wiki:consolidate` takes `{ scopes?, maxSubjects? }` (unknown arguments are refused), and its report gains `reconciled`. `WikiReconcileReport` gains `repointed`.
  - **Breaking for a caller of the port:** `WikiOntologyPort.readable()` is replaced by `evidence()`, which returns each deliverable id with its state (`WikiEvidenceState`: `active` or `archived`). `renderConceptRead` takes the archived ids.
  - README: new `## Reading memory` (the change table) and `## Scheduling` sections, and the cost of a scheduled run.

- **Long-term memory now comes from `@arnilo/prism-memory-system` (plan 216 Task 5).** The wiki's `memory.ltm` reader is unchanged; the service is provided by `memorySystem({ ltm })` instead of the retired `@arnilo/prism-memory-fabric`, with the same `scopeId` hash, so a wiki store pinned to it still opens. The dev dependency moved to `@arnilo/prism-memory-system`. Package-level tests no longer write `.prism/wiki` under the package directory.

- **Renamed `@arnilo/prism-wiki` and moved out of memory (plan 216 Task 3).** Was `@arnilo/prism-memory-wiki`; no alias. The ontology code moved here from the fabric (codec, binding, review, render, pointer, the deletion cascade). Concepts, claims, relations, bindings and ingested sources live in the wiki's own store (`root`, `store`), memory is read through the read-only `memory.ltm` service, and the package requires no service. New `wiki.search` and `wiki.read` tools, the passive pointer (`pointer`), `search.maxClaimsRendered` and `bindThreshold`. `wiki_ingest` stages under `<root>/sources/` and records a wiki source, never a memory note. `wiki:status` reports `memory` and `sources`. The factory is `wiki()` (was `memoryWiki`).

- **Experimental in 0.13.0 (plan 215 Task 4).** The README opens with the experimental notice: install with `bun add @arnilo/prism-memory-wiki@experimental`, outside the stability promise of the stable packages, and the API, config, preset contents and defaults may change or be removed in any release until the package graduates.

### Fixed

- Notes stored without keywords now form unbound keyword clusters: the fabric port supplies the archive path's deterministic keywords for them (plan 208 Task 5). Before, a plain `remember` note never reached the accumulation trigger.

### Added

- Source ingest into the ontology (plan 207 Task 8): `wiki_ingest` and `wiki:ingest` stage the original and a UTF-8 extract under `<tools.root>/sources/<utc>-<slug>/` and index the extract as a fabric `file` note in the `project` scope, through the `memory.fabric` port's new `indexSource`. The note carries title and frequent-word keywords, so the fabric binds it to the one subject that fits (marking that concept for the next pass) and an unbound source clusters. An ingested source counts as `consolidate.minNotes` notes toward the accumulation trigger, so one source is due on its own. The result gains `noteId`, `scope`, `indexed`, `subject` and `refused`; claims cite `noteId`, and forgetting the note removes them. The staging rules are unchanged: `path` stays inside `workspaceRoot`, a `url` is SSRF-checked and needs `web.fetch`, the PDF parser, image stubs, the byte caps and the fail-closed format list. New: the tool fails closed without the fabric's `tools.root`, a text that trips the trust scan is staged but not indexed, and a symlinked `sources/` is refused. `ingestWikiSource` takes `stageRoot` (default `workspaceRoot`) in place of `ingestRoot`.
- Claim lint (plan 207 Task 7): `wiki:lint [scope]`, a read-only report per scope (`user`, `project`, `team`) over the ontology. It makes no model call and reads the `memory.fabric` port only. One table of rules in `src/lint.ts` reports unresolved citations and alias collisions (the only two that make the report `ok: false`), stale citations, uncited human claims, claims resting only on candidate notes, relations to subjects that are no longer live, concepts over `consolidate.maxClaimsPerConcept`, team concepts whose citations are shared without evidence, concepts a person edited since the curator last wrote them, bodies that no longer parse, and unbound notes older than three of this process's concept passes. About 0.1 s for 2,000 concepts on the in-memory store. New exports `WIKI_LINT_COMMAND_NAME` and the `WikiLint*` report types.
- The concept pass (plan 207 Task 6): a background pass, one model call per due subject or cluster, that turns the fabric's cited evidence into concept notes through closed, cited, incremental edits (`edit_concept`: `create_subject`, `bind`, `add_claim`, `update_claim`, `retire_claim`, `merge_claims`, `add_relation`, `add_open_question`, `note_contradiction`). Triggers are co-read (primary), accumulation and repair; the answer is validated whole and fails closed; a shape failure gets one repair call. Config `consolidate.minCoReads`, `consolidate.triggers`, `consolidate.minIntervalTurns` and `consolidate.workerLimits`. Command `wiki:consolidate`; `wiki:status` reports the last pass and its cost; one `wiki.consolidated` package event per pass that did work. Capabilities `background` and `session-state`.
- Dependency on `@arnilo/prism-memory-observational` for the worker loop and its limits.

### Changed

- `wiki_ingest`'s tool schema no longer has a top-level `oneOf` (plan 208 Task 8). Strict OpenAI-style gateways refuse a root combinator (OpenCode Go answered 400 `invalid_function_parameters`). "Exactly one of `text`, `path` or `url`" is now stated in the tool description and still fails closed in `execute` before anything is staged; inputs, results and errors are unchanged. The `wiki:ingest` command keeps its `oneOf`: command arguments never reach a model and the kernel validates them.
- **Breaking for a host that read the staged tree** (plan 207 Task 8): sources are staged under `<tools.root>/sources/<id>/`, not `raw/ingest/<id>/`, and `WikiIngestResult` paths are relative to `tools.root`. The tool name and inputs are unchanged; the brief no longer carries filing instructions.
- The pass protects a person's claims one by one (plan 207 Task 7). A claim marked `human` in the concept file, or with no citation, is read-only to the pass; the rest of that concept stays the curator's to maintain. Before, a concept whose last writer was a person was read-only as a whole, and the protection ended when the pass next wrote it. The fabric refuses an edit to such a claim as well.
- **Breaking for a host on the 0.12-era surface** (plan 207 Task 5): the package is now the ontology tier of the three-tier memory, built over the fabric. It requires the `memory.fabric` service and fails closed with `missing_service` without it (the fabric provides it only when `semantic` memory is on). Config is `consolidate` and `ingest` plus `workspaceRoot`; unknown fields are rejected.
- `wiki_ingest` keeps its name and inputs; the brief no longer asks the agent to file `.wiki/` pages. The commands are `wiki:status` (new: concept and dirty-subject counts per scope, no model call) and `wiki:ingest`.
- Peer dependency on `@arnilo/prism-memory-fabric` (the `memory.fabric` port types).

### Removed

- The 0.12 compiler, profiles, manifest, scaffolder, contradiction engine, linter, re-point and retire handlers, the `.wiki/` page store, the `qmd` client and the Context7 hydrator.
- The tools `wiki_search`, `wiki_read_page` and `wiki_record_insight`; the commands `wiki-init`, `wiki-refresh`, `wiki-lint` and `wiki-ingest`.
- The `wiki-searcher` and `wiki-maintainer` skills, `deployWikiSkills`, the `wiki-guidance` `context.build` hook, the `prism-wiki` bin and `runCli`.
- The config fields `wikiRoot`, `rawRoots`, `profile`, `qmdPath` and `autoDeploySkills`.
- `createWikiDeletionHandler`: the fabric's cascade covers concept notes, so deletion propagation registers no wiki leg.

## [0.1.0] - 2026-08-09

Initial published surface for the lockstep line. See the root `CHANGELOG.md`.

## [0.0.28] - 2026-08-08

Prior line. See the root `CHANGELOG.md`.
