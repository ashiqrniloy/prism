import { randomBytes } from "node:crypto";
import { AgentConfigError } from "./contracts-core/agent.js";

export const MAX_TRACE_ID_CHARS = 128;
const PRINTABLE_ASCII = /^[\x20-\x7E]{1,128}$/;
const W3C_TRACE_ID = /^[0-9a-f]{32}$/;
const ZERO_TRACE_ID = "00000000000000000000000000000000";

/** A host-supplied run trace id is bounded printable ASCII; a secret it is not, but it is still untrusted text. */
export function isValidTraceId(value: unknown): value is string {
  return typeof value === "string" && PRINTABLE_ASCII.test(value);
}

/** W3C Trace Context: 32 lowercase hex characters, not all zeros. */
export function isW3cTraceId(value: string | undefined): value is string {
  return value !== undefined && W3C_TRACE_ID.test(value) && value !== ZERO_TRACE_ID;
}

export function assertTraceId(value: unknown, label = "RunOptions.traceId"): asserts value is string | undefined {
  if (value === undefined) return;
  if (!isValidTraceId(value)) {
    throw new AgentConfigError("invalid_trace_id", `${label} must be 1-${MAX_TRACE_ID_CHARS} printable ASCII characters`);
  }
}

/** Kernel-generated run trace ids are W3C-valid (32 random lowercase hex characters). */
export function createTraceId(): string {
  for (;;) {
    const id = randomBytes(16).toString("hex");
    if (id !== ZERO_TRACE_ID) return id;
  }
}
