/**
 * Plan 255 Task 12: everything one run owns, in one object. `executeRun` creates it at the claim and the session
 * holds it as `session.runScope`; run end drops the reference whole, so no field of one run can leak into the next
 * through a cleanup that missed it. Internal: packages see a run through `SessionContext`, never this.
 */

import type { PendingToolCall } from "../../agent-run-state.js";
import type {
  JsonValue,
  Message,
  ModelProvider,
  NestedRunRef,
  OwnershipScope,
  PendingDecision,
  PromptVersionRef,
  RunLedger,
  Skill,
  ToolCallSummary,
  ToolDefinition,
  ToolEffectStore,
} from "../../contracts.js";
import type { Principal } from "../../contracts-core/principal.js";
import type { LoopStrategy } from "../../loop/index.js";
import type { PackageCallSeam } from "../../package-call-seam.js";
import type { SecretRedactor } from "../../redaction.js";
import type { RunLimitTracker } from "../../run-limits.js";
import type { ToolResultOffload } from "../../tool-result-offload.js";
import type { RunToolCallIds } from "../tool-call-ids.js";

/**
 * Dispatches one hook that records what already happened (the run's input, a tool call that ran, a message to append).
 * Its signal aborts with the run's reason, a grace after the run does.
 */
export type RecordStep = <T>(dispatch: (signal: AbortSignal) => Promise<T>) => Promise<T>;

export interface RunScope {
  readonly id: string;
  readonly traceId: string;
  /** Next live event `seq` for this run; seeded after a resumed/continued run's stored sequence. */
  nextEventSeq: number;
  readonly controller: AbortController;
  /** Bounds the hooks that record what already happened, so an abort does not lose the record. */
  readonly record: RecordStep;
  readonly redactor?: SecretRedactor;
  readonly ledger?: RunLedger;
  readonly effectStore?: ToolEffectStore;
  readonly ownership?: OwnershipScope;
  readonly principal?: Principal;
  /** `RunOptions.chargeTo`'s seam: its `recordUsage` is the ancestor's live run, read per usage (plan 232 Task 2). */
  readonly chargeTo?: PackageCallSeam;
  readonly idempotencyKey?: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly promptVersion?: PromptVersionRef;
  readonly limits: RunLimitTracker;
  /** Deltas are buffered when a layer opts into `limits.bufferOutput` (plan 228 Task 2). */
  readonly limitOutputBuffer: boolean;
  /** Models (`provider/model`) this run already warned about because their usage has no price. */
  readonly unpricedModels: Set<string>;
  /** Bounded last-N tool-call summaries (plan 087 T2): ids, names, arg hashes. */
  readonly recentToolCalls: ToolCallSummary[];
  /** Messages the run appended to the branch, as stored (after redaction). */
  readonly messages: Message[];
  /** Run-owned monotonic prompt tail: loaded bodies and URI resources keep first insertion order within the run. */
  readonly tailSegments: Map<string, Message>;
  /** Steer messages queued for the next turn boundary, and their UTF-8 bytes. */
  readonly steers: Message[];
  steerBytes: number;
  /** A soft-interrupt steer that arrived between provider turns; the next turn starts aborted. */
  softInterrupt: boolean;
  /**
   * Set when run-end cleanup begins. A settling run no longer holds the session (a new run may claim it, `steer`,
   * `abort` and the run-id stamps see no run), while its redactor, ledger and ownership still serve its finish record.
   */
  settling: boolean;
  /** The current provider turn's abort, so a soft-interrupt steer can cut it short. */
  providerTurnAbort?: AbortController;
  /** The latest provider turn was refused: with a message on the branch, or with nothing to keep. */
  refusal?: "message" | "empty";
  provider?: ModelProvider;
  /** Charges a package's model call to this run (plan 225 Task 5); set once the round context is built. */
  packageUsage?: PackageCallSeam["recordUsage"];
  /** Plan 243 Task 2: the run's tool-call id set; provider calls are given ids unique against it. */
  toolCallIds?: RunToolCallIds;
  /** Names-only grant for this run; undefined means the full registered set. */
  toolNames?: readonly string[];
  /** Stores what `limits.maxToolResultBytes` cuts, and reads it back; absent when the session store cannot. */
  toolResultOffload?: ToolResultOffload;
  /**
   * What the run advertises until the session holds a stored result: every tool but `read_tool_result`, so an agent
   * that never needs the reader sends no declaration for it. Cleared at the first ref. The reader answers a call by
   * name before that too.
   */
  toolsWithoutReader?: readonly ToolDefinition[];
  /** Skills of this run (for the bodies snapshot). */
  skills: readonly Skill[];
  loop?: LoopStrategy;
  /** The array the loop holds as its history; a mid-run compaction refills it in place. */
  loopHistory?: Message[];
  /** The running loop's latest `run.checkpoint` value (plan 231 Task 4), seeded from the restored state. */
  loopCheckpoint?: { readonly value: JsonValue };
  loopTurn: number;
  /** Gated calls of the current tool round awaiting one collected suspension. */
  gatedRound?: Map<string, { entry: PendingToolCall; decision: PendingDecision }>;
  /** Nested (child-run) suspensions of the current tool round (plan 232 Task 3), keyed by hosting call id. */
  nestedRound?: Map<string, { entry: NestedRunRef; decisions: readonly PendingDecision[] }>;
}

/** The grace all recording hooks share after an abort, and again the time those that start after it have in total. */
const RECORD_GRACE_MS = 1_000;
/** What a recording hook has when both are used up: enough for a handler that does not wait for anything. */
const LAST_RECORD_MS = 10;

/** A signal that aborts `delayMs` after `signal`, with the same reason. */
export function delayedAbort(signal: AbortSignal, delayMs: number): AbortSignal {
  const delayed = new AbortController();
  const start = () => {
    setTimeout(() => delayed.abort(signal.reason), delayMs).unref?.();
  };
  if (signal.aborted) start();
  else signal.addEventListener("abort", start, { once: true });
  return delayed.signal;
}

/** One slow handler can use up the shared grace, so a hook that starts after it still gets a bounded chance. */
function createRecordStep(signal: AbortSignal): RecordStep {
  const shared = delayedAbort(signal, RECORD_GRACE_MS);
  let lateMs = RECORD_GRACE_MS;
  return async (dispatch) => {
    if (!shared.aborted) return dispatch(shared);
    const own = new AbortController();
    const started = performance.now();
    const timer = setTimeout(() => own.abort(signal.reason), Math.max(lateMs, LAST_RECORD_MS));
    try {
      return await dispatch(own.signal);
    } finally {
      clearTimeout(timer);
      lateMs -= performance.now() - started;
    }
  };
}

export function createRunScope(input: {
  readonly id: string;
  readonly traceId: string;
  readonly nextEventSeq?: number;
  readonly controller: AbortController;
  readonly redactor?: SecretRedactor;
  readonly ledger?: RunLedger;
  readonly effectStore?: ToolEffectStore;
  readonly ownership?: OwnershipScope;
  readonly principal?: Principal;
  readonly chargeTo?: PackageCallSeam;
  readonly idempotencyKey?: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly promptVersion?: PromptVersionRef;
  readonly limits: RunLimitTracker;
  readonly limitOutputBuffer: boolean;
  readonly loopCheckpoint?: { readonly value: JsonValue };
}): RunScope {
  return {
    ...input,
    record: createRecordStep(input.controller.signal),
    nextEventSeq: input.nextEventSeq ?? 1,
    unpricedModels: new Set(),
    recentToolCalls: [],
    messages: [],
    tailSegments: new Map(),
    steers: [],
    steerBytes: 0,
    softInterrupt: false,
    settling: false,
    skills: [],
    loopTurn: 1,
  };
}

/** The run that holds the session: `undefined` between runs and once run-end cleanup began. */
export function liveRun(session: { readonly runScope?: RunScope }): RunScope | undefined {
  const run = session.runScope;
  return run && !run.settling ? run : undefined;
}
