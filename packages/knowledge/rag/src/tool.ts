/**
 * The `rag_search` tool (plan 158 Task 3): one model-driven retrieval call over the configured
 * sources. Read-only, so it declares `effects: ["read"]`; the retrieved text carries the same
 * `untrusted` / `inert` / `injectionCapable` trust metadata the retrieval seam stamps.
 *
 * Registered without a `when`, so it is always visible: the cost is one embedding call per call,
 * never per turn — a turn that does not call it makes no retrieval and no embedding request.
 */
import type { JsonObject, ToolDefinition, ToolExecutionContext, ToolResult } from "@arnilo/prism";

import type { RagContextResult } from "./types.js";

/** Fail-closed refusal returned by `RagSearchToolOptions.retrieve` when scope or ACL denies retrieval. */
export interface RagSearchDenied {
  readonly denied: true;
  readonly reason: "no_scope" | "access_denied";
  readonly message: string;
}

/**
 * One retrieval as the tool reports it. `index` is set only when sources are indexed in the background: `"indexing"`
 * means a re-index was running, so a new or changed document may be missing; `"ready"` means none was.
 */
export interface RagSearchResult extends RagContextResult {
  readonly index?: "ready" | "indexing";
}

export interface RagSearchToolOptions {
  readonly name?: string;
  /** Called with the query, call signal, and tool execution context; waits for the index and performs one retrieval. */
  readonly retrieve: (query: string, signal?: AbortSignal, context?: ToolExecutionContext) => Promise<RagSearchResult | RagSearchDenied>;
}

export function createRagSearchTool(options: RagSearchToolOptions): ToolDefinition {
  const name = options.name ?? "rag_search";
  return {
    name,
    description: "Search the indexed knowledge sources and return the matching passages with citations.",
    effects: ["read"],
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural-language search query." },
      },
      required: ["query"],
    } as JsonObject,
    async execute(args, context): Promise<ToolResult> {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) {
        return {
          toolCallId: context.toolCallId,
          name,
          value: { query: "", text: "", citations: [], truncated: false, reason: "empty_query" },
          content: [{ type: "text", text: "Provide a non-empty query." }],
        };
      }
      const result = await options.retrieve(query, context.signal, context);
      if ("denied" in result) {
        return {
          toolCallId: context.toolCallId,
          name,
          value: { query, text: "", citations: [], hits: [], truncated: false, reason: result.reason },
          content: [{ type: "text", text: result.message }],
        };
      }
      return {
        toolCallId: context.toolCallId,
        name,
        value: {
          query: result.query,
          text: result.text,
          trust: result.trust,
          truncated: result.truncated,
          ...(result.index === undefined ? {} : { index: result.index }),
          citations: result.citations,
          hits: result.hits.map((hit) => ({
            citationId: hit.citationId,
            sourceId: hit.sourceId,
            chunkId: hit.id,
            score: hit.score,
            text: hit.text,
          })),
        },
        content: [{ type: "text", text: result.text || "No indexed passage matched the query." }],
      };
    },
  };
}
