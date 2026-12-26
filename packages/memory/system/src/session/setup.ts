/**
 * The session tiers' setup (`stm`, with `rehearsal` as a pass of its background flush): the per-session
 * toggle, the background pass, the ledger, the session tier of `memory.recall`, the context block, the compaction slot, the
 * `memory:session*` commands, and Rehearsal's `memory:rehearse` and `memory:episode:end` with the dispose pass. The package root imports this module only when `stm` is on, so a host without the session
 * tiers loads none of it (plan 216 Task 6).
 */
import {
  type JsonObject,
  type JsonValue,
  type ModelClient,
  type ModelConfig,
  type ModelRef,
  type PackageAPI,
  type SessionContext,
} from "@arnilo/prism";

import { resolveMemoryWorkerLimits } from "@arnilo/prism-memory-system/core";

import { type MemorySystemComponents, MemorySystemError } from "../components.js";
import type { MemorySystemConfig } from "../config.js";
import type { LtmRehearsalPort } from "../ltm/rehearsal-write.js";
import { readRecallIds, type SessionIdRecall, type SessionRecall, withoutEmptyRecallArgs } from "../recall-surface.js";
import { createObservationalMemoryCommands } from "./commands.js";
import { createObservationalCompactor } from "./compactor.js";
import {
  type CompactionTriggerPoint,
  resolveCompactionThreshold,
  resolveKeepRecentTokens,
  resolveMemorySystemConfig,
  resolveModelInputCap,
  resolveWorkerOutputTokens,
} from "./config.js";
import { createCompactionContextCache } from "./context-cache.js";
import { keptTailStartMessages } from "./cut.js";
import { createEventRecorder } from "./events.js";
import { createObservationalFlush, type ObservationalWorkerKind } from "./flush.js";
import { linkSession } from "./links.js";
import { answerSessionRecall, createSessionRecall, createSessionRecallTool } from "./recall-tool.js";
import { createScopeStore, type PreparedScope } from "./scope.js";
import {
  MEMORY_SESSION_READER_SERVICE,
  MemorySessionLinkError,
  type MemorySessionLinkOptions,
  type MemorySessionLinkResult,
  type MemorySessionObserveOptions,
  type MemorySessionObserveResult,
  type MemorySessionReader,
  type MemorySessionRecallOptions,
  type MemorySessionRecallRecord,
  type MemorySessionRecallResult,
  type MemorySessionRecordOptions,
  type MemorySessionRecordResult,
  resolveSourceSettings,
} from "./sources.js";
import {
  initialObservationalMemoryState,
  ledgerOf,
  readObservationalMemoryState,
  SESSION_LEDGER_KEY,
  SESSION_STATE_KEY,
  storedModelRef,
} from "./state.js";
import { estimateMessageTokens } from "./tokens.js";
import {
  EPISODE_ENDED,
  type EpisodeEndedData,
  isMemoryId,
  MAX_NOTES_RECALLED,
  NOTES_RECALLED,
  type NotesRecalledData,
  REHEARSAL_RECORDED,
  type RehearsalRecordedData,
  type RehearsalReport,
} from "./types.js";

/** What the session tiers hand the `memory.system` service. */
export interface SessionTiers {
  setScope(session: SessionContext, text: string): Promise<PreparedScope>;
  /** One Rehearsal pass now; `undefined` while the `rehearsal` component is off. */
  readonly rehearse?: (session: SessionContext) => Promise<RehearsalReport>;
  /** Ends the episode: the Rehearsal pass when it is on, then the end record. */
  endEpisode(session: SessionContext): Promise<RehearsalReport | undefined>;
  /** The session tier `memory.recall` reads through (plan 219 Task 4). */
  readonly recall: SessionRecall;
  /** Links or unlinks a session (plan 260.2 Task 4). Throws `MemorySessionLinkError`. */
  link(session: SessionContext, options: MemorySessionLinkOptions): Promise<MemorySessionLinkResult>;
  /** One pass now over the session and its linked sessions. Throws `MemorySessionLinkError` (`session_memory_off`) only. */
  observe(session: SessionContext, options?: MemorySessionObserveOptions): Promise<MemorySessionObserveResult>;
  /** Records a host event for the next pass (plan 260.2 Task 5). Throws `MemorySessionLinkError`. */
  record(session: SessionContext, options: MemorySessionRecordOptions): Promise<MemorySessionRecordResult>;
  /**
   * The session tier of `memory.recall`, run by the host (plan 260.2 Task 6): the tool's text, plus each id's record.
   * Throws `MemorySessionLinkError` (`session_memory_off`, `invalid_input`).
   */
  hostRecall(session: SessionContext, options: MemorySessionRecallOptions): Promise<MemorySessionRecallResult>;
}

export interface SessionTiersOptions {
  /**
   * Register the session-only `memory.recall` (read-only). `true` when long-term memory registered no `memory.recall`
   * of its own, so an `ltm: false` profile keeps recall; with long-term memory on, its tool reads this tier.
   */
  readonly recallTool: boolean;
}

/** Sessions the dispose pass keeps track of; the oldest is forgotten past this many. */
const MAX_DISPOSE_SESSIONS = 64;

export function setupSessionTiers(
  prism: PackageAPI<MemorySystemConfig>,
  components: MemorySystemComponents,
  ltm?: LtmRehearsalPort,
  options: SessionTiersOptions = { recallTool: true },
): SessionTiers {
  const config = resolveMemorySystemConfig(prism.config ?? {}, components);
  const state = prism.state.session<JsonObject>(SESSION_STATE_KEY, initialObservationalMemoryState(config.enabled));
  const log = prism.state.log<JsonValue>(SESSION_LEDGER_KEY);
  const contextCache = createCompactionContextCache(log, config);
  const read = (session: SessionContext) => readObservationalMemoryState(state.get(session));
  const sourceSettings = resolveSourceSettings(prism.config?.sources);
  // The host's reader (plan 260.2), resolved at each call: a host package listed after this one is visible.
  const reader = () => prism.services.consume<MemorySessionReader>(MEMORY_SESSION_READER_SERVICE);

  const status = (session: SessionContext, extra: { inFlight: boolean; lastError?: string }) => {
    const ledger = ledgerOf(log.entries(session));
    prism.events.emit("memory.session.status", {
      enabled: read(session).enabled,
      contextMode: contextCache.mode(session),
      observations: ledger.observations.length,
      inFlight: extra.inFlight,
      ...(extra.lastError === undefined ? {} : { lastError: extra.lastError }),
    });
  };

  // The secret set the kernel hands the compaction slot, kept per session (bounded) so every worker
  // call of a later background pass carries it too. Branch entries are already redacted at append.
  const secrets = createSessionSecrets();
  // The episode scope (plan 218 Task 1): set by `memory:scope`, `scope.text` or `memory.system.setScope()`; read by the
  // Rehearsal request only.
  const scope = createScopeStore({
    state,
    log,
    maxBytes: config.scope.maxBytes,
    ...(config.scope.text ? { fallback: config.scope.text } : {}),
    secretsFor: (session) => secrets.get(session.id),
  });
  const flush = createObservationalFlush({
    log,
    config,
    readState: read,
    scopeFor: (session) => scope.get(session),
    secretsFor: (session) => secrets.get(session.id),
    clientFor: (session, kind) => clientFor(prism, config, read(session), session, kind),
    onStatus: status,
    writer: () => ltm,
    onRehearsal: (_session, report) => prism.events.emit("memory.rehearsal.completed", report as unknown as JsonObject),
    sources: {
      settings: sourceSettings,
      reader,
      onObserved: (_session, report) =>
        prism.events.emit("memory.session.sources.observed", {
          source: { kind: "session", label: report.label },
          entries: report.entries,
          observations: report.observations,
          cutEntries: report.cutEntries,
          pending: report.pending,
        }),
      onEventsObserved: (_session, report) =>
        prism.events.emit("memory.session.sources.observed", {
          source: { kind: "event", label: report.label },
          entries: report.entries,
          observations: report.observations,
          cutEntries: report.cutEntries,
          pending: report.pending,
        }),
    },
  });
  const maxErrorBytes = resolveMemoryWorkerLimits(config.worker).maxErrorBytes;
  const link = (session: SessionContext, options: MemorySessionLinkOptions) =>
    linkSession(
      { log, settings: sourceSettings, enabled: (s) => read(s).enabled, reader, secretsFor: (s) => secrets.get(s.id), maxErrorBytes },
      session,
      options,
    );
  // `memory:session:record` (plan 260.2 Task 5): a host event, observed by the next observe or turn pass.
  const record = createEventRecorder({
    log,
    settings: sourceSettings,
    enabled: (session) => read(session).enabled,
    secretsFor: (session) => secrets.get(session.id),
    onRefused: (session) => {
      flush.events.get(session.id).refused += 1;
    },
  });
  // `memory:session:observe` (plan 260.2 Task 4): the session's own pass as a turn runs it, then every active linked
  // session. Without `wait` it runs in the background; a pass in flight runs one more pass, with the linked sessions.
  const observe = async (session: SessionContext, options: MemorySessionObserveOptions = {}): Promise<MemorySessionObserveResult> => {
    if (!read(session).enabled) throw new MemorySessionLinkError("session_memory_off", "session memory is off for this session");
    if (flush.status(session.id).inFlight) {
      await flush.flush(session, { sources: true });
      return { skipped: "in_flight" };
    }
    if (options.wait !== true) {
      session.background("memory.session.observe", (signal) => flush.flush(session, { signal, sources: true }));
      return { started: true };
    }
    try {
      const result = await flush.flush(session, { sources: true });
      if (result.skipped) return { skipped: result.skipped };
      return {
        observations: result.observations,
        sources: result.sources ?? [],
        ...(result.events?.length ? { events: result.events } : {}),
      };
    } catch (error) {
      return { error: flush.status(session.id).lastError ?? (error instanceof Error ? error.message : "pass failed") };
    }
  };

  // Rehearsal's entry points (plan 219 Task 2). A session with turns since its last episode end gets one bounded
  // best-effort pass on dispose, which ends its episode (owner, 2026-11-30, gate M-3 smoke: a disposed session has
  // ended); a pass that fails or times out is recorded as skipped.
  const unended = new Map<string, SessionContext>();
  const rehearse = config.rehearsal.enabled
    ? (session: SessionContext, trigger: "command" | "api" = "api") => flush.rehearse(session, { trigger })
    : undefined;
  const endEpisode = async (session: SessionContext): Promise<RehearsalReport | undefined> => {
    unended.delete(session.id);
    if (config.rehearsal.enabled) return flush.rehearse(session, { trigger: "episode_end", episodeEnd: true });
    await recordEpisodeEndOnly(session);
    return undefined;
  };
  const recordEpisodeEndOnly = async (session: SessionContext): Promise<void> => {
    const entries = await session.entries();
    const current = scope.get(session);
    const ended: EpisodeEndedData = {
      type: EPISODE_ENDED,
      at: new Date().toISOString(),
      ...(entries.at(-1) === undefined ? {} : { entryId: entries.at(-1)!.id }),
      ...(current ? { scopeHash: current.hash } : {}),
    };
    await log.append(session, ended as unknown as JsonValue);
  };
  if (config.rehearsal.enabled) {
    prism.onDispose(async () => {
      const sessions = [...unended.values()];
      unended.clear();
      for (const session of sessions) await disposePass(session);
    });
  }
  const disposePass = async (session: SessionContext): Promise<void> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        controller.abort(new Error("rehearsal.disposeTimeoutMs reached"));
        resolve("timeout");
      }, config.rehearsal.disposeTimeoutMs);
    });
    let skipped: "timeout" | "error" | undefined;
    try {
      // An episode end: STM covers the unscanned tail, Rehearsal judges with the episode-end rules (protections,
      // write_episode) and `memory.session.episode.ended` is recorded, all inside `rehearsal.disposeTimeoutMs`.
      const outcome = await Promise.race([
        flush.rehearse(session, { trigger: "dispose", episodeEnd: true, signal: controller.signal }),
        timeout,
      ]);
      if (outcome === "timeout") skipped = "timeout";
    } catch {
      skipped = controller.signal.aborted ? "timeout" : "error";
    } finally {
      clearTimeout(timer);
    }
    if (skipped === undefined) return;
    const report = skippedReport(config.rehearsal.policy, skipped);
    try {
      const record: RehearsalRecordedData = { type: REHEARSAL_RECORDED, at: new Date().toISOString(), report };
      await log.append(session, record as unknown as JsonValue);
    } catch {
      // Best effort: the session store may already be closed.
    }
    prism.events.emit("memory.rehearsal.completed", report as unknown as JsonObject);
  };

  // --- tools: the session tier answers only while the session's toggle is on (plan 219 Task 4: one recall surface).
  const recall: SessionRecall = {
    ...createSessionRecall({
      ...config.recallLimits,
      secretsFor: (sessionId) => secrets.get(sessionId),
      enabled: (session) => read(session).enabled,
      reader,
    }),
    // Long-term notes this session used (plan 219 Task 5): one record per channel per call, ids not yet recorded only.
    async recordNotes(session, via, noteIds) {
      if (!read(session).enabled) return;
      const known = new Set(
        (ledgerOf(log.entries(session)).recalledNotes ?? []).flatMap((note) => (note.via[via] === undefined ? [] : [note.id])),
      );
      const fresh = [...new Set(noteIds)].filter((id) => isMemoryId(id) && !known.has(id)).slice(0, MAX_NOTES_RECALLED);
      if (fresh.length === 0) return;
      const entries = await session.entries();
      const record: NotesRecalledData = {
        type: NOTES_RECALLED,
        at: new Date().toISOString(),
        via,
        noteIds: fresh,
        ...(entries.at(-1) === undefined ? {} : { entryId: entries.at(-1)!.id }),
      };
      await log.append(session, record as unknown as JsonValue);
    },
    defersCandidateUse: (session) => config.rehearsal.enabled && ltm !== undefined && read(session).enabled,
    scope: (session) => scope.get(session)?.text,
  };
  if (options.recallTool) prism.tools.register(createSessionRecallTool(recall), { when: (session) => read(session).enabled });
  // `memory:session:recall` and `memory.system.recall()` (plan 260.2 Task 6): the same answer, read-only.
  const hostRecall = async (session: SessionContext, recallOptions: MemorySessionRecallOptions): Promise<MemorySessionRecallResult> => {
    if (!read(session).enabled) throw new MemorySessionLinkError("session_memory_off", "session memory is off for this session");
    const args = withoutEmptyRecallArgs(recallOptions as unknown as JsonObject);
    return hostRecallAnswer(await answerSessionRecall(recall, session, args), args);
  };

  prism.hooks.on("compaction.completed", (event, context) => {
    if (event.error || !context.session) return;
    if (read(context.session).enabled) contextCache.completed(context.session);
    else contextCache.forget(context.session);
  });
  prism.hooks.on("context.build", async (draft, context) => {
    const session = context.session;
    if (!session || !read(session).enabled) return undefined;
    const blocks = await contextCache.blocks(session);
    if (!blocks.length) return undefined;
    return { ...draft, context: [...(draft.context ?? []), ...blocks] };
  });

  // --- observation: a tracked background pass after each turn. The pass itself decides whether a
  // threshold is crossed, so the handler pays one synchronous state read and nothing else.
  prism.hooks.on("turn.completed", (_event, context) => {
    const session = context.session;
    if (!session || !read(session).enabled) return;
    if (config.rehearsal.enabled) {
      unended.delete(session.id);
      unended.set(session.id, session);
      const oldest = unended.keys().next();
      if (unended.size > MAX_DISPOSE_SESSIONS && !oldest.done) unended.delete(oldest.value);
    }
    session.background("memory.session.observe", (signal) => flush.flush(session, { signal }));
  });

  // --- compaction (plan 218.3 Task 2): session memory is the agent's compaction system unless the host turns it off.
  if (config.context.compaction) setupSessionCompaction(prism, config, { log, read, secrets, flush });

  // --- commands.
  for (const command of createObservationalMemoryCommands({
    log,
    state,
    config,
    flush,
    scope,
    contextMode: async (session) => {
      await contextCache.blocks(session);
      return contextCache.mode(session);
    },
    onStatus: (session) => status(session, { inFlight: flush.status(session.id).inFlight }),
    sources: { link, observe, record, recall: hostRecall },
    labelBytes: sourceSettings.labelBytes,
    ...(rehearse ? { rehearse: (session: SessionContext) => rehearse(session, "command") } : {}),
    endEpisode,
  })) {
    prism.commands.register(command);
  }
  return {
    setScope: (session, text) => scope.set(session, text),
    ...(rehearse ? { rehearse: (session: SessionContext) => rehearse(session, "api") } : {}),
    endEpisode,
    recall,
    link,
    observe,
    record,
    hostRecall,
  };
}

/**
 * The host's form of a session recall answer (plan 260.2 Task 6): the tool's text, and for `ids` each requested id in the
 * order asked, with the source of a record from a linked session or a recorded event.
 */
function hostRecallAnswer(value: { readonly text: string } & Record<string, unknown>, args: JsonObject): MemorySessionRecallResult {
  if (value.reason === "invalid_request") throw new MemorySessionLinkError("invalid_input", value.text);
  const answered = value as {
    readonly text: string;
    readonly found?: boolean;
    readonly records?: readonly SessionIdRecall[];
    readonly nextOffset?: number;
  };
  let records: MemorySessionRecallRecord[] | undefined;
  if (answered.records !== undefined) {
    const found = new Map(answered.records.map((record) => [record.id, record]));
    records = (readRecallIds(args) ?? []).map((id): MemorySessionRecallRecord => {
      const record = found.get(id);
      if (!record) return { id, found: false };
      const source = record.observation?.source;
      return { id, found: true, ...(source ? { source: { kind: source.kind, label: source.label } } : {}) };
    });
  }
  return {
    found: answered.found === true,
    text: answered.text,
    ...(records ? { records } : {}),
    ...(typeof answered.nextOffset === "number" ? { nextOffset: answered.nextOffset } : {}),
  };
}

/** The report a dispose pass that did not finish records. */
function skippedReport(policy: RehearsalReport["policy"], skipped: "timeout" | "error"): RehearsalReport {
  return {
    trigger: "dispose",
    policy,
    judged: 0,
    retained: 0,
    released: 0,
    undecided: 0,
    written: {},
    rejected: {},
    protectedRefusals: 0,
    durableSkipped: 0,
    durableUndecided: 0,
    tokensBefore: 0,
    tokensAfter: 0,
    targetTokens: 0,
    targetUnmet: false,
    modelCalls: 0,
    cueTokens: 0,
    skipped,
  };
}

/**
 * The service every compaction system provides (`{ name }`), so two never run in one agent: the second fails at agent
 * creation, whichever loads first. `@arnilo/prism-extensions/compaction` provides it as `llm-compaction`.
 */
export const COMPACTION_SYSTEM_SERVICE = "compaction.system";
/** The service `@arnilo/prism-extensions/context-engineering` provides while `fold` or `attention` is on. */
export const CONTEXT_FOLD_SERVICE = "context.fold";

/** Sessions whose loop state is kept; the oldest is forgotten past this many. */
const MAX_LOOP_SESSIONS = 1_024;

/**
 * Session memory as the compaction system: the `compaction` slot, and a vote that answers every check of a session with
 * memory on, on two triggers. A check with a turn is mid-loop; a run-start check (no turn) is between loops, unless the
 * run resumes a suspended loop or continues an unfinished one (`run.started` carries `resumed` / `continued`), which is
 * still the same loop. The vote reads one per-session flag and compares the kernel's estimate (history plus summaries:
 * no system prompt, tools or context blocks) with a threshold from the model's declared window: no model call, no store
 * read. A session with memory off is compacted by the kernel default at the kernel's trigger.
 */
function setupSessionCompaction(
  prism: PackageAPI<MemorySystemConfig>,
  config: ReturnType<typeof resolveMemorySystemConfig>,
  deps: {
    log: Parameters<typeof createObservationalCompactor>[0]["log"];
    read: (session: SessionContext) => { readonly enabled: boolean };
    secrets: ReturnType<typeof createSessionSecrets>;
    flush: ReturnType<typeof createObservationalFlush>;
  },
): void {
  const other = prism.services.consume<{ readonly name?: string }>(COMPACTION_SYSTEM_SERVICE);
  if (other !== undefined)
    throw new MemorySystemError(
      "memory_system_compaction_conflict",
      `session memory is the compaction system (context.compaction), but "${other.name ?? "another package"}" is one too; ` +
        "list only one, or set context.compaction: false",
    );
  if (prism.services.consume(CONTEXT_FOLD_SERVICE) !== undefined)
    throw new MemorySystemError(
      "memory_system_compaction_conflict",
      "session memory is the compaction system (context.compaction), so context-engineering fold and attention must be off; " +
        "turn them off, or set context.compaction: false",
    );
  prism.services.provide(COMPACTION_SYSTEM_SERVICE, Object.freeze({ name: "session-memory" }));

  const inLoop = new Map<string, boolean>();
  // The point of each session's last vote, so the compaction it asks for cuts by that point's rule (Task 3).
  const votedAt = new Map<string, CompactionTriggerPoint>();
  const remember = <T>(map: Map<string, T>, id: string, value: T) => {
    map.delete(id);
    map.set(id, value);
    const oldest = map.keys().next();
    if (map.size > MAX_LOOP_SESSIONS && !oldest.done) map.delete(oldest.value);
  };
  // Sessions with a run in flight: a manual compaction there is mid-loop, between runs it is between loops.
  const active = new Map<string, true>();
  prism.hooks.on("run.started", (event, context) => {
    const id = context.session?.id ?? event.sessionId;
    remember(inLoop, id, event.resumed === true || event.continued === true);
    remember(active, id, true);
  });
  const settled = (event: { readonly sessionId?: string }, context: { readonly session?: SessionContext }) => {
    const id = context.session?.id ?? event.sessionId;
    if (id !== undefined) active.delete(id);
  };
  prism.hooks.on("run.completed", settled);
  prism.hooks.on("run.failed", settled);
  prism.hooks.on("run.suspended", settled);
  prism.hooks.on("compaction.when", (payload, context) => {
    const session = context.session;
    if (!session || !deps.read(session).enabled) return undefined;
    const point = payload.turn !== undefined || inLoop.get(session.id) === true ? "mid-loop" : "between-loops";
    remember(votedAt, session.id, point);
    const threshold = resolveCompactionThreshold(config.context, session.model, point);
    if ((payload.estimatedTokens ?? 0) < threshold) return { compact: false };
    // Avoid `nothing_to_compact` event noise when every active message belongs to the kept tail, while still letting
    // Task 5's mid-loop oversized-entry decline report `oversized_entry` once before the provider rejects.
    const cap = resolveModelInputCap(session.model);
    const messages = payload.messages ?? [];
    const cut = keptTailStartMessages(messages, { point, keepRecentTokens: resolveKeepRecentTokens(config.context, cap) });
    if (cut > 0) return { compact: true };
    if (point === "mid-loop" && cap !== undefined) {
      const roundStart = keptTailStartMessages(messages, { point: "mid-loop", keepRecentTokens: 0 });
      if (messages.slice(roundStart).some((message) => estimateMessageTokens(message) > cap)) return { compact: true };
    }
    return { compact: false };
  });
  prism.slots.compaction.provide(
    createObservationalCompactor({
      log: deps.log,
      config,
      fallback: prism.slots.compaction.default,
      isEnabled: (session) => deps.read(session).enabled,
      cover: (session, entryId, signal) => deps.flush.flush(session, { coverThrough: entryId, ...(signal ? { signal } : {}) }),
      // An automatic compaction follows a vote and cuts by its point; an overflow is mid-loop; a manual one is mid-loop
      // while a run is in flight and between loops otherwise.
      pointFor: (session, trigger) =>
        trigger === "auto"
          ? (votedAt.get(session.id) ?? "mid-loop")
          : trigger === "overflow" || active.has(session.id)
            ? "mid-loop"
            : "between-loops",
      onSecrets: (session, values) => deps.secrets.add(session.id, values),
    }),
  );
}

/** Sessions whose secret set is kept; the oldest is forgotten past this many. */
const MAX_SECRET_SESSIONS = 256;

function createSessionSecrets() {
  const sets = new Map<string, Set<string>>();
  return {
    get: (sessionId: string): readonly string[] => [...(sets.get(sessionId) ?? [])],
    add(sessionId: string, values: readonly (string | undefined)[]): void {
      const set = sets.get(sessionId) ?? new Set<string>();
      for (const value of values) if (value) set.add(value);
      sets.delete(sessionId);
      sets.set(sessionId, set);
      const oldest = sets.keys().next();
      if (sets.size > MAX_SECRET_SESSIONS && !oldest.done) sets.delete(oldest.value);
    },
  };
}

/**
 * The worker model call: the per-session `memory:session:model` ref, else the config's, else the session model.
 * The provider and its key come from the kernel, so the package holds no credential.
 */
function clientFor(
  prism: PackageAPI<MemorySystemConfig>,
  config: ReturnType<typeof resolveMemorySystemConfig>,
  sessionState: { readonly stmModel?: JsonValue },
  session: SessionContext,
  kind: ObservationalWorkerKind,
): ModelClient {
  const ref: ModelRef | undefined =
    kind === "observer" ? (storedModelRef(sessionState.stmModel) ?? config.stm.model) : config.rehearsal.model;
  return withOutputReserve(
    prism,
    prism.models.client(ref ?? session.model),
    (kind === "observer" ? config.stm : config.rehearsal).outputTokens,
  );
}

/**
 * The worker's output reserve (plan 219.2 Task 2): every call asks for `outputTokens`, lowered to the model's declared
 * output limit. A `provider/model` ref carries no limit of its own, so the limit is read from the provider's
 * description (`resolve`) on the first call; the model ref's own `maxTokens` is replaced.
 */
function withOutputReserve(prism: PackageAPI<MemorySystemConfig>, base: ModelClient, outputTokens: number): ModelClient {
  const budgeted = (model: ModelConfig): ModelConfig => ({
    ...model,
    parameters: { ...model.parameters, maxTokens: resolveWorkerOutputTokens(outputTokens, model) },
  });
  let reserved: Promise<ModelClient> | undefined;
  const client = (): Promise<ModelClient> =>
    (reserved ??= (async () => {
      const resolved = (await base.resolve?.()) ?? base.model;
      return prism.models.client(budgeted({ ...base.model, ...(resolved.limits ? { limits: resolved.limits } : {}) }));
    })());
  return {
    model: budgeted(base.model),
    ...(base.resolve ? { resolve: async () => budgeted((await base.resolve!()) ?? base.model) } : {}),
    async *generate(request, options) {
      yield* (await client()).generate(request, options);
    },
  };
}
