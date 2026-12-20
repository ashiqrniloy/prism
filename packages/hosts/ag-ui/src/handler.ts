import { type AGUIEvent, type AgentCapabilities, EventType, type Interrupt } from "@ag-ui/core";
import { AgentCapabilitiesSchema, EventSchemas } from "@ag-ui/core/schemas";
import {
  type Agent,
  type AgentEvent,
  type ApprovalOutcome,
  type Decision,
  isSessionNotFound,
  type Message,
  type OwnershipScope,
  resolveCeilings,
  runStateBounds,
  type SecretRedactor,
  type Session,
} from "@arnilo/prism";
import type { McpToolBridge } from "@arnilo/prism-extensions/mcp";
import {
  BodyReadError,
  createSessionRegistry,
  createSseWriter,
  type PendingSuspension,
  pendingFromRunSuspended,
  pendingFromSuspension,
  RegistryError,
  readBoundedBody,
} from "@arnilo/prism-hosts/kit";
import type { AgUiA2UiOptions } from "./a2ui.js";
import { type AgUiEventMapperOptions, createAgUiEventMapper } from "./ag-ui-mapper.js";
import { AgUiError } from "./errors.js";
import { assertBoundedJson, defaultAgUiInput, type ParsedAgUiInput, parseAgUiInput } from "./input.js";
import { type AgUiLimitOptions, type ResolvedAgUiLimits, resolveAgUiLimits } from "./limits.js";
import type { AgUiProjection } from "./projection.js";
import type { CoWorkReplay } from "./replay.js";
import type { AgUiAuthorization, CoWorkContext } from "./types.js";

const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
};

/** Bytes of one resume payload (`{ outcome }`), a wire field; the decision count is bounded by the kernel's pending decisions. */
const MAX_RESUME_PAYLOAD_BYTES = 64 * 1024;
const APPROVAL_OUTCOMES: ReadonlySet<string> = new Set(["allow_once", "allow_for_run", "reject_once", "reject_for_run"]);

export interface AgUiAuthorizationInput {
  readonly request: Request;
  readonly threadId: string;
  readonly runId: string;
  readonly signal: AbortSignal;
}

/** Host-approved client tool declaration. It is never converted to a Prism ToolDefinition by this adapter. */
export interface AgUiFrontendToolHandoff {
  readonly name: string;
  readonly execution: "client";
}

export interface AgUiFrontendToolPolicyInput<Authorization> {
  readonly request: ParsedAgUiInput;
  readonly authorization: Authorization;
  readonly signal: AbortSignal;
}

export interface AgUiInputProjection {
  /** Host-selected Prism input. Preserve message/tool-result IDs in `Message.id`/content when continuing a client tool. */
  readonly messages: string | Message | readonly Message[];
  /** Host-selected client-side tool handoff list. Names must be a subset of request tools. */
  readonly frontendTools?: readonly AgUiFrontendToolHandoff[];
}

export interface AgUiInputProjectorInput<Authorization> extends AgUiFrontendToolPolicyInput<Authorization> {
  readonly frontendTools: readonly AgUiFrontendToolHandoff[];
  /** Present only when `a2ui` is configured; actions remain untrusted until the host accepts them. */
  readonly a2uiActions?: readonly import("./a2ui.js").AgUiA2UiAction[];
}

/** Optional full-input adapter. Omit it to keep legacy last-text/default-deny behavior. */
export interface AgUiInputOptions<Authorization> {
  readonly project?: (
    input: AgUiInputProjectorInput<Authorization>,
  ) => AgUiInputProjection | undefined | Promise<AgUiInputProjection | undefined>;
  /** Explicitly accepts client-side tool handoffs; omitted means all frontend tools are denied. */
  readonly frontendTools?: (
    input: AgUiFrontendToolPolicyInput<Authorization>,
  ) => readonly AgUiFrontendToolHandoff[] | undefined | Promise<readonly AgUiFrontendToolHandoff[] | undefined>;
}

/** Who owns the two client-supplied fields a browser must never decide: its `state` projection and its `tools` list. */
export interface AgUiInputPolicyOptions {
  /**
   * `"honor"` keeps today's behavior: the validated `state`/`tools` reach `input.project`. `"ignore"` validates the same
   * envelope for shape and bounds, then discards both fields, so input comes only from the server session and projector.
   */
  readonly clientState: "honor" | "ignore";
}

export interface AgUiPreparedInput {
  readonly messages: string | Message | readonly Message[];
  readonly frontendTools: readonly AgUiFrontendToolHandoff[];
  /** Host-reviewed remote MCP tools. `sessionFactory` decides how to combine them with local tools. */
  readonly serverTools: readonly McpToolBridge["tools"][number][];
  /** `"ignore"` means client-supplied `state`/`tools` were validated then discarded before this payload was built. */
  readonly clientState: "honor" | "ignore";
}

export interface AgUiHandler {
  (request: Request): Promise<Response>;
  /** Schema-validated snapshot; unsupported transports are never advertised. */
  readonly capabilities: AgentCapabilities;
  /** Closes every thread session handle the handler holds (a running one is aborted); later requests answer 503. */
  close(): Promise<void>;
}

export interface CreateAgUiHandlerOptions<Authorization extends AgUiAuthorization = AgUiAuthorization> {
  /** Per-request gate. Omitted (or returning false) denies the request before any session is opened. */
  readonly authorize?: (input: AgUiAuthorizationInput) => Authorization | false | Promise<Authorization | false>;
  /** Host capability declaration, narrowed to implemented handler/projector features. */
  readonly capabilities?: AgentCapabilities;
  readonly redactor?: SecretRedactor;
  readonly projection?: AgUiProjection;
  /** Opt-in A2UI painting middleware. Absent keeps byte-identical behavior. */
  readonly a2ui?: AgUiA2UiOptions;
  /** Resolves thread/artifact/identity co-work context from an authorized request. */
  readonly coWorkContext?: (input: ParsedAgUiInput, authorization: Authorization) => CoWorkContext | undefined;
  /** Optional durable co-work source; one bounded page is projected after the run stream. */
  readonly coWork?: CoWorkReplay<Authorization>;
  readonly limits?: AgUiLimitOptions;
}

/**
 * Framework-free, host-authorized AG-UI Web handler over one Prism `Agent`.
 * A request's `threadId` selects the session; a suspended run ends in an AG-UI interrupt
 * that a later `resume` request continues through `session.resume`.
 */
export function createAgUiHandler<Authorization extends AgUiAuthorization = AgUiAuthorization>(
  agent: Agent,
  options: CreateAgUiHandlerOptions<Authorization> = {},
): AgUiHandler {
  const limits = resolveAgUiLimits(options.limits);
  const capabilities = resolveAgUiCapabilities(options);
  const bounds = runStateBounds(resolveCeilings(agent.config?.ceilings));
  const threads = createThreadRegistry(agent, limits);
  const handler = async (request: Request): Promise<Response> => {
    const owned = requestSignal(request, limits.requestTimeoutMs);
    let lease: ThreadLease | undefined;
    try {
      if (request.method !== "POST") return complete(owned, failure(405, "ERR_PRISM_AG_UI_METHOD", "Method not allowed"));
      if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
        return complete(owned, failure(415, "ERR_PRISM_AG_UI_CONTENT_TYPE", "Content-Type must be application/json"));
      }
      const parsed = parseAgUiInput(await readJson(request, limits.maxRequestBytes, owned.signal), limits);
      const authorization = await options.authorize?.({
        request,
        threadId: parsed.threadId,
        runId: parsed.parentRunId ?? parsed.runId,
        signal: owned.signal,
      });
      if (!authorization) return complete(owned, failure(403, "ERR_PRISM_AG_UI_FORBIDDEN", "Forbidden"));
      if (parsed.resume.length > 0) {
        // The interrupts come from the thread's durable suspension (HP-06), so a resume works after a restart or on
        // another replica. The batch is resolved before the stream opens, so a stale or malformed interrupt is a 400.
        lease = await threads.acquire(parsed.threadId, authorization.ownership, false);
        const decisions = readResumeDecisions(parsed, pendingFromSuspension(await lease.session.entries(), bounds));
        const context = { session: lease.session, input: parsed, authorization, options, limits, signal: owned.signal };
        return sse(withCoWork(context, mapped(context, lease.session.resume(decisions, runOptionsFor(context)))), owned, limits, lease);
      }
      const prompt = defaultAgUiInput(parsed, limits);
      lease = await threads.acquire(parsed.threadId, authorization.ownership, true);
      const context = { session: lease.session, input: parsed, authorization, options, limits, signal: owned.signal };
      return sse(withCoWork(context, mapped(context, lease.session.stream(prompt, runOptionsFor(context)))), owned, limits, lease);
    } catch (error) {
      lease?.release();
      owned.dispose();
      return errorResponse(error);
    }
  };
  return Object.assign(handler, { capabilities, close: threads.close });
}

interface ThreadLease {
  readonly session: Session;
  /** Returns the handle to the registry; idempotent. */
  readonly release: () => void;
}

/**
 * One session handle per thread and owning scope (plan 247 Task 4, HP-01), so a thread's per-session package state
 * survives across requests. A request leases the handle for its stream; an idle handle is closed after
 * `idleSessionMs`, and at `maxOpenSessions` the least recently used idle one makes room. The kit registry
 * (plan 262 Task 3) holds the handles: one timer per handler.
 */
function createThreadRegistry(agent: Agent, limits: ResolvedAgUiLimits) {
  const registry = createSessionRegistry<string, Session>({
    idleMs: limits.idleSessionMs,
    maxOpen: limits.maxOpenSessions,
    close: async (session, { held }) => {
      if (held) session.abort("AG-UI thread session closed");
      await session.close();
    },
  });
  return {
    async acquire(threadId: string, ownership: OwnershipScope | undefined, create: boolean): Promise<ThreadLease> {
      const scope = JSON.stringify([ownership?.tenantId ?? null, ownership?.accountId ?? null, ownership?.userId ?? null]);
      const key = JSON.stringify([threadId, scope]);
      let session: Session;
      try {
        session = await registry.acquire(key, scope, () => agent.session({ id: threadId, ...(create ? { create: true } : {}), ownership }));
      } catch (error) {
        if (!(error instanceof RegistryError)) throw error;
        if (error.reason === "busy") throw new AgUiError("ERR_PRISM_AG_UI_BUSY", "Thread has a request in progress");
        if (error.reason === "full") throw new AgUiError("ERR_PRISM_AG_UI_OVERLOADED", "Too many open thread sessions");
        throw new AgUiError("ERR_PRISM_AG_UI_CLOSED", "AG-UI handler is closed");
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        registry.release(key, session);
      };
      return { session, release };
    },
    close: (): Promise<void> => registry.closeAll(),
  };
}

/** Creates the validated declaration attached to every handler. */
export function resolveAgUiCapabilities<Authorization extends AgUiAuthorization = AgUiAuthorization>(
  options: Pick<CreateAgUiHandlerOptions<Authorization>, "capabilities" | "projection">,
): AgentCapabilities {
  const parsed = AgentCapabilitiesSchema.safeParse(options.capabilities ?? {});
  if (!parsed.success) throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "Invalid AG-UI capability declaration");
  const requested = parsed.data;
  if (requested.transport?.websocket || requested.transport?.httpBinary || requested.transport?.pushNotifications) {
    throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "Unsupported AG-UI transport was declared");
  }
  if (requested.state?.snapshots && !options.projection?.state && !options.projection?.stateSnapshot) {
    throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "state snapshots require a state projector");
  }
  if (requested.state?.deltas && !options.projection?.stateDelta) {
    throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "state deltas require projection.stateDelta");
  }
  if (
    (requested.reasoning?.supported || requested.reasoning?.streaming || requested.reasoning?.encrypted) &&
    !options.projection?.reasoning
  ) {
    throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "reasoning capability requires projection.reasoning");
  }
  return AgentCapabilitiesSchema.parse({
    ...requested,
    transport: { ...requested.transport, streaming: true, resumable: false },
    state:
      requested.state || options.projection?.state || options.projection?.stateSnapshot || options.projection?.stateDelta
        ? {
            ...requested.state,
            snapshots: requested.state?.snapshots ?? Boolean(options.projection?.state || options.projection?.stateSnapshot),
            deltas: requested.state?.deltas ?? Boolean(options.projection?.stateDelta),
          }
        : undefined,
    reasoning:
      requested.reasoning || options.projection?.reasoning
        ? {
            ...requested.reasoning,
            supported: requested.reasoning?.supported ?? Boolean(options.projection?.reasoning),
            streaming: requested.reasoning?.streaming ?? Boolean(options.projection?.reasoning),
          }
        : undefined,
    // Approvals are the handler's run driver: a suspended run always ends in an interrupt.
    humanInTheLoop: {
      ...requested.humanInTheLoop,
      supported: true,
      approvals: true,
      interrupts: true,
      approveWithEdits: requested.humanInTheLoop?.approveWithEdits ?? false,
    },
  });
}

/** One request's state, threaded through the run, resume, mapping and co-work steps. */
interface RequestContext<Authorization extends AgUiAuthorization> {
  readonly session: Session;
  readonly input: ParsedAgUiInput;
  readonly authorization: Authorization;
  readonly options: CreateAgUiHandlerOptions<Authorization>;
  readonly limits: ResolvedAgUiLimits;
  readonly signal: AbortSignal;
}

/**
 * The session-run options of a first run and a resume (HP-12): the same non-interactive approval path, so a second
 * approval in a resumed run suspends again, and the same bounded, coalescing event queue.
 */
function runOptionsFor<Authorization extends AgUiAuthorization>(
  context: RequestContext<Authorization>,
): NonNullable<Parameters<Session["stream"]>[1]> {
  return {
    ownership: context.authorization.ownership,
    redactor: context.options.redactor,
    signal: context.signal,
    interactive: false,
    maxQueuedEvents: context.limits.maxQueuedEvents,
    overflow: "coalesce",
  };
}

/** The interrupt id of a suspension's decision: stable across processes, so the stored suspension re-derives it. */
function interruptIdOf(runId: string, version: number, index: number): string {
  return `${runId}:${version}:${index}`;
}

/** One `ResumeEntry` per interrupt of the stored suspension; an unknown, stale or repeated id fails before any session resume. */
function readResumeDecisions(input: ParsedAgUiInput, suspension: PendingSuspension | undefined): readonly Decision[] {
  const approvals = new Map(
    suspension?.pending.map((decision, index) => [interruptIdOf(suspension.runId, suspension.version, index), decision.approvalId]),
  );
  const decisions: Decision[] = [];
  const seen = new Set<string>();
  for (const entry of input.resume) {
    if (entry.status !== "resolved" && entry.status !== "cancelled") {
      throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "Resume status is invalid");
    }
    const approvalId = approvals.get(entry.interruptId);
    if (approvalId === undefined || seen.has(entry.interruptId)) {
      throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "Resume does not match the pending interrupt");
    }
    seen.add(entry.interruptId);
    if (entry.status === "cancelled") {
      decisions.push({ approvalId, outcome: "reject_once" });
      continue;
    }
    decisions.push({ approvalId, outcome: readResumeOutcome(entry.payload) });
  }
  // Each decision matched a distinct pending interrupt, so the count is bounded by the agent's `ceilings.pendingDecisions`.
  if (decisions.length === 0) {
    throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "Resume decisions must be a non-empty bounded array");
  }
  return decisions;
}

/** A resolved payload is exactly `{ outcome: ApprovalOutcome }`. */
function readResumeOutcome(payload: unknown): ApprovalOutcome {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "Resume payload is invalid");
  }
  const row = payload as Record<string, unknown>;
  const keys = Object.keys(row);
  const text = JSON.stringify(row);
  if (keys.length !== 1 || keys[0] !== "outcome" || text === undefined || Buffer.byteLength(text, "utf8") > MAX_RESUME_PAYLOAD_BYTES) {
    throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "Resume payload is invalid");
  }
  if (typeof row.outcome !== "string" || !APPROVAL_OUTCOMES.has(row.outcome)) {
    throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "Resume payload is invalid");
  }
  return row.outcome as ApprovalOutcome;
}

async function* mapped<Authorization extends AgUiAuthorization>(
  context: RequestContext<Authorization>,
  source: AsyncIterable<AgentEvent>,
): AsyncGenerator<AGUIEvent> {
  const { session, input, options, limits, signal } = context;
  const mapper = mapperFor(context);
  const onAbort = () => session.abort(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  // A consumer that stops early (client disconnect) aborts the run; a suspension is a clean end.
  let settled = false;
  try {
    for await (const prismEvent of source) {
      yield* await mapper.map(prismEvent);
      if (prismEvent.type === "run.suspended") {
        yield interruptEvent(input, prismEvent, options, limits);
        settled = true;
        return;
      }
    }
    settled = true;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!settled) session.abort();
  }
}

function mapperFor<Authorization extends AgUiAuthorization>({ input, options, limits }: RequestContext<Authorization>) {
  const mapperOptions: AgUiEventMapperOptions = {
    redactor: options.redactor,
    projection: options.projection,
    limits,
    a2ui: options.a2ui,
    threadId: () => input.threadId,
    runId: () => input.runId,
  };
  return createAgUiEventMapper(mapperOptions);
}

/** Appends one bounded, redacted co-work page after the run stream. */
async function* withCoWork<Authorization extends AgUiAuthorization>(
  context: RequestContext<Authorization>,
  base: AsyncIterable<AGUIEvent>,
): AsyncGenerator<AGUIEvent> {
  yield* base;
  const { input, authorization, options, signal } = context;
  if (!options.coWork) return;
  const coWorkContext = options.coWorkContext?.(input, authorization) ?? { threadId: input.threadId };
  const mapper = mapperFor(context);
  const page = await options.coWork.page({ context: coWorkContext, authorization, signal });
  for (const event of page.events) yield* await mapper.mapCoWork(event);
}

/** One interrupt per pending decision; each carries the approval id, tool call, and redacted reason. */
function interruptEvent<Authorization extends AgUiAuthorization>(
  input: ParsedAgUiInput,
  eventValue: Extract<AgentEvent, { readonly type: "run.suspended" }>,
  options: CreateAgUiHandlerOptions<Authorization>,
  limits: ResolvedAgUiLimits,
): AGUIEvent {
  const interruption = options.redactor?.redact(eventValue.interruption) ?? eventValue.interruption;
  const decisions = pendingFromRunSuspended({ ...eventValue, interruption });
  if (decisions.length === 0 || decisions.length > limits.maxInputInterrupts) {
    throw new AgUiError("ERR_PRISM_AG_UI_EVENT", "Suspension carried no usable pending decisions");
  }
  const interrupts: readonly Interrupt[] = decisions.map((decision, index) => {
    const id = interruptIdOf(eventValue.runId, eventValue.version, index);
    const reason = boundedText(decision.reason || interruption.reason, limits.maxErrorBytes);
    return {
      id,
      reason,
      message: reason,
      ...(decision.toolCallId ? { toolCallId: decision.toolCallId } : {}),
      metadata: {
        approvalId: decision.approvalId,
        kind: decision.kind,
        ...(decision.scope.toolName ? { toolName: decision.scope.toolName } : {}),
      },
      responseSchema: {
        type: "object",
        additionalProperties: false,
        required: ["outcome"],
        properties: { outcome: { enum: ["allow_once", "allow_for_run", "reject_once", "reject_for_run"] } },
      },
    };
  });
  assertBoundedJson(interrupts, limits.maxStateBytes, limits, "interrupts");
  return event({
    type: EventType.RUN_FINISHED,
    threadId: input.threadId,
    runId: input.runId,
    outcome: { type: "interrupt", interrupts },
  });
}

function event(value: unknown): AGUIEvent {
  const parsed = EventSchemas.safeParse(value);
  if (!parsed.success) throw new AgUiError("ERR_PRISM_AG_UI_EVENT", "Invalid AG-UI event");
  return parsed.data;
}

function sse(
  source: AsyncIterable<AGUIEvent>,
  owned: ReturnType<typeof requestSignal>,
  limits: ResolvedAgUiLimits,
  lease: ThreadLease,
): Response {
  async function* frames(): AsyncGenerator<string> {
    let count = 0;
    let bytes = 0;
    for await (const value of source) {
      const data = JSON.stringify(value);
      const size = Buffer.byteLength(data) + 8; // "data: " + "\n\n"
      count += 1;
      bytes += size;
      if (size > limits.maxEventBytes || count > limits.maxStreamEvents || bytes > limits.maxStreamBytes) {
        yield JSON.stringify(event({ type: EventType.RUN_ERROR, message: "AG-UI stream limit exceeded", code: "ERR_PRISM_AG_UI_LIMIT" }));
        return;
      }
      yield data;
    }
  }
  // A response nobody reads (client gone, request timed out) never pulls again, so an abort ends the stream and
  // returns the thread's handle; a pull in progress ends it when it settles, so a reading client still gets that event.
  // The handle goes back only after the run's event source has ended.
  return createSseWriter({
    source: frames(),
    keepAliveMs: 0,
    signal: owned.signal,
    onError: () => JSON.stringify(event({ type: EventType.RUN_ERROR, message: "AG-UI stream failed", code: "ERR_PRISM_AG_UI_STREAM" })),
    onClose: async (sourceEnded) => {
      owned.dispose();
      try {
        await sourceEnded;
      } finally {
        lease.release();
      }
    },
  }).response({ headers: SSE_HEADERS });
}

async function readJson(request: Request, maxBytes: number, signal: AbortSignal): Promise<unknown> {
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBody(request, maxBytes, signal);
  } catch (error) {
    if (error instanceof BodyReadError && error.reason === "too_large")
      throw new AgUiError("ERR_PRISM_AG_UI_LIMIT", "Request exceeds maxRequestBytes");
    if (error instanceof BodyReadError && error.reason === "missing")
      throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "Request body is required");
    throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "Invalid JSON request body");
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new AgUiError("ERR_PRISM_AG_UI_INPUT", "Invalid JSON request body");
  }
}

function requestSignal(request: Request, timeoutMs: number) {
  const controller = new AbortController();
  const abort = () => controller.abort(request.signal.reason ?? new Error("request aborted"));
  if (request.signal.aborted) abort();
  else request.signal.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => controller.abort(new Error("request timed out")), timeoutMs);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timeout);
      request.signal.removeEventListener("abort", abort);
    },
  };
}

function isOwnershipScopeError(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "ERR_PRISM_OWNERSHIP_WIDEN";
}

function errorResponse(error: unknown): Response {
  if (isSessionNotFound(error) || isOwnershipScopeError(error)) {
    return failure(404, "ERR_PRISM_AG_UI_NOT_FOUND", "Session not found");
  }
  const known = error instanceof AgUiError;
  const status =
    known && error.code === "ERR_PRISM_AG_UI_FORBIDDEN"
      ? 403
      : known && error.code === "ERR_PRISM_AG_UI_NOT_FOUND"
        ? 404
        : known && error.code === "ERR_PRISM_AG_UI_LIMIT"
          ? 413
          : known && error.code === "ERR_PRISM_AG_UI_BUSY"
            ? 409
            : known && error.code === "ERR_PRISM_AG_UI_OVERLOADED"
              ? 429
              : known && error.code === "ERR_PRISM_AG_UI_CLOSED"
                ? 503
                : known
                  ? 400
                  : 500;
  const code = known ? error.code : "ERR_PRISM_AG_UI_INTERNAL";
  const message = known ? error.message : "Internal server error";
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function failure(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function complete(owned: ReturnType<typeof requestSignal>, response: Response): Response {
  owned.dispose();
  return response;
}

function boundedText(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let bytes = 0;
  let out = "";
  for (const char of value) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes - 3) break;
    bytes += size;
    out += char;
  }
  return `${out}…`;
}
