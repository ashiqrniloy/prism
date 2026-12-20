/**
 * `@arnilo/prism-knowledge/rag` — retrieval over indexed sources as a package (plan 158 Task 3).
 *
 * The package owns the 0.12 RAG library (chunking, retrieval, fusion, reranking, connectors, sync) and
 * adds the package surface the roadmap §2.9 row asks for: one `rag_search` tool (`effects: ["read"]`),
 * an opt-in `context.build` block, and the `embeddings` service other packages consume.
 *
 * Cost: off by default. With `context` unset, a turn makes no embedding call — retrieval happens only
 * when the model calls `rag_search`. With `context: true`, one retrieval (one query embedding, plus an
 * optional rerank request) runs per turn. Indexing runs once, lazily, on the first `rag_search` or
 * `context.build` call, never during `createAgent`. A re-index reads every file but embeds only changed ones, runs
 * `indexConcurrency` (default 4) documents at once, and deletes the files that are gone.
 *
 * ```ts
 * import memoryRag from "@arnilo/prism-knowledge/rag";
 * import { createAgent } from "@arnilo/prism";
 *
 * const agent = await createAgent({
 *   model: "openai/gpt-5",
 *   packages: [memoryRag({ sources: [{ path: "./docs", glob: "**\/*.md" }], embeddings: { model: "openai/text-embedding-3-small" } })],
 * });
 * ```
 */

import {
  definePackage,
  type JsonObject,
  type ModelRef,
  type PackageAPI,
  type PackageCommand,
  type PackageInstance,
  type Secret,
  type SessionContext,
} from "@arnilo/prism";
import {
  assertAccessConstraint,
  createMemoryVectorStore,
  type Embedder,
  type RagAccessConstraint,
  type VectorStore,
} from "@arnilo/prism-memory-system/core";
import type { WebFetchService } from "@arnilo/prism-tools/web";
import manifest from "../../package.json" with { type: "json" };

import {
  type RagConfig,
  type RagEmbeddingsServiceConfig,
  type RagRerankerConfig,
  type ResolvedRagConfig,
  ragConfigSchema,
  resolveRagConfig,
} from "./config.js";
import { registerRagContext } from "./context.js";
import { createProviderEmbedder, probeEmbedderDimensions } from "./embedder.js";
import { RagValidationError } from "./errors.js";
import { type IndexSourcesResult, indexSources } from "./index-sources.js";
import { type RerankerConfig, resolveReranker } from "./reranker-config.js";
import { retrieveContext } from "./retrieve.js";
import { createRagSearchTool } from "./tool.js";
import type { RagScope, Reranker, TransactionalVectorStore } from "./types.js";

export {
  DEFAULT_RAG_EMBED_BATCH,
  DEFAULT_RAG_GLOB,
  DEFAULT_RAG_INDEX_CONCURRENCY,
  DEFAULT_RAG_SCOPE,
  type RagConfig,
  type RagEmbeddingsConfig,
  type RagEmbeddingsServiceConfig,
  type RagPostgresStoreConfig,
  type RagRerankerConfig,
  type RagScopeConfig,
  type RagSourceConfig,
  type RagTenantSource,
  type ResolvedRagConfig,
  ragConfigSchema,
  resolveRagConfig,
} from "./config.js";
export { createProviderEmbedder, type ProviderEmbedderOptions, probeEmbedderDimensions } from "./embedder.js";
// The moved 0.12 library surface keeps its names, now behind one entry point.
export * from "./exports.js";
export {
  DEFAULT_MAX_SOURCE_FILES,
  globToRegExp,
  type IndexSourcesOptions,
  type IndexSourcesResult,
  indexSources,
  RAG_INDEX_SOURCE_KEY,
  resolveSourceFiles,
  type SourceFile,
} from "./index-sources.js";
export { createRagSearchTool, type RagSearchDenied, type RagSearchToolOptions } from "./tool.js";

/** Code-only host options passed to {@link memoryRag} beside JSON config. */
export interface RagPackageOptions {
  /**
   * Host-provided ACL constraint evaluated before every `rag_search` and `context.build` retrieval.
   * Requires a vector store declaring `authorization: "acl"` and `checkSourceAccess`; fails closed
   * (no results) when it returns `undefined`, throws, is invalid, or mismatches the effective tenant.
   */
  readonly authorizationFor?: (session: SessionContext) => RagAccessConstraint | undefined | Promise<RagAccessConstraint | undefined>;
  /**
   * Code-only vector store instance (for example, a store shared with `syncKnowledge` or a custom
   * host store). Overrides `config.store` when provided.
   */
  readonly store?: TransactionalVectorStore;
}

const RAG_TOOL_NAME = "rag_search";
const RAG_CONTEXT_HOOK_ID = "memory-rag:context.build";
const NO_SCOPE_MESSAGE = "no knowledge scope for this session";
const ACCESS_DENIED_MESSAGE = "Knowledge access denied for this session.";
/** Skip notes one index pass writes before it folds the rest into one summary note. */
const MAX_SKIP_NOTES = 16;

type RetrievalTarget =
  | { readonly ok: true; readonly scope: RagScope; readonly authorization?: RagAccessConstraint }
  | { readonly ok: false; readonly reason: "no_scope" | "access_denied" };

function supportsAcl(store: VectorStore): boolean {
  return store.authorization === "acl" && typeof store.checkSourceAccess === "function";
}

function definitionFor(options: RagPackageOptions) {
  return definePackage<RagConfig>({
    name: "@arnilo/prism-knowledge/rag",
    version: manifest.version,
    description: "Retrieval over indexed sources: a rag_search tool, an opt-in context block, and the embeddings service.",
    requires: { api: 2 },
    capabilities: ["models", "credentials"],
    config: ragConfigSchema,
    setup: async (prism) => {
      const config = resolveRagConfig(prism.config);

      if (options.authorizationFor !== undefined && options.store !== undefined && !supportsAcl(options.store)) {
        throw new RagValidationError('rag: authorizationFor requires a vector store declaring authorization: "acl" and checkSourceAccess');
      }

      const embedder = await resolveEmbedder(prism, config);
      if (!embedder) return;

      const store = options.store ?? (await resolveStore(prism, config));
      if (!store) return;

      if (options.authorizationFor !== undefined && !supportsAcl(store)) {
        throw new RagValidationError('rag: authorizationFor requires a vector store declaring authorization: "acl" and checkSourceAccess');
      }

      const reranker = await resolveRerankerConfig(prism, config.reranker);
      const indexScope: RagScope = {
        tenantId: config.scope.tenantId,
        resourceId: config.scope.resourceId,
        corpusId: config.scope.corpusId,
      };

      const resolveRetrievalTarget = async (session: SessionContext | undefined, signal?: AbortSignal): Promise<RetrievalTarget> => {
        let scope: RagScope;
        if (config.scope.tenantFrom === "session") {
          const tenantId = session?.ownership?.tenantId;
          if (typeof tenantId !== "string" || !tenantId.trim()) return { ok: false, reason: "no_scope" };
          scope = {
            tenantId,
            resourceId: config.scope.resourceId,
            corpusId: config.scope.corpusId,
          };
        } else {
          scope = indexScope;
        }

        if (options.authorizationFor === undefined) return { ok: true, scope };
        if (!session) return { ok: false, reason: "access_denied" };

        let raw: RagAccessConstraint | undefined;
        try {
          raw = await options.authorizationFor(session);
        } catch (error) {
          if (signal?.aborted) throw error;
          return { ok: false, reason: "access_denied" };
        }
        if (!raw) return { ok: false, reason: "access_denied" };

        let authorization: RagAccessConstraint;
        try {
          authorization = assertAccessConstraint(raw);
        } catch {
          return { ok: false, reason: "access_denied" };
        }
        if (authorization.tenantId !== scope.tenantId) return { ok: false, reason: "access_denied" };
        return { ok: true, scope, authorization };
      };

      // --- lazy indexing: one promise per agent, created on the first use, never in `createAgent`. The package owns
      // the run: no caller's signal reaches it, so one caller's abort ends only that caller's wait.
      const indexing = prism.state.agent<Promise<IndexSourcesResult> | undefined>("rag.indexing", undefined);
      let warnedNoList = false;
      const runIndex = async (): Promise<IndexSourcesResult> => {
        await probeEmbedderDimensions(embedder);
        // Resolved per run: a package that provides `web.fetch` may load after this one.
        const webFetch = prism.services.consume<WebFetchService>("web.fetch");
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
            scope: indexScope,
            concurrency: config.indexConcurrency,
            ...(webFetch ? { webFetch } : {}),
            onSkip: (source, reason) => {
              notes += 1;
              if (notes <= MAX_SKIP_NOTES)
                prism.status.note("warn", `rag source skipped: ${reason} (${source.url ?? source.path ?? "unnamed"})`);
            },
          });
        } finally {
          if (notes > MAX_SKIP_NOTES) prism.status.note("warn", `rag: ${notes - MAX_SKIP_NOTES} more files skipped`);
        }
      };
      /** Caches `run` as the agent's index; a failed run is dropped so the next call retries. */
      const cacheIndex = (run: Promise<IndexSourcesResult>): Promise<IndexSourcesResult> => {
        const cached: Promise<IndexSourcesResult> = run.catch((error: unknown) => {
          if (indexing.get() === cached) indexing.set(undefined);
          throw error;
        });
        indexing.set(cached);
        return cached;
      };
      const ensureIndexed = (signal?: AbortSignal): Promise<IndexSourcesResult> =>
        raceSignal(indexing.get() ?? cacheIndex(runIndex()), signal);
      /** `rag:reindex`: waits for a running index, then becomes the cached index, so two runs never overlap. */
      const reindex = (): Promise<IndexSourcesResult> => {
        const running = indexing.get();
        return cacheIndex(running ? running.then(runIndex, runIndex) : runIndex());
      };

      // --- the embeddings service: other packages (fabric) consume it instead of configuring a model.
      if (!isServiceConfig(config.embeddings)) prism.services.provide("embeddings", embedder);

      // --- tool: read-only retrieval, always visible; one embedding call per call.
      prism.tools.register(
        createRagSearchTool({
          name: RAG_TOOL_NAME,
          retrieve: async (query, signal, context) => {
            const target = await resolveRetrievalTarget(context?.session, signal);
            if (!target.ok) {
              return {
                denied: true,
                reason: target.reason,
                message: target.reason === "no_scope" ? NO_SCOPE_MESSAGE : ACCESS_DENIED_MESSAGE,
              };
            }
            await ensureIndexed(signal);
            return retrieveContext(query, {
              embedder,
              store,
              scope: target.scope,
              ...(target.authorization ? { authorization: target.authorization } : {}),
              ...(config.topK === undefined ? {} : { topK: config.topK }),
              ...(reranker ? { reranker } : {}),
              ...(signal ? { signal } : {}),
            });
          },
        }),
      );

      // --- context: opt-in, one retrieval per turn, only the provider view changes.
      if (config.context) {
        registerRagContext(prism.hooks, {
          name: RAG_CONTEXT_HOOK_ID,
          title: "Retrieved context",
          embedder,
          store,
          scope: indexScope,
          resolve: async (context) => {
            const target = await resolveRetrievalTarget(context.session, context.signal);
            if (!target.ok) return undefined;
            return {
              scope: target.scope,
              ...(target.authorization ? { authorization: target.authorization } : {}),
            };
          },
          ...(config.topK === undefined ? {} : { topK: config.topK }),
          ...(reranker ? { reranker } : {}),
          prepare: (signal) => ensureIndexed(signal).then(() => {}),
        });
      }

      // --- command: force a re-index; the new run replaces the cached promise once a running one settles.
      prism.commands.register(createReindexCommand(reindex));
    },
  });
}

const definition = definitionFor({});

/** The package definition. Pass config through `packageConfig` or use {@link memoryRag}. */
export default definition;

/** The package with config and optional code-only host callbacks baked in, for `packages: [memoryRag({ ... }, { ... })]`. */
export function memoryRag(config: RagConfig, options?: RagPackageOptions): PackageInstance {
  const target = options?.authorizationFor === undefined && options?.store === undefined ? definition : definitionFor(options);
  return target(config);
}

function isServiceConfig(value: RagConfig["embeddings"]): value is RagEmbeddingsServiceConfig {
  return value !== undefined && "service" in value && typeof (value as RagEmbeddingsServiceConfig).service === "string";
}

/**
 * The configured `Embedder`: another package's service, or memory's `Embedder` over the model's kernel
 * embeddings adapter. A missing model or an unsupported one writes a `warn` note and registers nothing.
 */
async function resolveEmbedder(prism: PackageAPI<RagConfig>, config: ResolvedRagConfig): Promise<Embedder | undefined> {
  const embeddings = config.embeddings;
  if (isServiceConfig(embeddings)) {
    const consumed = prism.services.consume<Embedder>(embeddings.service);
    if (!consumed) {
      prism.status.note("warn", `rag: no package provides the ${JSON.stringify(embeddings.service)} embeddings service`);
      return undefined;
    }
    return consumed;
  }
  if (!embeddings || embeddings.model === undefined) {
    prism.status.note("warn", "rag: no embeddings configured; rag_search and the RAG context block stay unregistered");
    return undefined;
  }
  let provider: ReturnType<typeof prism.models.embeddings>;
  try {
    provider = prism.models.embeddings(embeddings.model);
  } catch (error) {
    prism.status.note("warn", `rag: ${error instanceof Error ? error.message : "the configured model cannot embed"}`);
    return undefined;
  }
  return createProviderEmbedder({
    provider,
    model: modelIdOf(embeddings.model),
    ...(embeddings.dimensions === undefined ? {} : { dimensions: embeddings.dimensions }),
    ...(embeddings.batchSize === undefined ? {} : { batchSize: embeddings.batchSize }),
  });
}

/** The configured vector store. Postgres resolves the connection ref and loads `pg` only when configured. */
async function resolveStore(prism: PackageAPI<RagConfig>, config: ResolvedRagConfig): Promise<TransactionalVectorStore | undefined> {
  if (config.store === "memory") return createMemoryVectorStore();
  const postgres = config.store.postgres;
  if (!postgres?.connection) {
    prism.status.note("warn", "rag: store.postgres needs a connection ref; no store registered");
    return undefined;
  }
  const secret: Secret | undefined = await prism.credentials.resolve(postgres.connection);
  if (!secret) {
    prism.status.note("warn", `rag: connection ref ${JSON.stringify(postgres.connection)} did not resolve`);
    return undefined;
  }
  const { createPostgresVectorStore } = await import("@arnilo/prism-memory-system/core/postgres");
  return createPostgresVectorStore({
    connectionString: secret.value,
    ...(postgres.schema === undefined ? {} : { schema: postgres.schema }),
    ...(postgres.table === undefined ? {} : { table: postgres.table }),
  });
}

/** Resolve ref-only secrets to values, then hand the library's declarative config to `resolveReranker`. */
async function resolveRerankerConfig(prism: PackageAPI<RagConfig>, config: RagRerankerConfig | undefined): Promise<Reranker | undefined> {
  if (!config || config.kind === "none") return undefined;
  if (config.kind === "fake" || config.kind === "local") return resolveReranker(config as RerankerConfig);
  let apiKey: string | undefined;
  if (config.apiKey !== undefined) {
    const secret = await prism.credentials.resolve(config.apiKey);
    if (!secret) {
      prism.status.note("warn", `rag: reranker apiKey ref ${JSON.stringify(config.apiKey)} did not resolve; reranking stays off`);
      return undefined;
    }
    apiKey = secret.value;
  }
  const shared = {
    baseUrl: config.baseUrl,
    ...(config.model === undefined ? {} : { model: config.model }),
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
    ...(config.allowLoopback === undefined ? {} : { allowLoopback: config.allowLoopback }),
    ...(config.maxResponseBytes === undefined ? {} : { maxResponseBytes: config.maxResponseBytes }),
  };
  try {
    return resolveReranker({ kind: config.kind, ...shared } as RerankerConfig);
  } catch (error) {
    prism.status.note("warn", `rag: reranker config rejected: ${error instanceof Error ? error.message : "invalid"}`);
    return undefined;
  }
}

function modelIdOf(ref: ModelRef): string {
  if (typeof ref === "string") {
    const slash = ref.indexOf("/");
    return slash === -1 ? ref : ref.slice(slash + 1);
  }
  return ref.model;
}

/** `promise`, or a rejection with `signal.reason` as soon as `signal` aborts; the promise itself keeps running. */
function raceSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function createReindexCommand(run: () => Promise<IndexSourcesResult>): PackageCommand {
  return {
    name: "rag:reindex",
    description: "Re-read every configured RAG source and re-index it.",
    async run(): Promise<JsonObject> {
      const result = await run();
      return { indexed: result.indexed, files: result.files, skipped: result.skipped, deleted: result.deleted };
    },
  };
}
