import { randomBytes } from "node:crypto";
import type * as nodeFs from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isRecord } from "../util/records.js";
import { DriverError } from "./errors.js";

export const RUN_RECORD_FILE = "run.pid";
export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RECORD_BYTES = 1024 * 1024;

export interface OverlayFile {
  readonly path: string;
  readonly sha256: string;
  /** Set once the whole overlay is written; without it the file may be missing or cut short. */
  readonly mtimeMs?: number;
}

export interface OverlayClaim {
  readonly worktree: string;
  /** The exclude file that holds this run's block for the worktree. */
  readonly exclude: string;
  /** While a rewrite is under way, two claims name a path: one with the old hash, one with the new. */
  readonly files: readonly OverlayFile[];
}

/** What a later process needs to clean up after this run. Untrusted when read back: the vendor can write it. */
export interface RunRecord {
  readonly version: 1;
  readonly runId: string;
  /** Undefined when the writer could not name its pid space; such a record is never acted on. */
  readonly scope?: string;
  readonly hostPid: number;
  readonly hostStartedAt?: string;
  readonly vendorPgid?: number;
  readonly vendorStartedAt?: string;
  readonly createdAt: string;
  readonly overlays: readonly OverlayClaim[];
}

/** Replaces the record through a temp file plus `rename`, so a crash never leaves half of one. */
export async function writeRunRecord(
  fs: Pick<typeof nodeFs, "writeFile" | "rename" | "rm">,
  dir: string,
  record: RunRecord,
): Promise<void> {
  const text = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(text) > RECORD_BYTES) throw new DriverError("profile_invalid", "the run's overlays list too many files");
  const temp = join(dir, `${RUN_RECORD_FILE}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await fs.writeFile(temp, text, { flag: "wx", mode: 0o600 });
    await fs.rename(temp, join(dir, RUN_RECORD_FILE));
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

/** Pid 1 is an ordinary host: a container's entrypoint. */
const isPid = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 1;
/** Never 1: `kill(-1)` signals every process. */
const isGroup = (value: unknown): boolean => isPid(value) && value !== 1;
const isText = (value: unknown): value is string => typeof value === "string";
const optional = (value: unknown, check: (value: unknown) => boolean): boolean => value === undefined || check(value);

const isFile = (value: unknown): boolean =>
  isRecord(value) &&
  isText(value.path) &&
  value.path !== "" &&
  !isAbsolute(value.path) &&
  !value.path.split(/[\\/]/).includes("..") &&
  isText(value.sha256) &&
  /^[0-9a-f]{64}$/.test(value.sha256) &&
  optional(value.mtimeMs, Number.isFinite);

const isClaim = (value: unknown): boolean =>
  isRecord(value) &&
  isText(value.worktree) &&
  isAbsolute(value.worktree) &&
  isText(value.exclude) &&
  isAbsolute(value.exclude) &&
  Array.isArray(value.files) &&
  value.files.every(isFile);

function isRunRecord(value: unknown): value is RunRecord {
  return (
    isRecord(value) &&
    value.version === 1 &&
    isText(value.runId) &&
    RUN_ID.test(value.runId) &&
    optional(value.scope, isText) &&
    isPid(value.hostPid) &&
    optional(value.hostStartedAt, isText) &&
    optional(value.vendorPgid, isGroup) &&
    optional(value.vendorStartedAt, isText) &&
    isText(value.createdAt) &&
    Array.isArray(value.overlays) &&
    value.overlays.every(isClaim)
  );
}

/**
 * Undefined for a missing, linked or malformed record: the caller then has no facts about the run. Throws when the
 * file is there but cannot be read, or is larger than any this module writes: the run may be live.
 */
export async function readRunRecord(fs: Pick<typeof nodeFs, "lstat" | "readFile">, dir: string): Promise<RunRecord | undefined> {
  const path = join(dir, RUN_RECORD_FILE);
  let text: string;
  try {
    const stat = await fs.lstat(path);
    if (!stat.isFile()) return undefined;
    if (stat.size > RECORD_BYTES) throw new DriverError("profile_invalid", `${RUN_RECORD_FILE} is too large to read`);
    text = await fs.readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const value: unknown = JSON.parse(text);
    return isRunRecord(value) ? value : undefined;
  } catch {
    // Not JSON: same as no record.
    return undefined;
  }
}
