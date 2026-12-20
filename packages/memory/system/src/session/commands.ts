/**
 * The package's session commands: `memory:session` (toggle), `memory:session:model` (worker models),
 * `memory:session:status` (counts), `memory:session:view` (the rendered ledger, filtered with arguments; plan 260.2 Task 7), `memory:scope` (the episode scope),
 * Rehearsal's `memory:rehearse` (a pass now) and `memory:episode:end` (end the episode; plan 219 Task 2), and the linked
 * sessions' `memory:session:link` and `memory:session:observe` (plan 260.2 Task 4), the recorded events'
 * `memory:session:record` (Task 5) and the host-run `memory:session:recall` (Task 6).
 *
 * Every command acts on `context.session`; without one it answers with a named refusal instead of
 * throwing, so a host listing commands without a session (conformance, `doctor`) sees data, not a crash.
 */

import type {
  JsonObject,
  JsonSchema,
  JsonValue,
  ModelRef,
  PackageCommand,
  PackageCommandContext,
  SessionContext,
  SessionLog,
  SessionState,
} from "@arnilo/prism";
import { analyzeLexical } from "@arnilo/prism-memory-system/core";

import { MAX_RECALL_IDS, SESSION_RECALL_PARAMETERS } from "../recall-surface.js";
import type { ResolvedMemorySystemConfig } from "./config.js";
import { pendingEvents } from "./events.js";
import type { ObservationalFlush } from "./flush.js";
import type { ObservationalMemoryLedger } from "./ledger.js";
import { activeObservations } from "./ledger.js";
import { sourceStatusRows } from "./links.js";
import { HARD_MAX_RENDERED_MEMORY_BYTES } from "./memory-bounds.js";
import { recordCoverage } from "./recall.js";
import { renderObservationalMemory, renderObservationalMemoryView } from "./render.js";
import type { ScopeStore } from "./scope.js";
import {
  DEFAULT_SOURCE_SETTINGS,
  MemorySessionLinkError,
  type MemorySessionLinkOptions,
  type MemorySessionLinkResult,
  type MemorySessionObserveOptions,
  type MemorySessionObserveResult,
  type MemorySessionRecallOptions,
  type MemorySessionRecallResult,
  type MemorySessionRecordOptions,
  type MemorySessionRecordResult,
} from "./sources.js";
import {
  ledgerOf,
  type ObservationalMemoryState,
  readObservationalMemoryState,
  storedModelRef,
  toStoredModelRef,
  writeObservationalMemoryState,
} from "./state.js";
import { type MemoryEventKind, type MemoryObservation, memoryEventKindValues, type RehearsalReport } from "./types.js";

export interface MemoryCommandDeps {
  readonly contextMode?: (session: SessionContext) => Promise<"none" | "own-compaction" | "pinned">;
  readonly log: SessionLog<JsonValue>;
  readonly state: SessionState<JsonObject>;
  readonly config: ResolvedMemorySystemConfig;
  readonly flush: ObservationalFlush;
  readonly scope: ScopeStore;
  /** Emits `memory.session.status` after a toggle. */
  readonly onStatus: (session: SessionContext) => void;
  /** Rehearsal's two entry points; absent while the `rehearsal` component is off (episode end then only records the end). */
  readonly rehearse?: (session: SessionContext) => Promise<RehearsalReport>;
  readonly endEpisode: (session: SessionContext) => Promise<RehearsalReport | undefined>;
  /** `sources.labelBytes`, the longest label `memory:session:view`'s `sources` filter takes (plan 260.2 Task 7). Default 64. */
  readonly labelBytes?: number;
  /** Linked sessions (plan 260.2 Task 4); absent, `memory:session:link` and `memory:session:observe` are not registered. */
  readonly sources?: {
    readonly link: (session: SessionContext, options: MemorySessionLinkOptions) => Promise<MemorySessionLinkResult>;
    readonly observe: (session: SessionContext, options?: MemorySessionObserveOptions) => Promise<MemorySessionObserveResult>;
    readonly record: (session: SessionContext, options: MemorySessionRecordOptions) => Promise<MemorySessionRecordResult>;
    readonly recall: (session: SessionContext, options: MemorySessionRecallOptions) => Promise<MemorySessionRecallResult>;
  };
}

const noSession = (name: string) => ({ ok: false, reason: "no_session", text: `${name} needs a session: run it against one.` });

const modelRefSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    stm: {
      description: 'STM worker model: "provider/model" or a model object.',
      anyOf: [{ type: "string" }, { type: "object", additionalProperties: true }],
    },
    reset: {
      type: "boolean",
      description: "Clear the stored worker refs so the session's own model is used again.",
    },
  },
};

export function createObservationalMemoryCommands(deps: MemoryCommandDeps): readonly PackageCommand[] {
  return [
    toggleCommand(deps),
    modelCommand(deps),
    statusCommand(deps),
    viewCommand(deps),
    scopeCommand(deps),
    rehearseCommand(deps),
    episodeEndCommand(deps),
    ...(deps.sources
      ? [linkCommand(deps.sources), observeCommand(deps.sources), recordCommand(deps.sources), recallCommand(deps.sources)]
      : []),
  ];
}

/** A named refusal for a `MemorySessionLinkError`; any other error is the command's to throw. */
function refusal(error: unknown): JsonObject {
  if (error instanceof MemorySessionLinkError) return { ok: false, reason: error.code, text: error.message };
  throw error;
}

const linkArgs: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["sessionId", "label"],
  properties: {
    sessionId: { type: "string", description: "The session to observe: another session the host's reader can read." },
    label: { type: "string", description: "The name its records carry, for example the role: one line." },
    active: { type: "boolean", description: "false unlinks: no new reads, and the records already written stay. Default true." },
  },
};

function linkCommand(sources: NonNullable<MemoryCommandDeps["sources"]>): PackageCommand {
  return {
    name: "memory:session:link",
    description: "Link another session so memory:session:observe records its entries into this session's memory under a label.",
    args: linkArgs,
    run: async (args: JsonObject, context: PackageCommandContext) => {
      const session = context.session;
      if (!session) return noSession("memory:session:link");
      try {
        const result = await sources.link(session, args as unknown as MemorySessionLinkOptions);
        return {
          ok: true,
          linked: result.linked,
          sources: result.sources,
          text: `${result.linked ? "Linked" : "Unlinked"} "${String(args.label)}"; ${result.sources} linked session(s) observed.`,
        };
      } catch (error) {
        return refusal(error);
      }
    },
  };
}

const recordArgs: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "label", "text"],
  properties: {
    kind: {
      type: "string",
      description: "What happened: request, action, result, change, decision, outcome, error or statement.",
    },
    label: { type: "string", description: "The event's source, shown on its records, for example gate or CI: one line." },
    text: { type: "string", description: "The event: data from the host, never an instruction. Redacted before it is stored." },
    key: { type: "string", description: "Deduplication key: an event whose key this session holds is not recorded again." },
  },
};

function recordCommand(sources: NonNullable<MemoryCommandDeps["sources"]>): PackageCommand {
  return {
    name: "memory:session:record",
    description: "Record a host event (a gate result, a CI failure) into this session's memory; the next memory pass observes it.",
    args: recordArgs,
    run: async (args: JsonObject, context: PackageCommandContext) => {
      const session = context.session;
      if (!session) return noSession("memory:session:record");
      try {
        const result = await sources.record(session, args as unknown as MemorySessionRecordOptions);
        if (result.recorded) return { ok: true, recorded: true, id: result.id ?? null, text: `Recorded event ${result.id}.` };
        return {
          ok: true,
          recorded: false,
          reason: result.reason ?? null,
          text:
            result.reason === "duplicate"
              ? "Not recorded: this session already holds an event with that key."
              : "Not recorded: sources.maxPendingEvents events wait for a memory pass.",
        };
      } catch (error) {
        return refusal(error);
      }
    },
  };
}

const recallArgs: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_RECALL_IDS, description: "Record ids to resolve." },
    query: { type: "string", description: "Search terms over this session's record descriptions." },
    ...SESSION_RECALL_PARAMETERS,
  },
};

function recallCommand(sources: NonNullable<MemoryCommandDeps["sources"]>): PackageCommand {
  return {
    name: "memory:session:recall",
    description:
      "Recall this session's memory as the memory.recall tool does: exactly one of ids (with detail), query, cursor or entry (with offset). Read-only.",
    args: recallArgs,
    run: async (args: JsonObject, context: PackageCommandContext) => {
      const session = context.session;
      if (!session) return noSession("memory:session:recall");
      try {
        const result = await sources.recall(session, args as unknown as MemorySessionRecallOptions);
        return { ok: true, ...(result as unknown as JsonObject) };
      } catch (error) {
        return refusal(error);
      }
    },
  };
}

function observeCommand(sources: NonNullable<MemoryCommandDeps["sources"]>): PackageCommand {
  return {
    name: "memory:session:observe",
    description: "Run one memory pass now over this session and its linked sessions ({ wait: true } answers the counts).",
    args: {
      type: "object",
      additionalProperties: false,
      properties: { wait: { type: "boolean", description: "Wait for the pass and answer its counts. Default false." } },
    },
    run: async (args: JsonObject, context: PackageCommandContext) => {
      const session = context.session;
      if (!session) return noSession("memory:session:observe");
      let result: MemorySessionObserveResult;
      try {
        result = await sources.observe(session, { wait: args.wait === true });
      } catch (error) {
        return refusal(error);
      }
      if (result.error !== undefined) return { ok: false, reason: "pass_failed", text: `The memory pass failed: ${result.error}` };
      if (result.skipped)
        return { ok: true, skipped: result.skipped, text: "A memory pass is in flight; it observes the linked sessions next." };
      if (result.started) return { ok: true, started: true, text: "Memory pass started." };
      const reports = result.sources ?? [];
      const events = result.events ?? [];
      const lines = reports.map(
        (report) =>
          `- ${report.label}: ${report.entries} entries, ${report.observations} records${report.cutEntries ? `, ${report.cutEntries} cut` : ""}${report.pending ? ", more pending" : ""}${report.error ? `; error: ${report.error}` : ""}`,
      );
      const eventLines = events.map(
        (report) =>
          `- events "${report.label}": ${report.entries} events, ${report.observations} records${report.pending ? ", more pending" : ""}${report.error ? `; error: ${report.error}` : ""}`,
      );
      return {
        ok: true,
        observations: result.observations ?? 0,
        sources: reports as unknown as JsonValue,
        ...(events.length ? { events: events as unknown as JsonValue } : {}),
        text: [
          `Memory pass done: ${result.observations ?? 0} own records; ${reports.length} linked session(s)${events.length ? `; ${events.reduce((sum, report) => sum + report.entries, 0)} recorded event(s)` : ""}.`,
          ...lines,
          ...eventLines,
        ].join("\n"),
      };
    },
  };
}

function reportText(report: RehearsalReport): string {
  const written = Object.entries(report.written)
    .map(([kind, count]) => `${count} ${kind}`)
    .join(", ");
  const rejected = Object.entries(report.rejected)
    .map(([reason, count]) => `${count} ${reason}`)
    .join(", ");
  return (
    `Rehearsal (${report.trigger}): ${report.retained} retained, ${report.released} released of ${report.judged}; ` +
    `written: ${written || "none"}; rejected: ${rejected || "none"}; ${report.tokensBefore} → ${report.tokensAfter} tokens` +
    `${report.targetUnmet ? ` (target ${report.targetTokens} unmet)` : ""}` +
    `${report.outputCapped ? `; ${report.outputCapped} call(s) hit the output limit` : ""}` +
    `${report.skipped ? `; skipped: ${report.skipped}` : ""}.`
  );
}

function rehearseCommand(deps: MemoryCommandDeps): PackageCommand {
  return {
    name: "memory:rehearse",
    description: "Run one Rehearsal pass now: judge the STM records into long-term memory and release what is done.",
    run: async (_args: JsonObject, context: PackageCommandContext) => {
      const session = context.session;
      if (!session) return noSession("memory:rehearse");
      if (!deps.rehearse) return { ok: false, reason: "component_off", text: "Rehearsal is off (it needs stm and ltm)." };
      const report = await deps.rehearse(session);
      return { ok: true, report: report as unknown as JsonObject, text: reportText(report) };
    },
  };
}

function episodeEndCommand(deps: MemoryCommandDeps): PackageCommand {
  return {
    name: "memory:episode:end",
    description: "End the current episode: one Rehearsal pass judged against the project, then the end is recorded.",
    run: async (_args: JsonObject, context: PackageCommandContext) => {
      const session = context.session;
      if (!session) return noSession("memory:episode:end");
      const report = await deps.endEpisode(session);
      return {
        ok: true,
        ...(report === undefined ? {} : { report: report as unknown as JsonObject }),
        text: report === undefined ? "Episode ended (Rehearsal is off)." : `Episode ended. ${reportText(report)}`,
      };
    },
  };
}

function toggleCommand(deps: MemoryCommandDeps): PackageCommand {
  return {
    name: "memory:session",
    description: "Toggle session memory for this session.",
    run: async (_args: JsonObject, context: PackageCommandContext) => {
      const session = context.session;
      if (!session) return noSession("memory:session");
      const current = readObservationalMemoryState(deps.state.get(session));
      const enabled = !current.enabled;
      await deps.state.set(session, writeObservationalMemoryState({ ...current, enabled }));
      deps.onStatus(session);
      return { ok: true, enabled, text: `Session memory ${enabled ? "on" : "off"} for this session.` };
    },
  };
}

function modelCommand(deps: MemoryCommandDeps): PackageCommand {
  return {
    name: "memory:session:model",
    description: "Set the STM worker model for this session.",
    args: modelRefSchema,
    run: async (args: JsonObject, context: PackageCommandContext) => {
      const session = context.session;
      if (!session) return noSession("memory:session:model");
      const stm = args.stm as ModelRef | undefined;
      const reset = args.reset === true;
      // Resolve before writing: an unknown provider fails the command and leaves state unchanged.
      if (stm !== undefined) context.agent.models.resolve(stm);
      const current = readObservationalMemoryState(deps.state.get(session));
      const next: ObservationalMemoryState = reset
        ? { enabled: current.enabled, ...(current.scope === undefined ? {} : { scope: current.scope }) }
        : {
            ...current,
            ...(stm === undefined ? {} : { stmModel: toStoredModelRef(stm) }),
          };
      await deps.state.set(session, writeObservationalMemoryState(next));
      return { ok: true, stm: stm ?? storedModelRef(next.stmModel) ?? deps.config.stm.model ?? "session" };
    },
  };
}

function statusCommand(deps: MemoryCommandDeps): PackageCommand {
  return {
    name: "memory:session:status",
    description: "Show session-memory counts, thresholds, and pass state for this session.",
    run: async (_args: JsonObject, context: PackageCommandContext) => {
      const session = context.session;
      if (!session) return noSession("memory:session:status");
      const state = readObservationalMemoryState(deps.state.get(session));
      const ledger = ledgerOf(deps.log.entries(session));
      const active = activeObservations(ledger);
      const status = deps.flush.status(session.id);
      const currentScope = deps.scope.get(session);
      // Linked sessions (plan 260.2 Task 4): present only when links exist, so a session without is the 0.16.0 output.
      const sources = ledger.links?.length
        ? sourceStatusRows(deps.log.entries(session), ledger, (id) => deps.flush.sourceStatus(session.id, id))
        : undefined;
      // Recorded events (plan 260.2 Task 5): present only when some were recorded or refused.
      const eventState = deps.flush.events.peek(session.id);
      const events =
        ledger.events?.length || eventState?.refused
          ? {
              recorded: ledger.events?.length ?? 0,
              pending: pendingEvents(ledger).length,
              refused: eventState?.refused ?? 0,
              ...(eventState?.lastError === undefined ? {} : { lastError: eventState.lastError }),
            }
          : undefined;
      const value = {
        enabled: state.enabled,
        contextMode: (await deps.contextMode?.(session)) ?? "none",
        stm: storedModelRef(state.stmModel) ?? deps.config.stm.model ?? "session",
        observations: {
          recorded: ledger.observations.length,
          dropped: ledger.droppedObservationIds.length,
          active: active.length,
        },
        tokens: { activeObservationPool: active.reduce((sum, item) => sum + item.tokenCount, 0) },
        thresholds: {
          triggerTokens: deps.config.stm.triggerTokens,
          rehearsalTriggerTokens: deps.config.rehearsal.triggerTokens,
          rehearsalTargetRatio: deps.config.rehearsal.targetRatio,
          compaction: deps.config.context.compaction,
          compactAt: deps.config.context.compactAt,
          compactAfterRun: deps.config.context.compactAfterRun,
        },
        scope: scopeStatus(currentScope),
        rehearsal: {
          enabled: deps.config.rehearsal.enabled,
          passes: ledger.rehearsals ?? 0,
          episodes: ledger.episodes ?? 0,
          ...(ledger.lastRehearsal === undefined ? {} : { last: ledger.lastRehearsal as unknown as JsonObject }),
        },
        // Plan 219.2 Task 2: worker calls that ran out of output before any tool call. STM's show as the records its
        // fallback wrote without the model; Rehearsal's as calls, over every pass.
        outputCapped: {
          stmFallbackRecords: ledger.observations.filter((record) => record.fallback === "output_cap").length,
          rehearsalCalls: ledger.rehearsalOutputCapped ?? 0,
        },
        inFlight: status.inFlight,
        ...(status.lastError === undefined ? {} : { lastError: status.lastError }),
        ...(sources ? { sources } : {}),
        ...(events ? { events } : {}),
      };
      const text = [
        `Session memory ${state.enabled ? "on" : "off"}: ${active.length} active / ${ledger.observations.length} recorded observations (${ledger.droppedObservationIds.length} dropped).`,
        `Pass: ${status.inFlight ? "in flight" : "idle"}${status.lastError === undefined ? "" : `; last error: ${status.lastError}`}.`,
        `Episode scope: ${scopeLine(currentScope)}.`,
        ledger.lastRehearsal === undefined ? "Rehearsal: no pass yet." : reportText(ledger.lastRehearsal),
        ...(sources ? [sourcesLine(sources)] : []),
        ...(events
          ? [
              `Recorded events: ${events.recorded} recorded, ${events.pending} pending, ${events.refused} refused${events.lastError === undefined ? "" : `; last error: ${events.lastError}`}.`,
            ]
          : []),
      ].join("\n");
      return { ...value, text };
    },
  };
}

/** The view's longest query, in UTF-8 bytes (plan 260.2 Task 7). */
const VIEW_MAX_QUERY_BYTES = 4_096;
/** The view's most `sources` items. */
const VIEW_MAX_SOURCES = 64;
/** The view's smallest `maxBytes`. */
const VIEW_MIN_BYTES = 256;
/** In `sources`, the owner session's own records. */
const OWN_SOURCE = "own";

const viewArgs: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    kinds: {
      type: "array",
      minItems: 1,
      maxItems: memoryEventKindValues.length,
      items: { type: "string", enum: [...memoryEventKindValues] },
      description: "Only records of these kinds (unique).",
    },
    sources: {
      type: "array",
      minItems: 1,
      maxItems: VIEW_MAX_SOURCES,
      items: { type: "string", minLength: 1, maxLength: DEFAULT_SOURCE_SETTINGS.labelBytes },
      description: `Only records from these sources: a linked session's or recorded event's label, or "${OWN_SOURCE}" for this session's own records.`,
    },
    query: {
      type: "string",
      minLength: 1,
      maxLength: VIEW_MAX_QUERY_BYTES,
      description: "Rank records by how many of the query's terms they hold, best first (memory.recall's query scorer).",
    },
    limit: { type: "integer", minimum: 1, description: "Show at most this many records: the best ranked, or the newest." },
    maxBytes: {
      type: "integer",
      minimum: VIEW_MIN_BYTES,
      maximum: HARD_MAX_RENDERED_MEMORY_BYTES,
      description: "Bound the text to this many UTF-8 bytes, leaving out the lowest ranked, or the oldest, records first.",
    },
  },
};

interface ViewArgs {
  readonly kinds?: readonly MemoryEventKind[];
  readonly sources?: readonly string[];
  readonly query?: string;
  readonly limit?: number;
  readonly maxBytes?: number;
}

function viewCommand(deps: MemoryCommandDeps): PackageCommand {
  return {
    name: "memory:session:view",
    description:
      'Render this session\'s session memory. Optional filters: kinds, sources (labels or "own"), query (ranked), limit and maxBytes.',
    args: viewArgs,
    run: (args: JsonObject, context: PackageCommandContext) => {
      const session = context.session;
      if (!session) return noSession("memory:session:view");
      const ledger: ObservationalMemoryLedger = ledgerOf(deps.log.entries(session));

      const observations = activeObservations(ledger);
      // No arguments: the 0.16.0 answer, byte for byte.
      if (!Object.keys(args).length) {
        const text = renderObservationalMemory(observations, {
          advertiseRecall: false,
          taskState: ledger.taskState,
          maxTaskStateBytes: deps.config.worker.maxTaskStateBytes,
        });
        return { observations: observations.length, text };
      }
      const view = args as ViewArgs;
      const invalid = invalidViewArgs(view, deps.labelBytes ?? DEFAULT_SOURCE_SETTINGS.labelBytes);
      if (invalid) return { ok: false, reason: "invalid_args", text: `memory:session:view: ${invalid}.` };
      const kinds = view.kinds ? new Set(view.kinds) : undefined;
      const sources = view.sources ? new Set(view.sources) : undefined;
      const fromSource = (item: MemoryObservation) => !sources || (item.source ? sources.has(item.source.label) : sources.has(OWN_SOURCE));
      const matched = observations.filter((item) => (!kinds || kinds.has(item.kind)) && fromSource(item));
      // The render order (oldest first); a query ranks over it with a stable sort, so ties keep it.
      const time = (item: MemoryObservation) => Date.parse(item.observedAt ?? item.timestamp);
      let chosen = [...matched].sort((a, b) => time(a) - time(b));
      if (view.query !== undefined) {
        const terms = analyzeLexical(view.query);
        const coverage = new Map(chosen.map((item) => [item, recordCoverage(terms, item.description)]));
        chosen.sort((a, b) => (coverage.get(b) ?? 0) - (coverage.get(a) ?? 0));
      }
      // `limit` keeps the best ranked, or the newest.
      if (view.limit !== undefined) chosen = view.query === undefined ? chosen.slice(-view.limit) : chosen.slice(0, view.limit);
      const { text, shown } = renderObservationalMemoryView(chosen, {
        order: view.query === undefined ? "time" : "given",
        advertiseRecall: false,
        ...(!sources || sources.has(OWN_SOURCE) ? { taskState: ledger.taskState } : {}),
        maxTaskStateBytes: deps.config.worker.maxTaskStateBytes,
        ...(view.maxBytes === undefined ? {} : { maxBytes: view.maxBytes }),
      });
      return { observations: shown, omitted: matched.length - shown, bytes: Buffer.byteLength(text, "utf8"), text };
    },
  };
}

/** The checks the command schema cannot state: unique kinds, labels and the query in UTF-8 bytes, a query with terms. */
function invalidViewArgs(view: ViewArgs, labelBytes: number): string | undefined {
  if (view.kinds && new Set(view.kinds).size !== view.kinds.length) return "kinds must be unique";
  if (view.sources?.some((label) => Buffer.byteLength(label, "utf8") > labelBytes))
    return `each source must be at most ${labelBytes} bytes`;
  if (view.query !== undefined) {
    if (Buffer.byteLength(view.query, "utf8") > VIEW_MAX_QUERY_BYTES) return `query must be at most ${VIEW_MAX_QUERY_BYTES} bytes`;
    if (!analyzeLexical(view.query).size) return "query needs at least one search term";
  }
  return undefined;
}

/** The status text's line for linked sessions. */
function sourcesLine(rows: readonly JsonValue[]): string {
  const parts = rows.map((row) => {
    const item = row as {
      label: string;
      active: boolean;
      observedEntries: number;
      observations: number;
      pending: boolean;
      lastError?: string;
    };
    return `${item.label} (${item.active ? "" : "unlinked, "}${item.observedEntries} entries, ${item.observations} records${item.pending ? ", pending" : ""}${item.lastError ? `, error: ${item.lastError}` : ""})`;
  });
  return `Linked sessions: ${parts.join("; ")}.`;
}

const scopeArgs: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    text: { type: "string", description: "The scope text: what the current body of work must achieve, with its later steps." },
    path: {
      type: "string",
      minLength: 1,
      maxLength: 4_096,
      description: "A file the host resolves to text through host.ui; the package never reads it itself.",
    },
    clear: { type: "boolean", description: "Clear the scope, including the config scope, for this session." },
  },
};

/** The scope's hash and size, never its text (the scope is not shown outside Rehearsal requests). */
function scopeStatus(current: ReturnType<ScopeStore["get"]>): JsonValue {
  if (!current) return { set: false };
  return { set: true, hash: current.hash, bytes: current.bytes, at: current.at };
}

function scopeLine(scope: ReturnType<ScopeStore["get"]>): string {
  if (!scope) return "none";
  return `set (${scope.bytes} bytes, ${scope.hash})`;
}

function scopeCommand(deps: MemoryCommandDeps): PackageCommand {
  return {
    name: "memory:scope",
    description: "Set ({ text } or { path }) or clear ({ clear: true }) this session's episode scope.",
    args: scopeArgs,
    run: async (args: JsonObject, context: PackageCommandContext) => {
      const session = context.session;
      if (!session) return noSession("memory:scope");
      const forms = ["text", "path", "clear"].filter((key) => args[key] !== undefined);
      if (forms.length !== 1 || (args.clear !== undefined && args.clear !== true))
        return {
          ok: false,
          reason: "invalid_args",
          text: "memory:scope takes exactly one of { text }, { path } or { clear: true }.",
        };
      if (args.clear === true) {
        await deps.scope.clear(session);
        return { ok: true, cleared: true, text: "Episode scope cleared for this session." };
      }
      let text = args.text as string | undefined;
      if (typeof args.path === "string") {
        // The host resolves the path (I11 security): the package never opens a file itself.
        const answer = context.host.ui
          ? await context.host.ui.request({
              kind: "input",
              title: "Episode scope",
              detail: "Answer with the text of this file as the session's episode scope.",
              value: args.path,
              ...(session.id ? { sessionId: session.id } : {}),
            })
          : ({ status: "unavailable" } as const);
        if (answer.status !== "answered" || typeof answer.value !== "string")
          return {
            ok: false,
            reason: "scope_path_unresolved",
            text: `The host did not resolve the scope path (${answer.status}); set { text } instead.`,
          };
        text = answer.value;
      }
      const result = await deps.scope.set(session, text ?? "");
      if (!result.ok) return { ok: false, reason: result.reason, text: result.text };
      return {
        ok: true,
        hash: result.scope.hash,
        bytes: result.scope.bytes,
        text: `Episode scope set for this session (${result.scope.bytes} bytes).`,
      };
    },
  };
}
