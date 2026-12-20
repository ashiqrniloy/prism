import { EvalError } from "./errors.js";
import {
  DEFAULT_JUDGE_MAX_ATTEMPTS,
  DEFAULT_JUDGE_MAX_INPUT_BYTES,
  DEFAULT_JUDGE_MAX_OUTPUT_BYTES,
  DEFAULT_JUDGE_MAX_RUBRIC_BYTES,
  DEFAULT_JUDGE_TIMEOUT_MS,
} from "./limits.js";
import type { ModelJudgeOptions, Scorer } from "./types.js";
import { validateScoreResult, withModelCallPolicy } from "./util.js";

/** A host-set eval limit: a positive integer. The host's value is the cap (plan 239 Task 5). */
export function bounded(value: number | undefined, fallback: number, name: string): number {
  const selected = value ?? fallback;
  if (!Number.isInteger(selected) || selected < 1) {
    throw new EvalError(`${name} must be a positive integer`, "ERR_PRISM_EVAL_JUDGE_BOUNDS");
  }
  return selected;
}

/** Adapt an explicit host model call into a bounded scorer. No provider or credentials are captured. */
export function createModelJudge<TInput = unknown, TExpected = unknown>(
  options: ModelJudgeOptions<TInput, TExpected>,
): Scorer<TInput, TExpected> {
  if (!options.id.trim() || !options.rubric.trim() || !options.rubricVersion.trim()) {
    throw new EvalError("judge id, rubric, and rubricVersion are required", "ERR_PRISM_EVAL_JUDGE");
  }
  const timeoutMs = bounded(options.timeoutMs, DEFAULT_JUDGE_TIMEOUT_MS, "timeoutMs");
  const maxAttempts = bounded(options.maxAttempts, DEFAULT_JUDGE_MAX_ATTEMPTS, "maxAttempts");
  const maxOutputBytes = bounded(options.maxOutputBytes, DEFAULT_JUDGE_MAX_OUTPUT_BYTES, "maxOutputBytes");
  const maxInputBytes = bounded(options.maxInputBytes, DEFAULT_JUDGE_MAX_INPUT_BYTES, "maxInputBytes");
  const maxRubricBytes = bounded(options.maxRubricBytes, DEFAULT_JUDGE_MAX_RUBRIC_BYTES, "maxRubricBytes");
  if (Buffer.byteLength(options.rubric) > maxRubricBytes)
    throw new EvalError("model judge rubric byte limit exceeded", "ERR_PRISM_EVAL_JUDGE_BOUNDS");

  return {
    id: options.id,
    description: `model judge rubric ${options.rubricVersion}`,
    async score(input) {
      return withModelCallPolicy(
        async (signal) => {
          const projected = input.target
            ? { ...input.target, ...(input.timeline && !input.target.timeline ? { timeline: input.timeline } : {}) }
            : { result: input.result, ...(input.timeline ? { timeline: input.timeline } : {}) };
          // The run text and the item are raw here; the judge prompt is the boundary, so redact first.
          const target = input.redactor ? input.redactor.redact(projected) : projected;
          const item = input.redactor && input.item ? input.redactor.redact(input.item) : input.item;
          if (Buffer.byteLength(JSON.stringify({ target, item })) > maxInputBytes) {
            throw new EvalError("model judge input byte limit exceeded", "ERR_PRISM_EVAL_JUDGE_BOUNDS");
          }
          const result = validateScoreResult(
            await options.judge({ rubric: options.rubric, rubricVersion: options.rubricVersion, target, item, signal }),
          );
          if (Buffer.byteLength(JSON.stringify(result)) > maxOutputBytes) {
            throw new EvalError("model judge output byte limit exceeded", "ERR_PRISM_EVAL_JUDGE_BOUNDS");
          }
          return { ...result, metadata: { ...result.metadata, evaluatorKind: "model", rubricVersion: options.rubricVersion } };
        },
        { timeoutMs, maxAttempts, signal: input.signal, timeoutError: () => new Error("model judge timeout") },
      );
    },
  };
}
