/**
 * Sleep's `triggers` job (plan 221 Task 5, design §5.6.2, I10): acquisition and extinction of conditioned responses
 * over the period since the last sleep. It makes no model call: matching is deterministic, with plan 220 Task 4's
 * matcher and validator.
 *
 * - **Acquisition.** An archived exchange's step trace (`ltm.exchanges.steps`) records each tool call, its outcome and
 *   the failure signature. A failure with one signature that follows the same call (tool and argument, exactly) in at
 *   least `minPairings` (2) sessions becomes a candidate trigger: `origin: "sleep"`, response `remind`, a `tool.call`
 *   cue on that call, `guards` the signature, and one exchange per session as evidence. A candidate only reminds, and
 *   only a person or later evidence raises it (escalate-only).
 * - **Not again.** A pair any trigger already covers (its guarded signature, its result cue, or a call cue that
 *   matches the call), an extinguished trigger included, is not acquired: Sleep never revives what misses
 *   extinguished. Each acquired trigger has a deterministic id, so a re-read writes nothing.
 * - **Extinction.** The batch check of plan 220 Task 4's rule: a current trigger whose miss streak reached
 *   `extinctAfter` is extinguished (archived, never deleted).
 *
 * With `ltm.triggers` off the job reads nothing and writes nothing.
 */
import { createHash } from "node:crypto";
import type { JsonObject } from "@arnilo/prism";
import { type Memory, scanScopedMemoryContent, type VectorStore } from "@arnilo/prism-memory-system/core";
import { parseRenderedSteps } from "../ltm/exchanges.js";
import { MAX_EVIDENCE_IDS } from "../ltm/lessons.js";
import { FAILURE_TAG_PREFIX } from "../ltm/rehearsal-write.js";
import { type MemoryTrigger, triggerMatches } from "../ltm/triggers.js";
import { boundedGlobProblem } from "../ltm/triggers-match.js";
import type { MemoryFabricRememberInput, MemoryFabricWriteOptions, MemoryNote, MemoryNoteScope } from "../ltm/types.js";
import { readSleepPosition } from "./cursor.js";
import type { SleepJob, SleepJobRun } from "./jobs.js";
import { type ScannedNote, scanScopeNotes } from "./scan.js";

/** `sleep.triggers.minPairings`: sessions in which the same call must have failed the same way. */
export const DEFAULT_TRIGGERS_MIN_PAIRINGS = 2;
/** Triggers one scope may acquire in one sleep; the rest wait for the next. */
export const MAX_ACQUIRED_PER_RUN = 16;
/** Characters of the failure line a trigger's text quotes. */
const ERROR_CHARS = 160;

export interface TriggersDeps {
  readonly memories: readonly Memory[];
  readonly levels: readonly MemoryNoteScope[];
  readonly store: VectorStore;
  /** `ltm.triggers`, read per run: `false` (off: the job does nothing) or the extinction limit. */
  readonly triggers: () => false | { readonly extinctAfter: number };
  /** Long-term memory's write path. Absent: nothing is acquired. */
  readonly remember?: (input: MemoryFabricRememberInput, options: MemoryFabricWriteOptions) => Promise<MemoryNote>;
  /** The scope's lifecycle: the batch extinction check. */
  readonly extinguish?: (
    scopeIndex: number,
    id: string,
    options: { readonly extinctAfter: number; readonly signal?: AbortSignal },
  ) => Promise<boolean>;
  /** Called after a trigger was written or extinguished, so the firing index is rebuilt. */
  readonly onChanged?: () => void;
  readonly minPairings?: number;
  readonly now?: () => number;
}

interface Acquisition {
  readonly id: string;
  readonly tool: string;
  readonly argument: string;
  readonly signature: string;
  readonly error?: string;
  readonly sessions: number;
  /** One exchange note per session, newest first. */
  readonly evidence: readonly string[];
}

interface TriggersItem {
  readonly scopeIndex: number;
  readonly level: "project" | "user";
  readonly acquire: readonly Acquisition[];
  readonly extinguish: readonly string[];
  readonly extinctAfter: number;
}

/** The note id of a Sleep-acquired trigger in one scope: re-deriving it finds the same note. */
export function sleepTriggerId(scope: string, tool: string, argument: string, signature: string): string {
  return createHash("sha256").update(`sleep-trigger\0${scope}\0${tool}\0${argument}\0${signature}`).digest("hex").slice(0, 12);
}

export function createTriggersJob(deps: TriggersDeps): SleepJob<TriggersItem> {
  const now = deps.now ?? Date.now;
  const minPairings = deps.minPairings ?? DEFAULT_TRIGGERS_MIN_PAIRINGS;
  return {
    name: "triggers",
    usesModel: false,
    async select(cursor, scope, signal) {
      const at = now();
      const { changes } = await readSleepPosition(deps.store, scope, signal);
      const position = { ...(changes === undefined ? {} : { changes }), at };
      const settings = deps.triggers();
      if (settings === false) return { items: [], position };
      if (cursor?.changes !== undefined && changes !== undefined && cursor.changes === changes) return { items: [], position };
      const memory = deps.memories[scope.index];
      const level = deps.levels[scope.index];
      if (memory === undefined || (level !== "project" && level !== "user")) return { items: [], position };
      const triggers = await scanScopeNotes(deps.store, memory, scope, {
        accept: (metadata) => metadata.kind === "trigger" && metadata.trigger !== undefined,
        inactive: true,
        metadataOnly: true,
        ...(signal === undefined ? {} : { signal }),
      });
      const extinguish = triggers
        .filter(
          (note) =>
            (note.status === "candidate" || note.status === "verified") &&
            note.metadata.trigger?.extinctAt === undefined &&
            (note.metadata.trigger?.streak ?? 0) >= settings.extinctAfter,
        )
        .map((note) => note.id);
      const exchanges = await scanScopeNotes(deps.store, memory, scope, {
        accept: (metadata) => metadata.kind === "exchange" && (metadata.tags ?? []).some((tag) => tag.startsWith(FAILURE_TAG_PREFIX)),
        ...(signal === undefined ? {} : { signal }),
      });
      const existing = new Set(triggers.map((note) => note.id));
      const known = triggers.flatMap((note) => (note.metadata.trigger === undefined ? [] : [note.metadata.trigger]));
      const found = acquisitions(exchanges, cursor?.at, minPairings, scope.resourceId).filter(
        (pair) => !existing.has(pair.id) && !known.some((trigger) => covers(trigger, pair)),
      );
      const acquire = found.slice(0, MAX_ACQUIRED_PER_RUN);
      if (acquire.length === 0 && extinguish.length === 0) return { items: [], position };
      // More pairs than one sleep acquires: keep the old cursor, so the next sleep reads them again (the ones written
      // now are then existing triggers and drop out).
      const kept =
        found.length > MAX_ACQUIRED_PER_RUN
          ? {
              ...(cursor?.changes === undefined ? {} : { changes: cursor.changes }),
              ...(cursor?.sessions === undefined ? {} : { sessions: cursor.sessions }),
              ...(cursor?.at === undefined ? {} : { at: cursor.at }),
            }
          : position;
      return {
        items: [{ scopeIndex: scope.index, level, acquire, extinguish, extinctAfter: settings.extinctAfter }],
        position: kept,
      };
    },
    async run(items, budget) {
      let written = 0;
      let rejected = 0;
      let read = 0;
      let complete = true;
      const detail = { acquired: 0, refused: 0, extinguished: 0 };
      scopes: for (const item of items) {
        for (const id of item.extinguish) {
          if (budget.signal?.aborted || budget.expired()) {
            complete = false;
            break scopes;
          }
          read += 1;
          if (
            await deps.extinguish?.(item.scopeIndex, id, {
              extinctAfter: item.extinctAfter,
              ...(budget.signal === undefined ? {} : { signal: budget.signal }),
            })
          )
            detail.extinguished += 1;
        }
        for (const pair of item.acquire) {
          if (budget.signal?.aborted || budget.expired()) {
            complete = false;
            break scopes;
          }
          read += pair.evidence.length;
          if (deps.remember === undefined) {
            complete = false;
            break scopes;
          }
          if ((await acquire(deps.remember, item.level, pair, budget.signal)) === "written") {
            written += 1;
            detail.acquired += 1;
          } else {
            rejected += 1;
            detail.refused += 1;
          }
        }
      }
      if (detail.acquired > 0 || detail.extinguished > 0) deps.onChanged?.();
      return { read, written, rejected, calls: 0, complete, detail: detail as unknown as JsonObject } satisfies SleepJobRun;
    },
  };
}

/** One candidate `remind` trigger through long-term memory's write path, which validates and scans it again. */
async function acquire(
  remember: NonNullable<TriggersDeps["remember"]>,
  level: "project" | "user",
  pair: Acquisition,
  signal: AbortSignal | undefined,
): Promise<"written" | "refused"> {
  const failure = pair.error === undefined ? "" : ` with: ${clip(pair.error, ERROR_CHARS)}`;
  const content = `\`${pair.argument}\` (${pair.tool}) failed in ${pair.sessions} earlier sessions${failure}. Check what made it fail before running it again.`;
  if (!scanScopedMemoryContent(content).ok) return "refused";
  try {
    await remember(
      {
        kind: "trigger",
        id: pair.id,
        content,
        scope: level,
        trigger: {
          cue: { on: "tool.call", match: { tool: pair.tool, args: pair.argument } },
          response: "remind",
          origin: "sleep",
          guards: pair.signature,
        },
        evidence: pair.evidence.slice(0, MAX_EVIDENCE_IDS),
        tags: [`${FAILURE_TAG_PREFIX}${pair.signature}`],
      },
      { status: "candidate", generatedBy: "sleep", ...(signal === undefined ? {} : { signal }) },
    );
    return "written";
  } catch (error) {
    if (signal?.aborted) throw error;
    return "refused";
  }
}

/**
 * The (call, failure) pairs of a scope's archived exchanges: each failed step with a signature and an exact argument,
 * counted by distinct session. A pair is returned when it recurs in at least `minPairings` sessions and an exchange
 * written after `since` shows it (what this sleep has not read yet).
 */
function acquisitions(exchanges: readonly ScannedNote[], since: number | undefined, minPairings: number, scope: string): Acquisition[] {
  interface Pair {
    readonly tool: string;
    readonly argument: string;
    readonly signature: string;
    error?: string;
    readonly sessions: Map<string, { readonly id: string; readonly at: number }>;
    fresh: boolean;
  }
  const pairs = new Map<string, Pair>();
  for (const note of exchanges) {
    if (note.session === undefined) continue;
    for (const step of parseRenderedSteps(note.text)) {
      if (step.outcome !== "error" || step.signature === undefined || step.argument === undefined) continue;
      // An exact call only: a clipped summary or a wildcard character cannot be matched literally.
      if (step.argument.endsWith("…") || /[*?]/.test(step.argument) || boundedGlobProblem(step.argument) !== undefined) continue;
      const key = `${step.tool}\0${step.argument}\0${step.signature}`;
      const pair: Pair = pairs.get(key) ?? {
        tool: step.tool,
        argument: step.argument,
        signature: step.signature,
        sessions: new Map(),
        fresh: false,
      };
      if (step.error !== undefined) pair.error ??= step.error;
      const prior = pair.sessions.get(note.session);
      if (prior === undefined || prior.at < note.writtenAt) pair.sessions.set(note.session, { id: note.id, at: note.writtenAt });
      if (since === undefined || note.writtenAt > since) pair.fresh = true;
      pairs.set(key, pair);
    }
  }
  const found: Acquisition[] = [];
  for (const pair of pairs.values()) {
    if (!pair.fresh || pair.sessions.size < minPairings) continue;
    const evidence = [...pair.sessions.values()].sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)).map((entry) => entry.id);
    found.push({
      id: sleepTriggerId(scope, pair.tool, pair.argument, pair.signature),
      tool: pair.tool,
      argument: pair.argument,
      signature: pair.signature,
      ...(pair.error === undefined ? {} : { error: pair.error }),
      sessions: pair.sessions.size,
      evidence,
    });
  }
  // Most sessions first, then a stable order.
  return found.sort((a, b) => b.sessions - a.sessions || a.id.localeCompare(b.id));
}

/** Whether an existing trigger already answers this pair: the same guarded failure, or a cue that fires on the call. */
function covers(trigger: MemoryTrigger, pair: Acquisition): boolean {
  if (trigger.guards === pair.signature) return true;
  if (trigger.cue.on === "tool.result" && trigger.cue.match.signature === pair.signature) return true;
  return triggerMatches(trigger, { on: "tool.call", tool: pair.tool, args: { argument: pair.argument } });
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
