# @arnilo/prism-tools/computer-use

The first-party Linux desktop tools as a Prism package. The default export is a `definePackage`
definition whose `setup` resolves the host-owned `computer-use-linux` MCP binary on `PATH`,
connects over stdio, supplies the upstream desktop tools through a tool source (so they are offered
only while the MCP bridge to the binary is open, read at each run start), and registers the bundled
`computer-use-linux` skill.

## Install

```bash
prism add @arnilo/prism-tools/computer-use
bun add -g @agent-sh/computer-use-linux   # the host-owned binary; Prism never downloads it
```

```jsonc
// manifest entry
{
  "name": "@arnilo/prism-tools/computer-use",
  "version": "^0.13.0",
  "integrity": "sha512-…",
  "config": {
    "display": ":0",
    "device": { "enabled": true, "requireApproval": true, "sandbox": "linux-desktop" },
    "runLimits": { "maxTurns": 32, "maxToolCalls": 200 }
  }
}
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `command` | `string` | `"computer-use-linux"` | Absolute path or a bare name resolved against absolute `PATH` entries. A missing command writes a `warn` note and registers nothing. Host or user scope only. |
| `args` | `string[]` | `["mcp"]` | MCP server arguments. Host or user scope only. |
| `display` | `string` | none | Sets `DISPLAY` in the child environment. |
| `includeSetupTools` | `boolean` | `false` | Exposes the host-only `setup_accessibility` / `setup_window_targeting` tools. |
| `approved` | `boolean` | `false` | Host approval for mutating calls. A static flag: mutating calls are denied in-tool until this is `true`. Per-call approval comes from the approval package, which asks for every call because these tools declare `effects: ["external"]`; with it installed, set `approved: true`. Host or user scope only. |
| `device.enabled` | `boolean` | `false` | Deny-by-default: device admission fails unless this is explicitly `true`. |
| `device.requireApproval` | `boolean` | `true` | Admission requires `approved` when set. |
| `device.sandbox` | `string` | none (required) | Host-owned sandbox identifier; admission fails closed without it. |
| `device.network` | `string` | none | Host-owned egress policy identifier. |
| `device.limits.maxChunkBytes` | `number` | 1,048,576 (1 MiB) | Largest screenshot/app-state payload; a bigger one becomes `dropped_oversize`. |
| `device.limits.maxConcurrentSessions` | `number` | 1 | Sessions that may hold the desktop at once. A session that is not a holder is refused `ERR_PRISM_DEVICE_SESSIONS` at the cap. |
| `device.limits.sessionIdleMs` | `number` | 300,000 (5 min) | A holder frees its seat after this long without a device call. Closing the session frees it at once. |
| `runLimits` | `object` | none (required) | Shared run accounting the device session must consume. `maxToolCalls` and `maxWallTimeMs` also cap each run's device calls in the tool (see below); other axes are enforced by the agent run and noted once as `info`. |

A missing `device.sandbox`, a missing `runLimits`, or an unresolvable `command` writes a `warn`
status note and registers nothing; it never throws. A host or test may supply its own MCP bridge by
providing the `computer-use.mcp` service; the bundled path dynamically imports
`@arnilo/prism-extensions/mcp`'s `connectMcpTools`.

## What it changes

`resolveDevicePolicy` and `assertDeviceAdmit` live in this package. A disabled device, a missing sandbox, or a missing approval fails closed.

Every device call, read or mutating, passes admission against live counts:

- **Seats.** The first device call from a session makes it a holder. A session that is not a holder is
  refused `ERR_PRISM_DEVICE_SESSIONS` while `device.limits.maxConcurrentSessions` sessions hold the
  desktop. Reads count too: a screenshot from a second session would show what the first is doing. A
  holder is released when its session closes (`session.closed`; `createComputerUseLinuxTools` returns
  `release(sessionId)` for hosts that wire the tools directly) or after `device.limits.sessionIdleMs`
  without a device call and with none in flight.
- **Per-run device limits.** `runLimits.maxToolCalls` caps device calls in one run, and
  `runLimits.maxWallTimeMs` caps the time since the run's first device call. Past either, the call
  fails `ERR_PRISM_DEVICE_RUN_LIMIT` naming the axis. The next run in the session starts its own count.
  `null` or an absent axis does not cap here.

```jsonc
{ "device": { "enabled": true, "sandbox": "vm-1", "limits": { "maxConcurrentSessions": 1, "sessionIdleMs": 120000 } }, "runLimits": { "maxToolCalls": 200, "maxWallTimeMs": 600000 } }
```

Registers the known upstream tools, each declaring `effects: ["external"]`:

| tool group | effects | notes |
| --- | --- | --- |
| read observations (`doctor`, `list_apps`, `list_windows`, `focused_window`, `get_app_state`, `screenshot`) | `["external"]` | admitted device (seat and run limits), no `approved` check |
| mutators (`activate_window`, `move_window`, `resize_window`, `scroll`, `click`, `drag`, `press_key`, `type_text`, `perform_action`, `set_value`) | `["external"]` | admitted device plus `approved`; serialized through one mutex |
| `setup_accessibility`, `setup_window_targeting` | `["external"]` | host-only; registered only with `includeSetupTools: true` |

Also registers the bundled `computer-use-linux` skill (`skills/computer-use-linux/SKILL.md`). It declares `requiresTools` for the sixteen always-present tools, so a request that narrows the tool list hides it, and its description opens with when to use it. The host-only setup tools are not named in its body.

## Capabilities

None. The package uses no gated `PackageAPI` member; the kernel redacts tool results through its own
redactor.

## Cost, security, and failure behavior

- Construction fails closed on non-Linux hosts and requires an explicitly enabled `desktop-control`
  device with a sandbox and shared run limits before connecting.
- Mutating calls are high-risk external mutations: they declare `effects: ["external"]` so the host
  approval hook gates them, and they additionally pass in-tool device admission — so an `approval`
  `auto` mode still cannot bypass `approved: false` or a missing sandbox.
- Two sessions cannot drive one desktop past `device.limits.maxConcurrentSessions`, and one run cannot
  make more device calls, or spend longer, than its `runLimits.maxToolCalls` / `maxWallTimeMs`.
- Observation results are marked `untrusted_external`, so the kernel wraps them in its envelope
  (`docs/tools.md`); screenshot/app-state payloads pass `acceptDeviceChunk` and oversize payloads
  become `dropped_oversize`.
- Importing the package is inert: `@arnilo/prism-extensions/mcp` is imported dynamically only during `setup`.

## Example

```ts
import toolsComputerUse from "@arnilo/prism-tools/computer-use";
import { createAgent } from "@arnilo/prism";

const agent = await createAgent({
  model,
  packages: [
    toolsComputerUse({
      display: ":0",
      device: { enabled: true, requireApproval: true, sandbox: "linux-desktop" },
      runLimits: { maxTurns: 32, maxToolCalls: 200 },
    }),
  ],
});
```

The 0.12 factory names stay exported: `createComputerUseLinuxTools`, `loadComputerUseLinuxSkill`,
`classifyComputerUseLinuxTool`, `isComputerUseLinuxTool`, `resolveCommand`, the
`COMPUTER_USE_LINUX_*` lists, and `MAX_SKILL_FILE_BYTES`.

## License

MIT
