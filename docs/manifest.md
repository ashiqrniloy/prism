# Manifest

> `@arnilo/prism/manifest` is the package manifest: the record of which
> packages load. This page covers the format, the scopes, the merge, install, remove, integrity,
> loading, project trust, package policy, provenance, the SBOM, and the change log.

## What it does

Prism maintains a manifest in each of two scopes. Hosts choose whether to read it.

| Scope | File | Managed directory |
| --- | --- | --- |
| user | `~/.prism/packages.json` (`$PRISM_HOME/packages.json`) | `~/.prism/packages/` |
| project | `.prism/packages.json` | `.prism/packages/` |

`parseManifest(json, { scope, path })` validates one file. `mergeManifestScopes({ user, project })`
produces the merged view. Neither reads the disk or imports a package.

The JSON Schema ships at `@arnilo/prism/manifest/schema.json` (draft-07). It is built from the same
object the validator uses (`MANIFEST_V1_SCHEMA`), so the two cannot drift.

## When to use it

Use the manifest when a host should load packages from configuration instead of assembling them in
code, or when `prism add` should be able to install, enable, and configure a package.

## Inputs / request

```jsonc
{
  "version": 1,
  "packages": [
    { "name": "@arnilo/prism-extensions/approval", "version": "^0.13.0", "integrity": "sha512-…", "capabilities": ["host-ui"],
      "config": { "mode": "ask" } },
    { "name": "@arnilo/prism-tools/web", "version": "^0.13.0", "integrity": "sha512-…", "capabilities": [],
      "optional": true, "config": { "apiKey": "env:BRAVE_API_KEY" } }
  ],
  "slots": { "store": "@arnilo/prism-extensions/store-jsonl" }
}
```

| Field | Type | Description |
| --- | --- | --- |
| `version` | `1` | Format version. Any other value fails as `manifest_version`. |
| `packages[].name` | string | Module specifier: npm root plus an optional exported subpath. Unique within a scope. |
| `packages[].version` | semver range | The range `install` resolved. |
| `packages[].integrity` | `sha512-<base64>` | SRI hash of the installed package and its runtime dependency closure. |
| `packages[].capabilities` | string[] | What the definition declared at install. A later load fails if the definition's capabilities differ. |
| `packages[].config` | object | Package config. A secret field holds an `env:NAME` or `keyring:name` ref. |
| `packages[].enabled` | boolean | Default `true`. |
| `packages[].optional` | boolean | Default `false`. |
| `slots` | `{ [slot]: packageName }` | Which package owns a slot. Same as `AgentConfig.slots` with a string. |

`version`, `integrity`, and `capabilities` come together: all three or none. A user entry needs all
three. A project entry may omit all three to override only `config`, `enabled`, or `optional` of a
package installed in the user scope.

`capabilities` is an addition to the roadmap §2.7 sample: the trust prompt for a project manifest must
show what a package may do before any project code is imported.

## Outputs / response / events

`parseManifest` returns the validated manifest or throws a `ManifestError`.
`mergeManifestScopes` returns `{ packages, slots }`:

- **Order.** User entries first, in file order, then project-only entries. Order is load order.
- **Override.** A project entry replaces the user entry's `version`, `integrity`, and `capabilities`
  together when it carries them, deep-merges `config` (objects merge, arrays and scalars replace), and
  replaces `enabled` and `optional` when set. `scope` on the result is the scope whose directory holds
  the install.
- **Slots.** Project `slots` override user `slots` per slot. Every owner must be a listed, enabled entry
  in the merged view, so disabling an owner in project scope breaks its slot assignment.

| `ManifestError.code` | Meaning |
| --- | --- |
| `manifest_unknown_field` | A top-level, entry, or slot field the format does not declare. |
| `manifest_version` | `version` is missing or is not `1`. |
| `manifest_duplicate` | The same name is listed twice in one scope. |
| `manifest_slot_owner` | A `slots` owner is not a listed, enabled entry. |
| `manifest_invalid` | Anything else: shape, name, range, integrity, capability, a partial entry, or an override of a package no scope installs. |
| `integrity_mismatch` | The installed tree differs from the recorded hash, holds a symlink, or is over the size bound. |
| `package_missing` | A package is named but not listed (`remove`) or not installed (`verifyInstalled`). |
| `not_a_package` | The default export is not a valid package definition. The install is rolled back. |
| `import_failed` | The installed package threw while importing. |
| `install_failed` | `bun` is missing or failed, or the spec is not acceptable. |
| `capabilities_drift` | The imported definition's capabilities differ from the recorded ones. |
| `trust_failed` | The `trustProject` callback threw. |
| `trust_required` | `configure` would import a package installed in project scope and `trustProject` did not answer `true` (`prism config … --trust-project`). Nothing is imported or written. |
| `policy_denied` | The [package policy](#package-policy) refuses a package. `rule` on the error is `allow`, `deny` or `capabilityCeiling`. |
| `policy_invalid` | A package policy could not be read, breaks its format, or was named with `--policy` inside the project. |
| `provenance_unverified` | The policy says `provenance: "require"` and the package has no [verified provenance](#provenance). `rule` is `provenance`. |
| `bun_required` | A CLI manifest command ran under a host that is not Bun. |
| `config_unknown_key`, `config_invalid`, `secret_literal`, `config_schema_unsupported` | `configure` or `verify` found the config breaking the package's schema. The codes are the loader's `PackageLoadError` codes, reused. |

## Request/response example

```json
{ "version": 1, "packages": [{ "name": "a", "version": "^1.0.0", "integrity": "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==", "capabilities": [] }] }
```

## Implementation example

From `examples/manifest.ts` (a real `bun add` of a `file:` spec into a temp root, about a second):

```ts
import { createAgent } from "@arnilo/prism";
import { configure, install, loadManifest, setEnabled } from "@arnilo/prism/manifest";

const entry = await install(`file:${fixture}`, { scope: "project", root, home });
const trusted = { root, home, trustProject: () => true };
const agent = await createAgent({ id: "demo", model, packages: [...(await loadManifest(trusted)), provider] }); // `provider`: a provider package

await setEnabled(entry.name, false, { scope: "project", root, home }); // reload: the tool is gone
await loadManifest({ root, home }); // no trustProject: the project manifest is skipped, nothing is imported
await configure(entry.name, { apiKey: "a-literal" }, { scope: "project", root, home }); // secret_literal, file unchanged
// change one installed byte, then loadManifest(trusted) rejects with integrity_mismatch before any import
```

The example prints one JSON line (install, one turn that calls the package tool, disable and reload, the skipped project manifest, `secret_literal`, `integrity_mismatch`).

## Install and integrity

`install(spec, { scope, root?, home?, version?, cwd?, review?, policy?, verifyProvenance?, onWarning? })` and `remove(name, { scope, root?, home? })`
manage one scope's **managed directory**: a private Bun project (`package.json`, `bun.lock`,
`node_modules/`) at `<root>/.prism/packages/` or `<home>/.prism/packages/`. Packages import from there,
never through the host's own `node_modules`, so a host dependency cannot shadow a managed package. The
user `home` is `$PRISM_HOME` (an absolute path) or `~/.prism`, the same rule Prism Agent uses.

```ts
import { install, remove } from "@arnilo/prism/manifest";
const entry = await install("file:./fixtures/hello-package", { scope: "project", root: cwd });
// Tests can install a bundle subpath from a local directory or tarball:
// await install("@acme/tools/coding", { scope: "project", root: cwd, packFrom: "./tools.tgz" });
await remove("@acme/hello", { scope: "project", root: cwd });
```

`install` does this, in order:

1. Checks the spec. Only registry specifiers (`name`, `name/subpath`, `name/subpath@range`) and `file:` paths are accepted; URLs, git,
   aliases, an empty spec, and a spec starting with `-` fail as `install_failed` before any process starts.
   The range (`--version`, or a spec's `@range`) must be one the manifest can store: `^1.2.3`, `~1.2.3`,
   an exact `1.2.3` / `=1.2.3`, comparators `>=` `>` `<=` `<` with full versions (space-joined for AND),
   `||` between them, or `*`. Partials (`1.2`, `>=0.13`), x-ranges (`1.x`), hyphen ranges (`1.2.3 - 2.0.0`)
   and dist-tags (`latest`) fail here as `install_failed`, before `bun add` and before any package code is imported.
   With a [`policy`](#package-policy), a name it refuses fails as `policy_denied` here too, before any process
   starts; the name of a `file:` source is read from its `package.json`.
2. For a `file:` **directory**, runs `bun pm pack` and installs the tarball. Bun installs a `file:`
   directory as symlinks back to the source, and a symlinked tree cannot be hashed. For a `file:`
   **tarball**, reads the package name from its top-level `package.json` (that entry bounded to 1 MiB,
   the scan to 64 MiB uncompressed), so adding the same tarball path again reinstalls it.
3. Splits the specifier into its npm root and optional subpath, then runs `bun add --ignore-scripts <root>[@range]` once in the managed directory. Package lifecycle scripts never run.
4. Hashes the npm root and its dependency closure, then imports the listed specifier through its exports map
   in a **child `bun` process** whose environment holds only `PATH`, `HOME`, `TMPDIR` and `PRISM_HOME` (so a
   registry token in the installer's environment never reaches package code), with a fresh temporary
   directory as its cwd and a 60-second limit; the child and its process group are killed when it exits.
   It reads back the definition's name, version and capabilities (about 0.16 s per install). Capabilities over
   the policy's ceiling roll the install back.
   When the policy asks for [provenance](#provenance), the check runs just before this import.
5. Calls `review(entry, { provenance? })` with what will be written (`name`, the range, `integrity`, `capabilities`).
   **Installing is the trust decision**: a `review` that throws (the person declined) rolls the install
   back. Reinstalling keeps the entry's `config`, `enabled`, and `optional`.
6. Writes the manifest atomically: a private temp file in the same directory, then a rename. A crash
   leaves the old file. Then adds a line to the [change log](#change-log).

A default export that is not a package definition, or a bundle with no root export, fails as
`not_a_package`. The message lists explicit exported subpaths as candidates; it does not import
siblings to determine which are package definitions. An unexported subpath fails as `import_failed`
before its code runs. Failed installs restore the previous dependencies and lockfile, including an
upgraded root, and leave the manifest unchanged. A failed import is `import_failed`. `bun` missing or exiting non-zero is
`install_failed`; its stderr is truncated and redacted (token-looking environment values, `_authToken`,
`Bearer`). When the rollback itself fails, the install error is still the one thrown: its message ends
`(rollback also failed: …)` and the rollback error is its `cause`.

The definition is read field by field and defined again with this kernel's `definePackage`. A package
may carry its own copy of `@arnilo/prism` (a peer dependency installed beside it), whose definitions
this kernel's loader would not otherwise recognise.

Entries with the same npm root share a version range and integrity hash. Installing another subpath
refreshes both fields on every installed sibling in that scope. A manifest with conflicting sibling
version ranges is rejected as `manifest_invalid`. Capabilities remain per specifier and are checked
again at load. Each `loadManifest` or `verify` pass hashes a root once per managed directory.

`remove` deletes the entry and drops any `slots` assignment that pointed at it. It runs
`bun remove --ignore-scripts <root>` only after the last sibling in that scope is removed. It
does not touch the other scope. A name that is not listed fails as `package_missing`.

### Restore

After cloning a project, run `prism install` to restore its managed packages. Commit
`.prism/packages.json`, `.prism/packages/package.json` and `.prism/packages/bun.lock`. Prism creates
`.prism/packages/.gitignore` with `node_modules/`. For a local tarball dependency, keep the
tarball available at the path recorded by Bun.

`restore({ scope, root?, home?, offline?, bun?, policy?, verifyProvenance? })` runs one Bun install for the selected scope and
verifies every installed manifest entry, including disabled entries. It uses a frozen lockfile when
the managed package file and lockfile are present. If only the Prism manifest is available, restore
builds the managed dependencies from the recorded npm roots and ranges and creates a Bun lockfile.
If a resolved version changes the recorded integrity, restore fails and points to
`prism update <name>` for review. Restore skips lifecycle scripts and package imports.

Each verified entry reports its name, scope, integrity `"ok"` and status. The status is `"present"`
when its npm root was already installed, and `"restored"` when Bun installed a missing root.

Use `prism install --offline` to restore from Bun's local cache. A missing required dependency fails
the command. For a registry mirror, configure Bun in the managed directory through `.npmrc` or
`.prism/packages/bunfig.toml`:

```toml
[install]
registry = "https://npm.example.com/"
# Set to true to make every install in this managed directory cache-only.
offline = false
```

A `[install.security]` `scanner` in that file runs code during the install, so Prism refuses the install
(`install_failed`) before Bun starts. It does the same when the file cannot be read or parsed. Prism never edits the file.

### Integrity

`integrity` is an SRI `sha512-<base64>` computed over the installed package **and every package in
its runtime dependency closure**: `dependencies`, non-optional `peerDependencies`, and the
`optionalDependencies` and optional peers that are installed (resolvable from the package directory).
An optional dependency that is not installed is skipped. A package that is installed but that no
package in the closure declares (hoisted beside it by the package manager) is **outside** the hash.
Each package in the closure is resolved within the managed project via Node resolution, hashed using the canonical tree
hash (every file's relative path, size, and bytes in byte-sorted order), and the package hashes are
combined in sorted package name order into the single recorded `integrity` hash.

`verifyInstalled(entry, packagesDir, scope)` recomputes the full closure hash **before any `import()`**
and fails closed:
- as `integrity_mismatch`, naming the package and the scope or dependency, on a changed byte in any
  package of the closure, an added or removed file, or **any symlink** anywhere in the closure;
- as `package_missing`, naming the package and the missing dependency, if any dependency in the
  runtime closure is not installed in the managed project;
- as `integrity_mismatch` if the dependency closure exceeds 512 packages.

Limits to know:

- **Scope of hash.** The hash covers the package and its full runtime dependency closure. Transitive
  dependencies installed beside the package in `node_modules` are walked and hashed.
- **Bounds.** Each package tree is bounded by 20,000 files and 256 MiB. The closure is bounded by 512
  packages (`MAX_CLOSURE_PACKAGES`).
- **Optional dependencies.** Packages recorded before optional dependencies joined the hash keep their
  hash unless they have an installed optional dependency or optional peer; those report `integrity_mismatch`
  once. Follow the [upgrade guide](migration.md#package-activation-authority-and-trust) to review the install,
  then run `prism add <name>@<reviewed-version>` again to record the new hash.
- **One load, one hash per tree.** `loadManifest` (and `prism verify`) share one memo per call, keyed by
  the package directory: a dependency reached from several roots is hashed once. `loadManifest`
  verifies up to four roots at a time, then imports them one by one in manifest order. Nothing is cached
  across loads. Pass `createClosureHashContext()` as `context` to `hashPackageClosure` or
  `verifyInstalled` to share the memo yourself.
- **Performance.** Hashing reads each file once. On `@arnilo/prism-tools/coding` with its `diff`
  runtime dependency (~70 files total), closure hashing takes about 4–5 ms per load (compared to ~2.5 ms
  for the package tree alone).
- Concurrent writers on the same scope are serialized by `<base>/.lock` (see [Outdated, update, and the scope lock](#outdated-update-and-the-scope-lock)).

## Load and trust

`loadManifest({ root?, home?, scopes?, trustProject?, policy? })` returns the enabled entries as package
instances. It does one thing per step, in this order:

1. Reads each scope's file once and parses it (nothing is imported).
2. Asks the host about the project scope, if there is one (below). A project package the `policy` refuses fails
   the load before the question.
3. Merges the scopes, drops `enabled: false` entries, and checks the rest against the `policy`. A disabled entry
   costs nothing beyond parsing.
4. For each remaining entry, in load order: `verifyInstalled` (one tree hash), then one `import()`.
5. Checks the imported definition's `capabilities` against the recorded ones, and binds the entry's
   `config` and `optional` flag.

```ts
import { createAgent } from "@arnilo/prism";
import { loadManifest } from "@arnilo/prism/manifest";

const agent = await createAgent({
  model,
  packages: await loadManifest({
    root: process.cwd(),
    trustProject: async (request) => {
      if (await hostTrustStore.has(request.digest)) return true; // the host's own store, keyed on content
      const lines = request.packages.map((entry) =>
        [
          `${entry.kind === "override" ? "changes" : "installs"} ${entry.name}@${entry.version}`,
          entry.enabled === false ? "DISABLES it" : "",
          entry.configKeys.length > 0 ? `sets ${entry.configKeys.join(", ")}` : "",
          entry.capabilities.length > 0 ? `[${entry.capabilities.join(", ")}]` : "",
        ]
          .filter(Boolean)
          .join(" "),
      );
      for (const [slot, owner] of Object.entries(request.slots)) lines.push(`assigns the ${slot} slot to ${owner}`);
      const yes = await ui.confirm(`Trust ${request.path}?\n${lines.join("\n")}`);
      if (yes) await hostTrustStore.add(request.digest);
      return yes;
    },
  }),
});
```

**Project trust.** The project manifest loads only if `trustProject` resolves `true`. The callback
receives a `ManifestTrustRequest`, which describes what the project changes and never holds a config value:

| Field | Meaning |
| --- | --- |
| `path` | The project manifest file. |
| `digest` | `sha256-<hex>` of the exact bytes that load. A host that remembers an answer keys it on `digest`, so an edited file is asked about again; `createTrustStore` below does this. |
| `packages[].name` | The package name. |
| `packages[].kind` | `override` when the user scope installs the package (the project entry changes it), `install` when the project brings it. |
| `packages[].version`, `packages[].capabilities` | What would load: the project entry's own install, else the user entry's. |
| `packages[].configKeys` | The top-level config keys the project entry sets: names only. A key the schema marks `x-prism-authority` is listed, and the load then refuses it (`config_scope_denied`, below). |
| `packages[].enabled`, `packages[].optional` | Present only when the project entry sets them; `enabled: false` disables a user package. |
| `slots` | The slot assignments the project manifest sets (slot → package name). |

Nothing in the project scope is imported before it answers. With no callback, or any answer but
`true`, the project scope is skipped: a project-only package is not loaded, and a user package keeps its
user values. A callback that throws fails the load as `trust_failed` (its message is not forwarded), and
the project scope is not loaded. The user scope is the user's own and needs no approval.

**Remembered answers.** `createTrustStore({ path?, onWarning? })` returns `{ trustProject(ask), forget(root), list() }`,
a user-scope store at `<PRISM_HOME>/trust.json` (mode `0600`, default path). It remembers an accepted
answer per project real path and manifest digest. `trust.trustProject(ask)` returns a callback for
`loadManifest` and `verify`: a remembered `(root, digest)` answers `true` without calling `ask`; otherwise
`ask(request)` runs and a `true` answer is stored, while a `false` answer is not. A changed manifest has a
new digest, so it asks again. The file is written atomically, holds
`{ version: 1, entries: [{ root, digest, decidedAt }] }`, is bounded to 1,000 entries (oldest dropped), and
an unreadable or invalid file is treated as empty and reported once through `onWarning`. The store is
opt-in: `loadManifest` itself persists nothing.

```ts
import { createTrustStore, loadManifest } from "@arnilo/prism/manifest";

const trust = createTrustStore();
const packages = await loadManifest({ root, trustProject: trust.trustProject((request) => ui.confirm(request)) });
```

**What a project manifest may set.** Trusting a project lets it install packages, override `version`,
`enabled` and `optional`, assign `slots`, and set config keys. It never lets it set a config key the
package's schema marks `x-prism-authority`: roots, allow-lists, trust lists, approval modes, sandbox and
guard switches, egress allowances, commands and their arguments, storage locations, and credential env
maps. Those come only from the user manifest or host code. A project value for one fails the load with
`PackageLoadError` `config_scope_denied` naming the package and key (never the value), before `setup`.
Each package README marks its keys "host or user scope only".

**Order of checks.** Policy comes first (see [Package policy](#package-policy)). Integrity is verified before the import, so a tampered tree never runs. Capabilities
are compared after the import, because only the definition knows them; a difference fails as
`capabilities_drift` (reinstall to accept it).

**A missing package** fails as `package_missing` with a `prism install` hint, unless the entry is `optional: true`: then it is skipped.
The agent lists it in `inspect().packages` with `status: "skipped"`, `source: "manifest:<scope>"`, and a
status note. Any other failure (integrity, drift, not a package, import) fails closed even for an optional
entry, because a changed tree is not the same as an absent one.

**Slots.** A manifest `slots` entry reaches the loader as a slot assignment for the owning package.
`AgentConfig.slots` overrides it per slot, and a direct implementation always wins. A skipped optional
package assigns nothing.

**Provenance.** Each instance carries `source: { kind: "manifest", scope, assigns? }`. `agent.inspect()`
reports `manifest:user` or `manifest:project` per package, and `configSources` reports `user` or `project` for the
keys the manifest set (reflecting the winning scope). Secret fields show their `env:` / `keyring:` ref, never a value.

`loadManifest` does not import the installer, so a host that only loads never loads spawn code.

## Package policy

A package policy says which packages a manifest may load and what they may ask for. It lives in user scope, at
`<PRISM_HOME>/policy.json`; there is no project policy file, and nothing in a project manifest changes it.

```jsonc
// ~/.prism/policy.json
{
  "version": 1,
  "allow": ["@arnilo/*", "@acme/*"],
  "deny": ["@acme/experimental"],
  "capabilityCeiling": ["credentials", "models", "session-state", "slot:store"]
}
```

| Field | Meaning |
| --- | --- |
| `version` | `1`. |
| `allow` | The only packages allowed. Leave it out to allow every package `deny` does not name. An empty list is an error (`policy_invalid`), not "allow everything" or "allow nothing". |
| `deny` | Packages always refused. `deny` wins over `allow`. |
| `capabilityCeiling` | The only [capabilities](packages.md) a package may declare. Leave it out for no ceiling; `[]` allows no capability at all. |
| `provenance` | `"off"` (the default), `"warn"` or `"require"`: whether a package must prove where it was built before it is installed. See [Provenance](#provenance). |

An `allow` or `deny` entry is one of:

- a package, `@acme/x`: covers `@acme/x` and every subpath of it, because it is one installed tree;
- a subpath, `@acme/x/sub`: covers only that subpath;
- an npm scope, `@acme/*`: covers every package in the scope `@acme`, and nothing in `@acme-other`.

Any other form (`*`, `@acme/x/*`), an unknown field, a file over 64 KiB, a file that is not JSON, or a link to a file
that is gone fails as `policy_invalid`. Only a file that is absent means "no policy".

```ts
import { loadManifest, readPackagePolicy } from "@arnilo/prism/manifest";

const packages = await loadManifest({ root, trustProject, policy: await readPackagePolicy() });
// ManifestError { code: "policy_denied", package: "@evil/x", scope: "project", rule: "allow" }
```

**A host must pass it.** `loadManifest` does not read `policy.json` by itself, and without `policy` it applies none.
`readPackagePolicy({ home? })` reads the file and resolves `undefined` when there is none. A host may also build the
object in code; it is validated the same way. Prism Agent, `prism-devtools`, the host builder's manifest check and the
`prism` CLI pass the user's policy.

**Where it applies.** One check runs everywhere, over the name and the capabilities of a manifest entry:

| Call | What a refusal does |
| --- | --- |
| `loadManifest` | Fails as `policy_denied` before `trustProject` is asked and before any import. An `optional` entry is skipped with a status note instead. A disabled entry is not checked. |
| `install` | The name is checked before Bun runs, the capabilities before `review`. Nothing is recorded. |
| `update` | The names are checked before anything is staged, the new capabilities before `review`. The installed tree and the manifest stay as they were. |
| `restore` | An enabled, non-optional entry stops the restore before Bun runs. A disabled or optional one is still downloaded, but never loaded. |
| `configure`, `setEnabled(name, true)` | Fail as `policy_denied`; nothing is imported or written. |
| `verify`, `doctor` | Report an enabled entry as `policy_denied` and do not import it. |
| `list` | Marks the entry with `refusedBy`. |
| `remove`, `setEnabled(name, false)`, `assignSlot`, `outdated` | Not checked, so a policy never stops you from taking a package out. |

A project the host skips is not checked: with no `trustProject` callback, or `scopes: ["user"]`, a refused project
package cannot stop a start. The trust request leaves out a package the policy refused and any slot it would own, and
that slot assignment does not take effect. A remembered trust answer does not get past the policy, which is checked on
every load.

**What it does not cover.**

- npm dependencies. The policy names manifest entries; an allowed `@acme/x` may still depend on `@evil/y`.
- Which registry an allowed name comes from. The managed directory's `package.json`, `.npmrc` and `bunfig.toml` choose what
  `@acme/x` resolves to, and a repository can ship all three. A redirect to another npm package (`overrides`, or
  `"npm:@evil/y@1"`) must pass the policy under its own name too, and fails as `policy_denied` before the import. A
  registry that serves other files as `@acme/x` is not noticed; only [`"provenance": "require"`](#provenance) covers that.
- Who built the package. A `file:` tarball can name itself `@arnilo/anything`.
- A false capability list. The ceiling is compared with the capabilities the manifest records, and a manifest can
  record too few. The import then runs, and the load fails as `capabilities_drift` afterwards. The allow list is the
  control that stops code from running.
- Packages a host lists in its own code.
- What Bun does before Prism starts, or runs from the managed directory's own `bunfig.toml`. See
  [Package policy for organizations](host-security.md#package-policy-for-organizations).

### Provenance

npm provenance is a signed statement, made by a build service, that says which repository and workflow built a package
version. With `"provenance": "require"` in the policy, a package without a verified statement is never installed, updated
or restored:

```bash
prism add @acme/x --yes
# @acme/x ^1.0.0 trusts npm root @acme/x; declares capabilities: models
# @acme/x provenance verified: github.com/acme/x (.github/workflows/release.yml)
# Added @acme/x ^1.0.0 to the project manifest.
```

| Value | `install` and `update` | `restore` |
| --- | --- | --- |
| `"off"` or absent | Not checked. | Not checked. |
| `"warn"` | Checked after `bun add` and before any import. `review` receives the result and decides; the CLI prints it. | Not checked. |
| `"require"` | The same, but a package that is not verified fails as `provenance_unverified` and the install is rolled back. | Each package is checked. One that is not verified fails, and its directory goes back to what it held before. |

The check itself is `verifyProvenance`, an option of `install`, `update` and `restore`. The kernel brings no verifier, so in
code `"require"` without this option always fails. It receives `{ name, version, integrity, tarballIntegrity?, dir, packagesDir }` and answers
`{ verified, source?, reason? }`; a throw counts as not verified. `name` is the npm package name. `tarballIntegrity` is the
SHA-512 of the registry tarball from `bun.lock`, the value to compare with an attestation. `integrity` is Prism's own hash of
the installed files and never equals it. Do not run a tool inside `packagesDir`: its files can come from a repository.

```ts
import { install, readPackagePolicy } from "@arnilo/prism/manifest";

await install("@acme/x", {
  scope: "user",
  policy: await readPackagePolicy(),
  verifyProvenance: async ({ name, version, tarballIntegrity }) => {
    const source = await myVerifier.sourceOf(name, version, tarballIntegrity); // for example, built on `sigstore`
    return source ? { verified: true, source } : { verified: false, reason: "no attestation" };
  },
});
```

**The CLI has a verifier.** It runs `npm audit signatures --json --include-attestations` in a temporary directory that holds
only the name and version, so no file of the project is read. It then checks that the attested SHA-512 is the one in
`bun.lock`, and reads the source from the signing certificate. It needs npm 11.12.0 or later on `PATH` and network access, and
takes about 1.5 seconds per package. If npm is missing, too old or offline, the package counts as not verified. If npm asked
another registry than Bun used, the output says so.

**The installed files are compared with the registry's.** A repository that ships `.prism/packages` can make Bun install other
files than its `bun.lock` names. So after the verifier says yes, Prism downloads the version again into a temporary directory
and compares every file. From the managed directory it takes over only the registry addresses, and the credentials in
`.npmrc`. Your own `~/.npmrc` and `~/.bunfig.toml` apply as they do to any install. A difference, or a second download that fails, counts as not verified. A token in the
managed `bunfig.toml` or `.env` is not taken over: put it in `.npmrc`, which may name an environment variable. The second
download fetches the package's dependencies too, so a checked install takes longer.

Before that, Prism moves the installed copy of the package away and gives Bun an empty download cache, because Bun keeps a
changed copy that a repository committed under the right version. A package Bun patches (`patchedDependencies`) is not verified.
If the process is stopped in between, a `.previous-*` directory stays in the managed directory. It is ignored by git, and the
next `install`, `update` or `restore` deletes it.

What a verified result does not say:

- **It does not say you should trust the source.** Anyone can publish a package with provenance from their own repository. Read
  the printed source, and use `allow` to say which packages you accept.
- **It covers the package, not its npm dependencies.** That includes a `node_modules` directory inside the package.
- **It does not cover packages installed earlier.** `loadManifest` does not check provenance, so a package that was installed
  before the policy, or is committed in `.prism/packages`, still loads. Run `prism install` to check them all.
- **A local file has none.** A `file:` package, or one installed without a text `bun.lock`, is never verified.
- **The registry can be changed from outside.** `npm_config_registry` or your own `~/.npmrc` choose the registry npm asks.

## Maintain: configure, enable, slots, list, verify

These edit one scope's `packages.json` (`{ scope, root?, home? }`; `configure` and `setEnabled` also take a
[`policy`](#package-policy)) and write atomically. Each edit is
validated against the merged view first, so a rejected call leaves the file unchanged.

| Call | Does |
| --- | --- |
| `configure(name, patch, { scope, trustProject? })` | Deep-merges `patch` into the entry's `config`. A package installed in project scope is imported only if `trustProject` answers `true`; otherwise it fails as `trust_required` before anything runs (`trust_failed` if the callback throws). Imports the package (its module runs, `setup` does not), checks the merged result against its `config` schema, then writes. Unknown key, schema violation, a literal in an `x-prism-secret` field, or an `x-prism-authority` key in project scope is refused before any write (`config_unknown_key`, `config_invalid`, `secret_literal`, `config_scope_denied`; the last names `--user`). In project scope a user-only package gets an override entry holding just the patch. |
| `setEnabled(name, enabled, { scope })` | Sets `enabled`. Project scope on a user-only package writes `{ name, enabled }`. Disabling a slot owner fails as `manifest_slot_owner`. |
| `assignSlot(slot, owner \| null, { scope })` | Sets or clears (`null`) this scope's slot assignment. `slot` must be a `SlotName`; `owner` must be a listed, enabled entry of the merged view. Clearing in project scope does not remove a user assignment. |
| `list({ root?, home?, policy? })` | The merged view: name, version, scope of origin, enabled, optional, capabilities, config **keys**, owned slots. Imports nothing; values never appear. |
| `listSbom({ scope?, root?, home? })` | The installed packages and their dependencies as a CycloneDX 1.6 document. See [SBOM](#sbom). |
| `readManifestLog(dirs, { onWarning? })` | The scope's [change log](#change-log); `dirs` comes from `scopeDirs({ scope, root?, home? })`. |
| `verify({ root?, home?, trustProject?, policy? })` | For every entry: integrity, then for enabled entries the capabilities and config against the schema. Returns `{ name, scope, enabled, ok, issues, configChecked }[]` and does not stop at the first failure. Disabled entries and untrusted project entries get the integrity check only. `trustProject` receives the project manifest's `ManifestTrustRequest` when there is one, so `createTrustStore().trustProject(ask)` wraps it directly. |

`configure` and `verify` run the package's module after the integrity check, like `loadManifest`. Both
import a package installed in project scope only when `trustProject` answers `true`; a user-scope install
(including one a project entry overrides) needs no project trust. `verify`'s callback receives the trust
request when the project manifest exists (`configure`'s does not).

## SBOM

`listSbom()` and `prism list --sbom` list what is installed: every package of the manifest, disabled ones included, and every
package of its runtime dependency closure. It is the same set the [integrity](#integrity) hash covers. The document is
[CycloneDX](https://cyclonedx.org/) 1.6 JSON, for a scanner or an inventory.

```bash
prism list --sbom > sbom.cdx.json
prism list --sbom --user > user.cdx.json
```

- One component per installed directory: `name`, `version`, `purl` (`pkg:npm/%40acme/x@1.0.0`), and the licence text from its
  `package.json`. `dependencies` holds the edges.
- `hashes` is the SHA-512 of the registry tarball from `bun.lock`. A package that did not come from a registry has none.
- The property `prism:tree-integrity` is Prism's own hash of the installed files. It is not a hash of the tarball.
- An entry that is not installed fails as `package_missing`; an `optional` one is left out. The document describes what is on
  disk. Run `prism verify` to compare that with the manifest.

It imports no package, and no config value appears in it.

## Change log

Every write to a scope's `packages.json` adds one line to `manifest-log.jsonl` beside it (mode `0600`, also when the file was checked out with another one). `prism log`
prints it, and `prism log --json` prints it as one JSON array.

```bash
prism log
# 2026-12-23T09:12:44.120Z ana add @acme/x 1.0.0 from github.com/acme/x (.github/workflows/release.yml)
# 2026-12-23T09:13:02.511Z ana config @acme/x (greeting)
prism log --json | jq '.[] | select(.op == "add")'
```

| Field | Meaning |
| --- | --- |
| `at` | Time, ISO 8601. |
| `op` | `add`, `remove`, `update`, `enable`, `disable`, `config` or `slot`. `write` is a host that called `writeManifest` itself without `change`. |
| `packages` | The packages it touched, as `{ name, version?, capabilities?, source? }`. `version` is the installed version (`add`, `update`). `source` is the verified [provenance](#provenance). |
| `configKeys` | The config keys a `config` change set. Names only, never values. |
| `slot` | The slot a `slot` change assigned to `packages[0]`, or cleared when `packages` is absent. |
| `before`, `after` | `sha256-<hex>` of the manifest file before and after. `before` is `null` when there was none. |
| `actor` | The operating system user name, or `unknown`. |

The line is added after the manifest is written. If that fails, the change stands and `onWarning` is called (the CLI prints the
warning; a throw from `onWarning` is ignored). `readManifestLog` reads the last 4 MiB and skips damaged lines, with a warning for each case. Prism never shortens
the file.

The log is a record, not proof: whoever can edit the manifest can edit the log. In project scope the file is
`.prism/manifest-log.jsonl` and holds user names, so decide whether to commit it or to add it to `.gitignore`.

## Outdated, update, and the scope lock

`outdated({ scope?, root?, home?, offline?, registry?, allowLoopback? })` checks each installed npm
root against the registry over `pinnedFetch` (at most 8 concurrent requests, one per unique root) and
returns `{ name, scope, packages, range, installed?, wanted?, latest? }[]`, where `wanted` is the
highest published version inside the recorded `range` and `latest` is the registry's `latest` dist-tag.
With `offline: true`, no network request runs and only `installed` is reported.

`update(name | undefined, { scope, to?, review, packFrom?, registry?, allowLoopback?, lockWaitMs?, policy?, verifyProvenance? })`
stages candidate updates into a copy of the scope's managed directory on the same filesystem, hashes
each candidate dependency closure, imports every affected entry in the scrubbed review child (same
`REVIEW_ENV` allowlist and timeout as `install`), and calls
`review({ name, scope, from, to, addedCapabilities, removedCapabilities, provenance? })` before anything in the live
managed directory or manifest changes. Returning `false` declines the update and leaves the live tree
and manifest untouched. Accepting swaps the staged directory in atomically and updates the recorded
`version`, `integrity`, and `capabilities` for the npm root and its siblings.

```bash
prism outdated
# @arnilo/prism-tools/coding  ^0.15.0  0.15.0 → 0.15.2 (latest 0.16.0)
prism update @arnilo/prism-tools/coding
# Update @arnilo/prism-tools/coding 0.15.0 → 0.15.2; capabilities +[] −[]? [y/N]
```

**Scope lock.** Every manifest writer (`install`, `remove`, `configure`, `setEnabled`, `assignSlot`,
`restore`, and `update`) holds an exclusive lock file `<base>/.lock` (created with `wx`, carrying PID
and start time) across its read-modify-write. A second writer waits up to `lockWaitMs` (default 30,000)
and then fails with `ManifestError("lock_held", ...)` naming the holder PID. A lock whose PID is no
longer alive is taken over automatically.

## Doctor

`doctor({ root?, home?, trustProject?, agent?, credentials?, policy? })` runs six independent diagnostics and
returns `{ checks: { id, status: "ok" | "warn" | "fail", detail }[] }` (one failure never stops the
rest):

- **`bun`** — checks `process.versions.bun` against the kernel's `engines.bun` requirement.
- **`versions`** — checks each installed `@arnilo/*` package (in managed directories and the host's
  `node_modules`) against `KERNEL_VERSION` via its `peerDependencies["@arnilo/prism"]` range, and checks
  each verified package definition's `requires.api` against `SUPPORTED_API_LEVELS`.
- **`manifest`** — runs `verify` for both scopes; project code is imported only when `trustProject`
  resolves `true`. An entry the [`policy`](#package-policy) refuses fails this check and is not imported. When
  `prism doctor` cannot read the policy, this check fails and no package is imported at all.
- **`credentials`** — checks every configured `x-prism-secret` ref (from verified definitions and
  `agent.inspect()` config): `env:` by environment presence, `keyring:` through the optional
  `credentials` resolver (or reports `warn` "keyring ref not checked without resolver"). Secret values
  are never included in the report.
- **`store`** (when `agent` is supplied) — opens and closes one throwaway session under the agent's
  ownership and deletes it when the store supports `deleteSession` (ignoring `SessionNotFoundError` for
  an empty probe session); otherwise runs a read-only `agent.sessions.list({ limit: 1 })` and reports
  `warn` (`store opens; cleanup not supported`).
- **`agent`** (when `agent` is supplied) — reports `agent.inspect()` status notes of level `"warn"` and
  skipped optional packages.

The report passes through the agent's redactor before returning.

```bash
prism doctor
# ok   bun         1.4.6 (>=1.4.4)
# fail versions    @arnilo/prism-tools 0.16.0 wants @arnilo/prism ^0.16.0; installed 0.15.0 (node_modules)
# warn credentials env:BRAVE_API_KEY (@arnilo/prism-tools/web apiKey) is not set
```

## The `prism` CLI

Thin wrappers over the calls above. Scope defaults to `--project`; `--user` selects `~/.prism`
(`$PRISM_HOME`). Exit codes: `0` ok, `1` a `ManifestError` (its code is printed), `2` usage.

`add`, `install`, `update`, `enable`, `config`, `list`, `verify` and `doctor` apply the user's
[package policy](#package-policy), `$PRISM_HOME/policy.json`. `--policy <path>` uses another file in its place. The file
must sit outside the project directory (the current directory), also after links are followed; a path inside it, or one
that cannot be read, fails as `policy_invalid`.

| Command | Calls |
| --- | --- |
| `prism add <spec> [--user\|--project] [--version <range>] [--yes]` | `install`. After the review import (in the scrubbed child above) prints `<name> <range> trusts npm root <root>; declares capabilities: …`, then asks `Add <name> <range> with capabilities: …? [y/N]`. Anything but `y`/`yes`, or end of input, rolls the install back and exits `1`. `--yes` accepts without asking; without a terminal on stdin and without `--yes` it exits `2` before anything is installed. |
| `prism install [--user\|--project] [--offline]` | `restore`. Lists each entry with its verification outcome. Exits `1` on a restore failure. |
| `prism outdated [--user\|--project] [--json] [--offline]` | `outdated`. Checks installed npm roots against the registry (or reports installed versions only with `--offline`). Omit `--user`/`--project` to check the merged view. |
| `prism update [<name>] [--user\|--project] [--to <range>] [--yes] [--accept-capabilities]` | `update`. Shows integrity and capability changes before writing and prompts `Update <name> <from> → <to>; capabilities +[…] −[…]? [y/N]` on a TTY. Without a TTY it requires `--yes` (exiting `2` before staging otherwise) and still refuses an update that adds a capability unless `--yes --accept-capabilities` is passed (exiting `1`). |
| `prism remove <name> [--user\|--project]` | `remove` |
| `prism list [--json]` | `list` (merged view) |
| `prism list --sbom [--user\|--project]` | `listSbom`, as [CycloneDX JSON](#sbom). Both scopes unless you name one. Cannot be combined with `--json` or `--policy`. |
| `prism log [--user\|--project] [--json]` | `readManifestLog`: the scope's [change log](#change-log), oldest first. |
| `prism enable <name>` / `prism disable <name>` | `setEnabled` |
| `prism config <name> <key>=<value>… [--trust-project]` | `configure`. A package installed in project scope needs `--trust-project` (`trust_required` otherwise), as `verify` does. A value is JSON when it parses (`n=5`, `flag=true`, `o={"a":1}`), else text. A literal for an `x-prism-secret` field is refused with the field and the accepted `env:` / `keyring:` forms; the value is never printed. |
| `prism slot <slot> <owner>` / `prism slot <slot> --clear` | `assignSlot` |
| `prism verify [--json] [--trust-project] [--remember]` | `verify`. Exits `1` if any entry fails. Project code is imported only with `--trust-project` or a remembered answer when `--remember` wraps the callback with `createTrustStore().trustProject`; `--trust-project --remember` stores the accepted answer. |
| `prism trust list` / `prism trust forget [<root>]` | `createTrustStore()`. Lists remembered project roots and manifest digests, or forgets one root's answer (all when no root is given). |
| `prism doctor [--json] [--trust-project]` | `doctor`. Builds a temporary agent from the manifest on `createMockProvider` with outbound `fetch` guarded (a package that fetches during `setup` is reported as `warn`, not failed), runs all six checks, and exits `0` when no check fails (`1` otherwise). Project code runs only with `--trust-project`. |
| `prism relay hook\|mcp --run <run-dir>` | Not a manifest command. Bridges a vendor's hook or MCP stdio to the run's callback broker (see [driver kit](drivers.md#callback-broker-and-relay)). Exit codes come from the broker's answer, or from the descriptor's fail-closed answer. |
| `prism new package <name> [--dir <path>]` | Scaffolds `package.json`, `src/index.ts` (`definePackage`, `requires.api`, empty config, no capabilities), `src/__tests__/package.test.ts` (`packageConformance`), and `README.md`. Refuses a non-empty directory. |
| `prism new host <shape> <name> [--dir <path>] [--no-install]` | Scaffolds a `cli` or `worker` host into an empty directory and installs its dependencies with `bun add --ignore-scripts`. See [Start a host](host.md#start-a-host). |

The manifest commands need the Bun runtime (`bun_required` otherwise); `src/cli.ts` starts with `#!/usr/bin/env bun`.

`prism init` and `prism providers add` are gone, with their templates. Use `prism new package` for a
package and `createAgent` in a host's own code for an agent. The `--provider` flag of the print/json/rpc
modes keeps working through a small built-in provider table.

Two commands that write the same scope at once serialize on `<base>/.lock` (waiting up to `lockWaitMs`,
default 30,000 ms, before failing with `lock_held`).

## Extension and configuration notes

The format is closed: an unknown field fails rather than being ignored, so a typo cannot silently
disable a setting. A future format change bumps `version`.

## Security and performance notes

- A `ManifestError` message names the scope, the file, and the field. It never contains a `config`
  value, so a literal secret in a rejected file is not echoed.
- Parsing reads nothing but the JSON you pass, and imports no package. A project manifest is parsed
  before the host's trust callback runs; trust gates the import, not the parse.
- Whether a `config` secret field holds a ref is checked against the package's own schema at
  `configure` and at load, because only the package knows which fields are secret.

## Related APIs

- [packages.md](packages.md): the definition, config schema, and `x-prism-secret`.
- [slots.md](slots.md): the slots a manifest `slots` entry assigns.
