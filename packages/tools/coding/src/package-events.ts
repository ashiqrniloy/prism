/**
 * The package's lifecycle events (plan 258 Task 4): the file tools' `file_changed` and
 * `permission_denied` events, published through `prism.events.emit` with root-relative paths. No
 * second event bus: a host observes them as `package.event` with `package: "@arnilo/prism-tools/coding"`.
 */
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { JsonObject } from "@arnilo/prism";
import type { CodingLifecycleEvent } from "./agent/lifecycle-events.js";

/** A file tool changed a file: `{ path, op, toolCallId? }`, `path` relative to its root (`"."` for the root). */
export const CODING_FILE_CHANGED_EVENT = "coding.file_changed";
/** A file tool's execution policy refused a call: `{ reason, toolName, toolCallId?, approvalId? }`. */
export const CODING_PERMISSION_DENIED_EVENT = "coding.permission_denied";

function within(base: string, path: string): string | undefined {
  const rel = relative(base, path);
  if (rel === "") return ".";
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return undefined;
  return rel;
}

/**
 * The `onEvent` listener for the file tools of one cwd. `roots()` is that cwd first, then the extra
 * roots; a path is made relative to the first root that holds it (lexically, then through the
 * root's realpath, since the tools report realpath-resolved paths). A path under no root is not
 * published: the tools never act there, and an absolute host path stays out of the event.
 */
export function createCodingEventListener(
  emit: (name: string, data: JsonObject) => void,
  roots: () => readonly string[],
): (event: CodingLifecycleEvent) => void {
  const real = new Map<string, string>();
  const realOf = (root: string): string => {
    let value = real.get(root);
    if (value === undefined) {
      try {
        value = realpathSync(root);
      } catch {
        value = root;
      }
      real.set(root, value);
    }
    return value;
  };
  const rootRelative = (path: string): string | undefined => {
    for (const raw of roots()) {
      const root = resolve(raw);
      const rel = within(root, path) ?? within(realOf(root), path);
      if (rel !== undefined) return rel;
    }
    return undefined;
  };
  return (event) => {
    if (event.type === "file_changed") {
      const path = rootRelative(event.path);
      if (path === undefined) return;
      emit(CODING_FILE_CHANGED_EVENT, {
        path,
        op: event.op,
        ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
      });
    } else if (event.type === "permission_denied") {
      emit(CODING_PERMISSION_DENIED_EVENT, {
        reason: event.reason,
        toolName: event.toolName,
        ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
        ...(event.approvalId !== undefined ? { approvalId: event.approvalId } : {}),
      });
    }
  };
}
