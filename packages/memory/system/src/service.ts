/**
 * The `memory.system` service (design §6): one entry point other packages and hosts reach the memory system through.
 * `status()`, `setScope()` (plan 218 Task 1), `endEpisode()` and `rehearse()` (plan 219 Task 2), and `sleep()` (plan 221
 * Task 2).
 */
import type { SessionContext } from "@arnilo/prism";
import { type MemorySystemComponents, MemorySystemError } from "./components.js";
import type { SessionTiers } from "./session/setup.js";
import type {
  MemorySessionLinkOptions,
  MemorySessionLinkResult,
  MemorySessionObserveOptions,
  MemorySessionObserveResult,
  MemorySessionRecallOptions,
  MemorySessionRecallResult,
  MemorySessionRecordOptions,
  MemorySessionRecordResult,
} from "./session/sources.js";
import type { RehearsalReport } from "./session/types.js";
import type { SleepOptions, SleepReport } from "./sleep/index.js";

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
  /**
   * One offline Sleep pass (plan 221 Task 2), the same run as `memory:sleep`: it emits `memory.sleep.completed` and
   * answers the report. Rejects with `component_off` unless `ltm` and `sleep` are on, and with `sleep_in_progress`
   * when another run holds every requested scope. It needs no session.
   */
  sleep(options?: SleepOptions): Promise<SleepReport>;
  /**
   * Links (or, with `active: false`, unlinks) another session, so `observe` records its entries into this session's STM
   * under its label (plan 260.2). Needs the host's `memory.system.sessionReader` service. Rejects with
   * `MemorySessionLinkError` (`session_memory_off`, `reader_missing`, `source_unreachable`, `invalid_input`,
   * `too_many_links`), or `component_off` while `stm` is off.
   */
  link?(session: SessionContext, options: MemorySessionLinkOptions): Promise<MemorySessionLinkResult>;
  /**
   * One pass now: the session's own branch, then every active linked session. Without `wait` it runs in the
   * background. A linked session's failure is in its report, never thrown. Rejects with `MemorySessionLinkError`
   * (`session_memory_off`), or `component_off` while `stm` is off.
   */
  observe?(session: SessionContext, options?: MemorySessionObserveOptions): Promise<MemorySessionObserveResult>;
  /**
   * Records a host event (a gate result, a CI failure) into the session's STM (plan 260.2): the next observe or turn
   * pass runs it through the STM worker under its label. Answers `{ recorded: false, reason }` for a key the session
   * already holds (`duplicate`) or a full backlog (`backlog_full`). Rejects with `MemorySessionLinkError`
   * (`session_memory_off`, `invalid_input`), or `component_off` while `stm` is off.
   */
  record?(session: SessionContext, options: MemorySessionRecordOptions): Promise<MemorySessionRecordResult>;
  /**
   * The session tier of `memory.recall`, run by the host (plan 260.2): the same text the tool answers in that session,
   * each requested id's record, and an entry page's next offset. Originals of records from linked sessions are read
   * through the host's reader. Read-only. Unknown ids are `found: false`. Rejects with `MemorySessionLinkError`
   * (`session_memory_off`, `invalid_input`), or `component_off` while `stm` is off.
   */
  recall?(session: SessionContext, options: MemorySessionRecallOptions): Promise<MemorySessionRecallResult>;
}

/**
 * `tiers` answers once the session tiers' setup has run; it is absent while `stm` is off. `sleep` answers once long-term
 * memory set up with the `sleep` component on.
 */
export function createMemorySystemService(
  components: MemorySystemComponents,
  tiers: () => SessionTiers | undefined = () => undefined,
  sleep: () => ((options?: SleepOptions) => Promise<SleepReport>) | undefined = () => undefined,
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
    async sleep(options?: SleepOptions): Promise<SleepReport> {
      const run = sleep();
      if (!run) throw new MemorySystemError("component_off", "memory.system sleep needs the ltm and sleep components");
      return run(options);
    },
    async link(session: SessionContext, options: MemorySessionLinkOptions): Promise<MemorySessionLinkResult> {
      const current = tiers();
      if (!current) throw new MemorySystemError("component_off", "memory.system link needs the stm component");
      return current.link(session, options);
    },
    async observe(session: SessionContext, options?: MemorySessionObserveOptions): Promise<MemorySessionObserveResult> {
      const current = tiers();
      if (!current) throw new MemorySystemError("component_off", "memory.system observe needs the stm component");
      return current.observe(session, options);
    },
    async record(session: SessionContext, options: MemorySessionRecordOptions): Promise<MemorySessionRecordResult> {
      const current = tiers();
      if (!current) throw new MemorySystemError("component_off", "memory.system record needs the stm component");
      return current.record(session, options);
    },
    async recall(session: SessionContext, options: MemorySessionRecallOptions): Promise<MemorySessionRecallResult> {
      const current = tiers();
      if (!current) throw new MemorySystemError("component_off", "memory.system recall needs the stm component");
      return current.hostRecall(session, options);
    },
  });
}
