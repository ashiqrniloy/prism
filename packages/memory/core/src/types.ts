import type { JsonObject, JsonValue, Message, SecretRedactor } from "@arnilo/prism";
import type { MemoryDirectoryQuery, MemoryTagCount, MemoryTopTagsQuery } from "./directory.js";
import type { MemoryLimits, MemoryLimitsInput } from "./limits.js";

/** Mandatory tenant + resource scope; thread is optional for resource-level operations. */
export interface MemoryScope {
  readonly tenantId: string;
  readonly resourceId: string;
  readonly threadId?: string;
}

/** Who created a memory entry. */
export type MemoryConsentSource = "user" | "agent" | "system";

/** Visibility/control granularity: per-thread, per-profile (resource), or per-user. */
export type MemoryConsentScope = "thread" | "profile" | "user";

/**
 * Consent/source/visibility controls carried on every entry and enforced at
 * recall/injection time. `visible: false` (or a revoked grant) keeps the entry
 * out of prompts, events, exports, and telemetry.
 */
export interface MemoryConsent {
  readonly source: MemoryConsentSource;
  readonly scope: MemoryConsentScope;
  readonly visible: boolean;
  readonly grantedAt?: string;
  readonly revokedAt?: string;
}

/** Partial consent for grant/update; unset fields keep prior values or defaults. */
export interface MemoryConsentInput {
  readonly source?: MemoryConsentSource;
  readonly scope?: MemoryConsentScope;
  readonly visible?: boolean;
}

export interface MemoryRetentionPolicy {
  readonly maxAgeDays?: number;
  readonly maxEntries?: number;
  readonly batchSize?: number;
}

export interface MemoryRetentionResult {
  readonly deleted: number;
  readonly scanned: number;
}

export interface Embedder {
  /** Stable identity of the embedding model, e.g. "nomic-embed-text-v1.5".
   * Persisted on every indexed record so query/index model drift fails closed. */
  readonly id: string;
  readonly dimensions: number;
  /** Optional readiness probe: `false` means the provider is not ready yet, so callers fall back to lexical. */
  readonly available?: () => boolean;
  embed(texts: readonly string[], options?: { readonly signal?: AbortSignal }): Promise<readonly (readonly number[])[]>;
}

export interface MemoryVectorRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly resourceId: string;
  readonly threadId: string;
  readonly text: string;
  readonly embedding: readonly number[];
  readonly sequence: number;
  /** Identity of the embedder that produced `embedding`; absent on legacy records. */
  readonly embedderId?: string;
  /** Monotonic per-scope index generation; absent on legacy records, which stay retrievable until re-indexed. */
  readonly generation?: bigint | number;
  readonly metadata?: JsonObject;
  readonly consent?: MemoryConsent;
  /** Host-trusted recall weight in [0,1]; absent on legacy rows → neutral 0.5 at scoring time. */
  readonly importance?: number;
  readonly createdAt: string;
  readonly lastAccessedAt?: string;
}

export interface MemoryVectorHit extends MemoryVectorRecord {
  readonly retrieval?: "vector" | "lexical" | "hybrid";
  readonly score: number;
  /**
   * Lexical confidence in [0,1]: the IDF-weighted share of the query's analyzed terms this record contains
   * (`scoreLexical`); set on every lexical hit, and the lexical `score` is BM25F relevance from the same terms.
   */
  readonly coverage?: number;
  /**
   * Unweighted lexical share in [0,1]: the share of the query's analyzed terms (or synonym groups) this record
   * contains, each counted once. Unlike `coverage` it does not depend on the store's term statistics, so a fixed floor
   * keeps its meaning in a store of 8 notes and one of 80,000: recall floors (`RecallOptions.minSimilarity`) read it.
   */
  readonly termShare?: number;
  /**
   * Whether this record holds the query's most distinctive term: the analyzed term (or synonym group) with the highest
   * IDF, any of them on a tie. A query whose rarest term no hit holds asks about something the store may not know;
   * metamemory then reads its best match as partial, never as an answer. Set on every lexical hit.
   */
  readonly distinctive?: boolean;
  /** Composite-score components, present only when `RecallOptions.scoring` is enabled. */
  readonly similarity?: number;
  readonly recency?: number;
}

/** Host-verified principal for query-time document ACL. Not the metadata `filter`. */
export interface RagAccessConstraint {
  readonly principalId: string;
  readonly tenantId: string;
  readonly groupIds?: readonly string[];
  /** When set, only grants at this version match; unresolved versions deny. */
  readonly accessVersion?: number;
}

/** Replace-set of grants for one source. Empty principal+group lists revoke access. */
export interface SourceAccessGrant {
  readonly sourceId: string;
  readonly principalIds?: readonly string[];
  readonly groupIds?: readonly string[];
  readonly accessVersion: number;
}

/** Why a semantic/observational record is excluded from injection. */
export type MemoryInvalidationReason = "corrected" | "revoked" | "forgotten" | "legal_hold";

/** Durable tombstone; bodies may already be gone. */
export interface MemoryInvalidationRecord {
  readonly id: string;
  readonly reason: MemoryInvalidationReason;
  readonly at: string;
  readonly hold?: boolean;
  readonly supersedesId?: string;
}

export interface MemoryInvalidationEvent {
  readonly reason: MemoryInvalidationReason;
  readonly ids: readonly string[];
  readonly hold: boolean;
}

/** v1 lineage stamped at `metadata._lineage`. Missing → self-only (legacy). */
export interface MemoryLineage {
  readonly v: 1;
  readonly sourceIds: readonly string[];
  readonly reason?: string;
}

/** Parent→child share of specific source ids. Empty `sourceIds` revokes. */
export interface MemoryShareGrant {
  readonly tenantId: string;
  readonly parentThreadId: string;
  readonly childThreadId: string;
  readonly sourceIds: readonly string[];
  readonly expiresAt?: string;
}

export interface MemoryRecallExplanation {
  readonly id: string;
  readonly sourceIds: readonly string[];
  readonly createdAt?: string;
  readonly tenantId: string;
  readonly resourceId: string;
  readonly threadId: string;
  readonly reason?: string;
  readonly invalidated?: MemoryInvalidationRecord;
}

/**
 * Why a store's own ACL predicate withheld a source (plan 102 Task 6): no grant matched the principal
 * or its groups, a grant matched but not at the requested `accessVersion`, or the store cannot name the
 * rule that withheld it (the fail-closed label for a store-side predicate this contract does not cover).
 */
export type StoreDenialReason = "no_grant" | "version_mismatch" | "unknown";

/**
 * One source a store's own ACL predicate withheld for a query. Ids and reasons only: never rows, text,
 * grant contents, or principal ids.
 */
export interface StoreDenial {
  readonly sourceId: string;
  readonly reason: StoreDenialReason;
}

export interface VectorQuery extends MemoryScope {
  readonly embedding: readonly number[];
  readonly topK: number;
  readonly threadId: string;
  readonly signal?: AbortSignal;
  readonly authorization?: RagAccessConstraint;
  /** Additional allow-list (share grants). Empty → no hits. */
  readonly ids?: readonly string[];
  /**
   * Opt-in report of the sources this query's own ACL predicate withheld, called once per query (empty
   * list included). Stores that declare `authorization: "acl"` fill it and pay for it only when it is
   * provided; without it there is no extra statement and the hits are unchanged.
   */
  readonly onDeniedSources?: (denials: readonly StoreDenial[]) => void;
}

export interface VectorDeleteFilter extends MemoryScope {
  readonly ids?: readonly string[];
  readonly threadId?: string;
}

export type MemoryVectorOrder = "sequence" | "createdAt";

/** Bounded, stable page over one exact semantic-memory thread. */
export interface MemoryVectorListQuery extends Required<MemoryScope> {
  readonly limit: number;
  readonly cursor?: string;
  readonly order?: MemoryVectorOrder;
  /** `false` when no text is read: a store may then answer `""` for it, and one damaged text cannot fail the page. */
  readonly text?: false;
  readonly signal?: AbortSignal;
}

export interface MemoryVectorPage {
  readonly records: readonly MemoryVectorRecord[];
  readonly nextCursor?: string;
}

/**
 * Lexical (keyword) match request for stores that declare support. `terms` are analyzed query terms
 * (`analyzeLexical` over redacted text), never raw user text. The store returns every record of the exact
 * scope that holds any term, unscored, with its analyzed fields: `scoreLexical` ranks them (I14).
 */
export interface VectorLexicalQuery {
  readonly tenantId: string;
  readonly resourceId: string;
  readonly threadId: string;
  readonly terms: readonly string[];
  readonly signal?: AbortSignal;
  readonly authorization?: RagAccessConstraint;
  readonly ids?: readonly string[];
  /**
   * With `ids`: read those records without matching `terms`, because `lexicalMatch` already matched them (plan 219.3
   * Task 9). Scope, generation, invalidation and access still apply. Ignored without `ids`; a store may ignore it.
   */
  readonly skipMatch?: boolean;
  /** Opt-in store-side denial report; same contract as `VectorQuery.onDeniedSources`. */
  readonly onDeniedSources?: (denials: readonly StoreDenial[]) => void;
}

export type LexicalMode = "fts" | "bm25";

/** One lexical match: the record and its analyzed BM25F fields (`lexicalFields`). Unscored: `score` is 0. */
export interface MemoryLexicalCandidate extends MemoryVectorHit {
  readonly fields: import("./lexical.js").LexicalFields;
}

/**
 * One slim lexical match (plan 219.3 Task 9): the record's id and its analyzed BM25F fields, nothing decoded. A slim
 * read may hold records the full query would hide (generation, invalidation, access): `queryLexical` scores the slim
 * rows and reads the records it returns through `lexicalQuery` with `ids`, which applies every visibility check.
 */
export interface MemoryLexicalMatch {
  readonly id: string;
  readonly fields: import("./lexical.js").LexicalFields;
}

/**
 * Collection statistics of one exact scope for BM25F: the record count, the summed token length of each field,
 * and the document frequency of each requested term. Sums, not means, so the stats of several scopes merge exactly.
 */
export interface LexicalStats {
  readonly n: number;
  readonly length: { readonly body: number; readonly keys: number; readonly cues: number };
  readonly df: Readonly<Record<string, number>>;
}

/** One read of the association index (plan 219.1 Task 6): the neighbours of each node in one exact scope. */
export interface AssociationQuery extends Required<MemoryScope> {
  /** Nodes to expand: `n:<note id>` or `e:<analyzed entity terms>` (`association.ts`). */
  readonly nodes: readonly string[];
  /** Neighbours returned per node at most, in node order; `fan` still counts them all. */
  readonly perNode: number;
  readonly signal?: AbortSignal;
}

/** One node's neighbourhood in the association index: its whole degree and its first neighbours. */
export interface AssociationNeighbours {
  readonly node: string;
  readonly fan: number;
  readonly neighbours: readonly string[];
}

/** One note's metadata for the lifecycle scan: no text and no embedding (plan 188.4 Task 2). */
export interface MemoryVectorMetadataRow {
  readonly id: string;
  readonly metadata?: JsonObject;
  readonly createdAt: string;
  readonly lastAccessedAt?: string;
}

/**
 * A metadata-only page over every thread of one resource. The thread is deliberately absent: the
 * lifecycle scan walks a project, not one conversation (D15).
 */
export interface VectorScanMetadataQuery {
  readonly scope: { readonly tenantId: string; readonly resourceId: string };
  readonly limit: number;
  /** Opaque `(threadId, id)` cursor from the previous page. */
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

export interface MemoryVectorMetadataPage {
  readonly rows: readonly MemoryVectorMetadataRow[];
  readonly nextCursor?: string;
}

/** Distinct resource ids of one tenant, optionally narrowed to an id prefix (scope widening). */
export interface VectorListResourcesQuery {
  readonly tenantId: string;
  /** Literal prefix, e.g. `projects/`; absent lists every resource of the tenant. */
  readonly prefix?: string;
  readonly signal?: AbortSignal;
}

/**
 * The counters a store keeps: the scope clock (`sessions`, plan 188.4 Task 2) and the change sequence (`changes`, plan
 * 221 Task 2). The store advances `changes` once per write call (`upsert`, a `delete` that removed rows, `invalidate`,
 * `clearInvalidation`) for each resource it touched, and `increment` refuses it. A derived index may restart it, so a
 * reader treats any difference from its last read as "changed", never a lower value as "older".
 */
export type ScopeCounterName = "sessions" | "changes";

export interface ScopeCounterKey {
  readonly tenantId: string;
  readonly resourceId: string;
  readonly name: ScopeCounterName;
}

/** One non-negative integer per resource. `increment` is atomic and returns the new value. */
export interface ScopeCounterStore {
  get(key: ScopeCounterKey, options?: { readonly signal?: AbortSignal }): Promise<number>;
  increment(key: ScopeCounterKey, options?: { readonly signal?: AbortSignal }): Promise<number>;
}

/** One named mark of one resource (plan 221 Task 2). `name` is 1-128 characters. */
export interface ScopeMarkKey {
  readonly tenantId: string;
  readonly resourceId: string;
  readonly name: string;
}

/**
 * Small per-resource JSON values a store keeps beside its notes (plan 221 Task 2: Sleep's cursor). A mark is not a
 * note: setting one never advances the `changes` counter, and recall never reads it. A value is at most
 * `HARD_SCOPE_MARK_BYTES` (4 KiB) of JSON.
 */
export interface ScopeMarkStore {
  get(key: ScopeMarkKey, options?: { readonly signal?: AbortSignal }): Promise<JsonValue | undefined>;
  set(key: ScopeMarkKey, value: JsonValue, options?: { readonly signal?: AbortSignal }): Promise<void>;
}

/** Options of the two writes that can take a record's text away. */
export interface VectorWriteOptions {
  readonly signal?: AbortSignal;
  /**
   * What the store does with the text the write removes or replaces, beyond no longer answering it. `"now"`: it is
   * erased from the live store's own files before the call returns, or, when another reader or a full disk is in the
   * way, as soon as a later write, open or `reclaimSpace` can. `"later"`: more parts of the same deletion follow and the
   * last one, without it, does this work once for all. Left out, `delete` is `"now"`; `upsert` erases the replaced text
   * itself and leaves its words in the search index until `reclaimSpace`. The SQLite and markdown stores follow it; the
   * in-memory store holds nothing on disk, and Postgres ignores it.
   */
  readonly erase?: "now" | "later";
}

export interface VectorStore {
  upsert(records: readonly MemoryVectorRecord[], options?: VectorWriteOptions): Promise<void>;
  query(query: VectorQuery): Promise<readonly MemoryVectorHit[]>;
  delete(filter: VectorDeleteFilter, options?: VectorWriteOptions): Promise<number>;
  getByIds?(
    scope: Required<MemoryScope>,
    ids: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly MemoryVectorRecord[]>;
  /** With `text: false` a store may answer `""` for every text; a caller that needs none cannot fail on a damaged one. */
  getByThread?(
    scope: Required<MemoryScope>,
    options?: { readonly text?: false; readonly signal?: AbortSignal },
  ): Promise<readonly MemoryVectorRecord[]>;
  listByThread?(query: MemoryVectorListQuery): Promise<MemoryVectorPage>;
  countByThread?(scope: Required<MemoryScope>, options?: { readonly signal?: AbortSignal }): Promise<number>;
  /** Active fabric notes in one exact thread by `metadata.fabric.kind` (valid at `asOf`, visible, not invalidated, not a candidate). */
  countByKind?(scope: Required<MemoryScope>, query?: MemoryDirectoryQuery): Promise<Readonly<Record<string, number>>>;
  /** Most-used `metadata.fabric` tags and keywords over the same active notes; count desc, then tag ascending. */
  topTags?(scope: Required<MemoryScope>, query?: MemoryTopTagsQuery): Promise<readonly MemoryTagCount[]>;
  /** Exchange metadata in one exact scope/session, ordered by reference time and id. */
  listBySession?(
    scope: Required<MemoryScope>,
    session: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly MemoryVectorMetadataRow[]>;
  /** Metadata-only pages over every thread of one resource, ordered by `(threadId, id)`; no text, no embedding. */
  scanMetadata?(query: VectorScanMetadataQuery): Promise<MemoryVectorMetadataPage>;
  /** Distinct resource ids of one tenant, optional literal prefix; no rows or text. */
  listResources?(query: VectorListResourcesQuery): Promise<readonly string[]>;
  /** Per-resource counters of the fixed {@link ScopeCounterName} enum. Absent = no scope clock. */
  readonly scopeCounter?: ScopeCounterStore;
  /** Per-resource JSON marks (plan 221 Task 2). Absent = nothing durable outside the notes. */
  readonly scopeMarks?: ScopeMarkStore;
  /** Lexical retrieval modes this store can execute; absent = no lexical leg. */
  readonly lexicalModes?: readonly LexicalMode[];
  lexicalQuery?(query: VectorLexicalQuery): Promise<readonly MemoryLexicalCandidate[]>;
  /**
   * The slim read of `lexicalQuery` (plan 219.3 Task 9): every record of the exact scope that holds any term and is in
   * `ids` when given, as id and fields, without decoding the record. It may also hold records `lexicalQuery` would hide,
   * never one outside the scope. Optional: a store without it is read through `lexicalQuery` alone.
   */
  lexicalMatch?(query: VectorLexicalQuery): Promise<readonly MemoryLexicalMatch[]>;
  /** BM25F statistics of one exact scope over every record in it; present exactly when `lexicalQuery` is. */
  lexicalStats?(scope: Required<MemoryScope>, terms: readonly string[], options?: { readonly signal?: AbortSignal }): Promise<LexicalStats>;
  /**
   * The association index beside the lexical index (plan 219.1 Task 6, I15): edges derived from each note's cues, links
   * and cited ids, written with the note and dropped with it in the same transaction. A store created with
   * `associations: false` keeps no edges and answers empty.
   */
  associations?(query: AssociationQuery): Promise<readonly AssociationNeighbours[]>;
  /** Drop and re-derive the whole association index from the stored notes; returns the edges written. */
  rebuildAssociations?(options?: { readonly signal?: AbortSignal }): Promise<number>;
  /**
   * Gives the space deleted and packed records held back to the disk and answers how many bytes the file lost. 0 when too little is
   * free to be worth it, or when the store is busy: it never fails for that and never waits. It also finishes any erasing
   * a write left ({@link VectorWriteOptions.erase}), whatever is free. Absent = the store's
   * database does this itself (Postgres autovacuum) or holds nothing on disk.
   */
  reclaimSpace?(options?: { readonly signal?: AbortSignal }): Promise<{ readonly freedBytes: number }>;
  /**
   * Stores each note of the scope (every thread of the resource without a `threadId`) in fewer bytes, losing nothing:
   * every read answers the same after it, no record's content or sequence changes, and the `changes` counter does not
   * advance. A note written again is stored plain until the next call, which packs only the plain ones. Aborted while it
   * runs, it stops at the next batch and answers what it did; that part stays. `bytesBefore` and `bytesAfter` are what the
   * scope's notes take, not the file: call `reclaimSpace` for that. Absent = the store compresses by itself or keeps
   * nothing on disk.
   */
  compact?(
    scope: MemoryScope,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly packed: number; readonly bytesBefore: number; readonly bytesAfter: number }>;
  /** Current generation for an exact scope; undefined = no generated records yet (or never swapped). */
  getCurrentGeneration?(scope: MemoryScope): Promise<bigint | number | undefined>;
  setCurrentGeneration?(scope: MemoryScope, generation: bigint | number): Promise<void>;
  /** Declared when `query`/`lexicalQuery` apply `authorization` before ranking. Absent = ACL mode unsupported. */
  readonly authorization?: "acl";
  setSourceAccess?(
    scope: Required<MemoryScope>,
    grants: readonly SourceAccessGrant[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
  checkSourceAccess?(
    scope: Required<MemoryScope>,
    sourceId: string,
    authorization: RagAccessConstraint,
    options?: { readonly signal?: AbortSignal },
  ): Promise<boolean>;
  /** Declared when query/lexicalQuery exclude invalidated ids before ranking. */
  readonly lineage?: "invalidation";
  invalidate?(
    scope: Required<MemoryScope>,
    entries: readonly MemoryInvalidationRecord[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
  listInvalidated?(scope: Required<MemoryScope>, options?: { readonly signal?: AbortSignal }): Promise<readonly MemoryInvalidationRecord[]>;
  /** Drops non-hold rows. Legal hold stays. */
  clearInvalidation?(scope: Required<MemoryScope>, ids: readonly string[], options?: { readonly signal?: AbortSignal }): Promise<void>;
  setShareGrant?(scope: Required<MemoryScope>, grant: MemoryShareGrant, options?: { readonly signal?: AbortSignal }): Promise<void>;
  getShareGrant?(
    scope: Required<MemoryScope>,
    childThreadId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<MemoryShareGrant | undefined>;
}

export interface MemoryEntryInput {
  readonly id: string;
  readonly text: string;
  readonly metadata?: JsonObject;
  readonly consent?: MemoryConsentInput;
  readonly sequence?: number;
  readonly createdAt?: string;
  /** Host-supplied importance in [0,1]; wins over importanceFrom derivation; clamped at write. */
  readonly importance?: number;
  /** Redacted reflection record fed to `importanceFrom` (write time only; not persisted). */
  readonly reflection?: JsonObject;
  /** Stamped onto `metadata._lineage`; missing → self-only at query time. */
  readonly lineage?: {
    readonly sourceIds: readonly string[];
    readonly reason?: string;
  };
}

export interface RememberInput {
  readonly entries: readonly MemoryEntryInput[];
}

export interface RememberOptions {
  /** When false (default), indexing continues after the call returns. */
  readonly wait?: boolean;
  readonly signal?: AbortSignal;
}

export interface RememberResult {
  readonly accepted: number;
  readonly pending: boolean;
  readonly done: Promise<void>;
}

/** Composite recall scoring inputs; `score` becomes the weighted blend and hits expose components. */
export interface RecallScoringOptions {
  /** Decay from last use (default), or creation. Recall itself never updates access. */
  readonly recencyBasis?: "created" | "accessed";
  /** Weight for timestamp half-life decay; requires `halfLifeMs`. */
  readonly recencyWeight?: number;
  /** Weight for the clamped stored `importance` (neutral 0.5 when absent). */
  readonly importanceWeight?: number;
  /** Recency half-life in milliseconds. */
  readonly halfLifeMs?: number;
}

export interface RecallOptions {
  /** [0,1] floor on the active mode's similarity: vector cosine, or the lexical term share (`MemoryVectorHit.termShare`). */
  readonly minSimilarity?: number;
  readonly topK?: number;
  readonly messageRange?: number;
  /** When true, entries without explicit consent are excluded (strict mode). */
  readonly requireConsent?: boolean;
  /** Optional composite blend; absent = pure similarity scoring, ordering unchanged. */
  readonly scoring?: RecallScoringOptions;
  readonly signal?: AbortSignal;
  /** When true, each hit gets source/time/scope/reason (no withheld bodies). */
  readonly explain?: boolean;
  /** Live parent-thread share; missing/expired/wrong-child grants fail closed. */
  readonly shareFromParentThreadId?: string;
  /**
   * Merged BM25F statistics of every active scope (`Memory.lexicalStats`, `mergeLexicalStats`), so lexical scores
   * from several scopes share one IDF scale. Absent: this memory's own scope statistics.
   */
  readonly lexicalStats?: LexicalStats;
  /**
   * Synonym groups over the query's analyzed terms (`recall.expansion`): confidence counts a group as matched when any
   * member matches, weighted by its first member's IDF, so alternates widen the match without diluting confidence.
   * Members the redacted query does not contain are dropped. Absent: each term is its own group.
   */
  readonly lexicalGroups?: readonly (readonly string[])[];
}

export interface RecallResult {
  readonly hits: readonly MemoryVectorHit[];
  readonly adjacent: readonly MemoryVectorRecord[];
  readonly explanations?: readonly MemoryRecallExplanation[];
}

/** Exact host-verified owner required before semantic-memory export. */
export interface MemoryExportIdentity extends Required<MemoryScope> {}

export interface ExportMemoryOptions {
  readonly identity: MemoryExportIdentity;
  readonly cursor?: string;
  readonly limit?: number;
  readonly maxBytes?: number;
  readonly maxMs?: number;
  readonly signal?: AbortSignal;
}

export interface MemoryExportResult {
  readonly entries: readonly MemoryVectorRecord[];
  readonly nextCursor?: string;
  readonly bytes: number;
}

export interface RebuildIndexOptions {
  readonly cursor?: string;
  readonly batchSize?: number;
  readonly maxMs?: number;
  readonly signal?: AbortSignal;
}

export interface RebuildIndexResult {
  readonly rebuilt: number;
  readonly nextCursor?: string;
}

export interface CreateMemoryOptions extends MemoryScope {
  /**
   * Vector embedder. Without one the memory is lexical-only: writes carry `embedding: []` and
   * recall runs through the store's `lexicalQuery`. Defaults the retrieval mode to `"hybrid"`
   * when present and `"lexical"` when absent.
   */
  readonly embedder?: Embedder;
  readonly vectorStore?: VectorStore;
  readonly limits?: MemoryLimitsInput;
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
  /** Strict mode: recall/injection excludes entries lacking explicit consent. */
  readonly requireConsent?: boolean;
  /** Host-owned importance derivation from redacted reflection payloads; runs at write time only (see ImportanceFromReflection). */
  readonly importanceFrom?: import("./scoring.js").ImportanceFromReflection;
  /** Fired after invalidation rows land, before body delete. */
  readonly onInvalidate?: (event: MemoryInvalidationEvent) => void | Promise<void>;
  /** BM25F field weights for lexical recall; default {@link DEFAULT_LEXICAL_FIELD_WEIGHTS} (body 1, keys 3, cues 2). */
  readonly lexicalFieldWeights?: LexicalFieldWeights;
}

/** Per-field BM25F weights: body text, keys (keywords, tags, context, path) and cues (entities, participants, questions). */
export interface LexicalFieldWeights {
  readonly body: number;
  readonly keys: number;
  readonly cues: number;
}

export interface MemoryContextProviderOptions {
  readonly name?: string;
  readonly includeSemantic?: boolean;
  /** Explicit recall query; otherwise derived from the latest user message text. */
  readonly query?: string | ((context: { readonly messages: readonly Message[] }) => string | undefined);
  readonly topK?: number;
  readonly messageRange?: number;
}

export interface Memory {
  readonly scope: MemoryScope;
  readonly limits: MemoryLimits;
  /** The retrieval mode this memory was created with: `"hybrid"` with an embedder, else `"lexical"`. */
  readonly retrieval?: "lexical" | "hybrid";
  remember(input: RememberInput, options?: RememberOptions): Promise<RememberResult>;
  recall(query: string, options?: RecallOptions): Promise<RecallResult>;
  /** BM25F statistics of this memory's scope for a query's analyzed terms (redacted first); undefined without a lexical store. */
  lexicalStats?(query: string, options?: { readonly signal?: AbortSignal }): Promise<LexicalStats | undefined>;
  /** Neighbours of association-index nodes in this memory's scope; undefined without an association-capable store. */
  associations?(
    nodes: readonly string[],
    options: { readonly perNode: number; readonly signal?: AbortSignal },
  ): Promise<readonly AssociationNeighbours[] | undefined>;
  get(ids: readonly string[], options?: { readonly signal?: AbortSignal }): Promise<readonly MemoryVectorRecord[]>;
  /** Active note counts by kind for the memory directory; needs a `countByKind`-capable store. */
  countByKind(query?: MemoryDirectoryQuery): Promise<Readonly<Record<string, number>>>;
  /** Top tags/keywords over the same active notes; needs a `topTags`-capable store. */
  topTags(query?: MemoryTopTagsQuery): Promise<readonly MemoryTagCount[]>;
  /** Mark used entries in this thread with one batched upsert; recall never touches. */
  touch(ids: readonly string[], options?: { readonly signal?: AbortSignal }): Promise<void>;
  /** Rewrite one visible entry's metadata in place (no re-embed); returns false when the entry is missing or blocked. */
  patchMetadata(entryId: string, mutate: (metadata: JsonObject) => JsonObject, options?: VectorWriteOptions): Promise<boolean>;
  /** Grant/update consent on an existing entry (no re-embed). */
  setConsent(entryId: string, consent: MemoryConsentInput, options?: { readonly signal?: AbortSignal }): Promise<MemoryVectorRecord>;
  /** Read one entry in this thread; held, forgotten, and revoked entries are excluded. */
  getEntry(entryId: string, options?: { readonly signal?: AbortSignal }): Promise<MemoryVectorRecord | undefined>;
  /**
   * Correct an entry's text (re-embeds, preserves id/sequence/metadata/consent). The old text is erased from the store's
   * live files like a forgotten one; `erase: "later"` leaves that to the next correction or forget without it.
   */
  correct(entryId: string, text: string, options?: VectorWriteOptions): Promise<MemoryVectorRecord>;
  /** Real delete of entries (all in thread when no ids given). `hold: true` marks legal_hold and skips body delete. */
  forget(
    filter?: { readonly ids?: readonly string[]; readonly hold?: boolean },
    options?: { readonly signal?: AbortSignal },
  ): Promise<number>;
  /** Read invalidation records (tombstones, legal holds, corrections) in this thread. */
  listInvalidated?(options?: { readonly signal?: AbortSignal }): Promise<readonly MemoryInvalidationRecord[]>;
  shareWith(
    childThreadId: string,
    sourceIds: readonly string[],
    options?: { readonly expiresAt?: string; readonly signal?: AbortSignal },
  ): Promise<void>;
  revokeShare(childThreadId: string, options?: { readonly signal?: AbortSignal }): Promise<void>;
  /** Bounded retention sweep: real-deletes oldest entries past age/count caps. */
  applyRetention(policy: MemoryRetentionPolicy, options?: { readonly signal?: AbortSignal }): Promise<MemoryRetentionResult>;
  /** Returns one redacted, consented page after exact host identity binding. */
  exportMemory(options: ExportMemoryOptions): Promise<MemoryExportResult>;
  /** Re-embeds one bounded page; return `nextCursor` to resume. */
  rebuildIndex(options?: RebuildIndexOptions): Promise<RebuildIndexResult>;
  /** Project semantic memory into one `context.build` draft (roadmap §2.4). */
  contextBlocks(
    draft: import("@arnilo/prism").ContextDraft,
    context: import("@arnilo/prism").HookContext,
    options?: MemoryContextProviderOptions,
  ): Promise<import("@arnilo/prism").ContextDraft | undefined>;
  /** Register {@link Memory.contextBlocks} on a bus as one named `context.build` handler. */
  registerContextBuild(hooks: import("@arnilo/prism").HookRegistrar, options?: MemoryContextProviderOptions): void;
}
