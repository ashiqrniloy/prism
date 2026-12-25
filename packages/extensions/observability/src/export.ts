/**
 * The `export` preset: an OpenTelemetry SDK built here from optional peers and pointed at one OTLP collector.
 *
 * The exporters are assembled from their parts because the packaged ones merge the environment's exporter headers into
 * every request, whatever the host configured. Nothing is registered globally, so a host's own SDK stays as it is.
 */
import { PackageLoadError, type PackageAPI } from "@arnilo/prism";
import { isLoopbackHostname } from "@arnilo/prism/net";
import { ignore } from "@arnilo/prism/util";
import { DEFAULT_SHUTDOWN_TIMEOUT_MS, type ObservabilityConfig, type ObservabilityExportConfig, type OtlpSignal } from "./config.js";

/** Imports one module by name. */
export type OtlpModuleLoader = (name: string) => Promise<unknown>;

const PACKAGES = {
  trace: "@opentelemetry/sdk-trace",
  metrics: "@opentelemetry/sdk-metrics",
  resources: "@opentelemetry/resources",
  transport: "@opentelemetry/otlp-exporter-base",
  transformer: "@opentelemetry/otlp-transformer",
} as const;

interface ExportResult {
  readonly code: number;
  readonly error?: Error & { readonly code?: unknown };
}
/** The slice of an SDK exporter the batch processor and the metric reader call. */
interface Exporter {
  export(items: unknown, done: (result: ExportResult) => void): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}
interface Provider {
  shutdown(): Promise<void>;
}
interface Resource {
  merge(other: Resource): Resource;
}
interface OtlpSdk {
  readonly trace: {
    readonly TracerProvider: new (options: object) => Provider & { getTracer(name: string): unknown };
    readonly BatchSpanProcessor: new (options: object) => unknown;
  };
  readonly metrics: {
    readonly MeterProvider: new (options: object) => Provider & { getMeter(name: string): unknown };
    readonly PeriodicExportingMetricReader: new (options: object) => unknown;
  };
  readonly resources: { defaultResource(): Resource; resourceFromAttributes(attributes: Readonly<Record<string, string>>): Resource };
  readonly transport: {
    createOtlpHttpExportDelegate(options: object, serializer: unknown, component: string, metricsHelper: unknown): Exporter;
    httpAgentFactoryFromOptions(options: object): (protocol: string) => { destroy(): void } | Promise<{ destroy(): void }>;
  };
  readonly transformer: Readonly<Record<string, unknown>>;
}

/** The SDK, or a status note that names every package that did not load. */
async function loadOtlpSdk(prism: PackageAPI<ObservabilityConfig>, load: OtlpModuleLoader): Promise<OtlpSdk | undefined> {
  const missing: string[] = [];
  const entries = await Promise.all(
    Object.entries(PACKAGES).map(async ([part, name]) => {
      try {
        return [part, await load(part === "transport" ? `${name}/node-http` : name)] as const;
      } catch {
        missing.push(name);
        return [part, undefined] as const;
      }
    }),
  );
  if (missing.length === 0) return Object.fromEntries(entries) as unknown as OtlpSdk;
  prism.status.note("warn", `observability \`export\` cannot load ${missing.sort().join(", ")}; observability exports nothing`);
  return undefined;
}

function collectorUrl(endpoint: string): URL {
  // The URL is not echoed: it can hold a credential.
  const invalid = (problem: string) =>
    new PackageLoadError("config_invalid", `Package @arnilo/prism-extensions/observability: /export/otlp/endpoint ${problem}`, {
      package: "@arnilo/prism-extensions/observability",
      path: "/export/otlp/endpoint",
    });
  const url = URL.parse(endpoint);
  if (!url) throw invalid("is not a URL");
  if (url.username || url.password) throw invalid("must not hold a user name or password; use headers");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHostname(url.hostname)))
    throw invalid("must be https:, or http: to a loopback host");
  return url;
}

function signalUrl(base: URL, signal: OtlpSignal): string {
  const url = new URL(base);
  url.pathname = `${url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname}/v1/${signal}`;
  return url.href;
}

/** `exporter`, reporting its failures. A failure can hold the collector's answer, which may repeat a header, so the SDK gets a plain one. */
function guardExporter(exporter: Exporter, failed: (code: unknown) => void): Exporter {
  return {
    export: (items, done) =>
      exporter.export(items, (result) => {
        if (result.code === 0) return done({ code: 0 });
        failed(result.error?.code);
        done({ code: result.code, error: new Error("OTLP export failed") });
      }),
    forceFlush: () => exporter.forceFlush(),
    shutdown: () => exporter.shutdown(),
  };
}

/**
 * The tracer and meter for the chosen signals, shut down when the package is disposed. `undefined` when a peer is
 * missing. Throws `config_invalid` for an endpoint that must not be used.
 */
export async function createOtlpExport(
  prism: PackageAPI<ObservabilityConfig>,
  config: ObservabilityExportConfig,
  { serviceName, signals }: { readonly serviceName: string; readonly signals: readonly OtlpSignal[] },
  load: OtlpModuleLoader = (name) => import(name),
): Promise<
  | {
      readonly tracer?: unknown;
      readonly meter?: unknown;
      /** Reads the header secrets once. Called when a run reports something, because at setup their package may not be loaded yet. */
      readonly prepare: () => void;
    }
  | undefined
> {
  const base = collectorUrl(config.otlp.endpoint);
  const sdk = await loadOtlpSdk(prism, load);
  if (!sdk) return undefined;

  const noted = new Set<string>();
  const warnOnce = (message: string) => {
    if (noted.has(message)) return;
    noted.add(message);
    prism.status.note("warn", message);
  };
  const json = config.otlp.protocol === "http/json";
  const shutdownTimeoutMs = config.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  // The SDK's own default is 10 seconds. It counts time without traffic, so `dispose` also closes the connections.
  const timeoutMillis = Math.min(shutdownTimeoutMs, 10_000);

  /** The last value of each ref. Used only while disposing: by then the package that resolves `keyring:` refs can be gone. */
  const lastSecrets = new Map<string, string>();
  let disposing = false;
  let prepared: Promise<unknown> | undefined;
  const secretFor = async (ref: string): Promise<string | undefined> => {
    try {
      const value = (await prism.credentials.resolve(ref))?.value;
      if (value !== undefined) lastSecrets.set(ref, value);
      if (value !== undefined || !disposing) return value;
    } catch (error) {
      if (!disposing) throw error;
    }
    await prepared;
    return lastSecrets.get(ref);
  };
  const headers = async () => {
    const resolved: Record<string, string> = {};
    for (const [name, { ref, prefix = "" }] of Object.entries(config.otlp.headers ?? {})) {
      const secret = await secretFor(ref);
      if (secret === undefined) {
        warnOnce(`observability: OTLP header ${name} ref ${ref} is unavailable; nothing is exported without it`);
        throw new Error("OTLP header is unavailable");
      }
      resolved[name.toLowerCase()] = `${prefix}${secret}`;
    }
    return { ...resolved, "content-type": json ? "application/json" : "application/x-protobuf" };
  };
  const agents = new Set<{ destroy(): void }>();
  // An explicit `proxyEnv` stops the factory from reading the proxy variables.
  const newAgent = sdk.transport.httpAgentFactoryFromOptions({ keepAlive: true, proxyEnv: undefined });
  const agentFactory = async (protocol: string) => {
    const agent = await newAgent(protocol);
    agents.add(agent);
    return agent;
  };
  const exporterFor = (signal: OtlpSignal): Exporter => {
    const kind = signal === "traces" ? "Trace" : "Metrics";
    const delegate = sdk.transport.createOtlpHttpExportDelegate(
      {
        url: signalUrl(base, signal),
        headers,
        timeoutMillis,
        concurrencyLimit: 30,
        compression: "none",
        agentFactory,
      },
      sdk.transformer[`${json ? "Json" : "Protobuf"}${kind}Serializer`],
      `otlp_http_${json ? "json_" : ""}${signal === "traces" ? "span" : "metric"}_exporter`,
      sdk.transformer[`${kind}ExporterMetricsHelper`],
    );
    return guardExporter(delegate, (code) =>
      warnOnce(`observability: an OTLP ${signal} export failed${typeof code === "number" ? ` with HTTP ${code}` : ""}`),
    );
  };

  const resource = sdk.resources.defaultResource().merge(sdk.resources.resourceFromAttributes({ "service.name": serviceName }));
  const tracerProvider = signals.includes("traces")
    ? new sdk.trace.TracerProvider({
        resource,
        spanProcessors: [new sdk.trace.BatchSpanProcessor({ exporter: exporterFor("traces"), exportTimeoutMillis: timeoutMillis })],
      })
    : undefined;
  const meterProvider = signals.includes("metrics")
    ? new sdk.metrics.MeterProvider({
        resource,
        readers: [new sdk.metrics.PeriodicExportingMetricReader({ exporter: exporterFor("metrics"), exportTimeoutMillis: timeoutMillis })],
      })
    : undefined;

  prism.onDispose(async () => {
    disposing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), shutdownTimeoutMs);
    });
    const flushed = Promise.allSettled([tracerProvider?.shutdown(), meterProvider?.shutdown()]);
    if ((await Promise.race([flushed, late])) === true)
      warnOnce(`observability: the last OTLP export did not finish within ${shutdownTimeoutMs} ms`);
    clearTimeout(timer);
    // A collector that keeps sending would hold the socket, and with it the process, open.
    for (const agent of agents) agent.destroy();
  });
  const prepare = () => {
    prepared ??= Promise.all(
      Object.values(config.otlp.headers ?? {}).map(({ ref }) => secretFor(ref).catch(ignore("the export itself reports a missing header"))),
    );
  };
  return {
    prepare,
    tracer: tracerProvider?.getTracer(serviceName),
    meter: meterProvider?.getMeter(serviceName),
  };
}
