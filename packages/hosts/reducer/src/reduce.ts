import type { AgentEvent, ContentBlock, Message, PendingDecision, ToolResult, Usage } from "@arnilo/prism";
import type {
  AgentView,
  ToolCallStatus,
  ViewMessage,
  ViewPendingDecision,
  ViewRun,
  ViewSession,
  ViewToolCall,
  ViewUsage,
} from "./types.js";

const MAX_OTHER = 100;
const MAX_SUMMARY_CHARS = 2_000;

type EventOf<T extends AgentEvent["type"]> = Extract<AgentEvent, { readonly type: T }>;
type HandlerTable = { readonly [K in AgentEvent["type"]]: (view: AgentView, event: EventOf<K>) => AgentView };

const hasOwn = (record: object, key: string): boolean => Object.hasOwn(record, key);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const finiteNumber = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function zeroUsage(): ViewUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

function emptySession(): ViewSession {
  return { messages: [], toolCalls: {}, pending: [], usage: zeroUsage(), runs: {}, gaps: [] };
}

/** Starts an empty view for folding live or replayed agent events. */
export function initialAgentView(): AgentView {
  return { sessions: {}, other: [] };
}

function cloneView(view: AgentView): AgentView {
  return { ...view, sessions: { ...view.sessions }, other: [...view.other] };
}

function updateSession(view: AgentView, sessionId: unknown, update: (session: ViewSession) => ViewSession): AgentView {
  if (typeof sessionId !== "string" || sessionId.length === 0) return cloneView(view);
  const existing = hasOwn(view.sessions, sessionId) ? view.sessions[sessionId] : undefined;
  const current = existing ?? emptySession();
  const next = update(current);
  if (next === current && existing !== undefined) return cloneView(view);
  return { ...view, sessions: { ...view.sessions, [sessionId]: next } };
}

function updateRun(session: ViewSession, runId: string, update: (run: ViewRun) => ViewRun): ViewSession {
  const existing = hasOwn(session.runs, runId) ? session.runs[runId] : undefined;
  const current: ViewRun = existing ?? { runId, status: "running" };
  const next = update(current);
  if (next === current && existing !== undefined) return session;
  return { ...session, runs: { ...session.runs, [runId]: next } };
}

function messageText(message: Message): string {
  const content = Array.isArray(message.content) ? message.content : [];
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

function summarizeResult(result: ToolResult | undefined, fallback: unknown): string | undefined {
  if (!isRecord(result)) return typeof fallback === "string" ? truncate(fallback) : undefined;
  const content = Array.isArray(result.content) ? (result.content as readonly ContentBlock[]) : [];
  const text = content
    .filter(
      (block): block is Extract<ContentBlock, { type: "text" }> =>
        isRecord(block) && block.type === "text" && typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("\n");
  if (text.length > 0) return truncate(text);
  if (isRecord(result.error) && typeof result.error.message === "string") return truncate(result.error.message);
  if (result.value !== undefined) {
    if (typeof result.value === "string") return truncate(result.value);
    try {
      return truncate(JSON.stringify(result.value) ?? "");
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function truncate(text: string): string {
  return text.length <= MAX_SUMMARY_CHARS ? text : `${text.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

function asUsage(usage: Usage): ViewUsage {
  const input = finiteNumber(usage.inputTokens) ?? 0;
  const output = finiteNumber(usage.outputTokens) ?? 0;
  const total = finiteNumber(usage.totalTokens) ?? input + output;
  const totals: { -readonly [K in keyof ViewUsage]?: ViewUsage[K] } = {
    inputTokens: input,
    outputTokens: output,
    totalTokens: total,
    cacheReadTokens: finiteNumber(usage.cacheReadTokens) ?? 0,
    cacheWriteTokens: finiteNumber(usage.cacheWriteTokens) ?? 0,
  };
  const cost = finiteNumber(usage.cost);
  if (cost !== undefined) totals.cost = cost;
  if (typeof usage.currency === "string") totals.currency = usage.currency;
  return totals as ViewUsage;
}

function addUsage(left: ViewUsage, right: ViewUsage): ViewUsage {
  const total: { -readonly [K in keyof ViewUsage]?: ViewUsage[K] } = {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
  };
  const cost = (left.cost ?? 0) + (right.cost ?? 0);
  if (left.cost !== undefined || right.cost !== undefined) total.cost = cost;
  if (right.currency !== undefined) total.currency = right.currency;
  else if (left.currency !== undefined) total.currency = left.currency;
  return total as ViewUsage;
}

function diffUsage(total: ViewUsage, seen: ViewUsage): ViewUsage {
  const total0: { -readonly [K in keyof ViewUsage]?: ViewUsage[K] } = {
    inputTokens: Math.max(0, total.inputTokens - seen.inputTokens),
    outputTokens: Math.max(0, total.outputTokens - seen.outputTokens),
    totalTokens: Math.max(0, total.totalTokens - seen.totalTokens),
    cacheReadTokens: Math.max(0, total.cacheReadTokens - seen.cacheReadTokens),
    cacheWriteTokens: Math.max(0, total.cacheWriteTokens - seen.cacheWriteTokens),
  };
  if (total.cost !== undefined) total0.cost = Math.max(0, total.cost - (seen.cost ?? 0));
  if (total.currency !== undefined) total0.currency = total.currency;
  return total0 as ViewUsage;
}

function addTurnUsage(session: ViewSession, runId: string, usage: Usage): ViewSession {
  const delta = asUsage(usage);
  const sessionUsage = addUsage(session.usage, delta);
  let next = { ...session, usage: sessionUsage };
  next = updateRun(next, runId, (run) => ({ ...run, usage: addUsage(run.usage ?? zeroUsage(), delta) }));
  return next;
}

function applyRunTotalUsage(session: ViewSession, runId: string, usage: Usage): ViewSession {
  const total = asUsage(usage);
  const existing = hasOwn(session.runs, runId) ? session.runs[runId] : undefined;
  const seen = existing?.usage ?? zeroUsage();
  const delta = diffUsage(total, seen);
  const next = { ...session, usage: addUsage(session.usage, delta) };
  return updateRun(next, runId, (run) => ({ ...run, usage: addUsage(run.usage ?? zeroUsage(), delta) }));
}

function pendingFromSuspended(event: EventOf<"run.suspended">): readonly ViewPendingDecision[] {
  const interruption = event.interruption as unknown;
  if (!isRecord(interruption)) return [];
  if (Array.isArray(interruption.pendingDecisions)) {
    return interruption.pendingDecisions.filter((decision): decision is PendingDecision =>
      isRecord(decision),
    ) as readonly PendingDecision[];
  }
  const toolCallId = typeof interruption.toolCallId === "string" ? interruption.toolCallId : undefined;
  const toolName = typeof interruption.toolName === "string" ? interruption.toolName : undefined;
  if (toolCallId === undefined && toolName === undefined) return [];
  const decision: PendingDecision = {
    approvalId: event.runId,
    kind: interruption.kind === "elicitation" ? "elicitation" : "tool_approval",
    ...(toolCallId === undefined ? {} : { toolCallId }),
    scope: toolName === undefined ? {} : { toolName },
    reason: typeof interruption.reason === "string" ? interruption.reason : "",
  };
  return [decision];
}

function messageId(eventRunId: string, role: "user" | "assistant", index: number): string {
  return `${eventRunId || "session"}:${role}:${index}`;
}

function observeRun(view: AgentView, event: AgentEvent): AgentView {
  const record = event as unknown;
  if (!isRecord(record)) return view;
  const sessionId = record.sessionId;
  const runId = record.runId;
  if (typeof sessionId !== "string" || !sessionId || typeof runId !== "string" || !runId) return view;
  const seq = finiteNumber(record.seq);
  const seqFrom = finiteNumber(record.seqFrom);
  return updateSession(view, sessionId, (session) => {
    const existing = hasOwn(session.runs, runId) ? session.runs[runId] : undefined;
    if (seq === undefined && seqFrom === undefined) {
      if (existing !== undefined) return session;
      return { ...session, runs: { ...session.runs, [runId]: { runId, status: "running" } } };
    }
    const run = existing ?? { runId, status: "running" };
    const last = run.lastSeq ?? 0;
    const first = seqFrom ?? seq;
    if (first === undefined) return session;
    const newest = Math.max(last, seq ?? first, first);
    const gaps = first > last + 1 ? [...session.gaps, { runId, from: last + 1, to: first - 1 }] : session.gaps;
    return {
      ...session,
      runs: { ...session.runs, [runId]: { ...run, lastSeq: newest } },
      gaps,
    };
  });
}

const noop = (view: AgentView): AgentView => cloneView(view);

const HANDLERS: HandlerTable = {
  "run.started": (view, event) =>
    updateSession(view, event.sessionId, (session) => {
      const next = updateRun(session, event.runId, (run) => ({
        ...run,
        status: "running",
        ...(event.traceId === undefined ? {} : { traceId: event.traceId }),
      }));
      return { ...next, pending: [] };
    }),
  "run.completed": (view, event) =>
    updateSession(view, event.sessionId, (session) => {
      let next = updateRun(session, event.runId, (run) => ({ ...run, status: event.status }));
      if (event.usage !== undefined) next = applyRunTotalUsage(next, event.runId, event.usage);
      return next;
    }),
  "run.failed": (view, event) => {
    const sessionId = typeof event.sessionId === "string" ? event.sessionId : "";
    const runId = typeof event.runId === "string" ? event.runId : "";
    if (!sessionId || !runId) return cloneView(view);
    return updateSession(view, sessionId, (session) => updateRun(session, runId, (run) => ({ ...run, status: "failed" })));
  },
  "run.suspended": (view, event) =>
    updateSession(view, event.sessionId, (session) => {
      const next = updateRun(session, event.runId, (run) => ({ ...run, status: "suspended" }));
      return { ...next, pending: pendingFromSuspended(event) };
    }),
  "turn.started": noop,
  "turn.completed": (view, event) => {
    const usage = event.usage;
    if (usage === undefined) return cloneView(view);
    return updateSession(view, event.sessionId, (session) => addTurnUsage(session, event.runId, usage));
  },
  "message.delta": (view, event) =>
    updateSession(view, event.sessionId, (session) => {
      const content = event.content as unknown;
      if (!isRecord(content) || content.type !== "text" || typeof content.text !== "string" || content.text === "") return session;
      const messages = [...session.messages];
      const last = messages[messages.length - 1];
      if (last && last.role === "assistant" && last.streaming && last.runId === event.runId) {
        messages[messages.length - 1] = { ...last, text: last.text + content.text };
      } else {
        messages.push({
          id: messageId(event.runId, "assistant", messages.length),
          role: "assistant",
          text: content.text,
          runId: event.runId,
          streaming: true,
        });
      }
      return { ...session, messages };
    }),
  "message.completed": (view, event) =>
    updateSession(view, event.sessionId, (session) => {
      const message = event.message as unknown;
      if (!isRecord(message) || (message.role !== "assistant" && message.role !== "user")) return session;
      const role = message.role;
      const text = messageText(message as unknown as Message);
      const id = typeof message.id === "string" && message.id.length > 0 ? message.id : undefined;
      if (role === "user") {
        return {
          ...session,
          messages: [
            ...session.messages,
            { id: id ?? messageId(event.runId, "user", session.messages.length), role, text, runId: event.runId, streaming: false },
          ],
        };
      }
      let index = -1;
      for (let cursor = session.messages.length - 1; cursor >= 0; cursor -= 1) {
        const entry = session.messages[cursor];
        if (entry !== undefined && entry.role === "assistant" && entry.streaming && entry.runId === event.runId) {
          index = cursor;
          break;
        }
      }
      const existingMessage = index >= 0 ? session.messages[index] : undefined;
      const finalMessage: ViewMessage = {
        id: id ?? existingMessage?.id ?? messageId(event.runId, "assistant", session.messages.length),
        role: "assistant",
        text,
        runId: event.runId,
        streaming: false,
      };
      if (index < 0) return { ...session, messages: [...session.messages, finalMessage] };
      const messages = [...session.messages];
      messages[index] = finalMessage;
      return { ...session, messages };
    }),
  "tool.started": (view, event) =>
    updateSession(view, event.sessionId, (session) => {
      const call = event.call as unknown;
      if (!isRecord(call) || typeof call.id !== "string") return session;
      const id = call.id;
      const name = typeof call.name === "string" ? call.name : id;
      const existing = hasOwn(session.toolCalls, id) ? session.toolCalls[id] : undefined;
      return {
        ...session,
        toolCalls: {
          ...session.toolCalls,
          [id]: { ...existing, id, name, status: "started" },
        },
      };
    }),
  "tool.progress": (view, event) =>
    updateSession(view, event.sessionId, (session) => {
      const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
      if (!id) return session;
      const existing = hasOwn(session.toolCalls, id) ? session.toolCalls[id] : undefined;
      const next: ViewToolCall = {
        ...(existing ?? { id, name: typeof event.name === "string" ? event.name : id, status: "started" as ToolCallStatus }),
        ...(typeof event.name === "string" && event.name.length > 0 ? { name: event.name } : {}),
        progress: event.progress,
        ...(isRecord(event.metadata) ? { progressMetadata: event.metadata } : {}),
      };
      return { ...session, toolCalls: { ...session.toolCalls, [id]: next } };
    }),
  "tool.completed": (view, event) =>
    updateSession(view, event.sessionId, (session) => {
      const result = event.result as unknown;
      const resultRecord = isRecord(result) ? result : undefined;
      const id =
        typeof event.toolCallId === "string" && event.toolCallId
          ? event.toolCallId
          : typeof resultRecord?.toolCallId === "string" && resultRecord.toolCallId
            ? resultRecord.toolCallId
            : "";
      if (!id) return session;
      const existing = hasOwn(session.toolCalls, id) ? session.toolCalls[id] : undefined;
      const name =
        typeof event.name === "string" && event.name
          ? event.name
          : typeof resultRecord?.name === "string" && resultRecord.name
            ? resultRecord.name
            : (existing?.name ?? id);
      const durationMs = finiteNumber(isRecord(event.metadata) ? event.metadata.durationMs : undefined);
      const summary = summarizeResult(result as ToolResult | undefined, event.error?.message ?? event.reason);
      const next: ViewToolCall = {
        ...(existing ?? { id, name, status: event.status }),
        id,
        name,
        status: event.status,
        ...(summary === undefined ? {} : { summary }),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(event.error === undefined ? {} : { error: event.error }),
        ...(typeof event.reason === "string" ? { reason: event.reason } : {}),
      };
      return { ...session, toolCalls: { ...session.toolCalls, [id]: next } };
    }),
  "decision.pending": noop,
  "decision.resolved": (view, event) =>
    updateSession(view, event.sessionId, (session) => (session.pending.length === 0 ? session : { ...session, pending: [] })),
  "compaction.started": noop,
  "compaction.completed": noop,
  "hook.error": noop,
  "package.event": noop,
  "package.status": noop,
  "session.opened": noop,
  "session.closed": noop,
  "background.started": noop,
  "background.completed": noop,
  "background.failed": noop,
};

/**
 * Fold one agent event into a view. Pure: the input view is never mutated and a new view is returned.
 * Unknown event types are retained in `view.other`, bounded to the last 100, and never throw.
 */
export function reduceAgentEvent(view: AgentView, event: AgentEvent): AgentView {
  if (!isRecord(event) || typeof event.type !== "string" || !Object.hasOwn(HANDLERS, event.type)) {
    const other = [...view.other, event].slice(-MAX_OTHER);
    return { ...view, other };
  }
  const handler = HANDLERS[event.type as keyof typeof HANDLERS] as (view: AgentView, event: AgentEvent) => AgentView;
  return observeRun(handler(view, event), event);
}
