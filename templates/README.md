# Prism Template Gallery

Scaffold inputs shipped with the kernel.

## Available Templates

| Template | Description | Included Packages |
| --- | --- | --- |
| `package` | Package scaffold used by `prism new package` | `@arnilo/prism` |
| `provider` | Provider-package scaffold: package manifest, provider, models, cache, conformance test, and docs stub | `@arnilo/prism` |

## Host skills

A host writes its own product rules as `skills.dirs` entries (`SKILL.md` directories it owns, for example `createAgent({ skills: { dirs: ["./skills"] } })`). A package's skills cover only how to use that module: they ship in the package, list only while the tools they need reach the model (`requiresTools`), and are never where a host's own policy lives. See `examples/skills.ts` for host skills and `examples/package-skills.ts` for package skills.

## Usage

```bash
# Scaffold a package (uses templates/package)
prism new package my-package --dir packages/my-package
```

The `provider` tree is a checked-in scaffold that no command installs; the kernel CLI scaffolds only `templates/package` (`prism new package`). Host scaffolds are not shipped here: `prism new host` (Phase 22, plan 268) will write tested host templates.
