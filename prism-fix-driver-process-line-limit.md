# Prism change request: make the driver-process line limit configurable

From: Clay (plan 225, task 22, pilot leg A). Prism version tested: 0.15.0. Date: 2026-12-14.

## Problem

A Codex worker run fails with `jsonl_line_too_long: a line exceeded 1048576 bytes` when the Codex app-server writes one JSON-RPC message longer than 1 MiB. The run ends as a failed sub-task, and the whole build fails with it. The message is almost certainly a command-output notification from a shell call on a real repository (the pilot repo has tracked files up to 856 KB with long lines). Codex does not truncate that message to fit Prism's limit, and neither Prism nor Clay can change the limit today.

Clay has no workaround that is not a hack. Wrapping the Codex binary in a filter would break detection, login and status, which all use the same binary path.

## Where the limit lives (Prism 0.15.0)

| File | Line | What |
|---|---|---|
| `src/driver-kit/process/json-rpc.ts` | 7 | `const DEFAULT_MAX_LINE_BYTES = 1_048_576;` |
| `src/driver-kit/process/json-rpc.ts` | 28, 107 | `createJsonRpcPeer` already accepts `maxLineBytes`, and falls back to the default |
| `packages/hosts/driver-process/src/transports/json-rpc.ts` | 92 | `createJsonRpcPeer({ readable, writable, maxConcurrentRequests: 8, ... })` does not pass `maxLineBytes` |
| `packages/hosts/driver-process/src/transports/jsonl-stream.ts` | 9 | `readJsonl(child.stdout, { maxLineBytes: 1024 * 1024, redact })` is hard-coded the same way |
| `packages/hosts/driver-process/src/driver.ts` | 85 | config schema has `maxBufferedFrameBytes` (default 8 MiB) but no line limit |
| `docs/limits.md` | 965 | lists `DEFAULT_MAX_BUFFERED_FRAME_BYTES`; the 1 MiB line limit is not listed for driver-process |

The peer already supports the option. Only the driver-process transports fail to pass it through.

## Requested change

1. Add `maxLineBytes` to `ProcessDriverConfig` (`packages/hosts/driver-process/src/adapter.ts`) and to the config schema in `driver.ts`, next to `maxBufferedFrameBytes`. Host-only, like `maxBufferedFrameBytes`: an agent spec cannot raise it. Integer, `minimum: 1024`.
2. Pass it in both transports: `json-rpc.ts` (`createJsonRpcPeer({ ..., maxLineBytes })`) and `jsonl-stream.ts` (`readJsonl(..., { maxLineBytes })`).
3. Default: raise the json-rpc default to 8 MiB, keep jsonl-stream at 1 MiB unless you prefer one default for both. Clay will set it explicitly either way, so the exact default is your call. A 1 MiB default is too small for a coding agent that reads files.
4. Validate `maxBufferedFrameBytes >= maxLineBytes` when the driver is built. A single frame the size of the line limit must fit the frame buffer, or the run stalls instead of failing cleanly. Fail with `driver_definition_invalid`.
5. Make the error say what to change. Today: `a line exceeded 1048576 bytes`. Wanted: name the transport and the config key, for example `a json-rpc line exceeded 1048576 bytes (raise maxLineBytes)`. If the line parses far enough to read `method`, include the method name. Never include the line content (it can hold secrets).
6. Document the new key in `docs/limits.md` (row next to `DEFAULT_MAX_BUFFERED_FRAME_BYTES`), in the driver-process docs, and in `docs/drivers.md` where `readJsonl` is described. Add a CHANGELOG entry.

Optional, only if cheap: an `oversize: "fail" | "skip"` policy that drops an over-limit notification instead of failing the run. Clay does not need it if the limit is configurable, and skipping silently would hide data, so Clay does not ask for it.

## Tests

- json-rpc transport: a scripted dialect (`src/testing/scripted-dialects/json-rpc.ts`) emits a notification of about 1.5 MiB. With default config the run still fails with the clearer error. With `maxLineBytes: 4_194_304` the run completes and the frame reaches the adapter.
- jsonl-stream transport: the same pair of cases.
- Config validation: `maxLineBytes` below 1024 and `maxBufferedFrameBytes < maxLineBytes` are both rejected.
- `driverConformance`: unchanged results with default config.

## What Clay does after the fix

Clay sets `maxLineBytes` for the Codex driver in `clay-agent/src/workers/agent.ts` (where `createExternalWorker` builds the process-driver config), bumps the `@arnilo/prism*` pins, then reruns series B6 of the pilot (same PRD, same routes). Nothing else in Clay depends on the new key.

Suggested value to confirm with Prism: `maxLineBytes` 16 MiB for Codex, with `maxBufferedFrameBytes` at least as large. Codex caps its own command output near 1 MiB before JSON escaping, and escaping can multiply the size, so a few MiB is enough in practice, but 16 MiB leaves margin.

## Evidence

- Failed node: pilot build `01M9STT361JKD3PWG741A615CP`, T1 `implement` (Codex `gpt-6.1-terra`), error `jsonl_line_too_long: a line exceeded 1048576 bytes`, 14:57 local. Stored in the scratch HOME session database (`sessions-0.13.db`, node `t1`).
- Not captured: the exact message that was too long. Prism does not log it, and Codex's own rollout files for the run have no line over 170 KB, so the oversized line is on the app-server wire only. A debug option that records the method and size of an over-limit line would have made this easy to confirm (item 5 above covers the method name).
- Same run, other sub-tasks: validation author on Claude Code (jsonl-stream) did not hit the limit; its longest log line was about 59 KB.
- Full record: `test-plan/artifacts/225-dev-readiness/pilot/leg-a.md`, finding F-A3.
