/**
 * `code_nav` and `rename_symbol`: the host-configured language servers' navigation and rename. The
 * model supplies positions and names only. A rename writes nothing until every file the server
 * wants to change has passed the hard-deny hook's path check, then writes all of them or none.
 * Locations in read-protected files are left out of the results. Hover text is not filtered: an inferred
 * type can quote any file the server knows.
 */
import type { JsonObject, ToolDefinition, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { clipUtf8, errorMessage } from "@arnilo/prism/util";
import type { PathVerdict } from "../hard-deny.js";
import { type CodingToolRootsOptions, resolveToolPath } from "../paths.js";
import { CODING_LOCAL_EFFECT, CODING_OBSERVATION_EFFECT } from "./effects.js";
import { formatLocation, type LanguageHandle } from "./language/handle.js";
import { editsByFile, type TextEditTarget, writeTextEdits } from "./language/intelligence.js";
import type { LanguageLocation } from "./language/types.js";
import type { CodingLifecycleEvent } from "./lifecycle-events.js";
import { DEFAULT_MAX_LSP_RESULTS_PER_QUERY } from "./limits.js";
import { type ReadPathSetSource, readPathSetFor } from "./read-path-set.js";

const MAX_HOVER_BYTES = 8 * 1024;
const MAX_SYMBOL_NAME_BYTES = 256;
const MAX_FAILURE_BYTES = 500;
const OPERATIONS = ["definition", "references", "hover", "symbols"] as const;

const POSITION_PROPERTIES = {
  path: { type: "string", description: "Workspace-relative file that holds the symbol" },
  line: { type: "integer", minimum: 1, description: "1-based line of the symbol" },
  column: { type: "integer", minimum: 1, description: "1-based column of the symbol" },
};

export interface CodeNavToolOptions extends CodingToolRootsOptions {
  /** The directory's shared language servers. */
  readonly language: LanguageHandle;
}

export interface CodeNavReadOptions extends CodeNavToolOptions {
  /** The hook's containment and protected-read decision for one absolute path. Default: every location is shown. */
  readonly checkRead?: (absolutePath: string) => Promise<PathVerdict>;
}

export interface RenameSymbolToolOptions extends CodeNavToolOptions {
  /** The hook's containment and protected-write decision for one absolute path. */
  readonly checkWrite: (absolutePath: string) => Promise<PathVerdict>;
  readonly onEvent?: (event: CodingLifecycleEvent) => void;
  /** Records the renamed files as written by the session. */
  readonly readPathSet?: ReadPathSetSource;
}

function textResult(name: string, toolCallId: string, text: string): ToolResult {
  return { toolCallId, name, content: [{ type: "text", text }] };
}

function errorResult(name: string, toolCallId: string, message: string): ToolResult {
  return { ...textResult(name, toolCallId, message), error: { message } };
}

/** The call's position as the servers count it, or why it is refused. */
async function position(name: string, args: JsonObject, cwd: string, options: CodeNavToolOptions): Promise<LanguageLocation | string> {
  const { path, line, column } = args;
  if (typeof path !== "string" || path === "") return `${name}: path is required`;
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column) || (line as number) < 1 || (column as number) < 1)
    return `${name}: line and column are required and count from 1`;
  const resolved = await resolveToolPath(name, path, cwd, { roots: options.roots, links: "follow" });
  if (!resolved.ok) return resolved.message;
  const file = options.language.file(resolved.path);
  if (file === undefined) return `${name}: language servers cover only ${cwd}: ${path}`;
  return { file, line: (line as number) - 1, character: (column as number) - 1 };
}

export function createCodeNavTool(cwd: string, options: CodeNavReadOptions): ToolDefinition {
  return {
    name: "code_nav",
    kind: "search",
    effect: CODING_OBSERVATION_EFFECT,
    effects: ["read"],
    description:
      'Ask the language server about code: "definition", "references" or "hover" of the symbol at path, line and column, or "symbols" in the workspace matching query (path, if given, is a file to open first). Results are path:line:col lines, 1-based.',
    parameters: {
      type: "object",
      properties: {
        operation: { type: "string", enum: [...OPERATIONS] },
        ...POSITION_PROPERTIES,
        query: { type: "string", description: 'Symbol name to look for ("symbols" only)' },
      },
      required: ["operation"],
      additionalProperties: false,
    } as JsonObject,
    async execute(args, { toolCallId, signal }: ToolExecutionContext): Promise<ToolResult> {
      const fail = (message: string) => errorResult("code_nav", toolCallId, message);
      const operation = OPERATIONS.find((known) => known === args.operation);
      if (operation === undefined) return fail(`code_nav: operation must be one of ${OPERATIONS.join(", ")}`);
      let omitted = 0;
      let hidden = 0;
      const failures: string[] = [];
      const query = { signal, onOutsideWorkspace: () => omitted++ };
      /** As in `repo_map`: the hook has asked about the file the call names, so only others are left out. */
      const visible = async <T extends LanguageLocation>(found: readonly T[], named?: string): Promise<T[]> => {
        const { checkRead, language } = options;
        const verdicts = new Map<string, boolean>();
        if (checkRead) {
          for (const file of new Set(found.map((location) => location.file))) {
            const verdict = await checkRead(language.absolute(file));
            verdicts.set(file, file === named || (verdict.inside && verdict.match === undefined));
          }
        }
        const kept = found.filter(({ file }) => verdicts.get(file) !== false);
        hidden = found.length - kept.length;
        return kept;
      };
      try {
        let lines: string[];
        let count: number;
        if (operation === "symbols") {
          if (typeof args.query !== "string" || args.query === "") return fail("code_nav: symbols needs a query");
          let file: string | undefined;
          if (typeof args.path === "string" && args.path !== "") {
            const resolved = await resolveToolPath("code_nav", args.path, cwd, { roots: options.roots, links: "follow" });
            if (!resolved.ok) return fail(resolved.message);
            file = options.language.file(resolved.path);
          }
          const onServerFailure = (server: string, message: string) =>
            failures.push(`(language server ${server} failed: ${clipUtf8(message, MAX_FAILURE_BYTES)})`);
          const symbols = await options.language
            .get()
            .workspaceSymbols(args.query, { ...query, onServerFailure, ...(file !== undefined ? { file } : {}) });
          count = symbols.length;
          lines = (await visible(symbols, file)).map((symbol) => {
            const name = symbol.containerName ? `${symbol.name} (in ${symbol.containerName})` : symbol.name;
            return `${formatLocation(symbol)} ${clipUtf8(name.replace(/\s+/g, " "), MAX_SYMBOL_NAME_BYTES)}`;
          });
        } else {
          const at = await position("code_nav", args, cwd, options);
          if (typeof at === "string") return fail(at);
          const language = options.language.get();
          if (operation === "hover") {
            const text = (await language.hover(at, { signal }))?.text;
            return textResult("code_nav", toolCallId, text ? clipUtf8(text, MAX_HOVER_BYTES) : "No hover information.");
          }
          const found = await (operation === "definition" ? language.definitions(at, query) : language.references(at, query));
          count = found.length;
          lines = (await visible(found, at.file)).map(formatLocation);
        }
        const notes = [
          ...(lines.length === 0 ? ["No results."] : []),
          ...(count >= DEFAULT_MAX_LSP_RESULTS_PER_QUERY ? [`(only the first ${count} results)`] : []),
          ...(omitted > 0 ? [`(${omitted} locations outside the workspace omitted)`] : []),
          ...(hidden > 0 ? [`(${hidden} locations in protected files omitted)`] : []),
          ...failures,
        ];
        return textResult("code_nav", toolCallId, [...new Set(lines), ...notes].join("\n"));
      } catch (error) {
        return fail(`code_nav: ${errorMessage(error)}`);
      }
    },
  };
}

export function createRenameSymbolTool(cwd: string, options: RenameSymbolToolOptions): ToolDefinition {
  return {
    name: "rename_symbol",
    kind: "edit",
    effect: CODING_LOCAL_EFFECT,
    effects: ["write"],
    description:
      "Rename the symbol at path, line and column (1-based) in every file that uses it, through the language server. All files are written, or none.",
    parameters: {
      type: "object",
      properties: { ...POSITION_PROPERTIES, newName: { type: "string", minLength: 1, maxLength: 256 } },
      required: ["path", "line", "column", "newName"],
      additionalProperties: false,
    } as JsonObject,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const { toolCallId, signal } = context;
      const fail = (message: string) => errorResult("rename_symbol", toolCallId, message);
      try {
        const at = await position("rename_symbol", args, cwd, options);
        if (typeof at === "string") return fail(at);
        const edit = await options.language.get().prepareRename({ ...at, newName: args.newName as string }, { signal });
        if (edit.edits.length === 0) return fail("rename_symbol: the language server found nothing to rename there; nothing was written.");

        const targets: (TextEditTarget & { file: string })[] = [];
        let ask: string | undefined;
        for (const [file, edits] of editsByFile(edit)) {
          const verdict = await options.checkWrite(options.language.absolute(file));
          if (!verdict.inside) return fail(`rename_symbol: ${file} is outside the coding roots; nothing was written.`);
          const { match } = verdict;
          if (match?.decision === "deny")
            return fail(`rename_symbol: ${file} is a protected path (${match.pattern}) that may not be written; nothing was written.`);
          if (match) ask ??= `${file} is a protected path (${match.pattern})`;
          targets.push({ file, path: verdict.path, edits });
        }
        if (ask !== undefined)
          return fail(
            `rename_symbol: ${ask}, so this rename needs approval, which rename_symbol cannot ask for. Nothing was written; make the edits with edit or write instead.`,
          );

        await writeTextEdits(context, targets, readPathSetFor(options.readPathSet, context.sessionId));
        for (const { path } of targets) options.onEvent?.({ type: "file_changed", path, op: "edit", toolCallId });
        const lines = targets.map(({ file, edits }) => `${file} (${edits.length})`);
        return {
          ...textResult(
            "rename_symbol",
            toolCallId,
            `Renamed to ${args.newName}: ${edit.edits.length} edit(s) in ${targets.length} file(s):\n${lines.join("\n")}`,
          ),
          metadata: { files: targets.map(({ path, edits }) => ({ path, edits: edits.length })) },
        };
      } catch (error) {
        return fail(`rename_symbol: ${errorMessage(error)}`);
      }
    },
  };
}
