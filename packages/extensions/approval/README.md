# @arnilo/prism-extensions/approval

Approval modes over tool `effects` and roots, as one `tool.call` gate. It does not parse tool names, except a `shell` command prefix on a static rule.

## Install

```bash
prism add @arnilo/prism-extensions/approval
```

```ts
import approval from "@arnilo/prism-extensions/approval";
import toolsCoding from "@arnilo/prism-tools/coding";
import { createAgent } from "@arnilo/prism";

const agent = await createAgent({
  model,
  packages: [toolsCoding({ root }), approval({ mode: "edits", rules: [{ tool: "shell", commandPrefix: "bun test" }] })],
});
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `mode` | `deny` \| `ask` \| `edits` \| `auto` | `ask` | How a non-read call is decided. Host or user scope only. |
| `roots` | `string[]` | `[]` | Extra roots that count as inside, beyond `coding.targets`. Host or user scope only. |
| `rules` | `{ tool, commandPrefix? }[]` | `[]` | Static allows. A `commandPrefix` matches a command whose first tokens equal its tokens (`bun test` matches `bun test --watch`, not `bun testx`), never a command with a shell operator (see below). Host or user scope only. |
| `timeoutMs` | `integer` | none | Prompt bound. A timeout is a deny. |
| `promptMaxChars` | `integer` (1,024–1,048,576) | `32768` | Longest prompt detail. A call whose rendered detail is longer is denied without a prompt. |

## Mode table

| Mode | `read` | `write` inside roots | `write` outside roots | `execute` / `network` / `external` |
| --- | --- | --- | --- | --- |
| `deny` | allow | deny | deny | deny |
| `ask` | allow | ask | ask | ask |
| `edits` | allow | allow | ask | ask |
| `auto` | allow | allow | allow | allow |

Declare `effects: []` only when the tool has no side effects. This gate allows such calls in every mode, including `deny`. If you are unsure, omit `effects`. The kernel then reports every effect kind, so `deny` blocks the call and `ask` prompts unless a rule or grant matches.

Inside roots comes from `coding.targets` plus `roots`. A missing service, or a call it does not report, counts as outside. `deny` blocks any call with a non-read effect, including one a rule would allow.

Inside roots follows the calling session: the handler passes the `tool.call` payload's `sessionId` to `coding.targets`, so a session bound to a worktree reports that worktree as its root (plan 165 Task 7). A write inside the bound worktree is inside roots; a write to the package root from that session is outside. Sessions with no worktree are unchanged.

## What it changes

Registers one decide handler, id `@arnilo/prism-extensions/approval:tool.call`. An `ask` confirms through `host.ui`, then a follow-up `select` of once or always. “Always” remembers the grant for this session in process memory only. Grants expire when the process exits. `dismissed`, a timeout, and a throwing prompt deny. `unavailable` returns `{ ask }`, so the kernel suspends and `session.resume` continues the call.

The `confirm` detail is the whole call: the tool name, a string `command` argument verbatim on its own lines, then every other argument as indented JSON with sorted keys (a `write` shows its `path` and full `content`). It is never cut. When it is longer than `promptMaxChars`, no prompt is shown and the call is denied with `<tool> denied: arguments too long to review in a prompt (<n> characters; promptMaxChars <m>)`; raise `promptMaxChars` to review larger calls. With no `host.ui`, or a UI answering `unavailable`, the `{ ask }` reason is `<tool> needs approval (arguments <n> characters)`, and the kernel's suspension carries the full call for the host to show. The detail is the model's own arguments, not passed through the kernel's secret redactor.

A matching rule or session grant allows without asking, except in `deny`.

Command rules and grants never cover a chained command. A `shell` command containing an operator or substitution (`;`, `&`, `|`, backtick, `$`, `(`, `)`, `<`, `>`, or a line break) matches no `commandPrefix` rule and no command grant, so the mode decides it (and `ask`/`edits` prompt). After the confirm, such a command is allowed once: the "always" select is not shown and no grant is stored. An "always" grant for a plain command stores its first two tokens (`git status --short` stores `git status`), matched token by token the same way as a rule. So a grant for `git status` covers `git status --short`, not `git statusx` and not `git status && rm -rf ./src`. A tool-level rule or grant (`{ tool: "shell" }`, or a grant for a call with no `command`) covers every call of the tool.

## Services provided

`tool-policy`: a frozen marker `{ package: "@arnilo/prism-extensions/approval" }`. It tells a tool package's unsandboxed default gate that this package decides, so `@arnilo/prism-tools/coding` stops asking before each `shell` command and leaves the call to the mode (plan 233 Task 3). `governance` provides the same marker; with both loaded, the first one set up holds it and the other skips it instead of failing with `service_conflict`.

## Failure behavior

Hard denies from a tool package stay in force in every mode, including `auto`, because any deny wins at `tool.call`. This package never returns `allow` in order to override another handler's deny.

`mode: "auto"` in a project-scope manifest cannot be rejected here: `PackageAPI` does not expose the entry's scope. A host that must refuse `auto` from project config checks the manifest scope itself. A code instance may select `auto`.

## Capabilities

`host-ui`.

## Example

`examples/coding-approval.ts` gates a real `edit` call from `@arnilo/prism-tools/coding` in `ask`
mode: the scripted host answers the `confirm` and the `once` follow-up, and the file changes, with
`@arnilo/prism-extensions/context-files` loading the same workspace. `examples/durable-approval.ts` covers the
suspension path with no UI.
