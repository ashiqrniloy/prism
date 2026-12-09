/**
 * Transcript signals: the user's explicit statements, corrections of the last assistant turn, and
 * successful outcome commands. Pure pattern matching over `session.entries()`, no model or store call.
 * The lesson nudge and the lifecycle's citation evidence read them. (Plan 219 Task 3 moved them here
 * from the retired session-consolidation gatherer.)
 */
import type { ContentBlock, Message, SessionEntry } from "@arnilo/prism";

export interface TranscriptSignalPatterns {
  readonly explicit: readonly string[];
  readonly correction: readonly string[];
  readonly outcomes: readonly string[];
}

/**
 * The default pattern sets, as exported data the README lists. Explicit statements are the user's
 * own instructions; corrections say the last assistant turn was wrong; outcomes are tool calls whose
 * success tags the run they belong to.
 */
export const TRANSCRIPT_SIGNAL_PATTERNS: TranscriptSignalPatterns = {
  explicit: [
    "\\bremember\\b",
    "\\balways\\b",
    "\\bnever\\b",
    "\\bdon't\\b",
    "\\bdo not\\b",
    "\\bI prefer\\b",
    "\\bfrom now on\\b",
    "\\bmake sure to\\b",
  ],
  correction: ["\\bno,", "\\bthat's wrong\\b", "\\bactually\\b", "\\binstead\\b", "\\bnot what I\\b", "\\byou should have\\b"],
  outcomes: ["\\bbun test\\b", "\\bnpm test\\b", "\\bpytest\\b", "\\bcargo test\\b", "\\bgo test\\b", "\\bgit commit\\b"],
};

/** One user statement that matched a pattern set: the matched sentences, never the whole message. */
export interface TranscriptSignal {
  readonly source: "explicit" | "correction";
  readonly text: string;
  /** The user entry, then (for a correction) the assistant entry it answers. */
  readonly entryIds: readonly string[];
  /** The signal's run had a successful outcome command. */
  readonly outcome: boolean;
  /** Notes the assistant cited before the user corrected it; harmful evidence for those notes. */
  readonly citedNotes?: readonly string[];
}

export interface TranscriptSignals {
  readonly signals: readonly TranscriptSignal[];
  /** Some signal in the tail sits in a run with a successful outcome command. */
  readonly outcome: boolean;
}

/** The signals of the entries after `cursor` (all entries when it is absent or unknown). */
export function transcriptSignals(entries: readonly SessionEntry[], options: { readonly cursor?: string } = {}): TranscriptSignals {
  const patterns = TRANSCRIPT_SIGNAL_PATTERNS;
  const cursorIndex = options.cursor === undefined ? -1 : entries.findIndex((entry) => entry.id === options.cursor);
  const tail = entries.slice(cursorIndex + 1);
  const outcomeRuns = outcomeRunIds(entries, patterns.outcomes);
  const inOutcomeRun = (entry: SessionEntry): boolean => entry.runId !== undefined && outcomeRuns.has(entry.runId);
  const signals: TranscriptSignal[] = [];
  const seenTexts = new Set<string>();
  for (const entry of tail) {
    if (entry.kind !== "message" || entry.message?.role !== "user") continue;
    const text = messageText(entry.message);
    if (!text) continue;
    const explicit = matchingSentences(text, patterns.explicit);
    if (explicit.length > 0 && !seenTexts.has(explicit)) {
      seenTexts.add(explicit);
      signals.push({ source: "explicit", text: explicit, entryIds: [entry.id], outcome: inOutcomeRun(entry) });
    }
    const correction = matchingSentences(text, patterns.correction);
    const corrected = correction.length > 0 ? precedingAssistant(entries, entry) : undefined;
    if (corrected !== undefined) {
      const cited = citedNoteIds(entries, corrected);
      signals.push({
        source: "correction",
        text: correction,
        entryIds: [entry.id, corrected.id],
        outcome: inOutcomeRun(entry) || inOutcomeRun(corrected),
        ...(cited.length === 0 ? {} : { citedNotes: cited }),
      });
    }
  }
  return { signals, outcome: signals.some((signal) => signal.outcome) };
}

/**
 * Runs whose successful tool results are outcomes: a `tool_result` with no error flag whose call
 * matched an outcome pattern, plus approval grants recorded as `decision.resolved` events. Tool
 * output is never a signal text; an outcome only tags the signals of its own run.
 */
function outcomeRunIds(entries: readonly SessionEntry[], patterns: readonly string[]): ReadonlySet<string> {
  const matchingCalls = new Map<string, string | undefined>();
  for (const entry of entries) {
    for (const block of entry.kind === "message" ? (entry.message?.content ?? []) : []) {
      if (block.type !== "tool_call") continue;
      if (matches(`${block.name} ${JSON.stringify(block.arguments)}`, patterns)) matchingCalls.set(block.id, entry.runId);
    }
  }
  const runs = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "event" && entry.event?.type === "decision.resolved") {
      if (entry.event.decisions.some((decision) => decision.outcome === "allow") && entry.runId !== undefined) runs.add(entry.runId);
      continue;
    }
    if (entry.kind !== "message") continue;
    for (const block of entry.message?.content ?? []) {
      if (block.type !== "tool_result" || block.error !== undefined) continue;
      if (!matchingCalls.has(block.toolCallId)) continue;
      const runId = matchingCalls.get(block.toolCallId) ?? entry.runId;
      if (runId !== undefined) runs.add(runId);
    }
  }
  return runs;
}

/** One outcome command's result: the entry that holds it and whether it passed (no error flag). */
export interface OutcomeResult {
  readonly index: number;
  readonly passed: boolean;
}

/**
 * The outcome commands' results after entry `from` (exclusive), in transcript order (plan 220 Task 2): a `tool_result`
 * whose call matched an outcome pattern, passed when it carries no error flag. Procedure outcomes read it.
 */
export function outcomeResults(
  entries: readonly SessionEntry[],
  from: number,
  patterns: readonly string[] = TRANSCRIPT_SIGNAL_PATTERNS.outcomes,
): readonly OutcomeResult[] {
  const calls = new Set<string>();
  const results: OutcomeResult[] = [];
  for (let index = Math.max(0, from + 1); index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.kind !== "message") continue;
    for (const block of entry.message?.content ?? []) {
      if (block.type === "tool_call" && matches(`${block.name} ${JSON.stringify(block.arguments)}`, patterns)) calls.add(block.id);
      else if (block.type === "tool_result" && calls.has(block.toolCallId)) results.push({ index, passed: block.error === undefined });
    }
  }
  return results;
}

/** The assistant turn a user correction answers: the nearest preceding message entry when it is the assistant's. */
function precedingAssistant(entries: readonly SessionEntry[], user: SessionEntry): SessionEntry | undefined {
  const index = entries.indexOf(user);
  for (let at = index - 1; at >= 0; at -= 1) {
    const entry = entries[at]!;
    if (entry.kind !== "message" || entry.message === undefined) continue;
    return entry.message.role === "assistant" ? entry : undefined;
  }
  return undefined;
}

/** Memory notes the assistant cited (`[<id>]`) anywhere in the run that produced `assistant`. */
function citedNoteIds(entries: readonly SessionEntry[], assistant: SessionEntry): readonly string[] {
  const cited = new Set<string>();
  for (const entry of entries) {
    if (entry.runId !== assistant.runId || entry.kind !== "message" || entry.message?.role !== "assistant") continue;
    for (const match of messageText(entry.message).matchAll(/\[([a-f0-9]{12})\]/g)) cited.add(match[1]!);
  }
  return [...cited];
}

function matches(text: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => new RegExp(pattern, "i").test(text));
}

/** The sentences of `text` that match a pattern set, joined; the matched sentence only, never the message. */
function matchingSentences(text: string, patterns: readonly string[]): string {
  return text
    .split(/\n+|(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0 && matches(sentence, patterns))
    .join(" ");
}

function messageText(message: Message): string {
  return message.content
    .filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}
