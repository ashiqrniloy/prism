/**
 * Edit tool: precise text replacement in an existing file via exact matching.
 *
 * Behavioral port of pi's core/tools/edit for @arnilo/prism-tools/coding, adapted to Prism's
 * `ToolDefinition` contract. Faithfully ports the access → read → stripBom → line-ending-normalize →
 * `applyEditsToNormalizedContent` (exact only, with duplicate/overlap/empty/no-change guards) →
 * write flow, serialized per-path via `withFileMutationQueue`. Also ports `prepareEditArguments`
 * (tolerates models that send `edits` as a JSON string or as legacy top-level `oldText`/`newText`).
 *
 * Unlike pi, a file with a NUL byte in its first 8 KiB or bytes that are not valid UTF-8 is refused
 * before matching (a decode/encode round trip would corrupt it), and the result is spliced into the
 * original text: matching runs on LF-normalised text, but only the matched spans change, so every
 * other line keeps its own ending (`spliceReplacementsIntoOriginal`).
 *
 * Drops pi's TUI (`renderCall`/`renderResult`, live preview cache, theme/syntax-highlight).
 *
 * Deviations from pi (documented):
 *  - Abort + every failure (missing/unreadable file, no-match, duplicate, overlap, empty oldText,
 *    no-change) return a Prism `error` result (pi throws/rejects). On no-match the file is untouched
 *    because `applyEditsToNormalizedContent` throws before `writeFile`.
 *  - pi's per-tool `details: { diff, patch, firstChangedLine }` (TUI-facing) is surfaced as
 *    `ToolResult.metadata` (host-readable, keeps model context small — the model only sees the short
 *    `Edited <path>: N block(s).` confirmation plus the changed lines).
 *  - The post-`writeFile` abort check is dropped (consistent with the write tool): if the write
 *    completed, the edit is real and is reported as success rather than a misleading "aborted".
 */
import { Buffer } from "node:buffer";
import { constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import type { JsonObject, ToolDefinition, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { type CodingToolRootsOptions, linksFor, resolveToolPath } from "../paths.js";
import { atomicWriteUtf8File } from "./atomic-write.js";
import { readFileBounded } from "./bounded-file.js";
import {
  applyEditsToNormalizedContent,
  computeEditPatch,
  normalizeToLF,
  renderChangedLinePreview,
  renderDiffString,
  renderUnifiedPatch,
  spliceReplacementsIntoOriginal,
  stripBom,
} from "./edit-diff.js";
import { CODING_LOCAL_EFFECT } from "./effects.js";
import type { ExecutionPolicy } from "./execution-policy.js";
import { enforceExecutionPolicy } from "./execution-policy.js";
import { mutate, withFileMutationQueue } from "./file-mutation-queue.js";
import type { CodingLifecycleEvent } from "./lifecycle-events.js";
import { DEFAULT_MAX_EDIT_FILE_BYTES, DEFAULT_MAX_EDIT_INPUT_BYTES, DEFAULT_MAX_EDITS, validateCodingLimit } from "./limits.js";
import {
  type FileStat,
  forceProperty,
  guardNote,
  hostFileStat,
  type ReadBeforeWriteOptions,
  recordWrite,
  refuseReadBeforeWrite,
  refuseStaleWrite,
} from "./read-path-set.js";
import { isBinaryBuffer } from "./repository/path.js";

export interface Edit {
  oldText: string;
  newText: string;
}

/** Display/result details mirrored from pi's `EditToolDetails`, surfaced via `ToolResult.metadata`. */
export interface EditToolDetails {
  /** Absolute path written (F7 projection + host navigation). */
  path: string;
  /** Display-oriented diff of the changes made. */
  diff: string;
  /** Standard unified patch of the changes made. */
  patch: string;
  /** Line number of the first change in the new file (for editor navigation). */
  firstChangedLine?: number;
}

/**
 * Pluggable operations for the edit tool. Override to delegate file editing to remote systems
 * (e.g. SSH) while keeping the tool's matching + per-path serialization behavior.
 */
export interface EditOperations {
  /** Read bounded file contents as a Buffer. */
  readFile: (absolutePath: string, options: { maxBytes: number; signal?: AbortSignal }) => Promise<Buffer>;
  /** Write content to a file. */
  writeFile: (absolutePath: string, content: string, options?: { signal?: AbortSignal }) => Promise<void>;
  /** Check the file is readable and writable (throw if not). */
  access: (absolutePath: string, options?: { signal?: AbortSignal }) => Promise<void>;
  /** Return target size (and modification time, for `staleWrites`) before the bounded read. */
  statFile: (absolutePath: string, options?: { signal?: AbortSignal }) => Promise<FileStat>;
}

export interface EditToolOptions extends ReadBeforeWriteOptions, CodingToolRootsOptions {
  /** Structured pre-execution policy checked before filesystem writes. */
  executionPolicy?: ExecutionPolicy;
  /** Custom operations backend (default: local filesystem). */
  operations?: EditOperations;
  /** Maximum target file bytes read for matching (default 8 MiB). */
  maxFileBytes?: number;
  /** Maximum aggregate UTF-8 bytes across old/new edit text (default 2 MiB). */
  maxInputBytes?: number;
  /** Maximum replacements per call (default 100). */
  maxEdits?: number;
  /** Optional consumer-gated lifecycle listener (file_changed / permission_denied). */
  onEvent?: (event: CodingLifecycleEvent) => void;
}

/** Throws on any invalid byte; keeps a leading BOM in the text so `stripBom` sees it. */
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const defaultEditOperations: EditOperations = {
  readFile: (path, options) => readFileBounded(path, options.maxBytes, options.signal),
  writeFile: (path, content, options) => atomicWriteUtf8File(path, content, { signal: options?.signal }),
  access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
  statFile: hostFileStat,
};

function errorResult(toolCallId: string, message: string): ToolResult {
  return {
    toolCallId,
    name: "edit",
    content: [{ type: "text", text: message }],
    error: { message },
  };
}

/** Port of pi's `prepareEditArguments`: tolerate model quirks (edits as JSON string; legacy fields). */
function prepareEditArguments(input: JsonObject): { path: string; edits: unknown } {
  let edits: unknown = input.edits;
  // Some models send edits as a JSON string instead of an array.
  if (typeof edits === "string") {
    try {
      const parsed = JSON.parse(edits) as unknown;
      if (Array.isArray(parsed)) edits = parsed;
    } catch {
      /* leave as-is; validation will reject */
    }
  }
  const path = typeof input.path === "string" ? input.path : "";
  // Legacy: top-level oldText/newText instead of edits[].
  if (typeof input.oldText === "string" && typeof input.newText === "string") {
    const arr = Array.isArray(edits) ? [...edits] : [];
    arr.push({ oldText: input.oldText, newText: input.newText });
    edits = arr;
  }
  return { path, edits };
}

function validateEdits(edits: unknown, maxEdits: number, maxInputBytes: number): Edit[] | string {
  if (!Array.isArray(edits) || edits.length === 0) {
    return "edits must contain at least one replacement.";
  }
  if (edits.length > maxEdits) return `edits contains ${edits.length} replacements, exceeds ${maxEdits} limit.`;
  const out: Edit[] = [];
  let inputBytes = 0;
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i] as { oldText?: unknown; newText?: unknown };
    if (typeof e?.oldText !== "string" || typeof e?.newText !== "string") {
      return `edits[${i}] must have string oldText and newText.`;
    }
    inputBytes += Buffer.byteLength(e.oldText, "utf-8") + Buffer.byteLength(e.newText, "utf-8");
    if (inputBytes > maxInputBytes) {
      return `edit input is ${inputBytes} bytes, exceeds ${maxInputBytes} byte limit.`;
    }
    out.push({ oldText: e.oldText, newText: e.newText });
  }
  return out;
}

export function createEditTool(cwd: string, options?: EditToolOptions): ToolDefinition {
  const ops = options?.operations ?? defaultEditOperations;
  const containment = { roots: options?.roots, links: linksFor(options?.operations) };
  const maxFileBytes = validateCodingLimit("maxFileBytes", options?.maxFileBytes ?? DEFAULT_MAX_EDIT_FILE_BYTES);
  const maxInputBytes = validateCodingLimit("maxInputBytes", options?.maxInputBytes ?? DEFAULT_MAX_EDIT_INPUT_BYTES);
  const maxEdits = validateCodingLimit("maxEdits", options?.maxEdits ?? DEFAULT_MAX_EDITS);

  return {
    name: "edit",
    kind: "edit",
    effect: CODING_LOCAL_EFFECT,
    effects: ["write"],
    description: `Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file exactly, including whitespace and newlines; copy it from \`read\` output without the line-number prefix. A miss fails with a Nearby hint and leaves the file unchanged. The result shows the changed lines with their new line numbers, so you can check the edit without another \`read\`. Duplicate or overlapping matches fail closed. If two changes affect the same block or nearby lines, merge them into one edit. Do not include large unchanged regions just to connect distant changes.${guardNote(options)}`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file to edit (relative or absolute)" },
        ...forceProperty(options),
        edits: {
          type: "array",
          description:
            "One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
          items: {
            type: "object",
            properties: {
              oldText: {
                type: "string",
                description:
                  "Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
              },
              newText: { type: "string", description: "Replacement text for this targeted edit." },
            },
            required: ["oldText", "newText"],
            additionalProperties: false,
          },
        },
      },
      required: ["path", "edits"],
      additionalProperties: false,
    } as JsonObject,
    // `prepareEditArguments` repairs a JSON-string `edits` and legacy `oldText`/`newText`; the schema would reject both.
    validateArguments: false,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const toolCallId = context.toolCallId;
      if (typeof args.edits === "string" && Buffer.byteLength(args.edits, "utf-8") > maxInputBytes) {
        return errorResult(toolCallId, `edit input exceeds ${maxInputBytes} byte limit.`);
      }

      const prepared = prepareEditArguments(args);
      const force = args.force === true;
      if (prepared.path.length === 0) {
        return errorResult(toolCallId, "path is required and must be a non-empty string.");
      }
      const editsOrError = validateEdits(prepared.edits, maxEdits, maxInputBytes);
      if (typeof editsOrError === "string") {
        return errorResult(toolCallId, editsOrError);
      }
      const edits = editsOrError;

      try {
        const resolved = await resolveToolPath("edit", prepared.path, cwd, containment);
        if (!resolved.ok) return errorResult(toolCallId, resolved.message);
        const absolutePath = resolved.path;

        const policyCheck = await enforceExecutionPolicy(
          options?.executionPolicy,
          {
            kind: "edit",
            operation: "edit",
            paths: [absolutePath],
            risk: "medium",
            metadata: { editCount: edits.length, sessionId: context.sessionId, runId: context.runId, signal: context.signal },
          },
          toolCallId,
          "edit",
          (denied) => options?.onEvent?.({ type: "permission_denied", ...denied }),
        );
        if (!policyCheck.allowed) return policyCheck.result;
        const allowedPath = policyCheck.action.paths?.[0] ?? absolutePath;

        const rbwRefusal = refuseReadBeforeWrite("edit", prepared.path, allowedPath, options, force, context.sessionId);
        if (rbwRefusal) return errorResult(toolCallId, rbwRefusal);

        // The queue is held for read, splice and write only; the diff is computed after release.
        const written = await withFileMutationQueue(
          allowedPath,
          async (): Promise<ToolResult | { baseContent: string; newContent: string }> => {
            if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");

            // Check the file is readable + writable.
            try {
              await ops.access(allowedPath, { signal: context.signal });
            } catch (error) {
              if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");
              const err = error as NodeJS.ErrnoException;
              const errorMessage = error instanceof Error && "code" in error ? `Error code: ${err.code}` : String(error);
              return errorResult(toolCallId, `Could not edit file: ${prepared.path}. ${errorMessage}.`);
            }

            if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");

            const current = await ops.statFile(allowedPath, { signal: context.signal });
            const { size } = current;
            const staleRefusal = refuseStaleWrite("edit", prepared.path, allowedPath, options, force, context.sessionId, current);
            if (staleRefusal) return errorResult(toolCallId, staleRefusal);
            if (size > maxFileBytes) {
              return errorResult(toolCallId, `Edit target is ${size} bytes, exceeds ${maxFileBytes} byte limit.`);
            }
            if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");
            const buffer = await ops.readFile(allowedPath, { maxBytes: maxFileBytes, signal: context.signal });
            if (buffer.length > maxFileBytes) {
              return errorResult(toolCallId, `Edit target is ${buffer.length} bytes, exceeds ${maxFileBytes} byte limit.`);
            }
            if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");

            // Refuse what a UTF-8 round trip would corrupt; nothing is written.
            if (isBinaryBuffer(buffer)) return errorResult(toolCallId, `edit refuses binary file ${prepared.path}`);
            let rawContent: string;
            try {
              rawContent = STRICT_UTF8.decode(buffer);
            } catch {
              return errorResult(toolCallId, `edit refuses ${prepared.path}: not valid UTF-8; use write to replace the whole file`);
            }
            // The model will not include an invisible BOM in oldText.
            const { bom, text: content } = stripBom(rawContent);
            const normalizedContent = normalizeToLF(content);

            // Apply exact matching. Throws on no-match / duplicate / overlap / empty / no-change.
            let applied: ReturnType<typeof applyEditsToNormalizedContent>;
            try {
              applied = applyEditsToNormalizedContent(normalizedContent, edits, prepared.path);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              return errorResult(toolCallId, message);
            }

            if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");

            // Only the matched spans change; every other byte (line endings, BOM) is the original.
            const finalContent = bom + spliceReplacementsIntoOriginal(content, applied.replacements);
            await mutate(context, { path: allowedPath, before: buffer, content: finalContent }, async () => {
              await ops.writeFile(allowedPath, finalContent, { signal: context.signal });
              await recordWrite(options, context, allowedPath, ops.statFile, current);
            });
            options?.onEvent?.({ type: "file_changed", path: allowedPath, op: "edit", toolCallId });
            return { baseContent: applied.baseContent, newContent: applied.newContent };
          },
        );
        if ("toolCallId" in written) return written;

        const { baseContent, newContent } = written;
        const editPatch = computeEditPatch(prepared.path, baseContent, newContent);
        const diffResult = renderDiffString(editPatch, baseContent, newContent);
        const preview = renderChangedLinePreview(editPatch, newContent);
        const moreNote = preview.more > 0 ? `\n(… ${preview.more} more changed lines)` : "";
        const confirmation = `Edited ${prepared.path}: ${edits.length} block(s).${preview.text ? `\n${preview.text}` : ""}${moreNote}`;
        return {
          toolCallId,
          name: "edit",
          content: [{ type: "text", text: confirmation }],
          metadata: {
            path: allowedPath,
            diff: diffResult.diff,
            patch: renderUnifiedPatch(editPatch),
            firstChangedLine: diffResult.firstChangedLine,
          } satisfies EditToolDetails,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return errorResult(toolCallId, message);
      }
    },
  };
}
