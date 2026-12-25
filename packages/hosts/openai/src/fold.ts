import { type AgentEvent, type PendingDecision, SESSION_CONFLICT_CODE, type Usage } from "@arnilo/prism";
import { pendingFromRunSuspended } from "@arnilo/prism-hosts/kit";
import { RequestError } from "./errors.js";

/** What one event adds to the answer's text. */
export interface TextStep {
  /** Text to stream, or `""`. */
  readonly text: string;
  /** `text` is the first of a new assistant message. */
  readonly opens: boolean;
  /** Set when an assistant message with text is complete. */
  readonly message?: FoldedMessage;
}

export interface FoldedMessage {
  readonly text: string;
  /** The message also calls tools, so the agent goes on after it. */
  readonly callsTools: boolean;
}

/** How a run ended, for a caller that may see its text. Any other end throws a `RequestError`. */
export interface Answer {
  /** The final assistant message's text, or the validated JSON when the request asked for a schema. */
  readonly text: string;
  readonly finishReason: "stop" | "length" | "content_filter" | "approval";
  readonly usage?: Usage;
  /** The decisions a suspended run waits for; set with `approval`. */
  readonly pending?: readonly PendingDecision[];
}

/** Folds one run's events into its text, usage and end. */
export class RunFold {
  readonly #structured: boolean;
  #current = "";
  #final = "";
  /** The last model turn's stop reason. */
  #stop: string | undefined;
  /** What the turns so far used: a suspended run reports no total of its own. */
  #turns: Usage | undefined;
  #end: Extract<AgentEvent, { type: "run.completed" | "run.failed" | "run.suspended" }> | undefined;

  constructor(structured: boolean) {
    this.#structured = structured;
  }

  apply(event: AgentEvent): TextStep | undefined {
    // A subagent's events are its own work, not this agent's answer.
    if ((event.origin?.depth ?? 0) > 0) return undefined;
    switch (event.type) {
      case "message.delta":
        return event.content.type === "text" && event.content.text !== "" ? this.#append(event.content.text) : undefined;
      case "message.completed": {
        if (event.message.role !== "assistant") return undefined;
        const streamed = this.#current !== "";
        this.#final = event.message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
        this.#current = "";
        if (!streamed && this.#final === "") return undefined;
        const callsTools = event.message.content.some((block) => block.type === "tool_call");
        // A loop that emits no deltas (an external agent) still streams its text.
        return { text: streamed ? "" : this.#final, opens: !streamed, message: { text: this.#final, callsTools } };
      }
      case "turn.completed":
        this.#stop = event.metadata.stopReason;
        if (event.usage) this.#turns = sum(this.#turns, event.usage);
        return undefined;
      case "run.completed":
      case "run.failed":
      case "run.suspended":
        this.#end = event;
        return undefined;
      default:
        return undefined;
    }
  }

  answer(): Answer {
    const end = this.#end;
    if (end?.type === "run.suspended") {
      const usage = this.#turns;
      return { text: this.#final, finishReason: "approval", pending: pendingFromRunSuspended(end), ...(usage ? { usage } : {}) };
    }
    if (end?.type === "run.failed") {
      if (end.limit?.limit === "maxOutputTokens") {
        // The turn that broke the limit reports no usage of its own; the breach and its counters hold the run's totals.
        return this.#cut("length", { inputTokens: end.attribution?.consumed.inputTokens, outputTokens: end.limit.observed });
      }
      if (end.limit) throw new RequestError(500, "run_limit_exceeded", "The run reached a limit set by the host", { noRetry: true });
      if (end.error.code === SESSION_CONFLICT_CODE) {
        throw new RequestError(409, "conversation_changed", "Another request continued the conversation", { noRetry: true });
      }
      throw Object.assign(new Error(end.error.message), { code: end.error.code, name: "RunFailedError" });
    }
    if (end?.type !== "run.completed") throw new Error("the run ended without a terminal event");
    const usage = end.usage;
    if (this.#stop === "max_output_tokens" || end.stopReason === "token_limit") return this.#cut("length", usage);
    if (this.#stop === "content_filter" || this.#stop === "refusal" || end.stopReason === "refusal")
      return this.#cut("content_filter", usage);
    if (!this.#structured) return { text: this.#final, finishReason: "stop", ...(usage ? { usage } : {}) };
    if (end.output === undefined) {
      throw new RequestError(502, "invalid_output", "The model's answer does not match the requested schema", { noRetry: true });
    }
    return { text: JSON.stringify(end.output), finishReason: "stop", ...(usage ? { usage } : {}) };
  }

  #append(text: string): TextStep {
    const opens = this.#current === "";
    this.#current += text;
    return { text, opens };
  }

  /** An answer cut short: the text of the turn that was cut, even when it was never stored as a message. */
  #cut(finishReason: "length" | "content_filter", usage?: Usage): Answer {
    return { text: this.#current || this.#final, finishReason, ...(usage ? { usage } : {}) };
  }
}

function sum(left: Usage | undefined, right: Usage): Usage {
  const add = (field: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens") =>
    (left?.[field] ?? 0) + (right[field] ?? 0);
  return {
    inputTokens: add("inputTokens"),
    outputTokens: add("outputTokens"),
    cacheReadTokens: add("cacheReadTokens"),
    cacheWriteTokens: add("cacheWriteTokens"),
  };
}
