import { createRequire } from "node:module";
import { ignore } from "@arnilo/prism/util";
import type { Client, Transport } from "@modelcontextprotocol/client";
import manifest from "../../package.json" with { type: "json" };
import { attachMcpBridge } from "./bridge.js";
import { assertOpen, noteConnectionError } from "./connection.js";
import { measureBoundedJson } from "./json-bounds.js";
import {
  DEFAULT_MAX_CAPABILITY_BYTES,
  DEFAULT_MAX_CAPABILITY_ITEMS,
  DEFAULT_MAX_CAPABILITY_PAGES,
  DEFAULT_MAX_JSON_DEPTH,
  DEFAULT_MAX_JSON_PROPERTIES,
  DEFAULT_MAX_MRTR_ROUNDS,
  validateMcpLimit,
} from "./limits.js";
import { createMcpTransport } from "./transport.js";
import type {
  AttachMcpToolBridgeOptions,
  ConnectMcpCapabilitiesOptions,
  McpCapabilityBridge,
  McpCapabilityRequestOptions,
} from "./types.js";
import { McpBridgeError, McpUnsupportedCapabilityError } from "./types.js";

/** What a list-changed notification for one client must do; empty until a bridge attaches. */
interface ListChangedRoutes {
  tools?: () => void;
  resources?: () => void;
  prompts?: () => void;
}

/**
 * The SDK takes its `listChanged` handlers at client construction, before a bridge exists, so a client built here
 * looks its routes up in this map and `attachMcpCapabilities` fills them in.
 */
const listChangedRoutes = new WeakMap<Client, ListChangedRoutes>();

/** Connect all explicitly selected MCP client capabilities without converting them into model tools. */
export async function connectMcpCapabilities(options: ConnectMcpCapabilitiesOptions): Promise<McpCapabilityBridge> {
  const transport = createMcpTransport(options.transport);
  const client = createMcpCapabilityClient(options);
  try {
    const connectTimeoutMs = options.connectTimeoutMs ?? options.callTimeoutMs;
    await client.connect(transport, { signal: options.signal, timeout: connectTimeoutMs, maxTotalTimeout: connectTimeoutMs });
    return await attachCapabilities(client, transport, options, connectTimeoutMs);
  } catch (error) {
    try {
      await client.close();
    } catch (cleanupError) {
      ignore("the connect error is rethrown; closing the half-open client is cleanup")(cleanupError);
    }
    try {
      await transport.close();
    } catch (cleanupError) {
      ignore("the connect error is rethrown; closing the half-open transport is cleanup")(cleanupError);
    }
    throw error;
  }
}

type AttachMcpCapabilitiesOptions = AttachMcpToolBridgeOptions &
  Pick<ConnectMcpCapabilitiesOptions, "maxCapabilityBytes" | "maxCapabilityPages" | "maxCapabilityItems">;

/** Test/host seam for an already-connected official SDK client and transport. */
export function attachMcpCapabilities(
  client: Client,
  transport: Transport,
  options: AttachMcpCapabilitiesOptions,
): Promise<McpCapabilityBridge> {
  return attachCapabilities(client, transport, options);
}

async function attachCapabilities(
  client: Client,
  transport: Transport,
  options: AttachMcpCapabilitiesOptions,
  firstListTimeoutMs?: number,
): Promise<McpCapabilityBridge> {
  const maxBytes = validateMcpLimit("maxCapabilityBytes", options.maxCapabilityBytes ?? DEFAULT_MAX_CAPABILITY_BYTES);
  const maxPages = validateMcpLimit("maxCapabilityPages", options.maxCapabilityPages ?? DEFAULT_MAX_CAPABILITY_PAGES);
  const maxItems = validateMcpLimit("maxCapabilityItems", options.maxCapabilityItems ?? DEFAULT_MAX_CAPABILITY_ITEMS);
  const capabilities: Readonly<Record<string, unknown>> = client.getServerCapabilities() ?? {};
  const toolsCapability = capabilities.tools as { readonly listChanged?: boolean } | undefined;
  const routes = listChangedRoutes.get(client);
  const { bridge, connection, limits, toolsChanged } = await attachMcpBridge(client, transport, options, {
    listsTools: toolsCapability !== undefined,
    // The SDK installs its handler only for a server that advertises the notification.
    routesListChanged: routes !== undefined && toolsCapability?.listChanged === true,
    firstListTimeoutMs,
  });

  /** One request under the call timeout; a failure that shows the connection is gone is reported as a drop. */
  const send = async <T>(signal: AbortSignal | undefined, request: (options: RequestOptions) => Promise<T>): Promise<T> => {
    assertOpen(connection);
    signal?.throwIfAborted();
    try {
      return await request({ signal, timeout: limits.callTimeoutMs, maxTotalTimeout: limits.callTimeoutMs });
    } catch (error) {
      noteConnectionError(connection, error);
      throw error;
    }
  };

  /** Walks every page within the page, item and byte bounds, and `maxCallTimeMs` in all. */
  const collect = async (name: ListName): Promise<readonly unknown[]> => {
    const out: unknown[] = [];
    const seen = new Set<string>();
    const deadline = AbortSignal.timeout(limits.maxCallTimeMs);
    let cursor = ""; // The empty cursor asks for one page; without a cursor the SDK walks every page itself, unbounded.
    for (let page = 0; page < maxPages; page += 1) {
      const result = await send(deadline, (options) => LIST_PAGE[name](client, cursor, options));
      bounded(result, maxBytes, `MCP ${name}`, limits);
      if (out.length + result.items.length > maxItems) throw new McpBridgeError(`MCP ${name} exceeds ${maxItems} items`);
      out.push(...result.items);
      if (!result.nextCursor) return out;
      cursor = result.nextCursor;
      if (Buffer.byteLength(cursor, "utf8") > limits.maxCursorBytes)
        throw new McpBridgeError(`MCP ${name} cursor exceeds ${limits.maxCursorBytes} bytes`);
      if (seen.has(cursor)) throw new McpBridgeError(`MCP ${name} repeated a pagination cursor`);
      seen.add(cursor);
    }
    throw new McpBridgeError(`MCP ${name} exceeds ${maxPages} pages`);
  };
  const resources = createListing(() => collect("resources/list"), limits.listCacheTtlMs);
  const templates = createListing(
    () =>
      collect("resources/templates/list").catch((error) => {
        // Many servers with resources do not implement templates.
        if ((error as { readonly code?: unknown } | undefined)?.code === METHOD_NOT_FOUND) return [];
        throw error;
      }),
    limits.listCacheTtlMs,
  );
  const prompts = createListing(() => collect("prompts/list"), limits.listCacheTtlMs);
  if (routes) {
    routes.tools = toolsChanged;
    routes.resources = () => {
      resources.clear();
      templates.clear();
    };
    routes.prompts = prompts.clear;
  }

  const list = async (
    capability: "resources" | "prompts",
    listing: McpListing,
    options?: McpCapabilityRequestOptions,
  ): Promise<readonly unknown[]> => {
    if (!(capability in capabilities)) throw new McpUnsupportedCapabilityError(capability);
    assertOpen(connection);
    options?.signal?.throwIfAborted();
    return untilAborted(listing.get(), options?.signal);
  };

  return {
    get tools() {
      return bridge.tools;
    },
    protocolEra: bridge.protocolEra,
    protocolVersion: bridge.protocolVersion,
    ...(bridge.apps ? { apps: bridge.apps } : {}),
    get isClosed() {
      return connection.closed;
    },
    get toolDigests() {
      return bridge.toolDigests;
    },
    serverVersion: client.getServerVersion(),
    serverCapabilities: capabilities,
    refresh: () => {
      resources.clear();
      templates.clear();
      prompts.clear();
      return bridge.refresh();
    },
    close: () => bridge.close(),
    listResources: (options) => list("resources", resources, options),
    listResourceTemplates: (options) => list("resources", templates, options),
    listPrompts: (options) => list("prompts", prompts, options),
    async readResource(uri, options) {
      if (!("resources" in capabilities)) throw new McpUnsupportedCapabilityError("resources");
      return bounded(
        await send(options?.signal, (request) => client.readResource({ uri }, request)),
        maxBytes,
        "MCP resource result",
        limits,
      );
    },
    async getPrompt(name, args, options) {
      if (!("prompts" in capabilities)) throw new McpUnsupportedCapabilityError("prompts");
      return bounded(
        await send(options?.signal, (request) => client.getPrompt({ name, arguments: args }, request)),
        maxBytes,
        "MCP prompt result",
        limits,
      );
    },
  };
}

type RequestOptions = NonNullable<Parameters<Client["readResource"]>[1]>;
type ListName = "resources/list" | "resources/templates/list" | "prompts/list";

interface ListPage {
  readonly items: readonly unknown[];
  readonly nextCursor?: string;
}

/** JSON-RPC "method not found". */
const METHOD_NOT_FOUND = -32601;

const LIST_PAGE: Readonly<Record<ListName, (client: Client, cursor: string, options: RequestOptions) => Promise<ListPage>>> = {
  "resources/list": async (client, cursor, options) => {
    const { resources, nextCursor } = await client.listResources({ cursor }, options);
    return { items: resources, nextCursor };
  },
  "resources/templates/list": async (client, cursor, options) => {
    const { resourceTemplates, nextCursor } = await client.listResourceTemplates({ cursor }, options);
    return { items: resourceTemplates, nextCursor };
  },
  "prompts/list": async (client, cursor, options) => {
    const { prompts, nextCursor } = await client.listPrompts({ cursor }, options);
    return { items: prompts, nextCursor };
  },
};

interface McpListing {
  get(): Promise<readonly unknown[]>;
  clear(): void;
}

/** One list kept for `ttlMs`. Callers during a fetch share it; a failed fetch is not kept. */
function createListing(load: () => Promise<readonly unknown[]>, ttlMs: number): McpListing {
  let current: { readonly items: Promise<readonly unknown[]>; expiresAt: number } | undefined;
  return {
    get() {
      if (current && Date.now() < current.expiresAt) return current.items;
      const entry = { items: load(), expiresAt: Number.POSITIVE_INFINITY };
      current = entry;
      entry.items.then(
        () => {
          entry.expiresAt = Date.now() + ttlMs;
        },
        () => {
          if (current === entry) current = undefined;
        },
      );
      return entry.items;
    },
    clear() {
      current = undefined;
    },
  };
}

/** `work`, or the abort reason as soon as `signal` aborts. `work` goes on for the callers that share it. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function createMcpCapabilityClient(options: ConnectMcpCapabilitiesOptions): Client {
  const maxBytes = validateMcpLimit("maxCapabilityBytes", options.maxCapabilityBytes ?? DEFAULT_MAX_CAPABILITY_BYTES);
  const { Client } = require("@modelcontextprotocol/client") as typeof import("@modelcontextprotocol/client");
  const client = new Client(
    { name: "prism-mcp-bridge", version: manifest.version },
    {
      capabilities: {
        ...(options.mcpApps ? { extensions: { "io.modelcontextprotocol/ui": {} } } : {}),
        ...(options.roots ? { roots: { listChanged: true } } : {}),
        ...(options.sampling ? { sampling: {} } : {}),
        ...(options.elicitation ? { elicitation: { form: {}, url: {} } } : {}),
      },
      versionNegotiation: {
        mode:
          options.protocolVersion === undefined || options.protocolVersion === "auto"
            ? "auto"
            : options.protocolVersion === "legacy"
              ? "legacy"
              : { pin: options.protocolVersion.pin },
      },
      listChanged: {
        tools: {
          autoRefresh: false,
          onChanged: () => {
            listChangedRoutes.get(client)?.tools?.();
          },
        },
        resources: { autoRefresh: false, onChanged: () => listChangedRoutes.get(client)?.resources?.() },
        prompts: { autoRefresh: false, onChanged: () => listChangedRoutes.get(client)?.prompts?.() },
      },
      // MRTR auto-fulfilment: the SDK driver dispatches `input_required`
      // embedded requests to the same method-string handlers registered below
      // and retries the original call (fresh wire IDs, shrinking total budget).
      inputRequired: {
        autoFulfill: true,
        maxRounds: validateMcpLimit("maxMrtrRounds", options.maxMrtrRounds ?? DEFAULT_MAX_MRTR_ROUNDS),
      },
    },
  );
  listChangedRoutes.set(client, {});
  if (options.roots)
    client.setRequestHandler("roots/list", async () => {
      const roots = bounded(await Promise.resolve(options.roots!()), maxBytes, "MCP roots");
      if (roots.length > 500) throw new McpBridgeError("MCP roots exceed 500 items");
      for (const root of roots) {
        let uri: URL;
        try {
          uri = new URL(root.uri);
        } catch {
          throw new McpBridgeError(`Invalid MCP root URI: ${root.uri}`);
        }
        if (uri.protocol !== "file:") throw new McpBridgeError("MCP roots must use file: URIs approved by the host");
      }
      return { roots: [...roots] };
    });
  if (options.sampling)
    client.setRequestHandler(
      "sampling/createMessage",
      async (request, ctx) =>
        bounded(
          await options.sampling!({ params: bounded(request.params, maxBytes, "MCP sampling request"), signal: ctx.mcpReq.signal }),
          maxBytes,
          "MCP sampling result",
        ) as never,
    );
  if (options.elicitation)
    client.setRequestHandler("elicitation/create", async (request, ctx) => {
      const result = bounded(
        await options.elicitation!({ params: bounded(request.params, maxBytes, "MCP elicitation request"), signal: ctx.mcpReq.signal }),
        maxBytes,
        "MCP elicitation result",
      );
      if (!result || typeof result !== "object" || !("action" in result)) throw new McpBridgeError("Invalid MCP elicitation result");
      const marked = result as Record<string, unknown>;
      if (marked.action === "accept" && marked.humanInteraction !== true)
        throw new McpBridgeError("Accepted MCP elicitation requires explicit human interaction");
      const { humanInteraction: _marker, ...protocolResult } = marked;
      return protocolResult as never;
    });
  return client;
}

interface JsonShape {
  readonly maxJsonDepth: number;
  readonly maxJsonProperties: number;
}

const DEFAULT_JSON_SHAPE: JsonShape = { maxJsonDepth: DEFAULT_MAX_JSON_DEPTH, maxJsonProperties: DEFAULT_MAX_JSON_PROPERTIES };

function bounded<T>(value: T, maxBytes: number, label: string, shape: JsonShape = DEFAULT_JSON_SHAPE): T {
  // SDK result objects may contain optional keys set to undefined; wire JSON omits them.
  const wireValue = JSON.parse(JSON.stringify(value)) as unknown;
  measureBoundedJson(wireValue, { maxBytes, maxDepth: shape.maxJsonDepth, maxProperties: shape.maxJsonProperties, label });
  return value;
}

const require = createRequire(import.meta.url);
