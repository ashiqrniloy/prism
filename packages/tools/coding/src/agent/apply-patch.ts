/**
 * Apply-patch tool: one unified diff over several files, all hunks or none.
 *
 * The patch is parsed with `diff`, every hunk is fitted in memory against the current bytes, and
 * only then are the files written through `writeFilesAllOrNothing`. The hunks are fitted here
 * rather than with `applyPatch` because its line-ending conversion rewrites the lines around a hunk
 * only when a file has one kind of ending, and it does not say which hunk failed.
 *
 * The hard-deny hook reads the same paths through {@link patchPaths}, so both see one parse.
 */
import { Buffer } from "node:buffer";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ContainedPathCallOptions, JsonObject, ToolDefinition, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { errorMessage } from "@arnilo/prism/util";
import { parsePatch } from "diff";
import {
  type CodingToolRootsOptions,
  containCodingPath,
  containmentMessage,
  linksFor,
  type ToolContainment,
  type ToolPath,
  toolRoots,
} from "../paths.js";
import { stripBom } from "./edit-diff.js";
import { CODING_LOCAL_EFFECT } from "./effects.js";
import { type ExecutionPolicy, enforceExecutionPolicy } from "./execution-policy.js";
import { queueMutations } from "./file-mutation-queue.js";
import type { CodingLifecycleEvent } from "./lifecycle-events.js";
import {
  type CodingArgCeilings,
  DEFAULT_MAX_EDIT_FILE_BYTES,
  DEFAULT_MAX_PATCH_BYTES,
  resolveCodingArgCeilings,
  validateCodingLimit,
} from "./limits.js";
import { type FileChange, hostMultiFileOperations, type MultiFileOperations, writeFilesAllOrNothing } from "./multi-file-write.js";
import {
  changedSince,
  type FileStat,
  forceProperty,
  guardNote,
  type ReadBeforeWriteOptions,
  readPathSetFor,
  refuseReadBeforeWrite,
  refuseStaleWrite,
} from "./read-path-set.js";
import { isBinaryBuffer } from "./repository/path.js";

export interface ApplyPatchToolOptions extends ReadBeforeWriteOptions, CodingToolRootsOptions {
  /** Structured pre-execution policy checked before filesystem writes. */
  executionPolicy?: ExecutionPolicy;
  /** Custom operations backend (default: local filesystem). */
  operations?: MultiFileOperations;
  /**
   * Maximum UTF-8 patch bytes, checked before parsing (default 1 MiB). The package's hard-deny hook
   * reads paths from patches up to the default and denies a larger one.
   */
  maxPatchBytes?: number;
  /** Ceiling on the files one patch may name (`patchFiles`, default 64). */
  ceilings?: CodingArgCeilings;
  /** Optional consumer-gated lifecycle listener (file_changed / permission_denied). */
  onEvent?: (event: CodingLifecycleEvent) => void;
}

interface HunkLine {
  readonly op: string;
  readonly text: string;
  /** Followed by `\ No newline at end of file`. */
  eof: boolean;
}

interface PatchHunk {
  /** The header as the patch has it. */
  readonly header: string;
  readonly oldStart: number;
  readonly lines: readonly HunkLine[];
}

interface PatchFile {
  /** The path without its `a/` or `b/`. */
  readonly name: string;
  /** Every name the entry has, for containment and protected-path checks. */
  readonly paths: readonly string[];
  readonly op: "add" | "delete" | "modify";
  /** Why the entry is refused, when it is. */
  readonly refusal?: string;
  readonly hunks: readonly PatchHunk[];
}

const NULL_FILE = "/dev/null";
const BOM = "\uFEFF";
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const HUNK_HEADER = /^@@\s/;
const FILE_HEADER = /^(---|\+\+\+)\s/;

/** Contain a name from {@link patchPaths}. It is literal: the tools' `~`, `@`, `file://` and Unicode-space forms do not apply. */
export async function resolvePatchPath(
  name: string,
  cwd: string,
  containment: ToolContainment,
  options: Pick<ContainedPathCallOptions, "final"> = {},
): Promise<ToolPath> {
  const result = await containCodingPath(resolve(cwd, name), toolRoots(cwd, containment.roots), containment.links, options);
  return result.ok ? result : { ok: false, reason: result.reason, message: containmentMessage(result, name, cwd) };
}

type ParsedFile = ReturnType<typeof parsePatch>[number];

/** The entry's old and new names without their prefixes. */
function entryNames(file: ParsedFile): { from: string; to: string } {
  let { oldFileName: from, newFileName: to } = file;
  if (!from || !to || (from === NULL_FILE && to === NULL_FILE)) throw new Error("a file has no name");
  // As git does: the prefixes go together or not at all.
  if ((from === NULL_FILE || from.startsWith("a/")) && (to === NULL_FILE || to.startsWith("b/"))) {
    if (from !== NULL_FILE) from = from.slice(2);
    if (to !== NULL_FILE) to = to.slice(2);
  }
  return { from, to };
}

function patchHunk(hunk: ParsedFile["hunks"][number], header: string): PatchHunk {
  if (!Number.isSafeInteger(hunk.oldStart) || !Number.isSafeInteger(hunk.newStart)) throw new Error("a hunk header is malformed");
  const lines: HunkLine[] = [];
  for (const line of hunk.lines) {
    const last = lines[lines.length - 1];
    if (!line.startsWith("\\")) lines.push({ op: line[0] ?? " ", text: line.slice(1), eof: false });
    else if (last !== undefined) last.eof = true;
  }
  return { header, oldStart: hunk.oldStart, lines };
}

/** Why an entry is refused; `binary` when the patch holds a binary change anywhere. */
function entryRefusal(file: ParsedFile, names: readonly string[], op: PatchFile["op"], binary: boolean): string | undefined {
  if (names.some((name) => isAbsolute(name))) return "absolute paths are not supported";
  if (file.isCopy) return "copies are not supported";
  if (file.isRename || names.length > 1) return "renames are not supported; use move";
  if (binary || file.isBinary) return "binary patches are not supported";
  if ((file.isCreate && op !== "add") || (file.isDelete && op !== "delete")) return "the headers contradict each other";
  if (
    (file.newMode !== undefined && (op !== "add" || file.newMode !== "100644")) ||
    (file.oldMode !== undefined && (op !== "delete" || !file.oldMode.startsWith("100")))
  )
    return "file modes and links are not supported";
  if (file.hunks.length === 0 && op === "modify") return "the file has no hunks";
  return undefined;
}

/** Parse a patch, or throw when any part of it could not be read. The messages never quote the patch. */
function parsePatchFiles(patch: string): PatchFile[] {
  const parsed = parsePatch(patch);
  const lines = patch.split("\n");
  const hunks = parsed.flatMap((file) => file.hunks);
  const headers: string[] = [];
  let binary = false;
  // `parsePatch` skips lines it does not know. A change among them would be dropped silently.
  let afterHunk = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (HUNK_HEADER.test(line)) {
      headers.push(line.trimEnd());
      i += hunks[headers.length - 1]?.lines.length ?? 0;
      afterHunk = true;
    } else if (line.startsWith("@@") || (afterHunk && /^[-+\\]/.test(line) && !FILE_HEADER.test(line))) {
      throw new Error("a change is outside its hunk");
    } else if (/^(diff |Index:|---|\+\+\+)/.test(line)) afterHunk = false;
    else if (line.startsWith("GIT binary patch") || line.startsWith("Binary files ")) binary = true;
  }

  let next = 0;
  return parsed.map((file) => {
    const { from, to } = entryNames(file);
    const names = [...new Set([from, to])].filter((name) => name !== NULL_FILE);
    if (names.some((name) => name === "" || name.includes("\0"))) throw new Error("a file has no name");
    const empty = file.hunks.length === 0;
    const op = from === NULL_FILE || (file.isCreate && empty) ? "add" : to === NULL_FILE || (file.isDelete && empty) ? "delete" : "modify";
    const fileHunks = file.hunks.map((hunk) => patchHunk(hunk, headers[next++] ?? ""));
    return { name: names[0] as string, paths: names, op, refusal: entryRefusal(file, names, op, binary), hunks: fileHunks };
  });
}

/** Every path a patch argument names, as the patch has it. Empty when it is not a patch, or is over the default byte limit. */
export function patchPaths(patch: unknown): readonly string[] {
  if (typeof patch !== "string" || Buffer.byteLength(patch, "utf8") > DEFAULT_MAX_PATCH_BYTES) return [];
  try {
    return parsePatchFiles(patch).flatMap((file) => file.paths);
  } catch {
    // The caller denies a patch without paths; the parser's message quotes the patch.
    return [];
  }
}

type Fitted = { text: string; moved: string[] } | { failed: string; at?: readonly number[] };

/** Places named for a hunk that fits at several, and moved hunks named for one file. */
const MAX_NAMED_HUNKS = 5;

/** Line comparisons one file's hunks may cost, so a hostile patch cannot hold the event loop. */
const MAX_FIT_COMPARISONS = 20_000_000;

/** Where a hunk goes: its stated line, or else the only place it fits. Without one, the lines it fits at when they are several. */
function placeHunk(
  stated: number,
  min: number,
  max: number,
  fits: (at: number) => boolean,
  exhausted: () => boolean,
): number | { at?: readonly number[] } {
  if (fits(stated)) return stated;
  const places: number[] = [];
  let next = min;
  for (; next <= max && places.length < MAX_NAMED_HUNKS && !exhausted(); next++) if (fits(next)) places.push(next);
  if (places.length > 1) return { at: places.map((place) => place + 1) };
  // Out of comparisons, a single place is not known to be the only one.
  if (places[0] === undefined || next <= max) return {};
  return places[0];
}

/** A line's text as it is compared: without its CR, unless `exact`. */
function lineBody(text: string, exact: boolean): string {
  return !exact && text.endsWith("\r") ? text.slice(0, -1) : text;
}

/** An added line with its ending: LF when `exact`, else that of the first terminated line of `beside`. */
function addedLine(line: HunkLine, exact: boolean, beside: readonly (string | undefined)[]): string {
  const text = lineBody(line.text, exact);
  if (line.eof) return text;
  return text + (!exact && beside.find((other) => other?.endsWith("\n"))?.endsWith("\r\n") ? "\r\n" : "\n");
}

/** Join the patched lines, ending every line but the last; `unterminated` drops the last line's ending. */
function joinLines(out: string[], unterminated: boolean): string {
  const last = out.length - 1;
  for (let i = 0; i < last; i++) if (!out[i]?.endsWith("\n")) out[i] += out[i + 1]?.endsWith("\r\n") ? "\r\n" : "\n";
  if (unterminated) out[last] = (out[last] as string).replace(/\r?\n$/, "");
  return out.join("");
}

/**
 * Fit every hunk with exact context (no fuzz): at its stated line, moved as the hunk before it was, or
 * else at the only place it fits. Returns the new text and where the moved hunks went, or the header of
 * the first hunk that does not fit, with the lines it fits at when they are several.
 *
 * Every line the patch does not add or remove keeps its own bytes. `exact` takes the patch byte for
 * byte. Otherwise line endings are ignored in the comparison and an added line takes the ending of the
 * line beside it.
 */
function fitHunks(source: string, hunks: readonly PatchHunk[], exact: boolean): Fitted {
  const src = source === "" ? [] : source.split(/(?<=\n)/);
  const bodies = src.map((line) => lineBody(line.endsWith("\n") ? line.slice(0, -1) : line, exact));
  const terminated = src[src.length - 1]?.endsWith("\n") ?? true;

  const out: string[] = [];
  const moved: string[] = [];
  let min = 0;
  let offset = 0;
  let comparisons = 0;
  let marked = false;
  // `out` length after the last added line, and after an added line marked as having no newline.
  let lastAdded = -1;
  let endsAt: number | undefined;
  for (const [index, hunk] of hunks.entries()) {
    const old = hunk.lines.filter((line) => line.op !== "+");
    const max = src.length - old.length;
    const stated = src.length === 0 ? 0 : hunk.oldStart - 1 + offset;
    if (max < min || (old.length === 0 && (stated < min || stated > max))) return { failed: hunk.header };
    const fits = (at: number) =>
      at >= min &&
      at <= max &&
      old.every((line, k) => {
        comparisons++;
        return bodies[at + k] === lineBody(line.text, exact) && (!line.eof || (!terminated && at + k === src.length - 1));
      });
    const at = placeHunk(stated, min, max, fits, () => comparisons > MAX_FIT_COMPARISONS);
    if (typeof at !== "number") return { failed: hunk.header, ...at };

    for (let i = min; i < at; i++) out.push(src[i] as string);
    offset = at - (hunk.oldStart - 1);
    if (offset !== 0) moved.push(`hunk ${index + 1} applied at line ${out.length + 1}`);
    let pos = at;
    // Trailing context is left for the next hunk, which may start in it.
    const changed = hunk.lines.reduce((count, line, i) => (line.op === " " ? count : i + 1), 0);
    for (const line of hunk.lines.slice(0, changed)) {
      if (line.op === " ") out.push(src[pos++] as string);
      else if (line.op === "-") pos++;
      else {
        // `pos - 2` counts only after an unterminated last line.
        const beside = pos > at ? [src[pos - 1], src[pos], src[pos - 2]] : [src[pos], src[pos - 1], src[pos - 2]];
        out.push(addedLine(line, exact, beside));
        lastAdded = out.length;
        if (line.eof) endsAt = out.length;
      }
    }
    if (hunk.lines.some((line) => line.eof)) marked = true;
    min = pos;
  }
  for (let i = min; i < src.length; i++) out.push(src[i] as string);
  if (endsAt !== undefined && endsAt !== out.length) return { failed: hunks[hunks.length - 1]?.header ?? "" };

  // Lines added after an unterminated last line. Without a marker the patch did not know about it: the file stays unterminated.
  return { text: joinLines(out, !terminated && !marked && lastAdded === out.length), moved };
}

/**
 * {@link fitHunks}, byte for byte for a new file and for a patch that mixes line endings (a diff that
 * changes them). Blank LF lines among CRLF ones may be meant, or may have lost their CR: they count when they fit.
 */
function fitFile(source: string, { op, hunks }: PatchFile): Fitted {
  const lines = hunks.flatMap((hunk) => hunk.lines);
  const written = lines.filter((line) => line.text !== "");
  const crs = written.filter((line) => line.text.endsWith("\r")).length;
  if (op === "add" || (crs > 0 && crs < written.length)) return fitHunks(source, hunks, true);
  if (crs > 0 && lines.some((line) => line.op !== "+" && line.text === "")) {
    const fitted = fitHunks(source, hunks, true);
    if ("text" in fitted) return fitted;
  }
  return fitHunks(source, hunks, false);
}

/** The file's text after its hunks, or why the entry cannot be applied. */
function patchedText(file: PatchFile, bytes: Buffer): { text: string; moved: readonly string[] } | { error: string } {
  if (isBinaryBuffer(bytes)) return { error: `refuses binary file ${file.name}` };
  let raw: string;
  try {
    raw = STRICT_UTF8.decode(bytes);
  } catch {
    return { error: `refuses ${file.name}: not valid UTF-8` };
  }
  // A patch from git carries the BOM in its first line; one the model wrote does not.
  const carriesBom = file.hunks.some((hunk) => hunk.lines.some((line) => line.text.startsWith(BOM)));
  const { bom, text } = carriesBom ? { bom: "", text: raw } : stripBom(raw);
  const fitted = fitFile(text, file);
  if ("failed" in fitted) {
    const several = fitted.at ? ` at its stated line and fits at lines ${fitted.at.join(", ")}; add context lines` : "";
    return { error: `hunk does not fit ${file.name}${several}: ${fitted.failed}` };
  }
  if (file.op === "delete") {
    return fitted.text === "" ? fitted : { error: `the patch deletes ${file.name} but does not remove all of its lines` };
  }
  if (file.op === "modify" && fitted.text === text) return { error: `the patch changes nothing in ${file.name}` };
  return { text: bom + fitted.text, moved: fitted.moved };
}

function movedNote(moved: readonly string[]): string {
  if (moved.length === 0) return "";
  const more = moved.length > MAX_NAMED_HUNKS ? [`${moved.length - MAX_NAMED_HUNKS} more moved`] : [];
  return ` (${[...moved.slice(0, MAX_NAMED_HUNKS), ...more].join(", ")})`;
}

function errorResult(toolCallId: string, message: string): ToolResult {
  return { toolCallId, name: "apply_patch", content: [{ type: "text", text: message }], error: { message } };
}

const EVENT_OPS = { add: "write", modify: "edit", delete: "delete" } as const;

interface PatchTarget {
  readonly file: PatchFile;
  readonly path: string;
}

/** Why the sorted targets cannot be written in one call. */
function targetConflict(targets: readonly PatchTarget[]): string | undefined {
  const twice = targets.find(({ path }, i) => path === targets[i - 1]?.path);
  if (twice) return `patch names ${twice.file.name} more than once`;
  // Undoing `a` replaced by `a/b` would meet the new directory.
  const parents = new Set<string>();
  for (const { path } of targets) for (let dir = dirname(path); !parents.has(dir); dir = dirname(dir)) parents.add(dir);
  const both = targets.find(({ path }) => parents.has(path));
  return both && `patch uses ${both.file.name} as a file and as a directory; use two calls; nothing was written.`;
}

/** The read-before-write refusal of the first modified or deleted target the session has not read. */
function unreadRefusal(
  targets: readonly PatchTarget[],
  options: ApplyPatchToolOptions | undefined,
  force: boolean,
  sessionId: string,
): string | undefined {
  for (const { file, path } of targets) {
    if (file.op === "add") continue;
    const refusal = refuseReadBeforeWrite("apply_patch", file.name, path, options, force, sessionId);
    if (refusal) return refusal;
  }
  return undefined;
}

interface PreparedChanges {
  readonly changes: readonly FileChange[];
  /** Forced over a change the session has still not seen: the record stays. */
  readonly unseen: ReadonlySet<string>;
  readonly moved: readonly (readonly string[])[];
}

/** Check and patch every target in memory. Runs under the file locks, before any write; the error is the whole message. */
async function prepareChanges(
  targets: readonly PatchTarget[],
  ops: MultiFileOperations,
  options: ApplyPatchToolOptions | undefined,
  force: boolean,
  { sessionId, signal }: ToolExecutionContext,
): Promise<PreparedChanges | { error: string }> {
  const changes: FileChange[] = [];
  const ids = new Set<string>();
  const readPaths = readPathSetFor(options?.readPathSet, sessionId);
  const unseen = new Set<string>();
  const moved: (readonly string[])[] = [];
  const refuse = (message: string) => ({ error: `apply_patch: ${message}; nothing was written.` });
  for (const { file, path } of targets) {
    if (signal?.aborted) return { error: "Operation aborted" };
    const found = await ops.snapshot(path, { maxBytes: DEFAULT_MAX_EDIT_FILE_BYTES, signal, writable: file.op === "modify" });
    if (found.link && file.op === "delete") return refuse(`${file.name} is a symbolic link`);
    if (ids.has(found.id)) return refuse(`patch names one file twice, the second time as ${file.name}`);
    ids.add(found.id);
    if (file.op === "add" && (found.bytes !== undefined || found.link)) return refuse(`${file.name} already exists`);
    if (file.op !== "add" && found.bytes === undefined) return refuse(`${file.name} does not exist`);
    if (found.bytes !== undefined) {
      const current = { size: found.bytes.byteLength, mtimeMs: found.mtimeMs };
      const refusal = refuseStaleWrite("apply_patch", file.name, path, options, force, sessionId, current);
      if (refusal) return { error: refusal };
      if (changedSince(readPaths?.stat(path), current)) unseen.add(path);
    }
    const patched = patchedText(file, found.bytes ?? Buffer.alloc(0));
    if ("error" in patched) return refuse(patched.error);
    moved.push(patched.moved);
    changes.push({
      path,
      ...(found.bytes !== undefined ? { before: { bytes: found.bytes, mode: found.mode ?? 0o644 } } : {}),
      ...(file.op !== "delete" ? { content: patched.text } : {}),
    });
  }
  return { changes, unseen, moved };
}

/** Write the prepared changes and bring the session's read records up to date with them. */
async function writeChanges(
  { changes, unseen }: PreparedChanges,
  ops: MultiFileOperations,
  options: ApplyPatchToolOptions | undefined,
  context: ToolExecutionContext,
): Promise<void> {
  const readPaths = readPathSetFor(options?.readPathSet, context.sessionId);
  const written = options?.staleWrites === "refuse" ? new Map<string, FileStat | undefined>() : undefined;
  try {
    await writeFilesAllOrNothing(context, changes, ops, written);
  } catch (error) {
    for (const [path, stat] of written ?? []) if (readPaths?.stat(path) && !unseen.has(path)) readPaths.add(path, stat);
    throw error;
  }
  for (const { path, content } of changes) {
    if (content === undefined) readPaths?.delete(path);
    else if (!unseen.has(path)) readPaths?.add(path, written?.get(path));
  }
}

export function createApplyPatchTool(cwd: string, options?: ApplyPatchToolOptions): ToolDefinition {
  const ops = options?.operations ?? hostMultiFileOperations;
  const containment = { roots: options?.roots, links: linksFor(options?.operations) };
  const maxPatchBytes = validateCodingLimit("maxPatchBytes", options?.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES);
  const maxFiles = resolveCodingArgCeilings(options?.ceilings).patchFiles;

  return {
    name: "apply_patch",
    kind: "edit",
    effect: CODING_LOCAL_EFFECT,
    effects: ["write"],
    description: `Apply one unified diff to up to ${maxFiles} files: modify (--- a/x, +++ b/x), add (--- /dev/null) or delete (+++ /dev/null). Every hunk must match the current files exactly, or nothing is written. Renames, modes and binary patches are refused.${guardNote(options, "each modified or deleted file")}`,
    parameters: {
      type: "object",
      properties: {
        patch: { type: "string", description: "Unified diff with ---/+++ headers and @@ hunks; paths relative to the workspace" },
        ...forceProperty(options),
      },
      required: ["patch"],
      additionalProperties: false,
    } as JsonObject,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const { toolCallId, sessionId, runId, signal } = context;
      const refuse = (message: string) => errorResult(toolCallId, `apply_patch: ${message}`);
      if (typeof args.patch !== "string" || args.patch.length === 0) return refuse("patch is required and must be a non-empty string.");
      const bytes = Buffer.byteLength(args.patch, "utf8");
      if (bytes > maxPatchBytes) return refuse(`patch is ${bytes} bytes, exceeds ${maxPatchBytes} byte limit.`);

      try {
        let files: PatchFile[];
        try {
          files = parsePatchFiles(args.patch);
        } catch (error) {
          return refuse(`patch could not be parsed: ${errorMessage(error)}`);
        }
        if (files.length > maxFiles) return refuse(`patch names ${files.length} files, exceeds ${maxFiles} limit.`);
        for (const file of files)
          if (file.refusal) return refuse(file.refusal.startsWith("renames") ? file.refusal : `${file.name}: ${file.refusal}`);

        const resolvedPaths: string[] = [];
        for (const file of files) {
          // A deleted link is resolved as the link, and refused below: the hook checked its target.
          const resolved = await resolvePatchPath(file.name, cwd, containment, file.op === "delete" ? { final: "nofollow" } : {});
          if (!resolved.ok) return errorResult(toolCallId, resolved.message);
          resolvedPaths.push(resolved.path);
        }

        const policyCheck = await enforceExecutionPolicy(
          options?.executionPolicy,
          {
            kind: "edit",
            operation: "apply_patch",
            paths: resolvedPaths,
            risk: files.some((file) => file.op === "delete") ? "high" : "medium",
            metadata: { bytes, sessionId, runId, signal },
          },
          toolCallId,
          "apply_patch",
          (denied) => options?.onEvent?.({ type: "permission_denied", ...denied }),
        );
        if (!policyCheck.allowed) return policyCheck.result;
        const targets = files.map((file, i) => ({ file, path: policyCheck.action.paths?.[i] ?? (resolvedPaths[i] as string) }));
        targets.sort((a, b) => (a.path < b.path ? -1 : 1));
        const conflict = targetConflict(targets);
        if (conflict) return refuse(conflict);

        const unread = unreadRefusal(targets, options, args.force === true, sessionId);
        if (unread) return errorResult(toolCallId, unread);

        return await queueMutations(
          targets.map(({ path }) => path),
          async () => {
            const prepared = await prepareChanges(targets, ops, options, args.force === true, context);
            if ("error" in prepared) return errorResult(toolCallId, prepared.error);
            await writeChanges(prepared, ops, options, context);
            const summary = targets.map(({ file, path }, i) => {
              options?.onEvent?.({ type: "file_changed", path, op: EVENT_OPS[file.op], toolCallId });
              const count = (op: string) => file.hunks.reduce((sum, hunk) => sum + hunk.lines.filter((line) => line.op === op).length, 0);
              return {
                path,
                added: count("+"),
                removed: count("-"),
                op: file.op,
                name: file.name,
                moved: movedNote(prepared.moved[i] ?? []),
              };
            });
            return {
              toolCallId,
              name: "apply_patch",
              content: [
                {
                  type: "text",
                  text: `Patched ${summary.length} file(s):\n${summary.map(({ name, added, removed, moved }) => `${name} +${added} -${removed}${moved}`).join("\n")}`,
                },
              ],
              metadata: { files: summary.map(({ name: _, moved: _moved, ...file }) => file) },
            };
          },
        );
      } catch (error) {
        return refuse(errorMessage(error));
      }
    },
  };
}
