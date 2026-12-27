import type { ApprovalOutcome, Decision, JsonObject, Message, PendingDecision, StructuredOutputOptions, Usage } from "@arnilo/prism";
import { isRecord } from "@arnilo/prism/util";
import { invalid, RequestError, systemRefused, unsupported } from "./errors.js";
import { modelNamed, type ServedModel } from "./models.js";
import type { RunRequest } from "./request-run.js";
import {
  bodyFields,
  booleanField,
  clientSystem,
  type FieldRules,
  IGNORED_FIELDS,
  type MessageDialect,
  outputTokens,
  parseMessages,
  type RequestPolicy,
  requiredText,
  samplingParams,
  structuredFormat,
} from "./wire.js";

/** A validated `POST /v1/responses` body, in kernel terms. */
export interface ResponseRequest extends RunRequest {
  /** New input, or the decisions a waiting response asked for. */
  readonly input: { readonly messages: readonly Message[] } | { readonly decisions: readonly Decision[] };
  readonly stream: boolean;
  readonly store: boolean;
  readonly previousResponseId?: string;
  readonly instructions?: string;
}

/** The input item type that answers approvals. Not part of the OpenAI API. */
const DECISIONS_ITEM = "prism_decisions";
const OUTCOMES: ReadonlySet<string> = new Set<ApprovalOutcome>(["allow_once", "allow_for_run", "reject_once", "reject_for_run"]);
const DECISION_FIELDS: ReadonlySet<string> = new Set(["approval_id", "outcome", "reason", "elicitation"]);

const DIALECT: MessageDialect = {
  field: "input",
  userText: "input_text",
  // A client may send an earlier response's `output` back as input.
  assistantText: ["output_text", "input_text"],
  image: "input_image",
  imageUrl: (part) => part.image_url,
};

const FIELDS: FieldRules = {
  read: new Set([
    "model",
    "input",
    "instructions",
    "previous_response_id",
    "store",
    "stream",
    "max_output_tokens",
    "temperature",
    "top_p",
    "text",
  ]),
  ignored: new Set([...IGNORED_FIELDS, "prompt_cache_options", "stream_options"]),
  neutral: new Map<string, unknown>([
    ["background", false],
    ["include", []],
    ["parallel_tool_calls", true],
    ["tool_choice", "auto"],
    ["tools", []],
    ["top_logprobs", 0],
    ["truncation", "disabled"],
  ]),
};

export function parseResponseRequest(
  raw: Record<string, unknown>,
  policy: RequestPolicy & { readonly allowStore: boolean },
): ResponseRequest {
  const body = bodyFields(raw, FIELDS);
  const model = requestedModel(body.get("model"), policy);
  const previousResponseId = body.get("previous_response_id");
  if (previousResponseId !== undefined && typeof previousResponseId !== "string") {
    throw invalid("previous_response_id must be a string", "previous_response_id");
  }
  const store = storeField(body, previousResponseId !== undefined, policy.allowStore);
  const instructions = instructionsField(body.get("instructions"), policy);
  const maxOutputTokens = outputTokens(body, ["max_output_tokens"]);
  const sampling = samplingParams(body);
  const structuredOutput = textFormat(body.get("text"));
  return {
    model,
    input: parseInput(body.get("input"), model, policy, { instructions, continues: previousResponseId !== undefined }),
    stream: booleanField(body, "stream"),
    store,
    ...(previousResponseId !== undefined ? { previousResponseId } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(policy.allowSamplingParams && sampling ? { sampling } : {}),
    ...(structuredOutput ? { structuredOutput } : {}),
  };
}

/** The API lets a client leave the model out; that is clear only when there is one. */
function requestedModel(id: unknown, policy: RequestPolicy): ServedModel {
  if (typeof id === "string") return modelNamed(policy.models, id);
  const [only] = policy.models.values();
  if (id !== undefined || policy.models.size !== 1 || !only) throw invalid("model must be a string", "model");
  return only;
}

/** Continuing a conversation stores the response in it, so `previous_response_id` alone means `store: true`. */
function storeField(body: ReadonlyMap<string, unknown>, continues: boolean, allowStore: boolean): boolean {
  const store = body.has("store") ? booleanField(body, "store") : continues;
  if ((store || continues) && !allowStore) {
    throw unsupported("This endpoint does not store responses", continues ? "previous_response_id" : "store");
  }
  if (continues && !store)
    throw invalid("A response that continues a stored one is stored too: leave store out or set it to true", "store");
  return store;
}

function instructionsField(value: unknown, policy: RequestPolicy): string | undefined {
  if (value === undefined) return undefined;
  if (!policy.allowClientSystem) throw systemRefused("instructions");
  return requiredText(value, "instructions");
}

function parseInput(
  input: unknown,
  model: ServedModel,
  policy: RequestPolicy,
  { instructions, continues }: { readonly instructions: string | undefined; readonly continues: boolean },
): ResponseRequest["input"] {
  if (Array.isArray(input)) {
    const decisions = parseDecisions(input);
    if (decisions) {
      if (!continues) throw invalid("prism_decisions needs previous_response_id", "previous_response_id");
      if (instructions !== undefined) throw invalid("instructions cannot go with prism_decisions", "instructions");
      return { decisions };
    }
  }
  const items = typeof input === "string" ? [{ role: "user", content: input }] : input;
  if (Array.isArray(items)) requireMessageItems(items);
  const messages = parseMessages(items, model, policy, DIALECT);
  return { messages: instructions === undefined ? messages : [clientSystem(instructions), ...messages] };
}

function requireMessageItems(items: readonly unknown[]): void {
  items.forEach((item, index) => {
    if (!isRecord(item) || item.type === undefined || item.type === "message") return;
    throw unsupported("Only message items are accepted: the agent runs its own tools", `input[${index}].type`);
  });
}

/** `{ "type": "prism_decisions", "decisions": [{ "approval_id", "outcome", "reason"?, "elicitation"? }] }`, the only input item. */
function parseDecisions(items: readonly unknown[]): readonly Decision[] | undefined {
  const item = items.find((entry) => isRecord(entry) && entry.type === DECISIONS_ITEM) as Record<string, unknown> | undefined;
  if (!item) return undefined;
  if (items.length !== 1) throw invalid("prism_decisions must be the only input item", "input");
  const { decisions } = item;
  if (!Array.isArray(decisions) || decisions.length === 0) throw invalid("decisions must be a non-empty array", "input[0].decisions");
  return decisions.map((entry: unknown, index): Decision => {
    const param = `input[0].decisions[${index}]`;
    if (!isRecord(entry) || Object.keys(entry).some((key) => !DECISION_FIELDS.has(key))) {
      throw invalid("A decision holds approval_id, outcome, reason and elicitation only", param);
    }
    const { approval_id: approvalId, outcome, reason, elicitation } = entry;
    if (typeof approvalId !== "string" || approvalId === "") throw invalid("approval_id must be a string", `${param}.approval_id`);
    if (typeof outcome !== "string" || !OUTCOMES.has(outcome)) {
      throw invalid("outcome must be allow_once, allow_for_run, reject_once or reject_for_run", `${param}.outcome`);
    }
    if (reason != null && typeof reason !== "string") throw invalid("reason must be a string", `${param}.reason`);
    if (elicitation != null && !isRecord(elicitation)) throw invalid("elicitation must be an object", `${param}.elicitation`);
    return {
      approvalId,
      outcome: outcome as ApprovalOutcome,
      ...(reason != null ? { reason } : {}),
      ...(elicitation != null ? { elicitation: elicitation as JsonObject } : {}),
    };
  });
}

function textFormat(value: unknown): StructuredOutputOptions | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw invalid("text must be an object", "text");
  if (value.verbosity != null && value.verbosity !== "medium") throw unsupported("verbosity is not supported", "text.verbosity");
  const format = value.format ?? { type: "text" };
  if (!isRecord(format)) throw invalid("format must be an object", "text.format");
  if (format.type === "text") return undefined;
  if (format.type !== "json_schema") throw unsupported("Only the text and json_schema formats are supported", "text.format.type");
  return structuredFormat(format, "text.format");
}

export interface OutputMessage {
  readonly id: string;
  readonly type: "message";
  readonly status: "in_progress" | "completed" | "incomplete";
  readonly role: "assistant";
  readonly phase?: "commentary" | "final_answer";
  readonly content: readonly { readonly type: "output_text"; readonly text: string; readonly annotations: []; readonly logprobs: [] }[];
}

export function outputText(text: string): OutputMessage["content"][number] {
  return { type: "output_text", text, annotations: [], logprobs: [] };
}

export interface ResponseState {
  readonly id: string;
  readonly createdAt: number;
  readonly completedAt?: number;
  readonly status: "in_progress" | "completed" | "incomplete" | "failed";
  readonly model: string;
  readonly store: boolean;
  readonly output: readonly OutputMessage[];
  readonly incompleteReason?: "max_output_tokens" | "content_filter" | "approval_required";
  readonly error?: unknown;
  readonly usage?: Usage;
  /** Set on a response that ended waiting for approvals; empty once they are answered. */
  readonly pending?: readonly PendingDecision[];
  /** Absent for a response read back from the store, which does not keep it. */
  readonly request?: ResponseRequest;
}

/** The API's response object. Fields that never vary here hold the value that means "not used". */
export function wireResponse(state: ResponseState) {
  const { request, usage, pending } = state;
  return {
    id: state.id,
    object: "response",
    created_at: state.createdAt,
    ...(state.completedAt !== undefined ? { completed_at: state.completedAt } : {}),
    status: state.status,
    background: false,
    error: state.error ?? null,
    incomplete_details: state.incompleteReason ? { reason: state.incompleteReason } : null,
    instructions: request?.instructions ?? null,
    max_output_tokens: request?.maxOutputTokens ?? null,
    metadata: {},
    model: state.model,
    output: state.output,
    parallel_tool_calls: true,
    ...(request ? { previous_response_id: request.previousResponseId ?? null } : {}),
    store: state.store,
    temperature: request?.sampling?.temperature ?? null,
    text: { format: request?.structuredOutput ? { type: "json_schema", ...request.structuredOutput } : { type: "text" } },
    tool_choice: "auto",
    tools: [],
    top_p: request?.sampling?.top_p ?? null,
    truncation: "disabled",
    usage: usage ? responseUsage(usage) : null,
    ...(pending ? { prism: { pending: pending.map(wirePending) } } : {}),
  };
}

/** What a client needs to answer. The reason, arguments and schema stay out: the host shows those on its own surface. */
function wirePending({ approvalId, kind, scope, heldBy }: PendingDecision) {
  return {
    approval_id: approvalId,
    kind,
    ...(scope.toolName !== undefined ? { tool_name: scope.toolName } : {}),
    // No decision releases a held call; `allow_once` only checks again.
    ...(heldBy !== undefined ? { held_by: heldBy } : {}),
  };
}

/** SDK users read the detail counts without a check, so an unknown one is 0. */
function responseUsage(usage: Usage) {
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: usage.cacheReadTokens ?? 0, cache_write_tokens: usage.cacheWriteTokens ?? 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: usage.totalTokens ?? input + output,
  };
}

/** `GET /v1/responses/{id}` answers one JSON object: it cannot replay a stream or add fields. */
export function requirePlainRetrieve(query: URLSearchParams): void {
  for (const [name, value] of query) {
    if (name === "include_obfuscation" || (name === "stream" && value === "false")) continue;
    throw new RequestError(400, "unsupported_parameter", "The parameter is not supported by this endpoint", { param: name.slice(0, 64) });
  }
}
