/** session (0.2.5 plan 025 Task 1 split). Moved verbatim from agent-session.ts; public surface unchanged behind the barrel. */

import { narrowScope } from "../agent/sessions.js";
import { ActiveDurableRun } from "../agent-approval.js";
import type { StoredAgentRunState } from "../agent-run-state.js";
import { runStateBounds } from "../agent-run-state.js";
import type {
  Agent,
  AgentEvent,
  AgentRunState,
  AgentRunStatus,
  CompactionOptions,
  CompactionReason,
  CompactionResult,
  ContextMeter,
  Decision,
  ErrorInfo,
  Message,
  ModelConfig,
  ModelProvider,
  ModelSpec,
  OwnershipScope,
  PendingDecision,
  ProviderRequest,
  ResolvedRunOptions,
  ResolvedSessionLimits,
  RunOptions,
  RunResult,
  Session,
  SessionEntry,
  SessionForkOptions,
  SessionLimitsEntryData,
  SessionLimitsStatus,
  SessionLinks,
  SessionOptions,
  SessionSeedEntry,
  SessionStore,
  Skill,
  SteerOptions,
  SubscribeOptions,
  ToolDefinition,
  Usage,
} from "../contracts.js";
import {
  assertSessionLinks,
  DEFAULT_SNAPSHOT_CACHE_TTL_MS,
  MAX_SESSION_LINK_DEPTH,
  SESSION_LINKS_DATA_KEY,
  SessionClosedError,
  SessionLimitsUnreadableError,
  SessionNotFoundError,
} from "../contracts.js";
import { createHookBus, type HookBus } from "../hooks/index.js";
import type { AgentInput } from "../input.js";
import { type PricedUsage, requoteUsage } from "../models/cost-catalog.js";
import { resolveRunOptions } from "../models/ref.js";
import { type Capability } from "../packages/capabilities.js";
import { errorToErrorInfo, redactProviderRequest, type SecretRedactor } from "../redaction.js";
import {
  ceilingsOf,
  hasConfiguredSessionLimits,
  type RunLimitTracker,
  resolveSessionLimits,
  restoreSessionLimitsFromEntries,
  SessionLimitTracker,
} from "../run-limits.js";
import { type DurableRunStateOptions } from "../run-state-cell.js";
import { type BackgroundTracker, createBackgroundTracker } from "../session/background.js";
import { type ExternalStateHandle } from "../session/external-state.js";
import { type PackageStateData, SessionStateStore } from "../session/state.js";
import type { SessionContext } from "../session-context.js";
import type { SessionContextSnapshot } from "../session-stores.js";
import { createSessionEntry, entriesInScope, OWNERSHIP_SCOPE_KEYS, sessionLinksOf, snapshotTail } from "../session-stores.js";
import { createLoadedSkillSet } from "../skill-disclosure.js";
import type { LoadedSkillBodiesEntry } from "../skill-load.js";
import { validateLoadedSkillBodies } from "../skill-load.js";
import { resolveAllActiveSkills } from "../skills.js";
import { createSlotDefaults, createSlotRegistry, type SlotRegistry } from "../slots/index.js";
import { pendingSuspensionOf, type SuspendedRunEntryData } from "../suspended-run.js";
import { createTraceId } from "../trace-id.js";
import { assertRunOptionsShape } from "./config-shape.js";
import { tryAgentRuntime } from "./create-agent.js";
import { EventSubscriber } from "./event-subscriber.js";
import { type RequestPartSizes, randomId } from "./helpers.js";
import { type HistoryRepairState } from "./history-repair.js";
import { agentSkillSource, agentToolList } from "./runtime-registry.js";
import * as append from "./session/append.js";
import { executeRun } from "./session/assemble.js";
import * as compaction from "./session/compaction-runner.js";
import * as events from "./session/events.js";
import * as forks from "./session/fork.js";
import * as lifecycle from "./session/lifecycle.js";
import * as resume from "./session/resume.js";
import { liveRun, type RunScope } from "./session/run-scope.js";
import { asSessionHost } from "./session/types.js";
import * as views from "./session/views.js";
import { viewSessions } from "./session/views.js";

/** `tailSegments` between runs. */
const NO_TAIL_SEGMENTS: ReadonlyMap<string, Message> = new Map();

/**
 * The kernel session. Internal (never exported from a barrel): its members are not `private` because the
 * `session/*` modules (append, compaction, events, fork, lifecycle, resume, views) read them (plan 255 Task 12).
 */
export class RuntimeAgentSession implements Session {
  readonly id: string;
  readonly agent: Agent;
  /** Plan 177 Task 4: the agent's scope narrowed by `SessionOptions.ownership`; every run narrows it further. */
  readonly scope: OwnershipScope | undefined;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly store: SessionStore;
  readonly subscribers = new Set<EventSubscriber>();
  /** Plan 106 R2: `session_start` is dispatched at the first run start, once per runtime session. */
  currentLeafId?: string;
  history: Message[] = [];
  /** Plan 255 Task 12: the run holding this session, created at its claim and dropped whole at its end. */
  runScope?: RunScope;
  /** Plan 255 Task 6: see `SessionHost.runReservation`. */
  runReservation?: string;
  /** A resumed run's `decision.resolved`, announced once the run scope exists so it gets its sequence and ledger row. */
  pendingRunAnnouncement?: { readonly runId: string; readonly event: AgentEvent };
  readonly steerListeners = new Set<() => void>();
  /** See `SessionHost.durable`: the last run's durable state, kept after a suspension. */
  durable?: ActiveDurableRun;
  /** Plan 091 T2: the latest provider turn's input tokens and whether the provider reported them; read by `contextMeter()`. */
  inputMeter?: { readonly tokens: number; readonly source: "reported" | "estimated" };
  /** See `SessionHost.requestOverheadTokens`: recorded per main turn, read by the compaction vote. */
  requestOverheadTokens?: () => number;
  overCap?: { readonly tokens: number; readonly cap: number };
  lastCompactionId?: string;
  readonly requestPartSizes: RequestPartSizes = new Map();
  readonly loadedSkills = createLoadedSkillSet();
  /** Plan 018 Task 6 (closeout `checkpoint-bodies`): persisted exact instructions, registry-independent. */
  restoredSkillBodies: readonly LoadedSkillBodiesEntry[] = [];

  /** The live run's prompt tail (empty between runs); read by the prefix-stability conformance helper. */
  get tailSegments(): ReadonlyMap<string, Message> {
    return this.runScope?.tailSegments ?? NO_TAIL_SEGMENTS;
  }

  /** Plan 015 Task 4: re-add persisted loaded-skill names (names only; bodies re-resolve on demand). */
  restoreLoadedSkills(names: readonly string[], runId?: string): void {
    for (const name of names) this.loadedSkills.add(name, runId);
  }

  /** Plan 137 Task 3: loaded skill names currently active in this session. */
  getLoadedSkillNames(): readonly string[] {
    return this.loadedSkills.list();
  }

  /** Plan 018 Task 6: restore persisted loaded-skill bodies (already validated fail-closed at load). */
  restoreLoadedSkillBodies(bodies: readonly LoadedSkillBodiesEntry[], runId?: string): void {
    const { stateBytes, skillBodyBytes } = runStateBounds(ceilingsOf(this.agent));
    validateLoadedSkillBodies(bodies, { bodyBytes: skillBodyBytes, totalBytes: stateBytes });
    this.restoredSkillBodies = bodies;
    for (const entry of bodies) this.loadedSkills.add(entry.name, runId);
  }

  ledgerChain: Promise<void> = Promise.resolve();
  ledgerFailure: unknown;
  snapshotGeneration = 0;
  /** The branch repair kept across runs (plan 255 Task 11); dropped by checkout, a tip conflict and compaction. */
  historyRepair?: HistoryRepairState;
  snapshotCache?: {
    readonly leafId?: string;
    readonly generation: number;
    readonly expiresAt: number;
    readonly value: SessionContextSnapshot;
  };
  readonly snapshotCacheTtlMs: number;
  /**
   * Plan 103 T4: identity-keyed meter cache. Holds only the last public meter value
   * plus the identity of everything the cold read consumed (`snapshotGeneration`,
   * leaf, active meter/limits, and the history array reference + length, which catches
   * in-place `history.push` during a run) — never history content, never an estimator.
   */
  meterCache?: {
    readonly leafId?: string;
    readonly generation: number;
    readonly meter?: { readonly tokens: number; readonly source: "reported" | "estimated" };
    readonly limits?: RunLimitTracker;
    readonly history: readonly Message[];
    readonly historyLength: number;
    readonly value: ContextMeter;
  };

  /** Host hook bus (roadmap §2.4); per-agent, shared across this agent's sessions. `reload()` swaps it. */
  hookBusInstance: HookBus;
  /** The same bus, bound so each handler's `context.session` is a view for its registering owner. */
  boundHooks: HookBus;
  /** Per-owner session views, built once so hook dispatch allocates none. */
  readonly sessionViews = new Map<string, SessionContext>();
  /** Declared capabilities per package. An owner absent from it (`host`, `kernel`) is unrestricted. */
  readonly packageCapabilities: ReadonlyMap<string, ReadonlySet<Capability>>;
  /** Tasks started through `SessionContext.background`: reported as events, settled by `close()`. */
  readonly background: BackgroundTracker;
  /** Package state (`package_state` entries on this branch). Bound to every view this session hands out. */
  readonly stateStore = new SessionStateStore({
    append: (data) => this.appendPackageState(data),
    ready: () => this.ready(),
    redact: (value) => this.redactBetweenRuns(value),
    maxValueBytes: () => ceilingsOf(this.agent).stateValueBytes,
    maxLogEntries: () => ceilingsOf(this.agent).stateLogEntries,
  });
  readyPromise?: Promise<void>;
  closing?: Promise<void>;
  /**
   * Plan 255 Task 4: the promise of each run started on this handle, from `runInternal` until it settles. `close()`
   * aborts and awaits them (bounded); a set, so a second, refused `run()` racing the first never hides the live one.
   */
  readonly liveRuns = new Set<Promise<RunResult>>();
  /** Serializes appends, so a state `set` racing a run's own append cannot orphan either entry. */
  appendTail: Promise<unknown> = Promise.resolve();
  /**
   * Set by `checkout(leafId)`: the next append is a deliberate branch, so it is not tip-checked
   * (plan 230 Task 2). Cleared by the first append that lands.
   */
  branchPending = false;
  /**
   * Another writer moved the tip (plan 230 Task 2). The run that hit the conflict writes nothing more;
   * once it is over, the session moves to the store's current leaf so the next run reads the real tip.
   */
  tipConflict?: { readonly error: unknown; readonly leafId?: string; readonly run?: RunScope };
  /** Slot registry (roadmap §2.5); direct assignments come from `AgentConfig.slots`. `reload()` swaps it. */
  slotRegistry: SlotRegistry;
  /** Pending suspended run entry found on session resume (plan 149 Task 2 / Task 4). */
  pendingSuspendedRun?: SuspendedRunEntryData;
  /** Plan 241 Task 9: a resume on this handle is claiming its suspension. */
  resumeClaiming = false;
  readonly resolvedSessionLimits: Readonly<ResolvedSessionLimits>;
  readonly sessionLimitsTracker: SessionLimitTracker;
  sessionLimitsError?: SessionLimitsUnreadableError;

  /**
   * `SessionOptions.parent` and `actor`: written once when a new session opens, read back from the branch when it
   * resumes (plan 232 Task 2), so `depth` and `parentSessionId` hold for a resumed child too.
   */
  links: SessionLinks | undefined;
  /** Entries a child opened by `PackageAPI.sessions.open` starts with; appended once, after the links entry. */
  readonly seed: readonly SessionSeedEntry[] | undefined;
  /** Children `PackageAPI.sessions.open` opened under this session and that are still open; closed with it. */
  readonly children = new Set<RuntimeAgentSession>();

  constructor(config: SessionOptions & RuntimeSessionInternals & { readonly agent: Agent; readonly store: SessionStore }) {
    this.id = config.id ?? randomId("session");
    this.agent = config.agent;
    this.background = createBackgroundTracker({
      sessionId: this.id,
      emit: (event) => this.emitBetweenRuns(event),
      errorInfo: (error) => this.redactBetweenRuns(errorToErrorInfo(error)),
    });
    const runtime = tryAgentRuntime(config.agent);
    this.hookBusInstance = runtime?.hooks ?? createHookBus();
    this.packageCapabilities = runtime?.packages.capabilities ?? new Map();
    // `hook.error`/`ctx.emit` events raised by a hook dispatched here route back to this session only.
    this.boundHooks = this.bindHooks(this.hookBusInstance);
    this.slotRegistry = runtime?.slots ?? createSlotRegistry(createSlotDefaults());
    this.metadata = config.metadata;
    this.scope = freezeOwnership(config.ownership);
    this.links = sessionLinksOption(config);
    this.seed = config.seed;
    this.store = config.store;
    this.currentLeafId = config.leafId;
    this.snapshotCacheTtlMs = resolveSnapshotCacheTtlMs(config.snapshotCacheTtlMs, ceilingsOf(config.agent).snapshotCacheTtlMs);
    this.resolvedSessionLimits = resolveSessionLimits(config.agent.config.sessionLimits, config.limits);
    this.sessionLimitsTracker = new SessionLimitTracker(this.resolvedSessionLimits);
    const usageEstimation = config.agent.config.usageEstimation;
    if (usageEstimation !== undefined && usageEstimation !== "fallback" && usageEstimation !== "off" && usageEstimation !== "strict") {
      throw new TypeError('usageEstimation must be "fallback", "off", or "strict"');
    }
  }

  get leafId(): string | undefined {
    return this.currentLeafId;
  }

  /** Parent links between this session and its root (0 for a root). Links written before `depth` existed read as 1. */
  get depth(): number {
    return this.links?.depth ?? (this.links?.sessionId !== undefined ? 1 : 0);
  }

  get parentSessionId(): string | undefined {
    return this.links?.sessionId;
  }

  /** Agent-internal: whether a run holds this session, so `agent.reload()` can refuse to swap mid-run. */
  hasActiveRun(): boolean {
    return liveRun(this) !== undefined || this.runReservation !== undefined;
  }

  /** Host hook bus for this agent (roadmap §2.4). Re-binds after `agent.reload()` swaps the bus. */
  hooks(): HookBus {
    const bus = tryAgentRuntime(this.agent)?.hooks;
    if (bus && bus !== this.hookBusInstance) {
      this.hookBusInstance = bus;
      this.boundHooks = this.bindHooks(bus);
    }
    return this.boundHooks;
  }

  private bindHooks(bus: HookBus): HookBus {
    return bus.bound(
      (owner) => this.sessionContextFor(owner),
      (event) => this.emit(event),
      (runId) => {
        // A settling run still bounds its hooks; a dispatch left over from an earlier run is not cut by this one.
        const run = this.runScope;
        return run?.id === runId ? { signal: run.controller.signal, maxHookTimeMs: run.limits.limits.maxHookTimeMs } : undefined;
      },
    );
  }

  /** This session as `owner` sees it. A package without `"background"` gets `capability_missing` from `background(...)`. */
  sessionContextFor(owner: string): SessionContext {
    return views.sessionContextFor(this, owner);
  }

  /**
   * Reads this session's branch once, so package state is available and `session.opened` can fire. Awaited
   * at run start (which covers resume), in `agent.commands.run`, by `set`, and by `close()`. A session no
   * package or hook cares about reads nothing, so existing sessions cost no extra store read.
   */
  ready(): Promise<void> {
    this.readyPromise ??= this.openSession().catch((error: unknown) => {
      this.readyPromise = undefined;
      throw error;
    });
    return this.readyPromise;
  }

  /**
   * Called eagerly when `agent.session()` opens a new session.
   * Zero store read; marks ready, hydrates empty state, and fires eager `session.opened`.
   */
  async openNewSession(): Promise<void> {
    this.readyPromise = Promise.resolve();
    this.stateStore.hydrate([]);
    // The one metadata write: links are the session's first entry, so `fork` copies them and stores can index them.
    if (this.links) {
      await this.appendEntry({
        id: randomId("entry"),
        sessionId: this.id,
        timestamp: new Date().toISOString(),
        kind: "metadata",
        data: { [SESSION_LINKS_DATA_KEY]: this.links },
      });
    }
    // Plan 232 Task 2: a child's seed, after the links entry, stamped and chained like any other append.
    for (const seed of this.seed ?? []) {
      const fields =
        seed.kind === "message" ? { kind: "message" as const, message: seed.message } : { kind: "summary" as const, summary: seed.summary };
      await this.appendEntry(this.redactBetweenRuns(createSessionEntry({ sessionId: this.id, parentId: this.currentLeafId, ...fields })));
    }
    this.emitOpened(false);
  }

  /**
   * Called eagerly when `agent.session({ id, create: true })` resumes an existing session.
   * Hydrates package state from branch, finds pending suspended run, and fires eager `session.opened`.
   */
  async openResumedSession(snapshot: SessionContextSnapshot): Promise<void> {
    this.readyPromise = Promise.resolve();
    this.currentLeafId = this.currentLeafId ?? snapshot.leafId;
    // The open read is the first run's snapshot too (plan 230 Task 3): no second branch read.
    if (snapshot.leafId === this.currentLeafId) {
      this.snapshotCache = {
        leafId: this.currentLeafId,
        generation: this.snapshotGeneration,
        expiresAt: performance.now() + this.snapshotCacheTtlMs,
        value: snapshot,
      };
    }
    this.hydrateState(snapshot);
    this.hydrateSessionLimits(snapshot.entries);
    // The branch's links, not the open's options: `parent` and `actor` are ignored for a session that exists.
    this.links = sessionLinksOf(snapshot.entries);
    this.pendingSuspendedRun = pendingSuspensionOf(snapshot.entries, runStateBounds(ceilingsOf(this.agent)));
    this.emitOpened(true);
  }

  /** Package state from a snapshot: a tail snapshot's checkpoint, then the entries after its compaction. */
  hydrateState(snapshot: SessionContextSnapshot): void {
    const source = snapshotTail(snapshot);
    this.stateStore.hydrate(source.entries, source.packageState);
  }

  /** Whether anything needs the branch read: package state, or a `session.opened` hook. */
  needsOpening(): boolean {
    return tryAgentRuntime(this.agent)?.packages.usesSessionState === true || this.hooks().has("session.opened");
  }

  async openSession(): Promise<void> {
    if (!this.needsOpening()) return;
    const snapshot = await this.snapshot();
    this.hydrateState(snapshot);
    this.hydrateSessionLimits(snapshot.entries);
    this.pendingSuspendedRun = pendingSuspensionOf(snapshot.entries, runStateBounds(ceilingsOf(this.agent)));
    this.emitOpened(snapshot.entries.length > 0);
  }

  hydrateSessionLimits(entries: readonly SessionEntry[]): void {
    this.sessionLimitsError = undefined;
    try {
      const restored = restoreSessionLimitsFromEntries(entries);
      this.sessionLimitsTracker.restore(restored);
    } catch (error) {
      if (error instanceof SessionLimitsUnreadableError) this.sessionLimitsError = error;
      else throw error;
    }
  }

  async limits(): Promise<SessionLimitsStatus> {
    await this.ready();
    if (this.sessionLimitsError) throw this.sessionLimitsError;
    const status = this.sessionLimitsTracker.status();
    const toolBudgets = liveRun(this)?.limits.toolBudgetUsage ?? [];
    return toolBudgets.length > 0 ? Object.freeze({ ...status, toolBudgets }) : status;
  }

  hasSessionLimits(): boolean {
    return hasConfiguredSessionLimits(this.resolvedSessionLimits);
  }

  sessionLimitsSnapshot(): SessionLimitsEntryData | undefined {
    return this.hasSessionLimits() ? this.sessionLimitsTracker.toEntryData() : undefined;
  }

  checkSessionLimitsForStart(): void {
    if (this.sessionLimitsError) throw this.sessionLimitsError;
    this.sessionLimitsTracker.checkBeforeRun();
  }

  recordSessionRunCompleted(): void {
    this.sessionLimitsTracker.recordRunCompleted();
  }

  appendSessionLimits(runId?: string): Promise<void> {
    return append.appendSessionLimits(this, runId);
  }

  async recordSessionUsage(model: ModelConfig, priced: PricedUsage | undefined): Promise<void> {
    const effective = priced && (await requoteUsage(this.agent.config.costCatalog, model, priced)).usage;
    let breachError: unknown;
    try {
      this.sessionLimitsTracker.recordUsage(effective);
    } catch (error) {
      breachError = error;
    }
    if (this.hasSessionLimits()) {
      await this.appendSessionLimits();
    }
    if (breachError !== undefined) throw breachError;
  }

  /** Re-reads package state for a new leaf. `session.opened` already fired for this session. */
  async rehydrateState(): Promise<void> {
    // An opened session is always ready, so only a package that holds session state pays the branch read.
    if (this.stateStore.isReady && tryAgentRuntime(this.agent)?.packages.usesSessionState === true)
      this.hydrateState(await this.snapshot());
  }

  appendPackageState(data: PackageStateData): Promise<void> {
    return append.appendPackageState(this, data);
  }

  /** `run.state(key)` for the loop `vendor` (roadmap §2.12.9 K5): an `external_state` log on this branch. */
  externalState(vendor: string, key: string): ExternalStateHandle {
    return append.externalState(this, vendor, key);
  }

  /** Slot registry for this agent (roadmap §2.5). Re-binds after `agent.reload()` swaps the registry. */
  slots(): SlotRegistry {
    const current = tryAgentRuntime(this.agent)?.slots;
    if (current) this.slotRegistry = current;
    return this.slotRegistry;
  }

  /**
   * Context-fill read (plan 091 T2): the latest provider turn's input tokens —
   * provider-reported when it reported, else a labeled estimate — plus the
   * per-request cap and cumulative run input budget, resolved exactly as
   * `provider_turn_finished.budgets` resolves them. Before any provider turn in
   * this session it estimates stored history, so a non-reporting model still
   * shows a working meter instead of zero. Never billing; estimates are labeled.
   *
   * Plan 103 T4: reads are cached until the history generation, leaf, history
   * length, or active-run identity changes, so a per-frame poll pays one estimate
   * per mutation instead of one per read. The cached value is frozen and is
   * identical (`===`) to the previous read while nothing changed.
   */
  contextMeter(): ContextMeter {
    return lifecycle.contextMeter(this);
  }

  /**
   * Live events for this session. A run-scoped subscriber (the default) is closed when the run ends,
   * suspends, or is denied; `SubscribeOptions.acrossRuns: true` keeps one subscriber open across runs
   * of the same session until the host closes it, the session tears it down, or its bounded queue
   * overflows under the default policy. Subscribe before `run()`; the consumer loop and `run()` must
   * run concurrently, since events are only emitted during a live run.
   */
  subscribe(options: SubscribeOptions = {}): AsyncIterable<AgentEvent> {
    if (this.closing) {
      // Plan 255 Task 4: a closing or closed handle emits nothing more, so its subscriber is done and never kept.
      const done = new EventSubscriber(this.id, options, () => undefined);
      done.close();
      return done;
    }
    return this.createSubscriber(options);
  }

  /** Plan 255 Task 4: work that would outlive `close()` is refused from the moment it starts. */
  assertOpen(): void {
    if (this.closing) throw new SessionClosedError();
  }

  createSubscriber(options: SubscribeOptions): EventSubscriber {
    const subscriber = new EventSubscriber(this.id, options, () => this.subscribers.delete(subscriber));
    this.subscribers.add(subscriber);
    return subscriber;
  }

  async run(input: AgentInput, options: RunOptions = {}): Promise<RunResult> {
    this.assertOpen();
    assertRunOptionsShape(options);
    return this.runInternal(input, resolveRunOptions(options), randomId("run"));
  }

  steer(input: AgentInput, options: SteerOptions = {}): void {
    return events.steer(this, input, options);
  }

  /**
   * Kernel-internal resume core, shared by `session.resume` (the store-slot `suspended_run` entry is
   * the only durable anchor): re-enters the run loop for a suspended run's stored state. Announces the
   * settled batch with `decision.resolved` first, keyed by the tool call id the pending decision
   * named (never the arguments, which a decision may have modified).
   */
  continueSuspendedRun(
    state: StoredAgentRunState,
    runState: DurableRunStateOptions,
    ownership?: OwnershipScope,
    signal?: AbortSignal,
    decisions?: ReadonlyMap<string, Decision>,
    runOptions: ResolvedRunOptions = {},
    /** The suspension's pending decisions: the claimed state no longer carries them. */
    pending?: readonly PendingDecision[],
  ): Promise<RunResult> {
    return resume.continueSuspendedRun(this, state, runState, ownership, signal, decisions, runOptions, pending);
  }

  async *resume(decisions: readonly Decision[], options: RunOptions & SubscribeOptions = {}): AsyncGenerator<AgentEvent> {
    yield* resume.resume(this, decisions, options);
  }

  /**
   * Plan 231 Task 2: a run with no new input on a branch that stopped partway. The precondition reads the
   * branch tail after the scope check; the tip's unanswered calls are settled inside the run.
   */
  continue(options: RunOptions = {}): Promise<RunResult> {
    return resume.continueSession(this, options);
  }

  async *continueStream(options: RunOptions & SubscribeOptions = {}): AsyncGenerator<AgentEvent> {
    yield* resume.continueStream(this, options);
  }

  runInternal(
    input: AgentInput,
    options: ResolvedRunOptions,
    runId: string,
    resumed?: ActiveDurableRun,
    continued = false,
  ): Promise<RunResult> {
    // Plan 255 Task 4: no run starts on a closing handle; one that does is tracked until it settles. `executeRun`
    // checks again right before its claim, so a run that was awaiting its branch when `close()` began claims nothing.
    if (this.closing) return Promise.reject(new SessionClosedError());
    const run = this.startRun(input, options, runId, resumed, continued);
    this.liveRuns.add(run);
    const settle = () => {
      this.liveRuns.delete(run);
      if (this.pendingRunAnnouncement?.runId === runId) this.pendingRunAnnouncement = undefined;
    };
    run.then(settle, settle);
    return run;
  }

  async startRun(
    input: AgentInput,
    options: ResolvedRunOptions,
    runId: string,
    resumed?: ActiveDurableRun,
    continued = false,
  ): Promise<RunResult> {
    // A reload swaps the package runtime; a run that starts mid-swap would see half of each generation.
    if (tryAgentRuntime(this.agent)?.reloading) throw new Error("Agent is reloading; retry the run");
    // Only a session that needs its branch read waits: the rest start the run in the same tick, as before.
    if (this.needsOpening()) await this.ready();
    // Plan 177 Task 4: narrow before any event, then fail closed when the branch is outside the scope.
    const narrowed = narrowScope(this.scope, options.ownership, "Run");
    const scope = narrowed === this.scope ? this.scope : freezeOwnership(narrowed);
    if (scope && !entriesInScope((await this.snapshot()).entries, scope)) throw new SessionNotFoundError(this.id);
    this.assertRunStartable(options);
    return executeRun(asSessionHost(this), input, { ...options, ownership: scope }, runId, resumed, continued);
  }

  /** The run-start refusals `startRun` raises after its awaits; `prepareResume` raises them before its claim. */
  assertRunStartable(options: ResolvedRunOptions): void {
    if (tryAgentRuntime(this.agent)?.reloading) throw new Error("Agent is reloading; retry the run");
    if (options.chargeTo !== undefined) this.assertChargeTarget(options.chargeTo);
    if (options.skills !== undefined && options.skills !== false) this.assertRunSkills(options.skills.only);
    if (options.tools?.budgets !== undefined) this.assertRunBudgets(options.tools.budgets);
  }

  /** Whether `close()` has started. */
  isClosing(): boolean {
    return this.closing !== undefined;
  }

  /**
   * Session teardown (idempotent). Plan 255 Task 4: aborts a live run with `session_closed` and waits for it within
   * `limits.backgroundSettleMs`; from the first call, work on this handle throws `SessionClosedError`.
   */
  close(): Promise<void> {
    this.closing ??= this.closeSession();
    return this.closing;
  }

  /** Plan 255 Task 5: `await using` closes the handle at scope end. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /**
   * Aborts a live run (code `session_closed`) and waits for it within `limits.backgroundSettleMs`, settles
   * background tasks within the same bound and aborts the rest, closes children, then leaves the agent's open
   * sessions, tells hooks the session closed and closes every subscriber. A run that outlives its bound keeps the
   * handle registered until it settles, so `session.closed` may fire after `close()` resolved.
   */
  closeSession(): Promise<void> {
    return lifecycle.closeSession(this);
  }

  async *stream(input: AgentInput, options: RunOptions & SubscribeOptions = {}): AsyncGenerator<AgentEvent> {
    this.assertOpen();
    assertRunOptionsShape(options, true);
    yield* this.ownedStream(options, (runOptions) => this.run(input, runOptions));
  }

  /** `stream` and `continueStream`: subscribe first, start one run, and yield only that run's events. */
  async *ownedStream(
    options: RunOptions & SubscribeOptions,
    start: (runOptions: RunOptions) => Promise<RunResult>,
  ): AsyncGenerator<AgentEvent> {
    yield* lifecycle.ownedStream(this, options, start);
  }

  buildRunResult(input: {
    readonly runId: string;
    readonly traceId?: string;
    /** The persisted run status; the result carries the host-facing {@link RunResultStatus}. */
    readonly status: AgentRunStatus;
    readonly usage?: Usage;
    readonly limit?: import("../contracts.js").RunLimitBreach;
    readonly attribution?: import("../run-limits.js").BudgetExhaustionAttribution;
    readonly error?: ErrorInfo;
    readonly abortReason?: string;
    readonly stopReason?: import("../contracts.js").AgentFinishReason;
    readonly stopDetail?: string;
    readonly runState?: AgentRunState;
    readonly interruption?: import("../contracts.js").AgentRunInterruption;
    /** Succeeded runs only: parse and validate the final reply against this schema (plan 235 Task 2). */
    readonly structuredOutput?: import("../contracts.js").StructuredOutputOptions;
  }): RunResult {
    return lifecycle.buildRunResult(this, { ...input, traceId: input.traceId ?? this.runScope?.traceId ?? createTraceId() });
  }

  async compact(options: CompactionOptions = {}): Promise<CompactionResult> {
    this.assertOpen();
    if (this.hasActiveRun()) throw new Error("Agent session already has an active run");
    // Same agent/run merge the auto trigger uses, so agent-level sizing and secrets apply here too.
    const merged = { ...(this.agent.config.compaction || {}), ...options };
    const result = await this.compactBranch(merged, undefined, merged.signal, "manual", this.agent.config.model);
    // Plan 091 T2: history changed, so a pre-compaction meter reading would overstate the context.
    this.inputMeter = undefined;
    return result;
  }

  abort(reason?: unknown): void {
    liveRun(this)?.controller.abort(reason);
  }

  entries(): Promise<readonly SessionEntry[]> {
    return append.entries(this);
  }

  async checkout(leafId?: string): Promise<void> {
    this.assertOpen();
    // Plan 255 Task 6: a branch change under a live run would leave its appends on the wrong leaf.
    if (this.hasActiveRun()) throw new Error("Agent session already has an active run");
    this.tipConflict = undefined;
    this.currentLeafId = leafId;
    this.branchPending = leafId !== undefined;
    this.historyRepair = undefined;
    this.invalidateSnapshot();
    await this.rebuildHistory();
    this.hydrateSessionLimits((await this.snapshot()).entries);
    await this.rehydrateState();
  }

  async messages(): Promise<readonly Message[]> {
    // The snapshot is rebuilt from stored entries (after `message.append`), so a `context.build` draft never shows here.
    return [...(await this.snapshot()).messages];
  }

  fork(options: SessionForkOptions = {}): Promise<Session> {
    return forks.fork(this, options);
  }

  /** Paged branch reads follow at most `ceilings.branchReadPages` pages (plan 239 Task 4). */
  branchReadOptions(): { readonly maxPages: number } {
    return append.branchReadOptions(this);
  }

  branchReader() {
    return append.branchReader(this);
  }

  /** The agent's redactor, plus any value `credentials.resolve` returned (a package may resolve one mid-run). */
  runRedactor(base: SecretRedactor | undefined = this.agent.config.redactor): SecretRedactor | undefined {
    return tryAgentRuntime(this.agent)?.packages.redactor(base) ?? base;
  }

  resolveRunProvider(options: ResolvedRunOptions, skip = false): ModelProvider | undefined {
    const model = options.model ?? this.agent.config.model;
    // A model-less agent has no provider to resolve; `turn()` fails `no_model` if a loop asks for one.
    if (!model || skip) return undefined;
    // One resolution shared with `models.client` and `agent.models`: the run's model picks its provider, so a
    // fixed `AgentConfig.provider` never shadows a `RunOptions.model` on another id. A miss on every source
    // fails closed with `Unknown provider: ${model.provider}` before any provider turn.
    const runtime = tryAgentRuntime(this.agent);
    const provider = runtime?.packages.resolveProvider(model);
    if (!provider) throw new Error(`Unknown provider: ${model.provider}`);
    return provider;
  }

  resolveRunSkills(tools: readonly ToolDefinition[], narrow?: RunOptions["skills"]): readonly Skill[] {
    const all = agentSkillSource(this.agent);
    if (narrow === undefined) return resolveAllActiveSkills(all, tools);
    if (narrow === false) return [];
    // Plan 232 Task 2: a subset of the agent's skills; a name the agent does not have fails closed.
    this.assertRunSkills(narrow.only);
    const only = new Set(narrow.only);
    return resolveAllActiveSkills(
      all.filter((skill) => only.has(skill.name)),
      tools,
    );
  }

  /** `RunOptions.tools.budgets` names tools the agent has: a typo must not leave a tool unbounded. */
  assertRunBudgets(budgets: NonNullable<NonNullable<RunOptions["tools"]>["budgets"]>): void {
    const known = new Set(agentToolList(this.agent).map((tool) => tool.name));
    const unknown = Object.keys(budgets).filter((name) => !known.has(name));
    if (unknown.length > 0) throw new TypeError(`RunOptions.tools.budgets names unknown tools: ${unknown.slice(0, 8).join(", ")}`);
  }

  /** `RunOptions.skills.only` names skills the agent has; checked before the run starts, and again at assembly. */
  assertRunSkills(only: readonly string[]): void {
    const known = new Set(agentSkillSource(this.agent).map((skill) => skill.name));
    const unknown = only.filter((name) => !known.has(name));
    if (unknown.length > 0) throw new TypeError(`RunOptions.skills.only names unknown skills: ${unknown.slice(0, 8).join(", ")}`);
  }

  /**
   * `RunOptions.chargeTo` must be a kernel view of an open session of this agent that is an ancestor of this one by
   * links (plan 232 Task 2), or the session this one links to directly when that is another agent's (a delegate child
   * backed by a host-supplied agent). The walk follows open sessions only, bounded by `MAX_SESSION_LINK_DEPTH`.
   */
  assertChargeTarget(view: SessionContext): void {
    const target = viewSessions.get(view);
    const refuse = (reason: string): never => {
      throw new TypeError(
        `RunOptions.chargeTo must be a session view of an ancestor of this session on the same agent, or of its linked parent: ${reason}`,
      );
    };
    if (!target) return refuse("not a kernel session view");
    const open = tryAgentRuntime(this.agent)?.openSessions;
    if (target.agent !== this.agent) {
      // Only a parent outside this agent: a session of this agent that shares the id is the real parent.
      const parentHere = this.openParent ?? (this.parentSessionId === undefined ? undefined : findOpenSession(open, this.parentSessionId));
      if (this.parentSessionId === target.id && parentHere === undefined) return;
      refuse("another agent's session that is not this session's linked parent");
    }
    let parentId = this.parentSessionId;
    let current: RuntimeAgentSession = this;
    for (let hop = 0; parentId !== undefined && hop < MAX_SESSION_LINK_DEPTH; hop += 1) {
      if (parentId === target.id) return;
      const parent: RuntimeAgentSession | undefined = current.openParent ?? findOpenSession(open, parentId);
      if (!parent) break;
      current = parent;
      parentId = parent.parentSessionId;
    }
    refuse("not an ancestor");
  }

  /** The open session `PackageAPI.sessions.open` opened this child under, when it did. */
  openParent?: RuntimeAgentSession;

  emit(event: AgentEvent): void {
    return events.emit(this, event);
  }

  /**
   * An event raised outside a run (a background task ending after the run did). the run's redactor is gone
   * then, so the agent's own redactor and the resolved secrets apply instead.
   */
  emitBetweenRuns(event: AgentEvent): void {
    return events.emitBetweenRuns(this, event);
  }

  redactBetweenRuns<T>(value: T): T {
    return events.redactBetweenRuns(this, value);
  }

  /**
   * Session lifecycle events reach hooks and agent subscribers. A session stream stays what it was: its first event is still
   * the run's own, and nothing sees `session.opened` before `run.started`.
   */
  /** Plan 247 Task 2: `session.opened` for the first handle of an id only; a second handle hydrates silently. */
  emitOpened(restored: boolean): void {
    return events.emitOpened(this, restored);
  }

  observeOnly(event: AgentEvent): void {
    return events.observeOnly(this, event);
  }

  /**
   * Run end (finish, suspension, or denial): closes the run-scoped subscribers only. Subscribers that
   * opted into `SubscribeOptions.acrossRuns` stay open for the next run of this session.
   */
  closeRunSubscribers(): void {
    return events.closeRunSubscribers(this);
  }

  closeSubscribers(): void {
    return events.closeSubscribers(this);
  }

  drainLedger(): Promise<void> {
    return events.drainLedger(this);
  }

  /** Register a `steer()` listener (the `RunController.steers()` wake-up); returns its unsubscribe. */
  onSteer(listener: () => void): () => void {
    return events.onSteer(this, listener);
  }

  applyPendingSteers(runId: string, signal: AbortSignal): Promise<boolean> {
    return events.applyPendingSteers(this, runId, signal);
  }

  /** Drain the steer queue through the `run.input` gate; returns the messages that survived it. */
  drainSteers(runId: string, signal: AbortSignal): Promise<readonly Message[]> {
    return events.drainSteers(this, runId, signal);
  }

  async appendMessage(message: Message, runId: string, signal?: AbortSignal): Promise<void> {
    // Host input and steering may carry tool calls the run did not ingest: their ids join the run's set.
    liveRun(this)?.toolCallIds?.addMessages([message]);
    await this.appendEntry(
      createSessionEntry({ sessionId: this.id, parentId: this.currentLeafId, runId, kind: "message", message }),
      signal,
    );
  }

  autoCompact(runId: string, options: ResolvedRunOptions, signal: AbortSignal, inputMessages: readonly Message[]): Promise<void> {
    return compaction.autoCompact(this, runId, options, signal, inputMessages);
  }

  autoCompactTurn(runId: string, options: ResolvedRunOptions, signal: AbortSignal, turn: number): Promise<void> {
    return compaction.autoCompactTurn(this, runId, options, signal, turn);
  }

  /**
   * Compact because the provider rejected the request for size (plan 194 Task 3). The provider
   * already decided, so `compaction.when` is not consulted; a failure propagates so recovery can
   * fail closed with `ContextOverflowError` instead of retrying an oversized request.
   */
  compactOverflow(runId: string, options: ResolvedRunOptions, signal: AbortSignal, inputMessages: readonly Message[]): Promise<void> {
    return compaction.compactOverflow(this, runId, options, signal, inputMessages);
  }

  compactBranch(
    options: CompactionOptions,
    runId: string | undefined,
    signal: AbortSignal | undefined,
    trigger: CompactionReason,
    model: ModelSpec | undefined,
  ): Promise<CompactionResult> {
    return compaction.compactBranch(this, options, runId, signal, trigger, model);
  }

  /**
   * Appends at the tip, one at a time. A `package_state` write from a hook or background task can overlap
   * the run's own append, and two appends from the same tip would orphan one of them. An entry made for
   * the tip it saw is rebased onto the tip it lands on.
   */
  appendEntry(entry: SessionEntry, signal?: AbortSignal): Promise<void> {
    return append.appendEntry(this, entry, signal);
  }

  serialAppend<T>(job: () => Promise<T>): Promise<T> {
    return append.serialAppend(this, job);
  }

  /**
   * Plan 241 Task 9: the claim a resume makes on a suspension. Always a tip append, even after `checkout()`,
   * so a store with `tipCheck` admits one claim per suspension; a conflict means another resume claimed it.
   */
  appendClaim(entry: SessionEntry, signal?: AbortSignal): Promise<void> {
    return append.appendClaim(this, entry, signal);
  }

  appendNow(entry: SessionEntry, options?: append.AppendNowOptions): Promise<void> {
    return append.appendNow(this, entry, options);
  }

  invalidateSnapshot(): void {
    this.snapshotGeneration += 1;
    this.snapshotCache = undefined;
  }

  redact<T>(value: T): T {
    return this.runScope?.redactor?.redact(value) ?? value;
  }

  redactProviderRequest(request: ProviderRequest): ProviderRequest {
    return redactProviderRequest(request, this.runScope?.redactor);
  }

  /** Rebuild the live history from the branch; resolves the ids of calls the provider view repaired. */
  rebuildHistory(): Promise<readonly string[]> {
    return append.rebuildHistory(this);
  }

  /**
   * Replace the live history in place. A mid-run compaction must never reassign `history`: the
   * active loop holds that array (`RunScope.loopHistory`), so a fresh array would silently drop every
   * later turn from the session view (run result text/content, tool narrowing) while the loop kept
   * appending to its own copy.
   */
  replaceHistory(messages: readonly Message[]): readonly string[] {
    return append.replaceHistory(this, messages);
  }

  snapshot(): Promise<SessionContextSnapshot> {
    return append.snapshot(this);
  }
}

/**
 * `snapshotCacheTtlMs` resolution: `0` disables the branch cache (a host that needs a
 * fresh store read per snapshot), otherwise a safe integer up to the hard cap.
 */
function resolveSnapshotCacheTtlMs(value: number | undefined, max: number): number {
  const ttl = value ?? Math.min(DEFAULT_SNAPSHOT_CACHE_TTL_MS, max);
  if (!Number.isSafeInteger(ttl) || ttl < 0 || ttl > max) {
    throw new TypeError(`AgentSessionConfig.snapshotCacheTtlMs must be a safe integer from 0 to ceilings.snapshotCacheTtlMs (${max})`);
  }
  return ttl;
}

function sessionLinksOption(config: SessionOptions & RuntimeSessionInternals): SessionLinks | undefined {
  if (config.parent === undefined && config.actor === undefined) return undefined;
  // `depth` is the kernel's to stamp: a caller's value is dropped, and a link to a parent session counts one level.
  const { depth: _callerDepth, ...parent } = (config.parent ?? {}) as SessionLinks;
  const depth = parent.sessionId === undefined ? undefined : (config.depth ?? 1);
  const links: SessionLinks = {
    ...parent,
    ...(config.actor !== undefined ? { actor: config.actor } : {}),
    ...(depth !== undefined ? { depth } : {}),
  };
  assertSessionLinks(links);
  return links;
}

/** Kernel-internal options of a session `PackageAPI.sessions.open` or `agent.session` builds (plan 232 Task 2). */
export interface RuntimeSessionInternals {
  /** The link depth to stamp: the open parent's depth plus one. */
  readonly depth?: number;
  readonly seed?: readonly SessionSeedEntry[];
}

function findOpenSession(open: Iterable<unknown> | undefined, id: string): RuntimeAgentSession | undefined {
  for (const session of open ?? []) if (session instanceof RuntimeAgentSession && session.id === id) return session;
  return undefined;
}

function freezeOwnership(scope: OwnershipScope | undefined): OwnershipScope | undefined {
  if (scope === undefined) return undefined;
  const ownership: Partial<Record<(typeof OWNERSHIP_SCOPE_KEYS)[number], string>> = {};
  for (const key of OWNERSHIP_SCOPE_KEYS) {
    const value = scope[key];
    if (value !== undefined) ownership[key] = value;
  }
  return Object.freeze(ownership);
}
