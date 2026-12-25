import { createHash, randomUUID } from "node:crypto";
import {
  AgentDecisionError,
  type AgentEvent,
  AgentRunStateError,
  type Decision,
  type SecretRedactor,
  type Session,
  type SessionEntry,
} from "@arnilo/prism";
import { createSseWriter, type SseFrame } from "@arnilo/prism-hosts/kit";
import { type Conversations, invalidDecisions, notWaiting, ownerOf, type StoredResponse, type StoredSource } from "./conversations.js";
import { ReplacedResponseError, RequestError, responseNotFound } from "./errors.js";
import { type Answer, RunFold, type TextStep } from "./fold.js";
import { type RequestRun, runOptions, streamSignal } from "./request-run.js";
import type { ResponseIds, ResponseRef } from "./response-id.js";
import { type OutputMessage, outputText, type ResponseRequest, type ResponseState, wireResponse } from "./responses-wire.js";
import { jsonResponse } from "./wire.js";

/** Stored responses; absent when the host does not allow them. */
export interface ResponseStorage {
  readonly ids: ResponseIds;
  readonly conversations: Conversations;
}

export interface ResponseContext {
  readonly run: RequestRun;
  readonly request: ResponseRequest;
  readonly storage?: ResponseStorage;
  readonly redactor?: SecretRedactor;
  readonly keepAliveMs: number;
  /** The error object a caller gets; the original goes to the host's log. */
  readonly errorBody: (error: unknown) => unknown;
}

/** A run that started, and what every state of its response has in common. */
interface StartedResponse {
  readonly events: AsyncIterator<AgentEvent>;
  readonly fold: RunFold;
  readonly output: ResponseOutput;
  readonly base: Pick<ResponseState, "id" | "createdAt" | "model" | "store" | "request">;
}

/** Runs one request and answers it. The caller calls `run.finish()` when this throws or answers without a stream. */
export async function createResponse(context: ResponseContext): Promise<Response> {
  const { run, request, storage } = context;
  const previous =
    request.previousResponseId === undefined ? undefined : storage?.ids.decode(request.previousResponseId, ownerOf(run.caller));
  if (request.previousResponseId !== undefined && !previous) throw responseNotFound();
  const source = request.store ? storage?.conversations.source(run.caller, previous) : undefined;
  const session = await run.open(source);
  if (previous) {
    const decisions = "decisions" in request.input ? request.input.decisions : undefined;
    await storage?.conversations.requireContinuable(session, run.caller, previous, decisions);
  }
  const started = await startRun(context, session, previous, source);
  if (request.stream) return streamed(context, started, source);
  try {
    let final: ResponseState | undefined;
    for await (const step of finish(context, started, source)) if ("final" in step) final = step.final;
    source?.keep();
    return jsonResponse(wireResponse(final as ResponseState));
  } catch (error) {
    const latest = previous && (await storage?.conversations.replacing(session, run.caller, previous));
    throw latest === undefined ? error : new ReplacedResponseError(error, latest);
  } finally {
    await started.events.return?.();
  }
}

/** Starts the run and reads up to its start, so a run that cannot start is an HTTP error and not a response. */
async function startRun(
  context: ResponseContext,
  session: Session,
  previous: ResponseRef | undefined,
  source: StoredSource | undefined,
): Promise<StartedResponse> {
  const { run, request, storage, redactor } = context;
  const options = runOptions(run, request, redactor);
  const { input } = request;
  const generated = "decisions" in input ? resumeRun(session, input.decisions, options) : session.stream(input.messages, options);
  const events = generated[Symbol.asyncIterator]();
  const fold = new RunFold(request.structuredOutput !== undefined);
  const runId = await untilStarted(events, fold).catch(async (error) => {
    await events.return?.();
    throw run.stopped() ?? ("decisions" in input ? resumeError(error) : error);
  });
  const part = "decisions" in input && previous ? previous.part + 1 : 0;
  source?.started(runId, part);
  const id =
    request.store && storage
      ? storage.ids.encode({ sessionId: session.id, runId, part, model: request.model.id }, ownerOf(run.caller))
      : `resp_${randomUUID().replaceAll("-", "")}`;
  const base = { id, createdAt: seconds(Date.now()), model: request.model.id, store: request.store, request };
  return { events, fold, output: new ResponseOutput(id), base };
}

/** The kernel resumes a run on the agent's own model only, and refuses a resume that names one. */
function resumeRun(session: Session, decisions: readonly Decision[], { model: _model, ...options }: ReturnType<typeof runOptions>) {
  return session.resume(decisions, options);
}

async function untilStarted(events: AsyncIterator<AgentEvent>, fold: RunFold): Promise<string> {
  for (;;) {
    const next = await events.next();
    if (next.done) {
      fold.answer();
      throw new Error("the run ended before it started");
    }
    fold.apply(next.value);
    if (next.value.type === "run.started") return next.value.runId;
  }
}

/** A refused resume leaves the approval as it was, except when another request answered it first. */
function resumeError(error: unknown): unknown {
  if (error instanceof AgentDecisionError) return error.code === "ERR_PRISM_DECISION_STALE" ? notWaiting() : invalidDecisions();
  if (error instanceof AgentRunStateError) {
    return new RequestError(409, "approval_expired", "The agent changed since it asked. Send a message to go on without the call", {
      noRetry: true,
    });
  }
  return error;
}

/** The rest of the run: its output events, then the finished response. A failed run throws. */
async function* finish(
  { run, request }: ResponseContext,
  { events, fold, output, base }: StartedResponse,
  source: StoredSource | undefined,
): AsyncGenerator<{ readonly event: OutputEvent } | { readonly final: ResponseState }> {
  for (let next = await events.next(); !next.done; next = await events.next()) {
    const step = fold.apply(next.value);
    // A reply the kernel had the model repair must not reach a client that parses the output, so only the validated JSON goes out.
    if (step && !request.structuredOutput) for (const event of output.apply(step)) yield { event };
  }
  const stopped = run.stopped();
  if (stopped) throw stopped;
  const answer = fold.answer();
  if (request.structuredOutput && answer.text !== "") {
    const message = { text: answer.text, callsTools: false };
    for (const event of output.apply({ text: answer.text, opens: true, ...(isCut(answer) ? {} : { message }) })) yield { event };
  }
  for (const event of output.cut()) yield { event };
  source?.ended(true);
  yield { final: finalState(base, answer, output.messages) };
}

function isCut({ finishReason }: Answer): boolean {
  return finishReason === "length" || finishReason === "content_filter";
}

function finalState(base: StartedResponse["base"], answer: Answer, output: readonly OutputMessage[]): ResponseState {
  const common = { ...base, output, ...(answer.usage ? { usage: answer.usage } : {}) };
  switch (answer.finishReason) {
    case "stop":
      return { ...common, status: "completed", completedAt: seconds(Date.now()) };
    case "approval":
      return { ...common, status: "incomplete", incompleteReason: "approval_required", pending: answer.pending ?? [] };
    case "length":
      return { ...common, status: "incomplete", incompleteReason: "max_output_tokens" };
    case "content_filter":
      return { ...common, status: "incomplete", incompleteReason: "content_filter" };
  }
}

function streamed(context: ResponseContext, started: StartedResponse, source: StoredSource | undefined): Response {
  const { run } = context;
  const { events, output, base } = started;
  // The first event carries the id, and a client that has it may come back for the response.
  source?.keep();
  let sequence = 0;
  const frame = ({ type, ...fields }: OutputEvent): SseFrame => ({
    event: type,
    data: JSON.stringify({ type, ...fields, sequence_number: sequence++ }),
  });
  const stateFrame = (type: string, state: ResponseState) => frame({ type, response: wireResponse(state) });
  async function* frames(): AsyncGenerator<SseFrame> {
    const open: ResponseState = { ...base, status: "in_progress", output: [] };
    yield stateFrame("response.created", open);
    yield stateFrame("response.in_progress", open);
    try {
      for await (const step of finish(context, started, source)) {
        yield "event" in step ? frame(step.event) : stateFrame(`response.${step.final.status}`, step.final);
      }
    } catch (error) {
      source?.ended(false);
      for (const event of output.cut()) yield frame(event);
      yield stateFrame("response.failed", { ...base, status: "failed", output: output.messages, error: context.errorBody(error) });
    }
  }
  return createSseWriter({
    source: frames(),
    keepAliveMs: context.keepAliveMs,
    signal: streamSignal(run, context.keepAliveMs),
    onClose: async (sourceEnded) => {
      // A client that went away leaves a read waiting on the run, so the run is aborted before the wait.
      run.stop("client");
      await sourceEnded;
      // The conversation is released next, so the run must be over even when nothing read its events.
      await events.return?.();
      await run.finish();
    },
  }).response();
}

/** An event of the API's response stream, before its sequence number. */
interface OutputEvent {
  readonly type: string;
  readonly [field: string]: unknown;
}

/** The output of one response: one message item per assistant message with text, and the events that build it. */
class ResponseOutput {
  readonly messages: OutputMessage[] = [];
  readonly #responseId: string;
  /** The text of the message being written. */
  #open: string | undefined;

  constructor(responseId: string) {
    this.#responseId = responseId;
  }

  *apply(step: TextStep): Generator<OutputEvent> {
    const at = { item_id: messageId(this.#responseId, this.messages.length), output_index: this.messages.length, content_index: 0 };
    if (step.opens) {
      this.#open = "";
      const item = { id: at.item_id, type: "message", status: "in_progress", role: "assistant", content: [] };
      yield { type: "response.output_item.added", output_index: at.output_index, item };
      yield { type: "response.content_part.added", ...at, part: outputText("") };
    }
    if (step.text !== "") {
      this.#open += step.text;
      yield { type: "response.output_text.delta", ...at, delta: step.text, logprobs: [] };
    }
    if (step.message) yield* this.#close(step.message.text, "completed", step.message.callsTools ? "commentary" : "final_answer");
  }

  /** Ends a message that the run left unfinished. */
  *cut(): Generator<OutputEvent> {
    if (this.#open !== undefined) yield* this.#close(this.#open, "incomplete");
  }

  *#close(text: string, status: OutputMessage["status"], phase?: OutputMessage["phase"]): Generator<OutputEvent> {
    const index = this.messages.length;
    const item = message(this.#responseId, index, text, status, phase);
    const at = { item_id: item.id, output_index: index, content_index: 0 };
    this.#open = undefined;
    this.messages.push(item);
    yield { type: "response.output_text.done", ...at, text, logprobs: [] };
    yield { type: "response.content_part.done", ...at, part: outputText(text) };
    yield { type: "response.output_item.done", output_index: index, item };
  }
}

/** Derived from the response, so an item read back from the store has the id the client saw. */
function messageId(responseId: string, index: number): string {
  return `msg_${createHash("sha256").update(`${responseId}\n${index}`).digest("hex").slice(0, 32)}`;
}

function message(
  responseId: string,
  index: number,
  text: string,
  status: OutputMessage["status"],
  phase: OutputMessage["phase"],
): OutputMessage {
  return {
    id: messageId(responseId, index),
    type: "message",
    status,
    role: "assistant",
    ...(phase ? { phase } : {}),
    content: [outputText(text)],
  };
}

/** The body of `GET /v1/responses/{id}`, from what the store keeps. */
export function storedResponse(id: string, ref: ResponseRef, { turn, pending, running }: StoredResponse) {
  const { entries, state } = turn;
  const at = (entry: SessionEntry | undefined) => (entry ? seconds(Date.parse(entry.timestamp)) : 0);
  const texts = entries.flatMap(({ message: stored }) => {
    if (stored?.role !== "assistant") return [];
    const text = stored.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    return text === "" ? [] : [{ text, callsTools: stored.content.some((block) => block.type === "tool_call") }];
  });
  const common = {
    id,
    model: ref.model,
    store: true,
    createdAt: at(entries[0]),
    output: texts.map(({ text, callsTools }, index) => message(id, index, text, "completed", callsTools ? "commentary" : "final_answer")),
  };
  if (state === "answered" && !running) return wireResponse({ ...common, status: "completed", completedAt: at(entries.at(-1)) });
  if (state === "suspended") return wireResponse({ ...common, status: "incomplete", incompleteReason: "approval_required", pending });
  return wireResponse({ ...common, status: running ? "in_progress" : "incomplete" });
}

function seconds(milliseconds: number): number {
  return Math.floor(milliseconds / 1000);
}
