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
 *
 * **Proven reminders before the call** (plan 223), off by default. A `tool.call` reminder is added to the request after
 * the call, too late for that call. With `startPairings` set to a number, once it has paired that many times
 * ({@link isProvenReminder}) its line is also shown from the start of each session, a candidate's included: still
 * advice, never an ask. Off (owner, 2026-12-26): a live check on one model showed no effect.
 */
import { MemoryValidationError } from "@arnilo/prism-memory-system/core";
import { PROCEDURE_POLICY_FLAG, readsAsPolicyBypass } from "./procedures.js";
import {
  boundedGlobProblem,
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
  /**
   * Pairings after which a `tool.call` reminder is also shown from the start of each session, before the call is made:
   * at most `maxPerTurn` lines, strongest first, and only while it has paired more often than it missed and its last
   * outcome was a pairing. Default `false`: reminders are shown only after their call.
   */
  readonly startPairings?: number | false;
}

export interface ResolvedFabricTriggersOptions {
  readonly maxPerTurn: number;
  readonly allow: readonly MemoryTriggerResponse[];
  readonly extinctAfter: number;
  readonly window: number;
  readonly startPairings: number | false;
}

export const DEFAULT_TRIGGERS_OPTIONS: ResolvedFabricTriggersOptions = Object.freeze({
  maxPerTurn: 2,
  allow: Object.freeze([...MEMORY_TRIGGER_RESPONSES]) as readonly MemoryTriggerResponse[],
  extinctAfter: 5,
  window: 3,
  startPairings: false,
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
  const startPairings = config.startPairings ?? DEFAULT_TRIGGERS_OPTIONS.startPairings;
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
    startPairings: startPairings === false ? false : positive(startPairings, startPairings, "startPairings"),
  };
}

/**
 * Whether a trigger's line may be shown before its call: a `tool.call` cue whose guarded failure followed at least
 * `startPairings` times, more often than not, and the last time too (a miss since then says the cause may be fixed).
 */
export function isProvenReminder(trigger: MemoryTrigger, startPairings: number | false): boolean {
  const pairings = trigger.pairings ?? 0;
  return (
    startPairings !== false &&
    trigger.cue.on === "tool.call" &&
    pairings >= startPairings &&
    pairings > (trigger.misses ?? 0) &&
    (trigger.streak ?? 0) === 0
  );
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

/** The statement forms capture reads; the capture-coverage corpus reports each phrasing's form. */
export type TriggerCaptureForm = "never-without-asking" | "ask-before" | "before-ask" | "needs-approval" | "whenever" | "use-not";

/** "ask me", "get my approval", "check with me": what makes a clause ask rather than remind. */
const ASKING =
  "(?:ask(?:\\s+me)?|check\\s+with\\s+me|confirm\\s+with\\s+me|get\\s+my\\s+(?:approval|ok|okay|confirmation|permission|sign-off|go-ahead)|wait\\s+for\\s+my\\s+(?:approval|ok|okay|go-ahead))";
const PERMISSION = "(?:approval|ok|okay|confirmation|permission|sign-off|go-ahead)";
const ACTION = "[^.!?\\n,;]{3,80}";

/**
 * The capture table: one fixed pattern per form, tried in order on each line (an ask form before the remind forms, so
 * "before you run X, ask me" asks). `x` is the action the cue matches; `y`, when present, is the reminder text. Every
 * quantifier is bounded and no pattern is built from user text.
 */
const CAPTURE_FORMS: readonly { readonly form: TriggerCaptureForm; readonly pattern: RegExp; readonly response: MemoryTriggerResponse }[] =
  [
    {
      form: "never-without-asking",
      response: "require-approval",
      pattern: new RegExp(
        `\\b(?:never|don't|do not|must not|mustn't)\\s+(?<x>[^.!?\\n]{3,80}?)\\s+(?:without\\s+(?:first\\s+)?(?:asking(?:\\s+me)?|checking\\s+with\\s+me|checking|confirming(?:\\s+with\\s+me)?|getting\\s+(?:my\\s+)?${PERMISSION}|(?:my|explicit)\\s+${PERMISSION}|${PERMISSION})|unless\\s+I(?:'ve|\\s+have)?\\s+(?:say\\s+so|said\\s+so|approved?|confirmed?|ok(?:'d)?\\s+it))\\b`,
        "iu",
      ),
    },
    {
      form: "ask-before",
      response: "require-approval",
      pattern: new RegExp(
        `\\b(?:(?:always\\s+)?(?:ask|check\\s+with|confirm\\s+with)\\s+(?:me\\s+)?(?:first\\s+)?|(?:get|obtain|ask\\s+for|wait\\s+for)\\s+(?:my\\s+|the\\s+user's\\s+)?(?:explicit\\s+)?(?:user\\s+)?${PERMISSION}\\s+)before\\s+(?:you\\s+)?(?<x>${ACTION})`,
        "iu",
      ),
    },
    {
      form: "before-ask",
      response: "require-approval",
      pattern: new RegExp(`\\bbefore\\s+(?:you\\s+)?(?<x>${ACTION}),\\s*(?:please\\s+|always\\s+)?${ASKING}\\b`, "iu"),
    },
    {
      form: "needs-approval",
      response: "require-approval",
      pattern: new RegExp(
        `(?:^|[.!?;:]\\s+)(?<x>${ACTION}?)\\s+(?:always\\s+)?(?:requires?|needs?)\\s+(?:my\\s+|an?\\s+)?(?:explicit\\s+)?${PERMISSION}\\b`,
        "iu",
      ),
    },
    {
      form: "whenever",
      response: "remind",
      pattern: new RegExp(
        `\\b(?:whenever|every\\s+time|each\\s+time|any\\s*time|when|after|before)\\s+you\\s+(?:run|use|call|execute|invoke)\\s+(?<x>${ACTION}),\\s*(?:then\\s+|please\\s+|always\\s+)?(?<y>[^.!?\\n]{3,200})`,
        "iu",
      ),
    },
    {
      form: "use-not",
      response: "remind",
      pattern:
        /\b(?:use|run|(?:command|tool|runner|script|recipient|branch|registry)\s+(?:is|=|should\s+be))\s+(?<x>`[^`\n]{1,120}`|[^.!?\n,;]{2,60}?),?\s+(?:and\s+)?(?:not|never|instead\s+of|rather\s+than)\s+(?<y>`[^`\n]{1,120}`|[^.!?\n,;]{2,60})/iu,
    },
    {
      form: "use-not",
      response: "remind",
      pattern:
        /\b(?:don't|do not|never|stop)\s+(?:use|using|run|running)\s+(?<y>`[^`\n]{1,120}`|[^.!?\n,;]{2,60}?)\s*[,;:]\s*(?:use|run)\s+(?<x>`[^`\n]{1,120}`|[^.!?\n,;]{2,60})/iu,
    },
  ];

/** Characters of one line capture reads, and the lines of one turn: the patterns stay bounded on any input. */
const CAPTURE_LINE_CHARS = 2_000;
const CAPTURE_LINES = 64;

/** Filler around an action phrase that carries no command text. */
const LEADING_FILLER = /^\s*(?:you\s+)?(?:running|run|using|use|calling|call|executing|execute|invoking|invoke|doing|do)\s+/iu;
const TRAILING_FILLER =
  /\s+(?:first|again|directly|please|ever|anymore|any more|here|in this (?:repo|repository|project)|on this (?:repo|repository|project))\s*$/iu;

/**
 * Actions people name in words, and the command words each runs (plan 220.1 Task 9.1, pilot finding F4: "don't
 * force-push" captured `*force-push*`, which no `git push --force` call contains). Fixed, bounded patterns read against
 * the start of an unquoted action phrase; the first that matches gives the cue's words.
 */
const ACTION_PHRASES: readonly { readonly pattern: RegExp; readonly words: (found: RegExpExecArray) => readonly string[] }[] = [
  { pattern: /^force[- ]?push(?:es|ed|ing)?\b/iu, words: () => ["git", "push", "--force"] },
  {
    pattern: /^push(?:ing)?\s+(?:directly\s+|straight\s+)?to\s+(?:the\s+)?(?<target>[A-Za-z0-9][\w./-]{0,40})/iu,
    words: (found) => ["git", "push", found.groups?.target ?? ""],
  },
  { pattern: /^(?:the\s+)?(?:database\s+|db\s+)?migrations?\b/iu, words: () => ["migrate"] },
  {
    pattern:
      /^(?:delete|remove|wipe)\s+(?:anything\s+|everything\s+|any\s+files?\s+|files?\s+)?(?:under|in|inside|from)\s+(?<path>[\w.-]{1,60}\/[\w./-]{0,60})/iu,
    words: (found) => ["rm", found.groups?.path ?? ""],
  },
];

/** Words that make an action phrase prose rather than a command: the cue would match the words, not the call. */
const PROSE_WORDS = new Set([
  "the",
  "a",
  "an",
  "any",
  "anything",
  "everything",
  "all",
  "to",
  "under",
  "into",
  "from",
  "on",
  "of",
  "my",
  "your",
  "this",
  "that",
  "these",
  "those",
  "some",
]);

/**
 * The command a phrase names: the first backticked span when there is one (commands usually are), an action named in
 * words through `ACTION_PHRASES`, else the phrase. `mapped` is false when the phrase is unquoted prose no entry maps: the
 * cue then holds the person's words, and capture keeps the trigger a candidate.
 */
function actionCommand(phrase: string): { readonly words: readonly string[]; readonly mapped: boolean } | undefined {
  const quoted = /`([^`\n]{2,120})`/.exec(phrase)?.[1];
  let text = (quoted ?? phrase).replace(/[`"']/g, "").trim();
  if (quoted === undefined) {
    text = text.replace(LEADING_FILLER, "");
    for (let pass = 0; pass < 3; pass += 1) text = text.replace(TRAILING_FILLER, "");
    for (const entry of ACTION_PHRASES) {
      const found = entry.pattern.exec(text);
      if (found === null) continue;
      const words = entry.words(found).filter((word) => word.length > 0);
      if (words.length > 0) return { words, mapped: true };
    }
  }
  const words = actionWords(text);
  if (words === undefined) return undefined;
  return { words, mapped: quoted !== undefined || !words.some((word) => PROSE_WORDS.has(word.toLowerCase())) };
}

/** A phrase's words split and bounded: at most seven, 2–120 characters, no glob characters. */
function actionWords(text: string): readonly string[] | undefined {
  const words = text
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  const literal = words.join(" ");
  if (literal.length < 2 || literal.length > 120 || words.length > 7 || /[*?]/.test(literal)) return undefined;
  return words;
}

/**
 * The action phrase as a literal argument glob, its words matched in order with anything between them
 * (`git push --force` → `*git*push*--force*`, which matches `git push origin main --force`). At most seven words, so the
 * glob stays within its wildcard bound. `anchored` (the "use X, not Y" form) matches arguments that start with the
 * phrase, so `npm*` reminds on `npm test` but not on `pnpm test`.
 */
function actionGlob(phrase: string, anchored = false): { readonly glob: string; readonly mapped: boolean } | undefined {
  const command = actionCommand(phrase);
  if (command === undefined) return undefined;
  const glob = anchored ? `${command.words.join("*")}*` : `*${command.words.join("*")}*`;
  return boundedGlobProblem(glob) === undefined ? { glob, mapped: command.mapped } : undefined;
}

const capitalise = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const READS_AS_ASK = new RegExp(`^${ASKING}\\b`, "iu");

/** One proposed trigger from a user turn, with the form that read it. */
export interface CapturedTrigger {
  readonly content: string;
  readonly trigger: MemoryTriggerInput;
  readonly statement: string;
  readonly form: TriggerCaptureForm;
  /**
   * The cue names a command: a backticked span, an action phrase `ACTION_PHRASES` maps, or a phrase with no prose words.
   * False when the cue holds the person's prose; capture then keeps the trigger a candidate after the yes.
   */
  readonly mapped: boolean;
}

/**
 * One proposed trigger from a user turn, read by the first form of the capture table that matches a line:
 * - "never X without asking", "ask me before X", "before you X, ask me", "X needs my approval" → a `require-approval`
 *   trigger on calls whose arguments contain X;
 * - "whenever you run X, Y" (and "every time", "after", "before") → a `remind` trigger whose text is Y, or an ask when
 *   Y is "ask me";
 * - "use X, not Y" (and "X instead of Y", "the test command = X, not Y", "don't use Y, use X") → a `remind` trigger on
 *   calls whose arguments start with Y, whose text is "Use X, not Y".
 * `undefined` when the turn states none. Lexical, no model call; the input is the archived user turn only.
 */
export function captureTrigger(userText: string): CapturedTrigger | undefined {
  for (const raw of userText.split(/\r?\n/, CAPTURE_LINES)) {
    const line = raw.length > CAPTURE_LINE_CHARS ? raw.slice(0, CAPTURE_LINE_CHARS) : raw;
    for (const entry of CAPTURE_FORMS) {
      const found = entry.pattern.exec(line);
      if (found?.groups === undefined) continue;
      // A question states nothing: "when you run the tests they fail, can you look?".
      if (
        line
          .slice(found.index + found[0].length)
          .trimStart()
          .startsWith("?")
      )
        continue;
      const statement = line.trim();
      const cue = (args: string): MemoryTriggerCue => ({ on: "tool.call", match: { args } });
      if (entry.form === "use-not") {
        const preferred = actionCommand(found.groups.x ?? "");
        const avoided = actionCommand(found.groups.y ?? "");
        const args = actionGlob(found.groups.y ?? "", true);
        if (preferred === undefined || avoided === undefined || args === undefined) continue;
        return {
          form: entry.form,
          statement,
          mapped: args.mapped,
          content: `Use \`${preferred.words.join(" ")}\`, not \`${avoided.words.join(" ")}\``,
          trigger: { cue: cue(args.glob), response: "remind", origin: "user" },
        };
      }
      const action = actionGlob(found.groups.x ?? "");
      if (action === undefined) continue;
      const args = action.glob;
      const mapped = action.mapped;
      if (entry.response === "remind") {
        const content = capitalise((found.groups.y ?? "").trim());
        if (content.length < 3) continue;
        const asks = READS_AS_ASK.test(content);
        return {
          form: entry.form,
          statement,
          mapped,
          content: asks ? capitalise(statement) : content,
          trigger: { cue: cue(args), response: asks ? "require-approval" : "remind", origin: "user" },
        };
      }
      const start = found.index + (found[0].length - found[0].trimStart().length);
      return {
        form: entry.form,
        statement,
        mapped,
        content: capitalise(
          line
            .slice(entry.form === "needs-approval" ? found.index : start)
            .replace(/^[.!?;:\s]+/, "")
            .trim(),
        ),
        trigger: { cue: cue(args), response: "require-approval", origin: "user" },
      };
    }
  }
  return undefined;
}
