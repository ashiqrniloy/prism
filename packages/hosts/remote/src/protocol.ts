import type { AgentEvent, AgentInspection, Decision, HostUiRequest, HostUiResponse, JsonObject, JsonValue, RunResult } from "@arnilo/prism";

export const REMOTE_PROTOCOL = "prism.remote/1";

/** Capabilities this protocol version knows. Unknown ones are dropped at negotiation. */
export const KNOWN_CAPABILITIES = ["hostUi", "hostUi.secret", "agentEvents", "settled.compact", "auth.refresh", "admin"] as const;

export type RemoteCapabilityName = (typeof KNOWN_CAPABILITIES)[number];

export type RemoteCapabilities = { readonly [K in RemoteCapabilityName]?: boolean };

/** Client → server requests. */
export const CLIENT_METHODS = [
  "initialize",
  "sessions.open",
  "sessions.close",
  "sessions.list",
  "sessions.resume",
  "sessions.continue",
  "sessions.messages",
  "run",
  "steer",
  "abort",
  "commands.list",
  "commands.run",
  "inspect",
  "models.list",
  "auth.refresh",
  "admin.runs.list",
  "admin.runs.abort",
] as const;

/** Server → client notifications. */
export const SERVER_NOTIFICATIONS = ["run.event", "run.event.omitted", "run.settled", "agent.event", "reauth_required"] as const;

/** Server → client requests. */
export const SERVER_REQUESTS = ["hostUi.request"] as const;

export type RemoteClientMethod = (typeof CLIENT_METHODS)[number];

/** The `RunOptions` subset a client may send. Anything else is rejected with `invalid_params`. */
export interface RemoteRunOptions {
  readonly metadata?: JsonObject;
  readonly limits?: JsonObject;
  readonly interactive?: boolean;
}

export interface InitializeParams {
  readonly protocol: string;
  readonly capabilities?: RemoteCapabilities;
  /** The client's inbound frame limit. The server bounds every frame it sends to the smaller of this and its own `maxFrameBytes`. */
  readonly maxFrameBytes?: number;
}

export interface InitializeResult {
  readonly protocol: typeof REMOTE_PROTOCOL;
  readonly endpointId: string;
  readonly capabilities: RemoteCapabilities;
  readonly agent: {
    readonly id: string;
    readonly name: string;
    readonly tools: readonly JsonObject[];
    readonly skills: readonly JsonObject[];
    /** Present unless `ServeAgentOptions.authorize` refuses `inspect` for this connection. */
    readonly inspection?: AgentInspection;
  };
}

/** One active run of a served agent, as `admin.runs.list` answers it. */
export interface RemoteRunSummary {
  readonly runId: string;
  readonly sessionId: string;
  /** Absent on a connection without `authenticate`. */
  readonly principalId?: string;
  readonly principalKind?: string;
  readonly status: "running" | "aborting";
  /** ISO time the server admitted the run. */
  readonly startedAt: string;
  readonly traceId?: string;
}

export interface RemoteMethods {
  initialize: { params: InitializeParams; result: InitializeResult };
  /** `parent` accepts only `SessionParentLink` string fields (`sessionId`, `agentId`, `workflowRunId`, `delegationId`) ≤ `MAX_SESSION_LINK_ID_LENGTH`. */
  "sessions.open": { params: { id?: string; create?: boolean; parent?: JsonObject }; result: { sessionId: string; leafId?: string } };
  "sessions.close": { params: { sessionId: string }; result: null };
  /** `query` accepts only documented `SessionListQuery` filter and pagination keys; client ownership keys are dropped in favor of the server's scope. */
  "sessions.list": { params: { query?: JsonObject }; result: JsonValue };
  /** `decisions` accepts only `approvalId` (≤ 256), `outcome`, `reason` (≤ 2 KiB), `elicitation` (pending elicitation only), and `modifiedArguments` only when `ServeAgentOptions.allowModifiedArguments: true`. */
  "sessions.resume": { params: { sessionId: string; decisions: readonly Decision[] }; result: { runId: string } };
  /** `Session.continue` over the wire: a run with no new input on a branch that owes a model turn. Same `options` subset as `run`. */
  "sessions.continue": { params: { sessionId: string; options?: RemoteRunOptions }; result: { runId: string } };
  "sessions.messages": { params: { sessionId: string }; result: { messages: readonly JsonObject[] } };
  run: { params: { sessionId: string; input: JsonValue; options?: RemoteRunOptions }; result: { runId: string } };
  /** `options` accepts only `{ softInterrupt?: boolean }`. */
  steer: { params: { sessionId: string; input: JsonValue; options?: JsonObject }; result: null };
  abort: { params: { sessionId: string; reason?: string }; result: null };
  "commands.list": { params: Record<string, never>; result: JsonValue };
  "commands.run": { params: { name: string; args?: JsonValue; sessionId?: string }; result: JsonValue };
  inspect: { params: Record<string, never>; result: AgentInspection };
  "models.list": { params: Record<string, never>; result: JsonValue };
  /** Present when the connection's credential has an `authenticate`. `token` replaces the connection's bearer credential. */
  "auth.refresh": { params: { token: string }; result: { expiresAt?: string } };
  /** Present only with `ServeAgentOptions.authorizeAdmin`. `principal` filters by principal id. */
  "admin.runs.list": {
    params: { principal?: string; sessionId?: string; status?: RemoteRunSummary["status"] };
    result: { runs: readonly RemoteRunSummary[] };
  };
  "admin.runs.abort": { params: { runId: string }; result: null };
}

export interface RemoteNotifications {
  "run.event": { sessionId: string; runId: string; event: AgentEvent };
  /** Sent in place of a `run.event` whose frame would exceed the bound. `bytes` is the size of the frame not sent. */
  "run.event.omitted": { sessionId: string; runId: string; type: string; bytes: number };
  /**
   * The run's outcome, always sent. With `settled.compact` (or when the full result exceeds the bound) `text`, `content`
   * and `messages` are left out: the client rebuilds them from `message` and the events it received. If even that exceeds
   * the bound, `message` is left out too and `truncated: true` is set.
   */
  "run.settled": { sessionId: string; runId: string; result: RunResult & { readonly truncated?: true } };
  "agent.event": { event: AgentEvent };
  /** The connection's credential expires at `expiresAt`; refresh with `auth.refresh` before then or it closes. */
  reauth_required: { expiresAt: string };
}

export interface HostUiRequestParams {
  readonly sessionId?: string;
  readonly approvalId?: string;
  readonly request: HostUiRequest;
}

export type HostUiRequestResult = HostUiResponse;

/** Parses `prism.remote/<major>`. Only major 1 is supported. */
export function isSupportedProtocol(value: unknown): boolean {
  return value === REMOTE_PROTOCOL;
}

/** Keeps only capabilities this protocol knows and the peer set to `true`. */
export function knownCapabilities(value: unknown): RemoteCapabilities {
  const out: Record<string, boolean> = {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) return out;
  for (const name of KNOWN_CAPABILITIES) {
    if ((value as Record<string, unknown>)[name] === true) out[name] = true;
  }
  return out;
}
