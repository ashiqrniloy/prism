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

`allowCommands: "all"` (factory option only) runs every command and records a `trust_all` warning. `additionalContextLimit` (default 2,500 estimated tokens, `0` unlimited) caps injected context per handler; `maxOutputChars` (default 1,048,576) caps the characters of a command hook's stdout and stderr kept. A handler's `timeout` (seconds, default 600) bounds the wait for one run: when it expires the handler returns at once with `handler_timed_out`, even if a child it started still holds its output pipes. `allowCommands`, `env`, `inheritEnv`, `hookOutputDir`, `mcpClient`, `cwd`, `hashAlgorithm`, and `onWarning` are factory arguments on `hooksJson({ ... })`, not config. The default export has no allow-list, so a `command` handler in its config fails the load; `mcp_tool` handlers are unaffected.

## Failure behavior

A handler fails when it times out, cannot spawn, exits with a code other than 0 or 2, prints malformed output, or prints more than `maxOutputChars` on stdout (`output exceeded maxOutputChars`; a cut deny is never read as "no opinion"). By default (`onFailure: "continue"`, the Claude/Codex behavior) a failure records `handler_failed` or `handler_timed_out` and the event proceeds. A handler that should fail closed sets `onFailure: "block"`:

```jsonc
{ "PreToolUse": [{ "matcher": "shell", "hooks": [{ "type": "command", "command": "./scripts/policy.sh", "onFailure": "block" }] }] }
```

Then the failure blocks the event: `PreToolUse` denies the call (`hooks-json denied: <handler> failed (<reason>)`), `UserPromptSubmit` rejects the run, `PostToolUse` withholds the result, and `Stop` continues the run once with the failure as the reason (a Stop hook that keeps failing does not loop). `"block"` needs a synchronous handler; on an `async` one it fails the load. A hook killed by the run's abort is not a failure: the kernel already stops the run.

Exit code 2 still blocks whatever stdout holds.

## Claude and Codex files

A tool call is matched against its Prism name and its Claude Code name, so a hooks file written for Claude works without edits. Literal and regex matchers both see the alias (`"^(Edit|MultiEdit)$"` matches an `edit` call).

| Prism tool | Claude name |
| --- | --- |
| `shell` | `Bash` |
| `read` | `Read` |
| `write` | `Write` |
| `edit` | `Edit`, `MultiEdit` |
| `apply_patch` | `Edit`, `MultiEdit`, `Write` (its paths are in `.tool_input.patch`, not `.tool_input.path`) |
| `rename_symbol` | `Edit` (`.tool_input.path` is the file the symbol is in; the rename can change others) |
| `notebook_edit` | `NotebookEdit` |
| `glob` | `Glob` |
| `grep` | `Grep` |
| `web_fetch` | `WebFetch` |
| `web_crawl` | `WebFetch` (one call reads several pages of the site in `.tool_input.url`) |
| `web_search` | `WebSearch` |
| `delegate` | `Task` |

`tool_name` and `tool_input` stay Prism's: `tool_name` is `write`, and the arguments keep Prism's keys (`path`, not `file_path`). A Claude hook that reads `.tool_input.file_path` sees nothing; read `.tool_input.path`. The coding tools' argument shapes differ beyond renames (`edit` takes a list of edits), so the input is not rewritten.

On the first run, each literal alternative of a `PreToolUse` or `PostToolUse` matcher that names no registered tool, directly or through an alias of a registered tool, gets one `matcher_matches_nothing` warning naming it. Such a hook never runs. Regex matchers are not checked. Matchers are compiled once at load.

The `Stop` input carries `stop_hook_active: true` only when the run is already continuing because a Stop hook blocked (`RunEndPayload.continuations > 0`), and `turn`, the run's provider-turn counter. A hook that follows the Claude convention, exiting early when `stop_hook_active` is true, blocks once and then lets the run end. `limits.maxContinuations` still bounds a hook that ignores it.

## Security

Command hooks spawn an argv array. No shell. A pin (`hookCommandHash(handler, { cwd })`) covers the command, its args, and the bytes of every argv entry that resolves against `cwd` to a regular file inside `cwd` (at most 4 MiB each; a larger one fails the load). Executables outside `cwd` are pinned by name only. Before each run the handler re-hashes: a pinned script that changed does not spawn, records `untrusted_handler`, and a `PreToolUse` handler denies the call (`hooks-json denied: hook script changed since it was pinned`). Cost: one file read and hash per workspace script per hook run. A pin made by 0.14.x (argv only) fails the load with a re-pin message. Env values must be `env:` or `keyring:` refs (else `secret_literal`); they resolve through the credentials slot, and the resolved value is redacted from later events. A command hook does not inherit the host's environment: it starts from `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TZ`, `TERM`, `TMPDIR` and `PWD` (on Windows also `SystemRoot`, `windir`, `PATHEXT`, `COMSPEC`, `TEMP`, `TMP`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`), plus `env`. The factory option `inheritEnv: ["GIT_DIR", "SSH_AUTH_SOCK"]` adds parent variables by name, and `inheritEnv: "all"` passes the whole environment; neither is ever read from the hooks file.

Context over the inline limit spills to a file and the turn gets a pointer to it. By default the directory is private to the agent: one `mkdtemp(<tmpdir>/prism-hooks-)` (mode 0700) on the first spill, removed on `agent.dispose()`; each file is created 0600 and never overwrites one that exists. A host `hookOutputDir` is created 0700 if missing and kept after dispose; a symlink or a group- or world-writable directory fails the load.

A command hook cannot outlive its turn. On POSIX it runs as the leader of its own process group, and on timeout or on the run's abort the whole group gets `SIGKILL`, background children included. An aborted hook takes no decision, not even from output it already printed; it records `handler_failed` with the reason `aborted`. On Windows the tree is killed with `taskkill /T /F /PID`, or the child alone if `taskkill` cannot start. The abort is `HookContext.signal`, which the kernel sets on `run.input`, `tool.call`, `tool.result` and `run.end`. `SessionStart` runs outside a run and gets no signal; only its timeout bounds it.

## Related

Kernel hooks: [`docs/hooks.md`](../../../docs/hooks.md).
