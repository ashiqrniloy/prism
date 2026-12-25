import { execFile } from "node:child_process";
import { readFile, readlink } from "node:fs/promises";
import { hostname } from "node:os";
import { ignore } from "../../util/ignore.js";

export interface ProcessIdentity {
  /** Opaque: `<boot id>:<clock ticks since boot>` on Linux, the UTC `lstart` text of `ps` elsewhere. */
  readonly startedAt: string;
  readonly pgid: number;
}

type Probe = ProcessIdentity | "gone" | "unknown";

/** Whether `pid` answers signal 0. A process of another user (EPERM) exists too. */
function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

let bootId: Promise<string> | undefined;

async function linuxProbe(pid: number): Promise<Probe> {
  try {
    bootId ??= readFile("/proc/sys/kernel/random/boot_id", "utf8").then((text) => text.trim());
    const text = await readFile(`/proc/${pid}/stat`, "utf8");
    // The command name (field 2) may hold spaces and parentheses; the numbered fields follow the last `)`.
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    const [state, , group] = fields;
    const ticks = fields[19];
    if (state === "Z" || state === "X") return "gone";
    if (group === undefined || ticks === undefined || !/^\d+$/.test(ticks)) return "unknown";
    return { startedAt: `${await bootId}:${ticks}`, pgid: Number(group) };
  } catch {
    // The process ended since the first check, or `/proc` cannot be read: only the former means it is gone.
    return exists(pid) ? "unknown" : "gone";
  }
}

function psProbe(pid: number): Promise<Probe> {
  return new Promise((resolve) => {
    execFile(
      "/bin/ps",
      ["-o", "pgid=,lstart=", "-p", String(pid)],
      { env: { LC_ALL: "C", TZ: "UTC" }, timeout: 2000 },
      (_error, stdout) => {
        const match = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(stdout);
        if (match?.[1] !== undefined && match[2] !== undefined) resolve({ startedAt: match[2], pgid: Number(match[1]) });
        else resolve(exists(pid) ? "unknown" : "gone");
      },
    );
  });
}

/** `"gone"` when no such process runs (a zombie counts as gone), `"unknown"` when it exists but cannot be read. */
export async function processIdentity(pid: number): Promise<Probe> {
  if (!Number.isSafeInteger(pid) || pid < 1 || !exists(pid)) return "gone";
  if (process.platform === "win32") return "unknown";
  return process.platform === "linux" ? linuxProbe(pid) : psProbe(pid);
}

let own: Promise<Probe> | undefined;

/** This process's own identity, read once. */
export function ownIdentity(): Promise<Probe> {
  own ??= processIdentity(process.pid);
  return own;
}

let scope: Promise<string | undefined> | undefined;

/**
 * Names the space in which this process's pids mean anything: a profile home may be shared with a container
 * or another machine, whose pids say nothing here. Undefined when it cannot be told.
 */
export function processScope(): Promise<string | undefined> {
  scope ??=
    process.platform === "linux"
      ? readlink("/proc/self/ns/pid").then((ns) => `${hostname()}|${ns}`, ignore("without /proc the pid space is unknown"))
      : Promise.resolve("");
  return scope;
}
