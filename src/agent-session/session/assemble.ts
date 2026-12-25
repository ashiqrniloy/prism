/** Context-assembly + runInternal orchestrator (plan 059). */

import type { ActiveDurableRun } from "../../agent-approval.js";
import { AgentRunSuspended } from "../../agent-approval.js";
import { agentFingerprint, validateRunStateOptions } from "../../agent-run-state.js";
import { activeTools } from "../../agent-tool-dispatch.js";
import type {
  AgentFinishReason,
  AgentRunStatus,
  ErrorInfo,
  JsonObject,
  JsonValue,
  Message,
  PromptVersionRef,
  ResolvedRunOptions,
  RunRecord,
  RunResult,
  ToolCallContent,
  ToolDefinition,
  Usage,
} from "../../contracts.js";
import {
  AgentLoopStateError,
  AgentRunStateError,
  isSessionAppendConflict,
  SESSION_CONFLICT_CODE,
  SessionClosedError,
} from "../../contracts.js";
import { packageEventFor } from "../../hooks/emit.js";
import { HookError } from "../../hooks/errors.js";
import { jsonEqual } from "../../hooks/json.js";
import { redactUiText, requestHostUi } from "../../host/response.js";
import type { AgentInput, PromptInstruction } from "../../input.js";
import { terminalAbortCode } from "../../loop/dispatch.js";
import type { AskRequest, AskResolution, LoopStrategy, RunTurnOptions } from "../../loop/index.js";
import { createRunController } from "../../loop/index.js";
import { estimateMessageTokens, estimateRequestExtrasTokens, estimateTextTokens } from "../../models/estimate.js";
import { packageCallSeamOf } from "../../package-call-seam.js";
import { raceRunAbort } from "../../provider-kit/abort-race.js";
import { applyDefaultProviderRequestOptions } from "../../provider-kit/provider-request-policy.js";
import {
  DEFAULT_STRUCTURED_OUTPUT_REPAIRS,
  parseStructuredOutput,
  resolveRunProviderOptions,
  resolveStructuredOutputRun,
  structuredOutputRepairMessage,
} from "../../provider-kit/structured-output.js";
import { errorToErrorInfo, redactRunLedgerRecord } from "../../redaction.js";
import {
  ceilingsOf,
  describeBudgetExhaustion,
  RunLimitError,
  RunLimitTracker,
  resolveRunLimits,
  resolveToolBudgets,
} from "../../run-limits.js";
import { createSessionEntry } from "../../session-stores.js";
import { createLoadSkillTool } from "../../skill-load.js";
import { createSkillRegistry } from "../../skills.js";
import { composeSystemPrompt, mergeSystemPromptConfig } from "../../system-prompts.js";
import { isResultRef } from "../../tool-result-cap.js";
import { createToolResultOffload } from "../../tool-result-offload.js";
import { createReadToolResultTool } from "../../tool-result-read.js";
import { ALL_TOOL_CAPABILITY_KINDS, createToolRegistry, resolveToolConcurrency, resolveToolEffects, selectRunTools } from "../../tools.js";
import { assertTraceId, createTraceId } from "../../trace-id.js";
import { ProviderOverflowRecovery } from "../context-overflow.js";
import { settleContinuationTip } from "../continue.js";
import { bridgeAbort, createUsageAccumulator, inputToMessages, isDurableLoop, isSteerSoftInterrupt, throwIfAborted } from "../helpers.js";
import { ModelError } from "../model-errors.js";
import { assignedLoop } from "../runtime-registry.js";
import { RunToolCallIds } from "../tool-call-ids.js";
import { finalAssistantMessage } from "../transcript.js";
import { compactionDisabled } from "./compaction-runner.js";
import { cleanupRun, persistDurable, persistSucceeded, writeRunCheckpoint } from "./persist.js";
import {
  chargeAncestor,
  generateWithRetry,
  recordPackageCallUsage,
  recordProviderUsage,
  type TurnSendContext,
  warnUnpriced,
} from "./provider-round.js";
import { createRunScope, delayedAbort, liveRun, type RunScope } from "./run-scope.js";
import {
  bindCapToolResult,
  bindChargeStallRound,
  bindChargeToolRound,
  bindDispatchToolCall,
  matchStickyDecision,
  replayDurableNestedAndPending,
  resumedPendingKey,
  runLoopUntilSettled,
  stageAskDecisions,
  suspendGatedRound,
} from "./tool-round.js";
import { retryAfterOverflow, TurnRequestBuilder } from "./turn-request.js";
import type { RoundContext, SessionHost } from "./types.js";
import { viewSessions } from "./views.js";

/**
 * A request's tokens outside the branch the compaction vote counts: its system-role messages (instructions, rendered
 * context blocks, carried summaries) and tool declarations, less the summaries (the vote counts those itself). The
 * same estimators as the vote, so the two add up to the request the trigger guards.
 */
function requestOverheadTokens(request: import("../../contracts.js").ProviderRequest, summaryTokens: number): number {
  // Walked in place, no filtered copy. System messages are not cached: instructions and carried summaries are
  // rebuilt for every send, so an identity key would never hit.
  let system = 0;
  for (const message of request.messages) if (message.role === "system") system += estimateMessageTokens(message);
  return Math.max(0, system + toolDeclarationTokens(request.tools) - summaryTokens);
}

/**
 * Plan 255 Task 11: the tool-declaration estimate, kept per `tools` array (identity key). A run reuses one array for
 * every send; a new array (a narrowed or refreshed tool set) recomputes. Tool definitions are not changed in place.
 */
const toolTokenCache = new WeakMap<readonly ToolDefinition[], number>();

/** @internal Exported for the identity-key test (plan 255 Task 11). */
export function toolDeclarationTokens(tools: readonly ToolDefinition[] | undefined): number {
  if (!tools) return 0;
  let tokens = toolTokenCache.get(tools);
  if (tokens === undefined) {
    tokens = estimateRequestExtrasTokens(tools, undefined, estimateTextTokens);
    toolTokenCache.set(tools, tokens);
  }
  return tokens;
}

const PROMPT_VERSION_MAX_NAME_BYTES = 256;
const PROMPT_VERSION_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** Object keys in code-unit order, so one call renders the same preview every time. */
function sortedKeysReplacer(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  // `fromEntries` defines every key as its own property, so a `__proto__` argument is shown too.
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, (value as Record<string, unknown>)[key]]),
  );
}

/**
 * Redacted argument preview for a `host.ui` confirm detail (plan 255 Task 10): the whole call as sorted, indented
 * JSON, never cut. `undefined` when it is longer than `ceilings.askPreviewChars` or cannot be rendered; the caller
 * then sends no confirm and treats the call as unanswered, so the host never approves from a partial view.
 */
function askArgumentPreview(session: SessionHost, args: JsonObject): string | undefined {
  const redacted = session.runScope?.redactor?.redact(args) ?? args;
  let text: string;
  try {
    text = JSON.stringify(redacted, sortedKeysReplacer, 2);
  } catch {
    return undefined;
  }
  return text.length > ceilingsOf(session.agent).askPreviewChars ? undefined : text;
}

/**
 * Plan 177 Task 3: on a resumed run the decision that answered an `ask` satisfies it again for exactly
 * the call it approved, so the replay never re-prompts a host that already decided. `allow_for_run` /
 * `reject_for_run` are already matched as sticky decisions; this covers `allow_once` and re-checks the
 * arguments, so a rewrite that moved the call after approval is staged again (fail closed).
 * `undefined` means the call was not pending when the run suspended (a fresh turn's call).
 *
 * Plan 241 Task 9: a pending entry answers once. Executing its call (`beforeExecute`) or the driver
 * path's answer spends it in `consumedResumed` (plan 255 Task 8), so a later call that repeats the id
 * and arguments is a fresh call that asks again.
 */
function resumedAsk(
  ctx: RoundContext,
  call: ToolCallContent,
): { readonly resolution: AskResolution; readonly key: string } | { readonly stale: true } | undefined {
  const resumed = ctx.resumed;
  if (!resumed?.decisions?.size) return undefined;
  const key = resumedPendingKey(ctx, call.id);
  if (key === undefined) return undefined;
  const entry = resumed.state?.pendingCalls?.find((pending) => pending.approvalId === key);
  const approvedCall = entry?.call ?? resumed.state!.pending!.call;
  const decision = resumed.decisions.get(key);
  if (!decision) return { stale: true };
  if (decision.outcome === "reject_once" || decision.outcome === "reject_for_run") {
    return { resolution: { kind: "deny", reason: decision.reason ?? "Approval rejected" }, key };
  }
  // An allow on a held call only checked again: an ask of another handler is new to the host and is asked normally.
  if (entry?.heldBy !== undefined) return undefined;
  const approvedArguments = decision.modifiedArguments ?? approvedCall.arguments;
  return jsonEqual(approvedArguments, call.arguments) ? { resolution: { kind: "allow" }, key } : { stale: true };
}

/**
 * Resolve a `tool.call` `{ ask }` (roadmap §2.4). An attached `HostUi` answers a `confirm` inline:
 * `answered: true` executes the call, `answered: false` and `dismissed` refuse it, and an absent,
 * `unavailable`, or non-interactive run suspends it. A loop cannot bypass this: the controller's
 * `tool.call` gate calls here.
 *
 * A held request (`heldBy`) is never allowed here: only a run-scoped reject or a resumed reject settles
 * it, and anything else suspends it again (plan 271 Task 6).
 */
async function resolveAskDecisions(
  ctx: RoundContext,
  requests: readonly AskRequest[],
  options: { readonly suspend?: boolean; readonly consume?: boolean } = {},
): Promise<ReadonlyMap<string, AskResolution>> {
  const resolutions = new Map<string, AskResolution>();
  // A sticky decision from an earlier approval in this run short-circuits the ask without
  // re-prompting; `tool.call` still fired, so a host gate cannot be bypassed.
  const unresolved: AskRequest[] = [];
  // Staged without a prompt: held calls, and a replayed call the resumed decision no longer covers (a
  // rewrite changed the arguments), because the host answered for the arguments it saw.
  const staged: AskRequest[] = [];
  for (const request of requests) {
    const held = request.heldBy !== undefined;
    const sticky = matchStickyDecision(ctx.session, request.call, ctx.registry, held);
    if (sticky?.outcome === "allow_for_run") {
      resolutions.set(request.call.id, { kind: "allow" });
      continue;
    }
    if (sticky?.outcome === "reject_for_run") {
      resolutions.set(request.call.id, { kind: "deny", reason: sticky.reason ?? "Rejected for this run" });
      continue;
    }
    const prior = resumedAsk(ctx, request.call);
    if (held && !(prior !== undefined && "resolution" in prior && prior.resolution.kind === "deny")) {
      staged.push(request);
      continue;
    }
    if (prior !== undefined && "resolution" in prior) {
      // The driver path has no kernel dispatch (`beforeExecute`) to spend the entry: its answer spends it.
      if (options.consume && prior.resolution.kind === "allow") ctx.consumedResumed.add(prior.key);
      resolutions.set(request.call.id, prior.resolution);
      continue;
    }
    if (prior !== undefined) {
      staged.push(request);
      continue;
    }
    unresolved.push(request);
  }
  if (unresolved.length === 0 && staged.length === 0) return resolutions;
  const ui = ctx.session.agent.config.host?.ui;
  const interactive = ctx.options.interactive ?? true;
  const waiting = new Set(staged);
  const inlineResolved: { readonly toolCallId: string; readonly outcome: "allow" | "deny" }[] = [];
  for (const request of unresolved) {
    if (!ui || !interactive) {
      waiting.add(request);
      continue;
    }
    const { call, reason } = request;
    const preview = askArgumentPreview(ctx.session, call.arguments);
    if (preview === undefined) {
      // Too long (or unrenderable) to show whole: unanswered, like `unavailable`.
      waiting.add(request);
      continue;
    }
    // The hook-supplied `reason` is redacted with the same rule as package prompts (plan 256 Task 5).
    const redactor = ctx.session.runScope?.redactor;
    const response = await raceRunAbort(
      requestHostUi(
        ui,
        redactUiText(
          {
            kind: "confirm",
            title: `Approve tool "${call.name}"`,
            detail: `${reason}\n${preview}`,
            sessionId: ctx.session.id,
          },
          (text) => redactor?.redact(text) ?? text,
        ),
      ),
      ctx.controller.signal,
    );
    if (response.status === "answered") {
      resolutions.set(call.id, response.value ? { kind: "allow" } : { kind: "deny", reason: `Denied by host: ${reason}` });
      inlineResolved.push({ toolCallId: call.id, outcome: response.value ? "allow" : "deny" });
    } else if (response.status === "dismissed") {
      resolutions.set(call.id, { kind: "deny", reason: `Dismissed by host: ${reason}` });
      inlineResolved.push({ toolCallId: call.id, outcome: "deny" });
    } else {
      waiting.add(request);
    }
  }
  if (inlineResolved.length > 0) {
    const principal = ctx.scope.principal ?? ctx.session.agent.config.principal;
    ctx.session.emit({
      type: "decision.resolved",
      sessionId: ctx.session.id,
      runId: ctx.runId,
      decisions: inlineResolved,
      via: "inline",
      ...(principal !== undefined ? { principal } : {}),
    });
  }
  // In the round's order, which is also the order a resume replays them in.
  const toSuspend = requests.filter((request) => waiting.has(request));
  if (toSuspend.length > 0 && ctx.options.approvals === "deny") {
    // The run denies what nobody answered instead of suspending (`RunOptions.approvals`).
    for (const { call, heldBy, reason } of toSuspend) {
      const why = heldBy === undefined ? "" : ` (held: ${reason})`;
      resolutions.set(call.id, { kind: "deny", reason: `non_interactive: no interactive approver; the call was denied${why}` });
    }
  } else if (toSuspend.length > 0 && options.suspend === false) {
    // The loop cannot resume (an external-agent driver without `snapshot`/`restore`): refuse instead of staging.
    for (const { call } of toSuspend) resolutions.set(call.id, { kind: "suspend" });
  } else if (toSuspend.length > 0) {
    // Stage for suspension; the round's allowed calls still run first and the run suspends at the
    // next turn boundary / loop end (`suspendGatedRound`).
    for (const { call } of toSuspend) resolutions.set(call.id, { kind: "suspend" });
    stageAskDecisions(ctx, toSuspend);
  }
  return resolutions;
}

/** Internal seams the run loop is assembled from (private to the kernel). */
type LoopInternals = {
  readonly sessionId: string;
  readonly runId: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  readonly history: Message[];
  readonly input: AgentInput;
  readonly inputMessages: readonly Message[];
  readonly maxToolRounds: number;
  readonly restoredLoopState?: JsonValue;
  recordLoopState?(value: JsonValue): void;
  assemble(
    nextInput: AgentInput,
    toolResults: readonly import("../../contracts.js").ToolResult[] | undefined,
    turn: number | undefined,
    runOptions?: RunTurnOptions,
  ): Promise<import("../../contracts.js").ProviderRequest>;
  chargeToolRound(calls: readonly import("../../contracts.js").ToolCallContent[]): void | Promise<void>;
  onToolRoundSettled(
    calls: readonly import("../../contracts.js").ToolCallContent[],
    results: readonly import("../../contracts.js").ToolResult[],
  ): void;
  onToolRoundComplete?(): Promise<void>;
  generate(
    request: import("../../contracts.js").ProviderRequest,
    requestSecrets?: readonly (string | undefined)[],
  ): Promise<import("../../contracts.js").ProviderTurnResult>;
  isToolCallExclusive(call: import("../../contracts.js").ToolCallContent): boolean;
  dispatchToolCall(
    call: import("../../contracts.js").ToolCallContent,
    origin?: import("../../contracts.js").EventOrigin,
  ): Promise<import("../../contracts.js").ToolResult>;
  ask(
    requests: readonly import("../../loop/index.js").AskRequest[],
    options?: { readonly suspend?: boolean },
  ): Promise<ReadonlyMap<string, import("../../loop/index.js").AskResolution>>;
  externalCallId(vendorId: string): import("../../loop/run-controller.js").ExternalCallId;
  appendMessage(message: Message): Promise<void>;
  hasPendingSteers(): boolean;
  applyPendingSteers(): Promise<boolean>;
  drainSteers(): Promise<readonly Message[]>;
  onSteer(listener: () => void): () => void;
  addUsage(usage: import("../../contracts.js").Usage): Promise<void>;
  emit(event: import("../../contracts.js").AgentEvent): void;
  /** The loop's turn counter advanced; the provider attempt emits the catalog's `turn.started`. */
  onTurnStart?(turn: number): void;
};
/** Cap on the host stop detail that reaches the result, ledger, and timeline (plan 084 Task 2). */
const TURN_STOP_DETAIL_MAX_BYTES = 256;
/** How long an aborted run waits for the store; under the recording hooks' grace, so they still get the cut result. */
const PUT_GRACE_MS = 500;

/**
 * Redact and bound a `turn.before` stop reason. A `turn.before` handler returning a stop is a
 * host decision that ends the run cleanly, so its reason rides `stopDetail` on the result — it is
 * still host text, so it is redacted and byte-capped exactly like the retired turn policy's was.
 * A missing or non-string reason is a bus invariant violation, not host input: fall back to a
 * constant rather than failing the run over cosmetics.
 */
function boundedHookStopDetail(session: SessionHost, reason: unknown): string {
  if (typeof reason !== "string" || reason.length === 0) return "stopped by a turn.before hook";
  const redacted = session.redact(reason);
  if (Buffer.byteLength(redacted, "utf8") <= TURN_STOP_DETAIL_MAX_BYTES) return redacted;
  let bytes = 0;
  let end = 0;
  for (const char of redacted) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > TURN_STOP_DETAIL_MAX_BYTES) break;
    bytes += size;
    end += char.length;
  }
  return redacted.slice(0, end);
}

function assertPromptVersionRef(ref: PromptVersionRef | undefined): PromptVersionRef | undefined {
  if (ref === undefined) return undefined;
  if (typeof ref !== "object" || ref === null) throw new TypeError("RunOptions.promptVersion must be a PromptVersionRef object");
  const { name, version, hash } = ref;
  if (typeof name !== "string" || name.length === 0 || Buffer.byteLength(name, "utf8") > PROMPT_VERSION_MAX_NAME_BYTES) {
    throw new TypeError(`RunOptions.promptVersion.name must be 1-${PROMPT_VERSION_MAX_NAME_BYTES} UTF-8 bytes`);
  }
  if (!Number.isInteger(version) || version < 1 || version > 0x7fffffff) {
    throw new TypeError("RunOptions.promptVersion.version must be an integer in [1, 2147483647]");
  }
  if (typeof hash !== "string" || !PROMPT_VERSION_HASH_PATTERN.test(hash)) {
    throw new TypeError('RunOptions.promptVersion.hash must be "sha256:" plus 64 lowercase hex characters');
  }
  return ref;
}

/** `read_tool_result`, when this run can cut a result or the branch already names a stored one. */
function readerTool(
  session: SessionHost,
  run: RunScope,
  loop: LoopStrategy,
  hasTools: boolean,
): { readonly tool: ToolDefinition; readonly advertised: boolean } | undefined {
  const offload = run.toolResultOffload;
  if (!offload || !hasTools || loop.usesModel === false) return undefined;
  const maxResultBytes = run.limits.limits.maxToolResultBytes;
  const advertised = session.history.some((message) => message.role === "tool" && isResultRef(message.metadata?.resultRef));
  if (maxResultBytes === null && !advertised) return undefined;
  return { tool: createReadToolResultTool({ read: offload.read, maxResultBytes }), advertised };
}

async function assembleRoundContext(params: {
  session: SessionHost;
  input: AgentInput;
  options: ResolvedRunOptions;
  runId: string;
  resumed: ActiveDurableRun | undefined;
  controller: AbortController;
  model: import("../../contracts.js").ModelConfig | undefined;
  startedAt: string;
  promptVersion: PromptVersionRef | undefined;
  metadata: Readonly<Record<string, unknown>>;
  limits: RunLimitTracker;
  runUsage: RoundContext["runUsage"];
  /** The run's scope (plan 255 Task 12), the one `executeRun` claimed the session with. */
  scope: RunScope;
  /** A `session.continue()` run: settle the tip's unanswered calls before the history is rebuilt. */
  continued?: boolean;
}): Promise<RoundContext> {
  const { session, input, options, runId, resumed, controller, model, startedAt, promptVersion, metadata, limits, runUsage, continued } =
    params;
  const run = params.scope;
  const loop = session.slots().resolve("loop", session.agent.config.slots?.loop);
  if (options.model && loop.runModel === "none") {
    throw new ModelError("run_model_unsupported", `Loop "${loop.name}" does not accept RunOptions.model`);
  }
  // A loop that never takes a turn has no use for a Prism provider: `RunOptions.model` is only passed through.
  run.provider = session.resolveRunProvider(options, loop.usesModel === false);
  throwIfAborted(controller.signal);
  session.emit({
    type: "run.started",
    sessionId: session.id,
    runId,
    traceId: run.traceId,
    ...(resumed ? { resumed: true } : {}),
    ...(continued ? { continued: true } : {}),
  });
  const startRecord: RunRecord = {
    id: runId,
    sessionId: session.id,
    traceId: run.traceId,
    branchId: session.currentLeafId,
    model,
    ...(model ? { provider: model.provider } : {}),
    idempotencyKey: session.runScope?.idempotencyKey,
    status: "running",
    startedAt,
    ...(promptVersion ? { promptVersion } : {}),
    ...session.runScope?.ownership,
  };
  await session.runScope?.ledger?.appendRun(redactRunLedgerRecord(startRecord, session.runScope?.redactor));

  run.toolResultOffload = createToolResultOffload({
    store: session.store,
    sessionId: session.id,
    ownership: session.scope,
    redactor: run.redactor,
    maxResultBytes: limits.limits.maxToolResultBytes,
    maxStoredBytes: ceilingsOf(session.agent).storedToolResultBytes,
    readable: loop.usesModel !== false,
    signal: delayedAbort(controller.signal, PUT_GRACE_MS),
    emit: (data) => session.emit(packageEventFor("kernel", session.id, runId, "tool.result_offload_failed", data)),
  });
  // Plan 243 Task 2: the run's tool-call id set, filled by the history walk below, the messages the run
  // appends, the calls it ingests, and the calls a resumed suspension owns.
  const callIds = new RunToolCallIds();
  for (const entry of resumed?.state?.pendingCalls ?? []) callIds.add(entry.call.id);
  if (resumed?.state?.pending) callIds.add(resumed.state.pending.call.id);
  for (const nested of resumed?.state?.nestedRuns ?? []) callIds.add(nested.toolCallId);
  run.toolCallIds = callIds;
  // Plan 231 Task 2: persisted results for the calls a stopped run left unanswered, so the repair below finds none.
  if (continued) await settleContinuationTip(session, runId);
  const repairedCalls = await session.rebuildHistory();
  // One event per run, after `run.started`: the provider view answered calls the branch never did.
  if (repairedCalls.length > 0) {
    session.emit(
      packageEventFor("kernel", session.id, runId, "history.repaired", { count: repairedCalls.length, callIds: [...repairedCalls] }),
    );
  }
  const { tools: listed } = activeTools(session.agent);
  const selected = selectRunTools(listed, options.tools?.only, resumed?.state?.toolNames);
  run.toolNames = selected.grant;
  // Run-local snapshot: concurrent runs and MCP refresh must not mutate this registry.
  const activeToolList = selected.tools;
  const activeSkills = session.resolveRunSkills(activeToolList, options.skills);
  // Progressive disclosure registers the `load_skill` bridge; eager renders every body up front.
  const disclosure = session.agent.config.skills?.disclosure ?? "progressive";
  const loadSkill =
    activeSkills.length > 0 && disclosure === "progressive"
      ? (() => {
          const maxInstructionBytes = ceilingsOf(session.agent).skillInstructionBytes;
          return createLoadSkillTool({ registry: createSkillRegistry(activeSkills, { maxInstructionBytes }), maxInstructionBytes });
        })()
      : undefined;
  const listedTools = loadSkill ? [...activeToolList, loadSkill] : activeToolList;
  const reader = readerTool(session, run, loop, listedTools.length > 0);
  const tools = reader ? [...listedTools, reader.tool] : listedTools;
  if (reader && !reader.advertised) run.toolsWithoutReader = listedTools;
  // `duplicate: "error"` fails closed when a host tool already owns `load_skill`/`read_tool_result`.
  const registry = createToolRegistry(tools, { duplicate: "error" });
  // A budget for a tool this run does not have cannot fail it (a tool source comes and goes), but a typo must show.
  const unknownBudgets = Object.keys(session.agent.config.tools?.budgets ?? {}).filter(
    (name) => !registry.get(name) && !listed.some((tool) => tool.name === name),
  );
  if (unknownBudgets.length > 0) {
    session.emit(packageEventFor("kernel", session.id, runId, "tool_budget.unknown", { names: unknownBudgets.slice(0, 8) }));
  }
  run.skills = activeSkills;
  if (options.model && JSON.stringify(options.model) !== JSON.stringify(session.agent.config.model)) {
    try {
      await session.appendEntry(
        createSessionEntry({
          sessionId: session.id,
          parentId: session.currentLeafId,
          runId,
          kind: "model_change",
          previousModel: session.agent.config.model,
          model: options.model,
        }),
        controller.signal,
      );
    } catch (error) {
      // An abort here skips only the model change: the run still stores its input below, then ends as aborted.
      if (!controller.signal.aborted || error !== controller.signal.reason) throw error;
    }
  }
  const inputMessages = [
    // An abort here still stores the input, as at the model change above.
    ...(await run.record((signal) =>
      session.hooks().transform(
        "run.input",
        inputToMessages(input).map((message) => session.redact(message)),
        { sessionId: session.id, runId, signal },
      ),
    )),
  ];
  for (const message of inputMessages) await session.appendMessage(message, runId);
  await session.autoCompact(runId, options, controller.signal, inputMessages);
  // Disabled cap (`null`) maps to +Infinity so loop comparisons never trip (`n >= null` would be true).
  const ceilings = ceilingsOf(session.agent);
  const maxToolRounds = resolveRunLimits(session.agent.config.limits, options.limits, ceilings).maxToolRounds ?? Number.POSITIVE_INFINITY;
  const systemInstructions = composeSystemPrompt(mergeSystemPromptConfig(session.agent.config.systemPrompt, options.systemPrompt), {
    base: session.agent.config.instructions,
  });
  const providerOptions = resolveRunProviderOptions(options, session.agent.config);
  const runModel = options.model ?? session.agent.config.model;
  // Plan 235 Task 3: mode resolution runs before any provider call or hook. `providerOptions` (kept on
  // `ctx`) still carries `structuredOutput` for the result and repair; requests get `requestOptions`.
  const structuredPlan = resolveStructuredOutputRun(runModel, providerOptions);
  const requestProviderOptions = structuredPlan.requestOptions;
  const structuredInstruction: PromptInstruction | undefined =
    structuredPlan.instruction === undefined ? undefined : { label: "Output format", text: structuredPlan.instruction };
  const validate = options.validate ?? session.agent.config.validator;
  const validation = session.agent.config.tools?.validation ?? "schema";
  const toolConcurrency = resolveToolConcurrency(
    session.agent.config.tools?.concurrency,
    options.tools?.concurrency,
    ceilings.toolConcurrency,
  );
  const inputLayout = options.inputLayout ?? session.agent.config.inputLayout;

  const ctx = {
    session,
    scope: run,
    input,
    options,
    runId,
    resumed,
    consumedResumed: new Set<string>(),
    controller,
    model,
    metadata,
    limits,
    registry,
    tools,
    activeSkills,
    inputMessages,
    maxToolRounds,
    systemInstructions,
    providerOptions,
    validate,
    validation,
    inputLayout,
    loop: undefined as unknown as LoopStrategy,
    runController: undefined as unknown as import("../../loop/index.js").RunController,
    dispatchToolCall: undefined as unknown as RoundContext["dispatchToolCall"],
    assembledTurn: false,
    toolCalls: 0,
    toolResults: [],
    runUsage,
  } as RoundContext;

  run.loopHistory = session.history;

  const dispatchBound = bindDispatchToolCall(ctx);
  ctx.dispatchToolCall = dispatchBound;

  const turnRequests = new TurnRequestBuilder(ctx, requestProviderOptions, structuredInstruction);

  const loopInternals: LoopInternals = {
    sessionId: session.id,
    runId,
    metadata,
    signal: controller.signal,
    history: session.history,
    input,
    inputMessages,
    maxToolRounds,
    restoredLoopState: resumed?.state?.loopState?.snapshot,
    recordLoopState: (value) => {
      run.loopCheckpoint = { value };
    },
    assemble: (nextInput, toolResults, turn, runOptions) => turnRequests.assemble(nextInput, toolResults, turn, runOptions),
    chargeToolRound: bindChargeToolRound(ctx),
    onToolRoundSettled: bindChargeStallRound(ctx),
    // Plan 231 Task 3: one checkpoint per completed tool round. A round that staged an ask suspends next and
    // writes its own `suspended_run` entry instead.
    ...(session.agent.config.durability === "turn"
      ? {
          onToolRoundComplete: async () => {
            if (session.runScope?.gatedRound?.size || session.runScope?.nestedRound?.size) return;
            await writeRunCheckpoint(session, { runId, model, limits });
          },
        }
      : {}),
    generate: async (request, requestSecrets) => {
      await suspendGatedRound(ctx);
      if (!ctx.assembledTurn) limits.charge("maxTurns");
      ctx.assembledTurn = false;
      // `model.request` transforms already ran in the controller; redaction is last so a transform
      // cannot un-redact. A `model.call` handler answers without a provider request by skipping `next`.
      // Fill-if-missing sessionId / cacheKey / cache defaults and the portable thinking intent, then
      // redact: both run after `model.request`, so a transform can neither skip them nor un-redact.
      const send = (
        candidate: import("../../contracts.js").ProviderRequest,
        secrets: readonly (string | undefined)[],
        sendContext: TurnSendContext = {},
      ) => {
        // What this turn sends beside the branch (after `context.build` and `model.request`): the compaction vote
        // adds it (`SessionHost.requestOverheadTokens`).
        // Measured only when read (plan 255 Task 11): with compaction off nothing reads it, and the walk is per send.
        const summaryTokens = turnRequests.lastSummaryTokens;
        let overhead: number | undefined;
        session.requestOverheadTokens = () => (overhead ??= requestOverheadTokens(candidate, summaryTokens));
        const stamped = applyDefaultProviderRequestOptions(candidate, {
          sessionId: session.id,
          thinkingLevel: options.thinkingLevel ?? session.agent.config.thinkingLevel,
        });
        const redactedRequest = session.redactProviderRequest(stamped);
        return generateWithRetry(
          session,
          redactedRequest,
          runId,
          options,
          controller.signal,
          [...secrets],
          run.loopTurn,
          (turnUsage, turn, attempt, call) => recordProviderUsage(ctx, turnUsage, turn, attempt, redactedRequest, call),
          ctx.toolResults,
          sendContext,
        );
      };
      const secrets = requestSecrets ?? [];
      const recover = (error: unknown) => {
        if (!(error instanceof ProviderOverflowRecovery)) throw error;
        const resend: TurnSendContext = { charged: error.preflight, ...(error.preflight ? { enforceCap: false } : {}) };
        return retryAfterOverflow(ctx, turnRequests, error, { request, secrets }, (next) => send(next.request, next.secrets, resend));
      };
      try {
        // A branch that just compacted keeps its fresh summary, as in `resolveAutoCompact`.
        const compacted = session.lastCompactionId !== undefined && session.lastCompactionId === session.currentLeafId;
        const first: TurnSendContext = compactionDisabled(session, options) ? {} : { enforceCap: !compacted };
        return await send(request, secrets, first).catch(recover);
      } catch (error) {
        // A soft steer can land on either send; it ends the turn, not the run.
        if (isSteerSoftInterrupt(error)) return { content: [], calls: [], started: false, usage: undefined };
        throw error;
      }
    },
    // Serial unless every call's tool is known, declares `effects`, and is not `exclusive`: undeclared
    // or unknown effects fail closed (plan 226 Task 4).
    isToolCallExclusive: (call) => {
      const tool = registry.get(call.name);
      return tool === undefined || tool.exclusive === true || tool.effects === undefined;
    },
    dispatchToolCall: dispatchBound,
    ask: (requests, askOptions) => resolveAskDecisions(ctx, requests, askOptions),
    externalCallId: (vendorId) => {
      // A resumed suspension's ready calls: the vendor's re-ask must reach the stored entry (plan 241's driver resume).
      const state = resumed?.state;
      const ready = (state?.pendingCalls ?? [])
        .filter((entry) => entry.status === "ready" && !ctx.consumedResumed.has(entry.approvalId))
        .map((entry) => entry.call);
      if (state?.pending?.status === "ready" && !ctx.consumedResumed.has(state.pending.call.id)) ready.push(state.pending.call);
      return callIds.external(vendorId, ready);
    },
    appendMessage: (message) => session.appendMessage(message, runId),
    hasPendingSteers: () => run.steers.length > 0,
    applyPendingSteers: () => session.applyPendingSteers(runId, controller.signal),
    drainSteers: () => session.drainSteers(runId, controller.signal),
    onSteer: (listener) => session.onSteer(listener),
    addUsage: async (usage) => {
      // Never priced: the vendor ran its own model calls, so only a cost it reports is real.
      const label = model ?? { provider: "external", model: session.agent.id };
      limits.recordUsage(usage);
      warnUnpriced(ctx, label, usage);
      runUsage.add(usage);
      // Usage a loop reports (a driver's vendor) reaches the `chargeTo` ancestor like a provider turn's does.
      await chargeAncestor(session, label, { usage });
    },
    onTurnStart: (turn) => {
      run.loopTurn = turn;
    },
    emit: (event) => session.emit(event),
  };
  /** Structured-output repairs queued this run; counted apart from `maxContinuations`. */
  let structuredRepairs = 0;
  ctx.loop = session.slots().resolve("loop", session.agent.config.slots?.loop);
  run.loop = ctx.loop;
  ctx.runController = createRunController({
    ...loopInternals,
    session: session as unknown as import("../../contracts.js").Session,
    model: options.model ?? session.agent.config.model,
    ...(options.external === undefined ? {} : { external: options.external }),
    loopOwner: session.slots().ownerOf("loop", session.agent.config.slots?.loop),
    resumable: isDurableLoop(ctx.loop),
    limits,
    record: run.record,
    hooks: session.hooks(),
    maxContinuations: limits.limits.maxContinuations,
    toolConcurrency,
    assemble: (nextInput, turn, runOptions) => loopInternals.assemble(nextInput, undefined, turn, runOptions),
    externalState: (key) => session.externalState(ctx.loop.name, key),
    effectsFor: (call) => {
      const tool = registry.get(call.name);
      return tool ? resolveToolEffects(tool) : ALL_TOOL_CAPABILITY_KINDS;
    },
    endsRun: (call) => registry.get(call.name)?.endsRun === true,
    capToolResult: bindCapToolResult(ctx),
    queueContinuation: (continuation) => {
      const messages: Message[] = [{ role: "user", content: [{ type: "text", text: continuation.reason }] }];
      if (continuation.steer !== undefined) {
        messages.push(
          typeof continuation.steer === "string"
            ? { role: "user", content: [{ type: "text", text: continuation.steer }] }
            : continuation.steer,
        );
      }
      try {
        // Same path a host steer takes: same redaction and the same 8-message / 64 KiB caps.
        session.steer(messages);
      } catch (_error) {
        throw new HookError("run.end continuation could not be queued", { owner: "kernel", hook: "run.end" });
      }
    },
    structuredOutputRepair: () => {
      const structured = providerOptions?.structuredOutput;
      // Only a natural end: a stop or limit already decided this run's outcome.
      if (!structured || ctx.loopFinishReason || run.refusal) return undefined;
      if (structuredRepairs >= (structured.repair ?? DEFAULT_STRUCTURED_OUTPUT_REPAIRS)) return undefined;
      const parsed = parseStructuredOutput(finalAssistantMessage(session.history).text, structured);
      if (!("outputError" in parsed)) return undefined;
      structuredRepairs += 1;
      return structuredOutputRepairMessage(structured, parsed.outputError);
    },
    setFinishReason: (reason, detail) => {
      ctx.loopFinishReason = reason;
      ctx.loopStopDetail = detail === undefined ? undefined : boundedHookStopDetail(session, detail);
    },
    finishReason: () => ctx.loopFinishReason,
    usage: () => runUsage.value(),
  });
  return ctx;
}

/**
 * Active runs per strategy object that keeps loop state on itself (`snapshot`/`restore`, no `state: "run"`).
 * Module-level because one strategy object can be shared across agents (plan 231 Task 4).
 */
const strategyStateRuns = new WeakMap<LoopStrategy, number>();

function strategyStateLoop(loop: LoopStrategy | undefined): LoopStrategy | undefined {
  if (!loop || loop.state === "run") return undefined;
  return typeof loop.snapshot === "function" || typeof loop.restore === "function" ? loop : undefined;
}

/**
 * Plan 255 Task 6: every refusal a run can raise before it claims the session, in one place. `executeRun` calls it
 * right before its claim; `resume()` calls it before it writes its claim entry and restores the stored session
 * state, so a refused resume changes nothing and its suspension stays resumable.
 */
export function assertRunCanStart(
  session: SessionHost,
  options: ResolvedRunOptions,
  runId: string,
  resumed?: ActiveDurableRun,
): {
  readonly promptVersion: ReturnType<typeof assertPromptVersionRef>;
  readonly resolvedLimits: ReturnType<typeof resolveRunLimits>;
  readonly sharedStateLoop: LoopStrategy | undefined;
} {
  assertTraceId(options.traceId);
  const storedTraceId = resumed?.state?.traceId;
  if (storedTraceId !== undefined) assertTraceId(storedTraceId, "AgentRunState.traceId");
  const promptVersion = assertPromptVersionRef(options.promptVersion);
  const requestedLimits = options.limits;
  const ceilings = ceilingsOf(session.agent);
  const resolvedLimits = resolveRunLimits(session.agent.config.limits, requestedLimits, ceilings);
  // Only a resume has durable options: a fresh run allocates its private cell at suspension.
  const durableOptions = resumed?.options;
  if (durableOptions) {
    validateRunStateOptions(durableOptions, ceilings.runStateBytes);
    if (options.model || options.effectStore)
      throw new AgentRunStateError("Durable runs require model, loop, and effect store on AgentConfig for fingerprinting");
    const configuredLoop = assignedLoop(session.agent);
    if (configuredLoop && !isDurableLoop(configuredLoop)) {
      throw new AgentLoopStateError(
        "ERR_PRISM_LOOP_NOT_DURABLE",
        'Custom LoopStrategy on a durable run requires state: "run" or snapshot and restore hooks',
      );
    }
    // Fingerprint drift fails closed on a store-slot resume too (`session.resume` bypasses
    // `prepareAgentRunResume`). Covers the hook-id set, tools, model, and definition revision.
    if (resumed?.state && resumed.state.fingerprint !== agentFingerprint(session.agent, resumed.state.definitionRevision)) {
      throw new AgentRunStateError("Agent definition revision or fingerprint mismatch on resume");
    }
  }
  if (session.agent.config.durability === "turn") {
    const configuredLoop = assignedLoop(session.agent);
    if (configuredLoop && !isDurableLoop(configuredLoop)) {
      throw new AgentLoopStateError(
        "ERR_PRISM_LOOP_NOT_DURABLE",
        'Custom LoopStrategy with durability: "turn" requires state: "run" or snapshot and restore hooks',
      );
    }
  }
  // Plan 255 Task 6: a refused run never started, so it emits nothing (a `run.failed` here would reach the live run's
  // subscribers and ledger under a foreign run id). A `resume()` reservation holds the session for its own run id.
  if (liveRun(session) || (session.runReservation !== undefined && session.runReservation !== runId)) {
    throw new Error("Agent session already has an active run");
  }
  // Plan 231 Task 4: a strategy that keeps its state on the strategy object serves one run at a time.
  const sharedStateLoop = strategyStateLoop(assignedLoop(session.agent));
  if (sharedStateLoop && (strategyStateRuns.get(sharedStateLoop) ?? 0) > 0) {
    throw new AgentLoopStateError(
      "ERR_PRISM_LOOP_SHARED_STATE",
      `Loop ${sharedStateLoop.name} keeps its state on the strategy object and already has an active run; declare state: "run" and use run.checkpoint / run.restored`,
    );
  }
  session.checkSessionLimitsForStart();
  // Plan 255 Task 4: a handle whose `close()` began never claims a run (the last synchronous check before the claim).
  if (session.isClosing()) throw new SessionClosedError();
  return { promptVersion, resolvedLimits, sharedStateLoop };
}

/** Host-supplied > resumed/continued stored state > active `chargeTo` ancestor > fresh W3C-shaped trace id. */
function resolveRunTraceId(_session: SessionHost, options: ResolvedRunOptions, resumed: ActiveDurableRun | undefined): string {
  if (options.traceId !== undefined) return options.traceId;
  const storedTraceId = resumed?.state?.traceId;
  if (storedTraceId !== undefined) return storedTraceId;
  const target = options.chargeTo ? viewSessions.get(options.chargeTo) : undefined;
  return (target ? liveRun(target)?.traceId : undefined) ?? createTraceId();
}

export async function executeRun(
  session: SessionHost,
  input: AgentInput,
  options: ResolvedRunOptions,
  runId: string,
  resumed?: ActiveDurableRun,
  continued = false,
): Promise<RunResult> {
  const { promptVersion, resolvedLimits, sharedStateLoop } = assertRunCanStart(session, options, runId, resumed);

  // Plan 255 Task 3: build everything that can throw (a package redactor factory, the limit tracker on a
  // stored counter or deadline) before the session is claimed, so a throw leaves no active run behind.
  const controller = new AbortController();
  const redactor = session.runRedactor(options.redactor ?? session.agent.config.redactor);
  const model = options.model ?? session.agent.config.model;
  const startedAt = new Date().toISOString();
  const traceId = resolveRunTraceId(session, options, resumed);
  let runError: ErrorInfo | undefined;
  let runStatus: AgentRunStatus = "succeeded";
  // Set only on the clean-success path; the finish ledger record carries them (plan 084 Task 2).
  let stopReason: AgentFinishReason | undefined;
  let stopDetail: string | undefined;
  const runUsage = createUsageAccumulator();
  let usage: Usage | undefined;
  const metadata = {
    ...session.agent.config.metadata,
    ...session.metadata,
    ...options.metadata,
  };
  const limits = new RunLimitTracker(resolvedLimits, {
    onExceeded: (breach) => {
      // No event here: the run's single `run.failed` (with `limit` and `attribution`) is emitted by
      // the catch below, so a limit death never produces two outcome records.
      controller.abort(new RunLimitError(breach));
    },
    snapshot: resumed?.state?.counters,
    deadlineAt: resumed?.state?.deadlineAt,
    toolRoundDigests: resumed?.state?.toolRoundDigests,
    toolBudgets: resolveToolBudgets(session.agent.config.tools?.budgets, options.tools?.budgets),
    toolBudgetUsage: resumed?.state?.toolBudgets,
    sessionDeadlineAt: session.resolvedSessionLimits.deadline ?? undefined,
    session: session.sessionLimitsTracker.runLimitTracker,
  });
  if (resumed) session.invalidateSnapshot();

  // The claim: nothing between here and the `try` throws.
  const cleanupSignal = bridgeAbort(options.signal, controller);
  if (session.runReservation === runId) session.runReservation = undefined;
  const runScope = createRunScope({
    id: runId,
    traceId,
    nextEventSeq: (resumed?.state?.lastEventSeq ?? 0) + 1,
    controller,
    redactor,
    ledger: options.runLedger ?? session.agent.config.runLedger,
    effectStore: options.effectStore ?? session.agent.config.effectStore,
    ownership: options.ownership,
    principal: options.principal ?? session.agent.config.principal,
    // Plan 232 Task 2: the ancestor `chargeTo` names was checked before this run started (`runInternal`).
    chargeTo: options.chargeTo ? packageCallSeamOf(options.chargeTo) : undefined,
    idempotencyKey: options.idempotencyKey ?? session.agent.config.idempotencyKey,
    metadata,
    promptVersion,
    limits,
    // Deltas stream live unless a layer opts into `limits.bufferOutput` (plan 228 Task 2).
    limitOutputBuffer: resolvedLimits.bufferOutput,
    loopCheckpoint: resumed?.state?.loopState ? { value: resumed.state.loopState.snapshot } : undefined,
  });
  session.runScope = runScope;
  session.durable = resumed;
  session.sessionLimitsTracker.setRunExceededHandler((breach) => {
    controller.abort(new RunLimitError(breach));
  });
  const announcement = session.pendingRunAnnouncement;
  if (announcement?.runId === runId) {
    session.pendingRunAnnouncement = undefined;
    session.emit(announcement.event);
  }

  if (sharedStateLoop) strategyStateRuns.set(sharedStateLoop, (strategyStateRuns.get(sharedStateLoop) ?? 0) + 1);
  try {
    const ctx = await assembleRoundContext({
      session,
      input,
      options,
      runId,
      resumed,
      controller,
      model,
      startedAt,
      promptVersion,
      metadata,
      limits,
      runUsage,
      scope: runScope,
      continued,
    });
    // From here a package's model call that passes this session is charged to this run (plan 225 Task 5).
    runScope.packageUsage = async (callModel, callUsage, callRequest, scope) => {
      await recordPackageCallUsage(ctx, callModel, callUsage, callRequest, scope);
    };

    await replayDurableNestedAndPending(ctx);

    const resumedLoopState = resumed?.state?.loopState;
    if (resumedLoopState) {
      if (ctx.loop.name !== resumedLoopState.name || (ctx.loop.revision ?? "1") !== resumedLoopState.revision) {
        throw new AgentLoopStateError(
          "ERR_PRISM_LOOP_REVISION",
          `Loop ${resumedLoopState.name} revision ${resumedLoopState.revision} does not match the resumed durable run`,
        );
      }
      // A `state: "run"` loop reads it as `run.restored`; only a strategy-level loop is restored in place.
      if (ctx.loop.state !== "run") ctx.loop.restore?.(resumedLoopState.snapshot);
    }
    const loopUsage = await runLoopUntilSettled(ctx);
    stopReason = ctx.loopFinishReason;
    stopDetail = ctx.loopStopDetail;
    usage = runUsage.value() ?? loopUsage;
    session.recordSessionRunCompleted();
    return await persistSucceeded(ctx, loopUsage);
  } catch (error) {
    if (error instanceof AgentRunSuspended) {
      runStatus = "suspended";
      const version = error.state.version!;
      session.emit({ type: "run.suspended", sessionId: session.id, runId, interruption: error.interruption, version });
      return session.buildRunResult({
        runId,
        traceId,
        status: "suspended",
        runState: error.state,
        interruption: error.interruption,
      });
    }
    session.recordSessionRunCompleted();
    runError = errorToErrorInfo(error);
    // Plan 230 Task 2: another writer moved the session's tip (or removed the parent) under this run.
    if (isSessionAppendConflict(error) && error.conflict.idempotencyDuplicate !== true)
      runError = { ...runError, code: SESSION_CONFLICT_CODE };
    // A terminal abort (dispose or close) wins over whatever the interrupted await threw, so the run's code is stable.
    if (terminalAbortCode(controller.signal) !== undefined) {
      runError = errorToErrorInfo(controller.signal.reason);
    }
    const breach =
      error instanceof RunLimitError
        ? error.breach
        : (limits.breach ??
          (controller.signal.aborted && controller.signal.reason instanceof RunLimitError ? controller.signal.reason.breach : undefined));
    // Built once: the event and the terminal result carry the same attribution payload (plan 108 T5).
    const exhaustion = breach ? describeBudgetExhaustion(limits, breach, runScope.recentToolCalls) : undefined;
    // Terminal attribution before the terminal `error`/finish records, so a subscriber that stops
    // at the first terminal event still sees why the run died (plan 087 T2).
    // One terminal record: `run.failed` carries the redacted error plus, when a ceiling ended the
    // run, the breached limit and the plan-087/108 attribution (the former `run_limit_exceeded` and
    // `budget_exhausted`). Subscribers that stop at the first terminal event still see why it died.
    session.emit({
      type: "run.failed",
      sessionId: session.id,
      runId,
      error: runError,
      ...(breach ? { limit: breach } : {}),
      ...(exhaustion
        ? {
            attribution: {
              consumed: exhaustion.consumed,
              closestOtherAxes: exhaustion.closestOtherAxes,
              recentToolCalls: exhaustion.recentToolCalls,
            },
          }
        : {}),
    });
    runStatus = breach ? "failed" : controller.signal.aborted ? "aborted" : "failed";
    const runState = session.durable?.state
      ? await persistDurable(session, {
          ...session.durable.state,
          status: runStatus,
          interruption: undefined,
          loopState: undefined,
          pendingCalls: undefined,
          nestedRuns: undefined,
          stickyDecisions: undefined,
        })
      : undefined;
    const result = session.buildRunResult({
      runId,
      traceId,
      status: runStatus,
      usage: runUsage.value() ?? usage,
      limit: breach,
      attribution: exhaustion && {
        consumed: exhaustion.consumed,
        closestOtherAxes: exhaustion.closestOtherAxes,
        recentToolCalls: exhaustion.recentToolCalls,
      },
      error: runError,
      abortReason: !breach && controller.signal.aborted ? String(controller.signal.reason) : undefined,
      runState,
    });
    return result;
  } finally {
    if (sharedStateLoop) {
      const active = (strategyStateRuns.get(sharedStateLoop) ?? 1) - 1;
      if (active > 0) strategyStateRuns.set(sharedStateLoop, active);
      else strategyStateRuns.delete(sharedStateLoop);
    }
    await cleanupRun({ session, scope: runScope, cleanupSignal, model, startedAt, runStatus, runError, stopReason, stopDetail });
  }
}
