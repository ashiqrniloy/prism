import type { Message, SessionContext } from "@arnilo/prism";
import { estimateTextBytes } from "@arnilo/prism";
import { DEFAULT_SUMMARY_CONCURRENCY, eligibleFoldRow, type FoldRowCache } from "./fold-row.js";

export { toolResultFoldText } from "./fold-row.js";

export const DEFAULT_TOOL_RESULT_FOLD_MIN_AGE_TURNS = 2;
export const DEFAULT_TOOL_RESULT_FOLD_MIN_BYTES = 4_096;
export const DEFAULT_TOOL_RESULT_FOLD_MAX_SUMMARY_BYTES = 512;
export const DEFAULT_TOOL_RESULT_FOLD_KEEP_LAST = 3;
export const DEFAULT_TOOL_RESULT_FOLD_CLEAR_AT_LEAST_TOKENS = 0;

export const TOOL_RESULT_FOLD_TURN_METADATA_KEY = "prismToolResultTurn" as const;

export interface ToolResultFoldInput {
  readonly sessionId: string;
  readonly runId: string;
  readonly turn: number;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly text: string;
}

export interface ToolResultFoldOptions {
  readonly summaryConcurrency?: number;
  readonly minAgeTurns?: number;
  readonly minBytes?: number;
  readonly maxSummaryBytes?: number;
  /** Newest tool results batch mode never folds; ignored when `clearAtLeastTokens` is `0`. */
  readonly keepLast?: number;
  /** Tool names never folded. */
  readonly excludeTools?: readonly string[];
  /** Batch size in tokens. `0` keeps the per-turn behavior (fold every eligible result). */
  readonly clearAtLeastTokens?: number;
  readonly summarize: (input: ToolResultFoldInput) => Promise<string> | string;
}

export interface ResolvedToolResultFoldOptions {
  readonly summaryConcurrency: number;
  /** Shared by planning and projection for a single session. */
  readonly rowCache?: FoldRowCache;
  readonly minAgeTurns: number;
  readonly minBytes: number;
  readonly maxSummaryBytes: number;
  readonly keepLast: number;
  readonly excludeTools: readonly string[];
  readonly clearAtLeastTokens: number;
  readonly summarize: (input: ToolResultFoldInput) => Promise<string> | string;
}

export interface FoldToolResultsContext {
  readonly sessionId: string;
  readonly runId: string;
  readonly turn: number;
  readonly signal?: AbortSignal;
  /** When set, only these tool-call ids are folded; every other row is returned untouched. */
  readonly restrictToToolCallIds?: ReadonlySet<string>;
}

/** Run overrides agent; disabled when neither supplies `summarize`. */
export function resolveToolResultFold(
  run?: ToolResultFoldOptions,
  agent?: ToolResultFoldOptions,
): ResolvedToolResultFoldOptions | undefined {
  const options = run ?? agent;
  if (!options?.summarize) return undefined;
  const summaryConcurrency = options.summaryConcurrency ?? DEFAULT_SUMMARY_CONCURRENCY;
  const minAgeTurns = options.minAgeTurns ?? DEFAULT_TOOL_RESULT_FOLD_MIN_AGE_TURNS;
  const minBytes = options.minBytes ?? DEFAULT_TOOL_RESULT_FOLD_MIN_BYTES;
  const maxSummaryBytes = options.maxSummaryBytes ?? DEFAULT_TOOL_RESULT_FOLD_MAX_SUMMARY_BYTES;
  const keepLast = options.keepLast ?? DEFAULT_TOOL_RESULT_FOLD_KEEP_LAST;
  const clearAtLeastTokens = options.clearAtLeastTokens ?? DEFAULT_TOOL_RESULT_FOLD_CLEAR_AT_LEAST_TOKENS;
  // Host-set: the host's value is the cap (plan 239 Task 5).
  assertRange(summaryConcurrency, "summaryConcurrency", 1);
  assertRange(minAgeTurns, "minAgeTurns", 1);
  assertRange(minBytes, "minBytes", 1);
  assertRange(maxSummaryBytes, "maxSummaryBytes", 1);
  assertRange(keepLast, "keepLast", 0);
  assertRange(clearAtLeastTokens, "clearAtLeastTokens", 0);
  const excludeTools = [...(options.excludeTools ?? [])];
  if (excludeTools.some((name) => typeof name !== "string" || name.length === 0 || name.length > 256)) {
    throw new TypeError("toolResultFold.excludeTools must be non-empty names of at most 256 characters");
  }
  return {
    summaryConcurrency,
    minAgeTurns,
    minBytes,
    maxSummaryBytes,
    keepLast,
    excludeTools,
    clearAtLeastTokens,
    summarize: options.summarize,
  };
}

/** Projection-only fold for history tool messages; does not mutate the input array. */
export async function foldToolResultHistory(
  history: readonly Message[],
  options: ResolvedToolResultFoldOptions,
  context: FoldToolResultsContext,
): Promise<readonly Message[]> {
  if (history.length === 0) return history;
  if (context.restrictToToolCallIds?.size === 0) return history;
  const turns = inferToolResultTurns(history);
  const out = history.slice();
  let next = 0;
  async function worker() {
    while (next < history.length) {
      const index = next++;
      const message = history[index]!;
      if (message.role !== "tool") continue;
      const block = message.content.find((part) => part.type === "tool_result");
      if (!block || options.excludeTools.includes(block.name)) continue;
      if (context.restrictToToolCallIds && !context.restrictToToolCallIds.has(block.toolCallId)) continue;
      const turn = turns[index] ?? context.turn;
      if (context.turn - turn < options.minAgeTurns) continue;
      const row = eligibleFoldRow(message, block, options);
      if (!row) continue;
      throwIfAborted(context.signal);
      if (row.stub === undefined) {
        let summary = "";
        try {
          const body = await options.summarize({
            sessionId: context.sessionId,
            runId: context.runId,
            turn,
            toolCallId: block.toolCallId,
            toolName: block.name,
            text: row.text,
          });
          summary = capToolResultSummary(String(body), options.maxSummaryBytes);
        } catch {
          // A failed summary still clears the payload.
        }
        throwIfAborted(context.signal);
        row.stub = foldedToolResultStub(block.name, block.toolCallId, summary, row.bytes);
      }
      out[index] = {
        ...message,
        content: message.content.map((part) => (part === block ? { ...block, result: row.stub, error: undefined } : part)),
        metadata: { ...message.metadata, prismFolded: true },
      };
    }
  }
  await Promise.all(Array.from({ length: Math.min(history.length, options.summaryConcurrency) }, worker));
  return out;
}

/** A batch decision: which rows this request folds, and which ids advance the persisted frontier. */
export interface ToolResultFoldSelection {
  readonly foldToolCallIds: ReadonlySet<string>;
  readonly advance: readonly string[];
}

/** Cache-aware batch plan (plan 194 Task 4): fold every already-cleared row, and fold pending rows
 *  only once their combined original size reaches `clearAtLeastTokens`. A held batch returns exactly
 *  the frontier's rows, so the provider view is byte-identical up to the new tail. */
export function planToolResultFoldBatch(
  history: readonly Message[],
  options: ResolvedToolResultFoldOptions,
  context: { readonly turn: number; readonly clearedToolCallIds: ReadonlySet<string> },
): ToolResultFoldSelection {
  const turns = inferToolResultTurns(history);
  const pending: string[] = [];
  let pendingTokens = 0;
  let kept = 0;
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]!;
    if (message.role !== "tool") continue;
    const block = message.content.find((part) => part.type === "tool_result");
    if (!block || kept++ < options.keepLast) continue;
    if (context.clearedToolCallIds.has(block.toolCallId) || options.excludeTools.includes(block.name)) continue;
    if (context.turn - (turns[index] ?? context.turn) < options.minAgeTurns) continue;
    const row = eligibleFoldRow(message, block, options);
    if (!row) continue;
    pending.push(block.toolCallId);
    pendingTokens += row.tokens;
  }
  const advance = pendingTokens >= options.clearAtLeastTokens ? pending.reverse() : [];
  return {
    foldToolCallIds: new Set([...context.clearedToolCallIds, ...advance]),
    advance,
  };
}

export function foldedToolResultHeader(toolName: string, toolCallId: string, summary: string): string {
  return `Tool result ${toolName} [${toolCallId}]: ${summary}`;
}

/** The fold stub: names the tool, the call id, and the original payload size, so the model can
 *  decide to re-run the tool instead of guessing what it lost. */
export function foldedToolResultStub(toolName: string, toolCallId: string, summary: string, originalBytes: number): string {
  return `[folded: ${toolName} [${toolCallId}], ${formatByteCount(originalBytes)} bytes — re-run the tool to see it again] ${summary}`;
}

function formatByteCount(bytes: number): string {
  return String(bytes).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** UTF-8 cap that never splits a multi-byte character. Shared with the attention
 *  compiler's host-summarize path so both cap host text identically. */
export function capToolResultSummary(summary: string, maxBytes: number): string {
  const bytes = estimateTextBytes(summary);
  if (bytes <= maxBytes) return summary;
  const encoded = new TextEncoder().encode(summary);
  const suffix = new TextEncoder().encode("…");
  let end = Math.max(0, maxBytes - suffix.length);
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return `${new TextDecoder().decode(encoded.slice(0, end))}…`;
}

/** Provider turn per history index: assistant messages advance the turn, tool rows use
 *  their `prismToolResultTurn` stamp when present and the last assistant turn otherwise.
 *  Shared with the attention compiler so age gates match the fold exactly. */
export function inferToolResultTurns(history: readonly Message[]): readonly number[] {
  const turns: number[] = new Array(history.length).fill(1);
  let providerTurn = 0;
  let toolTurn = 1;
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index]!;
    const stamped = readToolResultTurn(message.metadata);
    if (message.role === "assistant") {
      providerTurn += 1;
      toolTurn = providerTurn;
    }
    if (message.role === "tool") {
      turns[index] = stamped ?? toolTurn;
    }
  }
  return turns;
}

function readToolResultTurn(metadata: Readonly<Record<string, unknown>> | undefined): number | undefined {
  const value = metadata?.[TOOL_RESULT_FOLD_TURN_METADATA_KEY];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function assertRange(value: number, name: string, min: number): void {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new TypeError(`toolResultFold.${name} must be a safe integer of at least ${min}`);
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Tool result fold aborted");
}

/* ------------------------------------------------------------------------------------------------
 * Summarize strategies (plan 158 Task 7). The kernel option was a host function; package config is
 * JSON, so the package ships the two shapes a config can name. A host that needs something else
 * registers its own `context.build` handler or uses the library's function option.
 * ------------------------------------------------------------------------------------------------ */

/** `fold.summarize: "truncate"` — the deterministic projection: the head of the payload, which the
 *  fold then caps at `maxSummaryBytes` without splitting a multi-byte character. No model call. */
export function truncateSummarize(input: ToolResultFoldInput): string {
  return input.text;
}

export interface ModelSummarizeOptions {
  /** Resolved by the package through `prism.models.client(fold.summarize.model)`. */
  readonly client: {
    generate(
      request: { readonly messages: readonly Message[]; readonly signal?: AbortSignal },
      options?: { readonly session?: SessionContext },
    ): AsyncIterable<{
      readonly type: string;
      readonly content?: { readonly type: string; readonly text?: string };
      readonly error?: unknown;
    }>;
  };
  /** The session the fold runs in: the summary call is charged to its active run (plan 225 Task 5). */
  readonly session?: SessionContext;
  /** Byte cap on the summary; the provider stream is aborted once it is reached. */
  readonly maxSummaryBytes: number;
  /** Prepended to the payload. Default {@link DEFAULT_FOLD_SUMMARY_INSTRUCTION}. */
  readonly instruction?: string;
}

export const DEFAULT_FOLD_SUMMARY_INSTRUCTION =
  "Summarize this tool result for a later turn. Keep identifiers, file paths, and outcomes; drop formatting noise. Answer with the summary only.";

/**
 * `fold.summarize: { model }` — one model call per newly folded result. Bounded twice: the provider
 * stream is aborted as soon as `maxSummaryBytes` is reached, and the fold caps the returned string
 * again, so a runaway provider cannot inflate the request.
 */
export function createModelSummarize(options: ModelSummarizeOptions): (input: ToolResultFoldInput) => Promise<string> {
  const instruction = options.instruction ?? DEFAULT_FOLD_SUMMARY_INSTRUCTION;
  return async (input) => {
    const parts: string[] = [];
    let retainedBytes = 0;
    for await (const event of options.client.generate(
      {
        messages: [
          { role: "user", content: [{ type: "text", text: `${instruction}\n\n${input.toolName} (${input.toolCallId}):\n${input.text}` }] },
        ],
      },
      options.session === undefined ? undefined : { session: options.session },
    )) {
      if (event.type === "error") throw new Error("tool result fold: provider error");
      if (event.type !== "content_delta" || event.content?.type !== "text" || typeof event.content.text !== "string") continue;
      parts.push(event.content.text);
      retainedBytes += estimateTextBytes(event.content.text);
      if (retainedBytes >= options.maxSummaryBytes) break;
    }
    return capToolResultSummary(parts.join(""), options.maxSummaryBytes);
  };
}
