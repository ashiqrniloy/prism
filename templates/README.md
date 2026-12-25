# Prism Template Gallery

Scaffold inputs shipped with the kernel.

## Available Templates

| Template | Description | Included Packages |
| --- | --- | --- |
| `package` | Package scaffold used by `prism new package` | `@arnilo/prism` |
| `provider` | Provider-package scaffold: package manifest, provider, models, cache, conformance test, and docs stub | `@arnilo/prism` |
| `host-cli` | JSONL CLI with resumable approvals and SQLite sessions | `@arnilo/prism`, `@arnilo/prism-hosts`, `@arnilo/prism-extensions` |
| `host-worker` | Scheduled agent job with SQLite persistence and graceful shutdown | `@arnilo/prism`, `@arnilo/prism-hosts`, `@arnilo/prism-extensions` |
| `host-server` | Bearer-authenticated AG-UI over HTTP | `@arnilo/prism`, `@arnilo/prism-hosts`, `@arnilo/prism-extensions` |
| `host-slack` | Slack Socket Mode bot with threaded replies and approvals | `@arnilo/prism`, `@arnilo/prism-hosts`, `@arnilo/prism-extensions` |

## Host skills

A host writes its own product rules as `skills.dirs` entries (`SKILL.md` directories it owns, for example `createAgent({ skills: { dirs: ["./skills"] } })`). A package's skills cover only how to use that module: they ship in the package, list only while the tools they need reach the model (`requiresTools`), and are never where a host's own policy lives. See `examples/skills.ts` for host skills and `examples/package-skills.ts` for package skills.

## Usage

```bash
# Scaffold a package (uses templates/package)
prism new package my-package --dir packages/my-package
```

Use `prism new package --provider <name>` for a provider package.

```bash
prism new host cli support-bot
prism new host worker daily-report --dir ./jobs/daily-report
prism new host server my-api
prism new host slack my-bot
```

Use `--no-install` to write a host scaffold without running Bun's installer. The generated
README describes configuration, launch, and verification.
