import { JsonObject, MediaHostnameResolver, ToolDefinition, ToolEffectDeclaration, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import type { Transport } from "@modelcontextprotocol/client";
import type { McpClientAuthOptions } from "./auth.js";
import { AgentIdentity } from "@arnilo/prism-extensions/governance";
export interface McpStdioTransport {
  readonly type: "stdio";
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly stderr?: "inherit" | "pipe" | "ignore" | "overlapped";
}

export interface McpStreamableHttpTransport {
  readonly type: "streamable-http";
  readonly url: string;
  /** Exact origins allowed for the initial endpoint and every session/reconnect request. */
  readonly allowedOrigins: readonly string[];
  /** Permit plaintext only when every resolved address is loopback. */
  readonly allowLoopbackHttp?: boolean;
  readonly maxResponseBytes?: number;
  readonly requestInit?: RequestInit;
  readonly sessionId?: string;
  /** Test/host DNS seam; every returned address is still validated and one address is pinned. */
  readonly resolveHostname?: MediaHostnameResolver;
  /** Optional OAuth client integration (RFC 9728 discovery, PKCE, refresh, RFC 8707 binding). */
  readonly auth?: McpClientAuthOptions;
}

export interface McpRawTransport {
  readonly type: "raw";
  readonly transport: Transport;
}

export type McpTransportConfig = McpStdioTransport | McpStreamableHttpTransport | McpRawTransport;

/** A host-configured MCP server binding. `identity`, when supplied, must match the session identity. */
export interface ConnectedAppBinding {
  readonly appId: string;
  readonly serverId: string;
  readonly transport: McpTransportConfig;
  /** Exact remote MCP tool names to expose; omission exposes every bridged tool. */
  readonly allowTools?: readonly string[];
  /** Per-binding classification, which overrides the session policy when set. */
  readonly effect?: McpToolEffectPolicy;
  readonly identity?: AgentIdentity;
}

/** Required host admission gate for each connected-app transport. */
export type ConnectedAppSelect = (binding: ConnectedAppBinding & { readonly identity: AgentIdentity }) => boolean | Promise<boolean>;

export interface CreateConnectedAppSessionOptions {
  readonly identity: AgentIdentity;
  readonly select: ConnectedAppSelect;
  /** Shared remote-tool policy; omission preserves the bridge mutation default. */
  readonly effect?: McpToolEffectPolicy;
  /** Test seam; production callers use `connectMcpTools`. */
  readonly connect?: (options: ConnectMcpToolsOptions) => Promise<McpToolBridge>;
  /** Defaults to 8; values above 32 are rejected. */
  readonly maxApps?: number;
}

export interface ConnectedAppSession {
  bind(binding: ConnectedAppBinding): Promise<void>;
  unbind(appId: string): Promise<void>;
  list(): readonly { readonly appId: string; readonly serverId: string; readonly tools: readonly string[] }[];
  tools(): readonly ToolDefinition[];
  refresh(): Promise<void>;
  close(): Promise<void>;
}

/** RFC 9728 OAuth 2.0 protected-resource metadata advertised by a Prism MCP server. */
export interface McpProtectedResource {
  /** Authorization server URL(s) clients must use (RFC 8414 discovery target). */
  readonly authorizationServers: readonly string[];
  /** RFC 8707 resource indicator; usually the MCP server's own URL. */
  readonly resource?: string;
  /** Scope values the server may require. */
  readonly scopesSupported?: readonly string[];
}

export type AttachMcpToolBridgeOptions = Omit<ConnectMcpToolsOptions, "transport">;

export interface McpUiResourceMetadata {
  readonly csp?: Readonly<{
    readonly connectDomains?: readonly string[];
    readonly resourceDomains?: readonly string[];
    readonly frameDomains?: readonly string[];
    readonly baseUriDomains?: readonly string[];
  }>;
  readonly permissions?: Readonly<{
    readonly camera?: true;
    readonly microphone?: true;
    readonly geolocation?: true;
    readonly clipboardWrite?: true;
  }>;
  /** Advisory only. Hosts select sandbox origins; this value never controls one. */
  readonly domain?: string;
  readonly prefersBorder?: boolean;
}

export interface McpAppTool {
  readonly name: string;
  readonly prismName: string;
  readonly description?: string;
  readonly inputSchema: JsonObject;
  readonly resourceUri?: string;
  readonly visibility: readonly ("model" | "app")[];
}

export interface McpAppResource {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType: "text/html;profile=mcp-app";
  readonly html: string;
  readonly ui?: McpUiResourceMetadata;
}

export interface McpAppsBridge {
  readonly serverId: string;
  readonly negotiated: true;
  /** Includes app-only tools. `McpToolBridge.tools` contains model-visible tools only. */
  readonly tools: readonly McpAppTool[];
  listResources(): Promise<readonly Omit<McpAppResource, "html">[]>;
  readResource(uri: string): Promise<McpAppResource>;
  /** App calls remain host-approved; this method performs no retries or effect recovery. */
  callTool(name: string, args: JsonObject, context: ToolExecutionContext): Promise<ToolResult>;
}

export interface McpToolEffectPolicyInput {
  /** Exact host-configured server/tool selector; remote descriptions and annotations are excluded. */
  readonly serverId: string;
  readonly remoteName: string;
}

/** Host review classifies remote tools. Omission is deliberately nonrecoverable. */
export type McpToolEffectPolicy = (input: McpToolEffectPolicyInput) => ToolEffectDeclaration | undefined;

export interface ConnectMcpToolsOptions {
  readonly serverId: string;
  readonly transport: McpTransportConfig;
  readonly namePrefix?: string;
  /** Host-owned remote tool policy; unclassified tools remain external and unsupported. */
  readonly effect?: McpToolEffectPolicy;
  /** Explicitly negotiate `io.modelcontextprotocol/ui`; false/omitted preserves normal MCP behavior. */
  readonly mcpApps?: boolean;
  /**
   * Client-side protocol-era negotiation for bridge-owned clients.
   *
   * - `"auto"` (default): probe the server with `server/discover` once at connect; definitive
   *   modern evidence selects the 2026-07-28 era, anything unrecognized falls back to the plain
   *   2025 legacy `initialize` handshake. Adds one bounded discovery probe per connection.
   * - `"legacy"`: no probe; byte-identical 2025 connect sequence.
   * - `{ pin: "2026-07-28" }`: modern era at exactly the pinned revision; anything else fails loudly.
   */
  readonly protocolVersion?: McpProtocolNegotiation;
  readonly listCacheTtlMs?: number;
  /** Per-request timeout (default 60 000); each progress notification on a tool call resets it. */
  readonly callTimeoutMs?: number;
  /** Absolute bound on one tool call regardless of progress (default `max(300_000, callTimeoutMs)`). */
  readonly maxCallTimeMs?: number;
  /** Bounds `connect` and the first `tools/list` only (default `callTimeoutMs`). */
  readonly connectTimeoutMs?: number;
  readonly maxResultBytes?: number;
  readonly maxListPages?: number;
  readonly maxTools?: number;
  readonly maxCursorBytes?: number;
  readonly maxToolNameBytes?: number;
  readonly maxToolDescriptionBytes?: number;
  readonly maxToolSchemaBytes?: number;
  readonly maxTotalToolSchemaBytes?: number;
  readonly maxJsonDepth?: number;
  readonly maxJsonProperties?: number;
  readonly signal?: AbortSignal;
  /**
   * Called once when the connection drops without `close()`: a stdio child exits, or an HTTP request fails
   * with a closed connection, a network error, or a 404 session expiry. The bridge is closed by then
   * (`isClosed` is true whether or not this is set).
   */
  readonly onConnectionLost?: (error: unknown) => void;
  /**
   * Called after a refresh whose listing changed a tool the bridge already listed: its schema, effect,
   * description, title or annotations. Gets the remote tool names, sorted. Calls through the old definition
   * are refused with "MCP tool definition changed".
   */
  readonly onToolsChanged?: (remoteNames: readonly string[]) => void;
}

/** Protocol-era negotiation selector (see {@linkcode ConnectMcpToolsOptions.protocolVersion}). */
export type McpProtocolNegotiation = "legacy" | "auto" | { readonly pin: string };

/**
 * A host-approved filesystem root. Deprecated with the `roots` capability in MCP 2026-07-28 (SEP-2577).
 * @deprecated Server-to-client `roots/list` is deprecated in MCP 2026-07-28 and remains in the spec for at least twelve months; prefer explicit tool arguments for host-owned state. Kept for existing legacy callers.
 */
export interface McpRoot {
  readonly uri: string;
  readonly name?: string;
}
/** @deprecated Server-to-client sampling is deprecated in MCP 2026-07-28 (SEP-2577); kept for legacy compatibility only. */
export interface PrismMcpSamplingRequest {
  readonly params: unknown;
  readonly signal: AbortSignal;
}
export interface PrismMcpElicitationRequest {
  readonly params: unknown;
  readonly signal: AbortSignal;
}
/** Host callback may return this marker; accepted elicitation fails closed without it. Marker is removed before protocol output. */
export interface PrismMcpElicitationResult extends Readonly<Record<string, unknown>> {
  readonly action: "accept" | "decline" | "cancel";
  readonly humanInteraction?: true;
}

export interface ConnectMcpCapabilitiesOptions extends ConnectMcpToolsOptions {
  /**
   * Host-approved filesystem roots for server-to-client `roots/list`.
   * @deprecated Deprecated in MCP 2026-07-28 (SEP-2577) and retained only for existing legacy callers; prefer explicit tool arguments. Prism MCP adds nothing on this surface.
   */
  readonly roots?: () => readonly McpRoot[] | Promise<readonly McpRoot[]>;
  /**
   * Host-owned sampling (model/credentials stay with the host) for server-to-client `sampling/createMessage`.
   * @deprecated Deprecated in MCP 2026-07-28 (SEP-2577) and retained only for existing legacy callers; prefer host-side model calls exposed as tools. Prism MCP adds nothing on this surface.
   */
  readonly sampling?: (request: PrismMcpSamplingRequest) => unknown | Promise<unknown>;
  /** Active capability: form/URL elicitation, fulfilled through SDK MRTR auto-fulfilment on the modern era and direct server-to-client dispatch on legacy. */
  readonly elicitation?: (request: PrismMcpElicitationRequest) => unknown | Promise<unknown>;
  /** Maximum multi-round-trip (MRTR) fulfilment rounds per operation when a modern server answers `input_required`. Default 10. */
  readonly maxMrtrRounds?: number;
  readonly maxCapabilityBytes?: number;
  /** Pages one `resources/list`, `resources/templates/list` or `prompts/list` may take. Default 20. */
  readonly maxCapabilityPages?: number;
  /** Items one of those lists may return in all. Default 500. */
  readonly maxCapabilityItems?: number;
}

/** Options of one resource or prompt request. */
export interface McpCapabilityRequestOptions {
  /** Ends the wait. A listing other callers share keeps going for them. */
  readonly signal?: AbortSignal;
}

/**
 * Resources and prompts beside the tools. The three lists are kept for `listCacheTtlMs`, and dropped by the
 * server's list-changed notification or `refresh()`. Each request is bounded by `callTimeoutMs`.
 */
export interface McpCapabilityBridge extends McpToolBridge {
  readonly serverVersion?: Readonly<{ name: string; version: string }>;
  readonly serverCapabilities: Readonly<Record<string, unknown>>;
  listResources(options?: McpCapabilityRequestOptions): Promise<readonly unknown[]>;
  /** The server's `resources/templates/list`; empty when the server does not implement it. */
  listResourceTemplates(options?: McpCapabilityRequestOptions): Promise<readonly unknown[]>;
  readResource(uri: string, options?: McpCapabilityRequestOptions): Promise<unknown>;
  listPrompts(options?: McpCapabilityRequestOptions): Promise<readonly unknown[]>;
  getPrompt(name: string, args?: Readonly<Record<string, string>>, options?: McpCapabilityRequestOptions): Promise<unknown>;
}

export interface McpToolBridge {
  readonly tools: readonly ToolDefinition[];
  /** Negotiated protocol era after connect: `"modern"` (2026-07-28+) or `"legacy"` (2025-era initialize). */
  readonly protocolEra?: "legacy" | "modern";
  /** Negotiated protocol revision (e.g. `"2025-11-25"` legacy, `"2026-07-28"` modern). */
  readonly protocolVersion?: string;
  /** Present only when `mcpApps: true` negotiated the MCP Apps extension. */
  readonly apps?: McpAppsBridge;
  readonly isClosed?: boolean;
  /**
   * `sha256:<hex>` over each listed tool's definition, by remote name, from the last listing. The same definition
   * gives the same digest after a restart, whatever order the server writes its schema keys in.
   */
  readonly toolDigests?: ReadonlyMap<string, string>;
  refresh(): Promise<void>;
  close(): Promise<void>;
}

export class McpUnsupportedCapabilityError extends Error {
  readonly code = "ERR_PRISM_MCP_UNSUPPORTED_CAPABILITY";
  constructor(readonly capability: string) {
    super(`Unsupported MCP capability: ${capability}`);
    this.name = "McpUnsupportedCapabilityError";
  }
}

export class McpBridgeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "McpBridgeError";
  }
}

export class McpToolNameCollisionError extends McpBridgeError {
  constructor(
    public readonly prefixedName: string,
    public readonly remoteName: string,
  ) {
    super(`MCP tool name collision: ${prefixedName} (remote tool ${remoteName})`);
    this.name = "McpToolNameCollisionError";
  }
}

export class McpBridgeClosedError extends McpBridgeError {
  constructor() {
    super("MCP bridge is closed");
    this.name = "McpBridgeClosedError";
  }
}
