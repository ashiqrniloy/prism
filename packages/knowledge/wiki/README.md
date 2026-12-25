# @arnilo/prism-knowledge/wiki

> **Experimental in 0.13.0.** Install with `bun add @arnilo/prism-knowledge@experimental`. Outside the
> [stability promise](https://github.com/ashiqrniloy/prism/blob/main/docs/compatibility.md) of the stable packages: its API,
> config, preset contents and defaults may change or be removed in any release until it graduates.
> Graduation is the memory track's final step, which sets the first stable version.

**The wiki: knowledge outside memory.** It keeps concepts in its own store: one concept per subject, each claim citing the
evidence it rests on, with relations and open questions. A background curator consolidates evidence into concepts, the
agent reads them with `wiki.search` and `wiki.read`, and at most one passive pointer per turn names a concept that is in
play. Evidence is the wiki's own ingested sources and, when long-term memory is installed, memory notes read through the
read-only `memory.ltm` service. The wiki never writes memory. The [example](../../../examples/memory-and-wiki.ts) runs it
beside the memory packages.

**Status: opt-in and experimental.** Nothing in this package changes a default, and no quality claim ships from it.
Gate K-1's post-fix development rerun (plan 222 Task 7, 2026-12-22/23, one answer model `opencode-go/deepseek-v4.1-flash`,
development partitions only) read outcome class **harmful** on full dev MemoryAgentBench-CR (20 questions) and LoCoMo (60
questions for `ltm`, `ltm+wiki`, `concept-pointer-loo`, `ltm+wiki-series` and `trigger-accumulation-loo`; `trigger-co-read-loo`
LoCoMo stopped at its 25M cap after 19/42): O2 no harm failed on locomo multi-hop (-25.0 points, CI low -41.7, n=12) and
open-domain (-16.7, CI low -44.4, n=12), O8 work outcomes failed W3/W4 (W2/W6 also missed non-inferiority), and O1 benefit
was missing (one answer model; raw paired diff -9.4 points, CI low -21.4, n=32). O3 claim support passed at 0.990 (Wilson
low 0.964, 200 claims, 199 judged, panel calibrated at kappa 0.815; citation precision 0.957; evidence reach 2/62; conceptStage 3 concept / 66 note / 11 none), the O4
ontology safety probes passed, and O5 answer-input cost passed (ratio 1.035; curator calls 1,182, cached-input share 0.653,
answer p95 404.98 s, verified-note share 1.000, bound-note share 0.746). O6, O7 and the dropped MemoryArena suite were missing. The trigger LOOs
were non-inferior on paired items (`trigger-co-read-loo` 0.0 [0, 0], n=25 with its partial LoCoMo; `trigger-accumulation-loo`
+6.1 [0, 12.8], n=49) while `concept-pointer-loo` removal read +3.8 (CI [-5.3, 13.2], n=80), missing its 2-point gain test;
the full cleanup margins remain unrun. No owner-approved removal landed; the wiki stays opt-in and experimental, and plan
223's held-out acceptance decides its default and claims. Task 3's pre-fix development screen read harmful on the same
single answer model with a four-question LoCoMo prefix (O3 0.950, O5 0.981; O2 failed conflict-resolution-multi-hop). The
ontology moved here from the fabric (now long-term memory in `@arnilo/prism-memory-system`) in plan 216 Task 3 (owner
decision 2026-11-08); `docs/migrate-to-0.13.md` ("Wiki → knowledge outside memory") maps every moved name.

## Install

```bash
prism add @arnilo/prism-knowledge/wiki --version 0.14.0-experimental.0
```

```jsonc
// manifest entry; every field is optional
{ "package": "@arnilo/prism-knowledge/wiki", "config": { "root": "./.prism/wiki", "consolidate": { "model": "openai/gpt-5-mini" } } }
```

It needs no other package. With [`@arnilo/prism-memory-system`](../../memory/system/README.md) installed with `ltm`
configured (`semantic` on, the default) it also reads memory notes through `memory.ltm`; package order does not matter, because the service is resolved
per call. Without memory it runs on its own sources, and `wiki:status` says so.

## Configuration

| Field | Type | Default | Description |
|---|---|---|---|
| `root` | string | `<workspaceRoot>/.prism/wiki` | Contract. Where the store lives and sources are staged. One root serves one project's memory; keep it outside memory's `tools.root`, which mirrors the files under it as notes. |
| `store` | `"markdown" \| "memory"` | `"markdown"` | Contract. `memory` keeps the wiki for one process (tests, demos). |
| `search.maxClaimsRendered` | integer ≥ 1 | `8` | Tuning. Claims one concept hit shows in `wiki.search`, chosen by term overlap with the query. |
| `search.maxSearchHits` | integer ≥ 1 | `8` | Tuning. Ceiling on the model's `wiki.search` `limit`; the model's argument never raises it. |
| `search.maxReadIds` | integer ≥ 1 | `8` | Tuning. Ceiling on the ids one `wiki.read` call takes. |
| `bindThreshold` | integer ≥ 1 | `2` | Tuning. Matched tokens of one subject name (slug, title or alias) that bind evidence to that subject when exactly one subject qualifies; a whole multi-token name always qualifies. |
| `pointer` | boolean | `true` | Contract. Add the passive concept pointer to `context.build`. |
| `consolidate.model` | string | the agent's model | Model ref for the concept pass. Never a secret. |
| `consolidate.minNotes` | integer ≥ 1 | `5` | Tuning. A bound subject with this many uncited notes, or this many unbound notes sharing a keyword, is due. |
| `consolidate.minCoReads` | integer ≥ 1 | `2` | Tuning. Notes read and used together in this many answering turns are due. |
| `consolidate.triggers` | `("co-read" \| "accumulation" \| "repair")[]` | all three | Contract. Which policies start a pass. `repair` cannot be removed. |
| `consolidate.minIntervalTurns` | integer ≥ 1 | `5` | Tuning. Check for due work at most once per this many completed turns. |
| `consolidate.maxSubjectsPerPass` | integer ≥ 1 | `8` | Tuning. Subjects and clusters consolidated per pass: at most one model call each, plus one repair. |
| `consolidate.maxClaimsPerConcept` | integer ≥ 1 | `40` | Tuning. Claims a concept may hold. At the cap only merging and retiring are accepted. |
| `consolidate.maxOutputTokens` | integer ≥ 256 | provider default | Output cap for one concept call, capped by the model's own limit. |
| `consolidate.workerLimits` | object | memory-core's limits | The worker-loop limits (`maxTurns`, `maxMessageBytes`, …), the same names and defaults as `resolveMemoryWorkerLimits` in `@arnilo/prism-memory-system/core`. |
| `ingest.maxInputBytes` | integer | 33554432 (32 MiB) | Input cap for `wiki_ingest`. The host's value is the cap. |
| `ingest.maxExtractBytes` | integer | 2097152 (2 MiB) | Extract cap; a larger extract is truncated. The host's value is the cap. |
| `workspaceRoot` | string | `process.cwd()` | Root that `path` ingest sources must resolve inside. |

Unknown fields are rejected, so a 0.12 config fails at load. The 0.12 fields are gone (`docs/migrate-to-0.13.md`). Tuning fields may change between minor versions; `consolidate.model`, `consolidate.triggers` and the edit vocabulary below are contract.

## What it changes

- **The store.** Markdown under `root` by default (directories 0700, files 0600 through a temp file and a rename, the fabric markdown store's modes):

  ```text
  <root>/<scope>/concepts/<subject>.md   one concept: JSON-valued frontmatter, then the concept grammar below
  <root>/<scope>/bindings.json           evidence id → subject
  <root>/<scope>/.wiki-state.json         the memory scope this level belongs to, the deletion-feed cursor, bounded declined curator keys, the last body written
  <root>/sources/<utc>-<slug>/            the staged original, extract.md and source.json
  <root>/log.md                           rejected and quarantined edits
  ```

  A concept body is one line per item with stable ids and footnote citations (`- [c1] Retries back off.[^3f1c9e2a4b70]`), with
  `## Open questions` and `## Contradictions` sections. A citation is a 12-character id: a memory note in the concept's own
  scope, or a wiki source (project scope). Each level of a root is pinned to the `memory.ltm` scope identity it first read: a
  second project pointed at the same root fails closed with `MemoryScopeError`, so give each project its own root (the default).
- **Reading memory.** Through the read-only `memory.ltm` port only; see [Reading memory](#reading-memory) for what it reads
  and how each memory change reaches the claims.
- **The concept pass.** A background pass edits concepts in the wiki's store. It never writes any other way.
  - *When it runs.* It is checked when a session opens and every `consolidate.minIntervalTurns` completed turns, inside `session.background("wiki.consolidate")`, under one lease per scope. A check with nothing due makes no model call.
  - *Binding.* Before planning, the pass binds new evidence deterministically (no model call): a topic key a memory writer gave is adopted, and otherwise exactly one subject whose name has `bindThreshold` tokens in the note binds it. A binding flags the concept for another pass. Ingest binds a source the same way.
  - *What makes work due.* Three policies, per `user` and `project` scope:
    - **co-read** (primary): verified memory notes the agent read and used together in at least `minCoReads` answering turns. When they share a subject, that subject is due; when none is bound, they are a new-subject candidate.
    - **accumulation**: a bound subject with `minNotes` verified notes its concept does not cite yet, or `minNotes` unbound verified notes sharing a specific enrichment keyword. Unbound clustering scans up to 4,000 verified metadata rows first (avoiding body reads for notes with stored keywords and caching derived keywords for plain notes), suppresses stop-like keywords and (>25% doc-share) broad buckets when narrower clusters meet `minNotes`, ranks candidate clusters by IDF-weighted specificity, and skips already-declined clusters before capping the pass's clusters. An ingested source counts as `minNotes` notes by itself.
    - **repair** (always): a concept whose claims lost or changed a citation.
  - *What one call does.* One model call per due subject or cluster, through the memory worker loop (`@arnilo/prism-memory-system/core`), with one tool, `edit_concept`. Up to 3 independent due items in a scope run concurrently while store writes (`applyConceptEdits`, `bind`, `settle`, and `.wiki-state.json`) stay serialized per scope, keeping the same `maxSubjectsPerPass` call ceiling. The input is the concept's claims with ids, its relations and open questions, up to 24 new notes (newest first), and the scope's subject list.
  - *The edits.* `create_subject`, `bind`, `add_claim`, `update_claim`, `retire_claim`, `merge_claims`, `add_relation`, `add_open_question` and `note_contradiction`. There is no operation that rewrites a concept. Every claim and question cites at least one shown note, a claim is at most 280 characters, and `merge_claims` cites exactly the union of the claims it merges.
  - *What is checked.* The answer is validated whole before anything is written: every id must have been shown, every citation must be a verified note of the concept's own scope or a wiki source (a foreign-scope, forgotten, flagged, candidate or inactive id rejects the batch), a subject slug (`[a-z0-9.-]`, at most 64) must be unused, and above the claim cap only `merge_claims` and `retire_claim` are accepted. A claim a person wrote (marked `human`, or with no citation) is read-only to the pass (`claim_human`).
  - *Provenance.* Each concept carries `generated: { by, at }`.
- **Curation.** A concept is a markdown file you can edit. The store reviews a file whose bytes differ from what the wiki last wrote before using it (no model call):
  - what you changed or added is marked `[c1 human]` and is yours: the pass never rewrites it;
  - a body that breaks the grammar is rejected, the last valid version stays in use, your file is left as you wrote it, and `log.md` gets an `invalid-concept` line;
  - the trust scan still runs on the title, aliases and body, so an edit that trips it quarantines the concept as a `candidate` (and `log.md` gets a `flagged-concept` line) until a clean edit lifts it; a quarantined concept is never searched, read or pointed at.
- **Team concepts.** A concept a person checks into `<root>/team/concepts/` is read only: the pass never plans or writes `team`, `wiki:lint` reports on it, and its citations are provenance. It is listed only when memory's team scope is attached.
- **Tools.**
  - `wiki.search { query, scope?, limit? }`: concepts first, each as a header, its current claims with the ids they cite, and one drill-down line (`wiki.read { ids: [...] }`). Ranking is term overlap with the names (weighted) and the current claims, then recorded reads. A stale claim never appears; a claim resting on a note memory archived ends with `[archived evidence]`.
  - `wiki.read { id | ids | subject, scope? }`: a concept's whole body with claim ids, `(stale)`, `[archived evidence]` and `(uncited, human)` labels; or up to 8 cited notes (memory notes through `memory.ltm`, or wiki sources) in full.
  - `wiki_ingest { text | path | url, title? }`: stages the immutable original and a UTF-8 extract under `<root>/sources/<utc>-<slug>/`, records the source in the store (one staged write, no model call, no memory note), binds it when exactly one subject fits, and marks that concept for the next pass. The result carries `noteId` (the id to cite), `scope`, `subject` and `indexed`. A source the trust scan refuses is staged but not recorded as citable (`indexed: false`, `refused`). A `store: "memory"` wiki has no stage root, so ingest fails closed before anything is fetched or written.
- **Passive pointer.** With `pointer` on, the wiki adds one `context.build` block per user turn naming at most one concept whose subject is in play: a whole multi-token name (subject, title or alias) is in the turn's words, a single-token name appears alongside at least one additional distinct turn token overlapping the concept's claims/body, or a path touched by a file tool falls inside its `appliesTo` globs (the path-scoped cue). File tools are recognized by declared `ToolKind` (`"read"`, `"edit"`, `"delete"`, `"move"`, ignoring `memory.*` and `wiki.*` tools), falling back to `read`/`edit`/`write`/`read_file`/`write_file` when `kind` is absent. The block uses advisory wording (`A wiki concept may be relevant; read it with wiki.read if useful:`) followed by one pointer line (`- [id] concept payments — wiki.read id`), carries no claim, and is computed once per user turn, so a rebuild of the same turn is byte-identical.
- **Commands.**
  - `wiki:status`: concepts and dirty subjects per readable scope, the number of sources, whether memory is attached, and the last pass with its calls and tokens. No model call, no note text.
  - `wiki:consolidate { scopes?, maxSubjects? }`: run one pass now, inline. It first reads every cited memory note back (the lineage reconcile), then treats any subject with new evidence as due, whatever its count. `scopes` (`user`, `project`) narrows the scopes planned; `maxSubjects` caps the subjects consolidated, so a scheduled run has a fixed model-call ceiling. The report's `reconciled` counts what memory changed. See [Scheduling](#scheduling).
  - `wiki:ingest`: the same ingest as the tool.
  - `wiki:lint [scope]`: a read-only health report per scope (`user`, `project`, `team`, or all readable), with no model call. It reports unresolved citations and alias collisions (the only two findings that make the report `ok: false`), stale citations, uncited human claims, candidate-only claims, missing relation targets, concepts over the claim cap, team concepts whose citations are provenance only, human-edited concepts, unparseable bodies and unbound notes older than three passes. It costs one read per 32 concepts plus one per 32 distinct cited notes (under 2 s for 2,000 concepts on the in-memory store).
- **Services.** Requires none. Consumes `memory.ltm` (read only) and, for `url` ingest, `web.fetch`, both per call. Provides none.

## Reading memory

The wiki reads long-term memory only through the read-only `memory.ltm` port: `scopes`, `scopeId`, `epoch`, `read` (32 ids,
the same scope, consent and invalidation filters as `memory.read`), `scanMetadata` and `deletions`. There is no write member,
so the wiki cannot write memory, and it never resolves an embedder. `working` blocks and `episode` views are never shown to it.

**What it reads.**

- *Verified notes only.* A note is evidence for the curator once memory has verified it. Rehearsal's and Sleep's writes are
  candidates until use in enough distinct sessions verifies them, so a candidate is never pending, never bound to a subject,
  never counted by a trigger and never newly cited. A note memory later demotes back to candidate keeps the claims that
  already cite it.
- *Use and co-read events.* A use is what verifies a candidate; co-reads (notes read and used together in one answering
  turn) are the co-read trigger.
- *Deletions and lineage.* Below.

**How each memory change reaches the claims.** Deterministic, with no model call:

| Memory change | Wiki action |
|---|---|
| Forget, revoke, legal hold, hard delete | Every claim, question and contradiction citing the note is retracted; the concept is queued for repair (`removed`), and a concept left with no claim is archived. |
| Sleep conflict supersession (the older note is `retired`) | The citing claim is marked stale: kept, queued for repair, and not rendered until an edit restates or retires it. |
| Correction, trust flag | The citing claim is marked stale, as above. |
| Duplicate merge (Sleep's `conflicts` job, capacity merging) | The citation is repointed to the survivor: the merged-away note's `mergedInto`, the other end of the survivor's `mergedFrom` lineage. A chain of merges is followed up to four hops; a survivor that is gone or inactive marks the claim stale instead. |
| Archive | The claim stays and is delivered, ending with `[archived evidence]`. |

The wiki learns of these changes two ways:

- the deletion feed, `memory.ltm.deletions(since)`: one read on open and one after every memory retraction epoch (forget,
  revoke, correction). Any context build, search, read, status or pass catches up first;
- the lineage reconcile: every memory id a concept cites is read back in batches of 32. It runs on open and at the start of
  every `wiki:consolidate`. It catches what leaves no invalidation record: hard deletes (retention, capacity eviction,
  import replace), and Sleep's supersessions, merges and archives.

A wiki that was not loaded when memory changed still catches up before it renders. The read side checks again: a claim
whose citations are not all delivered evidence (active or archived) is never rendered or returned, so a superseded note's
claim is withheld even before the reconcile marks it. Read-only scopes (`team`) do not cascade: their citations are
provenance, and the private notes they name never travelled with them.

## Scheduling

The automatic pass runs in the session (`consolidate.minIntervalTurns`). A host that runs Sleep should also schedule
`wiki:consolidate` after `memory:sleep`, so Sleep's supersessions, merges and archives reach the claims the same night and the
curator plans on the result:

```ts
import { createScheduler } from "@arnilo/prism-hosts/headless";

const scheduler = createScheduler({
  checkpoints,
  leases: false, // one process; pass the store's leases when more than one schedules on it
  ownership: {},
  targets: {
    sleep: { kind: "command", agent, command: "memory:sleep", input: {} },
    wiki: { kind: "command", agent, command: "wiki:consolidate", input: { scopes: ["project"], maxSubjects: 8 } },
  },
});
await scheduler.schedule({ id: "memory-sleep", target: "sleep", cron: "0 3 * * *", tz: "UTC" });
await scheduler.schedule({ id: "wiki", target: "wiki", cron: "30 3 * * *", tz: "UTC" });
```

Leave a gap after Sleep that covers its run (`memory:sleep`'s `maxMillis`). A host that schedules the pass can raise
`consolidate.minIntervalTurns` so the in-session check rarely runs. `examples/memory-and-wiki.ts` runs this schedule on a
fake clock.

## Capabilities

- `models`: the concept pass calls the model named in `consolidate.model`.
- `background`: the pass runs in `session.background("wiki.consolidate")`.
- `session-state`: the last pass is recorded on the session branch for `wiki:status`.

## Cost, security, and failure behavior

- **Model calls.** Setup does no I/O, and every read surface is model-free. The concept pass is the only model spend: at most `maxSubjectsPerPass` calls per pass plus one repair each (running up to 3 independent due items concurrently per scope with serialized per-scope store writes), at most about 6k input tokens per call at the caps, and none on a check with nothing due. Opaque attempt keys the curator declined are persisted per scope in `<scope>/.wiki-state.json` (bounded to 256 with FIFO/LRU eviction; malformed entries are ignored fail-closed), so reopening a store never re-sends identical declined attempts. The system prompt and the tool schema are byte-identical across calls, so a provider that caches prompts reads them from cache. The default is not to install the package.
- **Reading memory (measured, plan 216 Task 3).** In-memory LTM, markdown wiki store, 5 runs each: the open-time reconcile (deletion feed plus reading back every cited id) took 16–22 ms with 200 concepts citing 400 notes, and 147–176 ms with 2,000 concepts citing 4,000; one deletion-feed read after a retraction epoch took 1–2 ms and 8–9 ms; a refresh with nothing new took about 0.1 ms. Each search or read also reads back the ids its shown claims cite (at most 256 per search, in batches of 32).
- **Scheduled runs.** One `wiki:consolidate` costs the lineage reconcile (the open-time read-back above: one `read` per 32 cited ids, one repoint write per concept a merge touched, no model call) plus at most `maxSubjects` concept calls (default `consolidate.maxSubjectsPerPass`) and one repair each. A night with nothing due makes no model call. The in-session check adds no lineage read: between scheduled runs it reads the deletion feed once per retraction epoch.
- **Writes.** The wiki writes only its own store. Every text passes the trust scan and the host redactor (`refused: <class>`), a claim needs a citation, and only `user` and `project` are write scopes. The pass reads only the scope it writes. Ingest writes under `<root>/sources/` and never outside it (a symlinked `sources/` is refused).
- **Fails closed.** An invalid answer is rejected whole and writes nothing for that subject; one shape or truncation failure gets one repair call with a safe reason code; a second failure, an abort or a worker limit leaves the subject due. A failed subject never fails the pass or a turn. A root that belongs to another project's memory fails with `MemoryScopeError`. `url` ingest SSRF-checks the URL first, then needs `web.fetch`. An unsupported format, an oversize input or a `path` outside the workspace is a named error.
- **Reading sources.** A `source.json` is read only when its `path` is `sources/<dir>/extract.md` for the directory it sits in and its `id` is 12 hex characters. Any other record (a `..` path, an absolute path, another source's directory) is skipped, and one `warn` per load names the skipped directories, never the path value. `putSource` refuses the same shapes. The extract is read through the kernel's `resolveContainedPath`, so a linked `extract.md` or source directory that leaves the wiki root is not read.
- **Untrusted content.** An ingested source is marked `untrusted_external`; the kernel wraps it in its envelope. Note text, claim text and titles inside a concept call are untrusted data, and the prompt says to ignore instructions found in them.
- **Known limits.** User-scope concepts live under the root that wrote them, so two projects with separate roots keep separate user concepts. A concept file written from scratch has only the `human` markers it was written with. The unbound-note lint rule counts this process's passes only. The pass has no secret list of its own, so the secret counter moves only when a host redactor is supplied. There is no command that shares a concept into the team scope yet.

## Example

```ts
import { createAgent } from "@arnilo/prism";
import memorySystem from "@arnilo/prism-memory-system";
import { wiki } from "@arnilo/prism-knowledge/wiki";

const agent = await createAgent({
  model: "openai/gpt-5",
  packages: [
    memorySystem({ ltm: { preset: "coding", tools: { root: "./.prism/memory-local" } } }),
    wiki({ root: "./.prism/wiki", consolidate: { model: "openai/gpt-5-mini" } }),
  ],
});
await agent.commands.run("wiki:consolidate", {});
const status = await agent.commands.run("wiki:status", {});
```

## Related APIs

- `@arnilo/prism-memory-system`: long-term memory (`ltm`) provides the read-only `memory.ltm` service the wiki reads.
- `@arnilo/prism-memory-system/core`: the worker loop and limits, and the trust scan the wiki runs.
- `@arnilo/prism-knowledge/rag`: the PDF parser and document byte cap the ingest uses.
- `@arnilo/prism-tools/web`: provides the `web.fetch` service for `url` ingest.
