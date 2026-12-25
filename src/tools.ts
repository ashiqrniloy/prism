import { isJsonObject } from "./config.js";
import type {
  AgentEvent,
  ErrorInfo,
  JsonObject,
  OwnershipScope,
  RunLedger,
  ToolCallContent,
  ToolCallRecord,
  ToolCallStatus,
  ToolCapabilityKind,
  ToolDefinition,
  ToolEffectDeclaration,
  ToolEffectKey,
  ToolEffectRecord,
  ToolEffectStore,
  ToolExecutionContext,
  ToolExecutionMetadata,
  ToolRegistry,
  ToolResult,
} from "./contracts.js";
import { createId } from "./ids.js";
import { isRunControlError } from "./loop/dispatch.js";
import { errorToErrorInfo, redactRunLedgerRecord, redactSecrets, type SecretRedactor } from "./redaction.js";
import { assertCanRegister, type DuplicateRegistrationOptions } from "./registry-options.js";
import type { RunLimitTracker } from "./run-limits.js";
import { compileToolSchema } from "./packages/schema.js";
import { assertTrusted, type TrustPolicy } from "./security.js";
import { deriveToolEffectKey, ToolEffectError, toolEffectArgumentsHash } from "./tool-effects.js";
import { capToolResult, isResultRef, withoutResultRef } from "./tool-result-cap.js";
import type { ToolResultOffload } from "./tool-result-offload.js";
import { ignore } from "./util/ignore.js";

export interface ToolFilter {
  readonly allow?: readonly string[];
  readonly deny?: readonly string[];
}

export type ToolFilterInput = ToolFilter | readonly ToolFilter[];
export type ToolValidator = (
  tool: ToolDefinition,
  args: JsonObject,
  context: ToolExecutionContext,
) => undefined | string | ErrorInfo | Promise<undefined | string | ErrorInfo>;

export type ToolArgumentValidation = "schema" | "off";

export interface ToolArgumentValidationError {
  readonly path?: string;
  readonly message: string;
}

export interface ToolArgumentValidationResult {
  readonly ok: boolean;
  readonly errors?: readonly ToolArgumentValidationError[];
}

export interface ToolArgumentValidator {
  validate(schema: JsonObject, value: unknown): ToolArgumentValidationResult;
}

export interface ToolParameterValidatorOptions {
  /** When a tool omits `parameters`. Default `"allow"` preserves pre-validation behavior. */
  readonly missingSchema?: "allow" | "reject";
}

/** Wrap a schema adapter as the existing `ToolValidator` seam used by dispatch and the agent runtime. */
export function createToolParameterValidator(validator: ToolArgumentValidator, options: ToolParameterValidatorOptions = {}): ToolValidator {
  const missingSchema = options.missingSchema ?? "allow";
  return (tool, args) => {
    if (!tool.parameters) {
      if (missingSchema === "reject") return `Tool ${tool.name} has no parameters schema`;
      return undefined;
    }
    const result = validator.validate(tool.parameters, args);
    if (result.ok) return undefined;
    return formatToolArgumentValidationErrors(tool.name, result.errors);
  };
}

const MAX_ARGUMENT_ERROR_CHARS = 1024;

/**
 * The built-in argument check: `tool.parameters` in tolerant mode (see `compileToolSchema`). Returns
 * the failing paths with what each expected, never argument values, or `undefined` when the call may
 * run. A tool with no `parameters`, or with `validateArguments: false`, accepts any JSON object.
 */
export function checkToolArguments(tool: ToolDefinition, args: JsonObject): string | undefined {
  if (!tool.parameters || tool.validateArguments === false) return undefined;
  const errors = compileToolSchema(tool.parameters).validate(args);
  if (errors.length === 0) return undefined;
  const message = errors.map((error) => `${error.path}: ${error.message}`).join("; ");
  return message.length > MAX_ARGUMENT_ERROR_CHARS ? `${message.slice(0, MAX_ARGUMENT_ERROR_CHARS - 1)}…` : message;
}

function formatToolArgumentValidationErrors(toolName: string, errors?: readonly ToolArgumentValidationError[]): string {
  if (!errors?.length) return `Tool arguments failed validation: ${toolName}`;
  return errors.map((error) => (error.path ? `${error.path}: ${error.message}` : error.message)).join("; ");
}

export interface DispatchToolCallOptions {
  readonly call: ToolCallContent;
  readonly registry: ToolRegistry;
  readonly context: ToolExecutionContext;
  readonly filter?: ToolFilterInput;
  readonly validate?: ToolValidator;
  /**
   * Built-in argument check against `tool.parameters` (default `"schema"`). It runs before `validate`;
   * `"off"` skips it. A tool can opt out alone with `ToolDefinition.validateArguments: false`.
   */
  readonly validation?: ToolArgumentValidation;
  /** Adapter-specific policy check immediately before the tool side effect. */
  readonly beforeExecute?: (call: ToolCallContent, tool: ToolDefinition, context: ToolExecutionContext) => void | Promise<void>;
  readonly emit?: (event: AgentEvent) => void | Promise<void>;
  readonly secrets?: readonly (string | undefined)[];
  readonly trust?: TrustPolicy;
  readonly redactor?: SecretRedactor;
  readonly ledger?: RunLedger;
  /** Optional shared recovery store. Only declared optional/required effects use it. */
  readonly effectStore?: ToolEffectStore;
  readonly ownership?: OwnershipScope;
  /** The run's trace id, stamped on every tool-call ledger row when present. */
  readonly traceId?: string;
  /** Opaque host principal, passed through unchanged. */
  readonly principal?: import("./contracts-core/principal.js").Principal;
  /** Shared run tracker; direct hosts may supply one for their call scope. */
  readonly limitTracker?: RunLimitTracker;
}

export interface ToolRegistryOptions extends DuplicateRegistrationOptions {}

/** Every capability kind, used as the fail-closed default for a tool that declares no `effects`. */
export const ALL_TOOL_CAPABILITY_KINDS: readonly ToolCapabilityKind[] = Object.freeze([
  "read",
  "write",
  "execute",
  "network",
  "external",
] as const);

const TOOL_CAPABILITY_KIND_SET: ReadonlySet<string> = new Set(ALL_TOOL_CAPABILITY_KINDS);

export class ToolDefinitionError extends Error {
  constructor(
    readonly code: "ERR_PRISM_TOOL_EFFECTS",
    message: string,
  ) {
    super(message);
    this.name = "ToolDefinitionError";
  }
}

function assertToolEffects(tool: ToolDefinition): void {
  const effects = tool.effects;
  if (effects === undefined) return;
  if (!Array.isArray(effects)) {
    throw new ToolDefinitionError("ERR_PRISM_TOOL_EFFECTS", `Tool ${tool.name} effects must be an array of capability kinds`);
  }
  const seen = new Set<string>();
  for (const kind of effects) {
    if (typeof kind !== "string" || !TOOL_CAPABILITY_KIND_SET.has(kind)) {
      throw new ToolDefinitionError("ERR_PRISM_TOOL_EFFECTS", `Tool ${tool.name} has unknown capability kind ${JSON.stringify(kind)}`);
    }
    if (seen.has(kind)) {
      throw new ToolDefinitionError("ERR_PRISM_TOOL_EFFECTS", `Tool ${tool.name} repeats capability kind ${kind}`);
    }
    seen.add(kind);
  }
}

function assertToolTimeout(tool: ToolDefinition): void {
  const timeout = tool.timeoutMs;
  if (timeout === undefined) return;
  if (!Number.isSafeInteger(timeout) || timeout < 1) throw new TypeError(`Tool ${tool.name} timeoutMs must be a positive safe integer`);
}

function assertToolMaxCalls(tool: ToolDefinition): void {
  const max = tool.maxCallsPerRun;
  if (max === undefined) return;
  if (!Number.isSafeInteger(max) || max < 1) throw new TypeError(`Tool ${tool.name} maxCallsPerRun must be a positive safe integer`);
}

/**
 * Capabilities reported to `tool.call` hooks. A tool with no `effects` resolves to all kinds, so a
 * missing annotation never widens what an effects-based policy allows.
 */
export function resolveToolEffects(tool: ToolDefinition): readonly ToolCapabilityKind[] {
  return tool.effects ?? ALL_TOOL_CAPABILITY_KINDS;
}

export function createToolRegistry(tools: readonly ToolDefinition[] = [], options: ToolRegistryOptions = {}): ToolRegistry {
  const byName = new Map<string, ToolDefinition>();

  const registry: ToolRegistry = {
    register(tool) {
      assertCanRegister(byName, tool.name, "tool", tool.name, options.duplicate);
      assertToolEffects(tool);
      assertToolTimeout(tool);
      assertToolMaxCalls(tool);
      byName.set(tool.name, tool);
    },
    get(name) {
      return byName.get(name);
    },
    resolve(name) {
      const tool = byName.get(name);
      if (!tool) throw new Error(`Unknown tool: ${name}`);
      return tool;
    },
    list() {
      return [...byName.values()];
    },
    unregister(name) {
      return byName.delete(name);
    },
  };

  for (const tool of tools) registry.register(tool);
  return registry;
}

export function filterTools(tools: readonly ToolDefinition[], filter?: ToolFilterInput): readonly ToolDefinition[] {
  const filters = Array.isArray(filter) ? filter : filter ? [filter] : [];
  const denied = new Set(filters.flatMap((item) => item.deny ?? []));
  const allows = filters
    .map((item) => (item.allow?.length ? new Set(item.allow) : undefined))
    .filter((item): item is Set<string> => Boolean(item));

  return tools.filter((tool) => !denied.has(tool.name) && allows.every((allow) => allow.has(tool.name)));
}

/** Run allow-lists never exceed the disclosed set. */
export const HARD_RUN_TOOL_NAMES = 1024;
const MAX_RUN_TOOL_NAME_CHARS = 256;

function assertRunToolNames(names: readonly string[], label = "RunOptions.toolNames"): readonly string[] {
  if (names.length > HARD_RUN_TOOL_NAMES) {
    throw new TypeError(`${label} exceeds ${HARD_RUN_TOOL_NAMES} entries`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (typeof name !== "string" || name.length === 0 || name.length > MAX_RUN_TOOL_NAME_CHARS) {
      throw new TypeError(`${label} entries must be non-empty strings of at most ${MAX_RUN_TOOL_NAME_CHARS} characters`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/** Restrictive clamp: keep listed order; names outside the grant are dropped (not thrown). */
export function clampTurnToolNames(
  listed: readonly ToolDefinition[],
  requested: readonly string[],
): { readonly tools: readonly ToolDefinition[]; readonly dropped: readonly string[] } {
  const names = assertRunToolNames(requested, "RunOptions.tools");
  const grant = new Set(listed.map((tool) => tool.name));
  const dropped = names.filter((name) => !grant.has(name));
  const allow = names.filter((name) => grant.has(name));
  return { tools: allow.length === 0 ? [] : filterTools(listed, { allow }), dropped };
}

/**
 * Per-run allow-list. Omitted grant → unchanged list. Checkpointed grant cannot widen.
 * Fresh unknown names fail closed; resume drops names the current registry no longer has.
 */
/** Default number of calls of one round that run at once (`AgentConfig.tools.concurrency`). */
const DEFAULT_TOOL_CONCURRENCY = 4;
/** Shipped `ceilings.toolConcurrency`: the most calls of one round that run at once. */
export const MAX_TOOL_CONCURRENCY = 16;

/**
 * Resolve a round's concurrency: the agent value (default 4), narrowed by the run value. Each is at most
 * `max`, the agent's `ceilings.toolConcurrency`.
 */
export function resolveToolConcurrency(agent: number | undefined, run: number | undefined, max = MAX_TOOL_CONCURRENCY): number {
  for (const [label, value] of [
    ["tools.concurrency", agent],
    ["RunOptions.tools.concurrency", run],
  ] as const) {
    if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > max)) {
      throw new TypeError(`${label} must be an integer from 1 to ${max}`);
    }
  }
  const base = agent ?? DEFAULT_TOOL_CONCURRENCY;
  return run === undefined ? base : Math.min(base, run);
}

export function selectRunTools(
  listed: readonly ToolDefinition[],
  requested: readonly string[] | undefined,
  checkpoint?: readonly string[],
): { readonly tools: readonly ToolDefinition[]; readonly grant: readonly string[] | undefined } {
  const req = requested === undefined ? undefined : assertRunToolNames(requested);
  const grant = checkpoint === undefined ? req : req === undefined ? checkpoint : req.filter((name) => checkpoint.includes(name));
  if (grant === undefined) return { tools: listed, grant };
  if (grant.length === 0) return { tools: [], grant };
  const available = new Set(listed.map((tool) => tool.name));
  if (checkpoint === undefined) {
    for (const name of grant) {
      if (!available.has(name)) throw new TypeError(`Unknown run tool: ${name}`);
    }
    return { tools: filterTools(listed, { allow: grant }), grant };
  }
  return { tools: filterTools(listed, { allow: grant.filter((name) => available.has(name)) }), grant };
}

function toolExecutionMetadata(startedAt: string, status: ToolCallStatus): ToolExecutionMetadata {
  return { durationMs: Math.max(0, Date.now() - Date.parse(startedAt)), status };
}

/** `tool_aborted` / `tool_timeout`: how a call ends when the race in `executeInterruptibly` is lost. */
class ToolInterruptedError extends Error {
  constructor(
    readonly code: "tool_aborted" | "tool_timeout",
    message: string,
  ) {
    super(message);
    this.name = "ToolInterruptedError";
  }
}

/**
 * Per-call signal and lifetime. The signal is the run signal combined with a controller only dispatch
 * can abort, so a tool cannot extend its own deadline. After `close()` a detached tool's `progress`
 * calls are dropped, so a late tool emits nothing.
 */
class ToolCallScope {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal;
  closed = false;

  constructor(parent: AbortSignal | undefined) {
    this.signal = parent ? AbortSignal.any([parent, this.controller.signal]) : this.controller.signal;
  }

  abort(): void {
    this.controller.abort();
  }

  close(): void {
    this.closed = true;
  }
}

function effectiveToolTimeoutMs(tool: ToolDefinition, options: DispatchToolCallOptions): number | undefined {
  const own = tool.timeoutMs;
  const run = options.limitTracker?.limits.maxToolTimeMs ?? undefined;
  if (own === undefined) return run;
  return run === undefined ? own : Math.min(own, run);
}

type BindToolCaller = (context: ToolExecutionContext, signal: AbortSignal) => () => void;

/**
 * Run `execute` and settle with the first of: its outcome, the call's signal aborting, or the timeout.
 * The tool's promise is detached when it loses: a late result is dropped and a late rejection swallowed.
 * No timer is armed without a timeout.
 */
function executeInterruptibly(
  tool: ToolDefinition,
  call: ToolCallContent,
  context: ToolExecutionContext,
  scope: ToolCallScope,
  timeoutMs: number | undefined,
  bindCaller?: BindToolCaller,
): Promise<ToolResult> {
  const signal = scope.signal;
  if (signal.aborted) return Promise.reject(new ToolInterruptedError("tool_aborted", "Tool call aborted"));
  return new Promise<ToolResult>((resolve, reject) => {
    let revoke = bindCaller?.(context, signal);
    let running: Promise<ToolResult>;
    try {
      const result = tool.execute(call.arguments, context);
      // A synchronous result wins even if the tool aborted the run on its way out.
      if (typeof (result as { then?: unknown } | null)?.then !== "function") {
        revoke?.();
        resolve(result as ToolResult);
        return;
      }
      running = Promise.resolve(result);
    } catch (error) {
      revoke?.();
      reject(error);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => finish(() => reject(new ToolInterruptedError("tool_aborted", "Tool call aborted")));
    const finish = (settle: () => void): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      revoke?.();
      revoke = undefined;
      settle();
    };
    // Handlers go on first: a promise that loses the race must still have its late rejection handled.
    (running as Promise<ToolResult>).then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        // Settle first, then abort, so a cooperative tool's own abort handling cannot turn this into `tool_aborted`.
        finish(() => reject(new ToolInterruptedError("tool_timeout", `Tool call timed out after ${timeoutMs} ms`)));
        scope.abort();
      }, timeoutMs);
    }
  });
}

export async function dispatchToolCall(options: DispatchToolCallOptions): Promise<ToolResult> {
  return dispatchToolCallWithCaller(options);
}

/** What a session's dispatch has beside the public options. */
interface KernelDispatch {
  /** Binds credential identity to the final context at execution. */
  readonly bindCaller?: BindToolCaller;
  /** Keeps the full result when the cap cuts it, and reads it back for a replay. */
  readonly offload?: ToolResultOffload;
}

/** Dispatch for a session's run. */
export async function dispatchToolCallWithCaller(options: DispatchToolCallOptions, kernel: KernelDispatch = {}): Promise<ToolResult> {
  const scope = new ToolCallScope(options.context.signal);
  try {
    return await dispatchToolCallInScope(options, scope, kernel);
  } finally {
    scope.close();
  }
}

async function dispatchToolCallInScope(
  options: DispatchToolCallOptions,
  scope: ToolCallScope,
  kernel: KernelDispatch,
): Promise<ToolResult> {
  const startedAt = new Date().toISOString();
  options.limitTracker?.charge("maxToolCalls");
  const outcome = await resolveToolCall(options, scope, startedAt, kernel);
  // A completed durable effect replays its stored result: the call settled when it first ran.
  if ("replayed" in outcome) return capSettled(options, outcome.replayed);
  // `executeToolCall` capped a finished result before its effect record; every other one is bounded here.
  const settlement = outcome.status === "finished" ? outcome : { ...outcome, result: capSettled(options, outcome.result) };
  return settleToolCall(options, startedAt, settlement);
}

/** Bound a result that did not go through the redaction in `executeToolCall`. */
function capSettled(options: DispatchToolCallOptions, result: ToolResult): ToolResult {
  return capToolResult(result, { maxBytes: options.limitTracker?.limits.maxToolResultBytes, redactor: options.redactor });
}

/**
 * How a dispatched call settles (plan 255 Task 13). Every exit builds one of these, after its effect-store
 * transition, and `settleToolCall` records it, so no exit emits or appends on its own.
 */
interface ToolCallSettlement {
  readonly status: Exclude<ToolCallStatus, "started">;
  readonly result: ToolResult;
  /** Why a `blocked` call never ran. */
  readonly reason?: string;
  /**
   * The call's outcome is already decided (the tool ran, or its effect is ambiguous): an `emit` or ledger
   * failure cannot change it, so it is swallowed and the result returned.
   */
  readonly bestEffort?: boolean;
}

type ToolCallOutcome = ToolCallSettlement | { readonly replayed: ToolResult };

/** The one place a dispatched call settles: one `tool.completed` event, then one ledger row. */
async function settleToolCall(
  options: DispatchToolCallOptions,
  startedAt: string,
  { status, result, reason, bestEffort }: ToolCallSettlement,
): Promise<ToolResult> {
  const call = options.call;
  const metadata = toolExecutionMetadata(startedAt, status);
  const finishedAt = new Date().toISOString();
  const error = status === "finished" ? undefined : result.error;
  const record = async (): Promise<void> => {
    await options.emit?.({
      type: "tool.completed",
      sessionId: options.context.sessionId,
      runId: options.context.runId,
      toolCallId: call.id,
      name: call.name,
      result,
      metadata,
      status,
      ...(reason === undefined ? {} : { reason }),
      ...(error === undefined ? {} : { error }),
    });
    await appendToolCallRecord(options, status, call, startedAt, { ...(reason === undefined ? {} : { reason }), finishedAt, result });
  };
  if (!bestEffort) {
    await record();
    return result;
  }
  try {
    await record();
  } catch {
    // The outcome is already decided; exposure/ledger failures cannot change it.
  }
  return result;
}

function blockedSettlement(call: ToolCallContent, reason: string, error: ErrorInfo): ToolCallSettlement {
  return { status: "blocked", reason, result: { toolCallId: call.id, name: call.name, error } };
}

/** Every check before the side effect, then the execution: the call's outcome, not yet recorded. */
async function resolveToolCall(
  options: DispatchToolCallOptions,
  scope: ToolCallScope,
  startedAt: string,
  kernel: KernelDispatch,
): Promise<ToolCallOutcome> {
  const secrets = options.secrets ?? [];
  const call = options.call;
  const tool = options.registry.get(call.name);
  if (!tool) return blockedSettlement(call, "unknown_tool", { message: `Unknown tool: ${call.name}` });
  const refusal = checkCall(tool, call, options);
  if (refusal) return refusal;

  let context = toolCallContext(options, scope, startedAt);
  try {
    await assertTrusted(options.trust, {
      kind: "tool",
      target: call.name,
      capability: "execute",
      metadata: options.context.metadata,
    });
  } catch (error) {
    return blockedSettlement(call, "permission_denied", errorToErrorInfo(error, secrets));
  }

  if (options.validation !== "off") {
    const invalid = checkToolArguments(tool, call.arguments);
    if (invalid) return blockedSettlement(call, "invalid_arguments", { code: "invalid_arguments", message: invalid });
  }
  const validation = await options.validate?.(tool, call.arguments, context);
  if (validation) return blockedSettlement(call, "validation_failed", toErrorInfo(validation, secrets));

  // Charged after every check, so a refused call spends nothing, and with no await before the charge is
  // recorded, so calls of one round cannot share the last slot.
  const spent = options.limitTracker?.chargeToolBudget(tool.name, tool.maxCallsPerRun);
  if (spent !== undefined) {
    const message = `${tool.name} may run at most ${spent} times per run`;
    return blockedSettlement(call, "tool_budget_exhausted", { code: "tool_budget_exhausted", message });
  }

  let effect: ClaimedToolEffect | undefined;
  try {
    const prepared = await prepareToolEffect(tool, call, context, options, kernel.offload);
    if (prepared.result) return { replayed: prepared.result };
    context = prepared.context;
    effect = prepared.effect;
  } catch (error) {
    return blockedSettlement(call, "execution_denied", errorToErrorInfo(error, secrets));
  }

  try {
    await options.beforeExecute?.(call, tool, context);
  } catch (error) {
    await failBeforeEffect(effect, isSuspended(error) ? "failed_retryable" : "failed_terminal");
    // Loop-state contract errors (snapshot capture) are terminal run errors, not tool errors.
    if (isRunControlError(error)) throw error;
    return blockedSettlement(call, "execution_denied", errorToErrorInfo(error, secrets));
  }
  return executeToolCall(tool, context, effect, options, scope, startedAt, kernel);
}

/** The context a tool runs with: the call's own signal, and progress that a closed scope drops. */
function toolCallContext(options: DispatchToolCallOptions, scope: ToolCallScope, startedAt: string): ToolExecutionContext {
  const call = options.call;
  const { idempotencyKey: _untrustedKey, ...baseContext } = options.context;
  return {
    ...baseContext,
    toolCallId: call.id,
    signal: scope.signal,
    principal: options.principal ?? options.context.principal,
    progress: async (progress, metadata) => {
      if (scope.closed) return;
      await options.context.progress?.(progress, metadata);
      await options.emit?.({
        type: "tool.progress",
        sessionId: options.context.sessionId,
        runId: options.context.runId,
        toolCallId: call.id,
        name: call.name,
        progress,
        metadata,
      });
      await appendToolCallRecord(options, "started", call, startedAt, {
        progress,
        progressMetadata: metadata,
        progressAt: new Date().toISOString(),
      });
    },
  };
}

/** Run the tool and finish its effect record; every effect transition happens here, before the settle. */
async function executeToolCall(
  tool: ToolDefinition,
  context: ToolExecutionContext,
  effect: ClaimedToolEffect | undefined,
  options: DispatchToolCallOptions,
  scope: ToolCallScope,
  startedAt: string,
  { bindCaller, offload }: KernelDispatch,
): Promise<ToolCallSettlement> {
  const call = options.call;
  let dispatchAttempted = false;
  try {
    await options.emit?.({ type: "tool.started", sessionId: context.sessionId, runId: context.runId, call });
    await appendToolCallRecord(options, "started", call, startedAt, {});
    // An already-aborted call never reaches the effect store's `dispatched` mark, so it stays retryable.
    if (scope.signal.aborted) throw new ToolInterruptedError("tool_aborted", "Tool call aborted");
    if (effect) {
      dispatchAttempted = true;
      const record = await effect.store.markDispatched(transition(effect));
      effect.expectedVersion = record.version;
      effect.dispatched = true;
    }
    const raw = await executeInterruptibly(tool, call, context, scope, effectiveToolTimeoutMs(tool, options), bindCaller);
    if (effect && raw.error) return await unknownEffectSettlement(effect, call);
    const redacted = withoutResultRef(options.redactor?.redact(raw) ?? raw);
    const maxBytes = options.limitTracker?.limits.maxToolResultBytes;
    let capped = capToolResult(redacted, { maxBytes });
    // A cut result is a new object. The cut is then repeated with the ref in its marker.
    const ref = capped === redacted ? undefined : await offload?.put?.(redacted, call);
    if (ref !== undefined) capped = capToolResult(redacted, { maxBytes, ref });
    if (!effect) return { status: "finished", result: capped, bestEffort: true };
    // A durable result carries the call's own id and name: the effect store keys it by them.
    return await completeEffect(effect, call, { ...capped, toolCallId: call.id, name: call.name }, ref, offload);
  } catch (error) {
    return failedSettlement(error, effect, dispatchAttempted, call, options.secrets ?? []);
  }
}

/** Record a durable result, or the ref of an offloaded one. A result the store refuses for size is offloaded then. */
async function completeEffect(
  effect: ClaimedToolEffect,
  call: ToolCallContent,
  result: ToolResult,
  ref: string | undefined,
  offload: ToolResultOffload | undefined,
): Promise<ToolCallSettlement> {
  let record: ToolEffectRecord;
  try {
    record = await effect.store.complete({ ...transition(effect), ...(ref === undefined ? { result } : { resultRef: ref }) });
  } catch (error) {
    // A store that refuses the result for size (or serializability) wrote nothing and kept the claim:
    // the tool succeeded, so complete with a stored copy, or without a replayable result, and return the real one.
    if (!(error instanceof ToolEffectError && error.code === "ERR_PRISM_TOOL_EFFECT_LIMIT")) return unknownEffectSettlement(effect, call);
    const stored = ref === undefined ? await offload?.put?.(result, call) : undefined;
    try {
      record = await effect.store.complete({ ...transition(effect), ...(stored === undefined ? {} : { resultRef: stored }) });
    } catch {
      return unknownEffectSettlement(effect, call);
    }
  }
  effect.expectedVersion = record.version;
  effect.completed = true;
  return { status: "finished", result: record.result ?? result, bestEffort: true };
}

/** A call that threw: settle the effect record first, then report the error (or rethrow a suspension). */
async function failedSettlement(
  error: unknown,
  effect: ClaimedToolEffect | undefined,
  dispatchAttempted: boolean,
  call: ToolCallContent,
  secrets: readonly (string | undefined)[],
): Promise<ToolCallSettlement> {
  const dispatched = effect !== undefined && (effect.dispatched || dispatchAttempted);
  // Nested-run suspensions must propagate to the run loop, never become tool errors.
  if (isDelegationSuspended(error)) {
    if (effect && dispatched) await unknownEffectResult(effect, call);
    else await failBeforeEffect(effect, "failed_retryable");
    throw error;
  }
  if (effect && dispatched) return unknownEffectSettlement(effect, call);
  await failBeforeEffect(effect, error instanceof ToolInterruptedError ? "failed_retryable" : "failed_terminal");
  const info: ErrorInfo =
    error instanceof ToolInterruptedError
      ? { name: error.name, code: error.code, message: error.message }
      : errorToErrorInfo(error, secrets);
  return { status: "error", result: { toolCallId: call.id, name: call.name, error: info } };
}

interface ClaimedToolEffect {
  readonly store: ToolEffectStore;
  readonly key: ToolEffectKey;
  readonly claimToken: string;
  expectedVersion: number;
  dispatched: boolean;
  completed: boolean;
}

type PreparedToolEffect =
  | { readonly context: ToolExecutionContext; readonly effect?: ClaimedToolEffect; readonly result?: undefined }
  | { readonly context: ToolExecutionContext; readonly result: ToolResult };

async function prepareToolEffect(
  tool: ToolDefinition,
  call: ToolCallContent,
  context: ToolExecutionContext,
  options: DispatchToolCallOptions,
  offload: ToolResultOffload | undefined,
): Promise<PreparedToolEffect> {
  const ownership = options.ownership;
  const declaration = resolveToolEffectDeclaration(tool, call.arguments, context);
  if (!declaration || declaration.kind === "none" || declaration.idempotency === "none") return { context };
  if (!ownership && declaration.idempotency === "unsupported") return { context };
  if (!ownership) throw new ToolEffectError("ERR_PRISM_TOOL_EFFECT_CONFLICT", "ownership is required for a durable tool effect");
  const argumentsHash = toolEffectArgumentsHash(call.arguments);
  const base = {
    ownership,
    sessionId: context.sessionId,
    runId: context.runId,
    toolCallId: call.id,
    toolName: call.name,
    argumentsHash,
  };
  const key: ToolEffectKey = { ...base, key: deriveToolEffectKey(base), signal: context.signal };
  const keyedContext = { ...context, idempotencyKey: key.key };
  if (declaration.idempotency === "tool_managed" || declaration.idempotency === "unsupported") return { context: keyedContext };
  const store = options.effectStore;
  if (!store) {
    if (declaration.idempotency === "required")
      throw new ToolEffectError("ERR_PRISM_TOOL_EFFECT_REQUIRED", "durable tool effect store is required");
    return { context: keyedContext };
  }
  let begun: Awaited<ReturnType<ToolEffectStore["begin"]>>;
  try {
    begun = await store.begin(key);
  } catch (error) {
    if (error instanceof ToolEffectError) throw error;
    throw new ToolEffectError("ERR_PRISM_TOOL_EFFECT_UNKNOWN", "tool effect claim outcome is unknown");
  }
  if (begun.outcome === "existing") return { context: keyedContext, result: await replayEffectResult(begun.record, call, offload) };
  if (!begun.record.claimToken) throw new ToolEffectError("ERR_PRISM_TOOL_EFFECT_UNKNOWN", "tool effect claim outcome is unknown");
  return {
    context: keyedContext,
    effect: {
      store,
      key,
      claimToken: begun.record.claimToken,
      expectedVersion: begun.record.version,
      dispatched: false,
      completed: false,
    },
  };
}

export function resolveToolEffectDeclaration(
  tool: ToolDefinition,
  args: JsonObject,
  context: ToolExecutionContext,
): ToolEffectDeclaration | undefined {
  const classifierContext: ToolExecutionContext = Object.freeze({
    sessionId: context.sessionId,
    runId: context.runId,
    toolCallId: context.toolCallId,
    signal: context.signal,
    metadata: context.metadata,
  });
  const declaration = typeof tool.effect === "function" ? tool.effect(args, classifierContext) : tool.effect;
  if (!declaration) return undefined;
  if (
    !["none", "local_mutation", "external_mutation"].includes(declaration.kind) ||
    !["none", "optional", "required", "tool_managed", "unsupported"].includes(declaration.idempotency) ||
    (declaration.kind === "none" && declaration.idempotency !== "none")
  ) {
    throw new ToolEffectError("ERR_PRISM_TOOL_EFFECT_LIMIT", "tool effect declaration is invalid");
  }
  return declaration;
}

async function replayEffectResult(
  record: ToolEffectRecord,
  call: ToolCallContent,
  offload: ToolResultOffload | undefined,
): Promise<ToolResult> {
  if (record.status === "completed") {
    if (record.result) return record.result;
    if (isResultRef(record.resultRef)) {
      const stored = await offload?.replay(record.resultRef, call).catch(ignore("an unreadable result answers like a missing one"));
      if (stored) return stored;
    }
    throw new ToolEffectError("ERR_PRISM_TOOL_EFFECT_COMPLETED", "tool effect already completed without replayable result");
  }
  if (record.status === "dispatched" || record.status === "unknown") {
    throw new ToolEffectError("ERR_PRISM_TOOL_EFFECT_UNKNOWN", "tool effect outcome requires reconciliation");
  }
  throw new ToolEffectError("ERR_PRISM_TOOL_EFFECT_CONFLICT", "tool effect is not dispatchable");
}

function transition(effect: ClaimedToolEffect): ToolEffectKey & { readonly claimToken: string; readonly expectedVersion: number } {
  return { ...effect.key, claimToken: effect.claimToken, expectedVersion: effect.expectedVersion };
}

async function failBeforeEffect(effect: ClaimedToolEffect | undefined, status: "failed_retryable" | "failed_terminal"): Promise<void> {
  if (!effect || effect.dispatched || effect.completed) return;
  try {
    await effect.store.fail({
      ...transition(effect),
      status,
      failure: { code: "ERR_PRISM_TOOL_EFFECT_PRE_DISPATCH" },
    });
  } catch {
    // No effect was invoked. A stale/failed pre-dispatch transition only delays a later safe retry.
  }
}

async function unknownEffectResult(effect: ClaimedToolEffect, call: ToolCallContent): Promise<ToolResult> {
  try {
    let claim: { readonly claimToken: string; readonly version: number } | undefined = effect.dispatched
      ? { claimToken: effect.claimToken, version: effect.expectedVersion }
      : undefined;
    if (!claim) {
      const current = await effect.store.get(effect.key);
      if (current?.status === "dispatched" && current.claimToken) claim = { claimToken: current.claimToken, version: current.version };
    }
    if (claim) {
      await effect.store.markUnknown({
        ...effect.key,
        claimToken: claim.claimToken,
        expectedVersion: claim.version,
        failure: { code: "ERR_PRISM_TOOL_EFFECT_UNKNOWN" },
      });
    }
  } catch {
    // A post-dispatch persistence error is itself ambiguous; never expose or retry it.
  }
  return effectErrorResult(call, "ERR_PRISM_TOOL_EFFECT_UNKNOWN", "tool effect outcome requires reconciliation");
}

/** Mark an ambiguous effect `unknown`; the call settles as an error that is never retried or replayed. */
async function unknownEffectSettlement(effect: ClaimedToolEffect, call: ToolCallContent): Promise<ToolCallSettlement> {
  return { status: "error", result: await unknownEffectResult(effect, call), bestEffort: true };
}

function effectErrorResult(call: ToolCallContent, code: import("./tool-effects.js").ToolEffectErrorCode, message: string): ToolResult {
  const error = new ToolEffectError(code, message);
  return { toolCallId: call.id, name: call.name, error: errorToErrorInfo(error) };
}

function isSuspended(error: unknown): boolean {
  return (error as { code?: unknown })?.code === "ERR_PRISM_AGENT_RUN_SUSPENDED";
}

function isDelegationSuspended(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ERR_PRISM_DELEGATION_SUSPENDED";
}

function checkCall(tool: ToolDefinition, call: ToolCallContent, options: DispatchToolCallOptions): ToolCallSettlement | undefined {
  if (filterTools([tool], options.filter).length === 0)
    return blockedSettlement(call, "tool_denied", { message: `Tool denied: ${call.name}` });
  if (call.argumentsError) return blockedSettlement(call, "invalid_arguments", call.argumentsError);
  if (!isJsonObject(call.arguments))
    return blockedSettlement(call, "invalid_arguments", { code: "invalid_arguments", message: "Tool arguments must be a JSON object" });
  return undefined;
}

function toErrorInfo(value: string | ErrorInfo, secrets: readonly (string | undefined)[]): ErrorInfo {
  return typeof value === "string" ? errorToErrorInfo(value, secrets) : redactSecrets(value, secrets);
}

const randomId = createId;

function appendToolCallRecord(
  options: DispatchToolCallOptions,
  status: ToolCallRecord["status"],
  call: ToolCallContent,
  startedAt: string,
  fields: Partial<ToolCallRecord>,
): Promise<void> | void {
  if (!options.ledger) return undefined;
  const record: ToolCallRecord = {
    id: randomId("toolcall"),
    sessionId: options.context.sessionId,
    runId: options.context.runId,
    ...(options.traceId !== undefined ? { traceId: options.traceId } : {}),
    toolCallId: call.id,
    name: call.name,
    arguments: call.arguments,
    status,
    startedAt,
    redacted: Boolean(options.redactor),
    ...options.ownership,
    ...fields,
  };
  return options.ledger.appendToolCall(redactRunLedgerRecord(record, options.redactor));
}
