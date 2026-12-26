/**
 * Conditioned-response firing (plan 220 Task 4, design §5.6.2, I10). No model call and no store query per call.
 *
 * - **Index.** One metadata scan of the project and user scopes per memory write version, plus one `get` for the texts,
 *   bucketed by tool name and by error signature, so a tool call reads a map and runs a bounded glob.
 * - **Firing.** A `tool.call` cue with `require-approval` returns `{ ask }` (text `memory trigger [<id>]: …`); every
 *   fire also adds a tail line to the next request, so the text survives when another package's ask wins the confirm.
 *   A failed tool result fires the `tool.result` triggers with its signature; a user turn fires `user-turn` phrases;
 *   a newly touched path fires `path` globs. At most `maxPerTurn` per turn, strongest first. A candidate only reminds.
 * - **Proven reminders** (off by default). With `startPairings` set to a number, a `tool.call` reminder whose failure
 *   followed that many times is also shown from the session's first turn, before the call is made: at most `maxPerTurn`,
 *   strongest first, chosen once per session and dropped on a later turn when the note is gone. Showing one is no
 *   fire: it opens no watch and uses no fire.
 * - **Pairing and misses.** Each fire opens a watch over the next `window` completed tool calls (for a `tool.call`
 *   fire, the fired call is the first). A failed call (with the guarded signature, when the trigger names one) is a
 *   pairing; a window that closes without it is a miss. A blocked fired call (the person said no) is neither. At the
 *   end of a run, a watch that saw at least one call and no failure is a miss; one that saw none is dropped.
 * - **Extinct triggers** never fire but are still watched: a pairing revives one, a miss is not counted again.
 *
 * Watches live in memory per session: a restored session starts with none, so a fire before the restore counts nothing.
 *
 * **Sensitization** (plan 220 Task 6, `../sensitization.ts`): a severe failure opens a session window for `turns` user
 * turns in which a verified trigger whose cue matches the failed call or its paths fires one level higher (capped by
 * `allow`), and one tail line names the failure. Windows live in memory only and end with the session.
 */
import { resolveRedactor, type SecretRedactor } from "@arnilo/prism";
import { type Memory, type MemoryVectorMetadataPage, redactJson, type VectorScanMetadataQuery } from "@arnilo/prism-memory-system/core";
import { memoryWriteVersion } from "../directory.js";
import { isActiveNote, normalizeNoteStatus } from "../lifecycle/index.js";
import { projectRelativePath } from "../scope/touched-paths.js";
import {
  isNegativeCorrection,
  MAX_SENSITIZATION_WINDOWS,
  type ResolvedSensitizationOptions,
  type SensitizationCause,
  type SensitizationWindow,
  sensitizationIntensity,
  sensitizationLine,
  sensitizedResponse,
  severeToolCause,
  triggerRelatesTo,
} from "../sensitization.js";
import {
  effectiveResponse,
  isProvenReminder,
  type MemoryTrigger,
  type MemoryTriggerResponse,
  type ResolvedFabricTriggersOptions,
  triggerStrength,
} from "../triggers.js";
import { errorSignature, type TriggerEvent, triggerCueMatches } from "../triggers-match.js";
import { isMemoryNoteValidAt, parseMemoryNoteMetadata } from "../types.js";

const SCAN_PAGE = 500;
const SCAN_MAX_PAGES = 8;
/** Triggers one index holds, strongest first; the rest wait for a stronger one to fall out. */
export const MAX_INDEXED_TRIGGERS = 256;
const TEXT_CHARS = 240;
const ASK_PREFIX = "memory trigger";
const HEADER = "Conditioned reminders (learned from past outcomes; cite [id] if one changes what you do):";
const START_HEADER = "Known failures (each followed its call before; read these before you act, and cite [id] if one helps):";
const CAUTION_HEADER = "Caution after a recent failure in this session (it fades over the next turns):";
/** Calls whose arguments one session keeps for a later `tool.completed`, oldest dropped first. */
const RECENT_CALLS = 64;
/**
 * Tool names whose success marks the run as edited, for the test-after-edit cause, when the host gives no
 * `isEditTool` (the package passes one that reads each tool's declared `kind`).
 */
const EDIT_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);
const editByName = (tool: string): boolean => EDIT_TOOLS.has(tool);
/** Failed results kept per session for a lesson's failure signature. */
const RECENT_ERRORS = 8;

interface TriggerEntry {
  readonly id: string;
  readonly memory: Memory;
  readonly trigger: MemoryTrigger;
  readonly text: string;
  readonly verified: boolean;
  readonly extinct: boolean;
  readonly strength: number;
}

interface TriggerIndex {
  readonly calls: ReadonlyMap<string, readonly TriggerEntry[]>;
  readonly results: ReadonlyMap<string, readonly TriggerEntry[]>;
  readonly phrases: readonly TriggerEntry[];
  readonly paths: readonly TriggerEntry[];
  /** `tool.call` reminders that proved right often enough to come before the call, strongest first. */
  readonly proven: readonly TriggerEntry[];
  readonly size: number;
}

interface Watch {
  readonly id: string;
  readonly guards?: string;
  readonly extinct: boolean;
  /** The fired call, when the cue was that call: its own result is the first one watched. */
  readonly callId?: string;
  remaining: number;
  observed: number;
}

interface SessionTriggers {
  turnKey: string | undefined;
  lines: string[];
  ids: string[];
  fires: number;
  /** Fires a sensitization window raised this turn. */
  raised: number;
  /** The proven reminders chosen on the session's first turn; `undefined` until then. */
  startIds: readonly string[] | undefined;
  /** Those still proven this turn. */
  start: readonly TriggerEntry[];
  readonly asked: Map<string, { readonly ask: string | undefined }>;
  watches: Watch[];
  readonly paths: Set<string>;
  readonly outcomes: { readonly id: string; readonly paired: boolean }[];
  readonly errors: { readonly signature: string; readonly tool?: string }[];
  /** User turns seen (the first is 0); sensitization windows count in them. */
  turn: number;
  /** The arguments of recent calls by id, from the `tool.call` gate (a blocked call never starts). */
  readonly calls: Map<string, { readonly tool: string; readonly args: unknown }>;
  /** A file edit (an edit-class tool) succeeded in this run. */
  edited: boolean;
  /** Open sensitization windows, oldest first. */
  windows: SensitizationWindow[];
}

/** One settled tool call, as `tool.completed` reports it. */
export interface TriggerToolCompletion {
  readonly callId?: string;
  readonly tool?: string;
  readonly status: string;
  /** The call failed: a throwing tool, or a result that carries an error. */
  readonly failed: boolean;
  /** The failure's text, for its signature. */
  readonly errorText?: string;
  /** `result.error.code`: `hook_denied` marks a `tool.call` deny or a refused ask (sensitization). */
  readonly errorCode?: string;
  /** Why a blocked call never ran. */
  readonly reason?: string;
}

export interface FabricTriggerBlock {
  readonly lines: readonly string[];
  readonly itemIds: readonly string[];
  readonly tokens: number;
  /** Trigger lines this turn: the fires. */
  readonly fired: number;
  /** Fires a sensitization window raised one level. */
  readonly raised: number;
  /** Caution lines (open sensitization windows); a block with fires 0 and caution > 0 raised no trigger. */
  readonly caution: number;
  /** Proven reminders shown before their call; they are no fires. */
  readonly atStart: number;
}

export interface FabricTriggers {
  /** The `tool.call` decision: `{ ask }` or nothing. Never throws in practice; the hook wraps it anyway. */
  onToolCall(
    sessionId: string,
    call: { readonly callId: string; readonly tool: string; readonly args: unknown },
    signal?: AbortSignal,
  ): Promise<{ readonly ask: string } | undefined>;
  /** A settled call: advances the watches and fires the `tool.result` triggers of a failure. */
  onToolCompleted(sessionId: string, completion: TriggerToolCompletion, signal?: AbortSignal): Promise<void>;
  /** Paths file tools touched; a path not seen before in the session fires the `path` triggers. */
  onPaths(sessionId: string, paths: readonly string[], signal?: AbortSignal): Promise<void>;
  /** The tail block for this turn: fires the `user-turn` phrases once per turn, then every line fired this turn. */
  render(
    sessionId: string,
    turn: { readonly turnKey: string; readonly text: string | undefined },
    signal?: AbortSignal,
  ): Promise<FabricTriggerBlock | undefined>;
  runStarted(sessionId: string): void;
  /** Close the open watches: one that saw a call and no failure is a miss. */
  runEnded(sessionId: string): void;
  /** The outcomes decided since the last call, each once. */
  takeOutcomes(sessionId: string): readonly { readonly id: string; readonly paired: boolean }[];
  /** The latest failure signature seen in this session, for a lesson-derived trigger. */
  recentFailure(sessionId: string): { readonly signature: string; readonly tool?: string } | undefined;
  /** Index entries now; tests and the measured overhead read it. */
  size(signal?: AbortSignal): Promise<number>;
  invalidate(): void;
  forget(sessionId: string): void;
}

export interface CreateFabricTriggersOptions {
  /** The scopes triggers are read from, narrowest first (project, then user). */
  readonly scopes: readonly { readonly level: string; readonly memory: Memory }[];
  readonly options: ResolvedFabricTriggersOptions;
  readonly scanMetadata: (query: VectorScanMetadataQuery) => Promise<MemoryVectorMetadataPage>;
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
  /** Sensitization (plan 220 Task 6); absent or `false`, no window opens. */
  readonly sensitization?: false | ResolvedSensitizationOptions;
  /** The project root failed-call paths are made relative to (default the working directory). */
  readonly root?: string;
  /**
   * Whether a tool edits files, so its success opens the test-after-edit cause (plan 220.1 Task 4). Default: the names
   * `edit` and `write`. The package reads the tool's declared `kind: "edit"`, so a host's `write_file` counts too.
   */
  readonly isEditTool?: (tool: string) => boolean;
}

/**
 * The `tool.call` decision the package returns (I10): exactly `{ ask }` or nothing. Whatever `decide` yields (a fault,
 * an allow, a deny, a rewrite, a respond, or extra keys) is reduced to that, and a throw abstains and is reported.
 */
export async function decideTriggerToolCall(
  decide: () => Promise<unknown>,
  onFault: (error: unknown) => void,
): Promise<{ readonly ask: string } | undefined> {
  try {
    const decision = await decide();
    if (decision === null || typeof decision !== "object") return undefined;
    const ask = (decision as { readonly ask?: unknown }).ask;
    return typeof ask === "string" && ask.length > 0 ? { ask } : undefined;
  } catch (error) {
    onFault(error);
    return undefined;
  }
}

const byStrength = (left: TriggerEntry, right: TriggerEntry): number =>
  right.strength - left.strength || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

function cueLabel(trigger: MemoryTrigger): string {
  const cue = trigger.cue;
  switch (cue.on) {
    case "tool.call":
      return `before ${cue.match.tool ?? "a call"}${cue.match.args === undefined ? "" : ` matching ${cue.match.args}`}`;
    case "tool.result":
      return `after this error${cue.match.tool === undefined ? "" : ` in ${cue.match.tool}`}`;
    case "user-turn":
      return `on "${cue.match.phrase}"`;
    case "path":
      return `on ${cue.match.paths.join(", ")}`;
  }
}

const RESPONSE_LABEL: Readonly<Record<MemoryTriggerResponse, string>> = {
  remind: "reminder",
  suggest: "suggestion",
  "require-approval": "approval asked",
};

/** What a proven reminder adds to its cue: how often the failure followed, so the model can weigh it. */
function record(trigger: MemoryTrigger): string {
  const pairings = trigger.pairings ?? 0;
  return `the failure followed ${pairings} of ${pairings + (trigger.misses ?? 0)} times`;
}

export function createFabricTriggers(input: CreateFabricTriggersOptions): FabricTriggers {
  const redactor = resolveRedactor(input.redactor, input.secrets);
  const clean = (text: string): string => {
    const line = redactJson(text, redactor).replace(/\s+/g, " ").trim();
    return line.length > TEXT_CHARS ? `${line.slice(0, TEXT_CHARS - 1)}…` : line;
  };
  const { maxPerTurn, allow, window, startPairings } = input.options;
  const sensitization = input.sensitization === undefined ? false : input.sensitization;
  const root = input.root ?? process.cwd();
  const isEditTool = input.isEditTool ?? editByName;
  const sessions = new Map<string, SessionTriggers>();
  let forced = 0;
  let cached: { readonly key: string; readonly index: TriggerIndex } | undefined;

  async function buildIndex(signal: AbortSignal | undefined): Promise<TriggerIndex> {
    const found: Omit<TriggerEntry, "text">[] = [];
    const now = Date.now();
    for (const scope of input.scopes) {
      let cursor: string | undefined;
      for (let pages = 0; pages < SCAN_MAX_PAGES; pages += 1) {
        const page: MemoryVectorMetadataPage = await input.scanMetadata({
          scope: { tenantId: scope.memory.scope.tenantId, resourceId: scope.memory.scope.resourceId },
          limit: SCAN_PAGE,
          ...(cursor === undefined ? {} : { cursor }),
          ...(signal === undefined ? {} : { signal }),
        });
        for (const row of page.rows) {
          if (row.metadata === null || typeof row.metadata !== "object") continue;
          const metadata = parseMemoryNoteMetadata(row.metadata);
          const trigger = metadata?.trigger;
          if (metadata === undefined || metadata.kind !== "trigger" || trigger === undefined) continue;
          // Flagged (trust scan, policy bypass), retired or past its validity: never fires and is never watched.
          if ((metadata.flags?.length ?? 0) > 0 || !isMemoryNoteValidAt(metadata, now)) continue;
          const status = normalizeNoteStatus(row.metadata.status as string | undefined, "verified");
          const extinct = status === "archived" && trigger.extinctAt !== undefined;
          if (!extinct) {
            if (status !== "verified" && status !== "candidate") continue;
            if (!isActiveNote(metadata, status === "candidate" ? { allowCandidate: true } : {})) continue;
          }
          found.push({
            id: row.id,
            memory: scope.memory,
            trigger,
            verified: status === "verified" || (extinct && metadata.archivedFrom === "verified"),
            extinct,
            strength: triggerStrength(trigger),
          });
        }
        cursor = page.nextCursor;
        if (cursor === undefined) break;
      }
    }
    const kept = (found as TriggerEntry[]).sort(byStrength).slice(0, MAX_INDEXED_TRIGGERS);
    const text = new Map<string, string>();
    for (const scope of input.scopes) {
      const ids = kept.filter((entry) => entry.memory === scope.memory).map((entry) => entry.id);
      if (ids.length === 0) continue;
      for (const record of await scope.memory.get(ids, signal === undefined ? {} : { signal })) text.set(record.id, record.text);
    }
    const calls = new Map<string, TriggerEntry[]>();
    const results = new Map<string, TriggerEntry[]>();
    const phrases: TriggerEntry[] = [];
    const paths: TriggerEntry[] = [];
    const proven: TriggerEntry[] = [];
    let size = 0;
    for (const partial of kept) {
      const body = text.get(partial.id);
      // A note that cannot be read here (revoked, unreadable) has no text and never fires.
      if (body === undefined) continue;
      const entry: TriggerEntry = { ...partial, text: clean(body) };
      size += 1;
      const cue = entry.trigger.cue;
      if (cue.on === "tool.call") {
        const key = cue.match.tool ?? "*";
        calls.set(key, [...(calls.get(key) ?? []), entry]);
        const response = effectiveResponse(entry.trigger.response, entry.verified, allow);
        // An ask already comes before its call; an extinct trigger never speaks.
        if (!entry.extinct && response !== undefined && response !== "require-approval" && isProvenReminder(entry.trigger, startPairings))
          proven.push(entry);
      } else if (cue.on === "tool.result") results.set(cue.match.signature, [...(results.get(cue.match.signature) ?? []), entry]);
      else if (cue.on === "user-turn") phrases.push(entry);
      else paths.push(entry);
    }
    return { calls, results, phrases, paths, proven, size };
  }

  async function indexFor(signal: AbortSignal | undefined): Promise<TriggerIndex> {
    const key = `${input.scopes.map((scope) => memoryWriteVersion(scope.memory)).join(":")}:${forced}`;
    if (cached?.key === key) return cached.index;
    const index = await buildIndex(signal);
    cached = { key, index };
    return index;
  }

  function sessionFor(sessionId: string): SessionTriggers {
    let state = sessions.get(sessionId);
    if (state === undefined) {
      state = {
        turnKey: undefined,
        lines: [],
        ids: [],
        fires: 0,
        raised: 0,
        startIds: undefined,
        start: [],
        asked: new Map(),
        watches: [],
        paths: new Set(),
        outcomes: [],
        errors: [],
        turn: 0,
        calls: new Map(),
        edited: false,
        windows: [],
      };
      sessions.set(sessionId, state);
    }
    return state;
  }

  /**
   * Fire the matched entries, strongest first, within the turn's cap. Returns the ask texts of the `require-approval`
   * fires. An extinct trigger is only watched.
   */
  /** The strongest open window a trigger relates to: its caution, 0 when none. */
  function caution(state: SessionTriggers, entry: TriggerEntry): number {
    if (sensitization === false || state.windows.length === 0) return 0;
    let best = 0;
    for (const open of state.windows) {
      const intensity = sensitizationIntensity(open, state.turn, sensitization.turns);
      if (intensity > best && triggerRelatesTo(entry.trigger, open)) best = intensity;
    }
    return best;
  }

  function fire(state: SessionTriggers, matched: readonly TriggerEntry[], callId?: string): string[] {
    const asks: string[] = [];
    // A sensitized trigger ranks by its strength plus the window's caution, so it fires first within the turn's cap.
    const raised = new Map(matched.map((entry) => [entry.id, caution(state, entry)]));
    const order = [...matched].sort(
      (left, right) => right.strength + raised.get(right.id)! - (left.strength + raised.get(left.id)!) || byStrength(left, right),
    );
    for (const entry of order) {
      const watching = state.watches.some((watch) => watch.id === entry.id);
      if (entry.extinct) {
        if (!watching)
          state.watches.push({
            id: entry.id,
            ...guarded(entry),
            extinct: true,
            ...(callId === undefined ? {} : { callId }),
            remaining: window,
            observed: 0,
          });
        continue;
      }
      if (state.fires >= maxPerTurn) continue;
      const response =
        raised.get(entry.id)! > 0
          ? sensitizedResponse(entry.trigger, entry.verified, allow)
          : effectiveResponse(entry.trigger.response, entry.verified, allow);
      if (response === undefined) continue;
      state.fires += 1;
      if (response === "require-approval") asks.push(`${ASK_PREFIX} [${entry.id}]: ${entry.text}`);
      const sensitized = raised.get(entry.id)! > 0 ? ", raised by a recent failure" : "";
      if (sensitized !== "") state.raised += 1;
      state.lines.push(`- [${entry.id}] ${RESPONSE_LABEL[response]} (${cueLabel(entry.trigger)}${sensitized}): ${entry.text}`);
      if (!state.ids.includes(entry.id)) state.ids.push(entry.id);
      if (!watching)
        state.watches.push({
          id: entry.id,
          ...guarded(entry),
          extinct: false,
          ...(callId === undefined ? {} : { callId }),
          remaining: window,
          observed: 0,
        });
    }
    return asks;
  }

  const guarded = (entry: TriggerEntry): { guards?: string } =>
    entry.trigger.guards === undefined ? {} : { guards: entry.trigger.guards };

  /** Open a window for a severe failure: newest replaces a same-id one, at most {@link MAX_SENSITIZATION_WINDOWS}. */
  function openWindow(
    state: SessionTriggers,
    id: string,
    cause: SensitizationCause,
    call?: { readonly tool: string; readonly args: unknown },
  ): void {
    const paths: string[] = [];
    const named = call?.args !== null && typeof call?.args === "object" ? (call.args as Record<string, unknown>).path : undefined;
    if (typeof named === "string" && named.length > 0) {
      const path = projectRelativePath(root, named);
      if (path !== undefined) paths.push(path);
    }
    state.windows = [
      ...state.windows.filter((open) => open.id !== id),
      { id, cause, ...(call === undefined ? {} : { tool: call.tool, args: call.args }), paths, startTurn: state.turn },
    ].slice(-MAX_SENSITIZATION_WINDOWS);
  }

  function cautionLines(state: SessionTriggers): string[] {
    if (sensitization === false) return [];
    state.windows = state.windows.filter((open) => sensitizationIntensity(open, state.turn, sensitization.turns) > 0);
    return state.windows.map((open) => sensitizationLine(open, sensitizationIntensity(open, state.turn, sensitization.turns)));
  }

  return {
    async onToolCall(sessionId, call, signal) {
      const state = sessionFor(sessionId);
      // The gate runs twice when a rewrite changes the arguments: the second round re-reads the same decision.
      const seen = state.asked.get(call.callId);
      if (seen !== undefined) return seen.ask === undefined ? undefined : { ask: seen.ask };
      if (sensitization !== false) {
        state.calls.delete(call.callId);
        state.calls.set(call.callId, { tool: call.tool, args: call.args });
        const oldest = state.calls.size > RECENT_CALLS ? state.calls.keys().next().value : undefined;
        if (oldest !== undefined) state.calls.delete(oldest);
      }
      const index = await indexFor(signal);
      if (index.size === 0) return undefined;
      const event: TriggerEvent = { on: "tool.call", tool: call.tool, args: call.args };
      const candidates = [...(index.calls.get(call.tool) ?? []), ...(index.calls.get("*") ?? [])];
      const matched = candidates.filter((entry) => triggerCueMatches(entry.trigger.cue, event));
      const asks = matched.length === 0 ? [] : fire(state, matched, call.callId);
      const ask = asks.length === 0 ? undefined : asks.join("\n");
      state.asked.set(call.callId, { ask });
      return ask === undefined ? undefined : { ask };
    },
    async onToolCompleted(sessionId, completion, signal) {
      const state = sessionFor(sessionId);
      const signature = completion.failed ? errorSignature(completion.errorText ?? completion.status) : undefined;
      const open: Watch[] = [];
      for (const watch of state.watches) {
        const own = watch.callId !== undefined && watch.callId === completion.callId;
        // A watch on a call waits for that call; a blocked fired call (the person said no) decides nothing.
        if (watch.callId !== undefined && watch.observed === 0 && !own) {
          open.push(watch);
          continue;
        }
        if (own && completion.status === "blocked") continue;
        watch.observed += 1;
        if (completion.failed && (watch.guards === undefined || watch.guards === signature)) {
          state.outcomes.push({ id: watch.id, paired: true });
          continue;
        }
        watch.remaining -= 1;
        if (watch.remaining > 0) open.push(watch);
        else if (!watch.extinct) state.outcomes.push({ id: watch.id, paired: false });
      }
      state.watches = open;
      if (sensitization !== false) {
        const call = completion.callId === undefined ? undefined : state.calls.get(completion.callId);
        const tool = completion.tool ?? call?.tool;
        const cause = severeToolCause(sensitization, {
          ...completion,
          ...(tool === undefined ? {} : { tool }),
          ...(call === undefined ? {} : { args: call.args }),
          editedThisRun: state.edited,
        });
        if (cause !== undefined && completion.callId !== undefined)
          openWindow(state, completion.callId, cause, tool === undefined ? undefined : { tool, args: call?.args });
        if (completion.status === "finished" && !completion.failed && tool !== undefined && isEditTool(tool)) state.edited = true;
        if (completion.callId !== undefined) state.calls.delete(completion.callId);
      }
      if (signature === undefined) return;
      state.errors.push({ signature, ...(completion.tool === undefined ? {} : { tool: completion.tool }) });
      if (state.errors.length > RECENT_ERRORS) state.errors.shift();
      const index = await indexFor(signal);
      const event: TriggerEvent = { on: "tool.result", signature, ...(completion.tool === undefined ? {} : { tool: completion.tool }) };
      const matched = (index.results.get(signature) ?? []).filter((entry) => triggerCueMatches(entry.trigger.cue, event));
      if (matched.length > 0) fire(state, matched);
    },
    async onPaths(sessionId, paths, signal) {
      const state = sessionFor(sessionId);
      const fresh = paths.filter((path) => !state.paths.has(path));
      if (fresh.length === 0) return;
      for (const path of fresh) state.paths.add(path);
      const index = await indexFor(signal);
      const matched = index.paths.filter((entry) => fresh.some((path) => triggerCueMatches(entry.trigger.cue, { on: "path", path })));
      if (matched.length > 0) fire(state, matched);
    },
    async render(sessionId, turn, signal) {
      const state = sessionFor(sessionId);
      if (turn.turnKey !== state.turnKey) {
        if (state.turnKey !== undefined) state.turn += 1;
        state.turnKey = turn.turnKey;
        // A negative correction of the last answer is severe; the session's first turn has no answer to correct.
        if (sensitization !== false && state.turn > 0 && turn.text !== undefined && isNegativeCorrection(turn.text))
          openWindow(state, turn.turnKey, "correction");
        state.lines = [];
        state.ids = [];
        state.fires = 0;
        state.raised = 0;
        const index = await indexFor(signal);
        state.startIds ??= index.proven.slice(0, maxPerTurn).map((entry) => entry.id);
        state.start = index.proven.filter((entry) => state.startIds!.includes(entry.id));
        if (turn.text !== undefined && index.phrases.length > 0) {
          const text = turn.text;
          const matched = index.phrases.filter((entry) => triggerCueMatches(entry.trigger.cue, { on: "user-turn", text }));
          if (matched.length > 0) fire(state, matched);
        }
      }
      const caution = cautionLines(state);
      // A reminder that fired this turn is already in the fired lines.
      const start = state.start.filter((entry) => !state.ids.includes(entry.id));
      if (state.lines.length === 0 && caution.length === 0 && start.length === 0) return undefined;
      const lines = [
        ...(state.lines.length === 0 ? [] : [HEADER, ...state.lines]),
        ...(start.length === 0
          ? []
          : [
              START_HEADER,
              ...start.map((entry) => {
                const response = effectiveResponse(entry.trigger.response, entry.verified, allow)!;
                return `- [${entry.id}] ${RESPONSE_LABEL[response]} (${cueLabel(entry.trigger)}; ${record(entry.trigger)}): ${entry.text}`;
              }),
            ]),
        ...(caution.length === 0 ? [] : [CAUTION_HEADER, ...caution]),
      ];
      return {
        lines,
        itemIds: [...state.ids, ...start.map((entry) => entry.id)],
        tokens: Math.ceil(lines.join("\n").length / 4),
        fired: state.lines.length,
        raised: state.raised,
        caution: caution.length,
        atStart: start.length,
      };
    },
    runStarted(sessionId) {
      const state = sessionFor(sessionId);
      state.fires = 0;
      state.asked.clear();
      state.edited = false;
    },
    runEnded(sessionId) {
      const state = sessions.get(sessionId);
      if (state === undefined) return;
      for (const watch of state.watches) if (watch.observed > 0 && !watch.extinct) state.outcomes.push({ id: watch.id, paired: false });
      state.watches = [];
      state.asked.clear();
    },
    takeOutcomes(sessionId) {
      const state = sessions.get(sessionId);
      if (state === undefined || state.outcomes.length === 0) return [];
      return state.outcomes.splice(0, state.outcomes.length);
    },
    recentFailure(sessionId) {
      return sessions.get(sessionId)?.errors.at(-1);
    },
    async size(signal) {
      return (await indexFor(signal)).size;
    },
    invalidate() {
      forced += 1;
    },
    forget(sessionId) {
      sessions.delete(sessionId);
    },
  };
}
