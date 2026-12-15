import type { Message, ToolResult } from "../contracts.js";
import { toToolResultMessage } from "../input.js";

/** The `error.code` of a synthetic result the provider view carries for a call no result answers. */
export const TOOL_CALL_INTERRUPTED = "tool_call_interrupted";

export interface HistoryRepair {
  /** The provider view: `messages` itself when nothing needed repair. */
  readonly messages: readonly Message[];
  /** Ids of the calls that got a synthetic result, in branch order. */
  readonly repaired: readonly string[];
}

export function interruptedResult(call: { readonly id: string; readonly name: string }): ToolResult {
  return {
    toolCallId: call.id,
    name: call.name,
    error: { code: TOOL_CALL_INTERRUPTED, message: "Tool call was interrupted: no result was recorded for this call." },
  };
}

/**
 * Answer, in the provider view only, each assistant tool call that no tool result answers anywhere
 * later in the branch. The stored branch is never written. The result is a pure function of
 * `messages` and `skip`: the same branch yields byte-identical synthetic rows, so a cached prefix
 * stays valid.
 *
 * A synthetic row lands after the tool rows already following its assistant message, in call order,
 * because providers require the results directly after the call. `skip` holds the calls a pending
 * suspension owns on a resume; provider-hosted calls were executed server-side and are never repaired.
 */
export function repairUnansweredToolCalls(
  messages: readonly Message[],
  skip?: ReadonlySet<string>,
  /** Receives every assistant `tool_call` id the walk meets (the run's id set, plan 243 Task 2). */
  callIds?: { add(id: string): void },
): HistoryRepair {
  // Walk newest to oldest so `answered` already holds every later result when an assistant message is met.
  let answered: Set<string> | undefined;
  let insertions: Map<number, ToolResult[]> | undefined;
  const repaired: string[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "assistant") {
      let missing: ToolResult[] | undefined;
      for (const block of message.content) {
        if (block.type !== "tool_call") continue;
        callIds?.add(block.id);
        if (block.authority === "provider-hosted") continue;
        if (answered?.has(block.id) || skip?.has(block.id)) continue;
        (missing ??= []).push(interruptedResult(block));
      }
      if (missing) {
        // After the contiguous tool rows that follow this assistant message.
        let at = index + 1;
        while (at < messages.length && messages[at]!.role === "tool") at += 1;
        (insertions ??= new Map()).set(at, [...(insertions.get(at) ?? []), ...missing]);
        repaired.unshift(...missing.map((result) => result.toolCallId));
      }
      continue;
    }
    for (const block of message.content) if (block.type === "tool_result") (answered ??= new Set()).add(block.toolCallId);
  }
  if (!insertions) return { messages, repaired };
  const output: Message[] = [];
  for (let index = 0; index <= messages.length; index += 1) {
    const inserted = insertions.get(index);
    if (inserted) for (const result of inserted) output.push(toToolResultMessage(result));
    if (index < messages.length) output.push(messages[index]!);
  }
  return { messages: output, repaired };
}

/**
 * Plan 255 Task 11: the repair of a branch, kept on the session across runs so a run start walks only the entries
 * appended since the last one instead of the whole branch. Keyed by the branch it verified: its first and last
 * entry ids, entry count and message count. A branch that does not extend it (a checkout, a tip moved by another
 * writer, a compaction) is repaired whole and replaces it.
 */
export interface HistoryRepairState {
  firstEntryId: string | undefined;
  lastEntryId: string | undefined;
  entryCount: number;
  messageCount: number;
  /** The provider view of the verified branch. Grows in place; callers copy it. */
  readonly view: Message[];
  /** Calls the view answered with a synthetic row, in branch order. */
  readonly repaired: string[];
  readonly unanswered: Set<string>;
  /** The view ends in synthetic rows: a following tool row would move them. */
  trailing: boolean;
  /** Every assistant `tool_call` id on the branch (plan 243 Task 2 seeds each run's id set from it). */
  readonly callIds: Set<string>;
  /** The branch holds a compaction entry. */
  readonly compacted: boolean;
}

interface BranchEntry {
  readonly id: string;
  readonly kind: string;
  readonly message?: Message;
}

/** Repair the whole branch and keep the state. No calls are skipped: a resume's owned calls are never cached. */
export function buildHistoryRepair(
  entries: readonly BranchEntry[],
  messages: readonly Message[],
): { readonly repair: HistoryRepair; readonly state: HistoryRepairState } {
  const callIds = new Set<string>();
  const repair = repairUnansweredToolCalls(messages, undefined, callIds);
  let compacted = false;
  for (const entry of entries) if (entry.kind === "compaction") compacted = true;
  const state: HistoryRepairState = {
    firstEntryId: entries[0]?.id,
    lastEntryId: entries.at(-1)?.id,
    entryCount: entries.length,
    messageCount: messages.length,
    view: [...repair.messages],
    repaired: [...repair.repaired],
    unanswered: new Set(repair.repaired),
    trailing: endsInSynthetic(repair, messages),
    callIds,
    compacted,
  };
  return { repair: { messages: state.view, repaired: state.repaired.slice() }, state };
}

/**
 * Extend `state` with the entries `entries` holds past it, walking only those, and return the whole branch's repair,
 * equal to `repairUnansweredToolCalls(messages)`. Answers `undefined`, leaving `state` as it was, when the branch does
 * not extend the verified one or the new entries would change the verified view (a result for a call the view
 * repaired, a tool row after trailing synthetic rows, a compaction); the caller then repairs the whole branch.
 */
export function extendHistoryRepair(
  state: HistoryRepairState,
  entries: readonly BranchEntry[],
  messages: readonly Message[],
): HistoryRepair | undefined {
  if (entries.length < state.entryCount || messages.length < state.messageCount) return undefined;
  if (state.entryCount > 0 && (entries[0]?.id !== state.firstEntryId || entries[state.entryCount - 1]?.id !== state.lastEntryId)) {
    return undefined;
  }
  let appended = 0;
  for (const entry of entries.slice(state.entryCount)) {
    if (entry.kind === "compaction") return undefined;
    if (entry.kind === "message" && entry.message) appended += 1;
  }
  if (messages.length - state.messageCount !== appended) return undefined;
  const tail = messages.slice(state.messageCount);
  if (state.trailing && tail[0]?.role === "tool") return undefined;
  for (const message of tail) {
    if (message.role === "assistant") continue;
    for (const block of message.content) if (block.type === "tool_result" && state.unanswered.has(block.toolCallId)) return undefined;
  }
  const repair = repairUnansweredToolCalls(tail, undefined, state.callIds);
  for (const message of repair.messages) state.view.push(message);
  for (const id of repair.repaired) {
    state.repaired.push(id);
    state.unanswered.add(id);
  }
  if (tail.length > 0) state.trailing = endsInSynthetic(repair, tail);
  if (state.entryCount === 0) state.firstEntryId = entries[0]?.id;
  state.entryCount = entries.length;
  state.lastEntryId = entries.at(-1)?.id;
  state.messageCount = messages.length;
  return { messages: state.view, repaired: state.repaired.slice() };
}

function endsInSynthetic(repair: HistoryRepair, messages: readonly Message[]): boolean {
  return repair.messages !== messages && repair.messages.at(-1) !== messages.at(-1);
}
