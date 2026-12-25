import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { ignore } from "../util/ignore.js";
import { errorMessage, isRecord } from "../util/index.js";
import type { ScopeDirs } from "./store.js";

/** What changed a manifest. `write` is a direct `writeManifest` call that did not say. */
export type ManifestLogOp = "add" | "remove" | "update" | "enable" | "disable" | "config" | "slot" | "write";

/** One package a manifest change touched. */
export interface ManifestLogPackage {
  readonly name: string;
  /** The installed version, for `add` and `update`. */
  readonly version?: string;
  readonly capabilities?: readonly string[];
  /** The verified provenance source, when one was checked. */
  readonly source?: string;
}

/** What a writer says about its change. It never holds a config value. */
export interface ManifestChange {
  readonly op: ManifestLogOp;
  readonly packages?: readonly ManifestLogPackage[];
  /** The top-level config keys a `config` change set: names only. */
  readonly configKeys?: readonly string[];
  /** The slot a `slot` change assigned to `packages[0]`, or cleared when `packages` is absent. */
  readonly slot?: string;
}

/** One line of a scope's `manifest-log.jsonl`. */
export interface ManifestLogEntry extends ManifestChange {
  /** ISO 8601 time. */
  readonly at: string;
  /** `sha256-<hex>` of the manifest bytes before the write; `null` when there was no manifest. */
  readonly before: string | null;
  readonly after: string;
  /** The operating system user name, or `"unknown"`. */
  readonly actor: string;
}

/** `readManifestLog` reads at most this much, from the end of the file. */
const MAX_LOG_READ_BYTES = 4 * 1024 * 1024;

function actor(): string {
  try {
    return userInfo().username;
  } catch {
    // A container uid without a passwd entry.
    return "unknown";
  }
}

/** Never through a link (a repository can ship one at this path), and never blocking on a pipe. */
async function openLog(dirs: ScopeDirs, flags: number): Promise<{ handle: FileHandle; size: number }> {
  const path = join(dirs.base, "manifest-log.jsonl");
  const handle = await open(path, flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
  const info = await handle.stat();
  if (info.isFile()) return { handle, size: info.size };
  await handle.close();
  throw new Error("it is not a regular file");
}

/** Appends one line. The manifest is already written, so a failure is reported through `onWarning` and never thrown. */
export async function appendManifestLog(
  dirs: ScopeDirs,
  change: ManifestChange,
  digests: { readonly before: string | null; readonly after: string },
  onWarning: ((message: string) => void) | undefined,
): Promise<void> {
  try {
    const entry: ManifestLogEntry = { at: new Date().toISOString(), ...change, ...digests, actor: actor() };
    const { handle, size } = await openLog(dirs, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT);
    try {
      // A file checked out from a repository keeps its own mode. Another owner's file cannot be changed.
      await handle.chmod(0o600).catch(ignore("restrict the manifest log"));
      // A write cut short left no newline: start a new line, so only that entry is lost.
      const torn = size > 0 && (await handle.read(Buffer.alloc(1), 0, 1, size - 1)).buffer[0] !== 0x0a;
      await handle.appendFile(`${torn ? "\n" : ""}${JSON.stringify(entry)}\n`);
    } finally {
      await handle.close();
    }
  } catch (error) {
    try {
      onWarning?.(`The manifest was written, but the change could not be added to its log (${dirs.scope}): ${errorMessage(error)}.`);
    } catch {
      // A host logger that throws must not undo a change that is already written.
    }
  }
}

function isEntry(value: unknown): value is ManifestLogEntry {
  return (
    isRecord(value) &&
    [value.at, value.op, value.after, value.actor].every((field) => typeof field === "string") &&
    (value.packages === undefined ||
      (Array.isArray(value.packages) && value.packages.every((entry) => isRecord(entry) && typeof entry.name === "string"))) &&
    (value.configKeys === undefined || Array.isArray(value.configKeys)) &&
    (value.slot === undefined || typeof value.slot === "string")
  );
}

/**
 * Reads one scope's change log, oldest entry first; empty when there is none. Reads the last 4 MiB at most.
 * `onWarning` hears about older entries left out and about damaged lines, which are skipped. The log is a plain
 * file anyone who can edit the manifest can edit too, so it is a record and not proof.
 */
export async function readManifestLog(
  dirs: ScopeDirs,
  options: { readonly onWarning?: (message: string) => void } = {},
): Promise<ManifestLogEntry[]> {
  let bytes: Buffer;
  let start: number;
  try {
    const { handle, size } = await openLog(dirs, constants.O_RDONLY);
    try {
      start = Math.max(0, size - MAX_LOG_READ_BYTES);
      bytes = Buffer.alloc(size - start);
      bytes = bytes.subarray(0, (await handle.read(bytes, 0, bytes.length, start)).bytesRead);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const lines = bytes.toString("utf8").split("\n");
  if (start > 0) {
    lines.shift(); // cut in the middle
    options.onWarning?.(`Only the last ${MAX_LOG_READ_BYTES / 1024 / 1024} MiB of the manifest log (${dirs.scope}) were read.`);
  }
  const entries: ManifestLogEntry[] = [];
  let damaged = 0;
  for (const text of lines) {
    if (text === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      ignore("a line of the manifest log that is not JSON is counted as damaged")(error);
    }
    if (isEntry(value)) entries.push(value);
    else damaged += 1;
  }
  if (damaged > 0) options.onWarning?.(`${damaged} damaged line(s) in the manifest log (${dirs.scope}) were skipped.`);
  return entries;
}
