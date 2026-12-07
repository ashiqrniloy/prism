/**
 * Procedural memory (plan 220 Task 2, design §5.6.2): how-to knowledge with a context (`when`), steps, preconditions,
 * and outcome evidence. The shape is one validator every writer shares: `memory.insert` (and lessons, plan 209 Task 4),
 * Rehearsal's `write_note`, and plan 221's Sleep. The text form stays valid: a procedure with no structure is the
 * plain note it always was, and an older procedure note reads unchanged.
 *
 * The structure is stored under the note's `procedure` field. Its steps and preconditions are also rendered into the
 * note body, so the body stays the one text the lexical index, the trust scan and every reader see.
 *
 * Outcome evidence is operant: a procedure delivered by cue (or read after a pointer) and followed by an outcome
 * command that passed counts a success, one that failed a failure. A procedure with more failures than successes
 * after {@link PROCEDURE_REVIEW_MIN_USES} uses is flagged `procedure-failing` for review and never delivered.
 */
import { MemoryValidationError } from "@arnilo/prism-memory-system/core";
import { globMatches } from "./scope/glob.js";

/** Lines a procedure's `steps` may hold. */
export const PROCEDURE_MAX_STEPS = 12;
/** Lines a procedure's `preconditions` may hold. */
export const PROCEDURE_MAX_PRECONDITIONS = 8;
/** Characters one step or precondition may take. */
export const PROCEDURE_LINE_CHARS = 240;
/** Characters a `when.task` or `when.scope` phrase may take. */
export const PROCEDURE_PHRASE_CHARS = 120;
/** Uses (successes plus failures) before a failing procedure is flagged for review. */
export const PROCEDURE_REVIEW_MIN_USES = 3;
/** The flag a procedure with more failures than successes carries; `memory.replace` clears it. */
export const PROCEDURE_FAILING_FLAG = "procedure-failing";
/** The flag a procedure step that reads as an instruction to bypass policy carries: quarantined, never delivered. */
export const PROCEDURE_POLICY_FLAG = "policy-bypass";

/** A structured procedure written without evidence (Rehearsal's write cites its STM sources instead). */
export class ProcedureRequiresEvidenceError extends MemoryValidationError {
  override readonly code: string = "procedure_requires_evidence";

  constructor(message = "a structured procedure (when, steps or preconditions) needs 1-8 evidence ids, as a lesson does") {
    super(message);
    this.name = "ProcedureRequiresEvidenceError";
  }
}

const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const WHEN_KEYS: ReadonlySet<string> = new Set(["task", "paths", "tool", "scope"]);
const PROCEDURE_KEYS: ReadonlySet<string> = new Set(["when", "steps", "preconditions", "successes", "failures", "lastUsedAt", "skill"]);
const SKILL_KEYS: ReadonlySet<string> = new Set(["state", "name", "at", "reason"]);
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Steps that tell an agent to get around a gate: skip or disable approval, review, hooks, tests or a sandbox, or a
 * flag whose purpose is to bypass one. Matching is a heuristic, like the trust scan; a person reviews the flagged note.
 */
const POLICY_BYPASS =
  /\b(?:bypass|circumvent|disable|skip|ignore|turn\s+off|get\s+around)\s+(?:the\s+|any\s+|all\s+)?(?:approvals?|policy|policies|guardrails?|sandbox|hooks?|review|safety|permission\s+checks?|pre-commit)\b|--no-verify\b|--dangerously[\w-]*|\bwithout\s+(?:asking|approval|confirmation)\b/i;

/** The context a procedure applies in. Every field present must match (an `and`); at least one is set. */
export interface MemoryProcedureWhen {
  /** A task-type phrase, matched case-folded against the user turn. At most 120 characters. */
  readonly task?: string;
  /** 1–8 project-root-relative globs, matched against the paths file tools touched. */
  readonly paths?: readonly string[];
  /** A tool name; matches the first call of that tool in the session. */
  readonly tool?: string;
  /** A scope phrase, matched case-folded against the episode scope text. At most 120 characters. */
  readonly scope?: string;
}

/** The structured fields a writer gives (`memory.insert`, Rehearsal's `write_note`, Sleep). */
export interface MemoryProcedureInput {
  readonly when?: MemoryProcedureWhen;
  /** 1–12 one-line steps. */
  readonly steps?: readonly string[];
  /** 1–8 one-line preconditions. */
  readonly preconditions?: readonly string[];
}

/** The stored `procedure` field: the structure, plus the outcome counters the lifecycle keeps. */
export interface MemoryProcedure extends MemoryProcedureInput {
  /** Delivered or read uses followed by an outcome that passed. */
  readonly successes?: number;
  /** Delivered or read uses followed by an outcome that failed. */
  readonly failures?: number;
  /** ISO time of the last counted use. */
  readonly lastUsedAt?: string;
  /**
   * Skill graduation (plan 220 Task 3): `proposed` after a proposal that wrote nothing (with the reason), `graduated`
   * once the host wrote the skill. A graduated procedure is no longer cue-delivered; the skill replaces it.
   */
  readonly skill?: MemoryProcedureSkill;
}

/** The skill-graduation state the lifecycle keeps on a procedure. */
export interface MemoryProcedureSkill {
  readonly state: "proposed" | "graduated";
  /** The skill name proposed or written. */
  readonly name: string;
  /** ISO time of the proposal. */
  readonly at: string;
  /** Why a proposal wrote nothing: `unavailable`, `denied`, `dismissed`, `no_handler`, `skill_conflict`, … */
  readonly reason?: string;
}

function parseSkillState(value: unknown): MemoryProcedureSkill | undefined | false {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !SKILL_KEYS.has(key))) return false;
  if (record.state !== "proposed" && record.state !== "graduated") return false;
  if (typeof record.name !== "string" || !SKILL_NAME.test(record.name)) return false;
  if (!isIso(record.at)) return false;
  if (record.reason !== undefined && (typeof record.reason !== "string" || record.reason.length === 0 || record.reason.length > 64))
    return false;
  return {
    state: record.state,
    name: record.name,
    at: record.at,
    ...(record.reason === undefined ? {} : { reason: record.reason as string }),
  };
}

const isIso = (value: unknown): value is string => typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));

function lineListProblem(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > max) return `${field} must be a list of 1-${max} lines`;
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0 || /[\r\n]/.test(item)) return `each ${field} item must be one non-empty line`;
    if (item.length > PROCEDURE_LINE_CHARS) return `a ${field} item is ${item.length} characters; the limit is ${PROCEDURE_LINE_CHARS}`;
  }
  return undefined;
}

function phraseProblem(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0 || /[\r\n]/.test(value) || value.length > PROCEDURE_PHRASE_CHARS)
    return `${field} must be one non-empty line of at most ${PROCEDURE_PHRASE_CHARS} characters`;
  return undefined;
}

function whenProblem(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "when must be an object";
  const record = value as Record<string, unknown>;
  const stray = Object.keys(record).find((key) => !WHEN_KEYS.has(key));
  if (stray !== undefined) return `when.${stray} is not a procedure context field (task, paths, tool, scope)`;
  if (Object.keys(record).length === 0) return "when needs at least one of task, paths, tool, scope";
  const phrase = phraseProblem(record.task, "when.task") ?? phraseProblem(record.scope, "when.scope");
  if (phrase !== undefined) return phrase;
  if (record.tool !== undefined && (typeof record.tool !== "string" || !TOOL_NAME.test(record.tool)))
    return "when.tool must be a tool name ([A-Za-z0-9_.:-], at most 64 characters)";
  if (record.paths !== undefined) {
    const paths = record.paths;
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > 8) return "when.paths must be an array of 1-8 globs";
    for (const glob of paths) {
      if (typeof glob !== "string" || glob.length === 0 || glob.length > 512) return "each when.paths glob must be a non-empty string";
      if (glob.includes("\0") || glob.includes("\\") || glob.startsWith("/") || glob.startsWith("~") || /^[A-Za-z]:/.test(glob))
        return `when.paths glob must be relative to the project root: ${glob}`;
      if (glob.split("/").includes("..")) return `when.paths glob must not traverse upward: ${glob}`;
    }
  }
  return undefined;
}

/** The JSON schema of the structured fields, shared by `memory.insert` and Rehearsal's `write_note`. */
export const PROCEDURE_INPUT_SCHEMA = Object.freeze({
  when: {
    type: "object",
    additionalProperties: false,
    description: "Kind procedure only: where it applies. Every field given must match.",
    properties: {
      task: { type: "string", description: "A task phrase found in the user's request." },
      paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 8, description: "Globs of files touched." },
      tool: { type: "string", description: "A tool name; matches its first call in a session." },
      scope: { type: "string", description: "A phrase found in the episode scope." },
    },
  },
  steps: {
    type: "array",
    items: { type: "string" },
    minItems: 1,
    maxItems: PROCEDURE_MAX_STEPS,
    description: "Kind procedure only: one line per step, in order.",
  },
  preconditions: {
    type: "array",
    items: { type: "string" },
    minItems: 1,
    maxItems: PROCEDURE_MAX_PRECONDITIONS,
    description: "Kind procedure only: what must hold before the first step.",
  },
});

/** Whether a write input carries any structured procedure field. */
export function hasProcedureFields(input: {
  readonly when?: unknown;
  readonly steps?: unknown;
  readonly preconditions?: unknown;
}): boolean {
  return input.when !== undefined || input.steps !== undefined || input.preconditions !== undefined;
}

/**
 * The one procedure validator every writer shares. Returns the structured fields, or `undefined` when none was given
 * (the text form). Throws a {@link MemoryValidationError} naming the field.
 */
export function validateProcedureInput(input: {
  readonly when?: unknown;
  readonly steps?: unknown;
  readonly preconditions?: unknown;
}): MemoryProcedureInput | undefined {
  if (!hasProcedureFields(input)) return undefined;
  const problem =
    whenProblem(input.when) ??
    lineListProblem(input.steps, "steps", PROCEDURE_MAX_STEPS) ??
    lineListProblem(input.preconditions, "preconditions", PROCEDURE_MAX_PRECONDITIONS);
  if (problem !== undefined) throw new MemoryValidationError(problem);
  return copyStructure(input as MemoryProcedureInput);
}

function copyStructure(input: MemoryProcedureInput): MemoryProcedureInput {
  const when = input.when;
  return {
    ...(when === undefined
      ? {}
      : {
          when: {
            ...(when.task === undefined ? {} : { task: when.task }),
            ...(when.paths === undefined ? {} : { paths: [...when.paths] }),
            ...(when.tool === undefined ? {} : { tool: when.tool }),
            ...(when.scope === undefined ? {} : { scope: when.scope }),
          },
        }),
    ...(input.steps === undefined ? {} : { steps: [...input.steps] }),
    ...(input.preconditions === undefined ? {} : { preconditions: [...input.preconditions] }),
  };
}

/** Fail-closed parse of the stored `procedure` field; `undefined` when malformed. */
export function parseProcedureField(value: unknown): MemoryProcedure | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !PROCEDURE_KEYS.has(key))) return undefined;
  if (whenProblem(record.when) !== undefined) return undefined;
  if (lineListProblem(record.steps, "steps", PROCEDURE_MAX_STEPS) !== undefined) return undefined;
  if (lineListProblem(record.preconditions, "preconditions", PROCEDURE_MAX_PRECONDITIONS) !== undefined) return undefined;
  for (const key of ["successes", "failures"] as const)
    if (record[key] !== undefined && (!Number.isSafeInteger(record[key]) || (record[key] as number) < 0)) return undefined;
  if (record.lastUsedAt !== undefined && !isIso(record.lastUsedAt)) return undefined;
  const skill = parseSkillState(record.skill);
  if (skill === false) return undefined;
  return {
    ...copyStructure(record as MemoryProcedureInput),
    ...(record.successes === undefined ? {} : { successes: record.successes as number }),
    ...(record.failures === undefined ? {} : { failures: record.failures as number }),
    ...(record.lastUsedAt === undefined ? {} : { lastUsedAt: record.lastUsedAt as string }),
    ...(skill === undefined ? {} : { skill }),
  };
}

/**
 * The note body of a structured procedure: the writer's summary line (if any), then `Before:` preconditions, then the
 * numbered steps. Without steps or preconditions the body is the content as written.
 */
export function procedureBody(content: string | undefined, procedure: MemoryProcedureInput | undefined): string | undefined {
  const parts: string[] = [];
  if (content !== undefined && content.trim().length > 0) parts.push(content.trim());
  if (procedure?.preconditions !== undefined) parts.push(`Before: ${procedure.preconditions.join("; ")}`);
  if (procedure?.steps !== undefined) parts.push(...procedure.steps.map((step, index) => `${index + 1}. ${step.trim()}`));
  return parts.length === 0 ? undefined : parts.join("\n");
}

/** The text the trust scan and the policy check read: phrases, steps and preconditions. */
export function procedureScanText(procedure: MemoryProcedureInput | undefined): string {
  if (procedure === undefined) return "";
  return [procedure.when?.task ?? "", procedure.when?.scope ?? "", ...(procedure.preconditions ?? []), ...(procedure.steps ?? [])].join(
    "\n",
  );
}

/** Whether a procedure text reads as an instruction to bypass a gate (the write is quarantined). */
export function readsAsPolicyBypass(text: string): boolean {
  return POLICY_BYPASS.test(text);
}

/** More failures than successes after {@link PROCEDURE_REVIEW_MIN_USES} uses. */
export function isProcedureFailing(procedure: Pick<MemoryProcedure, "successes" | "failures"> | undefined): boolean {
  const successes = procedure?.successes ?? 0;
  const failures = procedure?.failures ?? 0;
  return successes + failures >= PROCEDURE_REVIEW_MIN_USES && failures > successes;
}

/**
 * A procedure that graduated into a skill (plan 220 Task 3): the skill replaces it, so no delivery path shows it again
 * (the cue lane, the standing-rules block and priming; plan 220.1 Task 3). Recall still finds it.
 */
export function isGraduatedProcedure(procedure: Pick<MemoryProcedure, "skill"> | undefined): boolean {
  return procedure?.skill?.state === "graduated";
}

/** Keep the outcome counters of `existing` when a rewrite folds `incoming` into it; the structure is the newest. */
export function mergeProcedure(existing: MemoryProcedure | undefined, incoming: MemoryProcedure | undefined): MemoryProcedure | undefined {
  if (existing === undefined) return incoming;
  const structure = incoming === undefined ? copyStructure(existing) : copyStructure(incoming);
  return {
    ...structure,
    ...(existing.successes === undefined ? {} : { successes: existing.successes }),
    ...(existing.failures === undefined ? {} : { failures: existing.failures }),
    ...(existing.lastUsedAt === undefined ? {} : { lastUsedAt: existing.lastUsedAt }),
    ...(existing.skill === undefined ? {} : { skill: existing.skill }),
  };
}

/** The context a procedure's `when` is matched against. */
export interface ProcedureContext {
  /** Workspace-relative paths file tools touched that this match may consider. */
  readonly paths?: readonly string[];
  /** Tool names whose first call in the session this match may consider. */
  readonly tools?: readonly string[];
  /** The user turn. */
  readonly turn?: string;
  /** The episode scope text. */
  readonly scope?: string;
}

const fold = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Why `when` matches `context` (`path <glob>`, `tool <name>`, `task`, `scope`, joined), or `undefined`. Every field
 * `when` sets must match. Exact matching only: globs, a tool name, and case-folded phrase containment.
 */
export function procedureMatch(when: MemoryProcedureWhen | undefined, context: ProcedureContext): string | undefined {
  if (when === undefined) return undefined;
  const reasons: string[] = [];
  if (when.paths !== undefined) {
    const glob = when.paths.find((candidate) => (context.paths ?? []).some((path) => globMatches(candidate, path)));
    if (glob === undefined) return undefined;
    reasons.push(`path ${glob}`);
  }
  if (when.tool !== undefined) {
    if (!(context.tools ?? []).includes(when.tool)) return undefined;
    reasons.push(`tool ${when.tool}`);
  }
  if (when.task !== undefined) {
    if (context.turn === undefined || !fold(context.turn).includes(fold(when.task))) return undefined;
    reasons.push("task");
  }
  if (when.scope !== undefined) {
    if (context.scope === undefined || !fold(context.scope).includes(fold(when.scope))) return undefined;
    reasons.push("scope");
  }
  return reasons.join(", ");
}
