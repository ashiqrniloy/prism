import { stat } from "node:fs/promises";
import { sep } from "node:path";
import type { JsonObject, OwnershipScope, ToolExecutionContext } from "@arnilo/prism";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";

/** A file's size and modification time. A backend without modification times leaves `mtimeMs` out; then only sizes are compared. */
export interface FileStat {
  readonly size: number;
  readonly mtimeMs?: number;
}

export const hostFileStat = async (path: string): Promise<FileStat> => {
  const { size, mtimeMs } = await stat(path);
  return { size, mtimeMs };
};

/** Paths one session has read or written, with each file as it then was (host-owned). */
export interface ReadPathSet {
  has(path: string): boolean;
  /** Record a path, replacing its earlier entry. An entry without `stat` counts as read and is never stale. */
  add(path: string, stat?: FileStat): void;
  stat(path: string): FileStat | undefined;
  delete(path: string): void;
  list(): readonly string[];
  clear(): void;
}

/** Entries one set keeps; the oldest goes first. */
export const MAX_READ_PATHS = 4096;

export function createReadPathSet(): ReadPathSet {
  const paths = new Map<string, FileStat | undefined>();
  return {
    has(path) {
      return paths.has(path);
    },
    add(path, stat) {
      paths.delete(path);
      paths.set(path, stat);
      if (paths.size > MAX_READ_PATHS) paths.delete(paths.keys().next().value as string);
    },
    stat(path) {
      return paths.get(path);
    },
    delete(path) {
      paths.delete(path);
    },
    list() {
      return [...paths.keys()];
    },
    clear() {
      paths.clear();
    },
  };
}

/**
 * Where the read tool records a path and the tools that write look it up: one set, or one per session
 * (the package keeps a set per session and drops it on `session.closed`; plan 258 Task 4).
 */
export type ReadPathSetSource = ReadPathSet | ((sessionId: string) => ReadPathSet);

/** The set for one call's session. */
export function readPathSetFor(source: ReadPathSetSource | undefined, sessionId: string): ReadPathSet | undefined {
  return typeof source === "function" ? source(sessionId) : source;
}

export interface ReadBeforeWriteOptions {
  requireReadBeforeWrite?: boolean;
  /** `"refuse"`: refuse a file that changed since `readPathSet` recorded it. The `read` tool needs the same value. Default `"off"`. */
  staleWrites?: "refuse" | "off";
  readPathSet?: ReadPathSetSource;
}

/** The `force` argument, present only when a guard is on. */
export function forceProperty(options: ReadBeforeWriteOptions | undefined): JsonObject {
  const guards = [
    ...(options?.requireReadBeforeWrite === true ? ["read-before-write"] : []),
    ...(options?.staleWrites === "refuse" ? ["stale-write"] : []),
  ];
  if (guards.length === 0) return {};
  const unseen = options?.staleWrites === "refuse" ? " An edit forced over a change does not count as reading it." : "";
  return {
    force: {
      type: "boolean",
      description: `Bypass the ${guards.join(" and ")} guard${guards.length > 1 ? "s" : ""} for this call.${unseen}`,
    },
  };
}

/** What the guards that are on add to a tool description. */
export function guardNote(options: ReadBeforeWriteOptions | undefined, readFirst = "the path"): string {
  return [
    options?.requireReadBeforeWrite === true
      ? ` Read ${readFirst} first or pass force=true to override the host's read-before-write guard.`
      : "",
    options?.staleWrites === "refuse"
      ? " A file that changed since you last read it is refused: read it again, or pass force=true to override the host's stale-write guard."
      : "",
  ].join("");
}

/** Returns refusal message, or null when the mutation may proceed. */
export function refuseReadBeforeWrite(
  operation: "write" | "edit" | "apply_patch" | "notebook_edit",
  displayPath: string,
  absolutePath: string,
  options: ReadBeforeWriteOptions | undefined,
  force: boolean,
  sessionId: string,
): string | null {
  if (!options?.requireReadBeforeWrite || force) return null;
  if (readPathSetFor(options.readPathSet, sessionId)?.has(absolutePath)) return null;
  return `Refusing ${operation} to ${displayPath}: not read in this session. Read first or pass force=true.`;
}

export function changedSince(recorded: FileStat | undefined, current: FileStat): boolean {
  if (recorded === undefined) return false;
  if (recorded.size !== current.size) return true;
  return recorded.mtimeMs !== undefined && current.mtimeMs !== undefined && recorded.mtimeMs !== current.mtimeMs;
}

/** Like {@link refuseReadBeforeWrite}, for a file that changed since the session's record. Call it under the path lock with a fresh stat. */
export function refuseStaleWrite(
  operation: "write" | "edit" | "apply_patch" | "notebook_edit",
  displayPath: string,
  absolutePath: string,
  options: ReadBeforeWriteOptions | undefined,
  force: boolean,
  sessionId: string,
  current: FileStat,
): string | null {
  if (options?.staleWrites !== "refuse" || force) return null;
  if (!changedSince(readPathSetFor(options.readPathSet, sessionId)?.stat(absolutePath), current)) return null;
  return `Refusing ${operation} to ${displayPath}: the file changed since you last read it. Read it again.`;
}

type StatFile = (absolutePath: string, options?: { signal?: AbortSignal }) => Promise<FileStat>;

/** The stat of a file just written. When it fails, a stat that no file has, so the next guarded write asks for a read. */
export async function statWritten(
  statFile: StatFile | undefined,
  path: string,
  signal: AbortSignal | undefined,
): Promise<FileStat | undefined> {
  return statFile?.(path, { signal }).catch(() => ({ size: -1 }));
}

/**
 * Record a tool's own finished write. Call it under the path lock. `replaced` is the file a partial edit
 * was made on: when it had changed since the record (`force`), the record stays, as the session has not seen that change.
 */
export async function recordWrite(
  options: ReadBeforeWriteOptions | undefined,
  { sessionId, signal }: Pick<ToolExecutionContext, "sessionId" | "signal">,
  path: string,
  statFile: StatFile | undefined,
  replaced?: FileStat,
): Promise<void> {
  const set = readPathSetFor(options?.readPathSet, sessionId);
  if (replaced !== undefined && options?.staleWrites === "refuse" && changedSince(set?.stat(path), replaced)) return;
  set?.add(path, options?.staleWrites === "refuse" ? await statWritten(statFile, path, signal) : undefined);
}

/** Carry the entries of a moved file, or of every file under a moved directory. What was recorded at the destination is gone. */
export function moveReadPaths(set: ReadPathSet, from: string, to: string): void {
  set.delete(to);
  for (const path of set.list()) {
    const rest = path.slice(from.length);
    if (!path.startsWith(from) || (rest !== "" && rest[0] !== "/" && rest[0] !== sep)) continue;
    const recorded = set.stat(path);
    set.delete(path);
    set.add(to + rest, recorded);
  }
}

/** Checkpoint namespace for the host-owned read-path set (plan 015 Task 4). */
export const READ_PATH_SET_NAMESPACE = "prism.coding-agent.read-path-set" as const;
/** Persistence bounds (plan 015 Task 4): paths are names, not contents. */
export const DEFAULT_MAX_PERSISTED_READ_PATHS = 1024;
export const DEFAULT_MAX_PERSISTED_READ_PATH_CHARS = 1024;

export interface CreateReadPathSetPersistenceOptions {
  /** Host-owned generic checkpoint store (ownership-scoped). */
  readonly checkpoints: CheckpointStore;
  /** Checkpoint key, typically the session id. */
  readonly key: string;
  /** Ownership scope; part of the trust boundary — restore under another scope fails closed. */
  readonly ownership?: OwnershipScope;
  /** Path-count cap (default 1024). */
  readonly maxPaths?: number;
  /** Per-path char cap (default 1024). */
  readonly maxPathChars?: number;
}

export interface ReadPathSetPersistence {
  /** Write the current set (CAS read-modify-write; conflicts surface to the host). */
  save(set: ReadPathSet): Promise<void>;
  /** Read persisted paths back into the set; returns how many were restored. */
  restore(set: ReadPathSet): Promise<number>;
}

/**
 * Opt-in persistence for the host-owned read-path set (plan 015 Task 4): names only,
 * bounded, ownership-scoped, fail-closed on malformed or oversized payloads. Default off.
 */
export function createReadPathSetPersistence(options: CreateReadPathSetPersistenceOptions): ReadPathSetPersistence {
  const maxPaths = Math.max(1, options.maxPaths ?? DEFAULT_MAX_PERSISTED_READ_PATHS);
  const maxPathChars = Math.max(1, options.maxPathChars ?? DEFAULT_MAX_PERSISTED_READ_PATH_CHARS);
  return {
    async save(set) {
      const paths = set.list();
      if (paths.length > maxPaths) {
        throw new Error(`Read-path set exceeds ${maxPaths} persisted paths (${paths.length})`);
      }
      for (const path of paths) {
        if (typeof path !== "string" || path.length > maxPathChars) {
          throw new Error(`Read-path exceeds ${maxPathChars} chars and cannot be persisted`);
        }
      }
      const existing = await options.checkpoints.loadCheckpoint({
        namespace: READ_PATH_SET_NAMESPACE,
        key: options.key,
        ...options.ownership,
      });
      await options.checkpoints.saveCheckpoint({
        namespace: READ_PATH_SET_NAMESPACE,
        key: options.key,
        version: (existing?.version ?? 0) + 1,
        expectedVersion: existing?.version ?? 0,
        value: paths,
        category: "session-state",
        ...options.ownership,
      });
    },
    async restore(set) {
      const record = await options.checkpoints.loadCheckpoint({
        namespace: READ_PATH_SET_NAMESPACE,
        key: options.key,
        ...options.ownership,
      });
      if (!record?.value) return 0;
      const paths = record.value;
      if (
        !Array.isArray(paths) ||
        paths.length > maxPaths ||
        paths.some((path) => typeof path !== "string" || path.length > maxPathChars)
      ) {
        throw new Error("Persisted read-path set is malformed or exceeds bounds; refusing to restore");
      }
      for (const path of paths) set.add(path);
      return paths.length;
    },
  };
}
