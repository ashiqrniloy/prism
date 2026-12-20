import { redactSecrets } from "@arnilo/prism";
import { DEFAULT_MAX_TASK_STATE_BYTES, truncateWorkerText } from "@arnilo/prism-memory-system/core";
import { attributionLabel, isAssistantProposal } from "./attribution.js";
import { HARD_MAX_RENDERED_MEMORY_BYTES } from "./memory-bounds.js";
import type { MemoryObservation, MemoryTaskState } from "./types.js";

export interface RenderObservationalMemoryOptions {
  readonly taskState?: MemoryTaskState;
  readonly maxTaskStateBytes?: number;
  readonly secrets?: readonly (string | undefined)[];
  readonly maxBytes?: number;
  /** Include recall guidance only when recall is available. Default true. */
  readonly advertiseRecall?: boolean;
}

export function renderObservationalMemory(
  observations: readonly MemoryObservation[],
  secretsOrOptions: readonly (string | undefined)[] | RenderObservationalMemoryOptions = [],
): string {
  const options: RenderObservationalMemoryOptions = Array.isArray(secretsOrOptions)
    ? { secrets: secretsOrOptions }
    : (secretsOrOptions as RenderObservationalMemoryOptions);
  return renderMemory(observations, options, "time").text;
}

/** A filtered view's render (plan 260.2 Task 7): its text and how many records it shows. */
export interface RenderedObservationalMemoryView {
  readonly text: string;
  readonly shown: number;
}

/**
 * Plan 260.2 Task 7: the render behind `memory:session:view` with arguments. `order: "time"` is
 * {@link renderObservationalMemory}'s (oldest first under `### date` headers; the oldest leave first under `maxBytes`).
 * `order: "given"` keeps the caller's order (a ranking), puts the full date and time on each line with no headers, and
 * drops from the end (the lowest rank) under `maxBytes`.
 */
export function renderObservationalMemoryView(
  observations: readonly MemoryObservation[],
  options: RenderObservationalMemoryOptions & { readonly order: "time" | "given" },
): RenderedObservationalMemoryView {
  return renderMemory(observations, options, options.order);
}

function renderMemory(
  observations: readonly MemoryObservation[],
  options: RenderObservationalMemoryOptions,
  order: "time" | "given",
): RenderedObservationalMemoryView {
  const secrets = options.secrets ?? [];
  const maxBytes = options.maxBytes ?? HARD_MAX_RENDERED_MEMORY_BYTES;
  const prefix = ["# Session Memory"];
  if (observations.length || options.taskState) {
    prefix.push(
      `Use these source-backed memories when relevant and cite the ids you rely on as [id].${(options.advertiseRecall ?? true) ? " To inspect evidence, call memory.recall with ids; detail full returns the original messages and tool outputs it cites. memory.recall with a query also finds records no longer shown here. Do not guess ids." : ""}`,
    );
    prefix.push("");
  }
  // The STM surface, then the task state (plan 218.4 Task 3: no working-memory section). One function renders it for
  // compaction, the pinned block and `memory:session:view`.
  prefix.push("## Observations");
  const dateOf = (item: MemoryObservation) => item.observedAt ?? item.timestamp;
  const kept = order === "given" ? [...observations] : [...observations].sort((a, b) => Date.parse(dateOf(a)) - Date.parse(dateOf(b)));
  const task = options.taskState;
  const taskLines = task
    ? [
        "",
        "## Current task",
        `- [${task.id}] Goal: ${task.goal}`,
        ...(["openQuestions", "decisions", "nextSteps"] as const).flatMap((key) =>
          task[key]?.length
            ? [
                `${{ openQuestions: "Open questions", decisions: "Decisions", nextSteps: "Next steps" }[key]}:`,
                ...task[key]!.map((text) => `- ${text}`),
              ]
            : [],
        ),
      ]
    : [];
  const taskText = truncateWorkerText(taskLines.join("\n"), options.maxTaskStateBytes ?? DEFAULT_MAX_TASK_STATE_BYTES);
  // `time` drops the oldest (the start); `given` drops the lowest rank (the end).
  const window = (dropped: number) => (order === "given" ? kept.slice(0, kept.length - dropped) : kept.slice(dropped));
  const render = (dropped: number) => {
    const lines: string[] = [];
    let previousDate: string | undefined;
    for (const item of window(dropped)) {
      const date = dateOf(item);
      if (order === "time" && date.slice(0, 10) !== previousDate) lines.push(`### ${date.slice(0, 10)}`);
      previousDate = date.slice(0, 10);
      const at = order === "time" ? date.slice(11, 16) : `${date.slice(0, 10)} ${date.slice(11, 16)}`;
      // Task 4.1: an assistant-only request, statement or decision renders `assistant proposal`; a mixed one names both
      // sides.
      lines.push(
        `- [${item.id}] ${at} (${item.relevance}) ${item.source ? `[${item.source.label}] ` : ""}${attributionLabel(item.kind, item.attribution, isAssistantProposal(item))}${signalMarks(item)}${(item.count ?? 1) > 1 ? ` ×${item.count}` : ""}: ${item.description}${item.referencedAt ? ` (refers to ${item.referencedAt})` : ""}`,
      );
    }
    return redactSecrets([...prefix, ...(lines.length ? lines : ["- none"]), ...(taskText ? [taskText] : [])].join("\n"), secrets);
  };
  let dropped = 0;
  let text = render(dropped);
  while (dropped < kept.length && Buffer.byteLength(text, "utf8") > maxBytes) text = render(++dropped);
  const shown = kept.length - dropped;
  if (taskText && Buffer.byteLength(text, "utf8") > maxBytes) {
    const tail = truncateWorkerText(redactSecrets(taskText, secrets), maxBytes);
    const body = text.slice(0, text.lastIndexOf("\n## Current task"));
    const remaining = maxBytes - Buffer.byteLength(tail, "utf8");
    return { text: `${truncateWorkerText(body, remaining)}${tail}`, shown };
  }
  return { text: truncateWorkerText(text, maxBytes), shown };
}

/** Plan 218.2 Task 2: the recorder's signals after the kind: `(failed)`, `(constraint)`, `(correction)`, `(verbatim)`. */
function signalMarks(item: MemoryObservation): string {
  const marks = [item.status, item.durable, item.corrects ? "correction" : undefined, item.verbatim ? "verbatim" : undefined].filter(
    Boolean,
  );
  return marks.length ? ` (${marks.join(", ")})` : "";
}
