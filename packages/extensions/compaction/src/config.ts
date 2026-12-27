import { assertCompactionTrigger, type CompactionTrigger, type JsonSchema, type ModelRef } from "@arnilo/prism";

import { MAX_KEPT_SHARE } from "./prepare.js";
import { DEFAULT_MAX_CHUNKS, DEFAULT_MAX_SUMMARY_ERROR_BYTES, DEFAULT_MAX_SUMMARY_TOKENS, DEFAULT_RESERVE_TOKENS } from "./limits.js";
import { DEFAULT_MAX_TEXT_BLOCK_CHARS, DEFAULT_MAX_TOOL_RESULT_CHARS } from "./serialize.js";

/** `"coding"` tracks and reports read/modified files and focuses the summary on coding handoff. */
export type MemoryCompactionProfile = "default" | "coding";

/**
 * Validated `packageConfig` for `@arnilo/prism-extensions/compaction`. Every key is optional: with no
 * config the compactor summarizes with the session's own model and the 0.12 limits, and installing
 * the package is the opt-in.
 */
export interface MemoryCompactionConfig {
  /**
   * Summary model: `"provider/model"` or a model object. Defaults to the session's model, so the summary
   * rides the model the run already uses. A model object is a `ModelRef`, not a credential: the
   * provider's key comes from the credentials slot like any run.
   */
  readonly model?: ModelRef;
  /** Summary focus. Default `"default"`. */
  readonly profile?: MemoryCompactionProfile;
  /** Tokens of recent history the cut keeps verbatim. Default: 20% of the model input cap, at most 20,000; the tail never exceeds 40% of it. */
  readonly keepRecentTokens?: number;
  /** Summary cap in tokens, and the per-call provider output budget. Default {@link DEFAULT_MAX_SUMMARY_TOKENS}. */
  readonly maxSummaryTokens?: number;
  /** Replaces the summarization system prompt. The turn-prefix prompt stays the package's own. */
  readonly summaryPrompt?: string;
  /** Tokens kept free for the summary call's own prompt and output. Default 16,384. */
  readonly reserveTokens?: number;
  /** Bytes of a failed summary call's error kept in the fallback note. Default 1,024. */
  readonly maxErrorBytes?: number;
  /** Characters of one tool result in the serialized history. Default 2,000. */
  readonly maxToolResultChars?: number;
  /** Characters of one text, thinking or tool-call block in the serialized history. Default 8,000; `0` disables it. */
  readonly maxTextBlockChars?: number;
  /**
   * Summary calls per compaction when the history does not fit the summary model's input cap: a rolling
   * summary over bounded chunks. Default {@link DEFAULT_MAX_CHUNKS}.
   */
  readonly maxChunks?: number;
  /**
   * The largest share of the model's input cap the kept tail may take, so a compacted request fits (plan 240 Task 5).
   * Past it the oldest kept entries are summarized instead. `1` lets the tail take the whole cap. Default 0.4, and at the
   * default a tool round the model has not read yet may take 60%.
   */
  readonly maxKeptShare?: number;
  /**
   * Auto-compaction gate, the JSON-safe kinds of `CompactionTrigger` (`custom` is a function, so it
   * is not a config value: a host that needs one registers its own handler). Omitted: no handler is
   * registered and the kernel's `compaction.thresholdEntries` fallback owns the decision.
   *
   * When set, the package registers it as the session's `compaction.when` vote: the package asks for
   * compaction past the gate and declines (`{ compact: false }`) below it, so the kernel fallback
   * cannot override it. An `input_ratio` gate needs the model's input cap: a model that declares
   * none fails loudly, so a host running such a model sets `threshold_tokens` instead.
   */
  readonly trigger?: CompactionTrigger;
}

export const memoryCompactionConfigSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    model: {
      description: 'Summary model: "provider/model" or a model object. Defaults to the session model.',
      // The shape is the `anyOf` below: the branch validates the keys, so the outer node stays open.
      additionalProperties: true,
      anyOf: [{ type: "string" }, { type: "object", additionalProperties: true }],
    },
    profile: {
      type: "string",
      enum: ["default", "coding"],
      default: "default",
      description: 'Summary focus. "coding" adds read/modified file reporting.',
    },
    keepRecentTokens: {
      type: "integer",
      minimum: 0,
      description:
        "Tokens of recent history the compaction cut keeps verbatim. Default: 20% of the model's input cap, at most 20,000. The kept tail never exceeds 40% of the input cap.",
    },
    maxSummaryTokens: {
      type: "integer",
      minimum: 1,
      default: DEFAULT_MAX_SUMMARY_TOKENS,
      description: "Summary cap in tokens, and the per-call provider output budget.",
    },
    summaryPrompt: {
      type: "string",
      minLength: 1,
      description: "Replaces the summarization system prompt.",
    },
    reserveTokens: { type: "integer", minimum: 1, default: DEFAULT_RESERVE_TOKENS, description: "Tokens kept free for the summary call." },
    maxErrorBytes: {
      type: "integer",
      minimum: 1,
      default: DEFAULT_MAX_SUMMARY_ERROR_BYTES,
      description: "Bytes of a failed summary error kept.",
    },
    maxToolResultChars: {
      type: "integer",
      minimum: 0,
      default: DEFAULT_MAX_TOOL_RESULT_CHARS,
      description: "Characters of one tool result in the history.",
    },
    maxTextBlockChars: {
      type: "integer",
      minimum: 0,
      default: DEFAULT_MAX_TEXT_BLOCK_CHARS,
      description: "Characters of one text block in the history; 0 disables.",
    },
    maxChunks: {
      type: "integer",
      minimum: 1,
      default: DEFAULT_MAX_CHUNKS,
      description: "Summary calls per compaction when the history does not fit the summary model's input cap.",
    },
    maxKeptShare: {
      type: "number",
      minimum: 0.01,
      maximum: 1,
      default: MAX_KEPT_SHARE,
      description:
        "Largest share of the model's input cap the kept tail may take; past it the oldest kept entries are summarized. 1 lets it take the whole cap.",
    },
    trigger: {
      description: 'Auto-compaction gate, e.g. { "type": "input_ratio", "ratio": 0.8 }. Omitted: the kernel threshold applies.',
      // The shape is the `oneOf` below: keys are validated per branch, so the outer node stays open.
      additionalProperties: true,
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "entries"],
          properties: { type: { const: "threshold_entries" }, entries: { type: "integer", minimum: 1 } },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "tokens"],
          properties: { type: { const: "threshold_tokens" }, tokens: { type: "integer", minimum: 1 } },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "ratio"],
          properties: { type: { const: "input_ratio" }, ratio: { type: "number", minimum: 0, maximum: 1 } },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type"],
          properties: { type: { const: "each_turn" } },
        },
      ],
    },
  },
};

/** {@link MemoryCompactionConfig} with every default applied, so `setup` and the factory read one shape. */
export interface ResolvedMemoryCompactionConfig {
  readonly model?: ModelRef;
  readonly profile: MemoryCompactionProfile;
  /** Absent: the cut keeps 20% of the model's input cap, at most 20,000 tokens (plan 240 Task 5). */
  readonly keepRecentTokens?: number;
  readonly maxSummaryTokens: number;
  readonly summaryPrompt?: string;
  readonly maxChunks: number;
  readonly maxKeptShare: number;
  readonly reserveTokens?: number;
  readonly maxErrorBytes?: number;
  readonly maxToolResultChars?: number;
  readonly maxTextBlockChars?: number;
  readonly trigger?: CompactionTrigger;
}

export function resolveMemoryCompactionConfig(config: MemoryCompactionConfig = {}): ResolvedMemoryCompactionConfig {
  return {
    ...(config.model === undefined ? {} : { model: config.model }),
    profile: config.profile ?? "default",
    ...(config.keepRecentTokens === undefined ? {} : { keepRecentTokens: config.keepRecentTokens }),
    maxSummaryTokens: config.maxSummaryTokens ?? DEFAULT_MAX_SUMMARY_TOKENS,
    ...(config.summaryPrompt === undefined ? {} : { summaryPrompt: config.summaryPrompt }),
    maxChunks: config.maxChunks ?? DEFAULT_MAX_CHUNKS,
    maxKeptShare: config.maxKeptShare ?? MAX_KEPT_SHARE,
    ...(config.reserveTokens === undefined ? {} : { reserveTokens: config.reserveTokens }),
    ...(config.maxErrorBytes === undefined ? {} : { maxErrorBytes: config.maxErrorBytes }),
    ...(config.maxToolResultChars === undefined ? {} : { maxToolResultChars: config.maxToolResultChars }),
    ...(config.maxTextBlockChars === undefined ? {} : { maxTextBlockChars: config.maxTextBlockChars }),
    // Validated at config time: an unknown kind or a bad threshold fails the load, not the run.
    ...(config.trigger === undefined ? {} : { trigger: assertCompactionTrigger(config.trigger) }),
  };
}
