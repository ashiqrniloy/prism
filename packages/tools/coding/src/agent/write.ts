/**
 * Write tool: create or overwrite a file on the host filesystem.
 *
 * Behavioral port of pi's core/tools/write for @arnilo/prism-tools/coding, adapted to Prism's
 * `ToolDefinition` contract. Faithfully ports the create-parent-dirs → write → serialize-per-path
 * flow. Drops pi's TUI (`renderCall`/`renderResult`, the incremental syntax-highlight cache, key hints).
 *
 * Deviations from pi (documented):
 *  - **Confirmation message carries the absolute path + real byte count + line count** (pi returns the
 *    caller-supplied path and `content.length`, which is a UTF-16 *code-unit* count mislabeled "bytes").
 *    The plan's acceptance criteria call for absolute path + byte/line counts; this is strictly more
 *    informative and the byte count is now UTF-8-correct.
 *  - Abort + all fs failures return a Prism `error` result (pi throws/rejects). Abort is checked before
 *    each filesystem operation (mkdir, writeFile); if the write completes it is reported as success
 *    (pi would throw "Operation aborted" even after a successful write — misleading, so dropped).
 */
import { Buffer } from "node:buffer";
import { mkdir as fsMkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { JsonObject, ToolDefinition, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { type CodingToolRootsOptions, linksFor, resolveToolPath } from "../paths.js";
import { atomicWriteUtf8File } from "./atomic-write.js";
import { CODING_LOCAL_EFFECT } from "./effects.js";
import type { ExecutionPolicy } from "./execution-policy.js";
import { enforceExecutionPolicy } from "./execution-policy.js";
import { withFileMutationQueue } from "./file-mutation-queue.js";
import type { CodingLifecycleEvent } from "./lifecycle-events.js";
import { DEFAULT_MAX_WRITE_BYTES, validateCodingLimit } from "./limits.js";
import { type ReadBeforeWriteOptions, refuseReadBeforeWrite } from "./read-path-set.js";

/**
 * Pluggable operations for the write tool. Override to delegate file writing to remote systems
 * (e.g. SSH) while keeping the tool's directory-creation + per-path serialization behavior.
 */
export interface WriteOperations {
  /** Write content to a file (creating or overwriting). */
  writeFile: (absolutePath: string, content: string, options?: { maxBytes: number; signal?: AbortSignal }) => Promise<void>;
  /** Create a directory recursively. */
  mkdir: (dir: string, options?: { signal?: AbortSignal }) => Promise<void>;
}

export interface WriteToolOptions extends ReadBeforeWriteOptions, CodingToolRootsOptions {
  /** Structured pre-execution policy checked before filesystem writes. */
  executionPolicy?: ExecutionPolicy;
  /** Custom operations backend (default: local filesystem). */
  operations?: WriteOperations;
  /** Maximum UTF-8 input bytes accepted before any filesystem mutation (default 8 MiB). */
  maxInputBytes?: number;
  /** Optional consumer-gated lifecycle listener (file_changed / permission_denied). */
  onEvent?: (event: CodingLifecycleEvent) => void;
}

const defaultWriteOperations: WriteOperations = {
  writeFile: (path, content, options) => atomicWriteUtf8File(path, content, { signal: options?.signal }),
  mkdir: (dir) => fsMkdir(dir, { recursive: true }).then(() => {}),
};

function errorResult(toolCallId: string, message: string): ToolResult {
  return {
    toolCallId,
    name: "write",
    content: [{ type: "text", text: message }],
    error: { message },
  };
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  return content.split("\n").length;
}

export function createWriteTool(cwd: string, options?: WriteToolOptions): ToolDefinition {
  const containment = { roots: options?.roots, links: linksFor(options?.operations) };
  const ops = options?.operations ?? defaultWriteOperations;
  const maxInputBytes = validateCodingLimit("maxInputBytes", options?.maxInputBytes ?? DEFAULT_MAX_WRITE_BYTES);
  const guard = options?.requireReadBeforeWrite === true;

  return {
    name: "write",
    kind: "edit",
    effect: CODING_LOCAL_EFFECT,
    effects: ["write"],
    description: `Create or overwrite a file (full replace). Creates parent directories. Prefer edit for targeted changes.${guard ? " Read the path first or pass force=true to override the host's read-before-write guard." : ""}`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file to write (relative or absolute)" },
        content: { type: "string", description: "Content to write to the file" },
        ...(guard
          ? {
              force: {
                type: "boolean",
                description: "Bypass the read-before-write guard for this call.",
              },
            }
          : {}),
      },
      required: ["path", "content"],
      additionalProperties: false,
    } as JsonObject,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const toolCallId = context.toolCallId;

      const path = typeof args.path === "string" ? args.path : "";
      const content = typeof args.content === "string" ? args.content : undefined;
      const force = args.force === true;

      if (path.length === 0) {
        return errorResult(toolCallId, "path is required and must be a non-empty string.");
      }
      if (content === undefined) {
        return errorResult(toolCallId, "content is required and must be a string.");
      }
      const bytes = Buffer.byteLength(content, "utf-8");
      if (bytes > maxInputBytes) {
        return errorResult(toolCallId, `Write input is ${bytes} bytes, exceeds ${maxInputBytes} byte limit.`);
      }

      try {
        const resolved = await resolveToolPath("write", path, cwd, containment);
        if (!resolved.ok) return errorResult(toolCallId, resolved.message);
        const absolutePath = resolved.path;

        const policyCheck = await enforceExecutionPolicy(
          options?.executionPolicy,
          {
            kind: "write",
            operation: "write",
            paths: [absolutePath],
            risk: "medium",
            metadata: { bytes, sessionId: context.sessionId, runId: context.runId, signal: context.signal },
          },
          toolCallId,
          "write",
          (denied) => options?.onEvent?.({ type: "permission_denied", ...denied }),
        );
        if (!policyCheck.allowed) return policyCheck.result;
        const allowedPath = policyCheck.action.paths?.[0] ?? absolutePath;

        const rbwRefusal = refuseReadBeforeWrite("write", path, allowedPath, options, force, context.sessionId);
        if (rbwRefusal) return errorResult(toolCallId, rbwRefusal);

        const dir = dirname(allowedPath);

        return await withFileMutationQueue(allowedPath, async () => {
          // Check abort before each fs op — do not start a new operation once aborted. We intentionally
          // do NOT throw from an abort listener: that could release the mutation queue mid-operation.
          if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");
          await ops.mkdir(dir, { signal: context.signal });
          if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");
          await ops.writeFile(allowedPath, content, { maxBytes: maxInputBytes, signal: context.signal });
          options?.onEvent?.({ type: "file_changed", path: allowedPath, op: "write", toolCallId });

          const lines = countLines(content);
          return {
            toolCallId,
            name: "write",
            content: [
              {
                type: "text",
                text: `Successfully wrote ${bytes} bytes (${lines} lines) to ${allowedPath}`,
              },
            ],
            metadata: { bytes, lines, path: allowedPath },
          };
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return errorResult(toolCallId, message);
      }
    },
  };
}
