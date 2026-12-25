import { randomUUID } from "node:crypto";
import { type OwnershipScope } from "@arnilo/prism";
import { delay } from "@arnilo/prism/util";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import {
  type Embedder,
  MemoryLimitError,
  MemoryValidationError,
  type RagAccessConstraint,
  type SourceAccessGrant,
} from "@arnilo/prism-memory-system/core";
import { chunkText } from "./chunk.js";
import { probeEmbedderDimensions } from "./embedder.js";
import { RagLimitError, RagSyncCursorError, RagSyncThrottleError, RagValidationError } from "./errors.js";
import { isValidContentHash } from "./hash.js";
import { assertIndexableChunks } from "./indexing.js";
import { ingestionStatus } from "./ingestion-status.js";
import { deleteSource, replaceSource, type StoredSource, storedSource } from "./sources.js";
import type { Chunker, IngestionStatusStore, RagChunk, RagScope, SourceFreshness, TransactionalVectorStore } from "./types.js";
import { assertNotAborted, byteLength, requireScope, requireSourceId } from "./util.js";

export const DEFAULT_SYNC_PAGE_SIZE = 50;
export const DEFAULT_SYNC_MAX_PAGES = 8;
export const DEFAULT_SYNC_RETRIES = 3;
/** Longest single wait before a throttled page is retried; a longer one fails the sync instead of holding it. */
export const DEFAULT_SYNC_MAX_RETRY_WAIT_MS = 60_000;

export type KnowledgeChange =
  | {
      readonly kind: "upsert";
      readonly sourceId: string;
      readonly text: string;
      readonly contentHash: string;
      readonly grants?: SourceAccessGrant;
      readonly metadata?: import("@arnilo/prism").JsonObject;
    }
  | { readonly kind: "delete"; readonly sourceId: string }
  | { readonly kind: "acl"; readonly sourceId: string; readonly grants: SourceAccessGrant }
  | { readonly kind: "withhold"; readonly sourceId: string; readonly freshness: Exclude<SourceFreshness, "current"> };

export interface KnowledgeChangePage {
  readonly changes: readonly KnowledgeChange[];
  /** Opaque resume token persisted only after this page is fully applied. */
  readonly resumeCursor: string;
  /** True when the connector has no further pages (caught up). */
  readonly done: boolean;
  /** Entries the source returned for this page, whether or not they became a change. Default the number of changes. */
  readonly rows?: number;
}

/**
 * What applying one change did. `granted`: only the grants were written. `withheld`: nobody may read the document,
 * because the change says so, it grants nobody, or the document or its grants are over a limit.
 */
export interface KnowledgeChangeResult {
  readonly sourceId: string;
  readonly outcome: "indexed" | "unchanged" | "deleted" | "granted" | "withheld";
  /** Chunks the document holds; 0 unless `indexed` or `unchanged`. */
  readonly chunks: number;
}

export interface KnowledgeConnector {
  /** The changes after `cursor`. Without one, every document the connector holds, as `upsert` changes. */
  listChanges(input: { readonly cursor?: string; readonly limit: number; readonly signal?: AbortSignal }): Promise<KnowledgeChangePage>;
}

export interface SyncKnowledgeOptions {
  readonly connector: KnowledgeConnector;
  /** Loads and saves the resume cursor; any `CheckpointStore` fits. */
  readonly checkpoints: Pick<CheckpointStore, "loadCheckpoint" | "saveCheckpoint">;
  readonly checkpoint: { readonly namespace: string; readonly key: string } & OwnershipScope;
  readonly store: TransactionalVectorStore;
  readonly embedder: Embedder;
  readonly scope: RagScope;
  readonly statusStore?: IngestionStatusStore;
  readonly chunker?: Chunker;
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly maxRetries?: number;
  /**
   * Longest single wait before a throttled page is retried. The wait comes from the server (`Retry-After`, doubled per
   * attempt); past this the sync fails with the throttle error. Default {@link DEFAULT_SYNC_MAX_RETRY_WAIT_MS}.
   */
  readonly maxRetryWaitMs?: number;
  readonly onInvalidCursor?: "resync" | "fail";
  /** Waits between retries. The default stops as soon as `signal` aborts. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The `error` text a failed document writes to `statusStore`. Default the error's message. */
  readonly statusError?: (error: unknown) => string;
  /** Called after each applied change, and not for one that a later change of the same page replaced. Must not throw. */
  readonly onApplied?: (result: KnowledgeChangeResult) => void;
  readonly signal?: AbortSignal;
}

export interface SyncKnowledgeResult {
  readonly pages: number;
  readonly upserted: number;
  readonly deleted: number;
  readonly skipped: number;
  readonly withheld: number;
  readonly cursor?: string;
  readonly exhausted: boolean;
}

interface SyncCheckpointValue {
  readonly v: 1;
  readonly cursor?: string;
}

export async function syncKnowledge(options: SyncKnowledgeOptions): Promise<SyncKnowledgeResult> {
  const scope = requireScope(options.scope);
  const pageSize = bound(options.pageSize, DEFAULT_SYNC_PAGE_SIZE, "pageSize");
  const maxPages = bound(options.maxPages, DEFAULT_SYNC_MAX_PAGES, "maxPages");
  const maxRetries = bound(options.maxRetries, DEFAULT_SYNC_RETRIES, "maxRetries", 0);
  const onInvalid = options.onInvalidCursor ?? "resync";
  const retry: RetryPolicy = {
    maxRetries,
    maxWaitMs: bound(options.maxRetryWaitMs, DEFAULT_SYNC_MAX_RETRY_WAIT_MS, "maxRetryWaitMs"),
    sleep: options.sleep ?? delay,
  };
  const chunker = options.chunker ?? chunkText;
  assertNotAborted(options.signal);

  const loaded = await options.checkpoints.loadCheckpoint({ ...options.checkpoint, signal: options.signal });
  let version = loaded?.version ?? 0;
  let cursor = readCursor(loaded?.value);
  let resynced = false;
  const thread = { tenantId: scope.tenantId, resourceId: scope.resourceId, threadId: scope.corpusId };
  let pages = 0;
  const counts = { indexed: 0, unchanged: 0, deleted: 0, granted: 0, withheld: 0 };
  let exhausted = false;

  while (pages < maxPages) {
    assertNotAborted(options.signal);
    let page: KnowledgeChangePage;
    try {
      page = await withRetry(
        () => options.connector.listChanges({ cursor, limit: pageSize, signal: options.signal }),
        retry,
        options.signal,
      );
    } catch (error) {
      if (error instanceof RagSyncCursorError && onInvalid === "resync" && !resynced) {
        resynced = true;
        cursor = undefined;
        continue;
      }
      throw error;
    }
    if (!page.resumeCursor || typeof page.resumeCursor !== "string") {
      throw new RagValidationError("knowledge connector must return a resumeCursor");
    }
    await applyPage(page.changes, { ...options, scope, thread, chunker }, (applied) => {
      counts[applied.outcome] += 1;
      options.onApplied?.(applied);
    });
    const saved = await options.checkpoints.saveCheckpoint({
      ...options.checkpoint,
      version: version + 1,
      expectedVersion: version,
      category: "rag-sync",
      value: { v: 1, cursor: page.resumeCursor } satisfies SyncCheckpointValue,
      signal: options.signal,
    });
    version = saved.version;
    cursor = page.resumeCursor;
    pages += 1;
    if (page.done) {
      exhausted = true;
      break;
    }
  }

  return Object.freeze({
    pages,
    upserted: counts.indexed,
    deleted: counts.deleted,
    skipped: counts.unchanged,
    withheld: counts.withheld,
    ...(cursor ? { cursor } : {}),
    exhausted,
  });
}

interface ApplyContext {
  readonly store: TransactionalVectorStore;
  readonly embedder: Embedder;
  readonly scope: RagScope;
  readonly thread: Thread;
  readonly statusStore?: IngestionStatusStore;
  readonly chunker: Chunker;
  readonly statusError?: (error: unknown) => string;
  readonly signal?: AbortSignal;
}

interface Thread {
  readonly tenantId: string;
  readonly resourceId: string;
  readonly threadId: string;
}

/** A document whose new text waits to be embedded. Its access is narrowed already. */
interface PendingDocument {
  readonly grants: SourceAccessGrant;
  readonly chunks: readonly RagChunk[];
  readonly contentHash: string;
  readonly hasText: boolean;
}

/**
 * Applies one page. Everything that takes access away comes before the first embedding, so a document that cannot be
 * embedded holds back no revocation of its page. Of several changes to one document, only the last text is embedded.
 */
async function applyPage(
  changes: readonly KnowledgeChange[],
  context: ApplyContext,
  applied: (result: KnowledgeChangeResult) => void,
): Promise<void> {
  const pending = new Map<string, PendingDocument>();
  for (const change of changes) {
    const sourceId = requireSourceId(change.sourceId);
    const next = await applyChange(change, sourceId, context, pending.get(sourceId));
    pending.delete(sourceId);
    if ("outcome" in next) applied(next);
    else pending.set(sourceId, next);
  }
  for (const [sourceId, document] of pending) applied(await embedDocument(sourceId, document, context));
}

/** Applies `change`, or returns the document that is left to embed. `pending`: an earlier change left the same document. */
async function applyChange(
  change: KnowledgeChange,
  sourceId: string,
  context: ApplyContext,
  pending: PendingDocument | undefined,
): Promise<KnowledgeChangeResult | PendingDocument> {
  if (change.kind !== "delete") assertGrantStore(context.store);
  switch (change.kind) {
    case "delete": {
      const { store, scope, statusStore, signal } = context;
      await deleteSource({ sourceId, store, scope, statusStore, signal });
      return { sourceId, outcome: "deleted", chunks: 0 };
    }
    case "withhold":
      return withhold(context, sourceId, change.freshness);
    case "acl":
      return pending
        ? narrowed({ ...pending, grants: { ...change.grants, sourceId } }, sourceId, context)
        : applyGrants(change.grants, sourceId, context);
    case "upsert":
      return applyUpsert(change, sourceId, context);
  }
}

async function applyGrants(grants: SourceAccessGrant, sourceId: string, context: ApplyContext): Promise<KnowledgeChangeResult> {
  if (!(await writeGrants(context, { ...grants, sourceId }))) return withhold(context, sourceId, "unavailable");
  if (context.statusStore) await setCurrent(context, sourceId, (await stored(context, sourceId)) ?? { bytes: 0, chunks: 0 });
  return { sourceId, outcome: "granted", chunks: 0 };
}

async function applyUpsert(
  change: Extract<KnowledgeChange, { readonly kind: "upsert" }>,
  sourceId: string,
  context: ApplyContext,
): Promise<KnowledgeChangeResult | PendingDocument> {
  if (!isValidContentHash(change.contentHash))
    throw new RagValidationError("upsert contentHash must be a hex digest of 32..128 characters");
  const grants = change.grants && { ...change.grants, sourceId };
  const chunks = grants && !emptyGrants(grants) ? cutDocument(change, sourceId, context.chunker) : undefined;
  if (!grants || !chunks) return withhold(context, sourceId, "unavailable");
  const before = await stored(context, sourceId);
  if (before?.hash === change.contentHash.toLowerCase()) return finishDocument("unchanged", grants, chunks, context);
  return narrowed({ grants, chunks, contentHash: change.contentHash, hasText: before !== undefined }, sourceId, context);
}

/** Ends the access that `document` takes away, before its text changes and whether or not the new text can be stored. */
async function narrowed(
  document: PendingDocument,
  sourceId: string,
  context: ApplyContext,
): Promise<KnowledgeChangeResult | PendingDocument> {
  return (await narrowAccess(context, document.grants, document.hasText)) ? document : withhold(context, sourceId, "unavailable");
}

async function embedDocument(
  sourceId: string,
  { grants, chunks, contentHash }: PendingDocument,
  context: ApplyContext,
): Promise<KnowledgeChangeResult> {
  const { embedder, store, scope, statusStore, statusError, signal } = context;
  await probeEmbedderDimensions(embedder, signal);
  await replaceSource({
    sourceId,
    chunks,
    embedder,
    store,
    scope,
    statusStore,
    statusError,
    contentHash,
    advanceGeneration: false,
    signal,
  });
  return finishDocument("indexed", grants, chunks, context);
}

async function finishDocument(
  outcome: "indexed" | "unchanged",
  grants: SourceAccessGrant,
  chunks: readonly RagChunk[],
  context: ApplyContext,
): Promise<KnowledgeChangeResult> {
  const { sourceId } = grants;
  if (!(await writeGrants(context, grants))) return withhold(context, sourceId, "unavailable");
  await setCurrent(context, sourceId, { bytes: chunks.reduce((total, { text }) => total + byteLength(text), 0), chunks: chunks.length });
  return { sourceId, outcome, chunks: chunks.length };
}

/** The document's chunks, or `undefined` when it is over a limit: one document must not stop every change behind it. */
function cutDocument(
  { text, contentHash, metadata }: Extract<KnowledgeChange, { readonly kind: "upsert" }>,
  sourceId: string,
  chunker: Chunker,
): readonly RagChunk[] | undefined {
  try {
    // A Postgres text column refuses NUL.
    const chunks = chunker(text.replaceAll("\0", ""), { sourceId, ...(metadata ? { metadata } : {}) });
    assertIndexableChunks(chunks, contentHash);
    return chunks;
  } catch (error) {
    if (error instanceof RagLimitError) return undefined;
    throw error;
  }
}

function stored({ store, scope, embedder, signal }: ApplyContext, sourceId: string): Promise<StoredSource | undefined> {
  return storedSource({ store, scope, embedderId: embedder.id, sourceId, ...(signal ? { signal } : {}) });
}

async function setCurrent(
  { scope, statusStore, signal }: ApplyContext,
  sourceId: string,
  { bytes, chunks }: Pick<StoredSource, "bytes" | "chunks">,
): Promise<void> {
  await statusStore?.set(ingestionStatus(scope, sourceId, "indexed", bytes, chunks, undefined, "current"), { signal });
}

async function withhold(
  context: ApplyContext,
  sourceId: string,
  freshness: Exclude<SourceFreshness, "current">,
): Promise<KnowledgeChangeResult> {
  await writeGrants(context, { sourceId, principalIds: [], groupIds: [], accessVersion: 1 });
  await context.statusStore?.set(ingestionStatus(context.scope, sourceId, "indexed", 0, 0, undefined, freshness), {
    signal: context.signal,
  });
  return { sourceId, outcome: "withheld", chunks: 0 };
}

/** A principal id nobody has, to ask the store about one group alone. */
const NOBODY = `nobody:${randomUUID()}`;

/**
 * Leaves only the principals and groups that may read the source both before and after the change. When no text is
 * stored, or the store cannot say who may read it, that is nobody. False when the store refuses the grants.
 */
async function narrowAccess(context: ApplyContext, next: SourceAccessGrant, hasText: boolean): Promise<boolean> {
  const { store, thread, signal } = context;
  const check = store.checkSourceAccess?.bind(store);
  const keep = async (ids: readonly string[] | undefined, constraint: (id: string) => Omit<RagAccessConstraint, "tenantId">) => {
    const kept: string[] = [];
    if (!hasText || !check) return kept;
    for (const id of new Set(ids)) {
      if (await check(thread, next.sourceId, { ...constraint(id), tenantId: thread.tenantId }, { signal })) kept.push(id);
    }
    return kept;
  };
  return accepted(async () => {
    const principalIds = await keep(next.principalIds, (principalId) => ({ principalId }));
    const groupIds = await keep(next.groupIds, (groupId) => ({ principalId: NOBODY, groupIds: [groupId] }));
    await setGrants(context, { ...next, principalIds, groupIds });
  });
}

/** False when the store refuses the grants: they name too many groups, or an id it cannot hold. */
function writeGrants(context: ApplyContext, grants: SourceAccessGrant): Promise<boolean> {
  return accepted(() => setGrants(context, grants));
}

async function accepted(write: () => Promise<void>): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (error) {
    if (error instanceof MemoryLimitError || error instanceof MemoryValidationError) return false;
    throw error;
  }
}

async function setGrants({ store, thread, signal }: ApplyContext, grants: SourceAccessGrant): Promise<void> {
  assertGrantStore(store);
  await store.setSourceAccess(thread, [grants], { signal });
}

function assertGrantStore(
  store: TransactionalVectorStore,
): asserts store is TransactionalVectorStore & Required<Pick<TransactionalVectorStore, "setSourceAccess">> {
  if (store.authorization !== "acl" || typeof store.setSourceAccess !== "function") {
    throw new RagValidationError('knowledge sync requires a vector store with authorization: "acl"');
  }
}

function emptyGrants(grants: SourceAccessGrant): boolean {
  return (grants.principalIds?.length ?? 0) === 0 && (grants.groupIds?.length ?? 0) === 0;
}

function readCursor(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new RagSyncCursorError();
  const record = value as SyncCheckpointValue;
  if (record.v !== 1) throw new RagSyncCursorError("unsupported knowledge sync checkpoint version");
  if (record.cursor !== undefined && (typeof record.cursor !== "string" || !record.cursor)) throw new RagSyncCursorError();
  return record.cursor;
}

/** The host's value is the cap (plan 239): validated, never clamped to a hidden maximum. */
function bound(value: number | undefined, fallback: number, label: string, minimum = 1): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < minimum) throw new RagLimitError(`${label} must be an integer >= ${minimum}`);
  return resolved;
}

interface RetryPolicy {
  readonly maxRetries: number;
  readonly maxWaitMs: number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

async function withRetry<T>(run: () => Promise<T>, policy: RetryPolicy, signal?: AbortSignal): Promise<T> {
  let attempt = 0;
  for (;;) {
    assertNotAborted(signal);
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof RagSyncThrottleError) || attempt >= policy.maxRetries) throw error;
      const wait = error.retryAfterMs * 2 ** attempt;
      if (wait > policy.maxWaitMs) throw error;
      attempt += 1;
      await policy.sleep(wait, signal);
    }
  }
}
