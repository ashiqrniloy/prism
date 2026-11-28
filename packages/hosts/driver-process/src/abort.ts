import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { AgentAdapter, EncodeContext } from "./adapter.js";
import type { Transport } from "./transports/types.js";

/** Exit-aware waits clear their timers as soon as the child is reaped. */
function wait(exited: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    void exited.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Whether vendor processes run in their own process group. POSIX only: on Windows the driver signals the
 * vendor process alone, so descendants it started are not stopped by an abort.
 */
export const PROCESS_GROUPS = process.platform !== "win32";

/**
 * Signals the vendor's process group (the vendor is its leader, spawned `detached`), so shell tools and
 * other descendants stop with it. Falls back to the leader alone when the group is gone or groups are off.
 */
export function signalGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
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
  } catch {
    // Already reaped.
  }
}

export function processShutdown(
  child: ChildProcessWithoutNullStreams,
  exited: Promise<void>,
  adapter: AgentAdapter,
  transport: Transport,
  encoding: EncodeContext,
  graceMs: number,
) {
  let stopped = false;
  void exited.then(() => {
    stopped = true;
  });
  // The leader's exit, which can precede `close` while a descendant still holds its stdio.
  let leaderExited = child.exitCode !== null || child.signalCode !== null;
  const leaderExit = new Promise<void>((resolve) => {
    if (leaderExited) resolve();
    else
      child.once("exit", () => {
        leaderExited = true;
        resolve();
      });
  });
  // Reap after exit: once the leader is gone, SIGKILL whatever is left in its group, once. Runs on every
  // path (turn end, graceful shutdown, abort, crash), so no descendant outlives the run.
  void leaderExit.then(() => {
    if (PROCESS_GROUPS && child.pid !== undefined)
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // ESRCH: the group is already empty.
      }
  });
  /** SIGINT, then SIGTERM after `graceMs`, then SIGKILL after another `graceMs`, each to the whole group. */
  const ladder = async (graceMs: number) => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGKILL"] as const) {
      if (leaderExited) return;
      signalGroup(child, signal);
      if (signal !== "SIGKILL") await wait(leaderExit, graceMs);
    }
  };
  let stopping: Promise<void> | undefined;
  let aborting: Promise<void> | undefined;
  const abort = () =>
    (aborting ??= (async () => {
      if (stopped || child.pid === undefined) {
        await exited;
        return;
      }
      const deadline = Date.now() + graceMs;
      const hardKill = setTimeout(() => signalGroup(child, "SIGKILL"), graceMs);
      try {
        const slice = graceMs / (adapter.abort.length + 2);
        for (const step of adapter.abort) {
          if (stopped || Date.now() >= deadline) break;
          const action = async () => {
            if ("rpc" in step) await transport.send({ method: step.rpc, params: step.params?.(encoding), notify: true });
            else if ("closeStdin" in step) child.stdin.end();
            else signalGroup(child, step.signal);
          };
          const pause = wait(exited, Math.min(slice, Math.max(0, deadline - Date.now())));
          // A broken interrupt channel must not prevent later signals or the hard kill.
          await Promise.race([action().catch(() => undefined), pause]);
          await pause;
        }
        if (!stopped && Date.now() < deadline) await ladder(Math.max(1, Math.floor((deadline - Date.now()) / 2)));
        await exited;
      } finally {
        clearTimeout(hardKill);
      }
    })());
  const shutdown = (graceful: boolean) =>
    (stopping ??= (async () => {
      if (stopped || child.pid === undefined) {
        await exited;
        return;
      }
      if (graceful) {
        child.stdin.end();
        await wait(exited, graceMs);
      }
      if (aborting) await aborting;
      else if (!stopped) await ladder(Math.max(1, Math.floor(graceMs / 2)));
      await exited;
    })());
  let interrupting: Promise<void> | undefined;
  /**
   * Ends the vendor's current turn without aborting the run: only the ladder's first step (an interrupt
   * signal, an interrupt request, or closing stdin), once. The turn then ends with `turnEnd` or the process exits.
   * A signal goes to the leader only: the vendor must survive to end its turn.
   */
  const interrupt = () =>
    (interrupting ??= (async () => {
      const step = adapter.abort[0];
      if (stopped || child.pid === undefined || step === undefined) return;
      if ("rpc" in step) await transport.send({ method: step.rpc, params: step.params?.(encoding), notify: true });
      else if ("closeStdin" in step) child.stdin.end();
      else child.kill(step.signal);
    })().catch(() => undefined));
  return { abort, interrupt, graceful: () => shutdown(true), failure: () => shutdown(false) };
}
