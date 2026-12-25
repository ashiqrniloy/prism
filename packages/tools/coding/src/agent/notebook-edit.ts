/**
 * Notebook tool: replace, insert or delete one cell of an nbformat 4 `.ipynb` file. Never runs a cell.
 *
 * Only the addressed cell's text range changes. Re-serialising the whole document would rewrite
 * numbers (`1.0`, large integers) and unicode escapes in cells the call did not name, so the
 * document is parsed to validate it and scanned for the ranges to splice. The new text follows the
 * file's own indentation, line ending and separators; the BOM and trailing newline are never touched.
 */
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import type { JsonObject, ToolDefinition, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { linksFor, resolveToolPath } from "../paths.js";
import { atomicWriteUtf8File } from "./atomic-write.js";
import { readFileBounded } from "./bounded-file.js";
import type { EditOperations, EditToolOptions } from "./edit.js";
import { stripBom } from "./edit-diff.js";
import { CODING_LOCAL_EFFECT } from "./effects.js";
import { enforceExecutionPolicy } from "./execution-policy.js";
import { mutate, withFileMutationQueue } from "./file-mutation-queue.js";
import { DEFAULT_MAX_EDIT_FILE_BYTES, DEFAULT_MAX_EDIT_INPUT_BYTES, validateCodingLimit } from "./limits.js";
import { forceProperty, guardNote, hostFileStat, recordWrite, refuseReadBeforeWrite, refuseStaleWrite } from "./read-path-set.js";
import { isBinaryBuffer } from "./repository/path.js";

/** The `edit` tool's options, less its replacement count. */
export type NotebookEditToolOptions = Omit<EditToolOptions, "maxEdits">;

export type NotebookOperation = "replace" | "insert" | "delete";

export interface NotebookEditToolDetails {
  /** Absolute path written. */
  path: string;
  operation: NotebookOperation;
  /** 0-based index of the replaced, new or deleted cell. */
  index: number;
  /** The cell's id; absent when the notebook has none. */
  cellId?: string;
}

interface NotebookEditInput {
  readonly operation: NotebookOperation;
  readonly cellId?: string;
  readonly index?: number;
  readonly cellType?: "code" | "markdown";
  readonly source: string;
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const defaultOperations: EditOperations = {
  readFile: (path, options) => readFileBounded(path, options.maxBytes, options.signal),
  writeFile: (path, content, options) => atomicWriteUtf8File(path, content, { signal: options?.signal }),
  access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
  statFile: hostFileStat,
};

function errorResult(toolCallId: string, message: string): ToolResult {
  return { toolCallId, name: "notebook_edit", content: [{ type: "text", text: message }], error: { message } };
}

// --- a range scanner over text JSON.parse already accepted ---

interface Range {
  readonly start: number;
  readonly end: number;
}
interface MemberRange {
  readonly key: Range;
  readonly value: Range;
}
/** One object member as raw JSON text. */
interface Member {
  readonly name: string;
  readonly key: string;
  readonly value: string;
}

function skipSpace(text: string, at: number): number {
  let i = at;
  while (text[i] === " " || text[i] === "\n" || text[i] === "\r" || text[i] === "\t") i++;
  return i;
}

function skipString(text: string, at: number): number {
  let i = at + 1;
  while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
  return i + 1;
}

function skipValue(text: string, at: number): number {
  if (text[at] === '"') return skipString(text, at);
  let i = at;
  if (text[at] !== "{" && text[at] !== "[") {
    while (i < text.length && !",]} \n\r\t".includes(text[i])) i++;
    return i;
  }
  let depth = 0;
  do {
    const char = text[i];
    if (char === '"') {
      i = skipString(text, i);
      continue;
    }
    if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
    i++;
  } while (depth > 0);
  return i;
}

function memberRanges(text: string, at: number): MemberRange[] {
  const members: MemberRange[] = [];
  let i = skipSpace(text, at + 1);
  while (text[i] !== "}") {
    const key = { start: i, end: skipString(text, i) };
    const start = skipSpace(text, skipSpace(text, key.end) + 1);
    const value = { start, end: skipValue(text, start) };
    members.push({ key, value });
    i = skipSpace(text, value.end);
    if (text[i] === ",") i = skipSpace(text, i + 1);
  }
  return members;
}

function itemRanges(text: string, at: number): Range[] {
  const items: Range[] = [];
  let i = skipSpace(text, at + 1);
  while (text[i] !== "]") {
    const item = { start: i, end: skipValue(text, i) };
    items.push(item);
    i = skipSpace(text, item.end);
    if (text[i] === ",") i = skipSpace(text, i + 1);
  }
  return items;
}

const slice = (text: string, range: Range): string => text.slice(range.start, range.end);

function readMembers(text: string, at: number): { ranges: MemberRange[]; members: Member[] } {
  const ranges = memberRanges(text, at);
  const members = ranges.map(({ key, value }) => ({
    name: JSON.parse(slice(text, key)) as string,
    key: slice(text, key),
    value: slice(text, value),
  }));
  // JSON.parse keeps the last duplicate and drops the rest, so an edit could change the wrong one.
  if (new Set(members.map((member) => member.name)).size !== members.length) throw new Error("the notebook JSON has a duplicate key");
  return { ranges, members };
}

// --- layout ---

interface Layout {
  /** Whitespace after an opening or before a closing bracket at `depth`. */
  pad(depth: number): string;
  /** The comma and whitespace between two items at `depth`. */
  separator(depth: number): string;
  /** The text between a key and its value. */
  readonly colon: string;
}

/** Read from the notebook's top-level object, whose members sit at depth 1. */
function detectLayout(text: string, objectStart: number, ranges: readonly MemberRange[]): Layout {
  const lead = text.slice(objectStart + 1, ranges[0].key.start);
  const newline = lead.lastIndexOf("\n");
  const colon = text.slice(ranges[0].key.end, ranges[0].value.start);
  if (newline === -1) {
    const comma = text.indexOf(",", ranges[0].value.end);
    const gap = text.slice(comma + 1, ranges[1].key.start);
    return { pad: () => "", separator: () => `,${gap}`, colon };
  }
  const eol = lead.includes("\r\n") ? "\r\n" : "\n";
  const unit = lead.slice(newline + 1);
  const pad = (depth: number): string => eol + unit.repeat(depth);
  return { pad, separator: (depth) => `,${pad(depth)}`, colon };
}

const renderCell = (members: readonly Member[], { pad, separator, colon }: Layout): string =>
  `{${pad(3)}${members.map((member) => member.key + colon + member.value).join(separator(3))}${pad(2)}}`;

/** nbformat allows a string or a list of lines that each keep their newline; a file keeps its own form. */
function renderSource(source: string, asString: boolean, { pad, separator }: Layout): string {
  if (asString) return JSON.stringify(source);
  const lines = source.match(/[^\n]*\n|[^\n]+/g) ?? [];
  return lines.length === 0 ? "[]" : `[${pad(4)}${lines.map((line) => JSON.stringify(line)).join(separator(4))}${pad(3)}]`;
}

/** Set a member in place, or add it before the first key that sorts after it (Jupyter writes sorted keys). */
function setMember(members: readonly Member[], name: string, value: string): Member[] {
  if (members.some((member) => member.name === name)) {
    return members.map((member) => (member.name === name ? { ...member, value } : member));
  }
  const after = members.findIndex((member) => member.name > name);
  const at = after === -1 ? members.length : after;
  return [...members.slice(0, at), { name, key: JSON.stringify(name), value }, ...members.slice(at)];
}

// --- the edit ---

type Cell = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Cell => typeof value === "object" && value !== null && !Array.isArray(value);
const idOf = (cell: Cell | undefined): string | undefined => (typeof cell?.id === "string" ? cell.id : undefined);

/** The addressed cell's index, or `undefined` when the call names none. Throws a message for the model. */
function locateCell(cells: readonly Cell[], input: NotebookEditInput): number | undefined {
  if (input.cellId !== undefined) {
    const matches = cells.flatMap((cell, index) => (idOf(cell) === input.cellId ? [index] : []));
    if (matches.length === 0) throw new Error(`no cell has id ${JSON.stringify(input.cellId)}`);
    if (matches.length > 1) {
      const shown = matches.slice(0, 10).join(", ");
      throw new Error(`${matches.length} cells share id ${JSON.stringify(input.cellId)} (indexes ${shown}); address one by index`);
    }
    return matches[0];
  }
  if (input.index !== undefined && input.index >= cells.length) {
    throw new Error(`index ${input.index} is out of range; the notebook has ${cells.length} cell(s), counted from 0`);
  }
  return input.index;
}

/** Apply one cell operation to notebook text (no BOM). Throws a message for the model; pure. */
function editNotebook(
  text: string,
  input: NotebookEditInput,
): { readonly text: string; readonly index: number; readonly cellId?: string; readonly cellType: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error("not valid JSON");
  }
  if (!isObject(doc) || doc.nbformat !== 4 || !Array.isArray(doc.cells) || !doc.cells.every(isObject)) {
    throw new Error("not an nbformat 4 notebook");
  }
  const cells: readonly Cell[] = doc.cells;
  const index = locateCell(cells, input);

  const objectStart = skipSpace(text, 0);
  const { ranges, members } = readMembers(text, objectStart);
  const layout = detectLayout(text, objectStart, ranges);
  const cellsRange = ranges[members.findIndex((member) => member.name === "cells")].value;
  const items = itemRanges(text, cellsRange.start);
  const splice = (start: number, end: number, replacement: string): string => text.slice(0, start) + replacement + text.slice(end);

  if (input.operation === "insert") {
    const cellType = input.cellType ?? "code";
    const neighbour = cells[index ?? 0];
    // Cell ids came with nbformat 4.5; an older notebook with one is invalid.
    let cellId: string | undefined;
    if (typeof doc.nbformat_minor === "number" && doc.nbformat_minor >= 5) {
      const taken = new Set(cells.map(idOf));
      do cellId = randomBytes(4).toString("hex");
      while (taken.has(cellId));
    }
    let fresh: Member[] = [];
    const set = (name: string, value: string): void => {
      fresh = setMember(fresh, name, value);
    };
    set("cell_type", JSON.stringify(cellType));
    if (cellId !== undefined) set("id", JSON.stringify(cellId));
    set("metadata", "{}");
    set("source", renderSource(input.source, typeof neighbour?.source === "string", layout));
    if (cellType === "code") {
      set("execution_count", "null");
      set("outputs", "[]");
    }
    const cell = renderCell(fresh, layout);
    const at = index === undefined ? 0 : index + 1;
    let next: string;
    if (items.length === 0) next = splice(cellsRange.start, cellsRange.end, `[${layout.pad(2)}${cell}${layout.pad(1)}]`);
    else if (at === 0) next = splice(items[0].start, items[0].start, cell + layout.separator(2));
    else next = splice(items[at - 1].end, items[at - 1].end, layout.separator(2) + cell);
    return { text: next, index: at, cellType, ...(cellId !== undefined ? { cellId } : {}) };
  }

  if (index === undefined) throw new Error(`${input.operation} needs cellId or index`);
  const current = cells[index];
  const cellId = idOf(current);
  const found = { index, ...(cellId !== undefined ? { cellId } : {}) };
  const currentType = typeof current.cell_type === "string" ? current.cell_type : undefined;

  if (input.operation === "delete") {
    const next =
      items.length === 1
        ? splice(cellsRange.start, cellsRange.end, "[]")
        : index === items.length - 1
          ? splice(items[index - 1].end, items[index].end, "")
          : splice(items[index].start, items[index + 1].start, "");
    return { ...found, text: next, cellType: currentType ?? "unknown" };
  }

  const cellType = input.cellType ?? currentType;
  if (cellType === undefined) throw new Error(`cell ${index} has no cell_type; pass cellType`);
  let updated = readMembers(text, items[index].start).members;
  updated = setMember(updated, "cell_type", JSON.stringify(cellType));
  updated = setMember(updated, "source", renderSource(input.source, typeof current.source === "string", layout));
  if (cellType === "code") {
    updated = setMember(setMember(updated, "execution_count", "null"), "outputs", "[]");
    // The schema allows attachments on markdown and raw cells only.
    updated = updated.filter((member) => member.name !== "attachments");
  } else {
    updated = updated.filter((member) => member.name !== "execution_count" && member.name !== "outputs");
  }
  return { ...found, text: splice(items[index].start, items[index].end, renderCell(updated, layout)), cellType };
}

function parseInput(args: JsonObject, maxInputBytes: number): NotebookEditInput | string {
  const { operation, cellId, index, cellType, source } = args;
  if (operation !== "replace" && operation !== "insert" && operation !== "delete") {
    return "operation must be 'replace', 'insert' or 'delete'.";
  }
  if (cellId !== undefined && (typeof cellId !== "string" || cellId.length === 0)) return "cellId must be a non-empty string.";
  if (index !== undefined && (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)) {
    return "index must be an integer of 0 or more.";
  }
  if (cellId !== undefined && index !== undefined) return "Pass cellId or index, not both.";
  if (cellId === undefined && index === undefined && operation !== "insert") return `${operation} needs cellId or index.`;
  if (cellType !== undefined && cellType !== "code" && cellType !== "markdown") return "cellType must be 'code' or 'markdown'.";
  if (operation !== "delete" && typeof source !== "string") return `${operation} needs source.`;
  const text = typeof source === "string" ? source : "";
  if (Buffer.byteLength(text, "utf-8") > maxInputBytes) return `source exceeds ${maxInputBytes} byte limit.`;
  return {
    operation,
    source: text,
    ...(cellId !== undefined ? { cellId } : {}),
    ...(index !== undefined ? { index } : {}),
    ...(cellType !== undefined ? { cellType } : {}),
  };
}

const DONE: Readonly<Record<NotebookOperation, string>> = { replace: "Replaced", insert: "Inserted", delete: "Deleted" };

export function createNotebookEditTool(cwd: string, options?: NotebookEditToolOptions): ToolDefinition {
  const ops = options?.operations ?? defaultOperations;
  const containment = { roots: options?.roots, links: linksFor(options?.operations) };
  const maxFileBytes = validateCodingLimit("maxFileBytes", options?.maxFileBytes ?? DEFAULT_MAX_EDIT_FILE_BYTES);
  const maxInputBytes = validateCodingLimit("maxInputBytes", options?.maxInputBytes ?? DEFAULT_MAX_EDIT_INPUT_BYTES);

  return {
    name: "notebook_edit",
    kind: "edit",
    effect: CODING_LOCAL_EFFECT,
    effects: ["write"],
    description: `Replace, insert or delete one cell of a Jupyter notebook (.ipynb, nbformat 4). Address a cell by cellId or by 0-based index, not both. Replacing a code cell clears its outputs. Never runs a cell. Other cells keep their exact bytes. Prefer this to edit on a notebook's JSON.${guardNote(options)}`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the .ipynb file (relative or absolute)" },
        operation: {
          type: "string",
          enum: ["replace", "insert", "delete"],
          description: "insert adds a new cell after the addressed cell, or at the start when neither cellId nor index is given.",
        },
        cellId: { type: "string", description: "The existing cell's id field." },
        index: {
          type: "integer",
          minimum: 0,
          description: "The existing cell's 0-based position. For insert, index 0 puts the new cell second.",
        },
        cellType: {
          type: "string",
          enum: ["code", "markdown"],
          description: "Type of the new cell (insert, default code), or a type to change the cell to (replace, default unchanged).",
        },
        source: { type: "string", description: "The cell's whole new source as plain text. Required for replace and insert." },
        ...forceProperty(options),
      },
      required: ["path", "operation"],
      additionalProperties: false,
    } as JsonObject,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const toolCallId = context.toolCallId;
      const path = typeof args.path === "string" ? args.path : "";
      if (path.length === 0) return errorResult(toolCallId, "path is required and must be a non-empty string.");
      const input = parseInput(args, maxInputBytes);
      if (typeof input === "string") return errorResult(toolCallId, input);

      try {
        const resolved = await resolveToolPath("notebook_edit", path, cwd, containment);
        if (!resolved.ok) return errorResult(toolCallId, resolved.message);

        const policyCheck = await enforceExecutionPolicy(
          options?.executionPolicy,
          {
            kind: "edit",
            operation: "notebook_edit",
            paths: [resolved.path],
            risk: "medium",
            metadata: { sessionId: context.sessionId, runId: context.runId, signal: context.signal },
          },
          toolCallId,
          "notebook_edit",
          (denied) => options?.onEvent?.({ type: "permission_denied", ...denied }),
        );
        if (!policyCheck.allowed) return policyCheck.result;
        const allowedPath = policyCheck.action.paths?.[0] ?? resolved.path;

        const force = args.force === true;
        const refusal = refuseReadBeforeWrite("notebook_edit", path, allowedPath, options, force, context.sessionId);
        if (refusal) return errorResult(toolCallId, refusal);

        return await withFileMutationQueue(allowedPath, async (): Promise<ToolResult> => {
          const io = { signal: context.signal };
          const aborted = (): boolean => context.signal?.aborted === true;
          if (aborted()) return errorResult(toolCallId, "Operation aborted");
          await ops.access(allowedPath, io);
          const current = await ops.statFile(allowedPath, io);
          const { size } = current;
          const stale = refuseStaleWrite("notebook_edit", path, allowedPath, options, force, context.sessionId, current);
          if (stale) return errorResult(toolCallId, stale);
          if (size > maxFileBytes) return errorResult(toolCallId, `Notebook is ${size} bytes, exceeds ${maxFileBytes} byte limit.`);
          const buffer = await ops.readFile(allowedPath, { maxBytes: maxFileBytes, ...io });
          if (buffer.length > maxFileBytes) {
            return errorResult(toolCallId, `Notebook is ${buffer.length} bytes, exceeds ${maxFileBytes} byte limit.`);
          }
          if (isBinaryBuffer(buffer)) return errorResult(toolCallId, `notebook_edit refuses binary file ${path}`);
          let raw: string;
          try {
            raw = STRICT_UTF8.decode(buffer);
          } catch {
            return errorResult(toolCallId, `notebook_edit refuses ${path}: not valid UTF-8`);
          }
          const { bom, text } = stripBom(raw);
          let edited: ReturnType<typeof editNotebook>;
          try {
            edited = editNotebook(text, input);
          } catch (error) {
            return errorResult(toolCallId, `notebook_edit refuses ${path}: ${error instanceof Error ? error.message : String(error)}`);
          }
          if (aborted()) return errorResult(toolCallId, "Operation aborted");

          const content = bom + edited.text;
          await mutate(context, { path: allowedPath, before: buffer, content }, async () => {
            await ops.writeFile(allowedPath, content, io);
            await recordWrite(options, context, allowedPath, ops.statFile, current);
          });
          options?.onEvent?.({ type: "file_changed", path: allowedPath, op: "edit", toolCallId });

          const { index, cellId, cellType } = edited;
          const label = cellId === undefined ? cellType : `id ${cellId}, ${cellType}`;
          return {
            toolCallId,
            name: "notebook_edit",
            content: [{ type: "text", text: `${DONE[input.operation]} cell ${index} (${label}) in ${path}.` }],
            metadata: {
              path: allowedPath,
              operation: input.operation,
              index,
              ...(cellId !== undefined ? { cellId } : {}),
            } satisfies NotebookEditToolDetails,
          };
        });
      } catch (error) {
        if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");
        return errorResult(toolCallId, `Could not edit notebook ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
