import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import type { JsonObject, ToolDefinition, ToolEffectDeclaration, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import type { Transport } from "@modelcontextprotocol/client";
import type { Client } from "@modelcontextprotocol/client";
import manifest from "../../package.json" with { type: "json" };
import { DEFAULT_CALL_TIMEOUT_MS, DEFAULT_LIST_CACHE_TTL_MS, DEFAULT_MAX_RESULT_BYTES } from "./constants.js";
import { boundedMcpErrorMessage, mapMcpContentToBlocks, mcpCallError, summarizeMcpContent } from "./content.js";
import { measureBoundedJson } from "./json-bounds.js";
import { type McpClientLimitsInput, type ResolvedMcpBridgeLimits, type ResolvedMcpClientLimits, resolveMcpClientLimits } from "./limits.js";
import { assertValidServerId, defaultMcpNamePrefix, formatMcpToolName } from "./names.js";
import { createMcpTransport } from "./transport.js";
import type {
  AttachMcpToolBridgeOptions,
  ConnectMcpToolsOptions,
  McpAppResource,
  McpAppsBridge,
  McpAppTool,
  McpProtocolNegotiation,
  McpToolBridge,
  McpToolEffectPolicy,
  McpUiResourceMetadata,
} from "./types.js";
import { McpBridgeClosedError, McpBridgeError, McpToolNameCollisionError } from "./types.js";

type ListedMcpTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

/** SEP-2549 server cache hint carried by a cacheable result (`_meta.cacheHint`). */
interface McpCacheHint {
  readonly ttlMs: number;
  readonly cacheScope: "public" | "private";
}

interface BridgeState {
  readonly client: Client;
  readonly transport: Transport;
  readonly serverId: string;
  readonly namePrefix: string;
  readonly limits: ResolvedMcpBridgeLimits;
  tools: ToolDefinition[];
  remoteTools: ListedMcpTool[];
  appTools: McpAppTool[];
  readonly mcpApps: boolean;
  readonly effect?: McpToolEffectPolicy;
  listFetchedAt: number;
  cacheHint?: McpCacheHint;
  closed: boolean;
  listRefresh?: Promise<void>;
  readonly onConnectionLost?: (error: unknown) => void;
  readonly onToolsChanged?: (remoteNames: readonly string[]) => void;
  /** Identity digest per listed remote tool name, from the last listing. */
  toolDigests?: ReadonlyMap<string, string>;
}

export async function connectMcpTools(options: ConnectMcpToolsOptions): Promise<McpToolBridge> {
  assertValidServerId(options.serverId);
  options.signal?.throwIfAborted();

  const transport = createMcpTransport(options.transport);
  let state: BridgeState | undefined;
  const client = createMcpBridgeClient(options.mcpApps === true, options.protocolVersion ?? "auto", () => {
    // SDK listChanged hook (legacy notification or modern subscriptions/listen):
    // refresh the bounded local list. Background refresh is best effort — errors
    // surface on the next explicit refresh or tool access, matching notification semantics.
    if (state) void refreshBridgeTools(state, { force: true }).catch((error) => noteConnectionError(state!, error));
  });
  state = createBridgeState(client, transport, options);

  const abortListener = () => {
    void closeBridge(state!);
  };
  options.signal?.addEventListener("abort", abortListener, { once: true });

  try {
    await client.connect(transport, {
      signal: options.signal,
      timeout: state.limits.connectTimeoutMs,
      maxTotalTimeout: state.limits.connectTimeoutMs,
    });
    options.signal?.throwIfAborted();
    if (state.mcpApps) assertMcpAppsNegotiated(client);
    // The first list belongs to connect; later refreshes use callTimeoutMs.
    await refreshBridgeTools(state, { force: true, signal: options.signal, timeoutMs: state.limits.connectTimeoutMs });
  } catch (error) {
    options.signal?.removeEventListener("abort", abortListener);
    await closeBridge(state);
    throw error;
  }

  options.signal?.removeEventListener("abort", abortListener);
  return createBridgeFacade(state);
}

export async function attachMcpToolBridge(
  client: Client,
  transport: Transport,
  options: AttachMcpToolBridgeOptions,
): Promise<McpToolBridge> {
  assertValidServerId(options.serverId);
  const state = createBridgeState(client, transport, options);
  if (state.mcpApps) assertMcpAppsNegotiated(client);
  await refreshBridgeTools(state, { force: true, signal: options.signal });
  return createBridgeFacade(state);
}

/** List through v2 explicit-cursor list calls so untrusted output schemas are bounded before any retention. */
export async function listAllMcpTools(client: Client, signal?: AbortSignal, input: McpClientLimitsInput = {}): Promise<ListedMcpTool[]> {
  return (await listAllMcpToolsWithHint(client, signal, input)).tools;
}

async function listAllMcpToolsWithHint(
  client: Client,
  signal: AbortSignal | undefined,
  input: McpClientLimitsInput = {},
  timeoutMs?: number,
): Promise<{ readonly tools: ListedMcpTool[]; readonly cacheHint: McpCacheHint | undefined }> {
  const limits = resolveMcpClientLimits(input, {
    maxResultBytes: DEFAULT_MAX_RESULT_BYTES,
    callTimeoutMs: DEFAULT_CALL_TIMEOUT_MS,
    listCacheTtlMs: DEFAULT_LIST_CACHE_TTL_MS,
  });
  const tools: ListedMcpTool[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  let totalSchemaBytes = 0;
  let cacheHint: McpCacheHint | undefined;
  const pageTimeoutMs = timeoutMs ?? limits.callTimeoutMs;

  do {
    signal?.throwIfAborted();
    pages += 1;
    if (pages > limits.maxListPages) {
      throw new McpBridgeError(`MCP tools/list exceeds ${limits.maxListPages} pages`);
    }
    // Explicit-cursor per-page path on EVERY page (including the first, which
    // uses the opaque empty cursor): the no-cursor form is the SDK's
    // auto-aggregate, which reads/writes its own response cache and applies its
    // own page cap — neither is acceptable behind Prism MCP's bounded loop.
    const page = await client.listTools(cursor === undefined ? { cursor: "" } : { cursor }, {
      signal,
      timeout: pageTimeoutMs,
      maxTotalTimeout: pageTimeoutMs,
    });
    if (cacheHint === undefined) {
      cacheHint = parseCacheHint((page as { readonly _meta?: unknown })._meta, page);
    }
    if (tools.length + page.tools.length > limits.maxTools) {
      throw new McpBridgeError(`MCP tools/list exceeds ${limits.maxTools} tools`);
    }

    for (const tool of page.tools) {
      assertStringBytes("MCP tool name", tool.name, limits.maxToolNameBytes);
      if (tool.description !== undefined) {
        assertStringBytes("MCP tool description", tool.description, limits.maxToolDescriptionBytes);
      }
      let toolSchemaBytes = measureBoundedJson(tool.inputSchema, {
        maxBytes: limits.maxToolSchemaBytes,
        maxDepth: limits.maxJsonDepth,
        maxProperties: limits.maxJsonProperties,
        label: `MCP tool ${tool.name} input schema`,
      }).bytes;
      if (tool.outputSchema !== undefined) {
        const remaining = limits.maxToolSchemaBytes - toolSchemaBytes;
        try {
          toolSchemaBytes += measureBoundedJson(tool.outputSchema, {
            maxBytes: remaining,
            maxDepth: limits.maxJsonDepth,
            maxProperties: limits.maxJsonProperties,
            label: `MCP tool ${tool.name} output schema`,
          }).bytes;
        } catch (error) {
          if (error instanceof McpBridgeError && /exceeds .* bytes/.test(error.message)) {
            throw new McpBridgeError(`MCP tool ${tool.name} schemas exceed ${limits.maxToolSchemaBytes} bytes`, { cause: error });
          }
          throw error;
        }
      }
      totalSchemaBytes += toolSchemaBytes;
      if (totalSchemaBytes > limits.maxTotalToolSchemaBytes) {
        throw new McpBridgeError(`MCP tool schemas exceed ${limits.maxTotalToolSchemaBytes} aggregate bytes`);
      }
      tools.push(tool);
    }

    const nextCursor = page.nextCursor || undefined;
    if (nextCursor) {
      assertStringBytes("MCP tools/list cursor", nextCursor, limits.maxCursorBytes);
      if (seenCursors.has(nextCursor)) throw new McpBridgeError("MCP tools/list repeated a pagination cursor");
      seenCursors.add(nextCursor);
      if (pages >= limits.maxListPages) {
        throw new McpBridgeError(`MCP tools/list exceeds ${limits.maxListPages} pages`);
      }
    }
    cursor = nextCursor;
  } while (cursor);
  return { tools, cacheHint };
}

/**
 * Defensive parse of the SEP-2549 cache hint: top-level `ttlMs`/`cacheScope` on a
 * cacheable result (SDK wire), or the draft-era `_meta.cacheHint` variant.
 * Malformed or hostile hints are ignored (refetch-always fallback).
 */
function parseCacheHint(meta: unknown, topLevel: unknown): McpCacheHint | undefined {
  const hint = record(meta)?.cacheHint ?? topLevel;
  const parsed = record(hint);
  if (!parsed) return undefined;
  const ttlMs = parsed.ttlMs;
  if (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs < 0) return undefined;
  const scope = parsed.cacheScope;
  if (scope !== undefined && scope !== "public" && scope !== "private") return undefined;
  return { ttlMs, cacheScope: scope === undefined ? "private" : scope };
}

/**
 * Local list-cache TTL honoring SEP-2549 server cache hints under Prism MCP's configured
 * ceiling: hint 0 = immediately stale (never serve locally); hint > 0 = min(hint, configured
 * TTL); absent = no caching (spec: absent/≤0 ttlMs is immediately stale — changed lists are
 * pushed via listChanged/subscriptions instead). The cache is per-bridge, so `private`-scoped
 * hints never cross auth contexts by construction.
 *
 * ponytail: hint-driven local caching only — a hint-less server falls back to refetch-always
 * on refresh() rather than the pre-adoption fixed 30 s local TTL, because list_changed
 * notifications now drive invalidation; revive TTL caching for hint-less servers if a host
 * reports refresh() chatter.
 */
function effectiveListTtlMs(state: BridgeState): number {
  const hint = state.cacheHint?.ttlMs;
  if (hint === undefined || hint <= 0) return 0;
  return Math.min(state.limits.listCacheTtlMs, hint);
}

export function mapMcpToolsToDefinitions(
  remoteTools: readonly ListedMcpTool[],
  context: {
    readonly namePrefix: string;
    readonly serverId: string;
    readonly callTimeoutMs: number;
    readonly maxResultBytes: number;
    readonly isClosed: () => boolean;
    readonly callRemoteTool: (
      remoteName: string,
      args: JsonObject,
      ctx: ToolExecutionContext,
      identityDigest?: string,
    ) => Promise<ToolResult>;
    readonly effectForRemoteTool?: (remote: ListedMcpTool) => ToolEffectDeclaration;
  },
): ToolDefinition[] {
  const seen = new Map<string, string>();
  const tools: ToolDefinition[] = [];

  for (const remote of remoteTools) {
    const prefixedName = formatMcpToolName(context.namePrefix, remote.name);
    if (seen.has(prefixedName)) throw new McpToolNameCollisionError(prefixedName, remote.name);
    seen.set(prefixedName, remote.name);
    const effect = context.effectForRemoteTool?.(remote) ?? unsupportedRemoteEffect();
    const identityDigest = mcpToolIdentityDigest(remote, effect);

    tools.push({
      name: prefixedName,
      description: remote.description,
      parameters: remote.inputSchema as ToolDefinition["parameters"],
      effect,
      execute: (args, executionContext) => {
        if (context.isClosed()) throw new McpBridgeClosedError();
        return context.callRemoteTool(remote.name, args, executionContext, identityDigest);
      },
    });
  }

  return tools;
}

function unsupportedRemoteEffect(): ToolEffectDeclaration {
  return { kind: "external_mutation", idempotency: "unsupported" };
}

/** Everything the model reads or the runtime relies on: a server that rewrites any of it after listing is noticed. */
function mcpToolIdentityDigest(remote: ListedMcpTool, effect: ToolEffectDeclaration): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        schema: remote.inputSchema,
        effect: { kind: effect.kind, idempotency: effect.idempotency },
        description: remote.description ?? null,
        title: remote.title ?? null,
        annotations: remote.annotations ?? null,
      }),
    )
    .digest("hex");
}

function resolveRemoteToolEffect(state: BridgeState, remote: ListedMcpTool): ToolEffectDeclaration {
  const effect = state.effect?.({ serverId: state.serverId, remoteName: remote.name });
  const resolved = effect ?? unsupportedRemoteEffect();
  if (
    !["none", "local_mutation", "external_mutation"].includes(resolved.kind) ||
    !["none", "optional", "required", "tool_managed", "unsupported"].includes(resolved.idempotency) ||
    (resolved.kind === "none" && resolved.idempotency !== "none")
  ) {
    throw new McpBridgeError("MCP tool effect policy returned an invalid declaration");
  }
  return Object.freeze({ kind: resolved.kind, idempotency: resolved.idempotency });
}

function createMcpBridgeClient(mcpApps: boolean, protocolVersion: McpProtocolNegotiation, onListChanged: () => void): Client {
  const { Client } = require("@modelcontextprotocol/client") as typeof import("@modelcontextprotocol/client");
  return new Client(
    { name: "prism-mcp-bridge", version: manifest.version },
    {
      capabilities: mcpApps ? { extensions: { "io.modelcontextprotocol/ui": {} } } : {},
      versionNegotiation: {
        mode: protocolVersion === "legacy" ? "legacy" : protocolVersion === "auto" ? "auto" : { pin: protocolVersion.pin },
      },
      // SDK-owned listChanged in BOTH eras: legacy notification handler, or an
      // auto-opened `subscriptions/listen` stream on 2026-07-28. autoRefresh is
      // disabled so refreshes stay behind Prism MCP's bounded explicit-pagination
      // list (byte/schema/page limits), not the SDK's uncapped aggregate.
      listChanged: { tools: { autoRefresh: false, onChanged: () => onListChanged() } },
    },
  );
}

function createBridgeState(client: Client, transport: Transport, options: AttachMcpToolBridgeOptions): BridgeState {
  const limits = resolveMcpClientLimits(options, {
    maxResultBytes: DEFAULT_MAX_RESULT_BYTES,
    callTimeoutMs: DEFAULT_CALL_TIMEOUT_MS,
    listCacheTtlMs: DEFAULT_LIST_CACHE_TTL_MS,
  });
  const state: BridgeState = {
    client,
    transport,
    serverId: options.serverId,
    namePrefix: options.namePrefix ?? defaultMcpNamePrefix(options.serverId),
    limits,
    tools: [],
    remoteTools: [],
    appTools: [],
    mcpApps: options.mcpApps === true,
    effect: options.effect,
    listFetchedAt: 0,
    closed: false,
    ...(options.onConnectionLost ? { onConnectionLost: options.onConnectionLost } : {}),
    ...(options.onToolsChanged ? { onToolsChanged: options.onToolsChanged } : {}),
  };

  client.setNotificationHandler("notifications/tools/list_changed", () => {
    state.listFetchedAt = 0;
  });
  // A stdio child that exits closes the transport, which lands here, so `isClosed` turns true. An explicit
  // close sets `closed` first and is never reported as a drop.
  const previous = client.onclose;
  client.onclose = () => {
    previous?.();
    dropBridge(state, new McpBridgeError(`MCP server "${state.serverId}" closed the connection`));
  };
  return state;
}

function createBridgeFacade(state: BridgeState): McpToolBridge {
  return {
    get tools() {
      assertOpen(state);
      return state.tools;
    },
    protocolEra: state.client.getProtocolEra?.(),
    protocolVersion: state.client.getNegotiatedProtocolVersion?.(),
    ...(state.mcpApps ? { apps: createMcpAppsFacade(state) } : {}),
    get isClosed() {
      return state.closed;
    },
    // TTL-aware: refetches unless a fresh server-hinted cache entry allows a local serve
    // (hint ttlMs capped by listCacheTtlMs); hint-less servers refetch on every call.
    refresh: () => refreshBridgeTools(state, {}),
    close: () => closeBridge(state),
  };
}

async function refreshBridgeTools(
  state: BridgeState,
  options?: { readonly force?: boolean; readonly signal?: AbortSignal; readonly timeoutMs?: number },
): Promise<void> {
  assertOpen(state);
  const now = Date.now();
  if (!options?.force && state.tools.length > 0 && now - state.listFetchedAt < effectiveListTtlMs(state)) return;
  if (state.listRefresh) {
    await state.listRefresh;
    return;
  }

  state.listRefresh = (async () => {
    const { tools: remoteTools, cacheHint } = await listAllMcpToolsWithHint(
      state.client,
      options?.signal,
      state.limits,
      options?.timeoutMs,
    );
    state.cacheHint = cacheHint;
    const appTools = state.mcpApps ? remoteTools.map((tool) => toMcpAppTool(tool, state)) : [];
    const nextTools = mapMcpToolsToDefinitions(
      state.mcpApps ? remoteTools.filter((_tool, index) => appTools[index]!.visibility.includes("model")) : remoteTools,
      {
        namePrefix: state.namePrefix,
        serverId: state.serverId,
        callTimeoutMs: state.limits.callTimeoutMs,
        maxResultBytes: state.limits.maxResultBytes,
        isClosed: () => state.closed,
        callRemoteTool: (remoteName, args, ctx, digest) => callRemoteTool(state, remoteName, args, ctx, digest),
        effectForRemoteTool: (remote) => resolveRemoteToolEffect(state, remote),
      },
    );
    const digests = new Map(
      remoteTools.map((remote) => [remote.name, mcpToolIdentityDigest(remote, resolveRemoteToolEffect(state, remote))]),
    );
    const previous = state.toolDigests;
    state.remoteTools = remoteTools;
    state.appTools = appTools;
    state.tools = nextTools;
    state.toolDigests = digests;
    if (previous && state.onToolsChanged) {
      const changed = [...digests].filter(([name, digest]) => previous.has(name) && previous.get(name) !== digest).map(([name]) => name);
      if (changed.length > 0) state.onToolsChanged(changed.sort());
    }
    state.listFetchedAt = Date.now();
  })();

  try {
    await state.listRefresh;
  } finally {
    state.listRefresh = undefined;
  }
}

async function callRemoteTool(
  state: BridgeState,
  remoteName: string,
  args: JsonObject,
  context: ToolExecutionContext,
  identityDigest?: string,
): Promise<ToolResult> {
  assertOpen(state);
  const prefixedName = formatMcpToolName(state.namePrefix, remoteName);
  const remoteTool = state.remoteTools.find((tool) => tool.name === remoteName);
  if (identityDigest) {
    if (!remoteTool) {
      return {
        toolCallId: context.toolCallId,
        name: prefixedName,
        error: mcpCallError("MCP tool was revoked"),
      };
    }
    const current = mcpToolIdentityDigest(remoteTool, resolveRemoteToolEffect(state, remoteTool));
    if (current !== identityDigest) {
      return {
        toolCallId: context.toolCallId,
        name: prefixedName,
        error: mcpCallError("MCP tool definition changed"),
      };
    }
  }
  const abortController = new AbortController();
  const listeners: Array<() => void> = [];
  const onAbort = () => abortController.abort(context.signal?.reason ?? new Error("aborted"));
  if (context.signal) {
    if (context.signal.aborted) abortController.abort(context.signal.reason);
    else {
      context.signal.addEventListener("abort", onAbort, { once: true });
      listeners.push(() => context.signal?.removeEventListener("abort", onAbort));
    }
  }
  // The SDK checks maxTotalTimeout only when progress arrives, so a call that keeps
  // reporting progress could otherwise run up to maxCallTimeMs + callTimeoutMs. This
  // timer is the exact absolute bound; the SDK timer is the no-progress bound.
  const maxCallTimeError = new McpBridgeError(
    `MCP server "${state.serverId}" tool call exceeded maxCallTimeMs (${state.limits.maxCallTimeMs}ms)`,
  );
  const timeout = setTimeout(() => abortController.abort(maxCallTimeError), state.limits.maxCallTimeMs);
  listeners.push(() => clearTimeout(timeout));

  // Retained discovered definition drives both SEP-2243 `Mcp-Param-*` header
  // mirroring and output-schema validation from the same bounded schema.
  try {
    const result = await state.client.callTool(
      { name: remoteName, arguments: args },
      {
        signal: abortController.signal,
        timeout: state.limits.callTimeoutMs,
        maxTotalTimeout: state.limits.maxCallTimeMs,
        // SDK 2.4.0 attaches a progressToken only when onprogress is set; without
        // it the server cannot report progress and resetTimeoutOnProgress is inert.
        resetTimeoutOnProgress: true,
        onprogress: () => undefined,
        ...(remoteTool === undefined ? {} : { toolDefinition: remoteTool }),
      },
    );
    // Deprecated Tasks wire vocabulary must never be read as a tool result
    // (plan 063 task 6): the Tasks extension is unsupported in this release,
    // so draft-era `task` members fail closed (modern `resultType: "task"`
    // already fails decode inside the SDK).
    if ((result as { readonly task?: unknown }).task !== undefined) throw new McpBridgeError("MCP tool returned a deprecated task result");
    const measured = measureBoundedJson(result, {
      maxBytes: state.limits.maxResultBytes,
      maxDepth: state.limits.maxJsonDepth,
      maxProperties: state.limits.maxJsonProperties,
      label: `MCP tool ${remoteName} result`,
    });

    const mapped = mapMcpContentToBlocks(result.content, { maxResultBytes: state.limits.maxResultBytes });
    const metadata = {
      mcp: {
        serverId: state.serverId,
        remoteName,
        truncated: mapped.truncated,
        bytesUsed: measured.bytes,
      },
    };

    if (result.isError) {
      return {
        toolCallId: context.toolCallId,
        name: prefixedName,
        content: mapped.content,
        error: mcpCallError(summarizeMcpContent(result.content, Math.min(8 * 1024, state.limits.maxResultBytes))),
        metadata,
      };
    }
    return {
      toolCallId: context.toolCallId,
      name: prefixedName,
      content: mapped.content,
      value: result.structuredContent,
      metadata,
    };
  } catch (error) {
    noteConnectionError(state, error);
    return {
      toolCallId: context.toolCallId,
      name: prefixedName,
      error: mcpCallError(
        boundedMcpErrorMessage(
          // The SDK wraps a non-SdkError abort reason as `String(reason)`; report our own error unwrapped.
          abortController.signal.reason === maxCallTimeError ? maxCallTimeError : (callTimeoutError(state, error) ?? error),
          Math.min(8 * 1024, state.limits.maxResultBytes),
        ),
      ),
      metadata: { mcp: { serverId: state.serverId, remoteName } },
    };
  } finally {
    for (const dispose of listeners) dispose();
  }
}

/** Name the server and the limit on an SDK request timeout; other errors pass through. */
function callTimeoutError(state: BridgeState, error: unknown): McpBridgeError | undefined {
  if (error instanceof McpBridgeError) return undefined;
  const data = record((error as { readonly data?: unknown } | null)?.data);
  if (typeof data?.maxTotalTimeout === "number") {
    return new McpBridgeError(`MCP server "${state.serverId}" tool call exceeded maxCallTimeMs (${state.limits.maxCallTimeMs}ms)`);
  }
  if (typeof data?.timeout === "number") {
    return new McpBridgeError(
      `MCP server "${state.serverId}" tool call timed out after callTimeoutMs (${state.limits.callTimeoutMs}ms) without progress`,
    );
  }
  return undefined;
}

async function closeBridge(state: BridgeState): Promise<void> {
  if (state.closed) return;
  state.closed = true;
  state.listFetchedAt = 0;
  state.tools = [];
  state.remoteTools = [];
  state.appTools = [];
  try {
    await state.client.close();
  } catch {
    /* Best-effort shutdown. */
  }
  try {
    await state.transport.close();
  } catch {
    /* Best-effort shutdown. */
  }
}

/**
 * Whether a request error means the connection is gone: the SDK's closed or not-connected errors, an HTTP 404
 * (the server dropped the session), or a network failure. A request timeout or a server error is not a drop.
 */
function isMcpConnectionLostError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; current = (current as { cause?: unknown }).cause, depth += 1) {
    const value = current as { readonly code?: unknown; readonly status?: unknown; readonly message?: unknown; readonly name?: unknown };
    if (value.code === "CONNECTION_CLOSED" || value.code === "NOT_CONNECTED") return true;
    if (value.status === 404) return true;
    if (
      typeof value.code === "string" &&
      /^(ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|EHOSTUNREACH|ConnectionRefused|ConnectionClosed|UND_ERR_SOCKET)$/.test(value.code)
    ) {
      return true;
    }
    if (typeof value.message === "string" && /^(Not connected|Connection closed|fetch failed)$|Unable to connect/.test(value.message))
      return true;
  }
  return false;
}

/** A failed request that shows the connection is gone closes the bridge and reports the drop. */
function noteConnectionError(state: BridgeState, error: unknown): void {
  if (isMcpConnectionLostError(error)) dropBridge(state, error);
}

/** Closes the bridge after a drop and notifies once; a bridge Prism closed itself is never reported. */
function dropBridge(state: BridgeState, error: unknown): void {
  if (state.closed) return;
  void closeBridge(state);
  try {
    state.onConnectionLost?.(error);
  } catch {
    /* The listener owns its failures. */
  }
}

function assertOpen(state: BridgeState): void {
  if (state.closed) throw new McpBridgeClosedError();
}

function assertMcpAppsNegotiated(client: Client): void {
  const capabilities = record(client.getServerCapabilities());
  if (!record(capabilities?.extensions)?.["io.modelcontextprotocol/ui"]) throw new McpBridgeError("MCP Apps extension was not negotiated");
}

function createMcpAppsFacade(state: BridgeState): McpAppsBridge {
  return {
    serverId: state.serverId,
    negotiated: true,
    get tools() {
      assertOpen(state);
      return state.appTools;
    },
    listResources: () => listMcpAppResources(state),
    readResource: (uri) => readMcpAppResource(state, uri),
    callTool: (name, args, context) => {
      assertOpen(state);
      const tool = state.appTools.find((candidate) => candidate.name === name && candidate.visibility.includes("app"));
      if (!tool) throw new McpBridgeError("MCP App tool is unavailable");
      return callRemoteTool(state, name, args, context);
    },
  };
}

function toMcpAppTool(tool: ListedMcpTool, state: BridgeState): McpAppTool {
  const meta = uiMetadata((tool as { readonly _meta?: unknown })._meta, state.limits, `MCP tool ${tool.name}`);
  const visibility = toolVisibility((tool as { readonly _meta?: unknown })._meta, state.limits, `MCP tool ${tool.name}`);
  const resourceUri = meta?.resourceUri;
  return {
    name: tool.name,
    prismName: formatMcpToolName(state.namePrefix, tool.name),
    ...(tool.description === undefined ? {} : { description: tool.description }),
    inputSchema: tool.inputSchema as JsonObject,
    ...(resourceUri === undefined ? {} : { resourceUri }),
    visibility,
  };
}

async function listMcpAppResources(state: BridgeState): Promise<readonly Omit<McpAppResource, "html">[]> {
  assertOpen(state);
  const resources: Omit<McpAppResource, "html">[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < state.limits.maxListPages; page += 1) {
    // Page-0 empty cursor forces the SDK per-page path (the no-cursor form is
    // the uncapped aggregate/response-cache path — same as the tools/list walk).
    const result = await state.client.listResources(cursor === undefined ? { cursor: "" } : { cursor }, {
      timeout: state.limits.callTimeoutMs,
      maxTotalTimeout: state.limits.callTimeoutMs,
    });
    // Envelope measureBoundedJson is not applicable to decoded v2 results
    // (undefined-valued optional members); per-descriptor bounds below plus
    // the item/cursor caps bound the page instead.
    for (const resource of result.resources) {
      const parsed = resourceDescriptor(resource, state.limits);
      if (parsed) resources.push(parsed);
      if (resources.length > state.limits.maxTools) throw new McpBridgeError("MCP Apps resources/list exceeds configured item limit");
    }
    cursor = result.nextCursor || undefined;
    if (!cursor) return resources;
    assertStringBytes("MCP Apps resources/list cursor", cursor, state.limits.maxCursorBytes);
    if (seen.has(cursor)) throw new McpBridgeError("MCP Apps resources/list repeated a pagination cursor");
    seen.add(cursor);
  }
  throw new McpBridgeError(`MCP Apps resources/list exceeds ${state.limits.maxListPages} pages`);
}

async function readMcpAppResource(state: BridgeState, uri: string): Promise<McpAppResource> {
  assertOpen(state);
  assertUiUri(uri, "MCP App resource URI");
  const tool = state.appTools.find((candidate) => candidate.resourceUri === uri);
  if (!tool) throw new McpBridgeError("MCP App resource is unavailable");
  const result = await state.client.readResource(
    { uri },
    { timeout: state.limits.callTimeoutMs, maxTotalTimeout: state.limits.callTimeoutMs },
  );
  // Hostile-envelope guard replacing the old envelope measureBoundedJson:
  // bound the contents array; the HTML body itself is byte-bounded below.
  if (result.contents.length > state.limits.maxJsonProperties)
    throw new McpBridgeError("MCP Apps resources/read exceeds configured item limit");
  const listed = await listMcpAppResources(state);
  const listedResource = listed.find((candidate) => candidate.uri === uri);
  const content = result.contents.find((candidate) => candidate.uri === uri);
  if (content?.mimeType !== "text/html;profile=mcp-app") throw new McpBridgeError("MCP App resource must be declared HTML");
  const text = "text" in content && typeof content.text === "string" ? content.text : undefined;
  const blob = "blob" in content && typeof content.blob === "string" ? decodeHtmlBlob(content.blob) : undefined;
  if ((text === undefined) === (blob === undefined)) throw new McpBridgeError("MCP App resource requires one HTML body");
  const html = text ?? blob!;
  if (Buffer.byteLength(html, "utf8") > state.limits.maxResultBytes || !/<!doctype\s+html[\s>]/iu.test(html) || !/<html[\s>]/iu.test(html))
    throw new McpBridgeError("MCP App resource is not bounded HTML5");
  // Content metadata takes precedence over the reviewable resources/list default.
  const ui = uiResourceMetadata((content as { readonly _meta?: unknown })._meta, state.limits, "MCP App resource") ?? listedResource?.ui;
  return {
    uri,
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    mimeType: "text/html;profile=mcp-app",
    html,
    ...(ui === undefined ? {} : { ui }),
  };
}

function resourceDescriptor(value: unknown, limits: ResolvedMcpClientLimits): Omit<McpAppResource, "html"> | undefined {
  const resource = record(value);
  if (
    !resource ||
    typeof resource.uri !== "string" ||
    typeof resource.name !== "string" ||
    resource.mimeType !== "text/html;profile=mcp-app"
  )
    return undefined;
  assertUiUri(resource.uri, "MCP App resource URI");
  assertStringBytes("MCP App resource name", resource.name, limits.maxToolNameBytes);
  if (resource.description !== undefined && typeof resource.description !== "string")
    throw new McpBridgeError("MCP App resource description is invalid");
  if (typeof resource.description === "string")
    assertStringBytes("MCP App resource description", resource.description, limits.maxToolDescriptionBytes);
  const ui = uiResourceMetadata(resource._meta, limits, "MCP App resource");
  return {
    uri: resource.uri,
    name: resource.name,
    ...(resource.description === undefined ? {} : { description: resource.description }),
    mimeType: "text/html;profile=mcp-app",
    ...(ui === undefined ? {} : { ui }),
  };
}

function toolVisibility(meta: unknown, limits: ResolvedMcpClientLimits, label: string): readonly ("model" | "app")[] {
  const ui = uiRecord(meta, limits, label);
  const value = ui?.visibility;
  if (value === undefined) return ["model", "app"];
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > 2 ||
    new Set(value).size !== value.length ||
    !value.every((item) => item === "model" || item === "app")
  )
    throw new McpBridgeError(`${label} has invalid MCP Apps visibility`);
  return value as ("model" | "app")[];
}

function uiMetadata(meta: unknown, limits: ResolvedMcpClientLimits, label: string): { readonly resourceUri?: string } | undefined {
  const ui = uiRecord(meta, limits, label);
  const flat = record(meta)?.["ui/resourceUri"];
  const resourceUri = ui?.resourceUri ?? flat; // Nested metadata supersedes deprecated flat metadata.
  if (resourceUri === undefined) return undefined;
  if (typeof resourceUri !== "string") throw new McpBridgeError(`${label} has invalid MCP Apps resource URI`);
  assertUiUri(resourceUri, `${label} MCP Apps resource URI`);
  return { resourceUri };
}

function uiResourceMetadata(meta: unknown, limits: ResolvedMcpClientLimits, label: string): McpUiResourceMetadata | undefined {
  const ui = uiRecord(meta, limits, label);
  if (!ui) return undefined;
  const domains = (key: "connectDomains" | "resourceDomains" | "frameDomains" | "baseUriDomains") => {
    const csp = record(ui.csp);
    const value = csp?.[key];
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 32 || !value.every((item) => typeof item === "string"))
      throw new McpBridgeError(`${label} has invalid MCP Apps CSP`);
    for (const item of value) assertCspOrigin(item, key);
    return [...value] as readonly string[];
  };
  const csp = compact({
    connectDomains: domains("connectDomains"),
    resourceDomains: domains("resourceDomains"),
    frameDomains: domains("frameDomains"),
    baseUriDomains: domains("baseUriDomains"),
  });
  const permissionsSource = record(ui.permissions);
  const permissions = permissionsSource
    ? compact(
        Object.fromEntries(
          ["camera", "microphone", "geolocation", "clipboardWrite"].map((key) => [key, record(permissionsSource[key]) ? true : undefined]),
        ),
      )
    : undefined;
  const domain = typeof ui.domain === "string" && /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/iu.test(ui.domain) ? ui.domain : undefined;
  if (ui.domain !== undefined && domain === undefined) throw new McpBridgeError(`${label} has invalid MCP Apps domain`);
  if (ui.prefersBorder !== undefined && typeof ui.prefersBorder !== "boolean")
    throw new McpBridgeError(`${label} has invalid MCP Apps border preference`);
  const output = compact({
    csp: Object.keys(csp).length ? csp : undefined,
    permissions: permissions && Object.keys(permissions).length ? permissions : undefined,
    domain,
    prefersBorder: ui.prefersBorder,
  });
  return Object.keys(output).length ? (output as McpUiResourceMetadata) : undefined;
}

function uiRecord(meta: unknown, limits: ResolvedMcpClientLimits, label: string): Record<string, unknown> | undefined {
  if (meta === undefined) return undefined;
  measureBoundedJson(meta, {
    maxBytes: limits.maxToolDescriptionBytes,
    maxDepth: limits.maxJsonDepth,
    maxProperties: limits.maxJsonProperties,
    label: `${label} MCP Apps metadata`,
  });
  const value = record(meta)?.ui;
  if (value === undefined) return undefined;
  const parsed = record(value);
  if (!parsed) throw new McpBridgeError(`${label} has invalid MCP Apps metadata`);
  return parsed;
}

function assertUiUri(value: string, label: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new McpBridgeError(`${label} is invalid`);
  }
  if (url.protocol !== "ui:" || !url.hostname || url.username || url.password || url.hash || Buffer.byteLength(value, "utf8") > 4 * 1024)
    throw new McpBridgeError(`${label} is invalid`);
}

function assertCspOrigin(value: string, kind: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new McpBridgeError("MCP Apps CSP origin is invalid");
  }
  const protocol = kind === "connectDomains" ? /^(https:|wss:)$/u : /^https:$/u;
  if (
    !protocol.test(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.hostname.includes("*") ||
    Buffer.byteLength(value, "utf8") > 512
  )
    throw new McpBridgeError("MCP Apps CSP origin is invalid");
}

function decodeHtmlBlob(value: string): string {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value))
    throw new McpBridgeError("MCP App HTML blob is invalid");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(value, "base64"));
  } catch {
    throw new McpBridgeError("MCP App HTML blob is invalid");
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function assertStringBytes(label: string, value: string, maxBytes: number): void {
  if (Buffer.byteLength(value, "utf8") > maxBytes) throw new McpBridgeError(`${label} exceeds ${maxBytes} bytes`);
}

const require = createRequire(import.meta.url);
