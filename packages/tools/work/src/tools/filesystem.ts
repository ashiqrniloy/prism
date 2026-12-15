import { isAbsolute } from "node:path";
import { resolveContainedPath } from "@arnilo/prism";
import { WorkToolError } from "../connectors/errors.js";

/** Absolute sandbox root with bounded read/write operations. */
export interface WorkSandboxFilesystem {
  readonly root: string;
  /**
   * Where `root` lives. `"host"` (default): a real host directory, contained by realpath so a
   * symlink in the root cannot carry a path outside it. `"remote"`: a path inside a sandbox or
   * container that does not exist on the host, contained lexically.
   */
  readonly rootKind?: "host" | "remote";
  readFile(path: string, options: { readonly maxBytes: number; readonly signal?: AbortSignal }): Promise<Uint8Array>;
  writeFile(path: string, bytes: Uint8Array, options: { readonly maxBytes: number; readonly signal?: AbortSignal }): Promise<void>;
}

/**
 * Resolve a model-supplied, root-relative path through the kernel contained-path resolver and
 * return the path to operate on. Absolute paths are refused.
 */
export async function resolveSandboxPath(filesystem: WorkSandboxFilesystem, path: string): Promise<string> {
  if (isAbsolute(path)) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "sandbox path must be relative");
  return containSandboxPath(filesystem, path);
}

/**
 * Contain a path (relative to `root`, or an absolute path recorded earlier, such as a draft's
 * `filePath`) under the filesystem root. Every refusal is "path escapes the configured root".
 */
export async function containSandboxPath(filesystem: WorkSandboxFilesystem, path: string): Promise<string> {
  const contained = await resolveContainedPath(path, {
    roots: [filesystem.root],
    links: filesystem.rootKind === "remote" ? "lexical" : "follow",
  });
  if (!contained.ok) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "path escapes the configured root");
  return contained.path;
}
