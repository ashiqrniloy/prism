/**
 * Sensitization (plan 220 Task 6, design §5.6.2, I10): a short-lived, decaying raise in caution after a severe failure.
 *
 * - **Severe failures**, read from kernel events with no model call:
 *   - an approval denial: a tool call the kernel blocked on a `tool.call` deny or a refused ask (`tool.completed`,
 *     `status: "blocked"`, code `hook_denied`). That covers a kernel-resolved ask the person refused (it also emits
 *     `decision.resolved` deny), an approval-package prompt that was dismissed, and a policy deny. A block caused by a
 *     memory trigger's own ask (`memory trigger [<id>]: …` in the reason) is the trigger working and does not count;
 *   - a failed call whose arguments match the host's `operations` list (destructive git or file operations);
 *   - a failed call whose arguments match the host's `tests` list after a file edit succeeded in the same run (a tool
 *     declaring `kind: "edit"`, or named `edit`/`write` when it declares none; plan 220.1 Task 4);
 *   - a user turn that corrects the last answer (rule capture's correction patterns) with a negative cue.
 * - **Response.** For `turns` (10) user turns, a verified trigger whose cue matches the failure's call or path (the one
 *   trigger matcher) fires one response level higher (`remind` → `suggest` → `require-approval`, which only a
 *   `tool.call` cue can reach), capped by `ltm.triggers.allow`; and one tail line names the failure by event id. The
 *   window's intensity falls linearly from 1 to 0 over those turns and orders the raised triggers.
 * - **Escalate-only and session-bound.** It only raises a response, never lowers one, and a candidate trigger still only
 *   reminds. The windows live in memory per session: nothing is stored, and a restore or the session's end drops them.
 */
import { MemoryValidationError } from "@arnilo/prism-memory-system/core";
import { TRANSCRIPT_SIGNAL_PATTERNS } from "./transcript-signals.js";
import { effectiveResponse, MEMORY_TRIGGER_RESPONSES, type MemoryTrigger, type MemoryTriggerResponse } from "./triggers.js";
import { boundedGlobProblem, type MemoryTriggerCue, triggerCueMatches } from "./triggers-match.js";

export interface MemorySensitizationConfig {
  /** User turns a severe failure raises caution for, decaying linearly to zero. Default 10. */
  readonly turns?: number;
  /**
   * Argument globs (the trigger matcher's bounded `*`/`?` form) of destructive operations: a failed call that matches
   * one is severe. Default {@link DEFAULT_SENSITIZATION_OPERATIONS}.
   */
  readonly operations?: readonly string[];
  /**
   * Argument globs of test-suite commands: a failed call that matches one after a file edit succeeded in the same run
   * is severe. Default {@link DEFAULT_SENSITIZATION_TESTS}.
   */
  readonly tests?: readonly string[];
}

export interface ResolvedSensitizationOptions {
  readonly turns: number;
  readonly operations: readonly string[];
  readonly tests: readonly string[];
}

export const DEFAULT_SENSITIZATION_TURNS = 10;
/** Windows one session keeps open, newest first. */
export const MAX_SENSITIZATION_WINDOWS = 4;

export const DEFAULT_SENSITIZATION_OPERATIONS: readonly string[] = Object.freeze([
  "*git*reset*--hard*",
  "*git*push*--force*",
  "*git*clean*-*f*",
  "*git*checkout*--*",
  "*git*branch*-D*",
  "*git*stash*drop*",
  "*rm*-rf*",
  "*rm*-fr*",
]);

export const DEFAULT_SENSITIZATION_TESTS: readonly string[] = Object.freeze([
  "*bun*test*",
  "*npm*test*",
  "*pnpm*test*",
  "*yarn*test*",
  "*pytest*",
  "*cargo*test*",
  "*go*test*",
]);

function globList(value: unknown, name: string): readonly string[] {
  if (!Array.isArray(value) || value.length > 32)
    throw new MemoryValidationError(`sensitization.${name} must be a list of at most 32 argument globs`);
  for (const glob of value) {
    const problem = boundedGlobProblem(glob);
    if (problem !== undefined) throw new MemoryValidationError(`sensitization.${name}: ${problem}`);
  }
  return Object.freeze([...(value as string[])]);
}

/** On by default, effective only with `ltm.triggers` on; `false` turns it off. */
export function resolveSensitizationOptions(input: boolean | MemorySensitizationConfig | undefined): false | ResolvedSensitizationOptions {
  if (input === false) return false;
  const config = input === undefined || input === true ? {} : input;
  const turns = config.turns ?? DEFAULT_SENSITIZATION_TURNS;
  if (!Number.isSafeInteger(turns) || turns < 1 || turns > 100)
    throw new MemoryValidationError("sensitization.turns must be an integer from 1 to 100");
  return {
    turns,
    operations: config.operations === undefined ? DEFAULT_SENSITIZATION_OPERATIONS : globList(config.operations, "operations"),
    tests: config.tests === undefined ? DEFAULT_SENSITIZATION_TESTS : globList(config.tests, "tests"),
  };
}

/** What kind of severe failure opened a window. */
export type SensitizationCause = "denied" | "destructive" | "test-after-edit" | "correction";

/** One severe failure, as the session saw it. */
export interface SensitizationWindow {
  /** The event id: the tool call id, or the correcting user entry's id. */
  readonly id: string;
  readonly cause: SensitizationCause;
  /** The failed call (absent for a correction). */
  readonly tool?: string;
  readonly args?: unknown;
  /** Project-relative paths the failed call named. */
  readonly paths: readonly string[];
  /** The user turn the window opened in. */
  readonly startTurn: number;
}

/** A settled call, as sensitization reads it. */
export interface SensitizationCompletion {
  readonly callId?: string;
  readonly tool?: string;
  readonly args?: unknown;
  readonly status: string;
  readonly failed: boolean;
  /** `result.error.code`; `hook_denied` marks a `tool.call` deny or a refused ask. */
  readonly errorCode?: string;
  /** The block reason, for a blocked call. */
  readonly reason?: string;
  /** A file edit (an edit-class tool) succeeded earlier in this run. */
  readonly editedThisRun: boolean;
}

const TRIGGER_ASK = "memory trigger [";

const operationMatches = (globs: readonly string[], tool: string | undefined, args: unknown): boolean =>
  tool !== undefined &&
  args !== undefined &&
  globs.some((glob) => triggerCueMatches({ on: "tool.call", match: { args: glob } }, { on: "tool.call", tool, args }));

/** The cause a settled call opens a window for, or `undefined` when it is not severe. */
export function severeToolCause(
  options: ResolvedSensitizationOptions,
  completion: SensitizationCompletion,
): SensitizationCause | undefined {
  if (completion.status === "blocked") {
    if (completion.errorCode !== "hook_denied") return undefined;
    return (completion.reason ?? "").includes(TRIGGER_ASK) ? undefined : "denied";
  }
  if (!completion.failed) return undefined;
  if (operationMatches(options.operations, completion.tool, completion.args)) return "destructive";
  if (completion.editedThisRun && operationMatches(options.tests, completion.tool, completion.args)) return "test-after-edit";
  return undefined;
}

/** Words that make a correction a negative one: the last answer did harm or was wrong, not merely redirected. */
const NEGATIVE_CUES: readonly RegExp[] = [
  /\bwrong\b/iu,
  /\bbroke(?:n)?\b/iu,
  /\bmistake\b/iu,
  /\b(?:should(?:n't| not) have|why did you|you deleted|you removed|you overwrote)\b/iu,
  /\b(?:undo|revert)\b/iu,
  /\bnot what I\b/iu,
];
const CORRECTIONS: readonly RegExp[] = TRANSCRIPT_SIGNAL_PATTERNS.correction.map((pattern) => new RegExp(pattern, "iu"));

/** Whether a user turn corrects the last answer with a negative cue. Lexical, no model call. */
export function isNegativeCorrection(text: string): boolean {
  const bounded = text.length > 4_000 ? text.slice(0, 4_000) : text;
  return CORRECTIONS.some((pattern) => pattern.test(bounded)) && NEGATIVE_CUES.some((pattern) => pattern.test(bounded));
}

/** 1 in the turn the failure happened, falling linearly to 0 after `turns` turns. */
export function sensitizationIntensity(window: Pick<SensitizationWindow, "startTurn">, turn: number, turns: number): number {
  const elapsed = turn - window.startTurn;
  return elapsed < 0 || elapsed >= turns ? 0 : 1 - elapsed / turns;
}

/** Whether a trigger's cue matches the failure's call or one of its paths, through the one matcher. */
export function triggerRelatesTo(trigger: Pick<MemoryTrigger, "cue">, window: SensitizationWindow): boolean {
  const cue: MemoryTriggerCue = trigger.cue;
  switch (cue.on) {
    case "tool.call":
      return window.tool !== undefined && triggerCueMatches(cue, { on: "tool.call", tool: window.tool, args: window.args ?? {} });
    case "tool.result":
      return window.tool !== undefined && cue.match.tool === window.tool;
    case "path":
      return window.paths.some((path) => triggerCueMatches(cue, { on: "path", path }));
    case "user-turn":
      return false;
  }
}

/**
 * The response a sensitized fire has: one level above the trigger's own, then {@link effectiveResponse}'s cap. Only a
 * `tool.call` cue can reach `require-approval`; a candidate still only reminds. Never below the unsensitized response.
 */
export function sensitizedResponse(
  trigger: Pick<MemoryTrigger, "cue" | "response">,
  verified: boolean,
  allow: readonly MemoryTriggerResponse[],
): MemoryTriggerResponse | undefined {
  if (!verified) return effectiveResponse(trigger.response, false, allow);
  const top = trigger.cue.on === "tool.call" ? MEMORY_TRIGGER_RESPONSES.length - 1 : MEMORY_TRIGGER_RESPONSES.indexOf("suggest");
  const level = MEMORY_TRIGGER_RESPONSES.indexOf(trigger.response);
  const raised = MEMORY_TRIGGER_RESPONSES[Math.max(level, Math.min(top, level + 1))] as MemoryTriggerResponse;
  return effectiveResponse(raised, true, allow);
}

const CAUSE_TEXT: Readonly<Record<SensitizationCause, string>> = {
  denied: "a tool call was refused",
  destructive: "a destructive operation failed",
  "test-after-edit": "tests failed after an edit",
  correction: "the user corrected the last answer",
};
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

/** The tail line for one open window: the event id, the cause, the tool, and the caution left. No tool output. */
export function sensitizationLine(window: SensitizationWindow, intensity: number): string {
  const tool = window.tool !== undefined && TOOL_NAME.test(window.tool) ? ` (${window.tool})` : "";
  return `- [${window.id}] caution ${intensity.toFixed(1)}: ${CAUSE_TEXT[window.cause]}${tool}; check before similar actions.`;
}
