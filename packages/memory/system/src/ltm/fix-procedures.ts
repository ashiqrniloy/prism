/**
 * Procedures from verified fixes (plan 220.1 Task 12.5). Gate M-4.1 found live Rehearsal wrote a procedure for only
 * 1–2 of 8 acquisition personas, while the exchange step trace already marks the case deterministically: an outcome
 * command (a test run, a build) failed, the agent did something, and the same command then passed (`outcome:fixed`).
 * This module reads that trace and returns one procedure candidate, with no model call:
 *
 * - `when.tool` is the failed command's tool;
 * - the steps are the successful calls between the failure and the pass, then the re-run;
 * - the key is `fix-<failure signature>`, which the Rehearsal gate also gives a procedure citing that one failure, so
 *   both writers meet on one subject and never write it twice.
 *
 * The candidate earns verification by use like every candidate; a later identical fix counts as a success on it.
 */
import { createHash } from "node:crypto";
import { normalizeScopedMemoryContent, scanScopedMemoryContent } from "@arnilo/prism-memory-system/core";
import type { ExchangeStep } from "./exchanges.js";
import { PROCEDURE_LINE_CHARS, PROCEDURE_MAX_STEPS } from "./procedures.js";

export interface FixProcedure {
  /** `fix-<failure signature>`: the subject key both procedure writers use. */
  readonly key: string;
  /** The failed run's error signature. */
  readonly signature: string;
  readonly when: { readonly tool: string };
  readonly text: string;
  readonly steps: readonly string[];
  /** The entries holding the failed run, the steps and the passing run. */
  readonly sourceEntryIds: readonly string[];
}

/** The subject key of the procedure that fixes the failure with this signature. */
export function fixProcedureKey(signature: string): string {
  return `fix-${signature}`;
}

/** The note id of a fix procedure in one scope: re-deriving it finds the same note instead of writing another. */
export function fixProcedureId(scope: string, key: string): string {
  return createHash("sha256").update(`fix-procedure\0${scope}\0${key}`).digest("hex").slice(0, 12);
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

function stepLine(step: ExchangeStep): string {
  return clip(step.argument === undefined ? step.tool : `${step.tool} \`${step.argument}\``, PROCEDURE_LINE_CHARS);
}

/**
 * The first failed-then-passed outcome command in `steps`, as a procedure; undefined when there is none, when the
 * failure has no signature, when nothing ran between the failure and the pass (a retry teaches nothing), or when any
 * line fails the trust scan (nothing partial is written).
 */
export function fixProcedureFromSteps(steps: readonly ExchangeStep[], patterns: readonly string[]): FixProcedure | undefined {
  if (patterns.length === 0) return undefined;
  const expressions = patterns.map((pattern) => new RegExp(pattern, "i"));
  const failedAt = new Map<string, number>();
  for (const [index, step] of steps.entries()) {
    if (step.argument === undefined) continue;
    if (!expressions.some((expression) => expression.test(`${step.tool} ${step.argument}`))) continue;
    const key = `${step.tool}\0${step.argument}`;
    if (step.outcome === "error") {
      if (!failedAt.has(key)) failedAt.set(key, index);
      continue;
    }
    const start = failedAt.get(key);
    if (start === undefined) continue;
    const failed = steps[start]!;
    if (failed.signature === undefined) return undefined;
    const between = steps
      .slice(start + 1, index)
      .filter((middle) => middle.outcome === "ok" && `${middle.tool}\0${middle.argument ?? ""}` !== key);
    const lines = [...new Set(between.map(stepLine))].slice(0, PROCEDURE_MAX_STEPS - 1);
    if (lines.length === 0) return undefined;
    lines.push(clip(`Re-run \`${step.argument}\`; it passes`, PROCEDURE_LINE_CHARS));
    const text = clip(`When \`${step.argument}\` fails${failed.error === undefined ? "" : ` with: ${failed.error}`}`, PROCEDURE_LINE_CHARS);
    const normalized = [text, ...lines].map((line) => normalizeScopedMemoryContent(line));
    if (normalized.some((line) => line.length === 0) || !scanScopedMemoryContent(normalized.join("\n")).ok) return undefined;
    return {
      key: fixProcedureKey(failed.signature),
      signature: failed.signature,
      when: { tool: failed.tool },
      text: normalized[0]!,
      steps: normalized.slice(1),
      sourceEntryIds: [...new Set([failed.entryId, ...between.map((middle) => middle.entryId), step.entryId])],
    };
  }
  return undefined;
}
