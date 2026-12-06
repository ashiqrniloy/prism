/**
 * Conditioned responses (plan 220 Task 4, design §5.6.2, I10): learned cue → response triggers. A trigger fires
 * without deliberation and with no model call, is acquired from evidence, and is extinguished by misses.
 *
 * **Escalate-only.** A trigger can add friction and nothing else:
 * - a `require-approval` trigger on a `tool.call` returns `{ ask }`, which the kernel resolves as it resolves every
 *   ask (a `host.ui` confirm on an interactive run; staged, suspended, or denied under `approvals: "deny"` without
 *   one). It never returns `allow`, `deny`, `rewrite` or `respond`, and its handler never throws (a throw in a
 *   `tool.call` handler is a deny);
 * - `remind` and `suggest` add one line to the next request's tail, inside the untrusted envelope;
 * - a host or approval deny always wins in the kernel, and `"allow"` is not an override there.
 *
 * **Who may author one.** `origin` is a confirmed user statement, a lesson that followed a failure, a Rehearsal write
 * citing at least two identical failure events, or Sleep (plan 221). No tool takes a trigger: `memory.insert` refuses the
 * kind, so tool output cannot author one. A candidate fires only as `remind` until it is verified.
 *
 * **Strength.** A fire followed within the cue's window by the outcome the trigger guards against (a failed tool call,
 * or one with the guarded error signature) is a pairing; a window that closes without it is a miss. Strength is
 * `(1 + pairings) / (2 + pairings + misses)`, so it falls with misses and rises with pairings. After `extinctAfter` (5)
 * misses with no pairing between them the trigger is extinguished: archived, not deleted. An extinguished trigger no
 * longer fires but is still watched, and a later pairing revives it. Spontaneous recovery is not modelled.
 */
import { MemoryValidationError } from "@arnilo/prism-memory-system/core";
import { PROCEDURE_POLICY_FLAG, readsAsPolicyBypass } from "./procedures.js";
import {
  errorSignature,
  isErrorSignature,
  type MemoryTriggerCue,
  normalizeErrorText,
  type TriggerEvent,
  triggerCueMatches,
  validateTriggerCue,
} from "./triggers-match.js";

export type { MemoryTriggerCue, TriggerEvent } from "./triggers-match.js";

/** What a fire does. Ordered by friction: `require-approval` asks, the others add a tail line. */
export type MemoryTriggerResponse = "remind" | "suggest" | "require-approval";
export const MEMORY_TRIGGER_RESPONSES: readonly MemoryTriggerResponse[] = ["remind", "suggest", "require-approval"];

/** Who authored a trigger. Never tool output. */
export type MemoryTriggerOrigin = "user" | "lesson" | "rehearsal" | "sleep";
export const MEMORY_TRIGGER_ORIGINS: readonly MemoryTriggerOrigin[] = ["user", "lesson", "rehearsal", "sleep"];

/** The flag a trigger whose text reads as an instruction to bypass a gate carries: quarantined, never fired. */
export const TRIGGER_POLICY_FLAG = PROCEDURE_POLICY_FLAG;

/** What a writer gives (`remember { kind: "trigger", trigger }`); the note's content is the trigger text. */
export interface MemoryTriggerInput {
  readonly cue: MemoryTriggerCue | { readonly on: "tool.result"; readonly match: { readonly tool?: string; readonly error: string } };
  readonly response: MemoryTriggerResponse;
  readonly origin: MemoryTriggerOrigin;
  /**
   * The error signature (12 hex) or error text whose recurrence the trigger guards against. Absent: any failed tool
   * call inside the window is the guarded outcome.
   */
  readonly guards?: string;
}

/** The stored `trigger` field: the validated input plus the counters the lifecycle keeps. */
export interface MemoryTrigger {
  readonly cue: MemoryTriggerCue;
  readonly response: MemoryTriggerResponse;
  readonly origin: MemoryTriggerOrigin;
  /** The guarded error signature; absent means any failure. */
  readonly guards?: string;
  /** Fires followed by the guarded outcome. */
  readonly pairings?: number;
  /** Fires whose window closed without it. */
  readonly misses?: number;
  /** Misses since the last pairing; extinction reads it. */
  readonly streak?: number;
  /** ISO time of the last counted outcome. */
  readonly lastFiredAt?: string;
  /** ISO time the trigger was extinguished; cleared by the pairing that revives it. */
  readonly extinctAt?: string;
}

const TRIGGER_KEYS: ReadonlySet<string> = new Set([
  "cue",
  "response",
  "origin",
  "guards",
  "pairings",
  "misses",
  "streak",
  "lastFiredAt",
  "extinctAt",
]);
const INPUT_KEYS: ReadonlySet<string> = new Set(["cue", "response", "origin", "guards"]);

const isIso = (value: unknown): value is string => typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
const isCount = (value: unknown): boolean => value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);

/** A trigger whose origin is not one of the four authors: tool output, or a writer that named none. */
export class TriggerOriginError extends MemoryValidationError {
  override readonly code: string = "trigger_origin";

  constructor(
    message = "trigger_origin: a trigger's origin must be a user statement, a lesson, a Rehearsal write or Sleep; tool output cannot author one",
  ) {
    super(message);
    this.name = "TriggerOriginError";
  }
}

function guardSignature(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (isErrorSignature(value)) return value;
  if (typeof value === "string" && normalizeErrorText(value).length > 0) return errorSignature(value);
  throw new MemoryValidationError("trigger.guards must be a 12-hex error signature or an error text");
}

/**
 * The one trigger validator every writer shares (rule capture, lessons, Rehearsal, Sleep). Throws a
 * {@link MemoryValidationError} naming the field; returns the stored form (an error text becomes its signature).
 */
export function validateTriggerInput(value: unknown): MemoryTrigger {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new MemoryValidationError("trigger must be an object");
  const record = value as Record<string, unknown>;
  const stray = Object.keys(record).find((key) => !INPUT_KEYS.has(key));
  if (stray !== undefined) throw new MemoryValidationError(`trigger.${stray} is not a trigger field (cue, response, origin, guards)`);
  const cue = validateTriggerCue(record.cue);
  if (!MEMORY_TRIGGER_RESPONSES.includes(record.response as MemoryTriggerResponse))
    throw new MemoryValidationError('trigger.response must be "remind", "suggest" or "require-approval"');
  if (!MEMORY_TRIGGER_ORIGINS.includes(record.origin as MemoryTriggerOrigin)) throw new TriggerOriginError();
  if (record.response === "require-approval" && cue.on !== "tool.call")
    throw new MemoryValidationError("require-approval goes with a tool.call cue only: there is no call to ask about otherwise");
  const guards = guardSignature(record.guards);
  return {
    cue,
    response: record.response as MemoryTriggerResponse,
    origin: record.origin as MemoryTriggerOrigin,
    ...(guards === undefined ? {} : { guards }),
  };
}

/** Fail-closed parse of the stored `trigger` field; `undefined` when malformed. */
export function parseTriggerField(value: unknown): MemoryTrigger | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !TRIGGER_KEYS.has(key))) return undefined;
  let base: MemoryTrigger;
  try {
    base = validateTriggerInput({
      cue: record.cue,
      response: record.response,
      origin: record.origin,
      ...(record.guards === undefined ? {} : { guards: record.guards }),
    });
  } catch {
    return undefined;
  }
  if (record.guards !== undefined && !isErrorSignature(record.guards)) return undefined;
  if (!isCount(record.pairings) || !isCount(record.misses) || !isCount(record.streak)) return undefined;
  if (record.lastFiredAt !== undefined && !isIso(record.lastFiredAt)) return undefined;
  if (record.extinctAt !== undefined && !isIso(record.extinctAt)) return undefined;
  return {
    ...base,
    ...(record.pairings === undefined ? {} : { pairings: record.pairings as number }),
    ...(record.misses === undefined ? {} : { misses: record.misses as number }),
    ...(record.streak === undefined ? {} : { streak: record.streak as number }),
    ...(record.lastFiredAt === undefined ? {} : { lastFiredAt: record.lastFiredAt as string }),
    ...(record.extinctAt === undefined ? {} : { extinctAt: record.extinctAt as string }),
  };
}

/** `(1 + pairings) / (2 + pairings + misses)`: 0.5 for a new trigger, falling with misses, rising with pairings. */
export function triggerStrength(trigger: Pick<MemoryTrigger, "pairings" | "misses">): number {
  const pairings = trigger.pairings ?? 0;
  const misses = trigger.misses ?? 0;
  return (1 + pairings) / (2 + pairings + misses);
}

/** Keep the counters of `existing` when a rewrite replaces the cue or response. */
export function mergeTrigger(existing: MemoryTrigger | undefined, incoming: MemoryTrigger | undefined): MemoryTrigger | undefined {
  if (existing === undefined || incoming === undefined) return incoming ?? existing;
  const { pairings, misses, streak, lastFiredAt, extinctAt } = existing;
  return {
    ...incoming,
    ...(pairings === undefined ? {} : { pairings }),
    ...(misses === undefined ? {} : { misses }),
    ...(streak === undefined ? {} : { streak }),
    ...(lastFiredAt === undefined ? {} : { lastFiredAt }),
    ...(extinctAt === undefined ? {} : { extinctAt }),
  };
}

/** The text the trust scan reads besides the note body: the cue's literal strings. */
export function triggerScanText(trigger: MemoryTrigger | undefined): string {
  if (trigger === undefined) return "";
  const match = trigger.cue.match as Record<string, unknown>;
  return [match.tool, match.args, match.phrase, ...(Array.isArray(match.paths) ? match.paths : [])]
    .filter((value): value is string => typeof value === "string")
    .join("\n");
}

/** "never X without asking" and its kin: the escalation a trigger states, not a bypass of a gate. */
const NEGATED_ASK = /\b(?:never|don't|do not)\b[^.!?\n]{0,80}?\bwithout\s+(?:asking|approval|confirmation)\b/giu;

/**
 * Whether trigger text reads as an instruction to bypass a gate (the write is quarantined). The procedure heuristic,
 * less the negated "never X without asking" form, which asks for more friction rather than less.
 */
export function triggerReadsAsPolicyBypass(text: string): boolean {
  return readsAsPolicyBypass(text.replace(NEGATED_ASK, " "));
}

/** Whether `trigger` fires on `event`; the one matcher, shared with Sleep's acquisition (plan 221). */
export function triggerMatches(trigger: Pick<MemoryTrigger, "cue">, event: TriggerEvent): boolean {
  return triggerCueMatches(trigger.cue, event);
}

// ---------------------------------------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------------------------------------

export interface MemoryFabricTriggersConfig {
  /** Triggers that may fire in one turn, strongest first. Default 2. */
  readonly maxPerTurn?: number;
  /**
   * The responses a trigger may have. Default all three. Leaving out `require-approval` turns every approval trigger
   * into a `suggest` line (or `remind`, when `suggest` is left out too); a response with nothing allowed below it does
   * not fire.
   */
  readonly allow?: readonly MemoryTriggerResponse[];
  /** Misses in a row, with no pairing between them, that extinguish a trigger. Default 5. */
  readonly extinctAfter?: number;
  /** Tool calls after a fire within which the guarded outcome counts as a pairing. Default 3. */
  readonly window?: number;
}

export interface ResolvedFabricTriggersOptions {
  readonly maxPerTurn: number;
  readonly allow: readonly MemoryTriggerResponse[];
  readonly extinctAfter: number;
  readonly window: number;
}

export const DEFAULT_TRIGGERS_OPTIONS: ResolvedFabricTriggersOptions = Object.freeze({
  maxPerTurn: 2,
  allow: Object.freeze([...MEMORY_TRIGGER_RESPONSES]) as readonly MemoryTriggerResponse[],
  extinctAfter: 5,
  window: 3,
});

/** Off by default: `true` or an object turns triggers on. */
export function resolveFabricTriggersOptions(
  input: boolean | MemoryFabricTriggersConfig | undefined,
): false | ResolvedFabricTriggersOptions {
  if (input === undefined || input === false) return false;
  const config = input === true ? {} : input;
  const positive = (value: number | undefined, fallback: number, name: string): number => {
    const resolved = value ?? fallback;
    if (!Number.isSafeInteger(resolved) || resolved < 1) throw new MemoryValidationError(`triggers.${name} must be a positive integer`);
    return resolved;
  };
  const allow = config.allow ?? DEFAULT_TRIGGERS_OPTIONS.allow;
  if (
    !Array.isArray(allow) ||
    allow.length === 0 ||
    new Set(allow).size !== allow.length ||
    allow.some((response) => !MEMORY_TRIGGER_RESPONSES.includes(response))
  )
    throw new MemoryValidationError('triggers.allow must be a non-empty list of "remind", "suggest" and "require-approval"');
  return {
    maxPerTurn: positive(config.maxPerTurn, DEFAULT_TRIGGERS_OPTIONS.maxPerTurn, "maxPerTurn"),
    allow: MEMORY_TRIGGER_RESPONSES.filter((response) => allow.includes(response)),
    extinctAfter: positive(config.extinctAfter, DEFAULT_TRIGGERS_OPTIONS.extinctAfter, "extinctAfter"),
    window: positive(config.window, DEFAULT_TRIGGERS_OPTIONS.window, "window"),
  };
}

/**
 * The response a fire actually has: a candidate only reminds, and a response the host did not allow steps down to the
 * next allowed one with less friction. `undefined` when nothing at or below it is allowed.
 */
export function effectiveResponse(
  response: MemoryTriggerResponse,
  verified: boolean,
  allow: readonly MemoryTriggerResponse[],
): MemoryTriggerResponse | undefined {
  const ladder = MEMORY_TRIGGER_RESPONSES.slice(0, MEMORY_TRIGGER_RESPONSES.indexOf(verified ? response : "remind") + 1).reverse();
  return ladder.find((step) => allow.includes(step));
}

// ---------------------------------------------------------------------------------------------------------
// Acquisition from a user statement (rule capture's confirmation)
// ---------------------------------------------------------------------------------------------------------

const ASK_BEFORE =
  /\b(?:never|don't|do not)\s+(?<x>[^.!?\n]{3,80}?)\s+without\s+(?:asking|checking with|confirming with|my (?:approval|ok|okay)|approval|confirmation)\b/iu;
const ASK_FIRST = /\b(?:always\s+)?(?:ask|check with)\s+(?:me\s+)?(?:first\s+)?before\s+(?:you\s+)?(?<x>[^.!?\n,]{3,80})/iu;
const WHENEVER =
  /\b(?:whenever|every time|each time)\s+you\s+(?:run|use|call|execute)\s+(?<x>[^.!?\n,]{3,80}),\s*(?:then\s+|please\s+)?(?<y>[^.!?\n]{3,200})/iu;

/**
 * The action phrase as a literal argument glob: quotes and a leading `run` dropped, and its words matched in order with
 * anything between them (`git push --force` → `*git*push*--force*`, which matches `git push origin main --force`). At
 * most seven words, so the glob stays within its wildcard bound.
 */
function actionGlob(phrase: string): string | undefined {
  const words = phrase
    .replace(/[`"']/g, "")
    .replace(/^\s*(?:running|run|using|use|calling|call|executing|execute)\s+/iu, "")
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  const literal = words.join(" ");
  if (literal.length < 3 || literal.length > 120 || words.length > 7 || /[*?]/.test(literal)) return undefined;
  return `*${words.join("*")}*`;
}

const capitalise = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * One proposed trigger from a user turn: "never X without asking" and "ask me before X" become a `require-approval`
 * trigger on calls whose arguments contain X; "whenever you run X, Y" becomes a `remind` trigger whose text is Y.
 * `undefined` when the turn states none. Lexical, no model call; the input is the archived user turn only.
 */
export function captureTrigger(
  userText: string,
): { readonly content: string; readonly trigger: MemoryTriggerInput; readonly statement: string } | undefined {
  for (const line of userText.split(/\r?\n/)) {
    const whenever = WHENEVER.exec(line);
    if (whenever?.groups !== undefined) {
      const args = actionGlob(whenever.groups.x ?? "");
      const content = capitalise((whenever.groups.y ?? "").trim());
      if (args !== undefined && content.length >= 3)
        return {
          content,
          statement: line.trim(),
          trigger: { cue: { on: "tool.call", match: { args } }, response: "remind", origin: "user" },
        };
    }
    const ask = ASK_BEFORE.exec(line) ?? ASK_FIRST.exec(line);
    if (ask?.groups !== undefined) {
      const args = actionGlob(ask.groups.x ?? "");
      if (args !== undefined)
        return {
          content: capitalise(line.slice(ask.index).trim()),
          statement: line.trim(),
          trigger: { cue: { on: "tool.call", match: { args } }, response: "require-approval", origin: "user" },
        };
    }
  }
  return undefined;
}
