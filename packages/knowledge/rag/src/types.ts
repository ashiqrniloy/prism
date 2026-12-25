import type { HookContext, JsonObject, Message, SecretRedactor } from "@arnilo/prism";
import type { Embedder, MemoryVectorRecord, RagAccessConstraint, VectorStore } from "@arnilo/prism-memory-system/core";

export type { RagAccessConstraint, SourceAccessGrant } from "@arnilo/prism-memory-system/core";

import type { RagTelemetry, RagTelemetrySpan } from "./telemetry.js";

export interface RagScope {
  readonly tenantId: string;
  readonly resourceId: string;
  readonly corpusId: string;
}

export interface RagChunk {
  readonly id: string;
  readonly citationId: string;
  readonly sourceId: string;
  readonly index: number;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly metadata?: JsonObject;
}

/** Stored embedding of a previous record offered for reuse when its text is unchanged. */
export interface ReusableEmbedding {
  readonly text: string;
  readonly embedding: readonly number[];
}

export interface ChunkOptions {
  readonly sourceId: string;
  readonly metadata?: JsonObject;
  readonly size?: number;
  readonly overlap?: number;
  readonly maxDocumentChars?: number;
  readonly maxChunks?: number;
}

export interface LoadedDocument {
  readonly uri: string;
  readonly sourceId?: string;
  readonly mediaType?: string;
  readonly text?: string;
  readonly data?: Uint8Array;
  readonly metadata?: JsonObject;
}

export interface ParsedDocument {
  readonly text: string;
  readonly metadata?: JsonObject;
}

export interface DocumentLoadOptions {
  readonly signal?: AbortSignal;
  readonly maxBytes?: number;
}

export interface DocumentParseOptions extends DocumentLoadOptions {
  readonly maxParseMs?: number;
  readonly maxPages?: number;
}

export interface DocumentLoader {
  load(uri: string, options?: DocumentLoadOptions): Promise<LoadedDocument>;
}

export interface Parser {
  parse(document: LoadedDocument, options?: DocumentParseOptions): Promise<ParsedDocument>;
}

export type Chunker = (text: string, options: ChunkOptions) => readonly RagChunk[];

export interface SourceVectorStore extends VectorStore {
  getBySource(
    scope: { readonly tenantId: string; readonly resourceId: string; readonly threadId: string },
    sourceId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly MemoryVectorRecord[]>;
}

export interface TransactionalVectorStore extends SourceVectorStore {
  transaction<T>(operation: (store: SourceVectorStore) => Promise<T>, options?: { readonly signal?: AbortSignal }): Promise<T>;
}

export type IngestionState = "pending" | "indexed" | "failed" | "partial";
export type SourceFreshness = "current" | "stale" | "unavailable";

export interface IngestionStatus {
  readonly sourceId: string;
  readonly scope: RagScope;
  readonly state: IngestionState;
  readonly bytes: number;
  readonly chunks: number;
  readonly error?: string;
  /** Connector freshness; omitted on index-only status writes. */
  readonly freshness?: SourceFreshness;
  readonly updatedAt: string;
}

export interface IngestionStatusStore {
  set(status: IngestionStatus, options?: { readonly signal?: AbortSignal }): Promise<void>;
  delete(scope: RagScope, sourceId: string, options?: { readonly signal?: AbortSignal }): Promise<void>;
  list(
    scope: RagScope,
    options: { readonly limit: number; readonly cursor?: string; readonly signal?: AbortSignal },
  ): Promise<{ readonly entries: readonly IngestionStatus[]; readonly nextCursor?: string }>;
}

export interface IngestionStatusQuery {
  readonly store: IngestionStatusStore;
  readonly scope: RagScope;
  readonly limit?: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

export interface IndexChunksOptions {
  readonly chunks: readonly RagChunk[];
  readonly embedder: Embedder;
  readonly store: VectorStore;
  readonly scope: RagScope;
  readonly batchSize?: number;
  readonly maxChunks?: number;
  readonly maxChunkChars?: number;
  readonly maxVectorDimensions?: number;
  readonly maxMetadataBytes?: number;
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
  readonly statusStore?: IngestionStatusStore;
  readonly signal?: AbortSignal;
  /** Host-supplied document digest stamped into each record's `_rag.contentHash`. */
  readonly contentHash?: string;
  /** Chunk id → previous text+embedding; embeddings are reused (no embed call) when texts match. */
  readonly reuseEmbeddings?: ReadonlyMap<string, ReusableEmbedding>;
  /** Optional telemetry seam; spans nest under `telemetryParent` when supplied. */
  readonly telemetry?: RagTelemetry;
  readonly telemetryParent?: RagTelemetrySpan;
}

export interface IndexChunksResult {
  readonly indexed: number;
  readonly sourceIds: readonly string[];
}

export interface ReplaceSourceOptions extends Omit<IndexChunksOptions, "chunks" | "store"> {
  readonly sourceId: string;
  readonly chunks: readonly RagChunk[];
  readonly store: TransactionalVectorStore;
  /** Host-computed document digest; enables the unchanged-source skip. */
  readonly contentHash?: string;
  /** Skip re-indexing when the stored document hash matches. Default true when contentHash is present. */
  readonly skipIfUnchanged?: boolean;
  /** When false, stamp the current generation and do not advance the scope pointer (multi-source sync). Default true. */
  readonly advanceGeneration?: boolean;
  /**
   * The `error` text a failed replace writes to `statusStore`. Default the error's message (redacted); an embedder's
   * message may echo input, so a host that shows statuses to others returns a code instead.
   */
  readonly statusError?: (error: unknown) => string;
}

export interface DeleteSourceOptions {
  readonly sourceId: string;
  readonly store: SourceVectorStore;
  readonly scope: RagScope;
  readonly statusStore?: IngestionStatusStore;
  readonly signal?: AbortSignal;
}

export interface ReplaceDocumentOptions extends Omit<ReplaceSourceOptions, "sourceId" | "chunks"> {
  readonly uri: string;
  readonly sourceId?: string;
  readonly loader: DocumentLoader;
  readonly parser: Parser;
  readonly chunker?: Chunker;
  readonly chunk?: Omit<ChunkOptions, "sourceId">;
  readonly loaderOptions?: DocumentLoadOptions;
  readonly parserOptions?: DocumentParseOptions;
}

export interface RagProvenance {
  readonly sourceId: string;
  readonly chunkId: string;
  readonly citationId: string;
  readonly provider: string;
  readonly tenantId: string;
  readonly resourceId: string;
  readonly corpusId: string;
  /** Which retrieval leg(s) surfaced this hit after RRF fusion. */
  readonly retrieval: "vector" | "lexical" | "hybrid";
  readonly retrievedAt: string;
}

export interface RagContentTrust {
  readonly untrusted: true;
  readonly inert: true;
  readonly injectionCapable: true;
}

export interface RagCitation {
  readonly id: string;
  readonly sourceId: string;
  readonly chunkId: string;
  readonly provenance: RagProvenance;
  readonly trust: RagContentTrust;
  readonly metadata?: JsonObject;
}

export interface RagHit extends RagChunk {
  readonly score: number;
  readonly retrievalRank: number;
  readonly provenance: RagProvenance;
  readonly trust: RagContentTrust;
}

export interface Reranker {
  rerank(input: { readonly query: string; readonly hits: readonly RagHit[]; readonly signal?: AbortSignal }): Promise<readonly RagHit[]>;
}

export interface RetrieveContextOptions {
  readonly embedder: Embedder;
  readonly store: VectorStore;
  /** Single exact scope. Provide `scope` or `scopes`, never both. */
  readonly scope?: RagScope;
  /** One or more exact scopes (empty = no hits, no embed). */
  readonly scopes?: readonly RagScope[];
  /** Optional telemetry seam; when omitted, instrumentation costs nothing. */
  readonly telemetry?: RagTelemetry;
  readonly topK?: number;
  readonly queryCandidates?: number;
  /**
   * Per-leg candidate ceiling when `filter` is set (default 4,096, at least `queryCandidates`). A filtered
   * query re-queries each leg with `queryCandidates × 4^k` candidates (k = 0..3) until `topK` hits pass the filter.
   */
  readonly maxFilterCandidates?: number;
  /** Lexical leg mode. Default runs fts when the store supports it and silently skips otherwise;
   * explicitly requesting "fts"/"bm25" on an unsupported store fails closed. */
  readonly lexical?: "fts" | "bm25" | "off";
  /** Only reciprocal-rank fusion is supported. */
  readonly fusion?: "rrf";
  /** RRF smoothing constant (default 60). */
  readonly rrfK?: number;
  /** Characters the query may carry (default 16,384). A `rag_search` query comes from the model. */
  readonly maxQueryChars?: number;
  readonly filter?: JsonObject;
  /** Host-verified ACL. Not `filter`. Unsupported stores fail closed. */
  readonly authorization?: RagAccessConstraint;
  /**
   * Audit sink for fail-closed ACL denials (revoked/absent grants and store errors).
   * The per-query recheck itself is not optional: this only observes it.
   */
  readonly onAccessDenied?: (denial: AccessDenial) => void;
  readonly maxResultBytes?: number;
  readonly maxContextTokens?: number;
  readonly maxMetadataBytes?: number;
  readonly maxVectorDimensions?: number;
  readonly reranker?: Reranker;
  readonly maxRerankBytes?: number;
  readonly maxRerankMs?: number;
  readonly rerankConcurrency?: number;
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
  readonly signal?: AbortSignal;
}

export interface RagContextResult {
  readonly query: string;
  readonly trust: RagContentTrust;
  readonly text: string;
  readonly hits: readonly RagHit[];
  readonly citations: readonly RagCitation[];
  readonly truncated: boolean;
}

/** Why retrieval dropped a source at the ACL gate: `no_grant` also covers revoked and version-mismatched grants (the store boolean cannot separate them). */
export type AccessDenialReason = "no_grant" | "check_failed";

export interface AccessDenial {
  readonly sourceId: string;
  /** Exact scope whose grant was checked, in `MemoryScope` shape. */
  readonly scope: { readonly tenantId: string; readonly resourceId: string; readonly threadId: string };
  readonly reason: AccessDenialReason;
  /** Hits this query withheld for the source, pre-filter plus post-rerank drops; `0` when a store's own predicate withheld the whole source, so no hit ever existed (plan 102 Task 6). */
  readonly hits: number;
  /** Redacted store error, present only when reason is `check_failed`. */
  readonly error?: string;
}

/** Per-turn scope and optional ACL constraint resolved for a `context.build` retrieval. */
export interface RagContextTarget {
  readonly scope: RagScope;
  readonly authorization?: RagAccessConstraint;
}

export interface RagContextProviderOptions extends Omit<RetrieveContextOptions, "signal"> {
  readonly name?: string;
  readonly title?: string;
  readonly query?: string | ((context: { readonly messages: readonly Message[] }) => string | undefined);
  /** Awaited before retrieval, with the turn signal — the package's lazy index runs here. */
  readonly prepare?: (signal?: AbortSignal) => Promise<void>;
  /**
   * Optional per-turn scope/authorization resolver evaluated before `prepare` and retrieval.
   * Returning `undefined` skips retrieval (fail closed) and injects no block.
   */
  readonly resolve?: (context: HookContext) => RagContextTarget | undefined | Promise<RagContextTarget | undefined>;
}

/** A `context.build` handler projected from the retrieved RAG context for one turn. */
export type RagContextBuild = (hooks: import("@arnilo/prism").HookRegistrar, options: RagContextProviderOptions) => void;
