/**
 * One Sleep model call (plan 221 Tasks 3-4): a system prompt and one user prompt, streamed to text. The call is charged
 * to the run's budget once, with the usage the provider reported. A provider error or a thrown stream is `failed`, so
 * the caller leaves its items for the next sleep.
 */
import type { ModelClient } from "@arnilo/prism";
import type { SleepBudget, SleepUsage } from "./jobs.js";

export interface SleepModelAnswer {
  readonly text: string;
  readonly failed: boolean;
  readonly usage?: SleepUsage;
}

export async function askSleepModel(
  client: () => ModelClient,
  system: string,
  prompt: string,
  budget: SleepBudget,
): Promise<SleepModelAnswer> {
  let text = "";
  let usage: SleepUsage | undefined;
  let failed = false;
  try {
    for await (const event of client().generate({
      messages: [
        { role: "system", content: [{ type: "text", text: system }] },
        { role: "user", content: [{ type: "text", text: prompt }] },
      ],
      options: { sessionId: budget.sessionId },
      ...(budget.signal === undefined ? {} : { signal: budget.signal }),
    })) {
      if (event.type === "content_delta" && event.content.type === "text") text += event.content.text;
      else if ((event.type === "usage" || event.type === "done") && event.usage !== undefined) {
        usage = { inputTokens: event.usage.inputTokens ?? 0, outputTokens: event.usage.outputTokens ?? 0 };
      } else if (event.type === "error") failed = true;
    }
  } catch {
    failed = true;
  }
  budget.charge(usage);
  return { text, failed, ...(usage === undefined ? {} : { usage }) };
}

/** Adds one call's usage to a running total. */
export function addUsage(total: SleepUsage | undefined, next: SleepUsage | undefined): SleepUsage | undefined {
  if (next === undefined) return total;
  return { inputTokens: (total?.inputTokens ?? 0) + next.inputTokens, outputTokens: (total?.outputTokens ?? 0) + next.outputTokens };
}

/** The outermost JSON object in a model reply, or `undefined`. */
export function replyObject(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
