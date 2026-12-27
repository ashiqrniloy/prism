/**
 * The run's turn-request builder and its provider-overflow retry (plan 255 Task 13), split out of
 * `assembleRoundContext`. The builder owns the per-run assembly state the closures used to share.
 */

import type { JsonValue, ProviderRequest, ProviderRequestOptions, ToolDefinition, ToolResult } from "../../contracts.js";
import type { AgentInput, PromptInstruction } from "../../input.js";
import { assembleProviderInput } from "../../input.js";
import type { RunTurnOptions } from "../../loop/index.js";
import { applyRequestTransforms } from "../../loop/request-draft.js";
import { estimateTextTokens } from "../../models/estimate.js";
import { errorToErrorInfo } from "../../redaction.js";
import { ceilingsOf } from "../../run-limits.js";
import { applyRestoredSkillBodies } from "../../skill-load.js";
import { clampTurnToolNames } from "../../tools.js";
import { type ContextOverflowCounts, ContextOverflowError, contextOverflowMessage, ProviderOverflowRecovery } from "../context-overflow.js";
import { throwIfAborted } from "../helpers.js";
import { ModelError } from "../model-errors.js";
import { tryAgentRuntime } from "../runtime-registry.js";
import type { RoundContext, SessionHost } from "./types.js";

/** The inputs of one assembly: an overflow retry rebuilds from these, not from the old bytes. */
interface TurnAssembly {
  readonly nextInput: AgentInput;
  readonly turn: number;
  readonly runOptions?: RunTurnOptions;
}

/** Builds each provider request of one run. One per run; its state is the last assembly's. */
export class TurnRequestBuilder {
  /** The carried summaries' tokens in the last assembly, as the compaction vote estimates them. */
  lastSummaryTokens = 0;
  /** The inputs of the last per-turn assembly, or `undefined` before the first. */
  lastAssembly: TurnAssembly | undefined;

  constructor(
    private readonly ctx: RoundContext,
    /** Request options without `structuredOutput` (plan 235 Task 3: requests get `requestOptions`). */
    private readonly requestProviderOptions: ProviderRequestOptions | undefined,
    private readonly structuredInstruction: PromptInstruction | undefined,
  ) {}

  /** One turn's request with its bookkeeping: the `maxTurns` charge, the per-turn compaction vote, the record. */
  async assemble(
    nextInput: AgentInput,
    toolResults: readonly ToolResult[] | undefined,
    turn: number | undefined,
    runOptions?: RunTurnOptions,
  ): Promise<ProviderRequest> {
    const { session, limits, runId, options, controller } = this.ctx;
    limits.charge("maxTurns");
    const turnIndex = turn ?? 1;
    if (turnIndex > 1) {
      await session.autoCompactTurn(runId, options, controller.signal, turnIndex);
    }
    this.lastAssembly = { nextInput, turn: turnIndex, ...(runOptions === undefined ? {} : { runOptions }) };
    return this.build(nextInput, toolResults, turn, runOptions);
  }

  /** Assemble one request without the per-turn bookkeeping, so overflow recovery can rebuild it. */
  async build(
    nextInput: AgentInput,
    toolResults: readonly ToolResult[] | undefined,
    turn: number | undefined,
    runOptions?: RunTurnOptions,
  ): Promise<ProviderRequest> {
    const { session, options, runId, metadata, controller, activeSkills, inputLayout, systemInstructions } = this.ctx;
    const ceilings = ceilingsOf(session.agent);
    const turnTools = this.turnTools(turn ?? 1, runOptions);
    const turnModel = options.model ?? session.agent.config.model;
    if (!turnModel) throw new ModelError("no_model", "A provider turn needs a model, and this agent was created without one");
    const summaries = (await session.snapshot()).summaries;
    this.lastSummaryTokens = summaries.reduce((sum, summary) => sum + estimateTextTokens(summary), 0);
    const request = await assembleProviderInput({
      model: turnModel,
      input: nextInput,
      history: session.history,
      summaries,
      toolResults: toolResults ?? [],
      turn,
      inputLayout,
      systemInstructions: runOptions?.system ?? systemInstructions,
      skills: session.restoredSkillBodies.length
        ? applyRestoredSkillBodies(activeSkills, session.restoredSkillBodies, {
            bodyBytes: ceilings.skillInstructionBytes,
            totalBytes: ceilings.runStateBytes,
          })
        : activeSkills,
      skillsDisclosure: session.agent.config.skills?.disclosure,
      skillsCatalog: session.agent.config.skills?.catalog,
      deferSkillsCatalog: true,
      loadedSkills: session.loadedSkills,
      tailSegments: this.ctx.scope.tailSegments,
      tools: turnTools,
      resourceLoader: session.agent.config.resourceLoader,
      trust: session.agent.config.trust,
      providerOptions: this.requestProviderOptions,
      ...(this.structuredInstruction ? { instructions: this.structuredInstruction } : {}),
      redactor: session.runScope?.redactor,
      sessionId: session.id,
      runId,
      metadata,
      signal: controller.signal,
    });
    this.ctx.assembledTurn = true;
    return request;
  }

  /** The tools this turn advertises; sets `ctx.turnAllow` to the names it may call. */
  private turnTools(turnIndex: number, runOptions: RunTurnOptions | undefined): readonly ToolDefinition[] {
    const { ctx } = this;
    const { session, runId } = ctx;
    const tools = ctx.scope.toolsWithoutReader ?? ctx.tools;
    let turnTools = tools;
    // Package tools hidden by their `when` predicate for this session: not advertised and not
    // callable (`dispatchFilter` allows only `turnAllow`), unless `allowHiddenToolCalls` is set.
    const hidden = hiddenPackageTools(session, tools);
    if (hidden) {
      turnTools = tools.filter((tool) => !hidden.has(tool.name));
      ctx.turnAllow = hidden.size > 0 ? turnTools.map((tool) => tool.name) : undefined;
    }
    const requestedTools = runOptions?.tools;
    if (requestedTools === false) {
      ctx.turnAllow = [];
      return [];
    }
    if (!Array.isArray(requestedTools)) return turnTools;
    const clamped = clampTurnToolNames(turnTools, requestedTools);
    if (clamped.dropped.length > 0) {
      session.emit({
        type: "package.event",
        sessionId: session.id,
        runId,
        package: "kernel",
        name: "tools.clamped",
        data: { turn: turnIndex, dropped: clamped.dropped } as unknown as JsonValue,
      });
    }
    ctx.turnAllow = clamped.tools.map((tool) => tool.name);
    return clamped.tools;
  }
}

/** One send of a turn: the assembled, transformed request and the secrets its transforms named. */
interface TurnSend {
  readonly request: ProviderRequest;
  readonly secrets: readonly (string | undefined)[];
}

/**
 * The provider rejected the request for size before any output. Compact once (the provider already decided;
 * `compaction.when` is not consulted), rebuild from the shrunken branch, and retry the same turn exactly once.
 * No `maxTurns` charge: this is still one turn.
 *
 * When the kernel's own token count stopped the send (`overflow.preflight`), nothing was rejected yet, so a turn
 * that cannot be compacted sends `original` and lets the provider decide.
 */
export async function retryAfterOverflow<T>(
  ctx: RoundContext,
  builder: TurnRequestBuilder,
  overflow: ProviderOverflowRecovery,
  original: TurnSend,
  send: (candidate: TurnSend) => Promise<T>,
): Promise<T> {
  const { session, runId, options, controller } = ctx;
  /** The turn's last send: another rejection is terminal, with what recovery had done by then. */
  const sendLast = async (candidate: TurnSend, done: Pick<ContextOverflowCounts, "afterCompaction" | "compactionFailed">): Promise<T> => {
    try {
      return await send(candidate);
    } catch (retryError) {
      if (!(retryError instanceof ProviderOverflowRecovery)) throw retryError;
      const counts = { ...retryError.counts, ...done };
      throw new ContextOverflowError(contextOverflowMessage(counts), counts, retryError.info);
    }
  };
  const last = builder.lastAssembly;
  if (!last) {
    if (overflow.preflight) return sendLast(original, {});
    const counts = { ...overflow.counts, afterCompaction: true };
    throw new ContextOverflowError(contextOverflowMessage(counts), counts, overflow.info);
  }
  try {
    // The run's input is sent beside the history on its first turn only; later its message must stay in the history.
    const beside = Array.isArray(last.nextInput) && last.nextInput.length === 0 ? [] : ctx.inputMessages;
    await session.compactOverflow(runId, options, controller.signal, beside);
  } catch (compactionError) {
    // An abort during recovery propagates (the run appends nothing); only a real compaction
    // failure becomes the terminal overflow error.
    throwIfAborted(controller.signal);
    if (overflow.preflight) {
      session.emit({
        type: "compaction.completed",
        sessionId: session.id,
        runId,
        trigger: "overflow",
        error: errorToErrorInfo(compactionError),
      });
      return sendLast(original, { compactionFailed: true });
    }
    const counts = { ...overflow.counts, compactionFailed: true };
    throw new ContextOverflowError(contextOverflowMessage(counts), counts, compactionError);
  }
  throwIfAborted(controller.signal);
  const rebuilt = await builder.build(last.nextInput, undefined, last.turn, last.runOptions);
  const retry = await applyRequestTransforms(session.hooks(), { sessionId: session.id, runId }, rebuilt);
  return sendLast({ request: retry.request, secrets: retry.secrets }, { afterCompaction: true });
}

/**
 * Package tools whose `when` predicate hides them from this session this turn, or `undefined` when no
 * package tool has a predicate. A predicate that throws or answers falsy hides the tool (fail closed).
 */
function hiddenPackageTools(session: SessionHost, tools: readonly ToolDefinition[]): Set<string> | undefined {
  const entries = tryAgentRuntime(session.agent)
    ?.packages.tools()
    .filter((entry) => entry.when);
  if (!entries?.length) return undefined;
  const present = new Set(tools.map((tool) => tool.name));
  const hidden = new Set<string>();
  for (const { owner, tool, when } of entries) {
    if (!present.has(tool.name)) continue;
    let visible = false;
    try {
      visible = Boolean(when?.(session.sessionContextFor(owner)));
    } catch {
      visible = false;
    }
    if (!visible) hidden.add(tool.name);
  }
  return hidden;
}
