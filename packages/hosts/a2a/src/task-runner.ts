import { randomUUID } from "node:crypto";
import type { AgentEvent, Decision, Message, SecretRedactor } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { type HostLifecycle, pendingFromRunSuspended } from "@arnilo/prism-hosts/kit";
import {
  type A2AArtifact,
  type A2AMessage,
  type A2AStreamResponse,
  type A2ATask,
  type A2ATaskState,
  messageToA2A,
  pendingParts,
} from "./codec.js";
import { A2AError } from "./errors.js";
import type { ResolvedA2ALimits } from "./limits.js";
import type { PushConfig } from "./push-config.js";
import {
  type A2AContexts,
  type Caller,
  type ContextEntry,
  newRecord,
  notFound,
  type TaskRecord,
  type TaskTable,
  type WorkingCounts,
} from "./registry.js";
import type { SseStream } from "./transport.js";

const MAX_ARTIFACTS = 16;
const MAX_STATUS_TEXT_BYTES = 2 * 1024;

export interface TaskRunnerEnv {
  readonly limits: ResolvedA2ALimits;
  readonly contexts: A2AContexts;
  readonly tasks: TaskTable;
  readonly working: WorkingCounts;
  readonly redactor?: SecretRedactor;
  readonly lifecycle?: HostLifecycle;
  /** Called after each state change of a task, with the new state set. It must return at once and not throw. */
  readonly onStateChange?: (record: TaskRecord) => void;
}

/** What follows a segment: a stream for this request, and a push config the message registers. */
export interface TaskFollowers {
  readonly stream?: SseStream;
  readonly push?: PushConfig;
}

export interface TaskRunner {
  startTask(context: ContextEntry, caller: Caller, input: Message, followers?: TaskFollowers): Promise<TaskRecord>;
  resumeTask(
    record: TaskRecord,
    context: ContextEntry,
    caller: Caller,
    decisions: readonly Decision[],
    followers?: TaskFollowers,
  ): Promise<void>;
  snapshot(record: TaskRecord, history?: readonly A2AMessage[], includeArtifacts?: boolean): A2ATask;
  statusMessage(record: TaskRecord, parts: A2AMessage["parts"]): A2AMessage;
  history(record: TaskRecord, length: number | undefined): Promise<readonly A2AMessage[] | undefined>;
}

export function statusMessage(record: TaskRecord, parts: A2AMessage["parts"]): A2AMessage {
  return { messageId: randomUUID(), role: "ROLE_AGENT", contextId: record.contextId, taskId: record.id, parts };
}

/** The closed artifacts, then the one still being written with its text so far. */
function artifactsOf(record: TaskRecord): A2AArtifact[] {
  const artifacts = record.artifacts.map((artifact) => ({ ...artifact }));
  const open = record.current;
  if (open && open.text.length > 0) artifacts.push(responseArtifact(open.artifactId, open.text));
  return artifacts;
}

function responseArtifact(artifactId: string, text: string): A2AArtifact {
  return { artifactId, name: "response", parts: [{ text }] };
}

export function snapshot(record: TaskRecord, history?: readonly A2AMessage[], includeArtifacts = true): A2ATask {
  const artifacts = includeArtifacts ? artifactsOf(record) : [];
  return {
    id: record.id,
    contextId: record.contextId,
    status: {
      state: record.state,
      ...(record.statusMessage ? { message: record.statusMessage } : {}),
      timestamp: record.timestamp,
    },
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(history ? { history } : {}),
  };
}

function emit(record: TaskRecord, frame: A2AStreamResponse, end = false): void {
  for (const listener of [...record.listeners]) listener(frame, end);
  if (end) record.listeners.clear();
}

function statusFrame(record: TaskRecord): A2AStreamResponse {
  return {
    statusUpdate: {
      taskId: record.id,
      contextId: record.contextId,
      status: {
        state: record.state,
        ...(record.statusMessage ? { message: record.statusMessage } : {}),
        timestamp: record.timestamp,
      },
    },
  };
}

function closeArtifact(record: TaskRecord): void {
  const current = record.current;
  record.current = undefined;
  if (!current || current.text.length === 0) return;
  record.artifacts.push(responseArtifact(current.artifactId, current.text));
  if (record.artifacts.length > MAX_ARTIFACTS) record.artifacts.splice(0, record.artifacts.length - MAX_ARTIFACTS);
}

/** Reads events until `run.started`, so a run that cannot start is a JSON-RPC error, not a task. */
async function untilStarted(iterator: AsyncIterator<AgentEvent>): Promise<string> {
  while (true) {
    let next: IteratorResult<AgentEvent>;
    try {
      next = await iterator.next();
    } catch (error) {
      const name = error instanceof Error ? error.name : undefined;
      if (name === "AgentDecisionError") throw new A2AError("invalidParams", "Decisions do not match the pending task");
      if (name === "AgentBusyError" || (error as { code?: unknown } | undefined)?.code === "session_busy")
        throw new A2AError("invalidParams", "The context has a run in progress");
      throw error;
    }
    if (next.done) throw new A2AError("internalError", "The run could not start");
    const event = next.value;
    if (event.type === "run.started") return event.runId;
    if (event.type === "run.failed") throw new A2AError("internalError", "The run could not start");
  }
}

/** Runs tasks: one `session.stream` or `session.resume` per segment, pumped into the task record and its listeners. */
export function createTaskRunner(env: TaskRunnerEnv): TaskRunner {
  const { limits, contexts, tasks, working } = env;
  const redact = (text: string): string => boundedText(env.redactor ? env.redactor.redact(text) : text, MAX_STATUS_TEXT_BYTES);

  function setState(record: TaskRecord, state: A2ATaskState, message?: A2AMessage): void {
    record.state = state;
    record.statusMessage = message;
    record.timestamp = new Date().toISOString();
    env.onStateChange?.(record);
  }

  function finish(record: TaskRecord, state: A2ATaskState, message?: A2AMessage): void {
    if (record.state !== "TASK_STATE_WORKING") return;
    if (record.current) closeArtifact(record);
    setState(record, state, message);
    const settle = record.settle;
    record.settle = undefined;
    emit(record, statusFrame(record), true);
    settle?.();
  }

  function appendText(record: TaskRecord, text: string): void {
    if (text.length === 0) return;
    const append = record.current !== undefined;
    if (!record.current) record.current = { artifactId: `response-${++record.artifactSeq}`, text: "" };
    if (record.current.text.length + text.length <= limits.maxResponseBytes) record.current.text += text;
    emit(record, {
      artifactUpdate: {
        taskId: record.id,
        contextId: record.contextId,
        artifact: responseArtifact(record.current.artifactId, text),
        append,
      },
    });
  }

  function apply(record: TaskRecord, event: AgentEvent): void {
    switch (event.type) {
      case "message.delta":
        if (event.content.type === "text") appendText(record, event.content.text);
        return;
      case "message.completed": {
        if (event.message.role !== "assistant") return;
        if (!record.current) appendText(record, event.message.content.map((block) => (block.type === "text" ? block.text : "")).join(""));
        closeArtifact(record);
        return;
      }
      case "run.suspended": {
        const interruption = env.redactor?.redact(event.interruption) ?? event.interruption;
        const pending = pendingFromRunSuspended({ ...event, interruption });
        if (pending.length === 0) {
          finish(record, "TASK_STATE_FAILED", statusMessage(record, [{ text: "The run suspended with no decision to answer" }]));
          return;
        }
        record.pending = pending;
        finish(record, "TASK_STATE_INPUT_REQUIRED", statusMessage(record, pendingParts(pending)));
        return;
      }
      case "run.completed":
        finish(record, event.status === "stopped" && event.stopReason === "denied" ? "TASK_STATE_REJECTED" : "TASK_STATE_COMPLETED");
        return;
      case "run.failed":
        if (record.cancelRequested) finish(record, "TASK_STATE_CANCELED");
        else if (record.timedOut) finish(record, "TASK_STATE_FAILED", statusMessage(record, [{ text: "The task timed out" }]));
        else finish(record, "TASK_STATE_FAILED", statusMessage(record, [{ text: redact(event.error.message || "The run failed") }]));
        return;
      default:
        return;
    }
  }

  async function pump(record: TaskRecord, iterator: AsyncIterator<AgentEvent>, release: () => void): Promise<void> {
    try {
      while (record.state === "TASK_STATE_WORKING") {
        const next = await iterator.next();
        if (next.done) break;
        apply(record, next.value);
      }
    } catch {
      // A throwing iterator ends the task below; its error text is never forwarded.
    } finally {
      if (record.state === "TASK_STATE_WORKING") {
        finish(record, record.cancelRequested ? "TASK_STATE_CANCELED" : "TASK_STATE_FAILED");
      }
      release();
      await iterator.return?.().catch(ignore("the event iterator may already be finished"));
    }
  }

  function reserve(principalKey: string, context: ContextEntry): void {
    if (contexts.registry.isHeld(context.key)) throw new A2AError("invalidParams", "The context has a task in progress");
    if (working.count(principalKey) >= limits.maxConcurrentTasks) throw new A2AError("overloaded", "Too many concurrent tasks", 429);
    // Undefined when the context was evicted between its lookup and this task: it is not open any more.
    if (contexts.registry.hold(context.key, principalKey) === undefined) throw notFound();
    working.add(principalKey);
  }

  function unreserve(principalKey: string, context: ContextEntry): void {
    working.remove(principalKey);
    contexts.registry.release(context.key, context);
  }

  function arm(record: TaskRecord, controller: AbortController, context: ContextEntry): () => void {
    record.controller = controller;
    record.cancelRequested = false;
    record.timedOut = false;
    let settle!: () => void;
    record.segment = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const timer = setTimeout(() => {
      record.timedOut = true;
      controller.abort(new Error("A2A task timed out"));
    }, limits.taskTimeoutMs);
    record.settle = () => {
      clearTimeout(timer);
      record.controller = undefined;
      unreserve(record.principalKey, context);
      settle();
    };
    return () => record.settle?.();
  }

  function follow(record: TaskRecord, stream: SseStream | undefined): void {
    if (!stream) return;
    stream.attach(record.listeners);
    stream.listener({ task: snapshot(record) }, false);
  }

  function requireAdmission(): void {
    if (env.lifecycle && !env.lifecycle.admit()) {
      throw new A2AError("overloaded", "The A2A server is draining", 503);
    }
  }

  function trackTask(record: TaskRecord, controller: AbortController): void {
    env.lifecycle?.track(record.segment, () =>
      controller.abort(Object.assign(new Error("host draining"), { code: "host_draining", name: "HostDrainingError" })),
    );
  }

  function runOptions(caller: Caller, controller: AbortController) {
    return {
      ...(caller.ownership ? { ownership: caller.ownership } : {}),
      principal: caller.principal,
      signal: controller.signal,
      interactive: false,
      ...(env.redactor ? { redactor: env.redactor } : {}),
      overflow: "coalesce" as const,
    };
  }

  async function startTask(context: ContextEntry, caller: Caller, input: Message, followers: TaskFollowers = {}): Promise<TaskRecord> {
    requireAdmission();
    reserve(caller.principalKey, context);
    const controller = new AbortController();
    let iterator: AsyncIterator<AgentEvent>;
    let runId: string;
    try {
      iterator = context.session.stream(input, runOptions(caller, controller))[Symbol.asyncIterator]();
      runId = await untilStarted(iterator);
    } catch (error) {
      unreserve(caller.principalKey, context);
      throw error;
    }
    const record = newRecord(context.id, runId, caller, "TASK_STATE_WORKING");
    try {
      tasks.register(record);
    } catch (error) {
      context.session.abort("A2A registry full");
      unreserve(caller.principalKey, context);
      await iterator.return?.().catch(ignore("the event iterator may already be finished; the registry error is rethrown"));
      throw error;
    }
    const release = arm(record, controller, context);
    trackTask(record, controller);
    if (followers.push) record.pushConfigs.set(followers.push.id, followers.push);
    follow(record, followers.stream);
    void pump(record, iterator, release);
    return record;
  }

  async function resumeTask(
    record: TaskRecord,
    context: ContextEntry,
    caller: Caller,
    decisions: readonly Decision[],
    followers: TaskFollowers = {},
  ): Promise<void> {
    requireAdmission();
    const known = new Set(record.pending.map((decision) => decision.approvalId));
    if (decisions.some((decision) => !known.has(decision.approvalId))) {
      throw new A2AError("invalidParams", "Decisions do not match the pending task");
    }
    reserve(caller.principalKey, context);
    const controller = new AbortController();
    let iterator: AsyncIterator<AgentEvent>;
    try {
      iterator = context.session.resume(decisions, runOptions(caller, controller))[Symbol.asyncIterator]();
      const runId = await untilStarted(iterator);
      if (runId !== record.runId) throw new A2AError("internalError", "The resumed run does not match the task");
    } catch (error) {
      unreserve(caller.principalKey, context);
      throw error;
    }
    const release = arm(record, controller, context);
    trackTask(record, controller);
    record.pending = [];
    if (followers.push) record.pushConfigs.set(followers.push.id, followers.push);
    setState(record, "TASK_STATE_WORKING");
    follow(record, followers.stream);
    emit(record, statusFrame(record));
    void pump(record, iterator, release);
  }

  async function history(record: TaskRecord, length: number | undefined): Promise<readonly A2AMessage[] | undefined> {
    if (!length) return undefined;
    const context = contexts.registry.get(contexts.keyOf(record.principalKey, record.contextId));
    if (!context) return undefined;
    const messages = await context.session.messages();
    const out: A2AMessage[] = [];
    for (let index = messages.length - 1; index >= 0 && out.length < Math.min(length, limits.maxHistory); index -= 1) {
      const message = messages[index];
      const mapped = message ? messageToA2A(message, index, record.contextId, record.id) : undefined;
      if (mapped) out.unshift(mapped);
    }
    return out;
  }

  return { startTask, resumeTask, snapshot, statusMessage, history };
}

/** Follows a task from `SubscribeToTask`: the snapshot first, then its frames while it works. */
export function subscribe(record: TaskRecord, stream: SseStream, interrupted: boolean): void {
  if (record.state === "TASK_STATE_WORKING") stream.attach(record.listeners);
  stream.listener({ task: snapshot(record) }, interrupted);
}

function boundedText(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) return value;
  let out = "";
  let bytes = 0;
  for (const char of value) {
    const size = Buffer.byteLength(char);
    if (bytes + size > maxBytes - 3) break;
    bytes += size;
    out += char;
  }
  return `${out}…`;
}
