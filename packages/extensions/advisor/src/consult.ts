import type { JsonValue, Message, ModelClient, ModelConfig, PackageAPI, ProviderEvent, SessionContext, SessionEntry } from "@arnilo/prism";
import { selectTranscript, type TranscriptSlice } from "@arnilo/prism";
import type { AdvisorConfig, ResolvedContext } from "./config.js";

/** One provider call. The advisor never runs a loop, calls a tool, or writes to the session. */
export async function generateText(
  client: ModelClient,
  prompt: string,
  options: { readonly maxChars: number; readonly signal?: AbortSignal; readonly session?: SessionContext },
): Promise<{ readonly text: string; readonly totalTokens?: number }> {
  const parts: string[] = [];
  let length = 0;
  let totalTokens: number | undefined;
  const request: Parameters<ModelClient["generate"]>[0] = { messages: [{ role: "user", content: [{ type: "text", text: prompt }] }] };
  // The session charges the consult to the run it advises and routes its hooks and event to that session (plan 225 Task 5).
  for await (const event of client.generate(
    options.signal === undefined ? request : { ...request, signal: options.signal },
    options.session === undefined ? undefined : { session: options.session },
  ) as AsyncIterable<ProviderEvent>) {
    if (event.type === "error") throw new Error(event.error.message || "the advisor model returned an error");
    if (event.type === "usage" && event.usage.totalTokens !== undefined) totalTokens = event.usage.totalTokens;
    if (event.type === "done" && event.usage?.totalTokens !== undefined) totalTokens = event.usage.totalTokens;
    if (event.type !== "content_delta" || event.content.type !== "text" || typeof event.content.text !== "string") continue;
    // Keep reading past the cap so a `done` usage event is still seen; the text is cut once at the end.
    if (length >= options.maxChars) continue;
    parts.push(event.content.text);
    length += event.content.text.length;
  }
  return { text: parts.join("").slice(0, options.maxChars), ...(totalTokens === undefined ? {} : { totalTokens }) };
}

/** The slice the advisor or validator reads; one function keeps `lastTurns`/`maxChars` in one place. */
export function sliceOf(
  entries: readonly SessionEntry[] | readonly Message[],
  context: ResolvedContext,
  pinned?: readonly Message[],
): TranscriptSlice {
  return selectTranscript(entries, {
    lastTurns: context.lastTurns,
    maxChars: context.maxChars,
    ...(pinned === undefined ? {} : { pinned }),
  });
}

/** Per-run consult budget and the retry guard. */
export interface ConsultLedger {
  /** Charges one consult for the run, or returns false when the cap is reached. */
  take(runId: string): boolean;
  /** Marks that this tool+args pair was already revised in this run, so a retry is not re-consulted. */
  markRevised(runId: string, key: string): void;
  /** Whether this tool+args pair was already revised in this run. */
  wasRevised(runId: string, key: string): boolean;
}

const MAX_LEDGER_RUNS = 1_024;

export const createConsultLedger = (prism: PackageAPI<AdvisorConfig>, maxConsultsPerRun: number): ConsultLedger => {
  const runs = new Map<string, { consults: number; revised: Set<string> }>();
  const end = ({ runId }: { readonly runId?: string }) => {
    if (runId !== undefined) runs.delete(runId);
  };
  prism.hooks.on("run.completed", end);
  prism.hooks.on("run.failed", end);

  return {
    take(runId) {
      const run = runs.get(runId);
      if (run) {
        if (run.consults >= maxConsultsPerRun) return false;
        run.consults++;
        return true;
      }
      runs.set(runId, { consults: 1, revised: new Set() });
      if (runs.size > MAX_LEDGER_RUNS) {
        const oldest = runs.keys().next();
        if (!oldest.done) runs.delete(oldest.value);
        prism.status.note("warn", `Advisor consult ledger exceeded ${MAX_LEDGER_RUNS} runs and dropped the oldest run.`);
      }
      return true;
    },
    markRevised(runId, key) {
      runs.get(runId)?.revised.add(key);
    },
    wasRevised(runId, key) {
      return runs.get(runId)?.revised.has(key) ?? false;
    },
  };
};

/** A stable key for "the same tool with the same arguments", so a revise cannot loop. */
export function callKey(name: string, args: Readonly<Record<string, JsonValue>>): string {
  const stable = (value: JsonValue): string => {
    if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
    if (typeof value === "object" && value !== null) {
      return `{${Object.keys(value)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${stable(value[key] as JsonValue)}`)
        .join(",")}}`;
    }
    return JSON.stringify(value);
  };
  return `${name}:${stable(args as JsonValue)}`;
}

/** What one consult asked and what came back. The advice text never enters an event. */
export interface ConsultAnswer {
  readonly text: string;
  readonly totalTokens?: number;
}

/** A prompt for one consult: instructions, the rendered slice, then the question. */
export function consultPrompt(instructions: string, transcript: string, question: string): string {
  const seen = transcript.length === 0 ? "There is no earlier conversation." : `The conversation so far:\n${transcript}`;
  return `${instructions}\n\n${seen}\n\n${question}`;
}

export interface AdvisorRuntime {
  readonly config: AdvisorConfig;
  readonly client: ModelClient;
  readonly model: ModelConfig;
  readonly instructions: string;
  readonly context: ResolvedContext;
  readonly adviceMaxChars: number;
  readonly maxConsultsPerRun: number;
  readonly ledger: ConsultLedger;
}
