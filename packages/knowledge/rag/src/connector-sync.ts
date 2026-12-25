/**
 * Runs the configured connectors for the RAG package: decides which may run, keeps their cursors, applies their changes
 * with `syncKnowledge`, and reports each one's state. One connector's failure never fails the index or another connector.
 */
import { createHash } from "node:crypto";
import type { JsonObject, PackageAPI } from "@arnilo/prism";
import { clipUtf8 } from "@arnilo/prism/util";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import type { Embedder } from "@arnilo/prism-memory-system/core";
import type { RagConfig } from "./config.js";
import type { RagConnectorConfig } from "./connectors/config.js";
import { ConnectorUnavailableError, RAG_CONNECTOR_KEY } from "./connectors/contract.js";
import { type ConnectorFactoryDeps, connectorFromConfig } from "./connectors/from-config.js";
import type { ConnectorTransportOptions } from "./connectors/http.js";
import { createManagedConnector, cursorMatchesConfig, type ManagedConnector } from "./connectors/managed.js";
import { RagError, RagValidationError } from "./errors.js";
import { type IndexSourceProgress, indexErrorCode } from "./index-status.js";
import { storedSourceHash } from "./sources.js";
import {
  DEFAULT_SYNC_MAX_PAGES,
  type KnowledgeChangeResult,
  type KnowledgeConnector,
  type SyncKnowledgeResult,
  syncKnowledge,
} from "./sync.js";
import type { IngestionStatusStore, RagScope, TransactionalVectorStore } from "./types.js";

type SyncCheckpoints = Pick<CheckpointStore, "loadCheckpoint" | "saveCheckpoint">;

export interface ConnectorTarget {
  readonly embedder: Embedder;
  readonly store: TransactionalVectorStore;
  readonly scope: RagScope;
  /** Whether the store may outlive this process. Its cursors may then be kept in a host's checkpoint store. */
  readonly durable: boolean;
  /** Whether every retrieval passes an access constraint. Without one, grants are not enforced. */
  readonly authorized: boolean;
}

export interface ConnectorSyncOptions {
  /** The connectors to sync, by id. Default all. */
  readonly ids?: ReadonlySet<string>;
  /** Read until nothing is left instead of stopping after the connector's `maxPages`. */
  readonly toEnd: boolean;
  readonly signal: AbortSignal;
}

/** One connector's sync, as `rag:sync` returns it. */
export interface ConnectorSyncReport {
  readonly id: string;
  readonly progress: Omit<IndexSourceProgress, "index">;
  readonly counts?: Pick<SyncKnowledgeResult, "pages" | "upserted" | "deleted" | "skipped" | "withheld">;
}

export interface ConnectorSyncer {
  /** The connectors that may run; empty when grants would not be enforced. */
  readonly active: readonly string[];
  /** Syncs one connector after the other. Rejects only when `signal` aborts. */
  sync(options: ConnectorSyncOptions): Promise<readonly ConnectorSyncReport[]>;
  /** The connectors that left pages unread, with the wait before the next attempt: none after `maxPages`, longer after each failure without progress. */
  unfinished(): readonly UnfinishedConnector[];
}

export interface UnfinishedConnector {
  readonly id: string;
  readonly delayMs: number;
}

interface Connector {
  readonly config: RagConnectorConfig;
  readonly digest: string;
  readonly managed: ManagedConnector;
}

/** Wait before a connector that failed with pages left is tried again; doubled per failure in a row without a finished page between them. */
const RETRY_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;

/** Longest error message a report carries. */
const MAX_MESSAGE_BYTES = 200;
/** Stored records read per page while looking for a connector's documents. */
const LIST_PAGE = 256;

export function createConnectorSyncer(
  prism: PackageAPI<RagConfig>,
  configs: readonly RagConnectorConfig[],
  target: ConnectorTarget,
  onProgress: (id: string, progress: ConnectorSyncReport["progress"]) => void,
  transport: ConnectorTransportOptions = {},
): ConnectorSyncer {
  const refusal = refuseAll(target);
  const memory = createProcessCheckpoints();
  const connectors: Connector[] = refusal ? [] : configs.map((config) => buildConnector(prism, config, target, transport));
  /** Failures in a row since the connector last got somewhere, by id; 0 when the last sync only stopped early. */
  const unfinished = new Map<string, number>();
  /** Connectors whose problem was already noted; cleared when a sync succeeds. */
  const noted = new Set<string>();

  const note = (id: string, text: string): void => {
    if (noted.has(id)) return;
    noted.add(id);
    prism.status.note("warn", `rag connector ${JSON.stringify(id)} ${text}`);
  };
  const report = (result: ConnectorSyncReport): ConnectorSyncReport => {
    onProgress(result.id, result.progress);
    return result;
  };
  const skip = (id: string, reason: { readonly code: string; readonly message: string }): ConnectorSyncReport => {
    note(id, `skipped: ${reason.message}`);
    return report({ id, progress: { state: "skipped", files: 0, chunks: 0, skippedFiles: 0, code: reason.code, message: reason.message } });
  };

  const run = async (connector: Connector, options: ConnectorSyncOptions): Promise<ConnectorSyncReport> => {
    const { config, managed } = connector;
    const tally = countDocuments(managed);
    const failures = unfinished.get(config.id);
    let progressed = false;
    managed.begin();
    unfinished.delete(config.id);
    try {
      const statusStore = prism.services.consume<IngestionStatusStore>("rag.status");
      const checkpoints = checkpointsFor(prism, config, target, memory);
      const checkpoint = checkpointOf(config, target);
      await dropForeignCursor(checkpoints, checkpoint, connector.digest, options.signal);
      const result = await syncKnowledge({
        connector: tally.connector,
        checkpoints: {
          loadCheckpoint: (query) => checkpoints.loadCheckpoint(query),
          async saveCheckpoint(input) {
            const saved = await checkpoints.saveCheckpoint(input);
            // A page without a document does not count: a broken server can hand those out for ever.
            progressed ||= tally.any();
            return saved;
          },
        },
        checkpoint,
        store: target.store,
        embedder: target.embedder,
        scope: target.scope,
        onApplied: tally.onApplied,
        statusStore,
        statusError: indexErrorCode,
        pageSize: config.pageSize,
        maxPages: options.toEnd ? Number.MAX_SAFE_INTEGER : (config.maxPages ?? DEFAULT_SYNC_MAX_PAGES),
        signal: options.signal,
      });
      noted.delete(config.id);
      if (!result.exhausted) unfinished.set(config.id, 0);
      const withheld = tally.withheld();
      const { pages, upserted, deleted, skipped } = result;
      const progress = { ...outcome(result, withheld), files: tally.files(), chunks: tally.chunks(), skippedFiles: withheld };
      return report({ id: config.id, progress, counts: { pages, upserted, deleted, skipped, withheld } });
    } catch (error) {
      if (options.signal.aborted) throw error;
      if (error instanceof ConnectorUnavailableError) return skip(config.id, error);
      if (failures !== undefined || tally.pages() > 0) unfinished.set(config.id, (progressed ? 0 : (failures ?? 0)) + 1);
      const code = indexErrorCode(error);
      note(config.id, `failed (${code}); see rag:status`);
      const message = failureMessage(config, error);
      return report({
        id: config.id,
        progress: { state: "failed", files: tally.files(), chunks: tally.chunks(), skippedFiles: 0, code, message },
      });
    }
  };

  if (refusal) for (const { id } of configs) skip(id, refusal);

  return {
    active: connectors.map(({ config }) => config.id),
    async sync(options) {
      const reports: ConnectorSyncReport[] = [];
      const wanted = (id: string) => !options.ids || options.ids.has(id);
      if (refusal) return configs.filter(({ id }) => wanted(id)).map(({ id }) => skip(id, refusal));
      for (const connector of connectors) {
        if (!wanted(connector.config.id)) continue;
        options.signal.throwIfAborted();
        reports.push(await run(connector, options));
      }
      return reports;
    },
    unfinished: () =>
      [...unfinished].map(([id, failures]) => ({
        id,
        delayMs: failures === 0 ? 0 : Math.min(RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS),
      })),
  };
}

function checkpointsFor(
  prism: PackageAPI<RagConfig>,
  { kind }: RagConnectorConfig,
  { durable }: ConnectorTarget,
  memory: SyncCheckpoints,
): SyncCheckpoints {
  if (!durable) return memory;
  const host = prism.services.consume<SyncCheckpoints>("rag.checkpoints") ?? prism.services.consume<SyncCheckpoints>("checkpoints");
  if (host) return host;
  if (kind === "git" || kind === "confluence") return memory;
  // Without its cursor, such a connector cannot tell what was deleted while the process was down.
  throw new ConnectorUnavailableError(
    "checkpoints_missing",
    `a ${kind} connector on a host or Postgres vector store needs a rag.checkpoints or checkpoints service`,
  );
}

/** Grants written by a connector mean nothing unless the store filters by them and every retrieval passes a constraint. */
function refuseAll({ store, authorized }: ConnectorTarget): { readonly code: string; readonly message: string } | undefined {
  if (store.authorization !== "acl" || typeof store.setSourceAccess !== "function" || typeof store.checkSourceAccess !== "function") {
    return { code: "store_without_acl", message: 'the vector store does not enforce access grants (authorization: "acl")' };
  }
  if (!authorized) {
    return {
      code: "authorization_missing",
      message: "pass authorizationFor to memoryRag; without it nobody's access is known, and documents synced earlier stay hidden",
    };
  }
  return undefined;
}

function buildConnector(
  prism: PackageAPI<RagConfig>,
  config: RagConnectorConfig,
  target: ConnectorTarget,
  transport: ConnectorTransportOptions,
): Connector {
  const deps: ConnectorFactoryDeps = {
    ...transport,
    secret: async (ref) => (await prism.credentials.resolve(ref))?.value,
    service: (name) => prism.services.consume<KnowledgeConnector>(name),
    storedHash: (sourceId, signal) =>
      storedSourceHash({
        store: target.store,
        scope: target.scope,
        embedderId: target.embedder.id,
        sourceId,
        ...(signal ? { signal } : {}),
      }),
  };
  const digest = configDigest(config, target);
  const managed = createManagedConnector({
    id: config.id,
    configDigest: digest,
    source: connectorFromConfig(config, deps),
    stored: (signal) => storedIds(target, config.id, signal),
  });
  return { config, digest, managed };
}

/** Source ids of the stored documents connector `id` owns (repeated per chunk), or `undefined` when the store cannot list. */
function storedIds({ store, scope }: ConnectorTarget, id: string, signal?: AbortSignal): AsyncIterable<string> | undefined {
  const list = store.listByThread?.bind(store);
  if (!list) return undefined;
  return (async function* () {
    let cursor: string | undefined;
    do {
      const page = await list({
        tenantId: scope.tenantId,
        resourceId: scope.resourceId,
        threadId: scope.corpusId,
        limit: LIST_PAGE,
        ...(cursor ? { cursor } : {}),
        ...(signal ? { signal } : {}),
      });
      yield* page.records.flatMap(({ metadata }) => ownedSourceId(metadata, id) ?? []);
      cursor = page.nextCursor;
    } while (cursor);
  })();
}

function ownedSourceId(metadata: JsonObject | undefined, id: string): string | undefined {
  const sourceId = (metadata?._rag as { readonly sourceId?: unknown } | undefined)?.sourceId;
  return metadata?.[RAG_CONNECTOR_KEY] === id && typeof sourceId === "string" ? sourceId : undefined;
}

/** Counts one sync per document: it may see one twice, in a listing and again among the changes made meanwhile. */
function countDocuments(managed: KnowledgeConnector) {
  const settled = new Map<string, KnowledgeChangeResult>();
  let pages = 0;
  const connector: KnowledgeConnector = {
    async listChanges(input) {
      const page = await managed.listChanges(input);
      pages += 1;
      return page;
    },
  };
  const count = (...outcomes: readonly KnowledgeChangeResult["outcome"][]) =>
    [...settled.values()].filter(({ outcome }) => outcomes.includes(outcome)).length;
  return {
    connector,
    onApplied(result: KnowledgeChangeResult): void {
      // The second time, an unchanged document only gets its grants written.
      const chunks = result.outcome === "granted" ? (settled.get(result.sourceId)?.chunks ?? 0) : result.chunks;
      settled.set(result.sourceId, { ...result, chunks });
    },
    pages: () => pages,
    any: () => settled.size > 0,
    files: () => count("indexed", "unchanged", "granted"),
    withheld: () => count("withheld"),
    chunks: () => [...settled.values()].reduce((total, { chunks }) => total + chunks, 0),
  };
}

function outcome({ exhausted, pages }: SyncKnowledgeResult, withheld: number): Pick<IndexSourceProgress, "state" | "code" | "message"> {
  if (!exhausted) {
    return { state: "partial", code: "more_pages", message: `stopped after ${pages} pages; the next sync continues from there` };
  }
  if (withheld > 0) return { state: "partial", code: "documents_withheld", message: `${withheld} withheld from every principal` };
  return { state: "indexed" };
}

/** This package's own messages name a config key or a status code. Anything else may echo a document or a request. */
function failureMessage(config: RagConnectorConfig, error: unknown): string {
  if (config.kind !== "service" && error instanceof RagError) return clipUtf8(error.message, MAX_MESSAGE_BYTES);
  return "the sync stopped; the next one continues from the last finished page";
}

/** One cursor per connector and scope, whatever its config: see {@link configDigest}. */
function checkpointOf({ id }: RagConnectorConfig, { scope }: ConnectorTarget) {
  return { namespace: "rag-sync", key: `${id}:${digest(scope)}`, tenantId: scope.tenantId };
}

/**
 * A digest of everything that decides what is indexed and who may read it, saved in the cursor: a changed glob or grant
 * starts a new listing, which reaches unchanged documents too. The token and the pacing keys are left out.
 */
function configDigest(config: RagConnectorConfig, { scope, embedder }: ConnectorTarget): string {
  const kept = Object.entries(config).filter(([key]) => !PACING_KEYS.has(key));
  return digest([kept.sort(([a], [b]) => (a < b ? -1 : 1)), scope, embedder.id]);
}

const PACING_KEYS: ReadonlySet<string> = new Set([
  "id",
  "intervalMs",
  "pageSize",
  "maxPages",
  "token",
  "email",
  "fullListEvery",
  "requestTimeoutMs",
]);

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

/**
 * Drops a cursor saved under another config before anything is applied under this one. Left in place until the first
 * page is done, it would be taken up again when the config is changed back after a failed sync, and the grants that
 * sync had written would stay.
 */
async function dropForeignCursor(
  checkpoints: SyncCheckpoints,
  checkpoint: ReturnType<typeof checkpointOf>,
  config: string,
  signal: AbortSignal,
): Promise<void> {
  const saved = await checkpoints.loadCheckpoint({ ...checkpoint, signal });
  const cursor = (saved?.value as { readonly cursor?: unknown } | null | undefined)?.cursor;
  if (!saved || typeof cursor !== "string" || cursorMatchesConfig(cursor, config)) return;
  await checkpoints.saveCheckpoint({
    ...checkpoint,
    version: saved.version + 1,
    expectedVersion: saved.version,
    category: "rag-sync",
    value: { v: 1 },
    signal,
  });
}

/** Cursors that live as long as the process, like the memory vector store they belong to. */
function createProcessCheckpoints(): SyncCheckpoints {
  const records = new Map<string, Awaited<ReturnType<SyncCheckpoints["saveCheckpoint"]>>>();
  return {
    loadCheckpoint: async ({ key }) => records.get(key) ?? null,
    async saveCheckpoint({ namespace, key, version, expectedVersion, value }) {
      const previous = records.get(key);
      if ((previous?.version ?? 0) !== expectedVersion) throw new RagValidationError("the sync cursor was changed by another sync");
      const now = new Date().toISOString();
      const record = { namespace, key, version, value, createdAt: previous?.createdAt ?? now, updatedAt: now };
      records.set(key, record);
      return record;
    },
  };
}

/** The reports as a command result. */
export function connectorReportsJson(reports: readonly ConnectorSyncReport[]): JsonObject {
  return {
    connectors: reports.map(({ id, progress: { state, code, message }, counts }) => ({
      id,
      state,
      ...counts,
      ...(code === undefined ? {} : { code }),
      ...(message === undefined ? {} : { message }),
    })),
  };
}
