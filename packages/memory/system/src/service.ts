/**
 * The `memory.system` service (design §6): one entry point other packages and hosts reach the memory system through.
 * `status()`, `setScope()` (plan 218 Task 1), `endEpisode()` and `rehearse()` (plan 219 Task 2) answer now; `sleep`
 * (plan 221) is declared and rejects with `not_available_yet` until its plan lands.
 */
import type { SessionContext } from "@arnilo/prism";
import { type MemorySystemComponents, MemorySystemError } from "./components.js";
import type { SessionTiers } from "./session/setup.js";
import type { RehearsalReport } from "./session/types.js";

export const MEMORY_SYSTEM_SERVICE = "memory.system";

export interface MemorySystemStatus {
  /** Which components this instance runs. */
  readonly components: MemorySystemComponents;
}

/** A stored episode scope: its hash and size (the text stays in session state). */
export interface MemorySystemScopeResult {
  readonly hash: string;
  readonly bytes: number;
}

export interface MemorySystemService {
  status(): MemorySystemStatus;
  /**
   * Sets the session's episode scope: what the current body of work must achieve, read by Rehearsal only.
   * Rejects with `scope_too_large` (naming `scope.maxBytes`; never truncated), `scope_empty`, or `component_off` when the
   * session tiers are off.
   */
  setScope(session: SessionContext, text: string): Promise<MemorySystemScopeResult>;
  /**
   * Ends the session's current episode: one Rehearsal pass judged against the project (when `rehearsal` is on), then
   * `memory.session.episode.ended` is recorded and the next scope starts the next episode. Answers the pass's report,
   * or `undefined` with Rehearsal off. Rejects with `component_off` when the session tiers are off.
   */
  endEpisode(session: SessionContext): Promise<RehearsalReport | undefined>;
  /** One Rehearsal pass now. Rejects with `component_off` unless `stm`, `rehearsal` and `ltm` are on. */
  rehearse(session: SessionContext): Promise<RehearsalReport>;
  /** Runs an offline consolidation pass. Plan 221. */
  sleep(...args: readonly unknown[]): Promise<never>;
}

const notYet = (method: string, plan: number) => async (): Promise<never> => {
  throw new MemorySystemError("not_available_yet", `memory.system ${method} arrives with plan ${plan}`);
};

/** `tiers` answers once the session tiers' setup has run; it is absent while `stm` is off. */
export function createMemorySystemService(
  components: MemorySystemComponents,
  tiers: () => SessionTiers | undefined = () => undefined,
): MemorySystemService {
  const status: MemorySystemStatus = Object.freeze({ components: Object.freeze({ ...components }) });
  return Object.freeze({
    status: () => status,
    async setScope(session: SessionContext, text: string): Promise<MemorySystemScopeResult> {
      const current = tiers();
      if (!current) throw new MemorySystemError("component_off", "memory.system setScope needs the stm component");
      if (typeof text !== "string") throw new TypeError("memory.system setScope takes the scope as text");
      const result = await current.setScope(session, text);
      if (!result.ok) throw new MemorySystemError(result.reason, result.text);
      return { hash: result.scope.hash, bytes: result.scope.bytes };
    },
    async endEpisode(session: SessionContext): Promise<RehearsalReport | undefined> {
      const current = tiers();
      if (!current) throw new MemorySystemError("component_off", "memory.system endEpisode needs the stm component");
      return current.endEpisode(session);
    },
    async rehearse(session: SessionContext): Promise<RehearsalReport> {
      const current = tiers();
      if (!current?.rehearse) throw new MemorySystemError("component_off", "memory.system rehearse needs the rehearsal component");
      return current.rehearse(session);
    },
    sleep: notYet("sleep", 221),
  });
}
