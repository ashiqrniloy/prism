import type { ContentBlock, ErrorInfo } from "@arnilo/prism";
import { clipUtf8 } from "@arnilo/prism/util";
import { validateMcpLimit } from "./limits.js";
import { McpBridgeError } from "./types.js";

type McpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource";
      readonly resource: {
        readonly uri: string;
        readonly text?: string;
        readonly blob?: string;
        readonly mimeType?: string;
      };
    }
  | {
      readonly type: "resource_link";
      readonly uri: string;
      readonly name: string;
      readonly description?: string;
      readonly mimeType?: string;
      readonly size?: number;
    };

export interface MapMcpContentOptions {
  readonly maxResultBytes: number;
}

export interface MapMcpContentResult {
  readonly content: readonly ContentBlock[];
  readonly truncated: boolean;
  readonly bytesUsed: number;
}

export function estimateUtf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function mapMcpContentToBlocks(content: readonly McpContentBlock[] | undefined, options: MapMcpContentOptions): MapMcpContentResult {
  const maxResultBytes = validateMcpLimit("maxResultBytes", options.maxResultBytes);
  if (!content?.length) {
    return { content: [], truncated: false, bytesUsed: 0 };
  }

  const blocks: ContentBlock[] = [];
  let bytesUsed = 0;
  let truncated = false;

  for (const block of content) {
    if (bytesUsed >= maxResultBytes) {
      truncated = true;
      break;
    }

    const remaining = maxResultBytes - bytesUsed;

    switch (block.type) {
      case "text": {
        const text = clipUtf8(block.text, remaining);
        if (!text) {
          truncated = true;
          break;
        }
        const size = estimateUtf8Bytes(text);
        bytesUsed += size;
        blocks.push({ type: "text", text });
        if (text.length < block.text.length) truncated = true;
        break;
      }
      case "image": {
        const dataBytes = estimateBase64DecodedBytes(block.data);
        if (dataBytes > remaining) {
          truncated = true;
          break;
        }
        bytesUsed += dataBytes;
        blocks.push({
          type: "image",
          mimeType: block.mimeType,
          data: block.data,
        });
        break;
      }
      case "audio": {
        const summary = `[audio content ${block.mimeType}, ${estimateBase64DecodedBytes(block.data)} bytes]`;
        const text = clipUtf8(summary, remaining);
        if (!text) {
          truncated = true;
          break;
        }
        bytesUsed += estimateUtf8Bytes(text);
        blocks.push({ type: "text", text });
        break;
      }
      case "resource": {
        const resource = block.resource;
        const body = resource.text ?? (resource.blob ? `[blob ${resource.mimeType ?? "application/octet-stream"}]` : "");
        const text = clipUtf8(`Resource ${resource.uri}${resource.mimeType ? ` (${resource.mimeType})` : ""}: ${body}`, remaining);
        if (!text) {
          truncated = true;
          break;
        }
        bytesUsed += estimateUtf8Bytes(text);
        blocks.push({ type: "text", text });
        break;
      }
      case "resource_link": {
        const parts = [
          `Resource link ${block.name}: ${block.uri}`,
          block.description,
          block.mimeType ? `mime=${block.mimeType}` : undefined,
          block.size !== undefined ? `size=${block.size}` : undefined,
        ].filter(Boolean);
        const text = clipUtf8(parts.join(" — "), remaining);
        if (!text) {
          truncated = true;
          break;
        }
        bytesUsed += estimateUtf8Bytes(text);
        blocks.push({ type: "text", text });
        break;
      }
      default:
        break;
    }
  }

  return { content: blocks, truncated, bytesUsed };
}

export function summarizeMcpContent(content: readonly McpContentBlock[] | undefined, maxBytes = 8 * 1024): string {
  const limit = validateMcpLimit("maxErrorBytes", maxBytes);
  if (!content?.length) return clipUtf8("MCP tool returned no content", limit);
  let summary = "";
  for (const block of content) {
    const part =
      block.type === "text" ? block.text : block.type === "resource" ? (block.resource.text ?? block.resource.uri) : `[${block.type}]`;
    const separator = summary ? "\n" : "";
    const remaining = limit - estimateUtf8Bytes(summary) - estimateUtf8Bytes(separator);
    if (remaining <= 0) break;
    const next = clipUtf8(part, remaining);
    summary += separator + next;
    if (next.length < part.length || estimateUtf8Bytes(summary) >= limit) break;
  }
  return summary.trim() || clipUtf8("MCP tool returned empty content", limit);
}

export function boundedMcpErrorMessage(error: unknown, maxBytes: number): string {
  const limit = validateMcpLimit("maxErrorBytes", maxBytes);
  const fallback = clipUtf8("MCP tool call failed", limit);
  const message = error instanceof Error ? error.message : fallback;
  return clipUtf8(message, limit) || fallback;
}

export function mcpCallError(message: string, code = "ERR_PRISM_MCP_TOOL"): ErrorInfo {
  return { name: "McpToolError", message, code };
}

function estimateBase64DecodedBytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

export function assertMcpContentWithinLimit(content: readonly McpContentBlock[] | undefined, maxResultBytes: number): void {
  const mapped = mapMcpContentToBlocks(content, { maxResultBytes });
  if (mapped.truncated) {
    throw new McpBridgeError(`MCP tool result exceeds maxResultBytes (${maxResultBytes}); received at least ${mapped.bytesUsed} bytes`);
  }
}
