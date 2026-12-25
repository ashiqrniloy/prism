import type { ChildProcess } from "node:child_process";
import { ignore } from "../../util/ignore.js";

export interface ExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

const PROCESS_GROUPS = process.platform !== "win32";

/**
 * Stops a child, signalling the leader only: SIGINT, then SIGTERM after `graceMs`, then SIGKILL after another
 * `graceMs`. Resolves with the exit; the child is never left running past `2 * graceMs` plus the kill. Its
 * descendants are not signalled: for a child spawned `detached` in its own group, use `signalProcessGroupLadder`.
 */
export function signalLadder(child: ChildProcess, options: { readonly graceMs: number }): Promise<ExitInfo> {
  return ladder(
    child,
    options.graceMs,
    (signal) => child.kill(signal),
    () => undefined,
  );
}

/**
 * Sends `signal` to the child's process group (`process.kill(-pid)`), so its descendants get it too. Falls back
 * to the leader alone on Windows, where groups are off, or when no live member is left in the group.
 */
export function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (PROCESS_GROUPS && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // ESRCH: no live member left in the group; the leader itself may still be signalled below.
    }
  }
  try {
    child.kill(signal);
  } catch (error) {
    ignore("the child may already be reaped")(error);
  }
}

/**
 * Stops a child spawned `detached` (the leader of its own process group) and its whole group: SIGINT, then
 * SIGTERM after `graceMs`, then SIGKILL after another `graceMs`, each sent to the group. Once the leader exits,
 * whatever is left in the group is sent SIGKILL, so no descendant outlives it. Resolves with the leader's exit.
 * POSIX only: on Windows it signals the leader alone, like `signalLadder`.
 */
export function signalProcessGroupLadder(child: ChildProcess, options: { readonly graceMs: number }): Promise<ExitInfo> {
  return ladder(
    child,
    options.graceMs,
    (signal) => signalProcessGroup(child, signal),
    () => {
      if (PROCESS_GROUPS && child.pid !== undefined)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // ESRCH: the group is already empty.
        }
    },
  );
}

function ladder(child: ChildProcess, graceMs: number, send: (signal: NodeJS.Signals) => void, reap: () => void): Promise<ExitInfo> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      reap();
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timers: ReturnType<typeof setTimeout>[] = [];
    child.once("exit", (code, signal) => {
      for (const timer of timers) clearTimeout(timer);
      reap();
      resolve({ code, signal });
    });
    send("SIGINT");
    timers.push(setTimeout(() => send("SIGTERM"), graceMs));
    timers.push(setTimeout(() => send("SIGKILL"), graceMs * 2));
  });
}
