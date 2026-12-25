/**
 * `diagnostics` tool: the host-configured language server's diagnostics for one file, as
 * `path:line:col severity message`. Opt-in — no `language.servers` config means no tool and no
 * server process. Commands come from host config only; the model supplies a path.
 */

import type { JsonObject, ToolDefinition, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { resolveToolPath } from "../paths.js";
import { resolveDiagnosticsLimits } from "./diagnostics.js";
import { CODING_OBSERVATION_EFFECT } from "./effects.js";
import type { ExecutionPolicy } from "./execution-policy.js";
import { createLanguageHandle, formatLocation, type LanguageHandle } from "./language/handle.js";
import { languageIdForPath } from "./language/intelligence.js";
import type { LanguageIntelligence, LanguageServerSpec } from "./language/types.js";

/** How long a push-only server gets to publish after the document opens. */
const DIAGNOSTICS_SETTLE_MS = 500;
const DIAGNOSTICS_POLL_MS = 25;

export interface DiagnosticsToolOptions {
  /** Host-configured servers, keyed by name. The model never supplies `command`. */
  readonly servers: Readonly<Record<string, LanguageServerSpec>>;
  /** Policy for server-initiated edits. Diagnostics reads; a rename never runs from this tool. */
  readonly policy?: ExecutionPolicy;
  readonly maxDiagnosticsPerFile?: number;
  readonly maxMessageBytes?: number;
  /** Called once per server that fails to start, so the host can warn without failing the run. */
  readonly onServerFailure?: (server: string, message: string) => void;
  /** Servers shared with other tools of the same `cwd` and `servers`. Default: the tool's own. */
  readonly language?: LanguageHandle;
}

/** The tool plus the handle that stops its servers (agent dispose, last session closed). */
export interface DiagnosticsToolHandle {
  readonly tool: ToolDefinition;
  /** Stops every language server; the next call starts them again. Idempotent. */
  dispose(): Promise<void>;
}

function errorResult(toolCallId: string, message: string): ToolResult {
  return {
    toolCallId,
    name: "diagnostics",
    content: [{ type: "text", text: message }],
    error: { message },
  };
}

export function serverNameForFile(servers: Readonly<Record<string, LanguageServerSpec>>, file: string): string | undefined {
  const languageId = languageIdForPath(file);
  for (const [name, spec] of Object.entries(servers)) {
    if (spec.languages.includes(languageId)) return name;
  }
  return undefined;
}

/** The fields both the LSP view and the normalized delta carry. */
interface DiagnosticLine {
  readonly file: string;
  readonly line: number;
  readonly character: number;
  readonly severity: string;
  readonly message: string;
}

function formatDiagnostic(diagnostic: DiagnosticLine): string {
  return `${formatLocation(diagnostic)} ${diagnostic.severity} ${diagnostic.message}`;
}

export function createDiagnosticsTool(cwd: string, options: DiagnosticsToolOptions): DiagnosticsToolHandle {
  const limits = resolveDiagnosticsLimits({
    maxDiagnosticsPerFile: options.maxDiagnosticsPerFile,
    maxMessageBytes: options.maxMessageBytes,
  });
  const servers = options.servers;
  const warned = new Set<string>();
  const language = options.language ?? createLanguageHandle(cwd, options);

  const tool: ToolDefinition = {
    name: "diagnostics",
    kind: "search",
    effect: CODING_OBSERVATION_EFFECT,
    effects: ["read"],
    description: `Report the language server's diagnostics for one file as "path:line:col severity message" (1-based line and column). Servers are configured by the host; the first call for a language starts its server, and a server that fails to start is reported as a tool error. Use it after an edit to check the file you just wrote. Caps the diagnostic count and message length.`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file to check" },
      },
      required: ["path"],
      additionalProperties: false,
    } as JsonObject,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const toolCallId = context.toolCallId;
      if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");
      const input = typeof args.path === "string" ? args.path : "";
      if (input.length === 0) return errorResult(toolCallId, "path is required and must be a non-empty string.");
      const resolved = await resolveToolPath("diagnostics", input, cwd, { links: "follow" });
      if (!resolved.ok) return errorResult(toolCallId, resolved.message);
      const file = language.file(resolved.path);
      if (file === undefined) return errorResult(toolCallId, `path escapes workspace root: ${input}`);

      const server = serverNameForFile(servers, file);
      let lang: LanguageIntelligence;
      try {
        lang = language.get();
      } catch (error) {
        return errorResult(toolCallId, error instanceof Error ? error.message : String(error));
      }

      try {
        // didOpen/didChange first: push servers publish only after the document is known.
        await lang.syncDocument(file, { signal: context.signal });
        const current = async (): Promise<readonly DiagnosticLine[]> => {
          const entry = (await lang.diagnosticDelta({ files: [file] }, { signal: context.signal })).files[file];
          return entry === undefined ? [] : [...entry.added, ...entry.unchanged];
        };
        let diagnostics = await current();
        const deadline = Date.now() + DIAGNOSTICS_SETTLE_MS;
        while (diagnostics.length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, DIAGNOSTICS_POLL_MS));
          diagnostics = await current();
        }
        // Nothing for the current version in time: what the server last published is the best there is.
        if (diagnostics.length === 0) diagnostics = await lang.diagnostics(file, { signal: context.signal });
        if (diagnostics.length === 0) {
          return { toolCallId, name: "diagnostics", content: [{ type: "text", text: `No diagnostics for ${input}.` }] };
        }
        const kept = [...diagnostics].sort((a, b) => a.line - b.line || a.character - b.character || a.message.localeCompare(b.message));
        const shown = kept.slice(0, limits.maxDiagnosticsPerFile);
        const lines = shown.map(formatDiagnostic);
        const more = kept.length - shown.length;
        if (more > 0) lines.push(`(… ${more} more diagnostics)`);
        return {
          toolCallId,
          name: "diagnostics",
          content: [{ type: "text", text: lines.join("\n") }],
          value: { file: input, diagnostics: shown.length, truncated: more > 0 },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A server that cannot start is a host-config problem: name it once, never fail the run.
        const name = server ?? "language server";
        if (server !== undefined && !warned.has(server) && !message.includes("No host server registered")) {
          warned.add(server);
          options.onServerFailure?.(server, message);
        }
        return errorResult(toolCallId, `language server "${name}": ${message}`);
      }
    },
  };

  return { tool, dispose: () => language.dispose() };
}
