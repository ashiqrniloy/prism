import {
  type ContentBlock,
  type ContextBlock,
  type ContextDraft,
  type HookContext,
  type JsonObject,
  type Message,
  type SessionContext,
  type SessionEntry,
  withContextBlocks,
} from "@arnilo/prism";
import {
  analyzeLexical,
  contentToText,
  latestUserText,
  type Memory,
  type MemoryContextProviderOptions,
  withTailContext,
} from "@arnilo/prism-memory-system/core";
import { foldObservationalMemoryLedger } from "../session/ledger.js";
import type { MemoryFabricInjectConfig } from "./config.js";
import type { FabricDecisions } from "./decisions.js";
import type { FabricCueDuplicate, FabricCues } from "./delivery/cues.js";
import type { FabricPriming } from "./delivery/priming.js";
import type { FabricProbation } from "./delivery/probation.js";
import type { FabricProcedures } from "./delivery/procedures.js";
import { type FabricRules, ruleCandidateRows } from "./delivery/rules.js";
import type { FabricTriggers } from "./delivery/triggers.js";
import { type FabricDirectoryHandle, memoryRetractionVersion, renderFabricDirectory } from "./directory.js";
import { fitInjection } from "./excerpt.js";
import type { LessonNudges } from "./lessons.js";
import { isActiveNote } from "./lifecycle/index.js";
import { DEFAULT_RECALL_WINDOW } from "./recall.js";
import { DEFAULT_TIME_CUE_CONFIG, parseTimeCue, type TimeCueConfig } from "./retrieval/cues.js";
import { isMemoryDecisionDeliverable, type MemoryFabric } from "./types.js";

const DEFAULT_INJECT_BUDGET_TOKENS = 4000;

/** Tracks notes shown to the model in each session and records citations in assistant text. */
export interface FabricCitationTracker {
  /** Record notes shown to the model in this session (via passive injection or recall tool). */
  show(sessionId: string, noteIds: readonly string[]): void;
  /** Scan assistant response text for bracketed ids `[<id>]`. */
  observe(sessionId: string, textChunk: string): void;
  /** Return all cited ids for the session (only ids previously shown count). */
  cited(sessionId: string): readonly string[];
  /** Every id shown or received in the session so far (plan 219 Task 5: the notes Rehearsal may pair with outcomes). */
  shown(sessionId: string): readonly string[];
  /** Record notes the model received by `memory.read`: they may be cited, but a read is not a retrieval count. */
  received(sessionId: string, noteIds: readonly string[]): void;
  /**
   * Take the answering turn's cited set, or `undefined` when it cited fewer than two notes (plan 207 Task 4): the
   * ids the model received and then cited together, plus the session's turn index. Called once per completed turn.
   */
  takeCoRead(sessionId: string): { readonly ids: readonly string[]; readonly turn: number } | undefined;
  /** Take the retrieval counts accumulated since the previous call; diagnostics only, never a use. */
  takeRetrievals(sessionId: string): Readonly<Record<string, number>>;
  /** Clear tracking state for a session. */
  clear?(sessionId: string): void;
}

export function createFabricCitationTracker(): FabricCitationTracker {
  interface TrackerState {
    readonly shown: Set<string>;
    readonly cited: Set<string>;
    /** Ids cited since the last completed turn: the co-read candidate set. */
    readonly turnCited: Set<string>;
    readonly retrievals: Map<string, number>;
    suffix: string;
    turns: number;
  }
  const sessions = new Map<string, TrackerState>();
  const stateFor = (sessionId: string): TrackerState => {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { shown: new Set(), cited: new Set(), turnCited: new Set(), retrievals: new Map(), suffix: "", turns: 0 };
      sessions.set(sessionId, state);
    }
    return state;
  };
  return {
    show(sessionId: string, noteIds: readonly string[]): void {
      const state = stateFor(sessionId);
      for (const id of noteIds) {
        state.shown.add(id);
        state.retrievals.set(id, (state.retrievals.get(id) ?? 0) + 1);
      }
    },
    received(sessionId: string, noteIds: readonly string[]): void {
      const state = stateFor(sessionId);
      for (const id of noteIds) state.shown.add(id);
    },
    takeCoRead(sessionId: string) {
      const state = sessions.get(sessionId);
      if (!state) return undefined;
      const turn = state.turns;
      state.turns += 1;
      const ids = [...state.turnCited];
      state.turnCited.clear();
      return ids.length >= 2 ? { ids, turn } : undefined;
    },
    observe(sessionId: string, textChunk: string): void {
      const state = sessions.get(sessionId);
      if (!state) return;
      const text = state.suffix + textChunk;
      for (const match of text.matchAll(/\[([a-f0-9]{12})\]/g)) {
        const id = match[1]!;
        if (state.shown.has(id)) {
          state.cited.add(id);
          state.turnCited.add(id);
        }
      }
      state.suffix = text.slice(-14);
    },
    cited(sessionId: string): readonly string[] {
      const state = sessions.get(sessionId);
      return state ? [...state.cited] : [];
    },
    shown(sessionId: string): readonly string[] {
      const state = sessions.get(sessionId);
      return state ? [...state.shown] : [];
    },
    takeRetrievals(sessionId: string): Readonly<Record<string, number>> {
      const state = sessions.get(sessionId);
      if (!state) return {};
      const counts = Object.fromEntries(state.retrievals);
      state.retrievals.clear();
      return counts;
    },
    clear(sessionId: string): void {
      sessions.delete(sessionId);
    },
  };
}

/**
 * Recalled and remembered text is attacker-reachable, so every fabric context block is wrapped as
 * untrusted and inert: instructions inside it are never treated as host instructions (MINJA).
 */
/** `Memory.get` rejects more ids than this per call. */
const MAX_REVALIDATE_IDS = 1000;

export const UNTRUSTED_ENVELOPE = { untrusted: true, inert: true, injectionCapable: true } as const;

function planText(messages: readonly Message[]): string {
  for (const message of [...messages].reverse()) {
    if (message.role === "tool" && Array.isArray(message.metadata?.todos)) return JSON.stringify(message.metadata.todos).slice(0, 2000);
    for (const block of [...message.content].reverse()) {
      if (block.type === "tool_result" && block.name === "todo_write" && !block.error && block.result !== undefined)
        return JSON.stringify(block.result).slice(0, 2000);
    }
  }
  return "";
}

function visibleMemory(draft: ContextDraft, entries: readonly SessionEntry[]) {
  const blocks = (draft.context ?? []).map((block) => block.metadata);
  for (const message of draft.messages) {
    const tail = message.metadata?.contextBlocks;
    if (Array.isArray(tail)) blocks.push(...tail);
  }
  const itemIds = new Set(
    blocks.flatMap((block) => (block?.source === "memory.session" && Array.isArray(block.itemIds) ? block.itemIds : [])),
  );
  const verbatim = new Set(draft.messages.map((message) => JSON.stringify([message.role, message.content])));
  const entryIds = new Set(
    entries
      .filter((entry) => entry.message && verbatim.has(JSON.stringify([entry.message.role, entry.message.content])))
      .map((entry) => entry.id),
  );
  const reads = new Set<string>();
  const readCalls = new Map(
    draft.messages.flatMap((message) =>
      message.content.flatMap((block) =>
        block.type === "tool_call" && block.name === "read" && typeof block.arguments.path === "string"
          ? [[block.id, block.arguments.path] as const]
          : [],
      ),
    ),
  );
  const readResults: string[] = [];
  for (const message of draft.messages)
    for (const block of message.content) {
      if (block.type !== "tool_result" || block.name !== "read" || block.error) continue;
      const path = readCalls.get(block.toolCallId);
      if (path) reads.add(path);
      readResults.push(JSON.stringify(block.result));
    }
  return (hit: FabricCueDuplicate): boolean =>
    itemIds.has(hit.id) ||
    (!!hit.sourceEntryIds?.length && hit.sourceEntryIds.every((id) => entryIds.has(id))) ||
    (hit.kind === "file" && !!hit.path && (reads.has(hit.path) || readResults.some((result) => result?.includes(hit.path!))));
}

/**
 * The directory block, or nothing when the fabric holds nothing or the aggregate query fails: the index
 * is a convenience, so a store without aggregates must never fail the turn. An abort still propagates.
 */
async function directoryBlock(directory: FabricDirectoryHandle, signal: AbortSignal | undefined): Promise<ContextBlock | undefined> {
  try {
    const rendered = renderFabricDirectory(await directory.source.snapshot(signal), directory.options);
    return rendered
      ? {
          title: "Long-term memory",
          content: rendered.content,
          metadata: { source: "fabric-directory", tokens: rendered.tokens, ...UNTRUSTED_ENVELOPE },
        }
      : undefined;
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

/**
 * The pinned core block and the ids it shows, or nothing when the fabric holds nothing: a store that
 * cannot scan or read never fails the turn. An abort still propagates.
 */
async function rulesBlock(
  core: FabricRules,
  signal: AbortSignal | undefined,
): Promise<{ readonly block?: ContextBlock; readonly ids: readonly string[] }> {
  try {
    const rendered = await core.block(signal);
    if (rendered === undefined) return { ids: [] };
    return {
      ids: rendered.itemIds,
      block: {
        title: "Standing rules",
        content: rendered.content,
        metadata: { source: "fabric-rules", itemIds: rendered.itemIds, tokens: rendered.tokens, ...UNTRUSTED_ENVELOPE },
      },
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ids: [] };
  }
}

/**
 * Whether every core note an epoch shows is still readable and still core-eligible in some active scope.
 * `false` means another process (or a file edit the reconcile picked up) retracted one; `undefined` means the
 * store could not answer. One bounded `get` per scope, so additive writes never reach this check. An abort
 * still propagates.
 */
async function rulesStillShown(
  memories: readonly Memory[],
  ids: readonly string[],
  signal: AbortSignal | undefined,
): Promise<boolean | undefined> {
  try {
    const shown = new Set<string>();
    await Promise.all(
      memories.map(async (memory) => {
        for (let offset = 0; offset < ids.length; offset += MAX_REVALIDATE_IDS) {
          const records = await memory.get(ids.slice(offset, offset + MAX_REVALIDATE_IDS), signal === undefined ? {} : { signal });
          for (const row of ruleCandidateRows(records.map((record) => ({ id: record.id, createdAt: "", metadata: record.metadata })))) {
            shown.add(row.id);
          }
        }
      }),
    );
    return ids.every((id) => shown.has(id));
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

/** Adaptive passive delivery: pointer cards by default, full notes for a session that does not use tools. */
export type FabricDeliveryMode = "pointers" | "excerpts";

export interface FabricDeliveryState {
  readonly mode: FabricDeliveryMode;
  /** Consecutive user turns with a partial-selection cue since the last `memory.*` call. */
  readonly cueTurns: number;
  /** The persisted user entry that last advanced the counter; rebuilds of that turn are idempotent. */
  readonly turn?: string;
  readonly reason: string;
}

/** The package session-state slice this state machine needs. */
export interface FabricDeliveryStateStore {
  get(session: SessionContext): JsonObject | undefined;
  set(session: SessionContext, value: JsonObject): Promise<void>;
}

const PARTIAL_SELECTION_CUE =
  /\b(?:all|any|compare|count|each|earliest|every|first|how many|last|latest|least|list|most|number of|oldest|order|timeline|when|which|who)\b/iu;

/** Whether the turn asks for a selection, list, count, comparison, or time ordering. */
export function hasPartialSelectionCue(text: string): boolean {
  return PARTIAL_SELECTION_CUE.test(text);
}

/** Parse persisted delivery state; unknown or inconsistent fields fall back to pointer delivery. */
export function readFabricDeliveryState(raw: JsonObject | undefined): FabricDeliveryState {
  const cueTurns = typeof raw?.cueTurns === "number" && Number.isFinite(raw.cueTurns) ? Math.max(0, Math.floor(raw.cueTurns)) : 0;
  const mode: FabricDeliveryMode = raw?.mode === "excerpts" && cueTurns >= 2 ? "excerpts" : "pointers";
  const reason = typeof raw?.reason === "string" ? raw.reason : mode === "excerpts" ? "no memory tool use after 2 cued turns" : "start";
  const turn = typeof raw?.turn === "string" ? raw.turn : undefined;
  return { mode, cueTurns, reason, ...(turn === undefined ? {} : { turn }) };
}

/**
 * Advance the per-session state machine at most once per persisted user turn. The second cued turn
 * without a `memory.*` call switches this turn to excerpts; a tool call resets the counter.
 */
export async function noteFabricDeliveryTurn(
  store: FabricDeliveryStateStore,
  session: SessionContext,
  turn: string,
  text: string,
): Promise<FabricDeliveryMode> {
  const current = readFabricDeliveryState(store.get(session));
  if (current.turn === turn) return current.mode;
  const cueTurns = current.cueTurns + (hasPartialSelectionCue(text) ? 1 : 0);
  const mode: FabricDeliveryMode = cueTurns >= 2 ? "excerpts" : "pointers";
  const reason =
    mode === "excerpts" ? "no memory tool use after 2 cued turns" : cueTurns > 0 ? `cued turn ${cueTurns} of 2` : current.reason;
  await store.set(session, { mode, cueTurns, turn, reason });
  return mode;
}

/** A `memory.*` tool call switches the session back to pointer delivery for later turns. */
export async function resetFabricDeliveryState(store: FabricDeliveryStateStore, session: SessionContext): Promise<void> {
  const current = readFabricDeliveryState(store.get(session));
  await store.set(session, {
    mode: "pointers",
    cueTurns: 0,
    ...(current.turn === undefined ? {} : { turn: current.turn }),
    reason: "memory tool used",
  });
}

/** Blocks recalled for the request itself: they always sit right after it. The rest react to what the turn does. */
const REQUEST_SOURCES: ReadonlySet<string> = new Set(["fabric-semantic", "fabric-probation", "fabric-user-notes"]);

/** One session's tail: the topic-injected lines for the current user turn, plus the cues added to it. */
interface SessionTail {
  readonly key: string;
  /** Header first when there are topic hits; empty otherwise. */
  readonly lines: readonly string[];
  readonly ids: readonly string[];
  readonly coverageById: Readonly<Record<string, number>>;
  /** Cue lines already added for this user turn, kept so a rebuild of the same turn is byte-identical. */
  readonly cueLines: string[];
  readonly cueIds: string[];
}

export function createFabricContext(
  memory: Memory,
  recall: MemoryFabric["recall"],
  inject: false | MemoryFabricInjectConfig = false,
  options: MemoryContextProviderOptions = {},
  directory?: FabricDirectoryHandle,
  tracker: FabricCitationTracker = createFabricCitationTracker(),
  touchedPaths?: (sessionId: string) => readonly string[],
  core?: FabricRules,
  cues?: FabricCues,
  memories: readonly Memory[] = [memory],
  delivery?: FabricDeliveryStateStore,
  decisions?: FabricDecisions,
  lessonNudges?: Pick<LessonNudges, "take" | "forget">,
  recallWindow: number = DEFAULT_RECALL_WINDOW,
  probation?: {
    readonly channel: FabricProbation;
    /** Told once per session which candidates went out (STM's `probation` record). */
    readonly delivered?: (session: SessionContext, ids: readonly string[]) => Promise<void>;
  },
  timeCue: TimeCueConfig = DEFAULT_TIME_CUE_CONFIG,
  procedures?: {
    readonly delivery: FabricProcedures;
    /** Tool names this session has called (`tool.started`). */
    readonly tools: (sessionId: string) => readonly string[];
    /** The session's episode scope text, when the session tier has one. */
    readonly scope?: (session: SessionContext) => string | undefined;
  },
  triggers?: {
    readonly delivery: FabricTriggers;
    /** Told about a fault; the block is then left out, never the run failed. */
    readonly fault: (error: unknown) => void;
  },
  priming?: {
    readonly delivery: FabricPriming;
    /** The session's episode scope text, when the session tier has one. */
    readonly scope: (session: SessionContext) => string | undefined;
  },
) {
  const cache = new Map<string, SessionTail>();
  /**
   * One session epoch's prefix: the directory, standing rules and scope pre-activation blocks. `ids` are the rules the
   * block shows (revalidated each request); `primed` the scope block's notes and exemplar (the `priming` term's input).
   */
  const snapshots = new Map<
    string,
    {
      version: number;
      scope: string | undefined;
      blocks: readonly ContextBlock[];
      ids: readonly string[];
      primed: readonly string[];
    }
  >();
  const invalidate = () => {
    directory?.source.invalidate();
    core?.invalidate();
    cues?.invalidate();
    procedures?.delivery.invalidate();
    triggers?.delivery.invalidate();
  };
  /** Per session, for the current user turn: where each delivered block sits, counted in messages after the request. */
  const anchors = new Map<
    string,
    { readonly turn: string; readonly at: Map<string, { readonly text: string; readonly offset: number }> }
  >();
  /**
   * Places the blocks after the latest user message. A block keeps the place where its text first appeared in the turn,
   * so later tool rounds are appended after it. Re-adding it last on every request put recalled transcripts after the
   * newest tool result, and models started the task again (plan 223 Task 0.6); it also left the block uncacheable. A
   * block never precedes the user message, so it cannot be hoisted into the prefix.
   */
  const withTail = (draft: ContextDraft, blocks: readonly ContextBlock[], sessionId: string, turn: string | undefined) => {
    if (blocks.length === 0) return draft;
    const { messages } = draft;
    const request = messages.map((message) => message.role).lastIndexOf("user");
    let placed = anchors.get(sessionId);
    if (turn !== undefined && placed?.turn !== turn) {
      placed = { turn, at: new Map() };
      anchors.set(sessionId, placed);
    }
    const groups = new Map<number, ContextBlock[]>();
    for (const block of blocks) {
      const source = String(block.metadata?.source);
      const opening = REQUEST_SOURCES.has(source);
      const text = JSON.stringify([block.title, block.content]);
      const known = turn === undefined ? undefined : placed?.at.get(source);
      const offset = opening ? 0 : known?.text === text ? known.offset : messages.length - request - 1;
      if (!opening && turn !== undefined) placed?.at.set(source, { text, offset });
      let index = request < 0 ? messages.length : Math.min(messages.length, request + 1 + offset);
      // Never between a tool call and its results.
      while (index < messages.length && messages[index]!.role === "tool") index += 1;
      groups.set(index, [...(groups.get(index) ?? []), block]);
    }
    const output: Message[] = [];
    for (let index = 0; index <= messages.length; index += 1) {
      const group = groups.get(index);
      if (group !== undefined) output.push(...withTailContext({ messages: [] }, group).messages);
      if (index < messages.length) output.push(messages[index]!);
    }
    return { ...draft, messages: output };
  };
  return {
    /**
     * The directory and standing-rules blocks last built for this session (Rehearsal's project context, plan 219
     * Task 2): read from the pinned snapshot, never a new query. Empty before the session's first build.
     */
    prefixBlocks(sessionId: string): readonly ContextBlock[] {
      return snapshots.get(sessionId)?.blocks ?? [];
    },
    /** The note ids this session's epoch primed (plan 220 Task 5); empty before the first build or with no scope. */
    primed(sessionId: string): readonly string[] {
      return snapshots.get(sessionId)?.primed ?? [];
    },
    refresh(sessionId?: string): void {
      if (sessionId === undefined) snapshots.clear();
      else snapshots.delete(sessionId);
      invalidate();
    },
    forget(sessionId: string): void {
      snapshots.delete(sessionId);
      cache.delete(sessionId);
      anchors.delete(sessionId);
      lessonNudges?.forget(sessionId);
      probation?.channel.forget(sessionId);
      procedures?.delivery.forget(sessionId);
      triggers?.delivery.forget(sessionId);
    },
    async build(draft: ContextDraft, context: HookContext): Promise<ContextDraft> {
      const sessionId = context.session?.id ?? context.sessionId;
      const version = memories.reduce((sum, memory) => sum + memoryRetractionVersion(memory), 0);
      // The epoch's scope (plan 220 Task 5): a scope change starts a new epoch, so the primed block follows the episode.
      const scope =
        priming === undefined || context.session === undefined ? undefined : priming.scope(context.session)?.trim() || undefined;
      let pinned = snapshots.get(sessionId);
      if (pinned !== undefined && pinned.scope !== scope) pinned = undefined;
      let degraded = false;
      if (pinned !== undefined && pinned.version === version && pinned.ids.length > 0) {
        // Only what the frozen prefix displays is revalidated, so another process's additive writes keep it byte-stable.
        const shown = await rulesStillShown(memories, pinned.ids, context.signal);
        if (shown === false) pinned = undefined;
        else degraded = shown === undefined;
      }
      if (pinned === undefined || pinned.version !== version) {
        // An epoch must see external writes even when this process's write counters did not change.
        invalidate();
        cache.delete(sessionId);
        const index = directory ? await directoryBlock(directory, context.signal) : undefined;
        const coreResult = core ? await rulesBlock(core, context.signal) : { ids: [] };
        // Scope pre-activation: one recall over the scope text per epoch, de-duplicated against the rules block.
        const primedBlock =
          priming === undefined || scope === undefined
            ? undefined
            : await priming.delivery.block(scope, new Set(coreResult.ids), context.signal);
        pinned = {
          version,
          scope,
          blocks: [
            ...(index ? [index] : []),
            ...(coreResult.block ? [coreResult.block] : []),
            ...(primedBlock === undefined
              ? []
              : [
                  {
                    title: "Primed memory",
                    content: primedBlock.content,
                    metadata: {
                      source: "memory-priming",
                      itemIds: [...primedBlock.itemIds, ...(primedBlock.exemplarId === undefined ? [] : [primedBlock.exemplarId])],
                      tokens: primedBlock.tokens,
                      ...UNTRUSTED_ENVELOPE,
                    },
                  },
                ]),
          ],
          ids: coreResult.ids,
          primed:
            primedBlock === undefined
              ? []
              : [...primedBlock.itemIds, ...(primedBlock.exemplarId === undefined ? [] : [primedBlock.exemplarId])],
        };
        snapshots.set(sessionId, pinned);
        if (pinned.primed.length > 0) tracker.show(sessionId, pinned.primed);
      }
      // A store that cannot confirm the core fails closed for this request: the snapshot stays, the block is not resent.
      const blocks = degraded ? pinned.blocks.filter((block) => block.metadata?.source !== "fabric-rules") : pinned.blocks;
      const prefix = (blocks.length ? withContextBlocks(draft, blocks) : undefined) ?? draft;
      const tailBlocks: ContextBlock[] = [];
      // The lesson nudge (plan 209 Task 4) is per request, not per user turn: it sits outside the turn cache, is taken
      // once, and is pushed before any early return. Fixed text and an exchange id only, so it carries no envelope.
      const nudge = lessonNudges?.take(sessionId);
      if (nudge !== undefined) tailBlocks.push({ title: "Memory nudge", content: nudge, metadata: { source: "fabric-lesson-nudge" } });
      // Probation (plan 219 Task 5): unverified candidates once per session at its first turn, in the tail only.
      if (probation !== undefined && context.session !== undefined) {
        const opening = [...(await context.session.entries())]
          .reverse()
          .find((entry) => entry.kind === "message" && entry.message?.role === "user");
        if (opening !== undefined) {
          const text = latestUserText(draft.messages) ?? contentToText(opening.message!.content);
          const delivered = await probation.channel.block(context.session, opening.id, text, context.signal);
          if (delivered !== undefined) {
            // The verified user lane first: it is trusted more than the unverified candidates beside it.
            if (delivered.userBlock !== undefined) tailBlocks.push(delivered.userBlock);
            if (delivered.block !== undefined) tailBlocks.push(delivered.block);
            if (delivered.fresh) {
              tracker.show(sessionId, [...delivered.userIds, ...delivered.candidateIds]);
              // Only candidates start verification by use; a user-lane note is already verified.
              if (delivered.candidateIds.length > 0) await probation.delivered?.(context.session, delivered.candidateIds);
            }
          }
        }
      }
      // Procedures by cue (plan 220 Task 2): their own tail block, once per session per procedure, verified-only bodies.
      if (procedures !== undefined && context.session !== undefined) {
        const turnEntry = [...(await context.session.entries())]
          .reverse()
          .find((entry) => entry.kind === "message" && entry.message?.role === "user");
        if (turnEntry !== undefined) {
          const scope = procedures.scope?.(context.session);
          const shown = await procedures.delivery.render(context.session, {
            turnKey: turnEntry.id,
            turn: latestUserText(draft.messages) ?? contentToText(turnEntry.message!.content),
            paths: touchedPaths?.(sessionId) ?? [],
            tools: procedures.tools(sessionId),
            ...(scope === undefined ? {} : { scope }),
            exclude: () => new Set([...(snapshots.get(sessionId)?.ids ?? []), ...(snapshots.get(sessionId)?.primed ?? [])]),
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          });
          if (shown !== undefined) {
            if (shown.fresh.length > 0) tracker.show(sessionId, shown.fresh);
            const content = shown.lines.join("\n");
            tailBlocks.push({
              title: "Procedural memory",
              content,
              metadata: { source: "fabric-procedures", itemIds: shown.itemIds, tokens: shown.tokens, ...UNTRUSTED_ENVELOPE },
            });
          }
        }
      }
      // Conditioned responses (plan 220 Task 4): this turn's fired lines in their own tail block. A fault leaves the block
      // out and never fails the run.
      if (triggers !== undefined && context.session !== undefined) {
        try {
          const turnEntry = [...(await context.session.entries())]
            .reverse()
            .find((entry) => entry.kind === "message" && entry.message?.role === "user");
          if (turnEntry !== undefined) {
            const fired = await triggers.delivery.render(
              sessionId,
              { turnKey: turnEntry.id, text: latestUserText(draft.messages) ?? contentToText(turnEntry.message?.content ?? []) },
              context.signal,
            );
            if (fired !== undefined) {
              tracker.show(sessionId, fired.itemIds);
              tailBlocks.push({
                title: "Conditioned responses",
                content: fired.lines.join("\n"),
                metadata: {
                  source: "fabric-triggers",
                  itemIds: fired.itemIds,
                  tokens: fired.tokens,
                  // Counts only (plan 220.1 Task 4): a caution-only block raised no trigger, and says so.
                  fired: fired.fired,
                  raised: fired.raised,
                  caution: fired.caution,
                  atStart: fired.atStart,
                  ...UNTRUSTED_ENVELOPE,
                },
              });
            }
          }
        } catch (error) {
          if (context.signal?.aborted) throw error;
          triggers.fault(error);
        }
      }
      // Path cues are a delivery tier on their own: they run whether or not topic injection is on.
      const entries = (await context.session?.entries()) ?? [];
      const user = [...entries].reverse().find((entry) => entry.kind === "message" && entry.message?.role === "user");
      if (!inject && cues === undefined) return withTail(prefix, tailBlocks, sessionId, user?.id);
      // No stable persisted turn identity means no passive recall and no per-turn cue budget.
      if (!user) return withTail(prefix, tailBlocks, sessionId, undefined);
      let turnText: string | undefined = latestUserText(draft.messages) ?? contentToText(user.message!.content);
      let tail = cache.get(sessionId);
      if (tail === undefined || tail.key !== user.id) {
        let lines: string[] = [];
        let ids: string[] = [];
        let coverageById: Record<string, number> = {};
        if (inject) {
          const latest =
            (typeof options.query === "function" ? options.query({ messages: draft.messages }) : options.query) ??
            latestUserText(draft.messages) ??
            contentToText(user.message!.content);
          turnText = latest;
          // The time cue (plan 219.1 Task 5): relative to the persisted user turn, a ranking prior, never a filter.
          const period = timeCue.enabled ? parseTimeCue(latest.slice(0, 2000), user.timestamp) : { text: latest.slice(0, 2000) };
          const state = foldObservationalMemoryLedger(entries).taskState;
          const plan = planText(draft.messages) || planText(entries.flatMap((entry) => (entry.message ? [entry.message] : [])));
          const query =
            inject.query === "user"
              ? period.text
              : [period.text, state ? JSON.stringify(state).slice(0, 2000) : "", plan].filter(Boolean).join("\n");
          const result = query.trim()
            ? await recall(query, {
                ...(period.cue === undefined ? {} : { time: period.cue }),
                kinds: inject.kinds,
                minSimilarity: inject.minSimilarity ?? 0.2,
                topK: recallWindow,
                // Injection never shows archived notes, so it never pays for the archive query either.
                archiveSearch: false,
                ...(pinned.primed.length === 0 ? {} : { primed: pinned.primed }),
                signal: context.signal,
                ...(touchedPaths === undefined ? {} : { touchedPaths: touchedPaths(sessionId) }),
              })
            : { hits: [] };
          let fullTextScore = inject.fullTextScore;
          if (delivery !== undefined) {
            const mode = await noteFabricDeliveryTurn(delivery, context.session!, user.id, contentToText(user.message!.content));
            if (mode === "excerpts") fullTextScore = 0;
          }
          const duplicate = visibleMemory(draft, entries);
          const asOfMs = Date.now();
          // A candidate, trust-flagged, or inactive/archived note is never injected passively; only tool recall sees it.
          let eligible = result.hits.filter(
            (hit) => isActiveNote(hit, { asOfMs }) && (hit.flags?.length ?? 0) === 0 && isMemoryDecisionDeliverable(hit) && !duplicate(hit),
          );
          // P4/P3 share one call (plan 202 Task 12): skip injection when memory is clearly not needed,
          // and drop only candidates the model places clearly below the relevance band.
          if (decisions !== undefined && (decisions.enabled("P4") || decisions.enabled("P3")) && eligible.length > 0) {
            const gate = await decisions.evaluateTurn({
              text: latest,
              candidates: eligible.slice(0, 32).map((hit) => ({ id: hit.id, text: hit.content })),
            });
            if (gate.needed === false) eligible = [];
            else if (gate.irrelevant !== undefined) eligible = eligible.filter((hit) => !gate.irrelevant!.has(hit.id));
          }
          // Evidence-sized delivery: whole notes by rank up to the budget, and the best hit always
          // shown (as an excerpt when it alone exceeds the budget) so the budget cannot hide it.
          const { hits, lines: semanticLines } = fitInjection(
            eligible,
            analyzeLexical(query),
            inject.budgetTokens ?? DEFAULT_INJECT_BUDGET_TOKENS,
            inject.topK ?? 12,
            eligible.length,
            inject.minScore,
            fullTextScore,
            inject.cardExcerpt,
          );
          if (semanticLines.length > 0) {
            lines = semanticLines;
            ids = hits.map((hit) => hit.id);
            coverageById = Object.fromEntries(hits.filter((hit) => hit.coverage !== undefined).map((hit) => [hit.id, hit.coverage!]));
          }
          if (ids.length > 0) tracker.show(sessionId, ids);
        }
        tail = { key: user.id, lines, ids, coverageById, cueLines: [], cueIds: [] };
        cache.set(sessionId, tail);
      }
      // Path cues arrive after the topic block and get a block of their own; they show once per session.
      const cue =
        cues === undefined || touchedPaths === undefined
          ? undefined
          : await cues.render(context.session!, touchedPaths(sessionId), {
              turnKey: user.id,
              exclude: () => new Set([...pinned.ids, ...pinned.primed, ...tail.ids, ...tail.cueIds]),
              duplicate: () => visibleMemory(draft, entries),
              ...(turnText === undefined ? {} : { query: turnText }),
              signal: context.signal,
            });
      if (cue) {
        tail.cueLines.push(...cue.lines);
        tail.cueIds.push(...cue.itemIds);
        tracker.show(sessionId, cue.itemIds);
      }
      // The topic block belongs to the request; cues arrive with the file that raised them, so they are their own block.
      for (const [source, lines, itemIds, coverageById] of [
        ["fabric-semantic", tail.lines, tail.ids, tail.coverageById],
        ["fabric-cues", tail.cueLines, tail.cueIds, {}],
      ] as const) {
        if (lines.length === 0) continue;
        const content = lines.join("\n");
        tailBlocks.push({
          title: "Semantic memory",
          content,
          metadata: { source, itemIds: [...itemIds], coverageById, tokens: Math.ceil(content.length / 4), ...UNTRUSTED_ENVELOPE },
        });
      }
      return withTail(prefix, tailBlocks, sessionId, user.id);
    },
    observe(content: ContentBlock, context: HookContext): void {
      if (!context.session || content.type !== "text") return;
      tracker.observe(context.session.id, content.text);
    },
    cited(context: HookContext): readonly string[] {
      return context.session ? tracker.cited(context.session.id) : [];
    },
    tracker,
  };
}
