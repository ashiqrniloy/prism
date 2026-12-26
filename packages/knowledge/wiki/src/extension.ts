import { join, resolve } from "node:path";
import { definePackage, type JsonObject, type ModelClient, type PackageAPI, type PackageInstance } from "@arnilo/prism";
import { MemoryValidationError, type MemoryWorkerLimitOptions, resolveMemoryWorkerLimits } from "@arnilo/prism-memory-system/core";
import type { WebFetchService } from "@arnilo/prism-tools/web";
import manifest from "../../package.json" with { type: "json" };
import { createWikiConsolidateCommand } from "./commands/consolidate.js";
import { createWikiIngestCommand } from "./commands/ingest.js";
import { createWikiLintCommand } from "./commands/lint.js";
import { createWikiStatusCommand } from "./commands/status.js";
import { createCurator, reportJson } from "./consolidate/curator.js";
import type { WikiPassReport } from "./consolidate/pass.js";
import { WIKI_TRIGGERS, type WikiTrigger } from "./consolidate/triggers.js";
import { createWikiPointer, WIKI_CONTEXT_HOOK_ID, wikiTouchedFileTool } from "./context.js";
import { type LtmPort, MEMORY_LTM_SERVICE } from "./ontology/ltm.js";
import { createWikiOntology } from "./ontology/port.js";
import { DEFAULT_MAX_CLAIMS_RENDERED, resolveMaxClaimsRendered } from "./ontology/render.js";
import { createMarkdownWikiStore, createMemoryWikiStore } from "./store.js";
import { createWikiIngestTool } from "./tools/ingest.js";
import { createWikiReadTool, createWikiSearchTool, DEFAULT_MAX_WIKI_READ_IDS, DEFAULT_MAX_WIKI_SEARCH_HITS } from "./tools/knowledge.js";
import type { WikiExtensionOptions, WikiIngestFetch, WikiIngestUrlHookInput } from "./types.js";

const DEFAULT_MAX_SUBJECTS_PER_PASS = 8;
const DEFAULT_MAX_CLAIMS_PER_CONCEPT = 40;

/** The `web.fetch` service the wiki consumes for `url` ingest. The wiki never fetches on its own. */
const WEB_FETCH_SERVICE = "web.fetch";

/** Concept-pass tuning. `model` is a model ref, never a secret. */
export interface WikiConsolidateConfig {
  /** Model for the concept pass. Defaults to the agent's configured model. */
  readonly model?: string;
  /** A bound subject with this many unconsolidated notes, or this many unbound notes sharing a keyword, is due. Default 5. */
  readonly minNotes?: number;
  /** Notes read and used together in this many answering turns are due (read-time consolidation). Default 2. */
  readonly minCoReads?: number;
  /** Which policies start a pass. Default all three. `repair` cannot be removed. */
  readonly triggers?: readonly WikiTrigger[];
  /** Check for due work at most once per this many completed turns. Default 5. */
  readonly minIntervalTurns?: number;
  /** Subjects consolidated per pass. Default 8. */
  readonly maxSubjectsPerPass?: number;
  /** Claims a concept may hold after an edit. Default 40. */
  readonly maxClaimsPerConcept?: number;
  /** Output token cap for one concept call. */
  readonly maxOutputTokens?: number;
  /** The memory worker-loop limits (`@arnilo/prism-memory-system/core`), same shape and hard caps. */
  readonly workerLimits?: MemoryWorkerLimitOptions;
}

/** Source-ingest caps. Defaults 32 MiB input, 2 MiB extract; the host's value is the cap. */
export interface WikiIngestConfig {
  readonly maxInputBytes?: number;
  readonly maxExtractBytes?: number;
}

/** `wiki.search` tuning. */
export interface WikiSearchConfig {
  /** Claims one concept hit shows, chosen by term overlap with the query. Default 8. */
  readonly maxClaimsRendered?: number;
  /** Ceiling on the model's `wiki.search` `limit`. Default 8. */
  readonly maxSearchHits?: number;
  /** Ceiling on the ids one `wiki.read` takes. Default 8. */
  readonly maxReadIds?: number;
}

/** JSON config for `@arnilo/prism-knowledge/wiki`; `setup` applies the defaults below. */
export interface WikiConfig {
  /** Where the wiki keeps its store and stages sources. Default `<workspaceRoot>/.prism/wiki`. */
  readonly root?: string;
  /** `markdown` (default) under `root`, or `memory` for a wiki that lives one process. */
  readonly store?: "markdown" | "memory";
  readonly consolidate?: WikiConsolidateConfig;
  readonly ingest?: WikiIngestConfig;
  readonly search?: WikiSearchConfig;
  /** Matched tokens of one subject name that bind evidence to that subject. Default 2. */
  readonly bindThreshold?: number;
  /** Add the passive concept pointer to `context.build`. Default true. */
  readonly pointer?: boolean;
  /** Workspace root for `path` ingest sources. Defaults to the process working directory. */
  readonly workspaceRoot?: string;
}

/** {@link WikiConfig} with every default applied, so `setup` reads one shape. */
interface ResolvedWikiConfig {
  readonly consolidate: {
    readonly model?: string;
    readonly minNotes: number;
    readonly minCoReads: number;
    readonly triggers?: readonly WikiTrigger[];
    readonly minIntervalTurns: number;
    readonly maxSubjectsPerPass: number;
    readonly maxClaimsPerConcept: number;
    readonly maxOutputTokens?: number;
    readonly workerLimits?: MemoryWorkerLimitOptions;
  };
  readonly ingest: WikiIngestConfig;
  readonly workspaceRoot: string;
  readonly root: string;
  readonly store: "markdown" | "memory";
  readonly maxClaimsRendered: number;
  readonly toolCeilings: { readonly maxSearchHits?: number; readonly maxReadIds?: number };
  readonly bindThreshold?: number;
  readonly pointer: boolean;
}

function resolveWikiConfig(config: WikiConfig | undefined, workspaceRoot: string): ResolvedWikiConfig {
  const consolidate = config?.consolidate;
  return {
    consolidate: {
      ...(consolidate?.model === undefined ? {} : { model: consolidate.model }),
      minNotes: consolidate?.minNotes ?? 5,
      minCoReads: consolidate?.minCoReads ?? 2,
      ...(consolidate?.triggers === undefined ? {} : { triggers: consolidate.triggers }),
      minIntervalTurns: consolidate?.minIntervalTurns ?? 5,
      maxSubjectsPerPass: consolidate?.maxSubjectsPerPass ?? DEFAULT_MAX_SUBJECTS_PER_PASS,
      maxClaimsPerConcept: consolidate?.maxClaimsPerConcept ?? DEFAULT_MAX_CLAIMS_PER_CONCEPT,
      ...(consolidate?.maxOutputTokens === undefined ? {} : { maxOutputTokens: consolidate.maxOutputTokens }),
      ...(consolidate?.workerLimits === undefined ? {} : { workerLimits: consolidate.workerLimits }),
    },
    ingest: config?.ingest ?? {},
    workspaceRoot: config?.workspaceRoot ?? workspaceRoot,
    root: resolve(config?.root ?? join(config?.workspaceRoot ?? workspaceRoot, ".prism", "wiki")),
    store: config?.store ?? "markdown",
    maxClaimsRendered: resolveMaxClaimsRendered(config?.search?.maxClaimsRendered),
    toolCeilings: {
      ...(config?.search?.maxSearchHits === undefined ? {} : { maxSearchHits: config.search.maxSearchHits }),
      ...(config?.search?.maxReadIds === undefined ? {} : { maxReadIds: config.search.maxReadIds }),
    },
    ...(config?.bindThreshold === undefined ? {} : { bindThreshold: config.bindThreshold }),
    pointer: config?.pointer ?? true,
  };
}

/**
 * Maps the `web.fetch` service onto the wiki's fetch seam.
 *
 * The service is resolved per call: a package that provides `web.fetch` may load after this one, so a
 * setup-time lookup would miss it. A missing service fails the `url` ingest closed with a named error.
 */
function createWebFetchHook(prism: PackageAPI<WikiConfig>): (input: WikiIngestUrlHookInput) => Promise<WikiIngestFetch | null> {
  return async ({ url }) => {
    const service = prism.services.consume<WebFetchService>(WEB_FETCH_SERVICE);
    if (!service) {
      throw new MemoryValidationError(
        `ingest url requires the ${WEB_FETCH_SERVICE} service — no loaded package provides it, and the wiki package never fetches itself`,
      );
    }
    const document = await service.fetch(url);
    return { text: document.markdown, filename: filenameFromUrl(url) };
  };
}

/** URL extensions whose staged Markdown the wiki reads as text. */
const TEXT_EXTENSION = /\.(?:md|txt|html?|csv)$/i;

/**
 * Staged filename for a fetched URL: the last part of its path, or `source.md` without an extension. `web.fetch`
 * answers in Markdown whatever the page was, so any other extension (`report.pdf`, `data.json`) gets `.md` after it.
 */
function filenameFromUrl(url: string): string | undefined {
  try {
    const base = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "").slice(-120);
    if (!/\.[A-Za-z0-9]+$/.test(base)) return undefined;
    return TEXT_EXTENSION.test(base) ? base : `${base}.md`;
  } catch {
    return undefined;
  }
}

export const definition = definePackage<WikiConfig>({
  name: "@arnilo/prism-knowledge/wiki",
  version: manifest.version,
  description:
    "The wiki: concepts, claims and sources in their own store, consolidated from cited evidence; reads memory read-only when installed.",
  // No required service: the wiki runs on its own sources. Long-term memory, when installed, is read through the
  // read-only `memory.ltm` service, resolved per call so the order of the packages does not matter.
  requires: { api: 3 },
  capabilities: ["models", "background", "session-state"],
  config: {
    type: "object",
    additionalProperties: false,
    properties: {
      root: { type: "string", minLength: 1 },
      store: { type: "string", enum: ["markdown", "memory"], default: "markdown" },
      search: {
        type: "object",
        additionalProperties: false,
        properties: {
          maxClaimsRendered: { type: "integer", minimum: 1, default: DEFAULT_MAX_CLAIMS_RENDERED },
          maxSearchHits: { type: "integer", minimum: 1, default: DEFAULT_MAX_WIKI_SEARCH_HITS },
          maxReadIds: { type: "integer", minimum: 1, default: DEFAULT_MAX_WIKI_READ_IDS },
        },
      },
      bindThreshold: { type: "integer", minimum: 1 },
      pointer: { type: "boolean", default: true },
      consolidate: {
        type: "object",
        additionalProperties: false,
        properties: {
          model: { type: "string", minLength: 1 },
          minNotes: { type: "integer", minimum: 1, default: 5 },
          minCoReads: { type: "integer", minimum: 1, default: 2 },
          triggers: { type: "array", items: { type: "string", enum: [...WIKI_TRIGGERS] }, maxItems: WIKI_TRIGGERS.length },
          minIntervalTurns: { type: "integer", minimum: 1, default: 5 },
          maxSubjectsPerPass: { type: "integer", minimum: 1, default: DEFAULT_MAX_SUBJECTS_PER_PASS },
          maxClaimsPerConcept: { type: "integer", minimum: 1, default: DEFAULT_MAX_CLAIMS_PER_CONCEPT },
          maxOutputTokens: { type: "integer", minimum: 256 },
          workerLimits: {
            type: "object",
            additionalProperties: false,
            properties: Object.fromEntries(
              [
                "maxTurns",
                "maxToolCallsPerTurn",
                "maxToolCalls",
                "maxArgumentBytes",
                "maxResultBytes",
                "maxMessageBytes",
                "maxTaskStateBytes",
                "maxErrorBytes",
              ].map((name) => [name, { type: "integer", minimum: 1 }]),
            ),
          },
        },
      },
      ingest: {
        type: "object",
        additionalProperties: false,
        properties: {
          maxInputBytes: { type: "integer", minimum: 1 },
          maxExtractBytes: { type: "integer", minimum: 1 },
        },
      },
      workspaceRoot: { type: "string" },
    },
  },
  setup(prism) {
    const config = resolveWikiConfig(prism.config, process.cwd());
    // The wiki's own store. Long-term memory is resolved per call: it may be listed after this package, or absent.
    const store =
      config.store === "memory"
        ? createMemoryWikiStore()
        : createMarkdownWikiStore({ root: config.root, warn: (message) => prism.status.note("warn", message) });
    const ontology = createWikiOntology({
      store,
      ltm: () => prism.services.consume<LtmPort>(MEMORY_LTM_SERVICE),
      ...(config.store === "markdown" ? { sourceRoot: config.root } : {}),
      ...(config.bindThreshold === undefined ? {} : { bindThreshold: config.bindThreshold }),
    });
    const port = () => ontology;

    const bound: WikiExtensionOptions = {
      workspaceRoot: config.workspaceRoot,
      ...config.ingest,
      port,
      fetchUrl: createWebFetchHook(prism),
    };
    const limits = resolveMemoryWorkerLimits(config.consolidate.workerLimits);
    const last = prism.state.session<JsonObject>("wiki.last", {});
    const curator = createCurator({
      port,
      client: () => withOutputBudget(prism, config.consolidate.model, config.consolidate.maxOutputTokens),
      config: {
        minNotes: config.consolidate.minNotes,
        minCoReads: config.consolidate.minCoReads,
        maxSubjectsPerPass: config.consolidate.maxSubjectsPerPass,
        maxClaimsPerConcept: config.consolidate.maxClaimsPerConcept,
        minIntervalTurns: config.consolidate.minIntervalTurns,
        ...(config.consolidate.triggers === undefined ? {} : { triggers: config.consolidate.triggers }),
        limits,
      },
      onError: (error) => prism.status.note("warn", `wiki: concept pass failed: ${error instanceof Error ? error.name : "error"}`),
      async onPass(report, session) {
        if (report.rejected.trust > 0)
          prism.status.note("warn", `wiki: ${report.rejected.trust} concept edit(s) refused by the trust scan`);
        prism.events.emit("wiki.consolidated", reportJson(report));
        if (session !== undefined) await last.set(session, reportJson(report));
      },
    });
    prism.tools.register(createWikiIngestTool(bound));
    const toolOptions = { port, maxClaimsRendered: config.maxClaimsRendered, ...config.toolCeilings };
    prism.tools.register(createWikiSearchTool(toolOptions));
    prism.tools.register(createWikiReadTool(toolOptions));
    prism.commands.register(
      createWikiStatusCommand(port, (session) => {
        const live = curator.last();
        if (live !== undefined || session === undefined) return live;
        // A restored session: the last pass its branch recorded. Display only, so an unreadable value is no value.
        try {
          const saved = last.get(session);
          return typeof saved.at === "string" && typeof saved.modelCalls === "number" ? (saved as unknown as WikiPassReport) : undefined;
        } catch {
          return undefined;
        }
      }),
    );
    prism.commands.register(createWikiConsolidateCommand(curator));
    prism.commands.register(
      createWikiLintCommand(port, { maxClaimsPerConcept: config.consolidate.maxClaimsPerConcept, passStarts: curator.passStarts }),
    );
    prism.commands.register(createWikiIngestCommand(bound));
    // Checked when a session opens and every `minIntervalTurns` turns, in the background; a quiet check makes no model call.
    prism.hooks.on("session.opened", (_event, context) => {
      if (context.session) curator.opened(context.session);
    });
    prism.hooks.on("turn.completed", (_event, context) => {
      if (context.session) curator.turn(context.session);
    });
    const toolKind = (tool: string): string | undefined => {
      try {
        return prism.tools.list().find((candidate) => candidate.name === tool)?.kind;
      } catch {
        return undefined;
      }
    };
    const pointer = createWikiPointer({
      port,
      root: resolve(config.workspaceRoot),
      isFileTool: (tool) => wikiTouchedFileTool(tool, toolKind(tool)),
    });
    prism.hooks.on("session.closed", (_event, context) => {
      curator.closed(context.sessionId);
      pointer.forget(context.sessionId);
    });
    if (config.pointer) {
      prism.hooks.on("context.build", (draft, context) => pointer.build(draft, context), { id: WIKI_CONTEXT_HOOK_ID, priority: -1_200 });
      prism.hooks.on("tool.started", (event, context) => {
        pointer.touched(context.sessionId, { name: event.call.name, arguments: event.call.arguments as Record<string, unknown> });
      });
    }
    if (prism.services.consume<WebFetchService>(WEB_FETCH_SERVICE) === undefined) {
      prism.status.note("warn", `wiki: no ${WEB_FETCH_SERVICE} service; wiki_ingest url inputs fail closed until one is provided`);
    }
  },
});

/**
 * The curator's model, with `parameters.maxTokens` when the host set an output budget, capped by the model's own
 * limit (the rule memory's extractor and compaction use). No budget means the host's client, untouched.
 */
function withOutputBudget(prism: PackageAPI<WikiConfig>, ref: string | undefined, maxTokens: number | undefined): ModelClient {
  const base = prism.models.client(ref);
  if (maxTokens === undefined) return base;
  const declared = base.model.limits?.maxOutputTokens;
  const cap = Number.isSafeInteger(declared) && (declared as number) > 0 ? Math.min(maxTokens, declared as number) : maxTokens;
  return prism.models.client({ ...base.model, parameters: { ...base.model.parameters, maxTokens: cap } });
}

/** The package with config baked in, for `packages: [wiki({ root: "./wiki", consolidate: { model } })]`. */
export function wiki(config?: WikiConfig): PackageInstance {
  return definition(config);
}
