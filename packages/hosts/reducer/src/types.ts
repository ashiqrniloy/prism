import type { AgentEvent, ErrorInfo, PendingDecision } from "@arnilo/prism";

/** Lifecycle status of one tool call in the view. Mirrors the event's `ToolCallStatus`. */
export type ToolCallStatus = Extract<AgentEvent, { readonly type: "tool.completed" }>["status"];

/** Lifecycle status of one run in the view. */
export type ViewRunStatus = "running" | "completed" | "stopped" | "failed" | "suspended" | "denied";

/** One assistant or user message in the view. */
export interface ViewMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  /** Assistant text built from `message.delta`, replaced by the final `message.completed` message. */
  readonly text: string;
  readonly runId?: string;
  /** True until the matching `message.completed` replaces the streamed text. */
  readonly streaming: boolean;
}

/** One tool call in the view, keyed by call id. */
export interface ViewToolCall {
  readonly id: string;
  readonly name: string;
  readonly status: ToolCallStatus;
  readonly progress?: unknown;
  readonly progressMetadata?: Readonly<Record<string, unknown>>;
  /** Bounded text summary of the settled tool result. */
  readonly summary?: string;
  readonly durationMs?: number;
  readonly error?: ErrorInfo;
  readonly reason?: string;
}

/** One unresolved decision from a suspended run. */
export type ViewPendingDecision = PendingDecision;

/** Accumulated token (and optional cost) totals for a session. */
export interface ViewUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly cost?: number;
  readonly currency?: string;
}

/** One run's visible state. */
export interface ViewRun {
  readonly runId: string;
  readonly status: ViewRunStatus;
  readonly traceId?: string;
  /** Per-run usage observed so far; keeps turn totals and a run total from double-counting. */
  readonly usage?: ViewUsage;
  /** Highest delivered sequence number seen for this run. */
  readonly lastSeq?: number;
}

/** A missing sequence range for one run, inclusive on both ends. */
export interface ViewGap {
  readonly runId: string;
  readonly from: number;
  readonly to: number;
}

/** One session's folded state. */
export interface ViewSession {
  readonly messages: readonly ViewMessage[];
  readonly toolCalls: Readonly<Record<string, ViewToolCall>>;
  readonly pending: readonly ViewPendingDecision[];
  readonly usage: ViewUsage;
  readonly runs: Readonly<Record<string, ViewRun>>;
  readonly gaps: readonly ViewGap[];
}

/** The event reducer's pure view over one or more sessions. */
export interface AgentView {
  readonly sessions: Readonly<Record<string, ViewSession>>;
  /** Unknown event types kept in arrival order, newest last, at most 100. */
  readonly other: readonly unknown[];
}
