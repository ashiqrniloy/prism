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
  ToolEffectStore,
} from "../../contracts.js";
import type { Principal } from "../../contracts-core/principal.js";
import type { LoopStrategy } from "../../loop/index.js";
import type { PackageCallSeam } from "../../package-call-seam.js";
import type { SecretRedactor } from "../../redaction.js";
import type { RunLimitTracker } from "../../run-limits.js";
import type { RunToolCallIds } from "../tool-call-ids.js";

export interface RunScope {
  readonly id: string;
  readonly controller: AbortController;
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
  provider?: ModelProvider;
  /** Charges a package's model call to this run (plan 225 Task 5); set once the round context is built. */
  packageUsage?: PackageCallSeam["recordUsage"];
  /** Plan 243 Task 2: the run's tool-call id set; provider calls are given ids unique against it. */
  toolCallIds?: RunToolCallIds;
  /** Names-only grant for this run; undefined means the full registered set. */
  toolNames?: readonly string[];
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

export function createRunScope(input: {
  readonly id: string;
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
