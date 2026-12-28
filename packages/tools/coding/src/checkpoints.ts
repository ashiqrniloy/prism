import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { type PackageAPI, resolveContainedPath, type ToolDefinition } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { atomicWriteUtf8File } from "./agent/atomic-write.js";
import { capture, type Mutation, withFileMutationQueue } from "./agent/file-mutation-queue.js";
import { RestoreFailedError } from "./agent/multi-file-write.js";
import type { ToolsCodingConfig } from "./config.js";
import type { ProtectedPaths } from "./protected-paths.js";
import type { DisposableSandbox } from "./security/sandbox.js";
import { DEFAULT_SANDBOX_EXEC_OUTPUT_BYTES, sandboxFiles, sh } from "./security/sandbox-fs-operations.js";

export interface CheckpointSummary {
  checkpointId: string;
  sessionId: string;
  runId: string;
  turn: number;
  tool: string;
  paths: string[];
  fileCount: number;
}

/** Stored pre-images per session, when `checkpoints.maxBytes` is unset. */
const DEFAULT_MAX_CHECKPOINT_BYTES = 256 * 1024 * 1024;

interface RewindResult {
  restored: string[];
  refused: { path: string; reason: string }[];
}

export interface CodingCheckpointService {
  list(sessionId: string): Promise<CheckpointSummary[]>;
  rewind(sessionId: string, checkpointId: string, options?: { force?: boolean }): Promise<RewindResult>;
}

interface FileState {
  absolute: string;
  path: string;
  before: string;
  mode: number;
  link: boolean;
  after: string;
  afterLink?: boolean;
}
type Entry = Omit<CheckpointSummary, "paths" | "fileCount"> & { files: FileState[] };
type Image = { bytes: Buffer; mode: number; link: boolean };
type Roots = (sessionId: string) => string[];

function hash(content: string | Buffer) {
  return createHash("sha256").update(content).digest("hex");
}

async function outside(dir: string, roots: string[]) {
  if (!isAbsolute(dir)) throw new Error("checkpoints.dir must be absolute");
  for (const links of ["lexical", "follow"] as const) {
    const result = await resolveContainedPath(dir, { roots, links });
    if (result.ok || (result.reason !== "outside_roots" && result.reason !== "root_unresolvable"))
      throw new Error("checkpoints.dir must be outside all workspace roots");
  }
}

async function image(path: string, bytes?: Buffer, container?: DisposableSandbox): Promise<Image | undefined> {
  if (container) {
    const script = [
      'test "$(readlink -m -- "$1")" = "$1" || exit 1',
      '[ -e "$1" ] || exit 3',
      '[ -f "$1" ] && stat -c %a -- "$1" || exit 1',
      bytes ? "" : 'exec cat -- "$1"',
    ].join("\n");
    const { exitCode, stdout } = await sh(container, script, [path], { cwd: "/workspace", maxBytes: DEFAULT_SANDBOX_EXEC_OUTPUT_BYTES });
    if (exitCode === 3) return undefined;
    const end = stdout.indexOf(10);
    const mode = stdout.subarray(0, end).toString();
    if (exitCode !== 0 || end < 0 || !/^[0-7]{1,4}$/.test(mode)) throw new Error("cannot checkpoint sandbox file");
    return { bytes: bytes ?? stdout.subarray(end + 1), mode: Number.parseInt(mode, 8), link: false };
  }
  if (bytes !== undefined) {
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat) return undefined;
    const mode = stat.mode & 0o7777;
    if (stat.isSymbolicLink()) return { bytes: await readlink(path, { encoding: "buffer" }), mode, link: true };
    if (!stat.isFile()) throw new Error("unsupported checkpoint target");
    return { bytes, mode, link: false };
  }
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") {
      const stat = await lstat(path);
      if (!stat.isSymbolicLink()) throw new Error("unsupported checkpoint target");
      return { bytes: await readlink(path, { encoding: "buffer" }), mode: stat.mode & 0o7777, link: true };
    }
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("unsupported checkpoint target");
    return { bytes: await handle.readFile(), mode: stat.mode & 0o7777, link: false };
  } finally {
    await handle.close();
  }
}

async function restore(file: FileState, bytes: Buffer | undefined, container?: DisposableSandbox) {
  const path = file.absolute;
  if (container) {
    const files = sandboxFiles(container);
    if (bytes === undefined) return files.delete.unlink(path);
    return files.writeBytes(path, bytes, { mode: file.mode });
  }
  if (bytes === undefined) return rm(path, { force: true });
  await mkdir(dirname(path), { recursive: true });
  if (file.link) {
    const temp = join(dirname(path), `.prism-link-${randomUUID()}`);
    await symlink(bytes, temp);
    try {
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  } else {
    await atomicWriteUtf8File(path, bytes, { mode: file.mode });
  }
}

/** Visit every file below `root`, by its path relative to it. */
async function visitFiles(
  root: string,
  container: DisposableSandbox | undefined,
  signal: AbortSignal | undefined,
  visit: (relative: string) => Promise<void>,
) {
  const ops = container ? sandboxFiles(container).delete : { lstat, readdir };
  const dirs = [""];
  for (const dir of dirs) {
    for (const name of await ops.readdir(join(root, dir))) {
      signal?.throwIfAborted();
      const relative = join(dir, name);
      if ((await ops.lstat(join(root, relative))).isDirectory()) dirs.push(relative);
      else await visit(relative);
    }
  }
}

/** After a failed restore the write may be partial, so hash what is there. A created file keeps the hash of the tool's content. */
async function rehash(file: FileState, container?: DisposableSandbox) {
  if (file.before === "absent") return;
  const now = await image(file.absolute, undefined, container).catch(ignore("an unreadable file is recorded as absent"));
  file.after = now ? hash(now.bytes) : "absent";
  file.afterLink = now?.link ?? false;
}

class History {
  entries: Entry[] = [];
  expired = new Set<string>();
  blobs = new Map<string, { length: number; refs: number }>();
  pending = new Set<string>();
  size = 0;
  tail: Promise<void> = Promise.resolve();

  constructor(
    readonly dir: string,
    readonly maxBytes: number,
    readonly note: (count: number) => void,
  ) {}

  // Keep eviction and rewind from racing an in-flight call in this session.
  run<T>(fn: () => Promise<T>) {
    const result = this.tail.then(fn);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async save(absolute: string, path: string, current: Image | undefined): Promise<FileState> {
    const before = current ? hash(current.bytes) : "absent";
    if (current && !this.blobs.has(before)) {
      await writeFile(join(this.dir, before), current.bytes, { flag: "wx", mode: 0o600 });
      this.blobs.set(before, { length: current.bytes.length, refs: 0 });
      this.pending.add(before);
      this.size += current.bytes.length;
    }
    return { absolute, path, before, mode: current?.mode ?? 0, link: current?.link ?? false, after: "absent" };
  }

  async finish(entry: Entry) {
    if (entry.files.length) this.entries.push(entry);
    for (const { before } of entry.files) {
      const blob = this.blobs.get(before);
      if (blob) blob.refs++;
    }
    // Also collect uncommitted pre-images after a failed write.
    for (const key of this.pending) await this.collect(key);
    this.pending.clear();
    let dropped = 0;
    while (this.size > this.maxBytes && this.entries.length) {
      const old = this.entries.shift();
      if (!old) break;
      this.expired.add(old.checkpointId);
      dropped++;
      for (const { before } of old.files) {
        const blob = this.blobs.get(before);
        if (blob) blob.refs--;
        await this.collect(before);
      }
    }
    if (dropped) this.note(dropped);
  }

  async collect(key: string) {
    const blob = this.blobs.get(key);
    if (!blob || blob.refs) return;
    await unlink(join(this.dir, key));
    this.size -= blob.length;
    this.blobs.delete(key);
  }
}

export async function installCheckpoints(
  prism: PackageAPI<ToolsCodingConfig>,
  roots: Roots,
  protectedPaths: ProtectedPaths,
  container?: DisposableSandbox,
) {
  const config = prism.config.checkpoints;
  const base = config?.dir ?? join(tmpdir(), "prism-coding-checkpoints");
  const hostRoots = [resolve(prism.config.root), ...(prism.config.roots ?? []).map((path) => resolve(path))];
  if (config?.enabled !== false || config.dir !== undefined) await outside(base, hostRoots);
  if (config?.enabled === false) return undefined;
  const histories = new Map<string, Promise<History>>();
  const turns = new Map<string, { runId: string; turn: number }>();
  let directory: Promise<string> | undefined;

  async function createDirectory() {
    await mkdir(base, { recursive: true, mode: 0o700 });
    const parent = await realpath(base);
    await outside(parent, hostRoots);
    return mkdtemp(join(parent, "agent-"));
  }
  async function createHistory() {
    const dir = await mkdtemp(join(await (directory ??= createDirectory()), "session-"));
    return new History(dir, config?.maxBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES, (count) =>
      prism.status.note("info", `Dropped ${count} coding checkpoint(s) past checkpoints.maxBytes`),
    );
  }
  prism.hooks.on(
    "turn.started",
    ({ sessionId, runId, turn }) => {
      turns.set(sessionId, { runId, turn });
    },
    { id: "checkpoint-turn" },
  );
  prism.hooks.on(
    "session.closed",
    async ({ sessionId }) => {
      turns.delete(sessionId);
      if (config?.keep === "session") return;
      const pending = histories.get(sessionId);
      histories.delete(sessionId);
      if (pending) {
        const history = await pending;
        await history.run(() => rm(history.dir, { recursive: true, force: true }));
      }
    },
    { id: "checkpoint-close" },
  );
  prism.onDispose(async () => {
    for (const pending of histories.values()) await (await pending).tail;
    histories.clear();
    if (directory) await rm(await directory, { recursive: true, force: true });
  });

  async function checked(sessionId: string, absolute: string, rewinding: boolean) {
    const result = await resolveContainedPath(absolute, {
      roots: roots(sessionId),
      links: container ? "lexical" : "follow",
      final: "nofollow",
    });
    if (!result.ok || result.path !== absolute || !result.relative) throw new Error("outside_roots");
    const path = result.relative.split(sep).join("/");
    if (rewinding) {
      for (const root of roots(sessionId)) {
        const match = await resolveContainedPath(absolute, { roots: [root], links: container ? "lexical" : "follow", final: "nofollow" });
        if (match.ok && protectedPaths.write.match(match.relative.split(sep).join("/"))) throw new Error("protected_path");
      }
    }
    return path;
  }

  const service: CodingCheckpointService = {
    async list(sessionId) {
      const history = await histories.get(sessionId);
      return (
        history?.entries
          .slice()
          .reverse()
          .map(({ files, ...info }) => ({ ...info, paths: files.map((file) => file.path), fileCount: files.length })) ?? []
      );
    },
    async rewind(sessionId, checkpointId, options) {
      const history = await histories.get(sessionId);
      if (!history) throw new Error("checkpoint_not_found");
      return history.run(async () => {
        const index = history.entries.map((entry) => entry.checkpointId).lastIndexOf(checkpointId);
        if (index < 0) throw new Error(history.expired.has(checkpointId) ? "checkpoint_expired" : "checkpoint_not_found");
        const targets = new Map<string, FileState>();
        // Restore each path once, from its latest expected state to its earliest pre-image.
        for (const entry of history.entries.slice(index).reverse()) {
          for (const file of entry.files) {
            const last = targets.get(file.absolute);
            targets.set(file.absolute, {
              ...file,
              after: last?.after ?? file.after,
              afterLink: last?.afterLink ?? file.afterLink ?? false,
            });
          }
        }
        const undo: Entry = { sessionId, checkpointId: randomUUID(), tool: "rewind", runId: "host", turn: 0, files: [] };
        const result: RewindResult = { restored: [], refused: [] };
        try {
          for (const file of targets.values()) {
            const { absolute, path } = file;
            try {
              await withFileMutationQueue(absolute, async () => {
                await checked(sessionId, absolute, true);
                const current = await image(absolute, undefined, container);
                if (current?.link && !file.afterLink) throw new Error("changed_link");
                if (!options?.force && (current ? hash(current.bytes) : "absent") !== file.after) throw new Error("file_changed");
                const bytes = file.before === "absent" ? undefined : await readFile(join(history.dir, file.before));
                if (bytes && hash(bytes) !== file.before) throw new Error("corrupt_checkpoint");
                const previous = await history.save(absolute, path, current);
                await checked(sessionId, absolute, true);
                if (bytes !== undefined || current) await restore(file, bytes, container);
                undo.files.push({ ...previous, after: file.before, afterLink: file.link });
                result.restored.push(path);
              });
            } catch (error) {
              const reason = error instanceof Error ? error.message : "";
              result.refused.push({
                path,
                reason: ["outside_roots", "protected_path", "changed_link", "file_changed", "corrupt_checkpoint"].includes(reason)
                  ? reason
                  : "restore_failed",
              });
            }
          }
        } finally {
          await history.finish(undo);
        }
        return result;
      });
    },
  };
  prism.services.provide("coding.checkpoints", service);
  prism.commands.register({
    name: "coding:rewind",
    description: "Undo file tool edits from a checkpoint. Shell edits are not captured.",
    args: {
      type: "object",
      properties: { checkpointId: { type: "string", minLength: 1 } },
      required: ["checkpointId"],
      additionalProperties: false,
    },
    async run(args, { session }) {
      if (!session) throw new Error("checkpoint_not_found");
      return { ...(await service.rewind(session.id, String(args.checkpointId))), note: "Shell edits are not captured." };
    },
  });

  return (tool: ToolDefinition): ToolDefinition => {
    if (!["write", "edit", "apply_patch", "notebook_edit", "rename_symbol", "delete", "move"].includes(tool.name)) return tool;
    return {
      ...tool,
      async execute(args, context) {
        const { sessionId, runId, toolCallId } = context;
        const pending = histories.get(sessionId) ?? createHistory();
        histories.set(sessionId, pending);
        const history = await pending;
        return history.run(async () => {
          const turn = turns.get(sessionId);
          const entry: Entry = {
            checkpointId: toolCallId,
            sessionId,
            runId,
            turn: turn?.runId === runId ? turn.turn : 0,
            tool: tool.name,
            files: [],
          };
          async function save(absolute: string, bytes?: Buffer) {
            const path = await checked(sessionId, absolute, false);
            return history.save(absolute, path, await image(absolute, bytes, container));
          }
          async function record(change: Mutation, apply: () => Promise<void>) {
            const files: FileState[] = [];
            async function prepare(path: string, to?: string) {
              const from = await save(path, change.before);
              if (change.content !== undefined) from.after = hash(change.content);
              files.push(from);
              if (to) files.push({ ...(await save(to)), after: from.before, afterLink: from.link });
            }
            const { to } = change;
            if (change.directory && to) {
              await visitFiles(change.path, container, context.signal, (relative) =>
                prepare(join(change.path, relative), join(to, relative)),
              );
            } else await prepare(change.path, to);
            context.signal?.throwIfAborted();
            try {
              await apply();
            } catch (error) {
              if (error instanceof RestoreFailedError && error.paths.includes(change.path)) {
                for (const file of files) {
                  await rehash(file, container);
                  entry.files.push(file);
                }
              }
              throw error;
            }
            for (const file of files) entry.files.push(file);
          }
          const scoped = { ...context, [capture]: record };
          try {
            return await tool.execute(args, scoped);
          } finally {
            await history.finish(entry);
          }
        });
      },
    };
  };
}
