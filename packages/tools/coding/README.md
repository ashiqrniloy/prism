# @arnilo/prism-tools/coding

The first-party coding tools — file, search, and shell — as a Prism package. The default export is a
`definePackage` definition whose `setup` registers the tools into the session's tool registry.

## Install

```bash
prism add @arnilo/prism-tools/coding
```

```jsonc
// manifest entry, with every config field that has no default
{
  "name": "@arnilo/prism-tools/coding",
  "version": "^0.13.0",
  "integrity": "sha512-…",
  "config": { "root": "." }
}
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `root` | `string` | none (required) | The workspace root every file tool resolves against. Missing `root` fails the package load with a field-naming error. Host or user scope only. |
| `roots` | `string[]` | `[]` | Extra roots reported by the `coding.targets` service alongside `root`. Host or user scope only. |
| `readOnly` | `boolean` | `false` | Registers only `read`, `grep`, `glob` and `repo_map`, plus `diagnostics` and `code_nav` when `language.servers` is set. Host or user scope only. |
| `requireReadBeforeWrite` | `boolean` | `false` | `write`, `edit`, `notebook_edit` and `apply_patch` (each modified or deleted file) refuse a path the session has not `read` (`Refusing write to <path>: not read in this session…`) unless the call passes `force: true`; a new file needs `force` for `write` too. A file the session wrote itself counts as read; a deleted one no longer does. The schemas gain `force` only when this or `staleWrites` is set. Each session keeps its own record of the last 4,096 paths, dropped on `session.closed`. |
| `staleWrites` | `"refuse"` \| `"off"` | `"off"` | With `"refuse"`, the same tools refuse a file whose size or modification time differs from when the session last read or wrote it, unless the call passes `force: true`. See [Stale writes](#stale-writes). |
| `read.documents.pdf` | `boolean` | `false` | `read` returns the text of a PDF. Needs the optional `pdf-parse` peer; without it an info note says so and PDFs read as before. See [PDFs and notebooks](#pdfs-and-notebooks). |
| `read.documents.maxInputBytes` | integer ≥ 1 | 33,554,432 (32 MiB) | Largest PDF read. |
| `shell.enabled` | `boolean` | `true` | When `false`, `shell` is not registered and the effect-classified `delete`/`move` substitutes take its place. |
| `shell.timeoutMs` | `number` | tool default (600 s) | Default wall timeout for `shell`, converted to the tool's seconds option. |
| `shell.path` | `string` | resolved (see [Which shell runs commands](#which-shell-runs-commands)) | The shell `shell` and background processes run in. Must be an executable file, or the load fails with `prism-tools-coding: invalid shell.path`. Host-authored only; never taken from a tool argument. |
| `shell.background.maxProcesses` | `number` | `4` | Live background processes per session. At the cap, `shell({ background: true })` fails until one is killed with `shell_output({ id, kill: true })`. |
| `repository` | `object` | tool defaults | Shared repository limits for `grep`, `glob` and `repo_map`: `maxDepth`, `maxEntries`, `maxFiles`, `maxResults`, `maxConcurrency`, `maxScanBytes`, `maxFileBytes`, `maxMatches`, `maxPatternBytes`, `maxLineBytes`, `maxContextLines`, `maxTimeMs`, and `exclude`, plus `ripgrep` (`"auto"` default, or `"off"`): the host `grep` engine (see [Search engines](#search-engines)). `maxConcurrency` (default 8) bounds the files the JS search reads at once. |
| `sandbox` | `"none"` \| `"local"` \| `"native"` \| `"docker"` \| `"e2b"` | `"none"` | Shell and file-operation backend. `local` isolates commands and shares the host file tools. `native` builds the in-repo `unshare` backend; `e2b` builds with the key from `e2b.apiKey` through a dynamic `import()` of the optional peer; `docker` uses a digest-pinned image from the [Docker configuration](#hosted-sandboxes). A backend that cannot be built notes a warning and withholds `shell`. Invalid local path grants fail configuration. Host or user scope only. |
| `docker` | `{ image, executable?, user?, network?, onClose?, exportDir? }` | no image, discard on close | Host or user scope only. Requires a local digest-pinned image. JSON permits only `network: "none"`. |
| `local` | `{ engine?, executable?, network?, readPaths?, writePaths? }` | auto engine, no network | [Local filesystem sandbox](#local-filesystem-sandbox). Host or user scope only. |
| `guard` | `"auto"` \| `"off"` | `"auto"` | With `"auto"`, no filesystem isolation (`"none"` or `"native"`), and no package providing the `tool-policy` service, `shell` asks through `tool.call` before each command (a `host.ui` confirm, or a suspension when no UI answers). `@arnilo/prism-extensions/approval` and `governance` provide `tool-policy`, so loading either hands the decision to it, whatever the package order. `"off"` adds no ask; it is an explicit host decision and shows in `inspect()`. Host or user scope only. |
| `commandRules` | `{ match, decision, reason? }[]` | `[]` | Command rules for `shell` (max 256). `decision` is `allow`, `deny`, or `requireApproval`. Rules match the raw line and each simple command's lexed words (see [Enterprise deployment](#enterprise-deployment), item 3). Every matching rule is considered and the strictest wins: `deny`, then `requireApproval` (asks, even under `approval({ mode: "auto" })`), then `allow` (removes the guard's ask only when every simple command matched one), whatever the order. `match` written as `/pattern/` or `/pattern/i` is a regular expression compiled at setup (max 512 characters, no nested quantifiers such as `(a+)+`; an invalid one fails the load naming `commandRules[i]`); any other string is a substring. The built-in denies run first and no rule overrides them. Host or user scope only. |
| `protectedPaths` | `{ read?, write? }` | shipped lists (below) | Entries added to the shipped protected-path lists (max 128 per list). An entry is a pattern string (decision `ask`) or `{ pattern, decision?: "ask" \| "deny" }`. The defaults cannot be removed, and `guard: "off"` or a policy package does not turn them off. See [Protected paths](#protected-paths). Host or user scope only. |
| `egress` | `{ allow?, presets? }` | none | Egress allow-list for sandboxed shells, validated with `createEgressPolicy`. Without a sandbox backend it has no effect and notes a warning. Host or user scope only. |
| `git.enabled` | `boolean` | `true` | When `false`, no `git_*` tool is registered. |
| `checkpoints` | object | enabled, 256 MiB per session | Host or user scope only. See [Checkpoints and rewind](#checkpoints-and-rewind). |
| `git.commitIdentity` | `{ name, email }` | — | The author `git_commit` and workspace worktree commits use (each 1–256 characters, no newline or NUL). Without it the repository's `user.name`/`user.email` is used, else the user's global ones; with none, `git_commit` is not registered. |
| `language.servers` | server map | none | Language servers behind the opt-in `diagnostics`, `code_nav` and `rename_symbol` tools: name → `{ command, args?, languages, env? }`, where `languages` are LSP language ids (`typescript`, `typescriptreact`, `python`, …) and the package maps file extension → language. No servers means none of these tools and no server process. The whole `language` key is host or user scope only. See [Language servers](#language-servers). |
| `language.diagnosticsOnEdit` | `boolean` | `true` | `write`, `edit`, `apply_patch` and `rename_symbol` results end with the diagnostics the change added and resolved. No effect without servers. |
| `language.deltaSettleMs` | integer 1–5,000 | `500` | The longest one call waits for those diagnostics. |
| `checks` | named-check map | none | Registers `coding_check` only when at least one check is configured. Each value is `{ file, args, cwd?, env?, timeoutMs?, report? }`. A relative `cwd` resolves against `root`, or against the session's worktree. `report` is `{ format, path? }`; see [Check reports](#check-reports). Host or user scope only. |
| `todo.enabled` | `boolean` | `true` | When `false`, `todo_write` is not registered. |
| `todo.continueOnOpen` | `boolean` | `true` | When `false`, `todo_write` stays and the `run.end` continuation is not registered. |
| `principal.id` | `string` | none | Durable-effect tools fail closed without a host principal. When set, a different `ctx.principal.id` fails closed. |
| `e2b.apiKey` | `env:NAME` \| `keyring:NAME` | none | Ref only; a literal fails config validation. With `sandbox: "e2b"`, resolved through `prism.credentials.resolve` and passed to `createE2BSandbox`. Without it (or when it resolves to nothing) the backend fails closed with a warning naming `e2b.apiKey`. The key never appears in a note, error, event or `inspect()`. The whole `e2b` key is host or user scope only. |
| `e2b.template` | string | E2B base | E2B template id, no whitespace. |
| `sandboxLimits.maxCommands` | integer ≥ 1 | no cap | The lifetime exec cap of the sandbox the package builds. Every file-tool exec and every `shell` command counts; past it each exec fails with `sandbox exceeded maxCommands (<n>)`. Unset means no cap: the host's value is the cap. A sandbox a host builds itself with `createNativeSandbox`/`createE2BSandbox`/`createDockerSandbox` keeps those functions' own default of 100. The whole `sandboxLimits` key is host or user scope only. |
| `limits.maxSpillBytesPerSession` | integer ≥ 1 | 268,435,456 (256 MiB) | Bytes of spilled `shell` output kept per session. After each new spill the session's oldest spill files are deleted until the rest fit; one command still stops at its own 64 MiB cap. See [Shell output spill](#shell-output-spill). The whole `limits` key is host or user scope only. |
| `forge.token` | `env:NAME` \| `keyring:NAME` | none | Ref only. A literal fails config validation. Resolved through `prism.credentials.resolve` into the `coding.forge` service. |
| `workspace.enabled` | `boolean` | `true` | When `false`, no `workspace` service is provided. The whole `workspace` key is host or user scope only. |
| `workspace.worktreeRoot` | `string` | per-repository directory under the OS temp dir | Where worktrees are created. Every path is canonicalized and containment-checked under it. |
| `workspace.maxWorktrees` | `number` | `4` | Maximum active worktrees the service creates. |
| `workspace.diff.maxFiles` | `number` | `200` | Maximum files `workspace.diff` lists. |
| `workspace.diff.maxBytes` | `number` | `1 MiB` | Maximum bytes of one file's `diff` text; a larger file is listed with no `diff`. |
| `ceilings` | `object` | below | Host-only ceilings on values the model passes as tool arguments: `searchMatches` (10,000), `searchContextLines` (20), `repoResults` (10,000), `repoDepth` (128), `shellTimeoutSeconds` (3,600), `backgroundWaitSeconds` (60), `recursiveDeleteEntries` (100,000), `patchFiles` (64), `repoMapFiles` (4,000), `repoMapBytes` (262,144, at least 256). A larger argument is refused; the model never raises one. Code: `createCodingTools(cwd, { ceilings })`. Host or user scope only. |

An unknown key fails `createAgent` with the kernel's config error naming the key.

### Local filesystem sandbox

```json
{
  "root": "/srv/app",
  "sandbox": "local",
  "local": { "readPaths": ["/home/me/.bun"], "writePaths": ["/home/me/.cache/bun"] }
}
```

This isolates commands the model runs through `shell`, including background commands. Trusted package code still runs in the host process.
The default `engine: "auto"` selects `"bubblewrap"` on Linux (searching absolute PATH entries for `bwrap`) or `"seatbelt"` on macOS (`/usr/bin/sandbox-exec`).
Set `executable` to an absolute path to override the binary. Linux `"landlock"` requires an explicit, trusted landrun-compatible helper.
A missing engine or failed preflight leaves a warning and no shell. There is no fallback.

Commands can read system files, skill directories and `readPaths`, and write in the coding roots, `writePaths` and temporary storage.
`HOME` points to the primary root. Grant individual toolchain directories under your home as needed.
Each list accepts up to 64 existing absolute paths without `..`. Prism resolves symlinks and rejects the filesystem root, your home and its ancestors.
The default `network: "none"` requests isolation. `"host"` permits host networking.
The automatic shell guard skips its confirmation because the backend reports filesystem isolation. Command rules and policy packages still apply.
File tools use host containment and see shell writes immediately. See [security and engine limits](../../../docs/coding-security.md#local-filesystem-sandbox).

## Hosted sandboxes

For Docker, make the image available locally first. Replace the example digest with the image’s actual digest.

```json
{
  "root": "/srv/app",
  "sandbox": "docker",
  "docker": {
    "image": "ghcr.io/acme/dev@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "user": "1001:1001",
    "onClose": "export",
    "exportDir": "/var/lib/prism/exports"
  }
}
```

`executable` defaults to `docker`. Give an absolute path or a Docker-compatible binary name such as
`podman`. Lookup searches only absolute entries on `PATH`. The default user is the process’s numeric
`uid:gid`. If either is zero, supply an explicit non-root pair. Invalid users and unpinned images fail
setup. Without a Docker block, setup warns about `docker.image` and withholds `shell`.

Each agent imports the read-only source once into a temporary `/workspace`. By default
(`onClose: "discard"`), setup warns that disposal loses the edits. With `"export"`, disposal writes
a bounded `<container-id>.tar` and matching `.json` metadata to an absolute host directory outside
`root` and all extra `roots`. Use a host-controlled directory on a filesystem supporting hard links.
Check for both files before using the export. Prism never applies the archive to your checkout.
See [Docker sandbox inputs](../../../docs/coding-security.md#docker-sandbox-inputs) for the library options.

## What it changes

Registers sixteen tools into the agent's tool registry (plus `diagnostics`, `code_nav` and `rename_symbol` when `language.servers` is configured and the sandbox is not Docker or E2B), each with a declared `effects` annotation:

| tool | effects | notes |
| --- | --- | --- |
| `read`, `grep`, `glob`, `repo_map`, `diagnostics`, `code_nav` | `["read"]` | observation only; never mutate the workspace |
| `write`, `edit` | `["write"]` | durable local mutation, classified for recovery |
| `apply_patch` | `["write"]` | one unified diff over several files, all or none |
| `notebook_edit` | `["write"]` | one cell of a Jupyter notebook |
| `rename_symbol` | `["write"]` | only with `language.servers` |
| `delete`, `move` | `["write"]` | only when `shell` is not registered (`shell.enabled: false`, or a sandbox backend that withheld the shell) |
| `shell` | `["execute"]` | `exclusive: true`, so a provider turn containing it dispatches sequentially Host or user scope only. |
| `shell_output` | `["execute"]` | registered only with `shell`, and only when the backend can start a long-running process |
| `git_status`, `git_diff` | `["read"]` | registered unless `git.enabled` is `false` or `readOnly` is set |
| `git_commit` | `["write"]` | durable; needs a principal; registered only when a commit identity resolves (see below) |
| `git_pr_handoff` | `["external", "network"]` | durable; forge token is a ref, never a literal |
| `coding_check` | `["execute"]` | only when `checks` has at least one entry |
| `todo_write` | `[]` | transcript only; `run.end` id `@arnilo/prism-tools/coding:run.end#todo` continues while items stay open |
| `ask_user_decision` | `[]` | asks through `host.ui`; `unavailable` suspends |

The rule is one tool per job: `shell` covers what no dedicated tool does — `git branch`, `git worktree`,
`git apply`, `rm`, `mv`, and directory listing are all `shell` calls or `workspace`-service operations,
not extra tool schemas. `delete` and `move` exist only for a host with no shell, where their
effect classification is what recovery clears up after.

The read subset (`readOnly: true`) registers the read tools only. Git, checks, todo, and `ask_user` stay off in that mode.

The package ships no skill. A `coding-workflow` skill was measured and removed (plan 215 Task 11): on the paired items it changed nothing (the one hazard it targeted, deleting a directory that code still reads, passed in 1 of 9 runs with it and 0 of 9 without), and Qwen never loaded it unprompted. See [the evidence](../../../docs/_evidence/skill-evals/211/v3/coding-workflow.preload.md).

## Editing tools

### Several files at once

`apply_patch { patch }` takes one unified diff: `--- a/x` and `+++ b/x` to modify, `/dev/null` as the old name to add, and as the new name to delete. Every hunk must match the current files exactly. A hunk is taken at its stated line, shifted as the hunk before it was. Otherwise it must fit at exactly one place: if it fits at several, the patch is refused and the error lists the lines. The result says which hunks moved. If one hunk of one file does not fit, nothing is written and the error names the file and the hunk. If a write fails part-way, the files already written get their bytes and mode back, and the error names any that could not be restored. Directories made for a new file stay, and a deleted file that has to be put back loses its hard links.

Refused: renames (use `move`), copies, binary patches, file modes, links, absolute paths, one path used both as a file and as a directory, and more than `ceilings.patchFiles` files, 1 MiB of patch or 8 MiB per file. Names are literal: `~`, `@` and `file://` mean nothing in a patch. Line endings are kept. One call is one checkpoint. A file that could not be put back stays in the checkpoint, so it can still be rewound.

### Stale writes

With `staleWrites: "refuse"`, `write`, `edit`, `notebook_edit` and `apply_patch` compare the file with the session's last read or write of it. If something else changed it, the call writes nothing and answers `Refusing write to <path>: the file changed since you last read it. Read it again.` The model reads the file again, or passes `force: true`. A forced `edit`, `notebook_edit` or `apply_patch` does not count as reading the other change, so the next one is refused again until a `read`.

It is off by default because a formatter or watcher that rewrites files after each edit would cause a refusal on the next edit. The check compares size and modification time, so a change that keeps both is missed. `delete`, `move` and `rename_symbol` are not checked.

### PDFs and notebooks

With `read.documents.pdf`, `read` returns up to 50 KB of a PDF's text, from at most 500 pages, and says so when it stops early. `offset`, `limit` and `findText` do not apply. Each PDF is parsed in a worker thread of the host, even when the file comes from a container, and is stopped on abort or after 30 seconds. **Memory is not bounded:** a PDF under 1 MiB can expand to about 2 GiB, so leave this off where PDFs may be hostile.

`notebook_edit` replaces, inserts or deletes one cell of an nbformat 4 notebook, addressed by `cellId` or by 0-based `index`. The other cells keep their exact bytes. Replacing a code cell clears its outputs. It never runs a cell.

### The repo map

`repo_map { path?, maxFiles?, maxBytes? }` lists files with their top-level declarations (`  function price :12`), without bodies: 400 files and 32 KiB by default. TypeScript, JavaScript, Python, Go, Rust and Java are outlined with a lexical scan. Where a language server is configured, its symbols are used instead. Servers get at most 2 seconds per call, and one that runs out of time is skipped for a minute. Ignored files and paths on the protected read list are left out.

## Language servers

```json
{
  "root": ".",
  "language": {
    "servers": {
      "ts": { "command": "typescript-language-server", "args": ["--stdio"], "languages": ["typescript", "typescriptreact"] }
    }
  }
}
```

- `diagnostics` reports a file's problems.
- `code_nav { operation }` answers `definition`, `references` and `hover` for a `path`, `line` and `column` (1-based), and `symbols` for a `query`. Locations outside the workspace or in read-protected files are left out and counted. **Hover text is not filtered:** it can quote types or values declared in a protected file. `symbols` takes an optional `path`, a file to open first, which some servers need before they know the project. A server that fails is named, and the others still answer.
- `rename_symbol { path, line, column, newName }` renames in every file, all or none. Each file the server names goes through the same root and protected-path check as `write`. A file under `deny` or outside the roots refuses the whole rename. So does one that would need approval, because the host cannot be asked half-way.

Servers cover the working directory, not the extra `roots`. They run on the host and cannot see a container's files, so with `sandbox: "docker"` or `"e2b"` none of the three tools is registered. A worktree's servers stop once no open session is bound to it.

After a change to a file a server handles, the result ends with `Diagnostics: +2 new, -1 resolved` and up to 20 new ones. Many servers publish in stages and may still have been working when the file was changed. What cannot be told apart from an older problem is listed under `Diagnostics: N that may be older than this change`. `N no longer reported so far` means the server has not confirmed that they are resolved. Each such call can take up to `language.deltaSettleMs` longer, and with servers that do not repeat an empty result, such as typescript-language-server, a clean edit takes all of it. A slow or failed server never changes the result: the diagnostics are left out, and come with the next change to that file.

## Check reports

With `report`, `coding_check` reads the runner's own report and answers with counts and failures instead of only its raw output:

```json
{
  "checks": {
    "test": {
      "file": "bun",
      "args": ["test", "--reporter=junit", "--reporter-outfile=.report.xml"],
      "report": { "format": "junit", "path": ".report.xml" }
    }
  }
}
```

| `format` | Read from | Notes |
| --- | --- | --- |
| `junit` | `path` | needs the optional `fast-xml-parser` peer |
| `jest-json` | `path` | Jest `--json --outputFile`, Vitest `--reporter=json --outputFile` |
| `tap` | stdout | leaf tests only; `# TODO` counts as skipped |

`path` must be relative to the check's `cwd` and inside it. The old report is deleted before the run, so an answer never comes from an earlier one. `metadata.report` holds `total`, `passed`, `failed`, `skipped` and up to 100 `failures` (`suite`, `test`, `file`, `line`, `message`), and the text lists the first 10. A report that is absent, malformed or needs a missing peer sets `metadata.reportError` (`report_missing`, `report_invalid`, `report_unavailable`). The exit code stays the verdict.

A `junit` report is read up to 2 MiB (about 11,000 tests), the others up to 8 MiB; past that the answer is `report_invalid` and the text says why. Only the check's `cwd` contains the report path, not the coding roots, so a check whose `cwd` is outside them has its report deleted and read there. Long messages are cut at whitespace so that no partial token is left, but a secret with spaces or several lines may still show in part.

## Hard denies and the `coding.targets` service

One `tool.call` decide handler, id `@arnilo/prism-tools/coding:tool.call#hard-deny`, returns
`{ deny }` for:

- any path argument of its own tools that resolves, after realpath and symlink resolution, outside
  `root` ∪ `roots` — except a read-effect call (`read`, `glob`, `grep`, `diagnostics`) may also
  resolve inside a skill's directory, which is a read-only extra root. An `apply_patch` call is judged on
  every path its diff names; one that does not parse is denied
  (`apply_patch denied: patch could not be parsed`);
- a `shell` command whose raw line or any simple command matches a configured deny `commandRules` entry (or a built-in deny pattern);
- a mutating tool when `readOnly` is set — defence against a host that re-adds a tool;
- `write`, `edit`, `apply_patch`, `notebook_edit`, `rename_symbol`, `delete` or `move` (either side) on a path with a `.git` segment below its root
  (`.git/config`, `sub/.git/hooks/x`, a worktree's `.git` file), reason
  `<tool> denied: path is inside a git directory`. Reads stay allowed. This is the `.git/` entry of
  the shipped write list (decision `deny`), so a host cannot remove it.

With a container backend (`sandbox: "e2b"` or `sandbox: "docker"`) the root is `/workspace`,
which exists only inside the container. There the handler checks paths lexically: each argument is
resolved with `posix.resolve("/workspace", path)` (after the same `~`, `@` and `file://` handling)
and is inside when it equals the root or starts with `/workspace/`; no host `realpath` runs, and
protected paths match that lexical path. The in-sandbox operations still refuse any path outside
`/workspace`. `roots` and skill directories are not offered as roots there, because the container
cannot see them; a non-empty `roots` gives a `warn` status note. `native` shares the host tree and
keeps the realpath check. A sandbox the package built is closed when the agent is disposed.

### Protected paths

Inside the roots, some files are reached only after the host is asked. After the containment check,
the handler matches each path argument's realpath, relative to its root, against two lists:
`read`, `grep`, `glob`, `repo_map`, `diagnostics` and `code_nav` check the read list; `write`, `edit`,
`apply_patch`, `notebook_edit`, `rename_symbol`, `delete` and `move` (both `from` and `to`) check the write list. A match returns `{ ask: "read of a protected path (.env)" }`
(or `write of …`); the reason names the list and the pattern, never file content. The strictest
match wins (`deny` over `ask`). An `ask` outranks an `allow` from `approval` (the `tool.call`
combination is deny > rewrite > ask), so a protected path asks even under `approval({ mode: "auto" })`;
with no `host.ui` answer the run suspends, as every ask does. Because matching is on the realpath,
an in-root symlink to `.env` is matched as `.env`.

Patterns are matched case-insensitively:

- a name with no `/` (one `*` allowed) matches the file's basename at any depth: `.env`, `*.pem`;
- a pattern ending in `/` matches that directory wherever its segments appear, and everything under
  it: `.ssh/`, `.github/workflows/`;
- any other pattern with a `/` is one exact path from the root: `config/secrets.yaml`.

An empty, absolute or `..` pattern, more than one `*`, a pattern over 256 characters, or more than
128 host entries in one list fails `createAgent` naming `protectedPaths.<list>[i]`.

Shipped read list (decision `ask`): `.env`, `.env.*` (except `.env.example`, `.env.sample`,
`.env.template`), `.npmrc`, `.pypirc`, `.netrc`, `.git-credentials`, `*.pem`, `*.key`, `id_rsa*`,
`id_ed25519*`, `id_ecdsa*`, `.aws/`, `.ssh/`, `.docker/config.json`, `.kube/config`.

Shipped write list: every read entry, plus `.github/workflows/`, `.gitlab-ci.yml`, `.circleci/`,
`.husky/`, `.prism/`, `.claude/`, `package.json`, `.gitattributes`, `.gitmodules` (decision `ask`),
and `.git/` (decision `deny`). Both lists are exported as `DEFAULT_PROTECTED_READ` and
`DEFAULT_PROTECTED_WRITE`; `compileProtectedPaths(config)` builds what the handler uses.

```jsonc
{ "root": "/srv/app",
  "protectedPaths": {
    "read":  ["config/secrets.yaml"],
    "write": [{ "pattern": "migrations/", "decision": "deny" }] } }
```

`grep` and `glob` walking a directory skip files on the read list without reading them and report
the count as `filesSkippedProtected` in the result metadata. A file named directly in `path` is the
handler's decision, as above. A repository backend that does not honor `skipPath` (a host index, a
custom backend) has its skipped files dropped from the result by the tool.

The handler ignores tools it did not register. The kernel's `tool.call` rule is any-deny-wins, so the
deny holds under `approval` `auto`, under a host `allow` hook, and from a custom loop. Reasons name
the root and the tool, never file contents.

The same handler guards shell commands with host filesystem access. Docker and E2B declare
`filesystemIsolated: true`, so this guard adds no prompt. With `guard: "auto"` (the default),
`sandbox: "none"` or `"native"`, and no `tool-policy` service, it returns
`{ ask: "shell has host filesystem access without a tool-policy package" }` for every `shell` call
that is not denied. The kernel resolves the ask: a `host.ui` confirm that shows the redacted
arguments, or a suspended run when no UI answers. The service is looked up per call, so a policy
package listed after `coding` still takes over. A `shell` the host removed with `disable.tools` is
never asked about. Writes outside the roots are denied above, so `shell` is the only call the gate
asks about; reads and in-root writes never ask. The package does not reimplement modes, rules, or
grants — loading `@arnilo/prism-extensions/approval` (any mode) or `governance` hands the decision to
that package.

The package also provides the `coding.targets` service:
`targets(name, args, context?) → Promise<{ paths, roots } | undefined>` (a promise since plan 267
Task 7: `read`'s host path fallbacks probe the filesystem asynchronously). `paths` are absolute; `roots` is
`root` plus `roots`, and for `read`, `glob`, `grep`, and `diagnostics` also the directory of every
effective skill that has an absolute `path` (`dirname(skill.path)` from `prism.skills.list()`).
Unknown tool names return `undefined`. Approval (plan 154 Task 6) reads it instead of parsing tool
names, so it sees the same skill directories.

Those skill roots are read-only. A mutating tool (`write`, `edit`, `delete`, `move`) never receives
them, so a write under a skill directory outside the workspace is still hard-denied, and `shell` is
unaffected. The list is read lazily after setup and the derived directories are cached until the
list's paths change; a missing or failed list keeps the coding roots. `createCodingTargets` takes an
optional fourth argument for that source; without it there are no skill roots. A symlink inside a
skill directory that escapes it is rejected by the same realpath containment as any other path.

A call from a session bound to a worktree reports that worktree as the session's root (see
[Worktree roots for one session](#worktree-roots-for-one-session)): a relative argument resolves
against the worktree, and a path inside the main `root` is outside the reported roots. Approval and
the hard-deny hook pass the `tool.call` payload's `sessionId`, so both follow the session.

`createCodingApprovalPolicy` and its `ExecutionPolicy` approval callback were removed in plan 154
Task 4 — prompting is `@arnilo/prism-extensions/approval`'s job. Command rules
(`evaluateCommandRules`) and the sandbox adapters stay as named exports. Path containment is the
kernel's `resolveContainedPath` / `createContainedPathResolver` (`@arnilo/prism`), and `./coding`
no longer exports `assertPathInsideRoots`, `isPathInside` or `isPathInsideReal` (plan 253 Task 4).

## Checkpoints and rewind

By default, `write`, `edit`, `apply_patch`, `notebook_edit`, `rename_symbol`, `delete` and `move` save each affected file's previous bytes and mode before changing it. A move includes both paths. Each tool call produces one checkpoint. **Shell edits are not captured.** Neither Git operations nor external editors create checkpoints.

### Services provided

A trusted host package can use the session ID from its caller to list checkpoints newest first and undo a call together with all later calls.

```ts
const history = prism.services.consume<CodingCheckpointService>("coding.checkpoints");
const [latest] = (await history?.list(sessionId)) ?? [];
if (history && latest) {
  const { restored, refused } = await history.rewind(sessionId, latest.checkpointId);
}
```

Summaries include the tool, turn, run, root-relative paths and file count. Rewind restores files or deletes files the agent created. It checks each path independently and returns refusals with reasons. If a file changed since the last recorded mutation, inspect it before passing `{ force: true }` as the third argument. Force bypasses the content check only. Root containment and protected paths still apply. Successful restores form one new checkpoint, so the host can undo a rewind.

### Commands

Run `coding:rewind <checkpointId>` in the owning session. The host call is
`agent.commands.run("coding:rewind", { checkpointId }, { session })`. Only the service accepts force. The model has no rewind tool.

### Storage and cost

Capture costs one pre-image per file per call. Identical bytes share a private blob within a session. Set `checkpoints.enabled: false` to avoid this I/O and disable the service and command. The default directory is a private agent directory under `os.tmpdir()/prism-coding-checkpoints`. A custom `checkpoints.dir` must be absolute and outside every workspace root. Session directories use mode `0700` and files use `0600`.

When stored bytes exceed `checkpoints.maxBytes` (default 256 MiB), the oldest calls expire and an info note reports the count. An expired ID raises `checkpoint_expired`. An unknown ID or one from another session raises `checkpoint_not_found`. The default `keep: "none"` removes history on session close. Use `keep: "session"` to retain it across session handles until agent disposal. History is local to the running agent.

With checkpoints enabled, `git_commit` refuses unrelated dirty paths and leaves the user's stash alone. The standalone Git library still accepts `createCheckpoint`.

## Workspace service

When `root` is inside a git repository the package provides the `workspace` service
(`prism.services.provide("workspace", …)`); outside one it emits an informational `status.note` and
provides nothing. It replaces the durable 0.12 workspace lifecycle: records, leases,
checkpoints, and multi-repository identity are gone, and Phase 16 moves those into
`@arnilo/prism-extensions/workflows`. The service is available in `readOnly` mode too — it is a service, not a
tool, and no tool reaches it.

```ts
const workspace = prism.services.consume<WorkspaceService>("workspace");
const wt = await workspace.worktree.create({ sessionId: child.id });
const overlay = await workspace.excludeOverlay(wt.path, [{ path: ".agents/hooks.json", content: "{}" }]);
const { changes } = await workspace.diff(wt.path);
const merged = await workspace.merge(wt.path, { into: "main", commit: { message: "delegated change" } });
if (merged.status === "conflict") console.log(merged.files);
await overlay.dispose();
await wt.dispose({ force: true });
```

| member | behavior |
| --- | --- |
| `worktree.create({ branch?, base?, sessionId? })` | Adds a linked worktree under `worktreeRoot` on a new branch (default `prism/<short id>`) from `base` (default `HEAD`), locks it with a `prism-workspace:` reason, and returns `{ path, branch, base, parentBranch, sessionId?, dispose }`. `base` is the resolved commit the branch started at. `parentBranch` is the main tree's checked-out branch at creation, recorded because `merge` only accepts a branch name; `HEAD` means the main tree was detached. `sessionId` binds the worktree for tool routing (see [Worktree roots for one session](#worktree-roots-for-one-session)); under a sandbox the binding fails with `workspace_sandbox_unsupported`. A session holds at most one live worktree: a second `create` (or a `rebind` of another path) for a session that already holds one fails with `workspace_session_bound` and creates nothing, so `bound(sessionId)` is never ambiguous. Reuse the held worktree through `bound`, or dispose it first. More than `maxWorktrees` active worktrees fails with `workspace_limit`; a destination outside `worktreeRoot` fails with `workspace_path_escape`. |
| `worktree.bound(sessionId)` | The active worktree bound to that session, or `undefined`. |
| `worktree.rebind({ path, sessionId, branch?, base? })` | Re-adopts a worktree a dead process left behind and binds it to `sessionId`, so a resumed workflow node runs in its recorded worktree. It fails closed with `workspace_unknown` unless the path is inside `worktreeRoot`, registered with git, locked with this service's `prism-workspace:` marker, and on `branch` when given. `base` defaults to the merge base of the branch and the main tree's `HEAD`. Idempotent for the same session; counts against `maxWorktrees`; refused under a sandbox. Never creates a worktree. |
| `diff(path, bounds?)` | `{ changes, truncated }` for tracked changes against the worktree's `base` plus untracked files. Paths are worktree-relative and each entry is the driver kit's `FileActivity` shape. A file whose diff exceeds `maxBytes` is listed with no `diff`; more than `maxFiles` sets `truncated`. Overlay files never appear. |
| `merge(path, { into, commit? })` | Merges the worktree's branch into `into`. Everything is decided before anything moves: the merge tree is probed with `git merge-tree --write-tree`, so a conflict returns `{ status: "conflict", files }` with both trees, the index, and every ref unchanged. A clean merge returns `{ status: "merged", commit }` and advances `into` with a compare-and-swap; when `into` is checked out somewhere, that worktree is fast-forwarded so its index and files stay consistent. |
| `commit(path, { message })` | Records the worktree's pending changes (tracked and untracked) on the worktree's own branch, without merging it, and returns `{ commit }`. A clean worktree creates nothing and returns its current tip. Use it before keeping a branch for a person, so the kept branch carries the work and not just its commits. Needs a configured commit identity, like `merge`. |
| `excludeOverlay(path, files)` | Writes the overlay files into the worktree and excludes them through one marked block in the git common directory's `info/exclude` (the same writer the driver kit's `overlay()` uses). Returns `{ dispose }`. |
| `dispose({ force? })` | Removes the overlays and their exclude blocks, unlocks and removes the worktree, drops the session binding, and deletes the branch when git considers it fully merged. Refuses a dirty worktree unless `force`, and is idempotent. |

A service created with `createWorkspaceService({ onEvent })` emits the frozen coding lifecycle event
`worktree_changed` — `{ action: "add", path }` after `worktree.create` succeeds and
`{ action: "remove", path }` after `dispose` removes one — through the same
`createCodingLifecycleEmitter` cap checks as the file tools, so a host that maps coding events (the ACP
lifecycle mapper) sees worktree movement. Events are host-wired: the package registers no listener and
the plugin passes no sink.

The package does wire the file tools' `onEvent`: `write`, `edit`, `delete` and `move` (host and
sandbox backends) publish two package events through `prism.events.emit`, which a host observes as
`package.event` with `package: "@arnilo/prism-tools/coding"`:

| Event name | Data |
| --- | --- |
| `coding.file_changed` (`CODING_FILE_CHANGED_EVENT`) | `{ path, op, toolCallId? }`: `op` is `write`, `edit`, `delete` or `move`; `path` is relative to the root that holds it (the session's cwd first, then `roots`) |
| `coding.permission_denied` (`CODING_PERMISSION_DENIED_EVENT`) | `{ reason, toolName, toolCallId?, approvalId? }` when a tool's execution policy refuses a call |

Events carry no file content and no absolute host path; a path under no root is not published.

Merge semantics and safety:

- A **dirty worktree** is refused without `commit`. With `commit`, the worktree's live state (tracked
  and untracked) is folded into a dangling commit, and the index is restored exactly if the merge
  turns out to conflict — so a conflict changes nothing at all. On success the worktree's branch
  advances to that commit, and the merge commit records it.
- A **dirty checked-out target** is refused with `workspace_dirty_target`; a clean one is
  fast-forwarded to the merge commit.
- The service never pushes, never resolves a conflict, and never invents a commit identity: it reads
  the repository's configured `user.name`/`user.email` and fails with `workspace_identity_missing`
  when there is none. A git too old for `merge-tree --write-tree` fails with
  `workspace_git_unsupported`.
- The **main worktree is never removed, locked, or reset** (`workspace_main_immutable`), and a path
  that is not a worktree this service created is refused (`workspace_unknown`).
- The remote URL is never stored or logged.

Cost: package setup costs one `git rev-parse` probe. Git is spawned only on service calls, through
the bounded `GitOperations` runner; a worktree's own instance is created on its first use and
dropped on dispose.

`GitOperations.apply` refuses a dirty worktree for both `apply` and `reverse` unless
`createCheckpoint: true` stashes a checkpoint first. When an apply fails without a checkpoint,
it restores only the tracked paths the patch names (never the whole tree) and reports
`restored: false`, with the reason in `output`, when that restore fails or skips a path outside
the worktree.

### Worktree roots for one session

A worktree bound with `worktree.create({ sessionId })` routes that session's tool calls into the
worktree. One wrapper at registration (`createWorktreeRouting({ base, create, workspace })`) wraps
each registered tool's `execute` with a lookup of the calling session's worktree and dispatches to
the instance built for that worktree. Relative paths then resolve inside the worktree, the tools'
own containment follows it, and `coding.targets` reports the worktree as that session's root. Tool
names, descriptions, and schemas are unchanged, and no tool reads the binding.

- The binding lives only in the service's memory, keyed by session id. It is never read from tool
  arguments or model output, so a model cannot claim a worktree.
- An unbound session — and any session id the service does not know — runs with `root` exactly as
  before.
- Instances are built once per bound worktree and dropped on `dispose`; the wrapper also drops a
  session's instances on the `session.closed` hook (there is no `session.deleted` event), and a
  session rebound to another worktree rebuilds.
- From a bound session a write to the main `root` is denied: the hard-deny hook reports roots
  `[worktree, ...roots]`, and `delete`/`move` refuse it through their own containment too. From any
  other session a path inside the worktree is outside that session's roots and is denied the same
  way.
- With a container backend (`e2b`) the workspace service is not served (an `info` status note says
  why): worktrees are host checkouts and the container's `/workspace` is not on the host.
- With `sandbox: "native"` or `"local"`, `worktree.create({ sessionId })` fails with
  `workspace_sandbox_unsupported`: a routed worktree path is outside the sandbox root. `create`
  without `sessionId` still works, for a human to inspect.

### Tool reference

| tool | input | result |
| --- | --- | --- |
| `shell` | `{ command, timeout?, background? }` | Combined output + `metadata.exitCode`; 600-second default timeout and 64 MiB total-output cap. Non-zero exit is **not** an error (the output ends `[Command exited with code N]`). A command ended by a signal (segfault, OOM kill, `kill`) **is** an error: the output ends `[Command killed by SIGSEGV]` and `metadata` holds `exitCode: null` and `signal`; the local and `native` backends report signals, while Docker and E2B report them as `128 + n` exit codes. Output past the tail cap is spilled to a file named in the result (`Full output: <path>`, `metadata.fullOutputPath`); see [Shell output spill](#shell-output-spill). With `background: true` the command keeps running: the call returns `Started process <id>` plus the first output, waiting for it only until the one-second window closes, and `metadata.processId` names it. |
| `shell_output` | `{ id, waitSeconds?, kill? }` | Output produced since the previous call for that id (tail-capped like `shell`), whether it is still running, and its exit code once it ended. `waitSeconds` (default 0, max 60) waits for the process library's next publication — a chunk or the exit — rather than polling, and one call returns everything that accumulated in whole chunks up to twice the tail cap; `kill: true` ends it. Another session's id is an error; every process is killed on `session.closed` and on `agent.dispose()`. |
| `read` | `{ path, offset?, limit?, findText?, findMode? }` | Streamed bounded text page with each line prefixed by its 1-based number and a tab (`12\treturn 1;`), or bounded `[note, ImageContent]`. The prefix is not part of the file; the page caps count it. |
| `write` | `{ path, content }` (plus `force?` only when the host set `requireReadBeforeWrite`) | Full overwrite; bounded UTF-8 input. Without the guard the schema has no `force` and the description says nothing about one. |
| `edit` | `{ path, edits: [{oldText,newText}] }` (plus `force?` only with `requireReadBeforeWrite`) | **Exact-match only**: `oldText` must be copied from `read` without its line-number prefix; a miss fails with a `Nearby` hint (and a "remove the prefixes" hint when every line is numbered) and never strips or edits; duplicates and overlaps fail closed. A file with a NUL byte in its first 8 KiB is refused (`edit refuses binary file <path>`), and so is one that is not valid UTF-8 (`edit refuses <path>: not valid UTF-8; use write to replace the whole file`); nothing is written. Matching runs on LF-normalised text with the BOM stripped, but only the matched spans are rewritten: every other byte, including each line's own CRLF, LF or CR ending and the BOM, is kept, and inserted lines take the ending of the region they replace. Success reads `Edited <path>: N block(s).` followed by the changed lines with their new numbers, two lines of context, capped at 40 lines. |
| `grep` | `{ pattern, literal?, path?, glob?, caseSensitive?, includeHidden?, context?, maxMatches?, outputMode?, mode? }` | Regex by default in a terminate-able worker (`literal: true` matches text); ripgrep-style output — `path:line:text`, `path-line-text` context, `--` between groups, each line once; `outputMode`: `content` \| `files_with_matches` \| `count`; `mode` only when the host enabled an indexed mode. |
| `glob` | `{ pattern, path?, includeHidden?, maxDepth?, maxResults?, offset? }` | Filename match (`*`/`?`/`**`). Braces expand (`{ts,tsx}`, bounded to 128 alternatives / 4096 bytes; unbalanced, nested, or empty braces are errors) unless the host passed `braceExpansion: false`. Files only. |
| `diagnostics` | `{ path }` | Only with `language.servers`. The language server's diagnostics for one file as `path:line:col severity message` (1-based), after a document refresh; a server that cannot start is a tool error naming the server plus one `status.note("warn", …)`. |
| `delete` | `{ path, recursive? }` | Only when `shell` is absent. High-risk: file or empty dir only; **no trash**. A workspace root itself (`.`, its absolute path, an extra root, a session's worktree root or a skill directory) is refused with `delete denied: path is a workspace root` before anything is touched; a link to one is deleted as the link. |
| `move` | `{ from, to, overwrite? }` | Only when `shell` is absent. High-risk rename/move; `overwrite` default false; **no trash**. |

Factories: `createCodingTools`, `createReadOnlyTools`, and the per-tool factories
`createShellTool`, `createShellOutputTool`, `createReadTool`, `createWriteTool`, `createEditTool`,
`createGrepTool`, `createGlobTool`, `createDeleteTool`, `createMoveTool`, and `createDiagnosticsTool`; the opt-in
`createGitTools`, `createCodingCheckTool`, and `createAskUserDecisionTool` stay out of the default
aggregators.

### Search engines

Host `grep` (`sandbox: "none"` or `"local"`) picks one engine per call and says which in `metadata.engine`:

- **`rg`.** With `repository.ripgrep: "auto"` (the default) and `rg` on an absolute `PATH` entry at setup, a search of a directory runs one `rg --json` process: argv only, never a shell, the pattern after `--`, `--no-config`, `--no-follow`, `--sort path`, `--max-filesize <maxFileBytes>`, `--max-depth`, `--hidden` only with `includeHidden`, and `--glob !<name>` for each `exclude` name. ripgrep skips files ignored by `.gitignore`, `.ignore` and `.rgignore`, so `target/`, `build/` and `vendor/` cost nothing. The `glob` argument and the protected read list are applied to `rg`'s result paths with the same matcher the JS scan uses. Regex patterns use Rust regex syntax there (no lookaround or backreferences). The match cap, the deadline and abort stop the process; `maxScanBytes` is approximated by the bytes of `rg` output read, and `maxEntries`/`maxFiles` do not apply.
- **JS scan.** Without `rg` (or with `ripgrep: "off"`), and for a call `rg` cannot run (a pattern it rejects, a file as the start path, an `exclude` name with glob characters, a session spill directory), the JS scan runs. Inside a git work tree it enumerates through `git ls-files --cached --others --exclude-standard`, so ignored paths are excluded; outside one it walks the directory. It reads the first 8 KiB of each file before the rest, so a binary file costs 8 KiB of the scan budget, and reads up to `repository.maxConcurrency` files at once, applying results in walk order. Regex patterns use JavaScript syntax and run in a worker.

Sandbox backends (`native`, `docker`, `e2b`) keep their own search inside the backend.

### Which shell runs commands

Model-written commands run in a POSIX shell, resolved once at setup:

1. `shell.path`, when configured;
2. `/bin/bash`, else `bash` on `PATH`;
3. `$SHELL`, only when its basename is `bash`, `zsh`, `sh`, `dash`, or `ksh`;
4. `sh`.

A fish or nushell login shell is never used: it is the person's preference, not the dialect the
model writes. The `shell` description names the result ("Execute a command in a POSIX shell
(bash) …"), and an `info` status note in `inspect()` gives the resolved path. Background processes
use the same shell. The `native` sandbox applies its limits in `/bin/sh` and then `exec`s the
resolved shell; `docker` and `e2b` run the image's `/bin/sh`, because the host's shells are not in the
container.

Long-running commands are supported through `shell({ background: true })` + `shell_output`; those
processes run on the process-session library (the same ownership, lifetime, and output caps the
`agent/process` API uses), inherit the shell's environment allow-list, and are killed when the
session closes. A foreground `shell` command does not keep children: after its shell exits, anything
it left running in its process group (`npm run dev &`, `sleep 30 &`) gets `SIGTERM`, then `SIGKILL`
after 2 s, and the result ends `[1 background process stopped; run the command with background: true
to keep a process running]` (`metadata.stoppedProcesses`). This applies to the local backend; a
container backend's exec ends with its container process. Closing the session also drops the session's process records, finished ones
included, and deletes their spill files. A background process's output past 50 KB spills into the
session's spill directory (below); the budget sweep counts that file but never deletes it while the
process runs. A record's spill file descriptor is closed when the process ends, and agent dispose
disposes every process registry (`BackgroundProcesses.dispose()`). A backend that cannot start a process (the native `unshare` sandbox) keeps the
`background` argument out of the schema and does not register `shell_output`.

### Shell output spill

When a `shell` result is truncated, the full output is kept in a spill file the result names
(`Full output: <path>`). The package puts it in a per-session directory,
`<os.tmpdir()>/prism-coding-<random>/<session>/` (the agent's directory is created `0700` on the
first spill), and treats that directory as a **read-only** root for its own session: `read` and
`grep` may open the file (a `grep` match is reported by its absolute path), while `write`, `edit`,
`delete` and `move` there are denied as outside the coding roots, and another session's directory is
never readable. The directory is not one of the `coding.targets` roots, so `approval` counts a read
of it as outside. Past `limits.maxSpillBytesPerSession` (default 256 MiB) the session's oldest spill
files are deleted after each new spill. The session's directory is removed on `session.closed`
(after `close()` returns: the event is observe-only), and the agent's on `agent.dispose()`. Under a
`docker` or `e2b` backend the spill file is on the host, outside the container, so it is removed the
same way but the in-container `read` cannot open it. A host calling `createShellTool` without the
package keeps a file in `os.tmpdir()` that nothing removes, unless it passes `spillDir` (for example
`createSessionSpillStore()`).

Spill work stays off the event loop (plan 267 Task 7). The directories are made asynchronously:
`filePath` names the file at once, and the writer awaits `ready(path)` (optional on a host's own
`ShellSpillDir`) before creating it. Writes are queued; past 1 MiB queued,
a chunk is written synchronously, so a command that writes faster than the disk is slowed down rather
than buffered without bound.

`diagnostics` starts one language-server process per configured server, on the first call that needs
it, and stops them when the last open session closes (so `agent.dispose()` leaves none running); a
configured server that no file needs is never started. With a sandbox configured the servers still run
on the host, outside it — the package notes that when it loads.

Non-goals (unchanged from the 0.12 package): No PDF reader, no document reader, no trash /
recycle daemon, and no PTY / interactive process control in the default set. See
[coding-tools.md](README.md) and the
`coding-tools-capability-gaps.ts` example.

The package also re-exports the moved module surface as named exports (the former `/agent` and
`/security` surfaces of the retired coding-tools family package): the tool factories (`createCodingTools`,
`createReadOnlyTools`, and the per-tool factories), the opt-in Git, check, todo, and
`ask_user` tools, the workspace/process/language helpers, and the sandbox adapters (native,
Docker, E2B), command-rule and egress helpers. Only the tools in the table above are registered; every other
export is inert until a host or another package uses it.

## Git, checks, todo, ask-user, and principal

**Commit identity.** At setup the package resolves one author for `git_commit` and the workspace
service's worktree commits: `git.commitIdentity` from config; else the repository's
`git config --get user.name`/`user.email`; else the user's global identity, read with
`git config --global --get` and `HOME` (plus `XDG_CONFIG_HOME` when set) added to those two calls
only. At most four `git config --get` calls run at setup and none per turn; no other git call sees
`HOME`, so global hooks, filters and `core.fsmonitor` never load. No identity is ever invented: with
none, `git_commit` is not registered (the other git tools are) and an `info` status note says
`git_commit is not registered: no commit identity (set git.commitIdentity or git config user.name/user.email)`.

`git` defaults on. Every git operation (the tools, the workspace service, the checkpoints, the forge
push, and a host-supplied `runner` or sandbox `execFile`) first runs a preflight,
`git config --includes --show-scope --show-origin -z --list` with no global or system config. When
the repository's own config (local, `config.worktree`, or a file it includes) sets a key that makes git
run a program, the operation is refused with `GitUnsafeConfigError` (`code: "ERR_PRISM_GIT"`,
`reason: "unsafe_config"`, `keys`) and git does not run. The list is `UNSAFE_GIT_CONFIG_KEYS`:
`core.fsmonitor`, `core.sshCommand`, `core.gitProxy`, `core.askPass`, `core.editor`,
`diff.external`, `diff.<driver>.command|textconv`, `filter.<driver>.clean|smudge|process`,
`merge.<driver>.driver`, `gpg.program`, `gpg.<format>.program`, `gpg.ssh.defaultKeyCommand`,
`credential.helper`, `credential.<url>.helper`, `uploadpack.packObjectsHook`,
`remote.<name>.uploadpack|receivepack|vcs`, `protocol.allow`, `protocol.<name>.allow`. An
`include.path` or `includeIf.<cond>.path` is refused unless it names a file inside the directory of
the config file that includes it, and a remote URL or `url.<base>.insteadOf` using `ext::` is refused.
The error names the keys, never their values. Ordinary keys (`user.name`, `remote.origin.url`,
`branch.*`) pass. Every invocation also carries `-c core.fsmonitor=false -c diff.external=
-c protocol.ext.allow=never -c commit.gpgsign=false`, and `status`/`diff` pass
`--ignore-submodules=all`, so a submodule's config (which the preflight cannot see) never runs.

`checks` registers `coding_check` only when the map is non-empty. `todo` registers
`todo_write` and, unless `continueOnOpen` is `false`, a `run.end` decide handler that returns
`{ continue: { reason, steer } }` while items stay open. The steer and no-progress caps are the 0.12
limits; `limits.maxContinuations` still caps the run.

`ask_user_decision` asks through `host.ui` `select` (options, plus a custom sentinel when
`allowCustom`) and `input` (a custom answer). `pros` and `cons` are optional, 0–3 strings each; the UI
shows whatever the model gave, so nothing enforces a fixed count. `dismissed` is a declined tool result. `unavailable`
returns `{ ask }`; the tool's elicitation contract suspends the run and `session.resume(decisions)`
delivers the answer without executing the tool.

A durable tool (`write`, `edit`, `delete`, `move`, mutating git, `git_pr_handoff`) fails closed with
`ERR_PRISM_CODING_PRINCIPAL_REQUIRED` when `ctx.principal` is absent, and with
`ERR_PRISM_CODING_PRINCIPAL_MISMATCH` when `principal.id` is set and differs. Read-only git needs no
principal.

## Capabilities

`host-ui` and `credentials`. `host-ui` is how `ask_user_decision` reaches a person. `credentials` is
how `forge.token` resolves. The package claims no slot and makes no model call at setup.

## Enterprise deployment

In enterprise or multi-tenant deployments, executing uncontained shell commands or file operations directly on the host poses security risks. The package provides multiple layers of defense:

1. **Sandbox Backends (`sandbox`):**
   The default (`"none"`) and `"native"` both give commands access to the host filesystem. When `shell` is registered, setup warns and the default guard asks before each command unless a policy package decides. With `guard: "off"`, the warning says the guard is off.
   - `"docker"`: Runs file operations and shell commands inside a digest-pinned container runner.
   - `"local"` applies the [local filesystem sandbox](#local-filesystem-sandbox) to shell commands.
   - `"native"`: Uses a Linux network namespace (`unshare`) to block network access. Commands retain the invoking user’s filesystem access.
   - `"e2b"`: Executes operations in isolated cloud microVMs via the optional E2B peer, with the API key from `e2b.apiKey` (a credential ref).
   If a configured backend cannot be initialized, the package fails closed by withholding `shell` and noting a warning.

2. **Approval Package (`@arnilo/prism-extensions/approval`):**
   Combine coding tools with `@arnilo/prism-extensions/approval` to require explicit human or policy approval before mutating operations (`write`, `edit`, `delete`, `move`) or `shell` commands execute.

3. **Command Rules (`commandRules`):**
   Configure granular command policies for `shell` execution:
   ```jsonc
   "commandRules": [
     { "match": "git", "decision": "allow" },
     { "match": "npm publish", "decision": "deny", "reason": "publishing is prohibited" },
     { "match": "/\\brm\\s+-[a-z]*r[a-z]*f/i", "decision": "deny", "reason": "recursive force delete" },
     { "match": "curl ", "decision": "requireApproval" }
   ]
   ```
   Rules are matched per simple command. The line is split at `;`, `&&`, `||`, `|`, `&` and newlines, and the inside of `$(…)`, backticks and `<(…)` is split the same way; each simple command is matched on its words after quote and backslash removal, joined by one space, both as written and with `VAR=x`, `env …` and `git -C <dir>`/`-c k=v` prefixes skipped. The raw line is matched too, so a rule written for the raw text keeps matching. A `git push` deny therefore catches `git  push`, `git -C . push`, `git pu''sh`, `env A=1 git push` and `ls; git push`.

   The three decisions:
   - `deny` on the raw line or any simple command denies the call, whatever any approval says.
   - `requireApproval` asks through `tool.call` with the rule's reason. An ask outranks `approval`'s `allow`, so it asks under `approval({ mode: "auto" })` too.
   - `allow` removes the guard's own ask (the unsandboxed shell ask) only when **every** simple command matched an `allow` rule: `git status` runs without the ask, `git status; rm x` still asks. A line the lexer cannot split (unbalanced quotes, parentheses or backticks, or over 64 KiB) is never allowed this way; deny rules still run on its raw text. `allow` never lifts a deny, a protected-path ask, or a policy package's decision.

   The built-in deny list (`BUILTIN_DENY_RULES`) runs before any configured rule, on the raw line and on each simple command, so an `allow` rule cannot shadow it and `\rm -rf /` or `s''udo ls` is caught: `sudo`, `doas`, `pkexec`, and `su -c`; `rm` with recursive and force flags in any order aimed at `/`, `~`, `$HOME`, or a top-level system directory (`/etc`, `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/boot`, `/var`, `/opt`, `/home`, `/root`); a `curl`/`wget` download piped into `sh`, `bash`, `zsh`, `dash`, `ksh`, `fish`, `python`, `perl`, `ruby`, `node`, or `php`, or run through `bash -c "$(curl …)"`, `bash <(curl …)`, or `eval`; `chmod 777` (any leading zeros); `mkfs`; `dd if=` and `dd … of=/dev/…`; and redirections to `/dev/sd*`, `/dev/nvme*`, `/dev/hd*`, `/dev/vd*`, `/dev/xvd*`, or `/dev/mmcblk*`. Rules are a policy for prompts and asks. Without a sandbox they are advisory: a shell command can always be spelled another way. The sandbox is the control.

4. **Network Egress Rules (`egress`):**
   For hosts that provide a networked sandbox, configure egress policies (`allow` rules and preset bundles) to restrict outbound network access from sandboxed shells:
   ```jsonc
   "egress": {
     "allow": [{ "host": "github.com", "port": 443, "protocol": "https" }],
     "presets": ["node"]
   }
   ```
   Egress rules are validated with `createEgressPolicy`; under `sandbox: "none"`, egress filtering has no effect and emits a warning note.

## Cost, security, and failure behavior

- `commandRules` and the built-in deny list are a tripwire, not a containment boundary. They catch
  obvious destructive forms per simple command; a determined command can be rewritten past any
  pattern list, and the lexer is not a full shell parser. Use a
  `sandbox` backend for containment. Deny reasons name the rule (`commandRules[2]` or the built-in
  id), never the command.
- One path rule for the hook and the tools (plan 253 Task 4). Each path argument is expanded once
  (`~/`, a leading `@`, `file://`, Unicode spaces, and the host `read` variant fallbacks) and then
  contained by the kernel resolver; the tool acts on the path it returns. `read`, `write`, `edit`,
  `delete` and `move` contain on their own, so a host that builds `createCodingTools(cwd)` without
  the package hook gets the same refusal (`path escapes workspace root: <input>`). Links: `write`,
  `edit` and `read` follow them and the target must stay inside a root; `delete` and `move` (both
  sides) act on a link as the link, with its parent realpathed and contained; a dangling final link
  is refused. A tool's roots are `cwd` plus its `roots` option (`ToolsOptions.roots`, filled from
  the package's `roots`), and `read` also takes `readRoots` (each skill's directory). A tool with
  custom `operations` (a container, an ACP client) is contained lexically. `grep`/`glob` start paths
  go through `resolveRepoPath`, which uses the same resolver against `cwd`. The `tool.call` hard
  deny above is the outer gate, so a custom loop or a host `allow` hook cannot skip it.
- The hard deny and `coding.targets` resolve each path argument with the tool's own resolver
  (`~/` expansion, a leading `@`, `file://` URLs, Unicode spaces, and the host `read` variant
  fallbacks), so the check sees the path the tool will open: `read ~/.ssh/id_rsa` is denied as
  outside the roots, not checked as `<root>/~/.ssh/id_rsa`.
- Git never runs a program named by repository config: the preflight above refuses it, and the
  tools cannot write under `.git`. The preflight costs one extra `git config` spawn per git
  operation (about 6 ms locally: a `rev-parse` went from 3.4 to 9.6 ms). It is not cached, because
  an include or a concurrent write can change the answer between calls.
- Protected paths cost one host `ask` per protected call, and a decision is one `relative()` plus
  one pass over the path's segments and the compiled lists (no glob engine). `shell` is not
  covered: it can read any file, so use a backend with filesystem isolation or keep the guard on. Protected paths
  do not redact tool output; for that, load `@arnilo/prism-extensions/guardrail-packs` with the
  `output-secrets` pack and `stages: ["output", "tool_result"]`, which redacts secret shapes in
  tool results.
- `write`, `edit` and rename edits replace a file through a same-directory temp file and a rename.
  The temp file is created `0600` and set to the target's permission bits just before the rename,
  so a `0600` secret stays `0600` and a `0755` script keeps its execute bit (owner and group are not
  kept). A symlink is followed: the file it names is written and the link stays a link; a dangling
  symlink is refused and nothing is written. The hard deny has already checked the symlink's
  realpath against the roots. A file with more than one hard link is written in place (truncate,
  write, `fsync`) so every link sees the change; that write is **not** atomic. A new file gets the
  umask default mode.
- Importing the package evaluates no `playwright-core`, `@office-open/*`, `mammoth`, `pdf-parse`,
  `@firecrawl/anydoc`, or `e2b` module. The optional E2B peer is reached only through
  `createRequire` plus a dynamic `import()` inside `createE2BSandbox`/`connectE2BSandbox`, and only
  when `sandbox: "e2b"` is selected.
- A durable tool (`write`, `edit`, `delete`, `move`, and the mutating Git tools) needs an ownership
  scope; without one the kernel fails the call closed with `ERR_PRISM_TOOL_EFFECT_CONFLICT` rather
  than recording an unattributed effect.
- Under `native`, Docker or E2B each file operation is a sandbox exec: a local process spawn for
  `native` (a few ms), a `docker exec` for Docker, and a network round trip for E2B. `read` costs
  one exec for a file up to 8 MiB (size and bytes in one script), `edit` that read plus one write,
  `list` one `find` plus one exec per 200 entries, and a literal `grep` one `grep -rlF` prefilter
  plus one exec per 200 candidate files (2,000 files with 100 matches: 2 execs). Matching, context
  lines and the binary and size rules run in JS, so the results equal a host search of the same
  tree. A regex `grep`, or a case-insensitive query with non-ASCII letters, lists every file and
  reads them in the same batches; an image whose `grep` lacks `-r`, `-F` or `--exclude-dir` (it
  exits 2) does the same and the result says `fallback: "no-grep"`. Set `sandboxLimits.maxCommands`
  to bound the total.
- A missing `root` fails the package load, naming the field.
- A `sandbox` backend that cannot be built fails closed: a warning note, no `shell` registration,
  and the run continues with the local file tools.

## Example

```ts
import toolsCoding from "@arnilo/prism-tools/coding";
import { createAgent } from "@arnilo/prism";

const agent = await createAgent({
  model,
  packages: [toolsCoding({ root: process.cwd(), readOnly: true })],
});
```

`examples/coding-edit-loop.ts` runs the editing loop with no network: `apply_patch` over two files, a stale write refused
under `staleWrites: "refuse"`, `coding:rewind`, and `repo_map`.

`examples/coding-approval.ts` runs this package with `@arnilo/prism-extensions/approval` in `ask` mode and
`@arnilo/prism-extensions/context-files` on one agent: the scripted host approves an `edit`, the file changes, and
`disable: { tools: ["shell"] }` removes the shell so a call to it is blocked as an unknown tool.

`examples/serve-tools.ts` runs this package under `@arnilo/prism-hosts/mcp-server`'s `serveTools`: the
package's own `read` and `edit` are the definitions served, `coding.targets` is what decides "inside
roots" for the served calls, the package's default command rules are what deny a dangerous shell
command, and the session's bound worktree is what a served `edit` changes — so `workspace.diff`
reports the edit and not the overlay the same run wrote through `excludeOverlay`.
