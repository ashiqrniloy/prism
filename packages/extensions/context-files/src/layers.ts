import { type FileHandle, open, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { PermissionPolicy, SystemPromptContribution, TrustPolicy } from "@arnilo/prism";
import { assertPermission, isTrusted } from "@arnilo/prism";
import { DEFAULT_MAX_LAYER_BYTES } from "./config.js";

/** Options for the layer reader. `workspaceRoot` gates the `AGENTS.md` files (project source);
 *  `SYSTEM.md` files inside `workspaceRoot` are gated the same way, while a `globalRoot` file is
 *  user-owned and its presence is the user's explicit choice. */
export interface ContextFileLayerOptions {
  readonly workspaceRoot?: string;
  readonly globalRoot?: string;
  /** Bytes per layer before truncation. Default 65,536. */
  readonly maxLayerBytes?: number;
  readonly onTruncate?: (path: string, size: number, omitted: number) => void;
  /** Single `AGENTS.md` override path (still `source: "app"`, still trust-gated). */
  readonly agentsMdPath?: string;
  /** Multiple `AGENTS.md` override paths, applied in order. */
  readonly agentsMdPaths?: readonly string[];
  /** Optional per-index fallback for `agentsMdPaths`: used only when that `AGENTS.md` is absent. */
  readonly agentsMdFallbackPaths?: readonly (string | undefined)[];
  /** Single `SYSTEM.md` override path (still `source: "user"`). */
  readonly systemMdPath?: string;
  /** Multiple `SYSTEM.md` paths, applied in order. */
  readonly systemMdPaths?: readonly string[];
  /** Mode for the SYSTEM.md layers. Defaults to `"append"`. */
  readonly systemMdMode?: "append" | "replace";
  readonly trust?: TrustPolicy;
  readonly permission?: PermissionPolicy;
  /** Called for every file the trust gate skipped, so a host can report it. */
  readonly onSkip?: (path: string) => void;
}

/** The layers plus the mtimes of every candidate path (a missing file records `undefined`),
 *  which is what a caller needs to cache the result and re-check freshness without re-reading. */
export interface ContextFileLayersResult {
  readonly layers: readonly SystemPromptContribution[];
  readonly mtimes: ReadonlyMap<string, number | undefined>;
}

/**
 * Read the standard prompt files as {@link SystemPromptContribution} layers, `SYSTEM.md` first
 * (`source: "user"`) then every `AGENTS.md` / explicit file (`source: "app"`). The final order is
 * enforced by `composeSystemPrompt`'s source rank, so input order only breaks ties.
 *
 * No roots and no explicit paths returns `[]` without any filesystem access, so a standalone SDK
 * agent keeps working unchanged. No `readdir`, no scan, no
 * `import()`.
 */
export async function resolveContextFileLayers(options: ContextFileLayerOptions = {}): Promise<ContextFileLayersResult> {
  const limit = options.maxLayerBytes ?? DEFAULT_MAX_LAYER_BYTES;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("maxLayerBytes must be a positive integer");
  const mtimes = new Map<string, number | undefined>();
  const layers: SystemPromptContribution[] = [];
  const read = async (path: string, source: "user" | "app", id: string) => {
    const layer = await readLayer(path, options, limit, source, id, mtimes);
    if (layer) layers.push(layer);
  };

  const systemPaths =
    options.systemMdPaths ??
    (options.systemMdPath !== undefined
      ? [options.systemMdPath]
      : options.globalRoot !== undefined
        ? [join(options.globalRoot, ".prism", "agent", "SYSTEM.md")]
        : []);
  for (const [index, path] of systemPaths.entries()) {
    await read(path, "user", `system-md${index === 0 ? "" : `-${index}`}`);
  }

  const agentsPaths =
    options.agentsMdPaths ??
    (options.agentsMdPath !== undefined
      ? [options.agentsMdPath]
      : options.workspaceRoot !== undefined
        ? [join(options.workspaceRoot, "AGENTS.md")]
        : []);
  for (const [index, path] of agentsPaths.entries()) {
    const fallback = options.agentsMdFallbackPaths?.[index];
    const chosen = fallback === undefined ? path : await chooseAgentPath(path, fallback, mtimes);
    await read(chosen, "app", `agents-md${index === 0 ? "" : `-${index}`}`);
  }

  return { layers, mtimes };
}

/** The pair every candidate directory contributes: `AGENTS.md`, with `CLAUDE.md` as fallback. */
export function agentFileCandidates(directory: string): readonly [string, string] {
  return [join(directory, "AGENTS.md"), join(directory, "CLAUDE.md")];
}

/** Prefer `AGENTS.md`; use `CLAUDE.md` only when the primary file is absent. Both mtimes are
 *  recorded, so a later AGENTS.md creation or a CLAUDE.md edit still invalidates the cache. */
async function chooseAgentPath(primary: string, fallback: string, mtimes: Map<string, number | undefined>): Promise<string> {
  const primaryMtime = await mtime(primary);
  mtimes.set(primary, primaryMtime);
  if (primaryMtime !== undefined) return primary;
  mtimes.set(fallback, await mtime(fallback));
  return fallback;
}

/** The layers only — the shape a host library wants when it composes the prompt itself. */
export async function readContextFileLayers(options: ContextFileLayerOptions = {}): Promise<readonly SystemPromptContribution[]> {
  return (await resolveContextFileLayers(options)).layers;
}

async function readLayer(
  path: string,
  options: ContextFileLayerOptions,
  limit: number,
  source: "user" | "app",
  id: string,
  mtimes: Map<string, number | undefined>,
): Promise<SystemPromptContribution | undefined> {
  // The gate applies to project files (inside workspaceRoot). A user-owned file outside it — the
  // global SYSTEM.md — is loaded without a project trust check.
  if (options.workspaceRoot === undefined || isInside(path, options.workspaceRoot)) {
    if (!(await isTrusted(options.trust, { kind: "project", target: path }))) {
      options.onSkip?.(path);
      return undefined;
    }
  }
  mtimes.set(path, await mtime(path));
  await assertPermission(options.permission, { kind: "resource", action: "load", target: path });
  const file = await readBounded(path, limit);
  if (!file) return undefined;
  let text: string;
  if (file.size > limit) {
    const end = file.bytes.lastIndexOf(10, limit - 1) + 1;
    const omitted = file.size - end;
    text = `${file.bytes.toString("utf8", 0, end)}[truncated: ${omitted} bytes omitted from ${basename(path)}]`;
    options.onTruncate?.(path, file.size, omitted);
  } else {
    text = file.bytes.toString("utf8");
  }
  const mode = source === "user" ? (options.systemMdMode ?? "append") : "append";
  return { id, source, mode, text };
}

function isInside(target: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(target));
  return !rel.startsWith("..") && !isAbsolute(rel);
}

async function mtime(path: string): Promise<number | undefined> {
  try {
    // Millisecond precision: matches what a caller setting an mtime with `utimes` can express.
    return (await stat(path)).mtime.getTime();
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { readonly code?: unknown }).code === "ENOENT";
}

/** Current mtime of a candidate path (`undefined` when missing) — the cache freshness probe. */
export async function readFileMtime(path: string): Promise<number | undefined> {
  return await mtime(path);
}

/** Read one extra byte to detect overflow even if a file grows after the initial probe. */
export async function readBounded(path: string, limit: number): Promise<{ bytes: Buffer; size: number } | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= limit) {
      const chunk = Buffer.allocUnsafe(Math.min(65_536, limit + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    const size = total > limit ? Math.max(total, (await handle.stat()).size) : total;
    return { bytes: Buffer.concat(chunks, total), size };
  } finally {
    await handle.close();
  }
}
