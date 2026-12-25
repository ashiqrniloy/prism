# @arnilo/prism-hosts/cli

Shared CLI helpers for Prism hosts: backpressured JSONL output, standard exit codes, a signal-aware command runner with LIFO cleanup, event streaming, and `--decision` flag parsing.

```bash
bun add @arnilo/prism @arnilo/prism-hosts
```

```ts
import { createJsonlWriter, exitCodeFor, runHostCommand, streamRun } from "@arnilo/prism-hosts/cli";

const out = createJsonlWriter();
process.exitCode = await runHostCommand({
  open: () => createMyAgent(),
  out,
  exitLine: (code) => ({ type: "my-host.exit", code }),
  body: async ({ agent, signal }) => {
    const session = await agent.session();
    try {
      return exitCodeFor(await streamRun(out, session.stream(prompt, { signal })));
    } finally {
      await session.close();
    }
  },
});
```

This is a host library, not a native package. It has no dependency on any other `@arnilo/prism-hosts` subpath and loads no protocol SDK, so it needs none of the optional peers.

## Exports

### `createJsonlWriter(stream = process.stdout)`

Returns `{ write(value): Promise<void>; end(): Promise<void> }`.

- Each `write(value)` serializes one JSON line (`JSON.stringify(value) + "\n"`) in submission order.
- When `stream.write` returns `false`, the writer waits for `drain` before sending the next line so backpressured pipes do not drop trailing lines or buffer without bound.
- `end()` is idempotent and resolves after queued writes are flushed. For `process.stdout` / `process.stderr` it flushes with an empty write instead of calling `stream.end()`; for custom `Writable` streams it calls `end()` and waits for `finish` / `close`.
- If a write rejects, the caller receives the rejection while later writes remain usable.

### `HOST_EXIT_CODES`, `exitCodeFor(terminal)`, `signalExitCode(signal)`, `UsageError`

Standard exit codes for CLI hosts (hosts may add their own codes above `3`):

| Name | Code | Meaning |
| --- | --- | --- |
| `HOST_EXIT_CODES.ok` | `0` | Run completed or stopped |
| `HOST_EXIT_CODES.failed` | `1` | Run failed, aborted without signal override, or unexpected error |
| `HOST_EXIT_CODES.usage` | `2` | `UsageError`, `ERR_PRISM_HOST_CONFIG`, or error carrying `exitCode: 2` |
| `HOST_EXIT_CODES.suspended` | `3` | Run suspended awaiting approval or input |
| `HOST_EXIT_CODES.sigint` | `130` | Interrupted by `SIGINT` |
| `HOST_EXIT_CODES.sigterm` | `143` | Terminated by `SIGTERM` |

`exitCodeFor(terminal)` maps `"suspended"` → `3`, `"failed" | "aborted" | undefined` → `1`, and `"completed" | "stopped"` → `0`. `UsageError` sets `exitCode = 2`.

### `runHostCommand(options)`

Runs a single CLI command lifecycle:

1. Installs `SIGINT`/`SIGTERM` listeners (configurable via `signals` and `signalSource`, defaulting to `process`).
2. Calls `open({ signal, defer })`, registers `agent.dispose()` via `defer`, and calls `body({ agent, signal, out, defer })`.
3. On the first signal, starts `options.lifecycle.drain()` when a shared `HostLifecycle` is passed; cleanup waits for that drain before running deferred closers, so the agent is disposed only after in-flight work settles.
4. Maps thrown errors: `UsageError` and `ERR_PRISM_HOST_CONFIG` → `2`; errors with an integer `exitCode` keep that code; an abort thrown after the first signal under `onSignal: "abort"` returns `130`/`143`; everything else logs to `err` and returns `1`.
5. Runs every deferred closer in LIFO order (reporting closer errors to `err`) and removes signal listeners in `finally`.
6. Writes `exitLine(code)` when provided — to `out` (and calls `out.end()`), or to `err` once `open` has succeeded when `exitLineTo: "stderr-once-open"` (useful for stdio protocol commands such as ACP).
7. Returns the exit code. Normal and first-signal paths never call `process.exit` or mutate `process.exitCode`.

`runHostCommand` takes an optional `lifecycle` from `@arnilo/prism-hosts/kit`; `run`, `resume`, `edit` and one-shot commands can leave it out.

- `onSignal: "abort"` (default): the first signal aborts `scope.signal` and forces `130`/`143` after dispose (unless the exit code is already `2`).
- `onSignal: "stop"`: the first signal aborts `scope.signal` so loops like schedulers can drain cleanly, keeping `body`'s returned exit code.
- `lifecycle` (optional): the first signal starts the shared `HostLifecycle.drain()`; cleanup awaits it before dispose. The host's tracked runs finish or are aborted with `host_draining` after its `drainTimeoutMs`.
- A second signal calls `options.exit(code)` (defaulting to `process.exit(code)`) immediately with the first signal's code.

### `streamRun(out, events)`

Writes every `AgentEvent` from `events` with `await out.write(event)` and returns the run's terminal status (`"completed"`, `"stopped"`, `"failed"`, `"suspended"`, or `undefined` if no terminal event arrived).

### `parseDecisionArgs(values)`

Parses repeated `--decision <approvalId>=<outcome>` flags into kernel `Decision[]`:

- `allow` → `allow_once`
- `deny` → `reject_once`
- `allow-run` → `allow_for_run`
- `deny-run` → `reject_for_run`

Missing `=`, empty/whitespace approval ids, or unknown outcomes (including prototype keys such as `toString`) throw `UsageError` (exit code `2`).

## Pattern: `doctor` subcommand

Pair `runHostCommand` with `doctor({ agent })` from `@arnilo/prism/manifest` so a CLI host can check its own Bun floor, package versions, manifest, credential refs, store, and agent warnings without making a model call:

```ts
import { doctor } from "@arnilo/prism/manifest";
import { createJsonlWriter, HOST_EXIT_CODES, runHostCommand } from "@arnilo/prism-hosts/cli";

const out = createJsonlWriter();
process.exitCode = await runHostCommand({
  open: () => createMyAgent({ mock: true }),
  out,
  exitLine: (code) => ({ type: "my-host.exit", code }),
  body: async ({ agent }) => {
    const report = await doctor({ agent });
    await out.write({ type: "my-host.doctor", checks: report.checks });
    return report.checks.some((check) => check.status === "fail") ? HOST_EXIT_CODES.failed : HOST_EXIT_CODES.ok;
  },
});
```
