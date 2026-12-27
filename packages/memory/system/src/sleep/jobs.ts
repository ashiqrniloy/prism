/**
 * Sleep's jobs registry (plan 221 Task 2, design §5.7): one interface every job implements, so later jobs (duplicates
 * and conflicts, semanticization, procedures, triggers, skills) plug in beside `forget` without touching the runner.
 *
 * A job reads only what changed since its cursor (`select`), then does its work within the run's budget (`run`). The
 * runner advances the job's cursor only after `run` reports its work complete, so a stopped or failed job is re-read
 * by the next sleep.
 */
import type { HostUi, JsonObject } from "@arnilo/prism";

/**
 * The jobs Sleep knows, in the order a run takes them: `forget` first, so `conflicts` spends no call on a note about to
 * be archived; `semanticize` after `conflicts`, so the notes it compares against are already merged; then the
 * non-declarative jobs of plan 221 Task 5: `procedures` (repeated successful episodes), `triggers` (recurring
 * failures, no model call) and `skills`, so it reads the procedures as this run left them; and `pack` last (plan 223.1
 * Task 5), because a note another job writes is stored plain again.
 */
export const SLEEP_JOBS = ["forget", "conflicts", "semanticize", "procedures", "triggers", "skills", "pack"] as const;
export type SleepJobName = (typeof SLEEP_JOBS)[number];

/** Where one job's cursor stands for one scope: the store's change sequence and scope clock when it last ran. */
export interface SleepCursorPosition {
  /** The store's `changes` counter; absent when the store keeps none (every sleep then reads the whole scope). */
  readonly changes?: number;
  /** The scope clock (`sessions`); the forgetting rule ages notes by it, so a new session is a change for `forget`. */
  readonly sessions?: number;
  /**
   * Wall time (ms) the job's last read started. A job that reads notes one by one (`conflicts`, `semanticize`) takes a
   * note as changed when it was written or rewritten after this time.
   */
  readonly at?: number;
}

/** One scope a sleep acts on: a configured long-term memory level. */
export interface SleepScope {
  readonly tenantId: string;
  readonly resourceId: string;
  /** Index into the long-term memory's ordered scopes. */
  readonly index: number;
}

/** What one job did for one scope. `calls` are model calls; `detail` is the job's own counts. */
export interface SleepJobRun {
  readonly read: number;
  readonly written: number;
  readonly rejected: number;
  readonly calls: number;
  readonly usage?: SleepUsage;
  /**
   * False when the job stopped early (budget, abort): its cursor stays where it was. When true the cursor moves to the
   * position `select` read before the run, so the job's own writes are re-read once by the next sleep, which then
   * writes nothing and goes quiet.
   */
  readonly complete: boolean;
  /**
   * When `complete` is false: the position the job got to, kept in place of the old one so the next sleep does not
   * repeat the work already done (plan 221 Task 4: a cluster already judged is not asked again). Absent: the cursor
   * stays where it was.
   */
  readonly resume?: SleepCursorPosition;
  readonly detail?: JsonObject;
}

export interface SleepUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * The run's shared budget. Outside a run no kernel limit or ledger applies to a model call (plan 221 Task 1), so Sleep
 * counts its own calls and usage and stops itself at `maxModelCalls` or `maxMillis`.
 */
export interface SleepBudget {
  /** This run's own id, sent with every model call: some providers refuse a call without session correlation. */
  readonly sessionId: string;
  readonly maxModelCalls: number;
  readonly deadline: number;
  readonly signal?: AbortSignal;
  /**
   * The person this run may ask (plan 221 Task 5: the `skills` job's confirm): set when `memory:sleep` runs from a
   * session, or when the host passes one to `sleep()`. Absent for an unattended run, which asks nobody.
   */
  readonly ui?: HostUi;
  /** Model calls left; a model job checks it before each call. */
  remainingCalls(): number;
  /** True once the clock passed the deadline. */
  expired(): boolean;
  /** Record one model call and its usage. */
  charge(usage?: SleepUsage): void;
}

export interface SleepJob<I = unknown> {
  readonly name: SleepJobName;
  /** True when the job calls a model: the runner skips it once no call is left. */
  readonly usesModel: boolean;
  /**
   * The items changed since `cursor` in `scope`, and the position read now. No items means nothing to do: the job
   * makes no model call and writes nothing.
   */
  select(
    cursor: SleepCursorPosition | undefined,
    scope: SleepScope,
    signal?: AbortSignal,
  ): Promise<{ readonly items: readonly I[]; readonly position: SleepCursorPosition }>;
  run(items: readonly I[], budget: SleepBudget, scope: SleepScope): Promise<SleepJobRun>;
}

export function createSleepBudget(input: {
  readonly maxModelCalls: number;
  readonly maxMillis: number;
  readonly now: () => number;
  readonly signal?: AbortSignal;
  readonly ui?: HostUi;
}): SleepBudget & { readonly calls: () => number; readonly usage: () => SleepUsage } {
  const deadline = input.now() + input.maxMillis;
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  return {
    sessionId: `memory.sleep:${crypto.randomUUID()}`,
    maxModelCalls: input.maxModelCalls,
    deadline,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.ui === undefined ? {} : { ui: input.ui }),
    remainingCalls: () => Math.max(0, input.maxModelCalls - calls),
    expired: () => input.now() >= deadline,
    charge(usage) {
      calls += 1;
      inputTokens += usage?.inputTokens ?? 0;
      outputTokens += usage?.outputTokens ?? 0;
    },
    calls: () => calls,
    usage: () => ({ inputTokens, outputTokens }),
  };
}
