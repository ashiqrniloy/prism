import { AgUiError } from "./errors.js";

/** Phase 7 frozen baseline transport caps. */
export const DEFAULT_MAX_EVENT_BYTES = 64 * 1024;
export const DEFAULT_MAX_TEXT_BYTES = 64 * 1024;
export const DEFAULT_MAX_ERROR_BYTES = 8 * 1024;
export const DEFAULT_MAX_REQUEST_BYTES = 64 * 1024;
export const DEFAULT_MAX_INPUT_MESSAGES = 128;
/** Bytes of one input message (serialized JSON); each message is bounded on its own (plan 262 Task 5, HP-05). */
export const DEFAULT_MAX_INPUT_TEXT_BYTES = 64 * 1024;
/** Serialized bytes of all input messages together. */
export const DEFAULT_MAX_INPUT_TOTAL_BYTES = 1024 * 1024;
export const DEFAULT_MAX_CURSOR_BYTES = 4 * 1024;
export const DEFAULT_MAX_REPLAY_EVENTS = 100;
export const DEFAULT_MAX_STREAM_EVENTS = 10_000;
export const DEFAULT_MAX_STREAM_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_QUEUED_EVENTS = 4096;
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
/** A thread's session handle idle this long is closed (plan 247 Task 4). */
export const DEFAULT_IDLE_SESSION_MS = 900_000;
/** Session handles one handler holds; at the cap the least recently used idle one is closed, else 429. */
export const DEFAULT_MAX_OPEN_SESSIONS = 256;

/** Full AG-UI request/projection caps. The host sets each; clients are bounded by the host's value. */
export const DEFAULT_MAX_INPUT_TOOLS = 32;
export const DEFAULT_MAX_INPUT_CONTEXTS = 32;
export const DEFAULT_MAX_INPUT_INTERRUPTS = 8;
export const DEFAULT_MAX_INPUT_MEDIA_PARTS = 16;
export const DEFAULT_MAX_INPUT_MEDIA_BYTES = 64 * 1024;
export const DEFAULT_MAX_INPUT_TOOL_BYTES = 16 * 1024;
export const DEFAULT_MAX_INPUT_CONTEXT_BYTES = 16 * 1024;
export const DEFAULT_MAX_STATE_BYTES = 64 * 1024;
export const DEFAULT_MAX_PATCH_OPERATIONS = 128;
export const DEFAULT_MAX_ACTIVITY_BYTES = 64 * 1024;
export const DEFAULT_MAX_REASONING_BYTES = 64 * 1024;
export const DEFAULT_MAX_RAW_EVENT_BYTES = 64 * 1024;
export const DEFAULT_MAX_JSON_DEPTH = 16;
export const DEFAULT_MAX_JSON_PROPERTIES = 128;
export const DEFAULT_MAX_JSON_ARRAY_ITEMS = 512;

export interface AgUiLimitOptions {
  readonly maxEventBytes?: number;
  readonly maxTextBytes?: number;
  readonly maxErrorBytes?: number;
  readonly maxRequestBytes?: number;
  readonly maxInputMessages?: number;
  /** Bytes of one input message. */
  readonly maxInputTextBytes?: number;
  /** Bytes of all input messages together. */
  readonly maxInputTotalBytes?: number;
  readonly maxCursorBytes?: number;
  readonly maxReplayEvents?: number;
  readonly maxStreamEvents?: number;
  readonly maxStreamBytes?: number;
  readonly maxQueuedEvents?: number;
  readonly requestTimeoutMs?: number;
  /** A thread's held session handle idle this long is closed; the next request reopens it from the store. */
  readonly idleSessionMs?: number;
  /** Thread session handles the handler holds at once. */
  readonly maxOpenSessions?: number;
  readonly maxInputTools?: number;
  readonly maxInputContexts?: number;
  readonly maxInputInterrupts?: number;
  readonly maxInputMediaParts?: number;
  readonly maxInputMediaBytes?: number;
  readonly maxInputToolBytes?: number;
  readonly maxInputContextBytes?: number;
  readonly maxStateBytes?: number;
  readonly maxPatchOperations?: number;
  readonly maxActivityBytes?: number;
  readonly maxReasoningBytes?: number;
  readonly maxRawEventBytes?: number;
  readonly maxJsonDepth?: number;
  readonly maxJsonProperties?: number;
  readonly maxJsonArrayItems?: number;
}

export interface ResolvedAgUiLimits {
  readonly maxEventBytes: number;
  readonly maxTextBytes: number;
  readonly maxErrorBytes: number;
  readonly maxRequestBytes: number;
  readonly maxInputMessages: number;
  readonly maxInputTextBytes: number;
  readonly maxInputTotalBytes: number;
  readonly maxCursorBytes: number;
  readonly maxReplayEvents: number;
  readonly maxStreamEvents: number;
  readonly maxStreamBytes: number;
  readonly maxQueuedEvents: number;
  readonly requestTimeoutMs: number;
  readonly idleSessionMs: number;
  readonly maxOpenSessions: number;
  readonly maxInputTools: number;
  readonly maxInputContexts: number;
  readonly maxInputInterrupts: number;
  readonly maxInputMediaParts: number;
  readonly maxInputMediaBytes: number;
  readonly maxInputToolBytes: number;
  readonly maxInputContextBytes: number;
  readonly maxStateBytes: number;
  readonly maxPatchOperations: number;
  readonly maxActivityBytes: number;
  readonly maxReasoningBytes: number;
  readonly maxRawEventBytes: number;
  readonly maxJsonDepth: number;
  readonly maxJsonProperties: number;
  readonly maxJsonArrayItems: number;
}

export const DEFAULT_AG_UI_LIMITS: ResolvedAgUiLimits = {
  maxEventBytes: DEFAULT_MAX_EVENT_BYTES,
  maxTextBytes: DEFAULT_MAX_TEXT_BYTES,
  maxErrorBytes: DEFAULT_MAX_ERROR_BYTES,
  maxRequestBytes: DEFAULT_MAX_REQUEST_BYTES,
  maxInputMessages: DEFAULT_MAX_INPUT_MESSAGES,
  maxInputTextBytes: DEFAULT_MAX_INPUT_TEXT_BYTES,
  maxInputTotalBytes: DEFAULT_MAX_INPUT_TOTAL_BYTES,
  maxCursorBytes: DEFAULT_MAX_CURSOR_BYTES,
  maxReplayEvents: DEFAULT_MAX_REPLAY_EVENTS,
  maxStreamEvents: DEFAULT_MAX_STREAM_EVENTS,
  maxStreamBytes: DEFAULT_MAX_STREAM_BYTES,
  maxQueuedEvents: DEFAULT_MAX_QUEUED_EVENTS,
  requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
  idleSessionMs: DEFAULT_IDLE_SESSION_MS,
  maxOpenSessions: DEFAULT_MAX_OPEN_SESSIONS,
  maxInputTools: DEFAULT_MAX_INPUT_TOOLS,
  maxInputContexts: DEFAULT_MAX_INPUT_CONTEXTS,
  maxInputInterrupts: DEFAULT_MAX_INPUT_INTERRUPTS,
  maxInputMediaParts: DEFAULT_MAX_INPUT_MEDIA_PARTS,
  maxInputMediaBytes: DEFAULT_MAX_INPUT_MEDIA_BYTES,
  maxInputToolBytes: DEFAULT_MAX_INPUT_TOOL_BYTES,
  maxInputContextBytes: DEFAULT_MAX_INPUT_CONTEXT_BYTES,
  maxStateBytes: DEFAULT_MAX_STATE_BYTES,
  maxPatchOperations: DEFAULT_MAX_PATCH_OPERATIONS,
  maxActivityBytes: DEFAULT_MAX_ACTIVITY_BYTES,
  maxReasoningBytes: DEFAULT_MAX_REASONING_BYTES,
  maxRawEventBytes: DEFAULT_MAX_RAW_EVENT_BYTES,
  maxJsonDepth: DEFAULT_MAX_JSON_DEPTH,
  maxJsonProperties: DEFAULT_MAX_JSON_PROPERTIES,
  maxJsonArrayItems: DEFAULT_MAX_JSON_ARRAY_ITEMS,
};

export function resolveAgUiLimits(options: AgUiLimitOptions = {}): ResolvedAgUiLimits {
  return Object.fromEntries(
    Object.entries(DEFAULT_AG_UI_LIMITS).map(([name, defaultValue]) => [
      name,
      validate(name as keyof ResolvedAgUiLimits, options[name as keyof AgUiLimitOptions] ?? defaultValue),
    ]),
  ) as unknown as ResolvedAgUiLimits;
}

/** A host-set AG-UI limit. The host's value is the cap (plan 239 Task 5); clients are bounded by it. */
function validate(name: keyof ResolvedAgUiLimits, value: number): number {
  const minimum =
    name.endsWith("Bytes") || name === "requestTimeoutMs" ? (name === "maxTextBytes" || name === "maxErrorBytes" ? 16 : 1_024) : 1;
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new AgUiError("ERR_PRISM_AG_UI_LIMIT", `${name} must be a safe integer of at least ${minimum}`);
  }
  return value;
}
