/**
 * The untrusted tool result every web tool returns (internal, not re-exported from the package entry).
 */
import { type ContentBlock, type ToolExecutionContext, type ToolResult, UNTRUSTED_EXTERNAL_TRUST } from "@arnilo/prism";
import type { WebEgressEntry } from "./types.js";

export function untrustedResult(
  context: ToolExecutionContext,
  name: string,
  value: unknown,
  content?: readonly ContentBlock[],
  webEgress: readonly WebEgressEntry[] = [],
): ToolResult {
  // No banner here: the kernel wraps untrusted results (UNTRUSTED_EXTERNAL_TRUST) in its envelope.
  return {
    toolCallId: context.toolCallId,
    name,
    value,
    ...(content === undefined ? {} : { content }),
    metadata: { trust: UNTRUSTED_EXTERNAL_TRUST, source: sourceUrl(value), ...(webEgress.length === 0 ? {} : { webEgress }) },
  };
}
function sourceUrl(value: unknown): string | undefined {
  const url = typeof value === "object" && value !== null ? (value as { url?: unknown }).url : undefined;
  return typeof url === "string" ? url : undefined;
}
