/** Plan 255 Task 12: auto, overflow and manual compaction of a session's branch, moved out of `session.ts`. */

import { isCompactionEntryData, resolveKeptStartIndex } from "../../compaction.js";
import type {
  Agent,
  CompactionEntryData,
  CompactionOptions,
  CompactionReason,
  CompactionResult,
  Message,
  ModelSpec,
  ResolvedRunOptions,
  SessionEntry,
} from "../../contracts.js";
import { DEFAULT_COMPACTION_TRIGGER, resolveShouldCompact } from "../../contracts.js";
import { estimateAssemblyTokens, estimateMessageTokens, estimateTextTokens, resolveInputCap } from "../../models/estimate.js";
import { raceRunAbort } from "../../provider-kit/abort-race.js";
import { errorToErrorInfo, redactSecrets } from "../../redaction.js";
import { foldExternalState } from "../../session/external-state.js";
import { foldPackageState } from "../../session/state.js";
import type { SessionContextSnapshot } from "../../session-stores.js";
import { createSessionEntry, sessionLinksOfEntry, snapshotTail } from "../../session-stores.js";
import { mergeCompaction, throwIfAbortedSignal, withoutTrailingInput } from "../helpers.js";
import { tryAgentRuntime } from "../runtime-registry.js";
import type { RuntimeAgentSession } from "../session.js";

export async function autoCompact(
  session: RuntimeAgentSession,
  runId: string,
  options: ResolvedRunOptions,
  signal: AbortSignal,
  inputMessages: readonly Message[],
): Promise<void> {
  const resolved = await resolveAutoCompact(session, runId, options, signal, undefined);
  if (!resolved) return;
  await compactBranchResilient(session, resolved, runId, signal, "auto", options.model ?? session.agent.config.model);
  const compacted = await session.snapshot();
  session.replaceHistory(withoutTrailingInput(compacted.messages, inputMessages));
}

export async function autoCompactTurn(
  session: RuntimeAgentSession,
  runId: string,
  options: ResolvedRunOptions,
  signal: AbortSignal,
  turn: number,
): Promise<void> {
  const resolved = await resolveAutoCompact(session, runId, options, signal, turn);
  if (!resolved) return;
  await compactBranchResilient(session, resolved, runId, signal, "auto", options.model ?? session.agent.config.model);
}

/**
 * Compact because the provider rejected the request for size (plan 194 Task 3). The provider
 * already decided, so `compaction.when` is not consulted; a failure propagates so recovery can
 * fail closed with `ContextOverflowError` instead of retrying an oversized request.
 */
export async function compactOverflow(
  session: RuntimeAgentSession,
  runId: string,
  options: ResolvedRunOptions,
  signal: AbortSignal,
  inputMessages: readonly Message[],
): Promise<void> {
  const compaction = mergeCompaction(session.agent.config.compaction, options.compaction) ?? {};
  await session.compactBranch(compaction, runId, signal, "overflow", options.model ?? session.agent.config.model);
  const compacted = await session.snapshot();
  session.replaceHistory(withoutTrailingInput(compacted.messages, inputMessages));
}

/** Whether `compaction: false` is in effect for this run; the run's value wins over the agent's. */
export function compactionDisabled(session: { readonly agent: Agent }, options: Pick<ResolvedRunOptions, "compaction">): boolean {
  return (options.compaction ?? session.agent.config.compaction) === false;
}

/**
 * Resolve the auto-compaction decision, or `undefined` when there is nothing to do. A
 * `compaction.when` handler votes `true`/`false` or abstains; the kernel trigger is the fallback
 * used only when every registered handler abstains (or none is registered). That trigger is
 * `compaction.trigger`, else `thresholdEntries`, else {@link DEFAULT_COMPACTION_TRIGGER} (plan 229
 * Task 4); `compaction: false` turns the kernel trigger off.
 */
export async function resolveAutoCompact(
  session: RuntimeAgentSession,
  runId: string,
  options: ResolvedRunOptions,
  signal: AbortSignal,
  turn: number | undefined,
): Promise<CompactionOptions | undefined> {
  const agentCompaction = session.agent.config.compaction;
  const disabled = compactionDisabled(session, options);
  const compaction = mergeCompaction(agentCompaction, options.compaction);
  const usesDefault = !disabled && compaction?.trigger === undefined && compaction?.thresholdEntries === undefined;
  const hasWhen = session.hooks().has("compaction.when");
  if (disabled && !hasWhen) return undefined;
  const snapshot = await session.snapshot();
  // A branch that just compacted keeps its fresh summary: no second pass over the same entries.
  if (snapshot.entries.at(-1)?.kind === "compaction") return undefined;
  let estimated: number | undefined;
  // The branch (messages plus carried summaries) plus what the last main turn sent beside it: instructions,
  // rendered context blocks and tool declarations. Without that overhead a trigger set at a share of the input
  // cap fired late by the size of every block a package or host adds (a memory block, a retrieval), and the
  // provider's overflow did the compacting. At a run's start it is the previous turn's, the nearest measure.
  const estimateInputTokens = () =>
    (estimated ??=
      branchMessageTokens(snapshot) +
      snapshot.summaries.reduce((sum, summary) => sum + estimateTextTokens(summary), 0) +
      (session.requestOverheadTokens?.() ?? 0));
  if (hasWhen) {
    // Tri-state: `true` compacts, `false` vetoes, and an abstention (`undefined`) falls through to
    // the configured trigger, so a handler with nothing to say cannot disable the host's gate.
    const decision = await session.hooks().decide("compaction.when", {
      sessionId: session.id,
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
  const spec = reads ? await describeModelForCap(session, options.model ?? session.agent.config.model) : undefined;
  if (usesDefault) {
    try {
      resolveInputCap({}, spec);
    } catch {
      // No resolvable cap: no default trigger, and one note per agent. A configured trigger keeps failing loudly.
      noteNoDefaultTrigger(session, spec);
      return undefined;
    }
  }
  const compact = await resolveShouldCompact(trigger === undefined ? { thresholdEntries: settings.thresholdEntries } : { trigger }, {
    sessionId: session.id,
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
export async function describeModelForCap(session: { readonly agent: Agent }, spec: ModelSpec | undefined): Promise<ModelSpec | undefined> {
  if (!spec || spec.limits?.contextWindow !== undefined) return spec;
  const packages = tryAgentRuntime(session.agent)?.packages;
  return packages ? packages.describeModel(spec) : spec;
}

/** The model's input cap for sizing a compaction, or `undefined` when none resolves (plan 229 Task 5). */
export async function inputCapFor(session: { readonly agent: Agent }, model: ModelSpec | undefined): Promise<number | undefined> {
  try {
    return resolveInputCap({}, await describeModelForCap(session, model));
  } catch {
    return undefined;
  }
}

export function noteNoDefaultTrigger(session: RuntimeAgentSession, spec: ModelSpec | undefined): void {
  if (agentsNotedWithoutCap.has(session.agent)) return;
  agentsNotedWithoutCap.add(session.agent);
  const name = spec ? `${spec.provider}/${spec.model}` : "the agent's model";
  tryAgentRuntime(session.agent)?.packages.kernelNote(
    "info",
    `No automatic compaction: ${name} declares no context window. Set model limits or compaction.trigger.`,
  );
}

/**
 * Compact, falling back to continuing uncompacted with a `compaction_failed` event. The trigger
 * decision stays outside session seam: an unresolvable input cap is a host config error and must
 * fail loudly, while a summarizer/strategy failure is a runtime hiccup the run survives.
 */
export async function compactBranchResilient(
  session: RuntimeAgentSession,
  options: CompactionOptions,
  runId: string | undefined,
  signal: AbortSignal | undefined,
  trigger: CompactionReason,
  model: ModelSpec | undefined,
): Promise<void> {
  try {
    await session.compactBranch(options, runId, signal, trigger, model);
  } catch (error) {
    session.emit({ type: "compaction.completed", sessionId: session.id, runId, trigger, error: errorToErrorInfo(error) });
  }
}

export async function compactBranch(
  session: RuntimeAgentSession,
  options: CompactionOptions,
  runId: string | undefined,
  signal: AbortSignal | undefined,
  trigger: CompactionReason,
  model: ModelSpec | undefined,
): Promise<CompactionResult> {
  throwIfAbortedSignal(signal);
  const snapshot = await session.snapshot();
  const entries = snapshot.entries;
  const tail = snapshotTail(snapshot);
  const inputCapTokens = await inputCapFor(session, model);
  const secrets = options.secrets ?? [];
  // The `compaction` slot owns the implementation (roadmap §2.5); `CompactionOptions` only sizes it.
  const compactor = session.slots().resolve("compaction", session.agent.config.slots?.compaction);
  const owner = session.slots().ownerOf("compaction", session.agent.config.slots?.compaction);
  const context = {
    sessionId: session.id,
    entries,
    keepRecentEntries: options.keepRecentEntries,
    ...(inputCapTokens === undefined ? {} : { inputCapTokens }),
    ...(options.maxSummaryChars === undefined ? {} : { maxSummaryChars: options.maxSummaryChars }),
    trigger,
    secrets,
    metadata: options.metadata,
    signal,
    // A package owner can read its own session (ledger, per-session knobs); a host or kernel compactor gets none.
    ...(owner === "host" || owner === "kernel" ? {} : { session: session.sessionContextFor(owner) }),
  };
  session.emit({ type: "compaction.started", sessionId: session.id, runId });
  let result = await raceRunAbort(compactor.compact(context), signal);
  result = { ...result, summary: redactSecrets(result.summary, secrets) };
  const source = result.entries?.find((entry) => entry.kind === "compaction");
  const readLeafId = snapshot.leafId;
  let branch = entries;
  let data = isCompactionEntryData(source?.data) ? source.data : undefined;
  if (data && tail.branchLength !== entries.length) data = neverBeforePrevious(entries, data);
  if (data && dropsConversation(entries, data, runId !== undefined)) {
    // The run's prompt may sit before an earlier compaction, where the tail this snapshot holds does not reach.
    const whole = await session.entries();
    const leafIndex = whole.findIndex((e) => e.id === readLeafId);
    if (leafIndex >= 0) branch = whole.slice(0, leafIndex + 1);
    data = keepRunInput(branch, data);
  }
  if (data) data = keepPinnedEntries(branch, data);
  const entry = await session.serialAppend(async () => {
    // Plan 230 Task 3: the checkpoint folds the branch the compactor read, so it is written only when the
    // entry lands on that branch's tip. Rebased onto a tip that moved meanwhile, it goes without one.
    const checkpoint = data && session.currentLeafId === readLeafId ? compactionCheckpoint(branch, data, tail) : undefined;
    const built = createSessionEntry({
      sessionId: session.id,
      parentId: session.currentLeafId,
      runId,
      kind: "compaction",
      summary: result.summary,
      data: checkpoint ? { ...data, checkpoint } : data,
    });
    await session.appendNow(built, { signal });
    session.lastCompactionId = built.id;
    return built;
  });
  const finalResult = { ...result, entries: [entry] };
  const throughIndex = data?.throughEntryId ? entries.findIndex((e) => e.id === data.throughEntryId) : -1;
  const entriesCompacted =
    throughIndex >= 0 ? throughIndex + 1 : resolveKeptStartIndex(entries, { keepRecentEntries: options.keepRecentEntries, inputCapTokens });
  session.emit({ type: "compaction.completed", sessionId: session.id, runId, summary: finalResult.summary, entriesCompacted, trigger });
  await session.rebuildHistory();
  return finalResult;
}

/** Agents already told their model has no cap for the default compaction trigger: one note per agent. */
const agentsNotedWithoutCap = new WeakSet<Agent>();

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

/** A message a provider takes as conversation; system text travels in its own field on some of them. */
const isConversation = (entry: SessionEntry): boolean =>
  entry.kind === "message" && entry.message !== undefined && entry.message.role !== "system";

/**
 * A tail read puts the kept entries of the previous compaction first, though they sit before its cut. A compactor that
 * keeps one of them (or everything) would so end its cut before the previous one, and the next request would replay what
 * that one removed: the cut never moves back.
 */
function neverBeforePrevious(entries: readonly SessionEntry[], data: CompactionEntryData): CompactionEntryData {
  const previous = entries.filter((entry) => entry.kind === "compaction" && isCompactionEntryData(entry.data)).at(-1)?.data;
  const throughEntryId = isCompactionEntryData(previous) ? previous.throughEntryId : undefined;
  if (throughEntryId === undefined) return data;
  const indexOf = (id: string) => entries.findIndex((entry) => entry.id === id);
  if (data.throughEntryId !== undefined && (indexOf(data.throughEntryId) < 0 || indexOf(data.throughEntryId) >= indexOf(throughEntryId)))
    return data;
  return { ...data, throughEntryId };
}

/** The newest tool round while one of its calls still waits for a result (a resume): the call message and its results so far. */
function openRound(messages: readonly SessionEntry[]): readonly SessionEntry[] {
  let call = messages.length - 1;
  while (messages[call]?.message?.role === "tool") call -= 1;
  const round = messages.slice(Math.max(0, call));
  const answered = new Set(
    round.flatMap((e) => (e.message?.content ?? []).flatMap((b) => (b.type === "tool_result" ? [b.toolCallId] : []))),
  );
  const waits = messages[call]?.message?.content.some(
    (block) => block.type === "tool_call" && block.authority !== "provider-hosted" && !answered.has(block.id),
  );
  return waits ? round : [];
}

/**
 * Whether the run's next request would hold the summary alone (plan 223 Task 1): `data` replays no message. Between runs
 * the next input is enough, except for a suspended call: the result its resume brings must find it.
 */
function dropsConversation(entries: readonly SessionEntry[], data: CompactionEntryData, inRun: boolean): boolean {
  if (data.throughEntryId === undefined) return false;
  const keep = new Set(data.keepEntryIds ?? []);
  const throughIndex = entries.findIndex((entry) => entry.id === data.throughEntryId);
  const replayed = (entry: SessionEntry, index: number) =>
    index !== throughIndex && ((throughIndex >= 0 && index > throughIndex) || keep.has(entry.id));
  if (entries.some((entry, index) => isConversation(entry) && replayed(entry, index))) return false;
  const messages = entries.filter(isConversation);
  return inRun ? messages.length > 0 : openRound(messages).length > 0;
}

/**
 * The newest input joins `keepEntryIds`: the user messages one run sent together, plus a tool round that still waits for a
 * result, whole, so that result has its call. The summary is a system message, so without them a request has no
 * conversation and a provider may refuse it.
 * An older run's input stays dropped, so failed runs with large prompts cannot pile up.
 */
function keepRunInput(branch: readonly SessionEntry[], data: CompactionEntryData): CompactionEntryData {
  const messages = branch.filter(isConversation);
  let last = messages.length - 1;
  while (last >= 0 && messages[last]?.message?.role !== "user") last -= 1;
  if (last < 0) return data;
  let first = last;
  while (messages[first - 1]?.message?.role === "user" && messages[first - 1]?.runId === messages[last]?.runId) first -= 1;
  const input = [...messages.slice(first, last + 1), ...openRound(messages)].map((entry) => entry.id);
  // A snapshot never replays the `throughEntryId` entry itself, so the cut ends before a message that stays.
  let through = branch.findIndex((entry) => entry.id === data.throughEntryId);
  const moves = input.includes(branch[through]?.id ?? "");
  while (input.includes(branch[through]?.id ?? "")) through -= 1;
  const { throughEntryId, ...rest } = data;
  const end = moves ? branch[through]?.id : throughEntryId;
  const kept = data.keepEntryIds ?? [];
  return {
    ...rest,
    ...(end === undefined ? {} : { throughEntryId: end }),
    keepEntryIds: [...kept, ...input.filter((id) => !kept.includes(id))],
  };
}

/** The newest run checkpoint, the links entry and the newest session limits join `keepEntryIds`, in that order. */
function keepPinnedEntries(entries: readonly SessionEntry[], data: CompactionEntryData): CompactionEntryData {
  const throughIndex = data.throughEntryId === undefined ? -1 : entries.findIndex((entry) => entry.id === data.throughEntryId);
  const withCheckpoint = keepNewest(entries, data, throughIndex, (entry) => entry.kind === "run_checkpoint");
  const withLinks = keepLinksEntry(entries, withCheckpoint, throughIndex);
  return keepNewest(entries, withLinks, throughIndex, (entry) => entry.kind === "session_limits");
}

/**
 * The newest entry matching `match` joins `keepEntryIds` when it sits before `throughEntryId`, so a tail read still
 * returns it (the store pins kept entries) and the compaction checkpoint pins it. Used for the newest
 * `run_checkpoint` (plan 231 Task 3: only messages among kept entries reach provider input, so the checkpoint never
 * does) and the newest `session_limits` (plan 239 Task 8: a reopened session recovers its counters across compaction).
 */
function keepNewest(
  entries: readonly SessionEntry[],
  data: CompactionEntryData,
  throughIndex: number,
  match: (entry: SessionEntry) => boolean,
): CompactionEntryData {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (!match(entry)) continue;
    if (index >= throughIndex || data.keepEntryIds?.includes(entry.id)) return data;
    return { ...data, keepEntryIds: [...(data.keepEntryIds ?? []), entry.id] };
  }
  return data;
}

/**
 * Plan 232 Task 2: the session's links entry before `throughEntryId` joins `keepEntryIds`, so a tail read still returns
 * it (the checkpoint pins it) and a resumed child keeps its `depth` and parent. It is metadata, so it never reaches
 * provider input.
 */
function keepLinksEntry(entries: readonly SessionEntry[], data: CompactionEntryData, throughIndex: number): CompactionEntryData {
  const links = entries.slice(0, Math.max(0, throughIndex)).find((entry) => sessionLinksOfEntry(entry) !== undefined);
  if (!links || data.keepEntryIds?.includes(links.id)) return data;
  return { ...data, keepEntryIds: [links.id, ...(data.keepEntryIds ?? [])] };
}

/**
 * Plan 255 Task 11: the compaction vote's estimate of a snapshot's messages, kept per snapshot object (a snapshot is
 * immutable). A snapshot extended by one append carries its parent's count plus the new message's, so a turn does
 * not re-estimate the branch; any other snapshot is estimated whole once.
 */
const branchTokenCache = new WeakMap<SessionContextSnapshot, number>();

function branchMessageTokens(snapshot: SessionContextSnapshot): number {
  let tokens = branchTokenCache.get(snapshot);
  if (tokens === undefined) {
    tokens = estimateAssemblyTokens(snapshot.messages);
    branchTokenCache.set(snapshot, tokens);
  }
  return tokens;
}

export function carryBranchMessageTokens(parent: SessionContextSnapshot, child: SessionContextSnapshot, entry: SessionEntry): void {
  const tokens = branchTokenCache.get(parent);
  if (tokens === undefined) return;
  branchTokenCache.set(child, tokens + (entry.kind === "message" && entry.message ? estimateMessageTokens(entry.message) : 0));
}
