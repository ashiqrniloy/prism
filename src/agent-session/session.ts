/** session (0.2.5 plan 025 Task 1 split). Moved verbatim from agent-session.ts; public surface unchanged behind the barrel. */

import { narrowScope } from "../agent/sessions.js";
import { ActiveDurableRun, pendingDecisionsOf, resolveRunDecisions } from "../agent-approval.js";
import { restoreRunSessionState } from "../agent-run-restore.js";
import type { PendingToolCall, StoredAgentRunState } from "../agent-run-state.js";
import { agentFingerprint, runStateBounds, saveAgentRunState } from "../agent-run-state.js";
import { isCompactionEntryData, resolveKeptStartIndex } from "../compaction.js";
import type {
  Agent,
  AgentEvent,
  AgentEventRecord,
  AgentRunState,
  AgentRunStatus,
  CompactionEntryData,
  CompactionOptions,
  CompactionReason,
  CompactionResult,
  ContextMeter,
  Decision,
  ErrorInfo,
  JsonValue,
  Message,
  ModelConfig,
  ModelProvider,
  ModelSpec,
  NestedRunRef,
  OwnershipScope,
  PendingDecision,
  PromptVersionRef,
  ProviderRequest,
  ResolvedRunOptions,
  ResolvedSessionLimits,
  RunLedger,
  RunOptions,
  RunResult,
  Session,
  SessionBranchRead,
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
  ToolCallSummary,
  ToolDefinition,
  ToolEffectStore,
  Usage,
} from "../contracts.js";
import {
  AgentDecisionError,
  AgentRunStateError,
  assertSessionLinks,
  DEFAULT_COMPACTION_TRIGGER,
  DEFAULT_SNAPSHOT_CACHE_TTL_MS,
  isSessionAppendConflict,
  MAX_SESSION_LINK_DEPTH,
  resolveShouldCompact,
  SESSION_LINKS_DATA_KEY,
  SessionContinueError,
  SessionLimitsUnreadableError,
  SessionNotFoundError,
  toRunResultStatus,
} from "../contracts.js";
import type { Principal } from "../contracts-core/principal.js";
import { createHookBus, type HookBus } from "../hooks/index.js";
import type { AgentInput } from "../input.js";
import type { LoopStrategy } from "../loop/index.js";
import { estimateAssemblyTokens, estimateMessageTokens, estimateTextTokens, resolveInputCap } from "../models/estimate.js";
import { resolveRunOptions } from "../models/ref.js";
import { PACKAGE_CALL_SEAM, type PackageCallSeam } from "../package-call-seam.js";
import { type Capability, requireCapability } from "../packages/capabilities.js";
import { parseStructuredOutput } from "../provider-kit/structured-output.js";
import {
  errorToErrorInfo,
  redactAgentEvent,
  redactProviderRequest,
  redactRunLedgerRecord,
  redactSecrets,
  redactSessionEntry,
  type SecretRedactor,
} from "../redaction.js";
import {
  ceilingsOf,
  hasConfiguredSessionLimits,
  type RunLimitTracker,
  resolveBackgroundSettleMs,
  resolveSessionLimits,
  restoreSessionLimitsFromEntries,
  SessionLimitTracker,
} from "../run-limits.js";
import { createMemoryRunStateCell, type DurableRunStateOptions } from "../run-state-cell.js";
import { type BackgroundTracker, createBackgroundTracker } from "../session/background.js";
import { createExternalState, type ExternalStateHandle, foldExternalState } from "../session/external-state.js";
import { forkedEntryMetadata } from "../session/fork-lineage.js";
import { bindSessionState, foldPackageState, type PackageStateData, SessionStateStore } from "../session/state.js";
import type { SessionContext } from "../session-context.js";
import type { SessionContextSnapshot } from "../session-stores.js";
import {
  createSessionEntry,
  entriesInScope,
  extendSnapshot,
  getSessionBranchEntries,
  OWNERSHIP_SCOPE_KEYS,
  readSessionSnapshot,
  rebuildSessionContext,
  sessionLinksOf,
  sessionLinksOfEntry,
  snapshotTail,
} from "../session-stores.js";
import { createLoadedSkillSet } from "../skill-disclosure.js";
import type { LoadedSkillBodiesEntry } from "../skill-load.js";
import { validateLoadedSkillBodies } from "../skill-load.js";
import { resolveAllActiveSkills } from "../skills.js";
import { createSlotDefaults, createSlotRegistry, type SlotRegistry } from "../slots/index.js";
import { pendingSuspensionOf, type SuspendedRunEntryData } from "../suspended-run.js";
import { assertRunOptionsShape } from "./config-shape.js";
import { continuationCheckpoint, owesModelTurn } from "./continue.js";
import { tryAgentRuntime } from "./create-agent.js";
import { EventSubscriber } from "./event-subscriber.js";
import {
  finalAssistantMessage,
  inputToMessages,
  mergeCompaction,
  messageTextBytes,
  randomId,
  SteerSoftInterrupt,
  throwIfAborted,
  throwIfAbortedSignal,
  withoutTrailingInput,
} from "./helpers.js";
import { repairUnansweredToolCalls } from "./history-repair.js";
import { agentSkillSource } from "./runtime-registry.js";
import { executeRun } from "./session/assemble.js";
import { runCheckpointEntry, runCheckpointValue } from "./session/persist.js";
import { withCatalogCost } from "./session/provider-round.js";
import { asSessionHost } from "./session/types.js";
import type { RunToolCallIds } from "./tool-call-ids.js";

/** Agents already told their model has no cap for the default compaction trigger: one note per agent. */
const agentsNotedWithoutCap = new WeakSet<Agent>();

export class RuntimeAgentSession implements Session {
  readonly id: string;
  private readonly agent: Agent;
  /** Plan 177 Task 4: the agent's scope narrowed by `SessionOptions.ownership`; every run narrows it further. */
  readonly scope: OwnershipScope | undefined;
  private readonly metadata?: Readonly<Record<string, unknown>>;
  private readonly store: SessionStore;
  private readonly subscribers = new Set<EventSubscriber>();
  /** Plan 106 R2: `session_start` is dispatched at the first run start, once per runtime session. */
  private currentLeafId?: string;
  private history: Message[] = [];
  private activeRun?: AbortController;
  private activeRunId?: string;
  private activeProviderTurnAbort?: AbortController;
  pendingSoftInterrupt = false;
  private pendingSteers: Message[] = [];
  private readonly steerListeners = new Set<() => void>();
  private pendingSteerBytes = 0;
  private activeRedactor?: SecretRedactor;
  activeProvider?: ModelProvider;
  private activeLedger?: RunLedger;
  activeEffectStore?: ToolEffectStore;
  private activeOwnership?: OwnershipScope;
  activePrincipal?: Principal;
  private activeIdempotencyKey?: string;
  /** Messages the active run appended to the branch (as stored, after redaction); reset at each run start. */
  activeRunMessages: Message[] = [];
  activeMetadata?: Readonly<Record<string, unknown>>;
  activePromptVersion?: PromptVersionRef;
  activeLimits?: RunLimitTracker;
  /** Charges a package's model call to the active run (plan 225 Task 5); set with the run, cleared with its limits. */
  activePackageUsage?: PackageCallSeam["recordUsage"];
  /** Plan 091 T2: input tokens of the latest provider turn plus whether the provider reported
   *  them; set by the usage seam, read by `contextMeter()`. */
  activeInputMeter?: { readonly tokens: number; readonly source: "reported" | "estimated" };
  /** Bounded last-N tool-call summaries of the active run (plan 087 T2): ids, names, arg hashes. */
  activeRecentToolCalls?: ToolCallSummary[];
  /** Plan 243 Task 2: the run's tool-call id set; provider calls are given ids unique against it. */
  activeToolCallIds?: RunToolCallIds;
  activeLimitOutputBuffer = false;
  activeDurable?: ActiveDurableRun;
  activeLoop?: LoopStrategy;
  activeLoopCheckpoint?: { readonly value: JsonValue };
  activeLoopHistory?: Message[];
  /** See `SessionHost.requestOverheadTokens`: recorded per main turn, read by the compaction vote. */
  requestOverheadTokens?: number;
  /** Gated calls of the current tool round awaiting one collected suspension. */
  activeGatedRound?: Map<string, { entry: PendingToolCall; decision: PendingDecision }>;
  /** Nested (child-run) suspensions of the current tool round, staged with the gated calls. */
  activeNestedRound?: Map<string, { entry: NestedRunRef; decisions: readonly PendingDecision[] }>;
  activeLoopTurn = 1;
  private readonly loadedSkills = createLoadedSkillSet();
  /** Run-owned only: loaded bodies and URI resources retain first insertion order within one provider loop. */
  readonly tailSegments = new Map<string, Message>();
  /** Plan 018 Task 6 (closeout `checkpoint-bodies`): persisted exact instructions, registry-independent. */
  restoredSkillBodies: readonly LoadedSkillBodiesEntry[] = [];
  /** Skills of the current run (for the bodies snapshot); replaced at each run start. */
  activeRunSkills: readonly import("../contracts.js").Skill[] = [];
  /** Per-run tool allow-list (Task 21); undefined means the full registered set. */
  activeToolNames?: readonly string[];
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

  private ledgerChain: Promise<void> = Promise.resolve();
  private ledgerFailure: unknown;
  private snapshotGeneration = 0;
  private snapshotCache?: {
    readonly leafId?: string;
    readonly generation: number;
    readonly expiresAt: number;
    readonly value: SessionContextSnapshot;
  };
  private readonly snapshotCacheTtlMs: number;
  /**
   * Plan 103 T4: identity-keyed meter cache. Holds only the last public meter value
   * plus the identity of everything the cold read consumed (`snapshotGeneration`,
   * leaf, active meter/limits, and the history array reference + length, which catches
   * in-place `history.push` during a run) — never history content, never an estimator.
   */
  private meterCache?: {
    readonly leafId?: string;
    readonly generation: number;
    readonly meter?: { readonly tokens: number; readonly source: "reported" | "estimated" };
    readonly limits?: RunLimitTracker;
    readonly history: readonly Message[];
    readonly historyLength: number;
    readonly value: ContextMeter;
  };

  /** Host hook bus (roadmap §2.4); per-agent, shared across this agent's sessions. `reload()` swaps it. */
  private hookBusInstance: HookBus;
  /** The same bus, bound so each handler's `context.session` is a view for its registering owner. */
  private boundHooks: HookBus;
  /** Per-owner session views, built once so hook dispatch allocates none. */
  private readonly sessionViews = new Map<string, SessionContext>();
  /** Declared capabilities per package. An owner absent from it (`host`, `kernel`) is unrestricted. */
  private readonly packageCapabilities: ReadonlyMap<string, ReadonlySet<Capability>>;
  /** Tasks started through `SessionContext.background`: reported as events, settled by `close()`. */
  private readonly background: BackgroundTracker;
  /** Package state (`package_state` entries on this branch). Bound to every view this session hands out. */
  private readonly stateStore = new SessionStateStore({
    append: (data) => this.appendPackageState(data),
    ready: () => this.ready(),
    redact: (value) => this.redactBetweenRuns(value),
    maxValueBytes: () => ceilingsOf(this.agent).stateValueBytes,
    maxLogEntries: () => ceilingsOf(this.agent).stateLogEntries,
  });
  private readyPromise?: Promise<void>;
  private closing?: Promise<void>;
  /** Serializes appends, so a state `set` racing a run's own append cannot orphan either entry. */
  private appendTail: Promise<unknown> = Promise.resolve();
  /**
   * Set by `checkout(leafId)`: the next append is a deliberate branch, so it is not tip-checked
   * (plan 230 Task 2). Cleared by the first append that lands.
   */
  private branchPending = false;
  /**
   * Another writer moved the tip (plan 230 Task 2). The run that hit the conflict writes nothing more;
   * once it is over, the session moves to the store's current leaf so the next run reads the real tip.
   */
  private tipConflict?: { readonly error: unknown; readonly leafId?: string; readonly run?: AbortController };
  /** Slot registry (roadmap §2.5); direct assignments come from `AgentConfig.slots`. `reload()` swaps it. */
  private slotRegistry: SlotRegistry;
  /** Pending suspended run entry found on session resume (plan 149 Task 2 / Task 4). */
  pendingSuspendedRun?: SuspendedRunEntryData;
  /** Plan 241 Task 9: a resume on this handle is claiming its suspension. */
  private resumeClaiming = false;
  readonly resolvedSessionLimits: Readonly<ResolvedSessionLimits>;
  readonly sessionLimitsTracker: SessionLimitTracker;
  private sessionLimitsError?: SessionLimitsUnreadableError;

  /**
   * `SessionOptions.parent` and `actor`: written once when a new session opens, read back from the branch when it
   * resumes (plan 232 Task 2), so `depth` and `parentSessionId` hold for a resumed child too.
   */
  private links: SessionLinks | undefined;
  /** Entries a child opened by `PackageAPI.sessions.open` starts with; appended once, after the links entry. */
  private readonly seed: readonly SessionSeedEntry[] | undefined;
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
    this.boundHooks = this.hookBusInstance.bound(
      (owner) => this.sessionContextFor(owner),
      (event) => this.emit(event),
    );
    this.slotRegistry = runtime?.slots ?? createSlotRegistry(createSlotDefaults());
    this.metadata = config.metadata;
    this.scope = config.ownership;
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
    return this.activeRun !== undefined;
  }

  /** Host hook bus for this agent (roadmap §2.4). Re-binds after `agent.reload()` swaps the bus. */
  hooks(): HookBus {
    const bus = tryAgentRuntime(this.agent)?.hooks;
    if (bus && bus !== this.hookBusInstance) {
      this.hookBusInstance = bus;
      this.boundHooks = bus.bound(
        (owner) => this.sessionContextFor(owner),
        (event) => this.emit(event),
      );
    }
    return this.boundHooks;
  }

  /** This session as `owner` sees it. A package without `"background"` gets `capability_missing` from `background(...)`. */
  sessionContextFor(owner: string): SessionContext {
    let view = this.sessionViews.get(owner);
    if (!view) {
      const session = this;
      view = {
        id: this.id,
        get principal() {
          return session.activePrincipal ?? session.agent.config.principal;
        },
        metadata: this.metadata,
        model: this.agent.config.model,
        get depth() {
          return session.depth;
        },
        get parentSessionId() {
          return session.parentSessionId;
        },
        entries() {
          const declared = session.packageCapabilities.get(owner);
          if (declared) requireCapability(owner, declared, "session-state", "SessionContext.entries");
          return session.entries();
        },
        background(name, task) {
          const declared = session.packageCapabilities.get(owner);
          if (declared) requireCapability(owner, declared, "background", "SessionContext.background");
          session.background.start(declared ? owner : undefined, name, task);
        },
      };
      bindSessionState(view, this.stateStore);
      // Plan 225 Task 5: what a package's `models.client(...).generate(..., { session })` reads. Symbol-keyed, so it is
      // not part of `SessionContext`, and getters, so it follows a reload's re-bound bus and the active run.
      Object.defineProperty(view, PACKAGE_CALL_SEAM, {
        value: {
          get hooks() {
            return session.hooks();
          },
          emit: (event: AgentEvent) => session.emit(event),
          redactRequest: (request: ProviderRequest) => session.redactProviderRequest(request),
          get runId() {
            return session.activeRunId ?? "";
          },
          get recordUsage() {
            return session.activePackageUsage;
          },
          recordSessionUsage: (model: ModelConfig, usage: Usage | undefined) => session.recordSessionUsage(model, usage),
        } satisfies PackageCallSeam,
      });
      this.sessionViews.set(owner, view);
      viewSessions.set(view, this);
    }
    return view;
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
  private hydrateState(snapshot: SessionContextSnapshot): void {
    const source = snapshotTail(snapshot);
    this.stateStore.hydrate(source.entries, source.packageState);
  }

  /** Whether anything needs the branch read: package state, or a `session.opened` hook. */
  private needsOpening(): boolean {
    return tryAgentRuntime(this.agent)?.packages.usesSessionState === true || this.hooks().has("session.opened");
  }

  private async openSession(): Promise<void> {
    if (!this.needsOpening()) return;
    const snapshot = await this.snapshot();
    this.hydrateState(snapshot);
    this.hydrateSessionLimits(snapshot.entries);
    this.pendingSuspendedRun = pendingSuspensionOf(snapshot.entries, runStateBounds(ceilingsOf(this.agent)));
    this.emitOpened(snapshot.entries.length > 0);
  }

  private hydrateSessionLimits(entries: readonly SessionEntry[]): void {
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
    return this.sessionLimitsTracker.status();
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

  async appendSessionLimits(runId?: string): Promise<void> {
    if (!this.hasSessionLimits()) return;
    const data = this.sessionLimitsTracker.toEntryData();
    await this.serialAppend(() =>
      this.appendNow(
        createSessionEntry({
          sessionId: this.id,
          parentId: this.currentLeafId,
          ...(runId ? { runId } : {}),
          kind: "session_limits",
          data,
        }),
      ),
    );
  }

  async recordSessionUsage(model: ModelConfig, usage: Usage | undefined): Promise<void> {
    const effective = usage && usage.estimated !== true ? await withCatalogCost(this.agent.config.costCatalog, model, usage) : usage;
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
  private async rehydrateState(): Promise<void> {
    // An opened session is always ready, so only a package that holds session state pays the branch read.
    if (this.stateStore.isReady && tryAgentRuntime(this.agent)?.packages.usesSessionState === true)
      this.hydrateState(await this.snapshot());
  }

  private async appendPackageState(data: PackageStateData): Promise<void> {
    await this.serialAppend(() =>
      this.appendNow(
        createSessionEntry({
          sessionId: this.id,
          parentId: this.currentLeafId,
          ...(this.activeRunId ? { runId: this.activeRunId } : {}),
          kind: "package_state",
          data,
        }),
      ),
    );
  }

  /** `run.state(key)` for the loop `vendor` (roadmap §2.12.9 K5): an `external_state` log on this branch. */
  externalState(vendor: string, key: string): ExternalStateHandle {
    const ceilings = ceilingsOf(this.agent);
    return createExternalState(
      {
        limits: {
          entryBytes: ceilings.stateValueBytes,
          entries: ceilings.externalStateEntries,
          bytes: ceilings.externalStateBytes,
        },
        branch: () => this.entries(),
        write: async (build) => {
          await this.ready();
          await this.serialAppend(async () => {
            // Totals from the cached snapshot and its checkpoint (plan 230 Task 3), not a branch read per write.
            const source = snapshotTail(await this.snapshot());
            const totals = foldExternalState(source.entries, source.externalState).find(
              (item) => item.vendor === vendor && item.key === key,
            );
            const data = build(totals ?? { vendor, key, count: 0, bytes: 0, seq: 0 });
            await this.appendNow(
              createSessionEntry({
                sessionId: this.id,
                parentId: this.currentLeafId,
                ...(this.activeRunId ? { runId: this.activeRunId } : {}),
                kind: "external_state",
                data,
              }),
            );
          });
        },
        redact: (value) => this.redactBetweenRuns(value),
      },
      vendor,
      key,
    );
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
    const cached = this.meterCache;
    if (
      cached &&
      cached.leafId === this.currentLeafId &&
      cached.generation === this.snapshotGeneration &&
      cached.meter === this.activeInputMeter &&
      cached.limits === this.activeLimits &&
      cached.history === this.history &&
      cached.historyLength === this.history.length
    ) {
      return cached.value;
    }
    const value = Object.freeze(this.measureContextMeter());
    this.meterCache = {
      leafId: this.currentLeafId,
      generation: this.snapshotGeneration,
      meter: this.activeInputMeter,
      limits: this.activeLimits,
      history: this.history,
      historyLength: this.history.length,
      value,
    };
    return value;
  }

  /** Cold path of `contextMeter()`: one estimate over stored history plus cap/budget resolution. */
  private measureContextMeter(): ContextMeter {
    const model = this.agent.config.model;
    const inputTokens = this.activeInputMeter?.tokens ?? estimateMessageTokens(this.history, model?.model).tokens;
    const source = this.activeInputMeter?.source ?? "estimated";
    let inputCap: number | undefined;
    try {
      inputCap = model ? resolveInputCap({}, model) : undefined;
    } catch {
      inputCap = undefined; // undialed model: omit instead of throwing a state read
    }
    const runInputBudget = this.activeLimits?.limits.maxInputTokens ?? undefined;
    return {
      inputTokens,
      source,
      ...(inputCap === undefined ? {} : { inputCap }),
      ...(runInputBudget == null ? {} : { runInputBudget }),
      ...(inputCap === undefined ? {} : { usedRatio: inputTokens / inputCap }),
    };
  }

  /**
   * Live events for this session. A run-scoped subscriber (the default) is closed when the run ends,
   * suspends, or is denied; `SubscribeOptions.acrossRuns: true` keeps one subscriber open across runs
   * of the same session until the host closes it, the session tears it down, or its bounded queue
   * overflows under the default policy. Subscribe before `run()`; the consumer loop and `run()` must
   * run concurrently, since events are only emitted during a live run.
   */
  subscribe(options: SubscribeOptions = {}): AsyncIterable<AgentEvent> {
    return this.createSubscriber(options);
  }

  private createSubscriber(options: SubscribeOptions): EventSubscriber {
    const subscriber = new EventSubscriber(this.id, options, () => this.subscribers.delete(subscriber));
    this.subscribers.add(subscriber);
    return subscriber;
  }

  async run(input: AgentInput, options: RunOptions = {}): Promise<RunResult> {
    assertRunOptionsShape(options);
    return this.runInternal(input, resolveRunOptions(options), randomId("run"));
  }

  steer(input: AgentInput, options: SteerOptions = {}): void {
    if (!this.activeRun || !this.activeRunId) throw new Error("Agent session has no active run to steer");
    const messages = inputToMessages(input).map((message) => this.redact(message));
    if (messages.length === 0) throw new Error("steer requires non-empty input");
    let addBytes = 0;
    for (const message of messages) addBytes += messageTextBytes(message);
    const ceilings = ceilingsOf(this.agent);
    if (this.pendingSteers.length + messages.length > ceilings.pendingSteers) {
      throw new Error(`steer queue exceeds ceilings.pendingSteers (${ceilings.pendingSteers})`);
    }
    if (this.pendingSteerBytes + addBytes > ceilings.pendingSteerBytes) {
      throw new Error(`steer queue exceeds ceilings.pendingSteerBytes (${ceilings.pendingSteerBytes})`);
    }
    this.pendingSteers.push(...messages);
    this.pendingSteerBytes += addBytes;
    for (const listener of [...this.steerListeners]) listener();
    if (options.softInterrupt) {
      if (this.activeProviderTurnAbort) this.activeProviderTurnAbort.abort(new SteerSoftInterrupt());
      else this.pendingSoftInterrupt = true;
    }
  }

  /**
   * Kernel-internal resume core, shared by `session.resume` (the store-slot `suspended_run` entry is
   * the only durable anchor): re-enters the run loop for a suspended run's stored state. Announces the
   * settled batch with `decision.resolved` first, keyed by the tool call id the pending decision
   * named (never the arguments, which a decision may have modified).
   */
  async continueSuspendedRun(
    state: StoredAgentRunState,
    runState: DurableRunStateOptions,
    ownership?: OwnershipScope,
    signal?: AbortSignal,
    decisions?: ReadonlyMap<string, Decision>,
    runOptions: ResolvedRunOptions = {},
    /** The suspension's pending decisions: the claimed state no longer carries them. */
    pending?: readonly PendingDecision[],
  ): Promise<RunResult> {
    this.pendingSuspendedRun = undefined;
    if (decisions && decisions.size > 0) {
      const pendingByApproval = new Map((pending ?? pendingDecisionsOf(state) ?? []).map((entry) => [entry.approvalId, entry]));
      this.emit({
        type: "decision.resolved",
        sessionId: this.id,
        runId: state.runId,
        decisions: [...decisions.values()].map((decision) => ({
          toolCallId: pendingByApproval.get(decision.approvalId)?.toolCallId ?? decision.approvalId,
          outcome: decision.outcome.startsWith("allow") ? ("allow" as const) : ("deny" as const),
        })),
        via: "resume",
      });
    }
    return this.runInternal(state.input ?? [], { ...runOptions, ownership, signal }, state.runId, {
      options: runState,
      state,
      decisions,
    });
  }

  async *resume(decisions: readonly Decision[], options: RunOptions & SubscribeOptions = {}): AsyncGenerator<AgentEvent> {
    assertRunOptionsShape(options, true);
    // `acrossRuns` has no effect here: this subscriber is the resume's own.
    const { maxQueuedEvents, overflow, acrossRuns: _acrossRuns, ...rawRunOptions } = options;
    // An already-aborted caller never claims: fail closed before the first read or write.
    throwIfAbortedSignal(rawRunOptions.signal);
    const runOptions = resolveRunOptions(rawRunOptions);
    // Everything that can reject (no suspension, bad or incomplete decisions, drift, a stale claim)
    // happens here, before a subscriber exists or a single event is emitted.
    const prepared = await this.prepareResume(decisions, runOptions);
    const subscriber = this.createSubscriber({ maxQueuedEvents, overflow });
    let settled = false;
    const runPromise = this.continueSuspendedRun(
      prepared.state,
      prepared.runState,
      runOptions.ownership,
      runOptions.signal,
      prepared.decisions,
      runOptions,
      prepared.pending,
    ).finally(() => {
      settled = true;
      subscriber.close();
    });
    try {
      for await (const event of subscriber) {
        if ("runId" in event && typeof event.runId === "string" && event.runId !== prepared.state.runId) continue;
        yield event;
      }
      await runPromise;
    } finally {
      subscriber.close();
      if (subscriber.overflowed) {
        // Plan 228 Task 3: an overflow is the consumer falling behind, not stopping. The iterator throws
        // `SubscriberOverflowError` and the run settles on its own (its messages and ledger are stored).
        void runPromise.catch(() => undefined);
      } else if (!settled) {
        this.abort(new Error("resume stream consumer closed"));
        await runPromise.catch(() => undefined);
      }
    }
  }

  /**
   * Read this session's pending suspension from its branch and turn the host's decisions into a claimed,
   * resumable run. The claim lives in a private in-memory cell seeded from the stored state, because
   * the store slot's `suspended_run` entry is the durable anchor (plan 168 Task 5).
   */
  private async prepareResume(
    decisions: readonly Decision[],
    runOptions: ResolvedRunOptions,
  ): Promise<{
    readonly state: StoredAgentRunState;
    readonly runState: DurableRunStateOptions;
    readonly decisions: ReadonlyMap<string, Decision>;
    readonly pending: readonly PendingDecision[];
  }> {
    // Plan 241 Task 9: a second resume on this handle is refused before its first await; across handles the
    // durable claim below decides.
    if (this.resumeClaiming) throw new AgentDecisionError("ERR_PRISM_DECISION_STALE", "suspension already claimed by another resume");
    this.resumeClaiming = true;
    try {
      return await this.claimSuspension(decisions, runOptions);
    } finally {
      this.resumeClaiming = false;
    }
  }

  private async claimSuspension(
    decisions: readonly Decision[],
    runOptions: ResolvedRunOptions,
  ): Promise<{
    readonly state: StoredAgentRunState;
    readonly runState: DurableRunStateOptions;
    readonly decisions: ReadonlyMap<string, Decision>;
    readonly pending: readonly PendingDecision[];
  }> {
    await this.ready();
    this.checkSessionLimitsForStart();
    const branch = await this.entries();
    // Plan 177 Task 4: fail closed before `decision.resolved` when the branch is outside the run's scope.
    const scope = narrowScope(this.scope, runOptions.ownership, "Run");
    if (scope && !entriesInScope(branch, scope)) throw new SessionNotFoundError(this.id);
    const suspension = pendingSuspensionOf(branch, runStateBounds(ceilingsOf(this.agent)));
    if (!suspension) throw new AgentDecisionError("ERR_PRISM_DECISION_STALE", "Session has no suspended run to resume");
    if (this.activeRun) throw new Error("Agent session already has an active run");
    const stored = suspension.state;
    const resolved = await resolveRunDecisions({
      agent: this.agent,
      state: stored,
      decisions,
      signal: runOptions.signal,
    });
    if (resolved.remaining.length > 0) {
      throw new AgentDecisionError(
        "ERR_PRISM_DECISION_INVALID",
        `Missing decisions for ${resolved.remaining.length} pending approval request(s)`,
      );
    }
    // Fail closed on drift before the claim touches anything: the hook-id set, tools, model, loop and revision.
    if (stored.fingerprint !== agentFingerprint(this.agent, stored.definitionRevision)) {
      throw new AgentRunStateError("Agent definition revision or fingerprint mismatch on resume");
    }
    // The durable claim (plan 241 Task 9): a running checkpoint for the suspended run's id, appended at the tip
    // the suspension was read from. After it, `pendingSuspensionOf` finds nothing, so the suspension resumes once.
    const bounds = runStateBounds(ceilingsOf(this.agent));
    const checkpoint = await saveAgentRunState({
      cell: createMemoryRunStateCell(),
      state: runCheckpointValue(stored),
      bounds,
    });
    // Stamped with the run's scope, as the resumed run's own appends are, so its scope check still holds.
    const claim = runCheckpointEntry(this.id, this.currentLeafId, checkpoint.state);
    const stamp = ownershipStamp(scope);
    await this.appendClaim(stamp ? { ...claim, metadata: { ...claim.metadata, ...stamp } } : claim);
    restoreRunSessionState(this, stored, { persistSessionState: true, includeSkillBodies: true });
    const runState: DurableRunStateOptions = {
      cell: createMemoryRunStateCell(),
      definitionRevision: stored.definitionRevision,
      persistSessionState: true,
    };
    const { version: _version, ...unversioned } = stored;
    const claimed = await saveAgentRunState({
      cell: runState.cell,
      state: { ...unversioned, status: "running", interruption: undefined, stickyDecisions: resolved.stickyDecisions },
    });
    return { state: claimed.state, runState, decisions: resolved.decisionsById, pending: pendingDecisionsOf(stored) ?? [] };
  }

  /**
   * Plan 231 Task 2: a run with no new input on a branch that stopped partway. The precondition reads the
   * branch tail after the scope check; the tip's unanswered calls are settled inside the run.
   */
  async continue(options: RunOptions = {}): Promise<RunResult> {
    assertRunOptionsShape(options);
    const resolved = resolveRunOptions(options);
    await this.ready();
    this.checkSessionLimitsForStart();
    const scope = narrowScope(this.scope, resolved.ownership, "Run");
    const snapshot = await this.snapshot();
    if (scope && !entriesInScope(snapshot.entries, scope)) throw new SessionNotFoundError(this.id);
    if (pendingSuspensionOf(snapshot.entries, runStateBounds(ceilingsOf(this.agent)))) {
      throw new AgentDecisionError("ERR_PRISM_DECISION_STALE", "Session has a pending suspension; use resume with decisions");
    }
    if (!owesModelTurn(snapshot.messages)) throw new SessionContinueError(this.id);
    // Plan 231 Task 3: with turn checkpoints, the interrupted run continues under its own id, counters and deadline.
    const checkpoint =
      this.agent.config.durability === "turn"
        ? continuationCheckpoint(snapshot.entries, this.id, runStateBounds(ceilingsOf(this.agent)))
        : undefined;
    if (!checkpoint) return this.runInternal([], resolved, randomId("run"), undefined, true);
    if (checkpoint.fingerprint !== agentFingerprint(this.agent, checkpoint.definitionRevision)) {
      throw new AgentRunStateError("Agent definition revision or fingerprint mismatch on continue");
    }
    const runState: DurableRunStateOptions = { cell: createMemoryRunStateCell(), definitionRevision: checkpoint.definitionRevision };
    const { version: _version, ...unversioned } = checkpoint;
    const claimed = await saveAgentRunState({ cell: runState.cell, state: unversioned });
    return this.runInternal([], resolved, checkpoint.runId, { options: runState, state: claimed.state }, true);
  }

  async *continueStream(options: RunOptions & SubscribeOptions = {}): AsyncGenerator<AgentEvent> {
    assertRunOptionsShape(options, true);
    yield* this.ownedStream(options, (runOptions) => this.continue(runOptions));
  }

  private async runInternal(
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
    const scope = narrowScope(this.scope, options.ownership, "Run");
    if (scope && !entriesInScope((await this.snapshot()).entries, scope)) throw new SessionNotFoundError(this.id);
    if (options.chargeTo !== undefined) this.assertChargeTarget(options.chargeTo);
    if (options.skills !== undefined && options.skills !== false) this.assertRunSkills(options.skills.only);
    return executeRun(asSessionHost(this), input, { ...options, ownership: scope }, runId, resumed, continued);
  }

  /** Whether `close()` has started. */
  isClosing(): boolean {
    return this.closing !== undefined;
  }

  /** Session teardown: closes every subscriber, run-scoped and `acrossRuns` alike (idempotent). */
  close(): Promise<void> {
    this.closing ??= this.closeSession();
    return this.closing;
  }

  /**
   * Settles background tasks within `limits.backgroundSettleMs` and aborts the rest, removes this session's
   * pack hooks from the shared bus, tells hooks the session closed, then closes every subscriber.
   */
  private async closeSession(): Promise<void> {
    // Plan 232 Task 2: children close first, so none outlives the session it charges and reports to.
    await Promise.allSettled([...this.children].map((child) => child.close()));
    try {
      // `session.opened` precedes `session.closed`. A failing store must not keep the session from closing.
      await this.ready().catch(() => undefined);
      await this.background.settle(resolveBackgroundSettleMs(this.agent.config.limits));
    } finally {
      // Plan 177 Task 5: the agent's open-session registry drops this session as soon as it closes. Plan 247 Task 2:
      // remove first, then emit only for the id's last handle, so two handles closing together emit exactly once.
      const registry = tryAgentRuntime(this.agent)?.openSessions;
      const remaining = registry ? registry.delete(this) : 0;
      if (remaining === 0) this.observeOnly({ type: "session.closed", sessionId: this.id, runId: "" });
      this.closeSubscribers();
      this.openParent?.children.delete(this);
    }
  }

  async *stream(input: AgentInput, options: RunOptions & SubscribeOptions = {}): AsyncGenerator<AgentEvent> {
    assertRunOptionsShape(options, true);
    yield* this.ownedStream(options, (runOptions) => this.run(input, runOptions));
  }

  /** `stream` and `continueStream`: subscribe first, start one run, and yield only that run's events. */
  private async *ownedStream(
    options: RunOptions & SubscribeOptions,
    start: (runOptions: RunOptions) => Promise<RunResult>,
  ): AsyncGenerator<AgentEvent> {
    // `acrossRuns` has no effect here: this subscriber is the stream's own.
    const { maxQueuedEvents, overflow, acrossRuns: _acrossRuns, ...runOptions } = options;
    const subscriber = this.createSubscriber({ maxQueuedEvents, overflow });
    let runOwnedId: string | undefined;
    let settled = false;
    // This subscription is stream()'s own, so it does not depend on the run-end close: settling the
    // run closes it too, which also unblocks the consumer loop when the run fails before it ever
    // emits (a pre-flight validation rejection returns before run-end cleanup).
    const runPromise = start(runOptions).finally(() => {
      settled = true;
      subscriber.close();
    });
    try {
      for await (const event of subscriber) {
        if ("runId" in event && typeof event.runId === "string") {
          if (runOwnedId === undefined && event.type === "run.started") runOwnedId = event.runId;
          if (runOwnedId !== undefined && event.runId !== runOwnedId) continue;
        }
        yield event;
      }
      await runPromise;
    } finally {
      subscriber.close();
      if (subscriber.overflowed) {
        // Plan 228 Task 3: an overflow is the consumer falling behind, not stopping. The iterator throws
        // `SubscriberOverflowError` and the run settles on its own (its messages and ledger are stored).
        void runPromise.catch(() => undefined);
      } else if (!settled) {
        this.abort(new Error("stream consumer closed"));
        await runPromise.catch(() => undefined);
      }
    }
  }

  buildRunResult(input: {
    readonly runId: string;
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
    const final = finalAssistantMessage(this.history);
    // `final.text` comes from the stored (redacted) history, so `output` is redacted like `text`.
    const structured = input.structuredOutput ? parseStructuredOutput(final.text, input.structuredOutput) : undefined;
    return {
      sessionId: this.id,
      runId: input.runId,
      status: toRunResultStatus(input.status, input.stopReason),
      leafId: this.currentLeafId,
      text: final.text,
      content: final.content,
      message: final.message,
      messages: [...this.activeRunMessages],
      usage: input.usage,
      limit: input.limit,
      attribution: input.attribution,
      error: input.error,
      abortReason: input.abortReason,
      stopReason: input.stopReason,
      stopDetail: input.stopDetail,
      pending: input.interruption?.pendingDecisions,
      runState: input.runState,
      ...structured,
    };
  }

  async compact(options: CompactionOptions = {}): Promise<CompactionResult> {
    if (this.activeRun) throw new Error("Agent session already has an active run");
    // Same agent/run merge the auto trigger uses, so agent-level sizing and secrets apply here too.
    const merged = { ...(this.agent.config.compaction || {}), ...options };
    const result = await this.compactBranch(merged, undefined, merged.signal, "manual", this.agent.config.model);
    // Plan 091 T2: history changed, so a pre-compaction meter reading would overstate the context.
    this.activeInputMeter = undefined;
    return result;
  }

  abort(reason?: unknown): void {
    this.activeRun?.abort(reason);
  }

  async entries(): Promise<readonly SessionEntry[]> {
    const reader = this.branchReader();
    return reader
      ? getSessionBranchEntries(reader, { sessionId: this.id, leafId: this.currentLeafId }, this.branchReadOptions())
      : getSessionBranchEntries(await this.store.list(this.id), { leafId: this.currentLeafId });
  }

  async checkout(leafId?: string): Promise<void> {
    this.tipConflict = undefined;
    this.currentLeafId = leafId;
    this.branchPending = leafId !== undefined;
    this.invalidateSnapshot();
    await this.rebuildHistory();
    this.hydrateSessionLimits((await this.snapshot()).entries);
    await this.rehydrateState();
  }

  async messages(): Promise<readonly Message[]> {
    // The snapshot is rebuilt from stored entries (after `message.append`), so a `context.build` draft never shows here.
    return [...(await this.snapshot()).messages];
  }

  async fork(options: SessionForkOptions = {}): Promise<Session> {
    const leafId = options.at ?? this.currentLeafId;
    const reader = this.branchReader();
    const branch = reader
      ? await getSessionBranchEntries(reader, { sessionId: this.id, leafId }, this.branchReadOptions())
      : getSessionBranchEntries(await this.store.list(this.id), { leafId });
    const id = randomId("session");
    const remap = new Map<string, string>();
    const copied: SessionEntry[] = [];
    for (const entry of branch) {
      const parentId = entry.parentId ? remap.get(entry.parentId) : undefined;
      // A suspended run belongs to the session it suspended in, so the fork would resume someone else's run.
      if (entry.kind === "suspended_run") {
        if (parentId !== undefined) remap.set(entry.id, parentId);
        continue;
      }
      const nextId = randomId("entry");
      remap.set(entry.id, nextId);
      const { id: _oldId, parentId: _oldParentId, sessionId: _oldSessionId, ...rest } = entry;
      const data = entry.kind === "compaction" ? forkCompactionData(entry.data, remap, copied.length) : rest.data;
      // Plan 218.3 Task 4: each copy names the ids it had before (`sessionEntryForkedFrom`), so a package that cited
      // parent ids resolves them to the fork's copies.
      const metadata = forkedEntryMetadata(entry);
      const next = { ...rest, ...(data !== undefined ? { data } : {}), metadata, id: nextId, parentId, sessionId: id } as SessionEntry;
      copied.push(next);
    }
    // Plan 230 Task 5: one atomic batch when the store has it; otherwise one append at a time, removing the partial copy on failure.
    if (this.store.appendMany) await this.store.appendMany(copied);
    else await appendForkEntries(this.store, id, copied);
    const forked = new RuntimeAgentSession({
      agent: this.agent,
      id,
      store: this.store,
      leafId: copied.at(-1)?.id,
      metadata: this.metadata,
      ownership: this.scope,
      snapshotCacheTtlMs: this.snapshotCacheTtlMs,
    });
    // Resolved opened: package state is hydrated from the copied entries and `session.opened` has fired.
    const registry = tryAgentRuntime(this.agent)?.openSessions;
    registry?.add(forked);
    try {
      await forked.openResumedSession(rebuildSessionContext(copied, { leafId: copied.at(-1)?.id }));
    } catch (error) {
      registry?.delete(forked);
      throw error;
    }
    return forked;
  }

  /** Paged branch reads follow at most `ceilings.branchReadPages` pages (plan 239 Task 4). */
  private branchReadOptions(): { readonly maxPages: number } {
    return { maxPages: ceilingsOf(this.agent).branchReadPages };
  }

  private branchReader() {
    // ponytail: prefer readBranchPath when present (memory, SQLite, Postgres) so snapshot does
    // not list() the whole session. JSONL and other omitters fall back to list() + in-memory walk.
    const read = this.store.readBranchPath;
    return read ? (query: SessionBranchRead) => read.call(this.store, query) : undefined;
  }

  /** The agent's redactor, plus any value `credentials.resolve` returned (a package may resolve one mid-run). */
  runRedactor(base: SecretRedactor | undefined = this.agent.config.redactor): SecretRedactor | undefined {
    return tryAgentRuntime(this.agent)?.packages.redactor(base) ?? base;
  }

  resolveRunProvider(options: ResolvedRunOptions, skip = false): void {
    const model = options.model ?? this.agent.config.model;
    // A model-less agent has no provider to resolve; `turn()` fails `no_model` if a loop asks for one.
    if (!model || skip) return;
    // One resolution shared with `models.client` and `agent.models`: the run's model picks its provider, so a
    // fixed `AgentConfig.provider` never shadows a `RunOptions.model` on another id. A miss on every source
    // fails closed with `Unknown provider: ${model.provider}` before any provider turn.
    const runtime = tryAgentRuntime(this.agent);
    const provider = runtime?.packages.resolveProvider(model);
    if (!provider) throw new Error(`Unknown provider: ${model.provider}`);
    this.activeProvider = provider;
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

  /** `RunOptions.skills.only` names skills the agent has; checked before the run starts, and again at assembly. */
  private assertRunSkills(only: readonly string[]): void {
    const known = new Set(agentSkillSource(this.agent).map((skill) => skill.name));
    const unknown = only.filter((name) => !known.has(name));
    if (unknown.length > 0) throw new TypeError(`RunOptions.skills.only names unknown skills: ${unknown.slice(0, 8).join(", ")}`);
  }

  /**
   * `RunOptions.chargeTo` must be a kernel view of an open session of this agent that is an ancestor of this one by
   * links (plan 232 Task 2), or the session this one links to directly when that is another agent's (a delegate child
   * backed by a host-supplied agent). The walk follows open sessions only, bounded by `MAX_SESSION_LINK_DEPTH`.
   */
  private assertChargeTarget(view: SessionContext): void {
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
    this.dispatchEvent(event, this.activeRedactor);
  }

  /**
   * An event raised outside a run (a background task ending after the run did). `activeRedactor` is unset
   * then, so the agent's own redactor and the resolved secrets apply instead.
   */
  private emitBetweenRuns(event: AgentEvent): void {
    this.dispatchEvent(event, this.activeRedactor ?? this.runRedactor());
  }

  private redactBetweenRuns<T>(value: T): T {
    const redactor = this.activeRedactor ?? this.runRedactor();
    return redactor ? redactor.redact(value) : value;
  }

  /**
   * Session lifecycle events reach hooks and agent subscribers. A session stream stays what it was: its first event is still
   * the run's own, and nothing sees `session.opened` before `run.started`.
   */
  /** Plan 247 Task 2: `session.opened` for the first handle of an id only; a second handle hydrates silently. */
  private emitOpened(restored: boolean): void {
    const registry = tryAgentRuntime(this.agent)?.openSessions;
    // A handle the registry does not count (none today) emits as before and leaves the flag alone.
    if (registry && registry.countOf(this.id) > 0 && !registry.claimOpened(this.id)) return;
    this.observeOnly({ type: "session.opened", sessionId: this.id, runId: "", restored });
  }

  private observeOnly(event: AgentEvent): void {
    const redacted = redactAgentEvent(event, this.activeRedactor ?? this.runRedactor());
    this.observe(redacted);
    tryAgentRuntime(this.agent)?.emitAgentEvent?.(redacted);
  }

  private dispatchEvent(event: AgentEvent, redactor: SecretRedactor | undefined): void {
    const redacted = redactAgentEvent(event, redactor);
    for (const subscriber of this.subscribers) subscriber.push(redacted);
    this.observe(redacted);
    // Background work is agent-visible: a host watching `agent.subscribe()` sees it without a session stream.
    if (redacted.type.startsWith("background.")) tryAgentRuntime(this.agent)?.emitAgentEvent?.(redacted);

    this.recordToLedger(event, redacted);
  }

  /**
   * Observe hooks: every agent event is an observe hook (roadmap §2.4). The bus drops a failure of a
   * `hook.error` observer itself, so a failing error sink never re-enters here.
   */
  private observe(redacted: AgentEvent): void {
    this.hooks().observe(redacted.type, redacted);
  }

  private recordToLedger(event: AgentEvent, redacted: AgentEvent): void {
    if (this.activeLedger) {
      const record: AgentEventRecord = {
        id: randomId("event"),
        sessionId: event.sessionId ?? this.id,
        runId: event.runId,
        type: event.type,
        timestamp: new Date().toISOString(),
        event: redacted,
        redacted: Boolean(this.activeRedactor),
        ...this.activeOwnership,
      };
      const ledger = this.activeLedger;
      this.ledgerChain = this.ledgerChain.then(async () => {
        if (this.ledgerFailure) return;
        try {
          await ledger.appendEvent(redactRunLedgerRecord(record, this.activeRedactor));
        } catch (error) {
          this.ledgerFailure = error;
        }
      });
    }
  }

  /**
   * Run end (finish, suspension, or denial): closes the run-scoped subscribers only. Subscribers that
   * opted into `SubscribeOptions.acrossRuns` stay open for the next run of this session.
   */
  closeRunSubscribers(): void {
    for (const subscriber of this.subscribers) if (!subscriber.acrossRuns) subscriber.close();
  }

  closeSubscribers(): void {
    for (const subscriber of this.subscribers) subscriber.close();
    this.subscribers.clear();
  }

  async drainLedger(): Promise<void> {
    await this.ledgerChain;
    const failure = this.ledgerFailure;
    this.ledgerChain = Promise.resolve();
    this.ledgerFailure = undefined;
    if (failure) throw failure;
  }

  /** Register a `steer()` listener (the `RunController.steers()` wake-up); returns its unsubscribe. */
  onSteer(listener: () => void): () => void {
    this.steerListeners.add(listener);
    return () => {
      this.steerListeners.delete(listener);
    };
  }

  async applyPendingSteers(runId: string, _metadata: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<boolean> {
    if (this.pendingSteers.length === 0) return false;
    await this.drainSteers(runId, signal);
    return true;
  }

  /** Drain the steer queue through the `run.input` gate; returns the messages that survived it. */
  async drainSteers(runId: string, signal: AbortSignal): Promise<readonly Message[]> {
    const drained = this.pendingSteers.splice(0);
    this.pendingSteerBytes = 0;
    const kept: Message[] = [];
    for (const message of drained) {
      throwIfAborted(signal);
      // Mid-run steer passes the same `run.input` gate as run-start input: a handler that drops the
      // message removes it (it never enters history or the session store) and the run continues, while
      // `ctx.reject(reason)` fails the run closed.
      const steered = await this.hooks().transform("run.input", [message], { sessionId: this.id, runId });
      if (steered.length === 0) {
        this.emit({
          type: "package.event",
          sessionId: this.id,
          runId,
          package: "kernel",
          name: "steer.rejected",
          // Kernel-owned payloads are JSON-serializable but carry optional members, which `JsonValue`
          // does not admit structurally; the cast is the one place that boundary is crossed.
          data: {
            message: this.activeRedactor ? this.activeRedactor.redact(message) : message,
            record: { guardrail: "run.input", stage: "input", action: "block", reason: "run.input dropped the steered message" },
          } as unknown as JsonValue,
        });
        continue;
      }
      for (const survivor of steered) this.history.push(survivor);
      for (const survivor of steered) await this.appendMessage(survivor, runId);
      kept.push(...steered);
    }
    return kept;
  }

  async appendMessage(message: Message, runId: string): Promise<void> {
    // Host input and steering may carry tool calls the run did not ingest: their ids join the run's set.
    this.activeToolCallIds?.addMessages([message]);
    await this.appendEntry(createSessionEntry({ sessionId: this.id, parentId: this.currentLeafId, runId, kind: "message", message }));
  }

  async autoCompact(runId: string, options: ResolvedRunOptions, signal: AbortSignal, inputMessages: readonly Message[]): Promise<void> {
    const resolved = await this.resolveAutoCompact(runId, options, signal, undefined);
    if (!resolved) return;
    await this.compactBranchResilient(resolved, runId, signal, "auto", options.model ?? this.agent.config.model);
    const compacted = await this.snapshot();
    this.replaceHistory(withoutTrailingInput(compacted.messages, inputMessages));
  }

  async autoCompactTurn(runId: string, options: ResolvedRunOptions, signal: AbortSignal, turn: number): Promise<void> {
    const resolved = await this.resolveAutoCompact(runId, options, signal, turn);
    if (!resolved) return;
    await this.compactBranchResilient(resolved, runId, signal, "auto", options.model ?? this.agent.config.model);
  }

  /**
   * Compact because the provider rejected the request for size (plan 194 Task 3). The provider
   * already decided, so `compaction.when` is not consulted; a failure propagates so recovery can
   * fail closed with `ContextOverflowError` instead of retrying an oversized request.
   */
  async compactOverflow(runId: string, options: ResolvedRunOptions, signal: AbortSignal, inputMessages: readonly Message[]): Promise<void> {
    const compaction = mergeCompaction(this.agent.config.compaction, options.compaction) ?? {};
    await this.compactBranch(compaction, runId, signal, "overflow", options.model ?? this.agent.config.model);
    const compacted = await this.snapshot();
    this.replaceHistory(withoutTrailingInput(compacted.messages, inputMessages));
  }

  /**
   * Resolve the auto-compaction decision, or `undefined` when there is nothing to do. A
   * `compaction.when` handler votes `true`/`false` or abstains; the kernel trigger is the fallback
   * used only when every registered handler abstains (or none is registered). That trigger is
   * `compaction.trigger`, else `thresholdEntries`, else {@link DEFAULT_COMPACTION_TRIGGER} (plan 229
   * Task 4); `compaction: false` turns the kernel trigger off.
   */
  private async resolveAutoCompact(
    runId: string,
    options: ResolvedRunOptions,
    signal: AbortSignal,
    turn: number | undefined,
  ): Promise<CompactionOptions | undefined> {
    const agentCompaction = this.agent.config.compaction;
    const disabled = options.compaction === false || (options.compaction === undefined && agentCompaction === false);
    const compaction = mergeCompaction(agentCompaction, options.compaction);
    const usesDefault = !disabled && compaction?.trigger === undefined && compaction?.thresholdEntries === undefined;
    const hasWhen = this.hooks().has("compaction.when");
    if (disabled && !hasWhen) return undefined;
    const snapshot = await this.snapshot();
    // A branch that just compacted keeps its fresh summary: no second pass over the same entries.
    if (snapshot.entries.at(-1)?.kind === "compaction") return undefined;
    let estimated: number | undefined;
    // The branch (messages plus carried summaries) plus what the last main turn sent beside it: instructions,
    // rendered context blocks and tool declarations. Without that overhead a trigger set at a share of the input
    // cap fired late by the size of every block a package or host adds (a memory block, a retrieval), and the
    // provider's overflow did the compacting. At a run's start it is the previous turn's, the nearest measure.
    const estimateInputTokens = () =>
      (estimated ??=
        estimateAssemblyTokens(snapshot.messages) +
        snapshot.summaries.reduce((sum, summary) => sum + estimateTextTokens(summary), 0) +
        (this.requestOverheadTokens ?? 0));
    if (hasWhen) {
      // Tri-state: `true` compacts, `false` vetoes, and an abstention (`undefined`) falls through to
      // the configured trigger, so a handler with nothing to say cannot disable the host's gate.
      const decision = await this.hooks().decide("compaction.when", {
        sessionId: this.id,
        runId,
        messages: snapshot.messages,
        entryCount: snapshotTail(snapshot).branchLength,
        ...(turn === undefined ? {} : { turn }),
        estimatedTokens: estimateInputTokens(),
      });
      if (decision !== undefined) return decision.compact ? (compaction ?? {}) : undefined;
    }
    if (disabled) return undefined;
    const settings = compaction ?? {};
    const trigger = usesDefault ? DEFAULT_COMPACTION_TRIGGER : settings.trigger;
    // The host's spec carries `limits` only when the host wrote them; a `provider/model` ref is filled
    // from the provider catalog, read lazily here and never in `createAgent` (it can be a network call).
    const reads = trigger?.type === "input_ratio" || trigger?.type === "custom";
    const spec = reads ? await this.describeModelForCap(options.model ?? this.agent.config.model) : undefined;
    if (usesDefault) {
      try {
        resolveInputCap({}, spec);
      } catch {
        // No resolvable cap: no default trigger, and one note per agent. A configured trigger keeps failing loudly.
        this.noteNoDefaultTrigger(spec);
        return undefined;
      }
    }
    const compact = await resolveShouldCompact(trigger === undefined ? { thresholdEntries: settings.thresholdEntries } : { trigger }, {
      sessionId: this.id,
      entryCount: snapshotTail(snapshot).branchLength,
      ...(turn === undefined ? {} : { turn }),
      // Estimates of the request the run is about to send: the branch, its summaries and the last turn's overhead.
      estimateInputTokens,
      // The model-derived per-request cap (`contextWindow - maxOutputTokens - reserve`).
      resolveInputCapTokens: () => resolveInputCap({}, spec),
      metadata: settings.metadata,
      signal,
    });
    return compact ? settings : undefined;
  }

  /** `spec` with the provider catalog's `limits` filled in when the host wrote none (plan 229 Task 4). */
  private async describeModelForCap(spec: ModelSpec | undefined): Promise<ModelSpec | undefined> {
    if (!spec || spec.limits?.contextWindow !== undefined) return spec;
    const packages = tryAgentRuntime(this.agent)?.packages;
    return packages ? packages.describeModel(spec) : spec;
  }

  /** The model's input cap for sizing a compaction, or `undefined` when none resolves (plan 229 Task 5). */
  private async inputCapFor(model: ModelSpec | undefined): Promise<number | undefined> {
    try {
      return resolveInputCap({}, await this.describeModelForCap(model));
    } catch {
      return undefined;
    }
  }

  private noteNoDefaultTrigger(spec: ModelSpec | undefined): void {
    if (agentsNotedWithoutCap.has(this.agent)) return;
    agentsNotedWithoutCap.add(this.agent);
    const name = spec ? `${spec.provider}/${spec.model}` : "the agent's model";
    tryAgentRuntime(this.agent)?.packages.kernelNote(
      "info",
      `No automatic compaction: ${name} declares no context window. Set model limits or compaction.trigger.`,
    );
  }

  /**
   * Compact, falling back to continuing uncompacted with a `compaction_failed` event. The trigger
   * decision stays outside this seam: an unresolvable input cap is a host config error and must
   * fail loudly, while a summarizer/strategy failure is a runtime hiccup the run survives.
   */
  private async compactBranchResilient(
    options: CompactionOptions,
    runId: string | undefined,
    signal: AbortSignal | undefined,
    trigger: CompactionReason,
    model: ModelSpec | undefined,
  ): Promise<void> {
    try {
      await this.compactBranch(options, runId, signal, trigger, model);
    } catch (error) {
      this.emit({ type: "compaction.completed", sessionId: this.id, runId, trigger, error: errorToErrorInfo(error) });
    }
  }

  private async compactBranch(
    options: CompactionOptions,
    runId: string | undefined,
    signal: AbortSignal | undefined,
    trigger: CompactionReason,
    model: ModelSpec | undefined,
  ): Promise<CompactionResult> {
    throwIfAbortedSignal(signal);
    const snapshot = await this.snapshot();
    const entries = snapshot.entries;
    const tail = snapshotTail(snapshot);
    const inputCapTokens = await this.inputCapFor(model);
    const secrets = options.secrets ?? [];
    // The `compaction` slot owns the implementation (roadmap §2.5); `CompactionOptions` only sizes it.
    const compactor = this.slots().resolve("compaction", this.agent.config.slots?.compaction);
    const owner = this.slots().ownerOf("compaction", this.agent.config.slots?.compaction);
    const context = {
      sessionId: this.id,
      entries,
      keepRecentEntries: options.keepRecentEntries,
      ...(inputCapTokens === undefined ? {} : { inputCapTokens }),
      ...(options.maxSummaryChars === undefined ? {} : { maxSummaryChars: options.maxSummaryChars }),
      trigger,
      secrets,
      metadata: options.metadata,
      signal,
      // A package owner can read its own session (ledger, per-session knobs); a host or kernel compactor gets none.
      ...(owner === "host" || owner === "kernel" ? {} : { session: this.sessionContextFor(owner) }),
    };
    this.emit({ type: "compaction.started", sessionId: this.id, runId });
    let result = await compactor.compact(context);
    result = { ...result, summary: redactSecrets(result.summary, secrets) };
    const source = result.entries?.find((entry) => entry.kind === "compaction");
    const data = isCompactionEntryData(source?.data)
      ? keepNewestSessionLimits(entries, keepLinksEntry(entries, keepNewestRunCheckpoint(entries, source.data)))
      : undefined;
    const readLeafId = snapshot.leafId;
    const entry = await this.serialAppend(async () => {
      // Plan 230 Task 3: the checkpoint folds the branch the compactor read, so it is written only when the
      // entry lands on that branch's tip. Rebased onto a tip that moved meanwhile, it goes without one.
      const checkpoint = data && this.currentLeafId === readLeafId ? compactionCheckpoint(entries, data, tail) : undefined;
      const built = createSessionEntry({
        sessionId: this.id,
        parentId: this.currentLeafId,
        runId,
        kind: "compaction",
        summary: result.summary,
        data: checkpoint ? { ...data, checkpoint } : data,
      });
      await this.appendNow(built);
      return built;
    });
    const finalResult = { ...result, entries: [entry] };
    const throughIndex = data?.throughEntryId ? entries.findIndex((e) => e.id === data.throughEntryId) : -1;
    const entriesCompacted =
      throughIndex >= 0
        ? throughIndex + 1
        : resolveKeptStartIndex(entries, { keepRecentEntries: options.keepRecentEntries, inputCapTokens });
    this.emit({ type: "compaction.completed", sessionId: this.id, runId, summary: finalResult.summary, entriesCompacted, trigger });
    await this.rebuildHistory();
    return finalResult;
  }

  /**
   * Appends at the tip, one at a time. A `package_state` write from a hook or background task can overlap
   * the run's own append, and two appends from the same tip would orphan one of them. An entry made for
   * the tip it saw is rebased onto the tip it lands on.
   */
  async appendEntry(entry: SessionEntry): Promise<void> {
    const forTip = entry.parentId === this.currentLeafId;
    await this.serialAppend(() =>
      this.appendNow(forTip && entry.parentId !== this.currentLeafId ? { ...entry, parentId: this.currentLeafId } : entry),
    );
  }

  private serialAppend<T>(job: () => Promise<T>): Promise<T> {
    const run = this.appendTail.then(() => {
      // Before the job builds its entry, so the entry is made for the tip it lands on.
      this.settleTipConflict();
      return job();
    });
    this.appendTail = run.catch(() => undefined);
    return run;
  }

  /**
   * After a tip conflict, the conflicting run writes nothing more: every later append in it rethrows the
   * conflict. Outside that run, the session adopts the store's current leaf the conflict reported.
   */
  private settleTipConflict(): void {
    const conflict = this.tipConflict;
    if (!conflict) return;
    if (conflict.run !== undefined && conflict.run === this.activeRun) throw conflict.error;
    this.tipConflict = undefined;
    if (conflict.leafId !== undefined) this.currentLeafId = conflict.leafId;
    this.invalidateSnapshot();
  }

  /**
   * Plan 241 Task 9: the claim a resume makes on a suspension. Always a tip append, even after `checkout()`,
   * so a store with `tipCheck` admits one claim per suspension; a conflict means another resume claimed it.
   */
  private async appendClaim(entry: SessionEntry): Promise<void> {
    try {
      await this.serialAppend(() => this.appendNow({ ...entry, parentId: this.currentLeafId }, true));
    } catch (error) {
      if (isSessionAppendConflict(error)) {
        throw new AgentDecisionError("ERR_PRISM_DECISION_STALE", "suspension already claimed by another resume", { cause: error });
      }
      throw error;
    }
  }

  private async appendNow(entry: SessionEntry, forceTip = false): Promise<void> {
    // Entries carry the owning scope so a resume by id can fail closed across scopes.
    const scope = this.activeOwnership ?? this.scope;
    const stamp: Record<string, unknown> = {};
    for (const key of ["tenantId", "accountId", "userId"] as const) {
      if (scope?.[key] !== undefined && entry.metadata?.[key] === undefined) stamp[key] = scope[key];
    }
    const owned = Object.keys(stamp).length > 0 ? { ...entry, metadata: { ...entry.metadata, ...stamp } } : entry;
    const redacted = redactSessionEntry(owned, this.activeRedactor);
    const previousLeafId = this.currentLeafId;
    const cached = this.snapshotCache;
    // Plan 230 Task 2: an append at this session's own tip is linear; the first one after `checkout(leafId)` is a branch.
    const tip = previousLeafId !== undefined && (forceTip || !this.branchPending);
    try {
      await this.store.append(redacted, {
        expectedParentId: previousLeafId,
        idempotencyKey: this.activeIdempotencyKey,
        ...(tip ? { tip: true } : {}),
      });
    } catch (error) {
      this.invalidateSnapshot();
      if (tip && isSessionAppendConflict(error) && error.conflict.idempotencyDuplicate !== true) {
        this.tipConflict = { error, leafId: error.conflict.currentLeafId, run: this.activeRun };
      }
      throw error;
    }
    this.branchPending = false;
    this.currentLeafId = redacted.id;
    if (redacted.kind === "message" && redacted.message && this.activeRunId !== undefined) this.activeRunMessages.push(redacted.message);
    // Plan 210 Task 0.3: an append the store accepted on the cached tip extends the cache with one
    // detached copy instead of a branch re-read. It keeps its `expiresAt`, so `snapshot()` still
    // revalidates against the store at least once per TTL. Every other append invalidates.
    const extended =
      cached && this.snapshotCacheTtlMs > 0 && cached.generation === this.snapshotGeneration && cached.leafId === previousLeafId
        ? extendSnapshot(cached.value, structuredClone(redacted))
        : undefined;
    this.invalidateSnapshot();
    if (cached && extended)
      this.snapshotCache = { leafId: redacted.id, generation: this.snapshotGeneration, expiresAt: cached.expiresAt, value: extended };
  }

  invalidateSnapshot(): void {
    this.snapshotGeneration += 1;
    this.snapshotCache = undefined;
  }

  redact<T>(value: T): T {
    return this.activeRedactor?.redact(value) ?? value;
  }

  redactProviderRequest(request: ProviderRequest): ProviderRequest {
    return redactProviderRequest(request, this.activeRedactor);
  }

  /** Rebuild the live history from the branch; resolves the ids of calls the provider view repaired. */
  async rebuildHistory(): Promise<readonly string[]> {
    const snapshot = await this.snapshot();
    // Ids before a compaction are invisible to the walk, while package state may still hold them (plan 243 Task 2).
    if (this.activeToolCallIds && snapshot.entries.some((entry) => entry.kind === "compaction")) this.activeToolCallIds.assignAllCalls();
    return this.replaceHistory(snapshot.messages);
  }

  /**
   * Replace the live history in place. A mid-run compaction must never reassign `history`: the
   * active loop holds that array (`activeLoopHistory`), so a fresh array would silently drop every
   * later turn from the session view (run result text/content, tool narrowing) while the loop kept
   * appending to its own copy.
   */
  private replaceHistory(messages: readonly Message[]): readonly string[] {
    // The provider view answers calls the branch never answered (a 0.13.0 branch, a process that died);
    // the stored branch and `messages()` are untouched.
    // The walk also feeds the run's tool-call id set, which only grows (plan 243 Task 2).
    const repair = repairUnansweredToolCalls(messages, this.callsOwnedBySuspension(), this.activeToolCallIds);
    this.history.length = 0;
    this.history.push(...repair.messages);
    if (this.activeLoopHistory && this.activeLoopHistory !== this.history) {
      this.activeLoopHistory.length = 0;
      this.activeLoopHistory.push(...this.history);
    }
    return repair.repaired;
  }

  /**
   * Calls a suspension still owns: a resume (or a gated round in flight) settles them with their real
   * result, so the repair must not answer them. A fresh run has no `activeDurable`: starting it
   * abandons the suspension, so every unanswered call is repaired.
   */
  private callsOwnedBySuspension(): ReadonlySet<string> | undefined {
    const state = this.activeDurable?.state;
    const gated = this.activeGatedRound;
    const nested = this.activeNestedRound;
    if (!state && !gated?.size && !nested?.size) return undefined;
    const owned = new Set<string>([...(gated?.keys() ?? []), ...(nested?.keys() ?? [])]);
    for (const entry of state?.pendingCalls ?? []) owned.add(entry.call.id);
    if (state?.pending) owned.add(state.pending.call.id);
    for (const nested of state?.nestedRuns ?? []) owned.add(nested.toolCallId);
    return owned;
  }

  async snapshot(): Promise<SessionContextSnapshot> {
    // Outside the run that hit a tip conflict, read from the leaf the other writer left (plan 230 Task 2).
    if (this.tipConflict && (this.tipConflict.run === undefined || this.tipConflict.run !== this.activeRun)) this.settleTipConflict();
    const now = performance.now();
    const cached = this.snapshotCache;
    if (cached && cached.leafId === this.currentLeafId && cached.generation === this.snapshotGeneration) {
      if (cached.expiresAt > now) return cached.value;
      // An append or checkout during the `get` replaces the cache; that snapshot then rebuilds below.
      if ((await this.revalidateSnapshot(cached.value)) && this.snapshotCache === cached) {
        this.snapshotCache = { ...cached, expiresAt: now + this.snapshotCacheTtlMs };
        return cached.value;
      }
    }
    // Plan 230 Task 3: from the newest compaction on; its checkpoint stands for the branch before it.
    // The leaf and generation are read before the await: a concurrent append (a memory worker's record) may move
    // the tip while the branch is read, and the snapshot is then of the leaf asked for, cached under that leaf.
    const leafId = this.currentLeafId;
    const generation = this.snapshotGeneration;
    const value = await readSessionSnapshot(this.store, { sessionId: this.id, leafId }, this.branchReadOptions());
    if (leafId !== undefined && value.leafId !== leafId) throw new Error(`Unknown session leaf: ${leafId}`);
    this.snapshotCache = { leafId, generation, expiresAt: now + this.snapshotCacheTtlMs, value };
    return value;
  }

  /**
   * Plan 210 Task 0.3: an expired cache is renewed by one `store.get` of its tip instead of a branch
   * re-read. Entries are append-only and a session is deleted whole, so the branch under a tip that is
   * still stored, in this session, with the same parent and ownership stamps, cannot have changed.
   * TTL `0`, a store without `get`, or any mismatch answers `false`, and the caller rebuilds.
   */
  private async revalidateSnapshot(cached: SessionContextSnapshot): Promise<boolean> {
    const tip = cached.entries.at(-1);
    if (this.snapshotCacheTtlMs === 0 || !this.store.get || !tip || tip.id !== this.currentLeafId) return false;
    const stored = await this.store.get(tip.id);
    return (
      stored !== undefined &&
      stored.id === tip.id &&
      stored.sessionId === this.id &&
      stored.parentId === tip.parentId &&
      OWNERSHIP_SCOPE_KEYS.every((key) => stored.metadata?.[key] === tip.metadata?.[key]) &&
      entriesInScope([stored], this.scope)
    );
  }
}

/**
 * Plan 230 Task 3: the state a compaction entry carries for the branch before it, so a run reads the branch from
 * the compaction on. `entries` is the whole branch the compaction lands on.
 */
function compactionCheckpoint(
  entries: readonly SessionEntry[],
  data: CompactionEntryData,
  tail: ReturnType<typeof snapshotTail>,
): NonNullable<CompactionEntryData["checkpoint"]> {
  const keep = new Set(data.keepEntryIds ?? []);
  const throughIndex = data.throughEntryId === undefined ? -1 : entries.findIndex((entry) => entry.id === data.throughEntryId);
  const pinnedEntryIds = entries
    .slice(0, Math.max(0, throughIndex))
    .filter(
      (entry) =>
        keep.has(entry.id) &&
        ((entry.kind === "message" && entry.message) ||
          entry.kind === "run_checkpoint" ||
          entry.kind === "session_limits" ||
          sessionLinksOfEntry(entry) !== undefined),
    )
    .map((entry) => entry.id);
  return {
    version: 1,
    branchLength: tail.branchLength,
    packageState: foldPackageState(tail.entries, tail.packageState),
    externalState: foldExternalState(tail.entries, tail.externalState),
    pinnedEntryIds,
  };
}

/**
 * Plan 231 Task 3: the newest `run_checkpoint` before `throughEntryId` joins `keepEntryIds`, so a tail read still
 * returns it (the store pins kept entries) and the compaction checkpoint pins it. Only messages among kept entries
 * reach provider input, so the checkpoint never does.
 */
function keepNewestRunCheckpoint(entries: readonly SessionEntry[], data: CompactionEntryData): CompactionEntryData {
  const throughIndex = data.throughEntryId === undefined ? -1 : entries.findIndex((entry) => entry.id === data.throughEntryId);
  let newest: SessionEntry | undefined;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]!.kind === "run_checkpoint") {
      newest = entries[index];
      if (index >= throughIndex) return data;
      break;
    }
  }
  if (!newest || data.keepEntryIds?.includes(newest.id)) return data;
  return { ...data, keepEntryIds: [...(data.keepEntryIds ?? []), newest.id] };
}

/**
 * Plan 239 Task 8: the newest `session_limits` before `throughEntryId` joins `keepEntryIds`, so a tail read
 * still returns it and a reopened session recovers its counters across compaction.
 */
function keepNewestSessionLimits(entries: readonly SessionEntry[], data: CompactionEntryData): CompactionEntryData {
  const throughIndex = data.throughEntryId === undefined ? -1 : entries.findIndex((entry) => entry.id === data.throughEntryId);
  let newest: SessionEntry | undefined;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]!.kind === "session_limits") {
      newest = entries[index];
      if (index >= throughIndex) return data;
      break;
    }
  }
  if (!newest || data.keepEntryIds?.includes(newest.id)) return data;
  return { ...data, keepEntryIds: [...(data.keepEntryIds ?? []), newest.id] };
}

/**
 * Plan 232 Task 2: the session's links entry before `throughEntryId` joins `keepEntryIds`, so a tail read still returns
 * it (the checkpoint pins it) and a resumed child keeps its `depth` and parent. It is metadata, so it never reaches
 * provider input.
 */
function keepLinksEntry(entries: readonly SessionEntry[], data: CompactionEntryData): CompactionEntryData {
  const throughIndex = data.throughEntryId === undefined ? -1 : entries.findIndex((entry) => entry.id === data.throughEntryId);
  const links = entries.slice(0, Math.max(0, throughIndex)).find((entry) => sessionLinksOfEntry(entry) !== undefined);
  if (!links || data.keepEntryIds?.includes(links.id)) return data;
  return { ...data, keepEntryIds: [links.id, ...(data.keepEntryIds ?? [])] };
}

/**
 * A copied compaction's `data`, with its entry ids pointing at the fork's copies (plan 230 Task 5): `throughEntryId`,
 * `keepEntryIds`, the checkpoint's `pinnedEntryIds` and `branchLength` (the fork drops suspended runs), and the
 * compaction package's `firstKeptEntryId`. An id the fork did not copy is left as is; it names no entry of the fork.
 */
function forkCompactionData(data: unknown, remap: ReadonlyMap<string, string>, branchLength: number): unknown {
  if (!isCompactionEntryData(data)) return data;
  const id = (value: string) => remap.get(value) ?? value;
  const record = data as CompactionEntryData & { readonly firstKeptEntryId?: unknown };
  return {
    ...record,
    ...(record.throughEntryId !== undefined ? { throughEntryId: id(record.throughEntryId) } : {}),
    ...(record.keepEntryIds !== undefined ? { keepEntryIds: record.keepEntryIds.map(id) } : {}),
    ...(typeof record.firstKeptEntryId === "string" ? { firstKeptEntryId: id(record.firstKeptEntryId) } : {}),
    ...(record.checkpoint !== undefined
      ? { checkpoint: { ...record.checkpoint, branchLength, pinnedEntryIds: record.checkpoint.pinnedEntryIds.map(id) } }
      : {}),
  };
}

/**
 * Fork's fallback for a store without `appendMany`: one append at a time. On failure it removes what it wrote
 * through `deleteSession` and rethrows; when it cannot, the error names the partial session.
 */
async function appendForkEntries(store: SessionStore, sessionId: string, entries: readonly SessionEntry[]): Promise<void> {
  let written = 0;
  try {
    for (const entry of entries) {
      await store.append(entry);
      written += 1;
    }
  } catch (error) {
    if (written === 0) throw error;
    const removed = store.deleteSession ? await store.deleteSession(sessionId).catch(() => false) : false;
    if (removed) throw error;
    throw new Error(
      `session fork failed after ${written} of ${entries.length} entries; partial session ${sessionId} was left in the store`,
      {
        cause: error,
      },
    );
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

/** Each kernel `SessionContext` view and the session behind it, so `RunOptions.chargeTo` resolves to a session. */
const viewSessions = new WeakMap<SessionContext, RuntimeAgentSession>();

function findOpenSession(open: Iterable<unknown> | undefined, id: string): RuntimeAgentSession | undefined {
  for (const session of open ?? []) if (session instanceof RuntimeAgentSession && session.id === id) return session;
  return undefined;
}

/** The owner keys a scope stamps on an entry (`appendNow` does the same for a run's appends). */
function ownershipStamp(scope: OwnershipScope | undefined): Record<string, string> | undefined {
  const stamp: Record<string, string> = {};
  for (const key of ["tenantId", "accountId", "userId"] as const) {
    const value = scope?.[key];
    if (typeof value === "string") stamp[key] = value;
  }
  return Object.keys(stamp).length > 0 ? stamp : undefined;
}
