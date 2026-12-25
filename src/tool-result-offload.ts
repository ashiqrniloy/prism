import { randomBytes } from "node:crypto";
import type { JsonValue, OwnershipScope, SessionEntry, SessionStore, ToolCallContent, ToolResult } from "./contracts.js";
import { raceRunAbort } from "./provider-kit/abort-race.js";
import type { SecretRedactor } from "./redaction.js";
import { capToolResult, isResultRef } from "./tool-result-cap.js";
import { isRecord } from "./util/records.js";
import { utf8ByteLength } from "./util/text.js";

/** Why a result could not be kept; the only text of `tool.result_offload_failed`, so no content can leak there. */
type OffloadFailure = "result_too_large" | "not_serializable" | "store_failed";

/** One run's access to the results its session store keeps. */
export interface ToolResultOffload {
  /**
   * Stores the full redacted result and answers its ref. It never throws: a failure is reported as an event and
   * answers `undefined`, because the tool already ran. Absent when nobody in this run could read a ref back.
   */
  put?(result: ToolResult, call: ToolCallContent): Promise<string | undefined>;
  /** A stored result of this session, redacted again for this run; `undefined` for any other ref. */
  read(ref: string): Promise<ToolResult | undefined>;
  /** The stored result as the answer to `call`, bounded by the run's cap and naming the same ref. */
  replay(ref: string, call: ToolCallContent): Promise<ToolResult | undefined>;
}

export interface ToolResultOffloadInput {
  readonly store: SessionStore;
  readonly sessionId: string;
  /** The session's own scope. A run's narrower one could refuse the session its own results. */
  readonly ownership: OwnershipScope | undefined;
  readonly redactor: SecretRedactor | undefined;
  readonly maxResultBytes: number | null;
  /** `ceilings.storedToolResultBytes`. */
  readonly maxStoredBytes: number;
  /** False for a run whose vendor sees only its own tools: a ref would name a tool the vendor does not have. */
  readonly readable: boolean;
  /** Ends the wait for a store that does not answer after an abort; the result is then only cut. */
  readonly signal: AbortSignal;
  readonly emit: (data: JsonValue) => void;
}

/** `undefined` when the store does not have the `toolResults` capability. */
export function createToolResultOffload(input: ToolResultOffloadInput): ToolResultOffload | undefined {
  const { store, sessionId, ownership, redactor, maxResultBytes, maxStoredBytes, readable } = input;
  if (typeof store.putToolResult !== "function" || typeof store.readToolResult !== "function") return undefined;

  const read = async (ref: string): Promise<ToolResult | undefined> => {
    if (!isResultRef(ref)) return undefined;
    const body = await store.readToolResult?.({ ref, sessionId, ownership });
    const result: unknown = body === undefined ? undefined : JSON.parse(body);
    if (!isRecord(result)) return undefined;
    return (redactor?.redact(result) ?? result) as unknown as ToolResult;
  };

  const put = async (result: ToolResult, call: ToolCallContent): Promise<string | undefined> => {
    const failed = (code: OffloadFailure): undefined => {
      input.emit({ toolCallId: call.id, name: call.name, code });
      return undefined;
    };
    let body: string;
    try {
      body = JSON.stringify(result);
    } catch {
      return failed("not_serializable");
    }
    if (utf8ByteLength(body) > maxStoredBytes) return failed("result_too_large");
    const ref = `prism-result:${randomBytes(16).toString("hex")}`;
    try {
      await raceRunAbort(store.putToolResult?.({ ref, sessionId, toolCallId: call.id, body, ownership }), input.signal);
    } catch {
      return failed("store_failed");
    }
    return ref;
  };

  return {
    ...(readable ? { put } : {}),
    read,
    replay: async (ref, call) => {
      const stored = await read(ref);
      if (!stored) return undefined;
      const result = { ...stored, toolCallId: call.id, name: call.name };
      return capToolResult(result, { maxBytes: maxResultBytes, ...(readable ? { ref } : {}) });
    },
  };
}

/** The refs of stored results that the messages of `entries` name, each with its tool call id. */
export function storedResultRefs(entries: Iterable<SessionEntry>): ReadonlyMap<string, string> {
  const refs = new Map<string, string>();
  for (const entry of entries) {
    const message = entry.kind === "message" ? entry.message : undefined;
    const ref = message?.role === "tool" ? message.metadata?.resultRef : undefined;
    const block = message?.content.find((part) => part.type === "tool_result");
    if (isResultRef(ref) && block?.type === "tool_result") refs.set(ref, block.toolCallId);
  }
  return refs;
}

/**
 * Copies stored results to another session under the same refs, so the marker text in copied messages stays valid.
 * The target session's entries must exist. A result the source no longer has is skipped.
 */
export async function copyStoredResults(input: {
  readonly from: SessionStore;
  readonly to: SessionStore;
  readonly fromSessionId: string;
  readonly toSessionId: string;
  readonly refs: ReadonlyMap<string, string>;
  readonly ownership: OwnershipScope | undefined;
}): Promise<void> {
  const { from, to, ownership } = input;
  if (typeof from.readToolResult !== "function" || typeof to.putToolResult !== "function") return;
  for (const [ref, toolCallId] of input.refs) {
    const body = await from.readToolResult({ ref, sessionId: input.fromSessionId, ownership });
    if (body !== undefined) await to.putToolResult({ ref, sessionId: input.toSessionId, toolCallId, body, ownership });
  }
}
