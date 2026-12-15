import { DriverError, type JsonlItem } from "@arnilo/prism/driver-kit";
import type { AgentAdapter, Decoded, OutboundFrame, ProcessDriverConfig } from "../adapter.js";

export type TransportItem =
  | JsonlItem
  | { readonly kind: "decoded"; readonly value: Decoded; readonly raw: import("@arnilo/prism").JsonValue };

export interface Transport {
  open?(frame: OutboundFrame): Promise<readonly TransportItem[] | undefined>;
  send(frame: OutboundFrame): Promise<void>;
  readonly frames: AsyncIterable<TransportItem>;
  close(): Promise<void>;
}

/** Default and host bounds for `ProcessDriverConfig.maxLineBytes` and `maxBufferedFrameBytes`. */
export const DEFAULT_MAX_LINE_BYTES = 1_048_576;
export const DEFAULT_RPC_MAX_LINE_BYTES = 8 * 1_048_576;
export const MAX_LINE_BYTES_CEILING = 64 * 1_048_576;
export const DEFAULT_MAX_BUFFERED_FRAME_BYTES = 8 * 1_048_576;

const SAFE_PUBLIC_JSON_RPC_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "initialized",
  "activity",
  "notice",
  "session",
  "approval.request",
  "turn.start",
  "turn.steer",
  "turn.interrupt",
  "turn.completed",
  "thread.start",
  "thread.resume",
  "thread.fork",
  "turn/start",
  "turn/steer",
  "turn/interrupt",
  "turn/completed",
  "turn/started",
  "turn/plan/updated",
  "turn/diff/updated",
  "thread/start",
  "thread/resume",
  "thread/fork",
  "thread/read",
  "thread/started",
  "thread/compacted",
  "thread/tokenUsage/updated",
  "thread/status/changed",
  "item/started",
  "item/completed",
  "item/agentMessage/delta",
  "item/reasoning/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "item/commandExecution/outputDelta",
  "item/commandExecution/terminalInteraction",
  "item/fileChange",
  "item/fileChange/outputDelta",
  "item/toolCall/progress",
  "item/mcpToolCall/progress",
  "item/plan/delta",
  "item/subagent",
  "item/raw",
  "item/approval",
  "item/tool/call",
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "user/input",
  "notifications/message",
  "notifications/progress",
  "notifications/resources/updated",
  "notifications/resources/list_changed",
  "notifications/tools/list_changed",
  "notifications/prompts/list_changed",
  "notifications/cancelled",
  "session/update",
  "session/prompt",
  "session/cancel",
  "session/request_permission",
  "$/progress",
  "$/cancelRequest",
  "$/logMessage",
]);

export function defaultMaxLineBytes(transport: AgentAdapter["transport"]): number {
  return transport === "json-rpc" ? DEFAULT_RPC_MAX_LINE_BYTES : DEFAULT_MAX_LINE_BYTES;
}

export function resolveLineLimits(
  transport: AgentAdapter["transport"],
  config: Pick<ProcessDriverConfig, "maxLineBytes" | "maxBufferedFrameBytes">,
): { readonly maxLineBytes: number; readonly maxBufferedFrameBytes: number } {
  return {
    maxLineBytes: config.maxLineBytes ?? defaultMaxLineBytes(transport),
    maxBufferedFrameBytes: config.maxBufferedFrameBytes ?? DEFAULT_MAX_BUFFERED_FRAME_BYTES,
  };
}

export function assertLineLimits(
  transport: AgentAdapter["transport"],
  config: Pick<ProcessDriverConfig, "maxLineBytes" | "maxBufferedFrameBytes">,
): { readonly maxLineBytes: number; readonly maxBufferedFrameBytes: number } {
  const limits = resolveLineLimits(transport, config);
  if (limits.maxBufferedFrameBytes < limits.maxLineBytes) {
    throw new DriverError("driver_definition_invalid", "maxBufferedFrameBytes must be at least maxLineBytes");
  }
  return limits;
}

export function recognizedJsonRpcMethods(adapter: Pick<AgentAdapter, "requests" | "abort">): ReadonlySet<string> {
  const methods = new Set(SAFE_PUBLIC_JSON_RPC_METHODS);
  for (const name of Object.keys(adapter.requests ?? {})) methods.add(name);
  for (const step of adapter.abort ?? []) if ("rpc" in step) methods.add(step.rpc);
  return methods;
}

/** Reads a top-level string `"method"` property from a bounded JSON prefix without descending into nested objects/arrays. */
function extractTopLevelJsonRpcMethod(prefix: string): string | undefined {
  let i = 0;
  const len = prefix.length;
  const skipWs = () => {
    while (i < len && (prefix[i] === " " || prefix[i] === "\t" || prefix[i] === "\r")) i++;
  };
  const readPlainString = (): string | undefined => {
    if (prefix[i] !== '"') return undefined;
    i++;
    const start = i;
    while (i < len) {
      const ch = prefix.charCodeAt(i);
      if (ch === 34) {
        const value = prefix.slice(start, i);
        i++;
        return value;
      }
      if (ch === 92 || ch < 32) return undefined;
      i++;
    }
    return undefined;
  };
  const skipScalar = (): boolean => {
    const ch = prefix[i];
    if (ch === undefined || ch === "{" || ch === "[") return false;
    if (ch === '"') return readPlainString() !== undefined;
    const match = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(prefix.slice(i));
    if (!match) return false;
    i += match[0].length;
    return true;
  };
  skipWs();
  if (prefix[i] !== "{") return undefined;
  i++;
  while (i < len) {
    skipWs();
    const key = readPlainString();
    if (key === undefined) return undefined;
    skipWs();
    if (prefix[i] !== ":") return undefined;
    i++;
    skipWs();
    if (key === "method") return readPlainString();
    if (!skipScalar()) return undefined;
    skipWs();
    if (prefix[i] !== ",") return undefined;
    i++;
  }
  return undefined;
}

export function formatOversizeLineError(
  transport: AgentAdapter["transport"],
  maxLineBytes: number,
  prefix: string,
  safeMethods?: ReadonlySet<string>,
  redact?: (text: string) => string,
): string {
  if (transport === "json-rpc" && safeMethods) {
    const method = extractTopLevelJsonRpcMethod(prefix);
    if (method !== undefined && safeMethods.has(method) && (!redact || redact(method) === method)) {
      return `a json-rpc line (method ${method}) exceeded ${maxLineBytes} bytes (raise maxLineBytes)`;
    }
  }
  return `a ${transport} line exceeded ${maxLineBytes} bytes (raise maxLineBytes)`;
}
