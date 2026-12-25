import { randomUUID } from "node:crypto";
import type { SecretRedactor, Session } from "@arnilo/prism";
import { createSseWriter } from "@arnilo/prism-hosts/kit";
import { RequestError } from "./errors.js";
import { type Answer, RunFold } from "./fold.js";
import { type RequestRun, runOptions, streamSignal } from "./request-run.js";
import { type ChatRequest, jsonResponse, wireUsage } from "./wire.js";

type FinishReason = Exclude<Answer["finishReason"], "approval">;

interface ChatAnswer extends Answer {
  readonly finishReason: FinishReason;
}

export interface ChatContext {
  readonly run: RequestRun;
  readonly request: ChatRequest;
  readonly redactor?: SecretRedactor;
  readonly keepAliveMs: number;
  /** The error object a caller gets; the original goes to the host's log. */
  readonly errorBody: (error: unknown) => unknown;
}

/** Runs one request and answers it. The caller calls `run.finish()` when this throws or answers without a stream. */
export async function chatCompletion(context: ChatContext): Promise<Response> {
  const { run, request } = context;
  const session = await run.open();
  const head = { id: `chatcmpl-${randomUUID().replaceAll("-", "")}`, created: Math.floor(Date.now() / 1000), model: request.model.id };
  if (request.stream) return streamed(context, session, head);
  const answers = answer(context, session);
  let next = await answers.next();
  while (!next.done) next = await answers.next();
  const { text, finishReason, usage } = next.value;
  return jsonResponse({
    ...head,
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: text, refusal: null }, logprobs: null, finish_reason: finishReason }],
    ...(usage ? { usage: wireUsage(usage) } : {}),
  });
}

function streamed(context: ChatContext, session: Session, head: Readonly<Record<string, unknown>>): Response {
  const { run, request } = context;
  const chunk = (choices: readonly unknown[], usage: unknown = null) =>
    JSON.stringify({ ...head, object: "chat.completion.chunk", choices, ...(request.includeUsage ? { usage } : {}) });
  const delta = (value: unknown, finishReason: FinishReason | null = null) =>
    chunk([{ index: 0, delta: value, logprobs: null, finish_reason: finishReason }]);
  async function* frames(): AsyncGenerator<string> {
    yield delta({ role: "assistant", content: "" });
    const answers = answer(context, session);
    let next = await answers.next();
    while (!next.done) {
      yield delta({ content: next.value });
      next = await answers.next();
    }
    const { finishReason, usage } = next.value;
    yield delta({}, finishReason);
    if (request.includeUsage && usage) yield chunk([], wireUsage(usage));
    yield "[DONE]";
  }
  return createSseWriter({
    source: frames(),
    keepAliveMs: context.keepAliveMs,
    signal: streamSignal(run, context.keepAliveMs),
    // An OpenAI SDK raises on a frame that carries `error`; no `[DONE]` follows it.
    onError: (error) => JSON.stringify({ error: context.errorBody(error) }),
    onClose: async (sourceEnded) => {
      // A client that went away leaves a read waiting on the run, so the run is aborted before the wait.
      run.stop("client");
      await sourceEnded;
      await run.finish();
    },
  }).response();
}

/**
 * Yields the text to stream and returns the answer. A request with a schema yields only the validated JSON at
 * the end: a rejected reply that the kernel had the model repair must not reach a client that parses the sum.
 */
async function* answer({ run, request, redactor }: ChatContext, session: Session): AsyncGenerator<string, ChatAnswer> {
  const fold = new RunFold(request.structuredOutput !== undefined);
  let sent = false;
  for await (const event of session.stream(request.messages, runOptions(run, request, redactor))) {
    const step = fold.apply(event);
    if (!step || step.text === "" || request.structuredOutput) continue;
    // Text before a tool call and text after it are two messages; without a break they would run together.
    yield step.opens && sent ? `\n\n${step.text}` : step.text;
    sent = true;
  }
  const stopped = run.stopped();
  if (stopped) throw stopped;
  const { finishReason, ...result } = fold.answer();
  if (finishReason === "approval") {
    throw new RequestError(409, "approval_required", "The agent needs an approval that this endpoint cannot ask for", { noRetry: true });
  }
  if (request.structuredOutput && result.text !== "") yield result.text;
  return { ...result, finishReason };
}
