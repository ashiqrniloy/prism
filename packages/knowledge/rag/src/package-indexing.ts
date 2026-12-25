/**
 * Wires index passes into the package: the scheduler, the per-source status, the connectors, the services a pass
 * consumes, the status notes it writes, and disposal.
 */
import { type PackageAPI, PackageLoadError } from "@arnilo/prism";
import type { WebFetchService } from "@arnilo/prism-tools/web";
import type { RagConfig, ResolvedRagConfig } from "./config.js";
import { type ConnectorSyncer, type ConnectorSyncReport, type ConnectorTarget, createConnectorSyncer } from "./connector-sync.js";
import { probeEmbedderDimensions } from "./embedder.js";
import { RagValidationError } from "./errors.js";
import {
  type BackgroundIndexOptions,
  createDueTimes,
  createIndexScheduler,
  type IndexPass,
  type IndexScheduler,
} from "./index-scheduler.js";
import { type IndexSourcesResult, indexSources } from "./index-sources.js";
import { createIndexStatusTracker, type IndexStatusTracker, indexErrorCode, sourceLabel, sourceStatusEntry } from "./index-status.js";
import type { IngestionStatusStore } from "./types.js";

/** Skip notes one index pass writes before it folds the rest into one summary note. */
const MAX_SKIP_NOTES = 16;
/** The configured `sources`, as one item a timed pass may re-read; a connector's item is `connector:<id>`. */
const SOURCES_ITEM = "sources";

export interface PackageIndexing {
  readonly scheduler: IndexScheduler;
  readonly status: IndexStatusTracker;
  /** True with `indexing: "background"`. */
  readonly background: boolean;
  /** Syncs one connector, or all of them, until nothing is left to read. */
  readonly syncConnectors: (id?: string) => Promise<readonly ConnectorSyncReport[]>;
}

export function createPackageIndexing(prism: PackageAPI<RagConfig>, config: ResolvedRagConfig, target: ConnectorTarget): PackageIndexing {
  const { sources, connectors } = config;
  const status = createIndexStatusTracker([...sources.map(sourceStatusEntry), ...connectors.map(({ id, kind }) => ({ id, kind }))]);
  /** Position of a connector's entry in the status: after every source. */
  const entryOf = new Map(connectors.map(({ id }, index) => [id, sources.length + index]));
  const syncer = createConnectorSyncer(prism, connectors, target, (id, progress) => {
    const index = entryOf.get(id);
    if (index !== undefined) status.update({ index, ...progress });
  });
  const background = config.indexing === "background";
  if (!background && (config.intervalMs !== undefined || connectors.some((connector) => connector.intervalMs !== undefined))) {
    prism.status.note("warn", 'rag: intervalMs is ignored without indexing: "background"');
  }
  const scheduler = createIndexScheduler({
    cached: prism.state.agent<Promise<IndexSourcesResult> | undefined>("rag.indexing", undefined),
    run: createPassRunner(createSourcesPass(prism, config, target, status), syncer, status, sources.length, entryOf),
    ...(background ? { background: backgroundOptions(prism, config, syncer) } : {}),
  });
  // Registered after the agent state, and disposers run in reverse: the pass stops before its state is reset.
  prism.onDispose(() => scheduler.dispose());

  const syncConnectors = async (id?: string): Promise<readonly ConnectorSyncReport[]> => {
    if (id !== undefined && !entryOf.has(id)) throw new RagValidationError(`no connector is configured as ${JSON.stringify(id)}`);
    const ids = new Set(id === undefined ? entryOf.keys() : [id]);
    return scheduler.update(new Set([...ids].map(connectorItem)), async (signal) => {
      const before = status.begin(new Set([...ids].flatMap((name) => entryOf.get(name) ?? [])));
      try {
        return await syncer.sync({ ids, toEnd: true, signal });
      } finally {
        status.restore(before);
      }
    });
  };
  return { scheduler, status, background, syncConnectors };
}

function backgroundOptions(prism: PackageAPI<RagConfig>, config: ResolvedRagConfig, syncer: ConnectorSyncer): BackgroundIndexOptions {
  const intervals = new Map<string, number>();
  if (config.intervalMs !== undefined && config.sources.length > 0) intervals.set(SOURCES_ITEM, config.intervalMs);
  for (const { id, intervalMs = config.intervalMs } of config.connectors) {
    if (intervalMs !== undefined && syncer.active.includes(id)) intervals.set(connectorItem(id), intervalMs);
  }
  return {
    isReady: () => setupFinished(prism),
    indexItem: SOURCES_ITEM,
    // The first pass stops at a connector's `maxPages` so retrieval does not wait for a whole corpus; the rest is read next,
    // and again later when that fails.
    next: createDueTimes(intervals, () => syncer.unfinished().map(({ id, delayMs }) => ({ item: connectorItem(id), delayMs }))),
    onFailure: (error) => prism.status.note("warn", `rag: background indexing failed (${indexErrorCode(error)}); see rag:status`),
  };
}

function connectorItem(id: string): string {
  return `connector:${id}`;
}

const NOTHING_INDEXED: IndexSourcesResult = Object.freeze({ indexed: 0, skipped: 0, skippedFiles: 0, files: 0, deleted: 0 });

type SourcesPass = (signal: AbortSignal, kind: IndexPass["kind"]) => Promise<IndexSourcesResult>;

/**
 * One pass: the sources that are due, then the connectors that are due, with their status. A failure of the sources
 * fails the pass only after the connectors ran: they share its times, so their revocations would never arrive.
 */
function createPassRunner(
  indexAll: SourcesPass,
  syncer: ConnectorSyncer,
  status: IndexStatusTracker,
  sourceCount: number,
  entryOf: ReadonlyMap<string, number>,
): (signal: AbortSignal, pass: IndexPass) => Promise<IndexSourcesResult> {
  return async (signal, pass) => {
    const due = pass.kind === "refresh" ? pass.due : undefined;
    const withSources = !due || due.has(SOURCES_ITEM);
    const ids = new Set([...entryOf.keys()].filter((id) => !due || due.has(connectorItem(id))));
    const entries = [...(withSources ? Array(sourceCount).keys() : []), ...[...ids].flatMap((id) => entryOf.get(id) ?? [])];
    const before = status.begin(new Set(entries));
    try {
      const indexed = withSources ? indexAll(signal, pass.kind) : Promise.resolve(NOTHING_INDEXED);
      const [sources] = await Promise.allSettled([indexed]);
      await syncer.sync({ ids, toEnd: pass.kind === "refresh", signal });
      if (sources.status === "rejected") throw sources.reason;
      status.end();
      // A failed index pass stays reported until a pass over the sources succeeds.
      if (!withSources) status.restore(before);
      return sources.value;
    } catch (error) {
      status.end({ error });
      throw error;
    }
  };
}

function createSourcesPass(
  prism: PackageAPI<RagConfig>,
  config: ResolvedRagConfig,
  { embedder, store, scope }: ConnectorTarget,
  status: IndexStatusTracker,
): SourcesPass {
  let warnedNoList = false;
  return async (signal, kind) => {
    if (config.sources.length > 0) await probeEmbedderDimensions(embedder, signal);
    // Resolved per run: a package that provides one of these may load after this one.
    const webFetch = prism.services.consume<WebFetchService>("web.fetch");
    const statusStore = prism.services.consume<IngestionStatusStore>("rag.status");
    if (typeof store.listByThread !== "function" && !warnedNoList) {
      warnedNoList = true;
      prism.status.note("warn", "rag: store cannot list sources; deleted files stay indexed until reindex");
    }
    // A folder of bad files must not flood the status notes: the first few name the file, one summary counts the rest.
    let notes = 0;
    try {
      return await indexSources({
        sources: config.sources,
        embedder,
        store,
        scope,
        concurrency: config.indexConcurrency,
        signal,
        ...(webFetch ? { webFetch } : {}),
        ...(statusStore ? { statusStore } : {}),
        onProgress: status.update,
        onSkip: (source, reason) => {
          // A timed re-run meets the same bad files every interval; `rag:status` still reports them.
          if (kind === "refresh") return;
          notes += 1;
          if (notes <= MAX_SKIP_NOTES) prism.status.note("warn", `rag source skipped: ${reason} (${sourceLabel(source)})`);
        },
      });
    } finally {
      if (notes > MAX_SKIP_NOTES) prism.status.note("warn", `rag: ${notes - MAX_SKIP_NOTES} more files skipped`);
    }
  };
}

/** Whether every package's `setup` has returned: reading the effective tools throws `state_not_ready` until then. */
function setupFinished(prism: PackageAPI<RagConfig>): boolean {
  try {
    prism.tools.list();
    return true;
  } catch (error) {
    if (error instanceof PackageLoadError && error.code === "state_not_ready") return false;
    throw error;
  }
}
