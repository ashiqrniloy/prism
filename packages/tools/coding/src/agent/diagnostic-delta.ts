/**
 * The diagnostic delta: wraps a tool that changes files so its result ends with the diagnostics the
 * change added and resolved. A wrapper, so the tools know nothing of language servers.
 *
 * "New" is measured against the file's diagnostics before the change. Many servers publish in stages, so a
 * view is only sure once it stood for a while; what an unsure view lacked is listed as maybe older, not as new,
 * and what is missing from one is not called resolved.
 * All waits of a call share one budget, and what arrives later is reported with the session's next
 * change to the file. A server problem never touches the result.
 */
import { stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { ContentBlock, JsonObject, ToolDefinition, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { clipUtf8, ignore } from "@arnilo/prism/util";
import { type CodingToolRootsOptions, resolveToolPath } from "../paths.js";
import { patchPaths, resolvePatchPath } from "./apply-patch.js";
import type { NormalizedDiagnostic } from "./diagnostics.js";
import { formatLocation, type LanguageHandle } from "./language/handle.js";
import { type LanguageIntelligence, LanguageIntelligenceError } from "./language/types.js";
import { DEFAULT_MAX_LSP_DIAGNOSTICS_PER_FILE } from "./limits.js";

/** The tools whose results carry a delta. */
export const DIAGNOSTIC_DELTA_TOOLS: ReadonlySet<string> = new Set(["write", "edit", "apply_patch", "rename_symbol"]);

const MAX_FILES = 16;
const MAX_LINES = 20;
const MAX_LINE_BYTES = 500;
const POLL_MS = 25;
/** Wait after a push server's first publish, for its next stage. */
const QUIET_MS = 150;

interface View {
  readonly diagnostics: readonly NormalizedDiagnostic[];
  /** Complete, as far as the client can know. */
  readonly sure: boolean;
}
/** Each session's last view of each file, by absolute path. Drop a session's entry when it closes. */
export type DiagnosticViews = Map<string, Map<string, View>>;

export interface DiagnosticDeltaOptions extends CodingToolRootsOptions {
  readonly language: LanguageHandle;
  /** Whether a server handles the file. */
  readonly serves: (file: string) => boolean;
  /** The most one call waits, in milliseconds. */
  readonly settleMs: number;
  readonly views: DiagnosticViews;
  /** Told of a server that failed, never of a wait that ran out. */
  readonly onFailure?: (file: string, message: string) => void;
}

/**
 * The file's diagnostics for its current content, as the server has them now. Before a change, a server silent since
 * the last one is taken to stand by its answer; after a change, silence may only mean it is still working.
 */
async function currentView(
  language: LanguageIntelligence,
  file: string,
  signal: AbortSignal,
  acceptSilence: boolean,
): Promise<View | undefined> {
  const { files, provisional } = await language.diagnosticDelta({ files: [file], acceptSilence }, { signal });
  const delta = files[file];
  return delta && { diagnostics: [...delta.added, ...delta.unchanged], sure: !provisional.includes(file) };
}

/**
 * {@link currentView}, waiting for the server; `undefined` when nothing arrived in time. After a change, `seen` is the
 * view before it: an unsure view that lacks some of `seen` may be a first stage, so the rest is waited for.
 */
async function settledView(language: LanguageIntelligence, file: string, signal: AbortSignal, seen?: View): Promise<View | undefined> {
  let view: View | undefined;
  const look = () => currentView(language, file, signal, seen === undefined);
  try {
    view = await look();
    while (view === undefined) {
      await sleep(POLL_MS, undefined, { signal });
      view = await look();
    }
    if (!view.sure) {
      await sleep(QUIET_MS, undefined, { signal });
      view = (await look()) ?? view;
    }
    while (seen && !view.sure && beyond(seen, view).length > 0) {
      await sleep(POLL_MS, undefined, { signal });
      view = (await look()) ?? view;
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  return view;
}

/** What `next` has beyond `previous`. Lines are not compared: an edit moves every diagnostic below it. */
function beyond({ diagnostics: next }: View, { diagnostics: previous }: View): NormalizedDiagnostic[] {
  const identity = ({ severity, source, code, message }: NormalizedDiagnostic) => JSON.stringify([severity, source, code, message]);
  const place = (d: NormalizedDiagnostic) => `${d.line}:${d.character}:${identity(d)}`;
  const places = new Set(previous.map(place));
  const left = new Map<string, number>();
  for (const d of previous) left.set(identity(d), (left.get(identity(d)) ?? 0) + 1);
  // Those that did not move are matched first, so of two equal messages the new one is named.
  return [...next]
    .sort((a, b) => Number(places.has(place(b))) - Number(places.has(place(a))))
    .filter((d) => {
      const count = left.get(identity(d)) ?? 0;
      left.set(identity(d), count - 1);
      return count <= 0;
    });
}

function changedPaths(result: ToolResult): string[] {
  const metadata = (result.metadata ?? {}) as { path?: unknown; files?: readonly { path?: unknown; op?: unknown }[] };
  return (Array.isArray(metadata.files) ? metadata.files : [metadata]).flatMap((file) =>
    typeof file.path === "string" && file.op !== "delete" ? [file.path] : [],
  );
}

function withText(result: ToolResult, text: string): ToolResult {
  const content = [...(result.content ?? [])];
  const last = content[content.length - 1];
  const block: ContentBlock = { type: "text", text: last?.type === "text" ? `${last.text}\n${text}` : text };
  return { ...result, content: last?.type === "text" ? [...content.slice(0, -1), block] : [...content, block] };
}

export function withDiagnosticDelta(tool: ToolDefinition, cwd: string, options: DiagnosticDeltaOptions): ToolDefinition {
  /** Run `each` on the served files within `budgetMs`; returns the milliseconds used. */
  async function forFiles(
    paths: readonly string[],
    budgetMs: number,
    signal: AbortSignal | undefined,
    each: (path: string, file: string, signal: AbortSignal) => Promise<void>,
  ): Promise<number> {
    const started = performance.now();
    const deadline = AbortSignal.timeout(Math.max(1, Math.ceil(budgetMs)));
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const files = [...new Set(paths)].flatMap((path) => {
      const file = options.language.file(path);
      return file !== undefined && options.serves(file) ? [{ path, file }] : [];
    });
    await Promise.all(
      files.slice(0, MAX_FILES).map(({ path, file }) =>
        each(path, file, bounded).catch((error) => {
          if (!bounded.aborted && error instanceof LanguageIntelligenceError && error.code === "ERR_PRISM_LSP_SERVER")
            options.onFailure?.(file, error.message);
        }),
      ),
    );
    return performance.now() - started;
  }

  /** The files the arguments name. `rename_symbol` learns the others from the server, too late for a first view of them. */
  async function argumentPaths(args: JsonObject): Promise<string[]> {
    const inputs = tool.name === "apply_patch" ? patchPaths(args.patch) : [args.path];
    const paths: string[] = [];
    for (const input of inputs.slice(0, MAX_FILES)) {
      if (typeof input !== "string" || input === "") continue;
      const containment = { roots: options.roots, links: "follow" } as const;
      const resolved = await (tool.name === "apply_patch"
        ? resolvePatchPath(input, cwd, containment)
        : resolveToolPath(tool.name, input, cwd, containment));
      if (resolved.ok) paths.push(resolved.path);
    }
    return paths;
  }

  return {
    ...tool,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const { sessionId, signal } = context;
      let views = options.views.get(sessionId);
      if (views === undefined) {
        views = new Map();
        options.views.set(sessionId, views);
      }
      const known = views;
      /** What a settled server says before the change, for files this session saw only an unsure view of. */
      const before = new Map<string, View>();
      let used = 0;
      try {
        const language = options.language.get();
        const unsure = (await argumentPaths(args)).filter((path) => !known.get(path)?.sure);
        used = await forFiles(unsure, options.settleMs, signal, async (path, file, bounded) => {
          const missing = await stat(path).then(
            () => false,
            (error: NodeJS.ErrnoException) => error.code === "ENOENT",
          );
          if (known.has(path)) {
            const view = missing ? undefined : await currentView(language, file, bounded, true);
            if (view?.sure) before.set(path, view);
            return;
          }
          const view = missing ? { diagnostics: [], sure: true } : await settledView(language, file, bounded);
          if (view) known.set(path, view);
        });
      } catch (error) {
        ignore("the change itself must not depend on a language server")(error);
      }

      const result = await tool.execute(args, context);
      if (result.error !== undefined) return result;
      const changed = changedPaths(result);
      // A file changed before any view of it: whatever the server says later has not been shown yet.
      for (const path of changed) if (!known.has(path)) known.set(path, { diagnostics: [], sure: false });
      if (used >= options.settleMs) return result;
      try {
        const language = options.language.get();
        const added: NormalizedDiagnostic[] = [];
        const older: NormalizedDiagnostic[] = [];
        let resolved = 0;
        let unreported = 0;
        await forFiles(changed, options.settleMs - used, signal, async (path, file, bounded) => {
          const seen = known.get(path) as View;
          const view = await settledView(language, file, bounded, seen);
          // Without an answer, `seen` no longer says how the file is before the next change.
          known.set(path, view ?? { ...seen, sure: false });
          if (view === undefined) return;
          // A view cut at the cap misses old diagnostics, which would come back as new ones.
          const cut = ({ diagnostics }: View) => diagnostics.length >= DEFAULT_MAX_LSP_DIAGNOSTICS_PER_FILE;
          const previous = before.get(path) ?? seen;
          if (cut(previous)) return;
          const fresh = previous.sure ? beyond(view, previous) : [];
          added.push(...fresh);
          older.push(...beyond(view, seen).filter((d) => !fresh.includes(d)));
          if (cut(view)) return;
          const missing = beyond(seen, view).length;
          if (view.sure) resolved += missing;
          else unreported += missing;
        });
        const heads = [
          ...(added.length > 0 || resolved > 0 ? [`Diagnostics: +${added.length} new, -${resolved} resolved`] : []),
          ...(unreported > 0 ? [`Diagnostics: ${unreported} no longer reported so far`] : []),
          ...(older.length > 0 ? [`Diagnostics: ${older.length} that may be older than this change`] : []),
        ];
        if (heads.length === 0) return result;
        const order = (a: NormalizedDiagnostic, b: NormalizedDiagnostic) =>
          a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.character - b.character;
        const all = [...added.sort(order), ...older.sort(order)];
        const lines = all
          .slice(0, MAX_LINES)
          .map((d) => clipUtf8(`${formatLocation(d)} ${d.severity} ${d.message.replace(/\s+/g, " ")}`, MAX_LINE_BYTES));
        if (all.length > MAX_LINES) lines.push(`(${all.length - MAX_LINES} more)`);
        return withText(result, [...heads, ...lines].join("\n"));
      } catch (error) {
        ignore("the change is done; its result stands without a delta")(error);
        return result;
      }
    },
  };
}
