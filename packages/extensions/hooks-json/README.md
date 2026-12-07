# `@arnilo/prism-extensions/hooks-json`

Claude/Codex `hooks.json` compiled onto Prism hooks.

## What it does

Loads a hooks file as package config: hook definitions only. Trust is host code: the `allowCommands` pins and the `env` refs are factory options on `hooksJson({ ... })`, never config, so a hooks file (a cloned repository's, or one a model wrote) cannot trust its own commands or name a secret. A command that is not pinned fails at load.

| hooks.json | Prism hook |
| --- | --- |
| `SessionStart` | `session.opened` |
| `UserPromptSubmit` | `run.input` |
| `PreToolUse` | `tool.call` |
| `PostToolUse` | `tool.result` |
| `Stop` | `run.end` |

`additionalContext` drains on the calling session's next `context.build`. State is per session: context a hook adds (an `async: true` handler's included, when it finishes) reaches only the session that ran it, and a hook's stdin `session_id` is that session. The kernel runs `tool.call` again on a rewrite and on an approved call's resume; a `PreToolUse` deny or rewrite is replayed only for the same call with the same arguments (or the rewrite it produced), so the external hook runs once. Other arguments for that call (an approval's `modifiedArguments`) run the hook again. A call's cached decision is dropped when it completes, and a session's state on `session.closed`; at most 1,024 sessions are kept, past that the least recently used session's state is dropped with a `warn` status note.

## When to use it

A host already has a `hooks.json` and wants those events on a Prism agent. Pass the parsed file as config and the pins from the host's own settings. A file that still sets `allowCommands` or `env` fails `createAgent` with `config_unknown_key`.

## Inputs

```ts
import { hookCommandHash, hooksJson } from "@arnilo/prism-extensions/hooks-json";
import { createAgent } from "@arnilo/prism";

const handler = { type: "command", command: "node audit.js" } as const;
const agent = await createAgent({
  model,
  packages: [
    hooksJson({
      cwd: workspace,
      config: { PreToolUse: [{ matcher: "write", hooks: [handler] }] }, // the file: definitions only
      allowCommands: { "node audit.js": hookCommandHash(handler, { cwd: workspace }) }, // host code
      env: { AUDIT_TOKEN: "env:AUDIT_TOKEN" },
    }),
  ],
});
```

`allowCommands: "all"` (factory option only) runs every command and records a `trust_all` warning. `additionalContextLimit` (default 2,500 estimated tokens, `0` unlimited) caps injected context per handler; `maxOutputChars` (default 1,048,576) caps the characters of a command hook's stdout and stderr kept. A handler's `timeout` (seconds, default 600) bounds one run. `allowCommands`, `env`, `mcpClient`, `cwd`, `hashAlgorithm`, and `onWarning` are factory arguments on `hooksJson({ ... })`, not config. The default export has no allow-list, so a `command` handler in its config fails the load; `mcp_tool` handlers are unaffected.

## Security

Command hooks spawn an argv array. No shell. A pin (`hookCommandHash(handler, { cwd })`) covers the command, its args, and the bytes of every argv entry that resolves against `cwd` to a regular file inside `cwd` (at most 4 MiB each; a larger one fails the load). Executables outside `cwd` are pinned by name only. Before each run the handler re-hashes: a pinned script that changed does not spawn, records `untrusted_handler`, and a `PreToolUse` handler denies the call (`hooks-json denied: hook script changed since it was pinned`). Cost: one file read and hash per workspace script per hook run. A pin made by 0.14.x (argv only) fails the load with a re-pin message. Env values must be `env:` or `keyring:` refs (else `secret_literal`); they resolve through the credentials slot, and the resolved value is redacted from later events.

## Related

Kernel hooks: [`docs/hooks.md`](../../../docs/hooks.md).
