# Bug report: driver-process leaves vendor descendants running after abort (P6)

Requested by Clay, decision D4 (`decision-logs/2026-11-28-2334-external-coding-agent-worker-process-authority.md`). This request blocks Clay plan 217 tasks 4–6.

## Observed (`@arnilo/prism-hosts@0.14.2`, published tarball)

- `driver-process/src/driver.ts:265` spawns the vendor with `spawn(binary.path, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] })` and passes no `detached`, so the child shares the host's process group.
- `driver-process/src/abort.ts` (`processShutdown`: `abort`, `shutdown`, the `graceMs` SIGKILL timer) calls `child.kill(signal)`. The fallback `signalLadder` in `src/driver-kit/process/signals.ts` does the same. Both signal the child pid only.
- A coding CLI runs its shell tools as grandchildren: Claude's `Bash`, Codex `commandExecution` and agy `command`. When the vendor process exits on SIGINT or SIGTERM, or is killed with SIGKILL, a grandchild such as `sleep 600` or a dev server keeps running, reparented to init. Cancel therefore does not stop the work.

## Requested

- **Own group.** Spawn each vendor process with `detached: true`, so it becomes the leader of a new process group. Keep stdio piped. Do not `unref`, so the host still waits on the child.
- **Group signals.** Every signal step of the adapter ladder, the fallback `signalLadder` and the final SIGKILL go to the group with `process.kill(-child.pid, signal)`. If that group kill raises `ESRCH`, fall back to `child.kill(signal)`.
- **Reap after exit.** When the leader exits before the deadline, send SIGKILL once to the group, so descendants that ignored the earlier signals do not outlive the run. Keep this inside the existing `graceMs` budget.
- **Unchanged parts.** The `closeStdin` and `rpc` steps, the `graceMs` default, P5 abort status, the P2 `interrupt` (it signals the leader only, because it must end the turn without killing the vendor), and the no-archive-on-abort rule.
- **Probes.** `src/driver-kit/process/probe.ts` may stay as it is. It is short-lived and has its own timeout.

## Acceptance

- Scripted-CLI conformance: a fake vendor spawns `sleep 600` as a child and then blocks. Aborting the run leaves no live process in that group once `graceMs` has passed, and the run ends `status: "aborted"`.
- Normal turn end and graceful `shutdown(true)` also leave no live process in the group.
- The P2 `interrupt` still ends only the current turn, and the next `session.run` resumes.
- Linux and macOS behave the same. On Windows, document the fallback, or use `taskkill /T`.

## Clay workaround until then

None. Following D4, Clay blocks external worker runs until this ships, and pins the release through an Update on D7.
