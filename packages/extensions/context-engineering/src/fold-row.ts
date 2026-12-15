import type { JsonValue, Message, ToolResultContent } from "@arnilo/prism";
import { estimateTextBytes, estimateTextTokens, UNTRUSTED_EXTERNAL_TRUST } from "@arnilo/prism";

export const DEFAULT_SUMMARY_CONCURRENCY = 4;

interface FoldRow {
  readonly text: string;
  readonly bytes: number;
  readonly tokens: number;
  stub?: string;
}

export type FoldRowCache = Map<string, FoldRow>;

export function readFoldBodies(entries: readonly JsonValue[]): Map<string, string> {
  const bodies = new Map<string, string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as { readonly id?: unknown; readonly body?: unknown; readonly failed?: unknown };
    if (typeof record.id !== "string") continue;
    if (record.failed === true) bodies.set(record.id, "");
    else if (typeof record.body === "string") bodies.set(record.id, record.body);
  }
  return bodies;
}

export function eligibleFoldRow(message: Message, block: ToolResultContent, options: { minBytes: number; rowCache?: FoldRowCache }) {
  // Even a JSON escape takes at most six bytes per UTF-16 unit, plus the surrounding quotes.
  if (message.content.length === 1 && !block.error && typeof block.result === "string" && 6 * block.result.length + 2 < options.minBytes)
    return undefined;
  const row = foldRow(message, block, options.rowCache);
  return row.bytes >= options.minBytes ? row : undefined;
}

export function foldRow(message: Message, block: ToolResultContent, cache?: FoldRowCache): FoldRow {
  const cached = cache?.get(block.toolCallId);
  if (cached) return cached;
  const text = toolResultFoldText(block.result, block.error, message.content, message.metadata);
  const row = { text, bytes: estimateTextBytes(text), tokens: estimateTextTokens(text) };
  cache?.set(block.toolCallId, row);
  return row;
}

/** Text the fold summarizes for one tool result: the payload JSON, then any text blocks.
 *  Shared with the attention compiler so both hash/summarize the same bytes. An untrusted result
 *  (`metadata.trust`) folds its wrapped payload even when it errored, so the fold never reads the
 *  raw error ahead of the envelope. */
export function toolResultFoldText(
  result: unknown,
  error: unknown,
  extra?: readonly { readonly type: string }[],
  metadata?: Readonly<Record<string, unknown>>,
): string {
  const untrusted = metadata?.trust === UNTRUSTED_EXTERNAL_TRUST && result !== undefined;
  const parts = [JSON.stringify(untrusted ? result : (error ?? result ?? null))];
  for (const block of extra ?? []) {
    if (block.type === "text" && "text" in block && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}
