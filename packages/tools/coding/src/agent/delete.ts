import { lstat, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import type { JsonObject, ToolDefinition, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { type CodingToolRootsOptions, linksFor, type ReadRootsFn, resolveToolPath } from "../paths.js";
import { CODING_LOCAL_EFFECT } from "./effects.js";
import type { ExecutionPolicy } from "./execution-policy.js";
import { enforceExecutionPolicy } from "./execution-policy.js";
import { mutate, withFileMutationQueue } from "./file-mutation-queue.js";
import type { CodingLifecycleEvent } from "./lifecycle-events.js";
import { type CodingArgCeilings, resolveCodingArgCeilings, validateCodingLimit } from "./limits.js";
import { type ReadPathSetSource, readPathSetFor } from "./read-path-set.js";

export interface MutationStat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  size: number;
}

export interface DeleteOperations {
  lstat: (absolutePath: string, options?: { signal?: AbortSignal }) => Promise<MutationStat>;
  unlink: (absolutePath: string, options?: { signal?: AbortSignal }) => Promise<void>;
  rmdir: (absolutePath: string, options?: { signal?: AbortSignal }) => Promise<void>;
  readdir: (absolutePath: string, options?: { signal?: AbortSignal }) => Promise<readonly string[]>;
}

export interface DeleteToolOptions extends CodingToolRootsOptions {
  executionPolicy?: ExecutionPolicy;
  operations?: DeleteOperations;
  /** Optional consumer-gated lifecycle listener (file_changed / permission_denied). */
  onEvent?: (event: CodingLifecycleEvent) => void;
  /** The session's read record; a deleted file is dropped from it. */
  readPathSet?: ReadPathSetSource;
  /** Recursive-delete fan-out when the model sets no `maxEntries`. Default 10,000. */
  maxEntries?: number;
  /** Ceiling on the model's `maxEntries` (`recursiveDeleteEntries`, default 100,000; plan 239 Task 5). */
  ceilings?: CodingArgCeilings;
  /**
   * Read-only roots (skill directories) that `delete` refuses as a target, like `cwd` and `roots`
   * (plan 258 Task 4). `delete` never acts outside `cwd` and `roots`.
   */
  readRoots?: ReadRootsFn;
}

/** The refusal for a target that is a workspace root: `cwd`, an extra root, or a skill root. */
export const DELETE_ROOT_DENIED = "delete denied: path is a workspace root";

/** Per-call recursive-delete fan-out when neither the model nor the host sets one. */
export const DEFAULT_MAX_RECURSIVE_DELETE_ENTRIES = 10_000;

const defaultDeleteOperations: DeleteOperations = {
  lstat: async (path) => {
    const st = await lstat(path);
    return {
      isFile: () => st.isFile(),
      isDirectory: () => st.isDirectory(),
      isSymbolicLink: () => st.isSymbolicLink(),
      size: st.size,
    };
  },
  unlink: (path) => unlink(path).then(() => {}),
  rmdir: (path) => rmdir(path).then(() => {}),
  readdir: (path) => readdir(path),
};

function errorResult(toolCallId: string, message: string): ToolResult {
  return {
    toolCallId,
    name: "delete",
    content: [{ type: "text", text: message }],
    error: { message },
  };
}

export function createDeleteTool(cwd: string, options?: DeleteToolOptions): ToolDefinition {
  const ceilings = resolveCodingArgCeilings(options?.ceilings);
  const defaultMaxEntries = validateCodingLimit("maxEntries", options?.maxEntries ?? DEFAULT_MAX_RECURSIVE_DELETE_ENTRIES);
  const ops = options?.operations ?? defaultDeleteOperations;
  const containment = { roots: options?.roots, links: linksFor(options?.operations) };
  // A nested root (a worktree or skill directory inside `cwd`) resolves relative to the outer root,
  // so each root is compared by its own resolved path too.
  const isRoot = async (target: string, context: ToolExecutionContext): Promise<boolean> => {
    const roots = [cwd, ...(options?.roots ?? []), ...(options?.readRoots?.({ sessionId: context.sessionId }) ?? [])];
    for (const root of roots) {
      const lexical = resolve(root);
      if (target === lexical) return true;
      if (containment.links === "follow" && target === (await realpath(lexical).catch(() => lexical))) return true;
    }
    return false;
  };

  return {
    name: "delete",
    kind: "delete",
    effect: CODING_LOCAL_EFFECT,
    effects: ["write"],
    description:
      "High-risk: permanently delete a single file or empty directory in the workspace. Non-empty directories are rejected unless recursive: true (opt-in per call; recursive refuses symlinked-directory traversal and enforces a per-call fan-out cap, default 10,000 entries). No trash/recycle — host undo is not automatic. Prefer edit/write when content can be fixed in place.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the file, empty directory, or (with recursive: true) directory tree to delete (relative or absolute)",
        },
        recursive: {
          type: "boolean",
          description:
            "Opt-in per-call recursive directory delete (default false). Symlink children are unlinked as links, never followed; fan-out capped.",
        },
        maxEntries: {
          type: "number",
          description: `Per-call recursive fan-out cap (default ${defaultMaxEntries}, max ${ceilings.recursiveDeleteEntries})`,
        },
      },
      required: ["path"],
      additionalProperties: false,
    } as JsonObject,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const toolCallId = context.toolCallId;
      const path = typeof args.path === "string" ? args.path : "";
      const recursive = args.recursive === true;
      let maxEntries = defaultMaxEntries;
      if (args.maxEntries !== undefined) {
        const raw = args.maxEntries as number;
        if (!Number.isInteger(raw) || raw < 1 || raw > ceilings.recursiveDeleteEntries) {
          return errorResult(toolCallId, `maxEntries must be an integer between 1 and ${ceilings.recursiveDeleteEntries}`);
        }
        maxEntries = raw;
      }
      if (path.length === 0) {
        return errorResult(toolCallId, "path is required and must be a non-empty string.");
      }

      try {
        // A link is deleted as the link (`final: "nofollow"`), never its target.
        const resolved = await resolveToolPath("delete", path, cwd, containment, { final: "nofollow", mustExist: true });
        if (!resolved.ok) {
          return errorResult(toolCallId, resolved.reason === "not_found" ? `No such file or directory: ${path}` : resolved.message);
        }
        const absolutePath = resolved.path;
        if (resolved.relative === "" || (await isRoot(absolutePath, context))) return errorResult(toolCallId, DELETE_ROOT_DENIED);

        const policyCheck = await enforceExecutionPolicy(
          options?.executionPolicy,
          {
            kind: "delete",
            operation: "delete",
            paths: [absolutePath],
            risk: "high",
            metadata: { sessionId: context.sessionId, runId: context.runId, signal: context.signal },
          },
          toolCallId,
          "delete",
          (denied) => options?.onEvent?.({ type: "permission_denied", ...denied }),
        );
        if (!policyCheck.allowed) return policyCheck.result;
        const allowedPath = policyCheck.action.paths?.[0] ?? absolutePath;

        return await withFileMutationQueue(allowedPath, async () => {
          if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");

          let st: MutationStat;
          try {
            st = await ops.lstat(allowedPath, { signal: context.signal });
          } catch (error) {
            const err = error as NodeJS.ErrnoException;
            if (err.code === "ENOENT") return errorResult(toolCallId, `No such file or directory: ${path}`);
            const message = error instanceof Error ? error.message : String(error);
            return errorResult(toolCallId, message);
          }

          if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");

          const unlinkFile = (path: string) =>
            mutate(context, { path }, async () => {
              await ops.unlink(path, { signal: context.signal });
              readPathSetFor(options?.readPathSet, context.sessionId)?.delete(path);
            });
          if (st.isFile() || st.isSymbolicLink()) {
            await unlinkFile(allowedPath);
            options?.onEvent?.({ type: "file_changed", path: allowedPath, op: "delete", toolCallId });
            return {
              toolCallId,
              name: "delete",
              content: [{ type: "text", text: `Successfully deleted ${allowedPath}` }],
              metadata: { path: allowedPath, kind: st.isSymbolicLink() ? "symlink" : "file", bytes: st.size },
            };
          }

          if (st.isDirectory()) {
            const entries = await ops.readdir(allowedPath, { signal: context.signal });
            if (entries.length > 0 && !recursive) {
              return errorResult(
                toolCallId,
                `Directory is not empty: ${path}. Recursive delete is not supported (set recursive: true to opt in per call).`,
              );
            }
            if (entries.length === 0) {
              await ops.rmdir(allowedPath, { signal: context.signal });
              options?.onEvent?.({ type: "file_changed", path: allowedPath, op: "delete", toolCallId });
              return {
                toolCallId,
                name: "delete",
                content: [{ type: "text", text: `Successfully deleted empty directory ${allowedPath}` }],
                metadata: { path: allowedPath, kind: "directory" },
              };
            }

            // Recursive delete: iterative post-order walk. Symlink children are
            // UNLINKED as links and never followed — a symlinked directory can
            // never drag the deletion outside the workspace root. The walk counts
            // every entry against the per-call fan-out cap and checks the abort
            // signal per entry; exceeding the cap stops with an error naming it.
            const stack: Array<{ dir: string }> = [{ dir: allowedPath }];
            const dirs: string[] = [allowedPath];
            let count = 0;
            while (stack.length > 0) {
              if (context.signal?.aborted) {
                return errorResult(toolCallId, `Operation aborted after deleting ${count} entries`);
              }
              const frame = stack.pop();
              if (frame === undefined) break;
              const { dir } = frame;
              const children = await ops.readdir(dir, { signal: context.signal });
              for (const child of children) {
                count++;
                if (count > maxEntries) {
                  return errorResult(
                    toolCallId,
                    `Recursive delete exceeded the per-call fan-out cap of ${maxEntries} entries after deleting ${count - 1} entries; nothing beyond the cap was touched.`,
                  );
                }
                const childPath = `${dir}/${child}`;
                const childStat = await ops.lstat(childPath, { signal: context.signal });
                if (childStat.isDirectory()) {
                  dirs.push(childPath);
                  stack.push({ dir: childPath });
                } else {
                  await unlinkFile(childPath);
                  options?.onEvent?.({ type: "file_changed", path: childPath, op: "delete", toolCallId });
                }
              }
            }
            // Remove directories deepest-first, then the root directory itself.
            for (let i = dirs.length - 1; i >= 0; i--) {
              if (context.signal?.aborted) {
                return errorResult(toolCallId, `Operation aborted after deleting ${count} entries`);
              }
              await ops.rmdir(dirs[i], { signal: context.signal });
              options?.onEvent?.({ type: "file_changed", path: dirs[i], op: "delete", toolCallId });
            }
            return {
              toolCallId,
              name: "delete",
              content: [{ type: "text", text: `Successfully deleted ${allowedPath} (${count} entries)` }],
              metadata: { path: allowedPath, kind: "directory", recursive: true, entriesDeleted: count },
            };
          }

          return errorResult(toolCallId, `Unsupported file type: ${path}`);
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return errorResult(toolCallId, message);
      }
    },
  };
}
