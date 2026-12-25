/**
 * `@arnilo/prism-tools/web` — the first-party web search and fetch tools as a package.
 *
 * The default export registers `web_search`, `web_fetch`, and (through the named `createWebTools`
 * factory) `web_extract`, and with `fetch.crawl` also `web_crawl`, each declaring `effects: ["network"]`. The backend is selected by config:
 *
 * - `brave` / `exa`: a search key (ref-only) plus a fetch backend (`native` by default, or Firecrawl).
 * - `firecrawl`: fetch and extract only.
 * - `native`: keyless fetch only, on the kernel's DNS-pinned request with a host-side redirect loop.
 * - `obscura`: a host-installed binary; no key.
 *
 * A missing key ref or a missing Obscura binary registers nothing and writes a `warn` status note.
 * When a fetch backend is configured the package also provides the `web.fetch` service.
 *
 * `egress` is the host's policy for search results and every fetch. Each page a tool asks for leaves one audit entry, as a
 * `web.fetch` package event and in the result's `metadata.webEgress`.
 *
 * The 0.12 factory names (`createBraveSearch`, `createExaSearch`, `createFirecrawlFetch`,
 * `createFirecrawlExtractor`, `createWebTools`, `createObscuraWebTools`, `connectObscuraCdp`,
 * `createObscuraMcpTools`) stay exported for hosts that build tool lists by hand.
 *
 * ```ts
 * import toolsWeb from "@arnilo/prism-tools/web";
 * import { createAgent } from "@arnilo/prism";
 *
 * const agent = await createAgent({
 *   model,
 *   packages: [toolsWeb({ backend: "brave", apiKey: "env:BRAVE_API_KEY", fetch: { backend: "firecrawl", apiKey: "env:FIRECRAWL_API_KEY" } })],
 * });
 * ```
 */
import { fileURLToPath } from "node:url";
import {
  definePackage,
  type JsonObject,
  type JsonSchema,
  type JsonValue,
  type PackageAPI,
  type PackageInstance,
  type Secret,
  type ToolArgumentValidator,
  type ToolDefinition,
  validateJsonSchema,
} from "@arnilo/prism";
import { createEgressPolicy, type EgressPolicy, EgressPolicyError } from "@arnilo/prism/net";
import manifest from "../../package.json" with { type: "json" };

import { createBraveSearch } from "./brave.js";
import { createFetchCache, resolveFetchCache } from "./cache.js";
import { type ToolsWebConfig, toolsWebConfigSchema } from "./config.js";
import {
  createWebCrawl,
  DEFAULT_CRAWL_CONCURRENCY,
  DEFAULT_CRAWL_MAX_DEPTH,
  DEFAULT_CRAWL_MAX_PAGES,
  DEFAULT_CRAWL_TIMEOUT_MS,
} from "./crawl.js";
import { createEgressRecorder, WEB_FETCH_EVENT } from "./egress-audit.js";
import { createExaSearch } from "./exa.js";
import { createFirecrawlExtractor, createFirecrawlFetch } from "./firecrawl.js";
import { createKagiSearch } from "./kagi.js";
import { resolveWebLimits } from "./limits.js";
import { createPageConverter, type PageConverter, type PageLinkReader } from "./native/convert.js";
import { createNativeFetcher, createTextReader, type HopGate, type NativeFetchOptions, robotsLoader } from "./native/fetch.js";
import { createPdfReader, hasPdfPeer, type PdfReader } from "./native/pdf.js";
import { OBSCURA_GUARDED_VERSION, probeObscuraVersion } from "./obscura/cli.js";
import { resolveObscuraWebLimits } from "./obscura/limits.js";
import { resolveObscuraCommand } from "./obscura/process.js";
import { createObscuraPageFetcher, createObscuraWebTools } from "./obscura/web.js";
import { createPromptFetch, DEFAULT_PROMPT_INPUT_CHARS, DEFAULT_PROMPT_OUTPUT_TOKENS, withOutputBudget } from "./prompt-fetch.js";
import { agentToken, createRobotsStore, DEFAULT_MAX_CRAWL_DELAY_MS, DEFAULT_ROBOTS_TTL_SECONDS, type RobotsStore } from "./robots.js";
import { createSearxngSearch } from "./searxng.js";
import { type FetchBackend, packageFetchService } from "./service.js";
import { createTavilySearch } from "./tavily.js";
import { createWebTools } from "./tools.js";
import type {
  FetchCache,
  PromptFetch,
  WebCredentialSource,
  WebEgressRecorder,
  WebFetchAdapter,
  WebSearchAdapter,
  WebToolsOptions,
} from "./types.js";

// The moved 0.12 surface keeps its names, now behind one entry point.
export * from "./brave.js";
export * from "./cache.js";
export type {
  ToolsWebBackend,
  ToolsWebCacheConfig,
  ToolsWebConfig,
  ToolsWebCrawlConfig,
  ToolsWebFetchConfig,
  ToolsWebObscuraConfig,
  ToolsWebPromptConfig,
  ToolsWebSearxngConfig,
} from "./config.js";
export { toolsWebConfigSchema } from "./config.js";
export * from "./exa.js";
export * from "./firecrawl.js";
export * from "./kagi.js";
export * from "./limits.js";
export {
  type ConversionReason,
  createHtmlConverter,
  createNativeFetch,
  DEFAULT_MAX_REDIRECTS,
  type HtmlConversion,
  type HtmlConversionLimits,
  type HtmlConverter,
  type NativeFetchOptions,
  type NativeFetchRequest,
  type PdfReader,
  type PdfText,
} from "./native/fetch.js";
export * from "./normalize.js";
export * from "./obscura/index.js";
export * from "./prompt-fetch.js";
export * from "./searxng.js";
export * from "./tavily.js";
export * from "./tools.js";
export * from "./transport.js";
export * from "./types.js";

import { errorMessage } from "@arnilo/prism/util";
import type { ToolsWebBackend } from "./config.js";

const BACKENDS: readonly ToolsWebConfig["backend"][] = ["brave", "exa", "firecrawl", "native", "obscura", "searxng", "tavily", "kagi"];
/** Identifies the package on every native fetch; config `fetch.userAgent` replaces it. */
const DEFAULT_USER_AGENT = `Prism-Web-Fetch/${manifest.version} (+https://github.com/ashiqrniloy/prism)`;

/** One validator, no second implementation: the package validates extraction against the kernel's subset. */
const schemaValidator: ToolArgumentValidator = {
  validate: (schema, value) => validateJsonSchema(schema as JsonSchema, value),
};

/** Compiles the schema now, so an unsupported subset fails setup instead of the first extraction. */
function checkExtractSchema(schema: JsonObject): JsonObject {
  try {
    validateJsonSchema(schema as JsonSchema, {});
    return schema;
  } catch (error) {
    throw new Error(`prism-tools-web: extract.schema is not supported: ${errorMessage(error)}`);
  }
}

/** `web_extract` over the configured schema, or nothing when the config asks for no extraction. */
function extractAdapter(
  config: ToolsWebConfig["extract"],
  credentials: WebCredentialSource,
  limits: ReturnType<typeof resolveWebLimits>,
  egress: EgressPolicy | undefined,
) {
  if (config === undefined) return undefined;
  const schema = checkExtractSchema(config.schema);
  try {
    return createFirecrawlExtractor({
      credentials,
      limits,
      schema,
      validator: schemaValidator,
      ...(egress === undefined ? {} : { egress }),
    });
  } catch (error) {
    throw new Error(`prism-tools-web: extract.schema is not supported: ${errorMessage(error)}`);
  }
}

/** What the package's native fetches share; closed on dispose. */
interface NativeReaders {
  readonly converter: PageConverter;
  readonly pdfReader: PdfReader;
}

/** The keyless native backend of one agent: no credential source is involved. */
interface NativeBackend {
  /** The adapter behind `web_fetch` and `web.fetch`. Setup asks for it at most once. */
  adapter(): WebFetchAdapter;
  /** `adapter` was asked for, so native fetch is the backend in use. */
  used(): boolean;
  readonly options: NativeFetchOptions;
  readonly links: PageLinkReader;
  /** Present with `fetch.robots: "respect"` or `fetch.crawl`; both use this one store. */
  readonly robots: RobotsStore | undefined;
}

function nativeBackend(
  prism: PackageAPI<ToolsWebConfig>,
  limits: ReturnType<typeof resolveWebLimits>,
  readers: NativeReaders,
  egress: EgressPolicy | undefined,
): NativeBackend {
  const config = prism.config.fetch;
  const options: NativeFetchOptions = {
    // `fetch.userAgent` replaces the package's own name.
    userAgent: config?.userAgent ?? DEFAULT_USER_AGENT,
    limits,
    ...readers,
    ...(egress === undefined ? {} : { egress }),
    // Per fetch and per caller, so each tenant's credential comes from its own scope and a rotated one is picked up.
    proxyCredential: async (ref, caller) => (await prism.credentials.resolve(ref, caller))?.value,
  };
  const { links } = readers.converter;
  const respect = config?.robots === "respect";
  const robots = respect || config?.crawl !== undefined ? robotsStore(config, options) : undefined;
  let used = false;
  return {
    options,
    links,
    robots,
    used: () => used,
    adapter() {
      used = true;
      if (!hasPdfPeer()) prism.status.note("info", "native fetch cannot read PDF: install the optional peer pdf-parse to read it");
      // With `fetch.crawl` pages keep their links, so that a crawl can use one that `web_fetch` has cached.
      return createNativeFetcher(options, { ...(respect ? { robots } : {}), ...(config?.crawl === undefined ? {} : { links }) });
    },
  };
}

function robotsStore(config: ToolsWebConfig["fetch"], options: NativeFetchOptions): RobotsStore {
  const { egress, userAgent } = options;
  return createRobotsStore({
    load: robotsLoader(options),
    // Site owners see `Prism-Web-Fetch` in their logs; `Prism` is a second name for it. A host's own agent has only its own.
    agents: config?.userAgent === undefined ? [agentToken(userAgent), "Prism"] : [agentToken(userAgent)],
    ttlMs: (config?.robotsTtlSeconds ?? DEFAULT_ROBOTS_TTL_SECONDS) * 1_000,
    maxCrawlDelayMs: config?.maxCrawlDelayMs ?? DEFAULT_MAX_CRAWL_DELAY_MS,
    scope: (caller) => {
      const ownership = caller?.session?.ownership;
      return egress?.proxyFor(ownership) === undefined ? "" : `proxy:${ownership?.tenantId ?? ""}`;
    },
  });
}

/** `web_crawl` over the native backend, or a note when another backend fetches. */
function crawlTools(
  prism: PackageAPI<ToolsWebConfig>,
  native: NativeBackend,
  limits: ReturnType<typeof resolveWebLimits>,
  shared: { readonly egress?: EgressPolicy; readonly audit: WebEgressRecorder; readonly cache: FetchCache },
): readonly ToolDefinition[] {
  const { crawl, crawlTimeoutMs, maxCrawlDelayMs, robots: policy } = prism.config.fetch ?? {};
  const { robots, options, links } = native;
  if (!native.used()) {
    if (crawl !== undefined) prism.status.note("warn", "fetch.crawl needs the native fetch backend; web_crawl is not registered");
    if (policy === "respect")
      prism.status.note("warn", 'fetch.robots "respect" covers native page fetches only; this backend does not use it');
    return [];
  }
  if (crawl === undefined || robots === undefined) return [];
  const concurrency = crawl.concurrency ?? DEFAULT_CRAWL_CONCURRENCY;
  // Pages of one crawl wait for each other under `Crawl-delay`, and that wait must not use up the time of a page.
  const timeoutMs = crawlTimeoutMs ?? DEFAULT_CRAWL_TIMEOUT_MS;
  const patience = Math.min(concurrency * (maxCrawlDelayMs ?? DEFAULT_MAX_CRAWL_DELAY_MS), timeoutMs);
  const patient: NativeFetchOptions = { ...options, limits: { ...limits, timeoutMs: limits.timeoutMs + patience } };
  return [
    createWebCrawl({
      maxPages: crawl.maxPages ?? DEFAULT_CRAWL_MAX_PAGES,
      maxDepth: crawl.maxDepth ?? DEFAULT_CRAWL_MAX_DEPTH,
      concurrency,
      timeoutMs,
      open: (gate: HopGate) => createNativeFetcher(patient, { robots, gate, links }),
      openText: (gate: HopGate) => createTextReader(patient, { robots, gate }),
      robots,
      ...shared,
    }),
  ];
}

/** Without `cache` config the memo must hold what one crawl reads, or a later `web_fetch` of a page would not find it. */
function pageCache(config: ToolsWebConfig): ReturnType<typeof resolveFetchCache> {
  const resolved = resolveFetchCache(config.cache);
  if (config.cache !== undefined || config.fetch?.crawl === undefined) return resolved;
  return { ...resolved, maxEntries: resolved.maxEntries + (config.fetch.crawl.maxPages ?? DEFAULT_CRAWL_MAX_PAGES) };
}

/** `egress` compiled once for the package; a wrong value fails setup naming its field. */
function compileEgress(prism: PackageAPI<ToolsWebConfig>): EgressPolicy | undefined {
  const { egress, backend, fetch } = prism.config;
  if (egress === undefined) return undefined;
  let policy: EgressPolicy;
  try {
    policy = createEgressPolicy(egress);
  } catch (error) {
    if (error instanceof EgressPolicyError) throw new Error(`prism-tools-web: invalid egress config: ${error.message}`, { cause: error });
    throw error;
  }
  if (policy.hasProxies && backend !== "native") {
    const direct = fetch?.backend === "firecrawl" && !["firecrawl", "obscura"].includes(backend) ? `${backend} and firecrawl` : backend;
    prism.status.note("warn", `egress.proxies covers native page fetches only; ${direct} requests do not go through a configured proxy`);
  }
  return policy;
}

/** The host's `web_fetch` bounds as tool options; an unset one keeps the tool's default. */
function fetchBounds(config: ToolsWebConfig["fetch"]): Pick<WebToolsOptions, "maxFetchChars" | "maxBatchUrls" | "batchConcurrency"> {
  return {
    ...(config?.maxChars === undefined ? {} : { maxFetchChars: config.maxChars }),
    ...(config?.maxBatchUrls === undefined ? {} : { maxBatchUrls: config.maxBatchUrls }),
    ...(config?.batchConcurrency === undefined ? {} : { batchConcurrency: config.batchConcurrency }),
  };
}

/** One `web.fetch` event per audit entry of a settled call. Emitted synchronously: after the run ends the ledger takes no more. */
function registerAudit(prism: PackageAPI<ToolsWebConfig>): WebEgressRecorder {
  const audit = createEgressRecorder();
  prism.hooks.on(
    "tool.completed",
    (event, context) => {
      // Strings, numbers, booleans and string lists only; the interface has no index signature.
      for (const entry of audit.settle(event.sessionId, event.toolCallId ?? event.result.toolCallId))
        context.emit(WEB_FETCH_EVENT, entry as unknown as JsonValue);
    },
    { id: "egress-audit" },
  );
  prism.hooks.on("session.closed", (event) => audit.dropSession(event.sessionId), { id: "egress-audit" });
  return audit;
}

/** A credential source over a secret the package already resolved from its ref. */
function secretSource(secret: Secret): WebCredentialSource {
  return async () => secret.value;
}

/**
 * Resolves `apiKey` to a credential source. A missing ref (when `required`) or one that does not
 * resolve writes a `warn` note and returns `false`, so the backend registers nothing; an optional
 * key left unset returns `undefined`.
 */
async function resolveApiKey(
  prism: PackageAPI<ToolsWebConfig>,
  backend: ToolsWebBackend,
  required: boolean,
): Promise<WebCredentialSource | undefined | false> {
  const ref = prism.config.apiKey;
  if (typeof ref !== "string" || ref.length === 0) {
    if (!required) return undefined;
    prism.status.note("warn", `${backend}: apiKey ref is required`);
    return false;
  }
  const secret = await prism.credentials.resolve(ref);
  if (secret === undefined) {
    prism.status.note("warn", `${backend}: apiKey ref ${JSON.stringify(ref)} did not resolve`);
    return false;
  }
  return secretSource(secret);
}

const definition = definePackage<ToolsWebConfig>({
  name: "@arnilo/prism-tools/web",
  version: manifest.version,
  description: "Web search and fetch tools with declared network effects, ref-only keys, and a web.fetch service.",
  requires: { api: 3 },
  // `models` is declared statically (capabilities are not per-config); `models.client` is only called
  // when `fetch.prompt` is configured.
  capabilities: ["credentials", "models"],
  config: toolsWebConfigSchema,
  setup: async (prism) => {
    // Registered first: `requiresTools` hides the skill whenever this config leaves `web_fetch` unregistered.
    prism.skills.addDir(fileURLToPath(new URL("../skills", import.meta.url)));
    const backend = prism.config.backend;
    if (backend === undefined || !BACKENDS.includes(backend)) {
      throw new Error("prism-tools-web: config needs backend (one of brave, exa, firecrawl, native, obscura)");
    }

    let limits: ReturnType<typeof resolveWebLimits>;
    try {
      limits = resolveWebLimits(prism.config.limits);
    } catch (error) {
      throw new Error(`prism-tools-web: invalid limits config: ${errorMessage(error)}`);
    }
    // One set of HTML and PDF workers per agent (none start until the first page that needs one).
    const readers: NativeReaders = { converter: createPageConverter(limits), pdfReader: createPdfReader(limits) };
    prism.onDispose(async () => {
      await Promise.all([readers.converter.close(), readers.pdfReader.close()]);
    });

    const egress = compileEgress(prism);
    const audit = registerAudit(prism);
    const native = nativeBackend(prism, limits, readers, egress);

    // One cache for the whole package: `prism.state.agent` keeps it in process memory for the
    // agent's lifetime, and the session hook drops a closed session's pages.
    let cacheConfig: ReturnType<typeof resolveFetchCache>;
    try {
      cacheConfig = pageCache(prism.config);
    } catch (error) {
      throw new Error(`prism-tools-web: invalid cache config: ${errorMessage(error)}`);
    }
    const cache = prism.state.agent("fetchCache", createFetchCache(cacheConfig)).get();
    prism.hooks.on("session.closed", (event) => cache.dropSession(event.sessionId));

    // Opt-in question answering: the host picks the model, so a bad ref is a warning, not a failed load.
    let prompt: PromptFetch | undefined;
    const promptConfig = prism.config.fetch?.prompt;
    if (promptConfig !== undefined) {
      const maxInputChars = promptConfig.maxInputChars ?? DEFAULT_PROMPT_INPUT_CHARS;
      const maxOutputTokens = promptConfig.maxOutputTokens ?? DEFAULT_PROMPT_OUTPUT_TOKENS;
      try {
        const resolved = prism.models.client(promptConfig.model).model;
        prompt = createPromptFetch(prism.models.client(withOutputBudget(resolved, maxOutputTokens)), { maxInputChars });
      } catch (error) {
        prism.status.note("warn", `fetch.prompt: model could not be resolved (${errorMessage(error)}); web_fetch has no prompt argument`);
      }
    }

    const tools: ToolDefinition[] = [];
    let service: FetchBackend | undefined;
    const toolOptions = {
      ...(egress === undefined ? {} : { egress }),
      audit,
      cache,
      ...(prompt === undefined ? {} : { prompt }),
      ...fetchBounds(prism.config.fetch),
    };

    /** Every search backend shares one fetch/extract wiring; only the search adapter differs. */
    const registerSearch = async (name: ToolsWebBackend, search: WebSearchAdapter): Promise<void> => {
      const fetchBackend = prism.config.fetch?.backend ?? "native";
      let fetchAdapter: WebFetchAdapter | undefined;
      let extract: ReturnType<typeof createFirecrawlExtractor> | undefined;
      if (fetchBackend === "native") {
        fetchAdapter = native.adapter();
        // Extraction is a Firecrawl endpoint: without its key the rest of the package still works.
        if (prism.config.extract !== undefined)
          prism.status.note("warn", `${name}: extract needs fetch backend firecrawl with an apiKey ref; skipping web_extract`);
      } else if (fetchBackend === "firecrawl") {
        const fetchRef = prism.config.fetch?.apiKey;
        const fetchSecret = typeof fetchRef === "string" && fetchRef.length > 0 ? await prism.credentials.resolve(fetchRef) : undefined;
        if (fetchSecret === undefined) {
          prism.status.note("warn", `${name}: fetch backend firecrawl needs an apiKey ref; registering web_search only`);
          if (prism.config.extract !== undefined)
            prism.status.note("warn", `${name}: extract needs the firecrawl fetch apiKey ref; skipping web_extract`);
        } else {
          fetchAdapter = createFirecrawlFetch({
            credentials: secretSource(fetchSecret),
            limits,
            ...(egress === undefined ? {} : { egress }),
          });
          extract = extractAdapter(prism.config.extract, secretSource(fetchSecret), limits, egress);
        }
      } else if (prism.config.extract !== undefined) {
        prism.status.note("warn", `${name}: extract needs fetch backend firecrawl with an apiKey ref; skipping web_extract`);
      }
      tools.push(
        ...createWebTools({
          search,
          ...(fetchAdapter === undefined ? {} : { fetch: fetchAdapter }),
          ...(extract === undefined ? {} : { extract }),
          ...toolOptions,
        }),
      );
      if (fetchAdapter !== undefined) service = fetchAdapter;
    };

    if (backend === "native") {
      const fetch = native.adapter();
      tools.push(...createWebTools({ fetch, ...toolOptions }));
      service = fetch;
    } else if (backend === "obscura") {
      const binary = prism.config.obscura?.binary ?? "obscura";
      const command = resolveObscuraCommand(binary);
      if (command === undefined) {
        prism.status.note("warn", `obscura: binary ${JSON.stringify(binary)} is not an executable file`);
        return;
      }
      let obscuraLimits: ReturnType<typeof resolveObscuraWebLimits> | undefined;
      try {
        obscuraLimits = prism.config.obscura?.limits === undefined ? undefined : resolveObscuraWebLimits(prism.config.obscura.limits);
      } catch (error) {
        throw new Error(`prism-tools-web: invalid limits config: ${errorMessage(error)}`);
      }
      const bounds = obscuraLimits === undefined ? {} : { limits: obscuraLimits };
      const nativeTools = prism.config.obscura?.nativeTools ?? true;
      // Older Obscura clients validate literal hosts per hop but resolve DNS separately, so a redirect
      // to a public-looking name that resolves private slips through. Gate the page path on the first
      // release that re-resolves every hop, and fail closed when the version is unknown.
      const probe = await probeObscuraVersion({ command });
      const fetchTools = probe.guarded;
      if (!fetchTools) {
        prism.status.note(
          "warn",
          `obscura: version ${probe.version ?? "unverified"} lacks the per-hop private-network guard (needs ${OBSCURA_GUARDED_VERSION}+); registering web_search only and serving web_fetch from the native backend`,
        );
      }
      tools.push(
        ...createObscuraWebTools({
          command,
          nativeTools,
          fetchTools,
          ...bounds,
          audit,
          cache,
          ...(prompt === undefined ? {} : { prompt }),
          ...(egress === undefined ? {} : { egress }),
          ...fetchBounds(prism.config.fetch),
        }).tools,
      );
      if (fetchTools) {
        // The same page path the web_fetch tool uses, so wiki and RAG URL ingestion work with Obscura.
        service = createObscuraPageFetcher({ command, ...bounds, ...(egress === undefined ? {} : { egress }) });
      } else {
        const fetch = native.adapter();
        tools.push(...createWebTools({ fetch, ...toolOptions }));
        service = fetch;
      }
    } else if (backend === "searxng") {
      const origin = prism.config.searxng?.origin;
      if (typeof origin !== "string" || origin.length === 0) {
        prism.status.note("warn", "searxng: searxng.origin is required");
        return;
      }
      // The key is optional; an instance behind an authenticating proxy may need one.
      const credentials = await resolveApiKey(prism, backend, false);
      if (credentials === false) return;
      const search = createSearxngSearch({
        origin,
        allowLoopback: prism.config.searxng?.allowLoopback === true,
        ...(credentials === undefined ? {} : { credentials }),
        limits,
      });
      await registerSearch(backend, search);
    } else {
      const credentials = await resolveApiKey(prism, backend, true);
      if (credentials === undefined || credentials === false) return;
      if (backend === "firecrawl") {
        const fetch = createFirecrawlFetch({ credentials, limits, ...(egress === undefined ? {} : { egress }) });
        const extract = extractAdapter(prism.config.extract, credentials, limits, egress);
        tools.push(...createWebTools({ fetch, ...(extract === undefined ? {} : { extract }), ...toolOptions }));
        service = fetch;
      } else {
        const search =
          backend === "brave"
            ? createBraveSearch({ credentials, limits })
            : backend === "exa"
              ? createExaSearch({ credentials, limits })
              : backend === "tavily"
                ? createTavilySearch({ credentials, limits })
                : createKagiSearch({ credentials, limits });
        await registerSearch(backend, search);
      }
    }

    tools.push(...crawlTools(prism, native, limits, { ...(egress === undefined ? {} : { egress }), audit, cache }));
    for (const tool of tools) prism.tools.register(tool);
    // The one place the host egress policy guards the service; the adapters do not repeat it.
    if (service !== undefined) prism.services.provide("web.fetch", packageFetchService(service, egress, cache, limits.maxMarkdownBytes));
  },
});

/** The package definition. Pass config through `packageConfig` or use {@link toolsWeb}. */
export default definition;

/** The package with config baked in, for `packages: [toolsWeb({ backend })]`. */
export function toolsWeb(config: ToolsWebConfig): PackageInstance {
  return definition(config);
}
