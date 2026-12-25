// Plan 263 Task 9: the channel runtime's assistant-text preview, throttled before redaction.
import type { AgentEvent } from "@arnilo/prism";
import type { RouteState } from "./runtime-types.js";
import type { ChannelAssistantDelta } from "./types.js";

/** One turn's throttled preview: `push` every run event, `close` once when the run's stream ends. */
export interface TurnPreview {
  push(event: AgentEvent): void;
  close(): void;
}

export interface TurnPreviewInput {
  readonly onDelta: ((delta: ChannelAssistantDelta) => void) | undefined;
  /** `limits.previewIntervalMs`; 0 previews every delta. */
  readonly intervalMs: number;
  readonly redact: (text: string) => string;
  readonly route: Pick<RouteState, "connectionId" | "externalConversationId" | "threadId">;
  readonly isLive: () => boolean;
}

/**
 * Assistant-text preview accumulator for one turn: cumulative, redacted, never journaled and
 * never allowed to fail the turn. Resets on each new run. A provider attempt that ends with
 * `error` drops its text (plan 227 Task 4: the run may retry it), so the next preview replaces
 * the failed attempt's.
 *
 * Plan 263 Task 9: deltas only append; the cumulative text is redacted and sent at most once per
 * `previewIntervalMs` (leading edge, then one trailing timer), so redaction work is bounded by the
 * number of previews, not deltas. Redacting the whole text, never a delta, keeps a secret split
 * across deltas redacted. `close()` cancels the timer and sends a still-pending update once.
 */
export function createTurnPreview(input: TurnPreviewInput): TurnPreview {
  const { onDelta, intervalMs: interval, redact, route, isLive } = input;
  if (onDelta === undefined) return { push: () => undefined, close: () => undefined };
  let runId: string | undefined;
  let text = "";
  let attemptStart = "";
  let pending = false;
  let closed = false;
  let lastAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelTimer = (): void => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };
  const flush = (): void => {
    pending = false;
    lastAt = Date.now();
    if (!isLive()) return;
    const preview = redact(text);
    if (preview.trim().length === 0) return;
    const delta: ChannelAssistantDelta = {
      connectionId: route.connectionId,
      externalConversationId: route.externalConversationId,
      ...(route.threadId === undefined ? {} : { threadId: route.threadId }),
      text: preview,
    };
    try {
      onDelta(delta);
    } catch {
      // Preview only: a throwing host callback must never fail the turn.
    }
  };
  const request = (): void => {
    pending = true;
    if (timer !== undefined || closed) return;
    const wait = lastAt + interval - Date.now();
    if (wait <= 0) {
      flush();
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (pending && !closed) flush();
    }, wait);
  };
  return {
    push(event) {
      // A new run resets the preview: `run.started` replaces the retired message-start event.
      if (event.type === "run.started") {
        runId = event.runId;
        text = "";
        attemptStart = "";
        pending = false;
        return;
      }
      if ((event.type === "turn.started" || event.type === "turn.completed") && (runId === undefined || event.runId === runId)) {
        if (event.type === "turn.started") attemptStart = text;
        else if (event.error) text = attemptStart;
        return;
      }
      if (event.type !== "message.delta" || event.content.type !== "text" || event.content.text === "") return;
      if (runId !== undefined && event.runId !== runId) return;
      text += event.content.text;
      if (!isLive()) return;
      request();
    },
    close() {
      if (closed) return;
      closed = true;
      cancelTimer();
      if (pending) flush();
    },
  };
}
