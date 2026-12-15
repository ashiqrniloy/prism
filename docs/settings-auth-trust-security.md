# Settings, auth, trust, and security controls

## What it does
Prism exposes small host-owned helpers for settings, in-memory credentials, trust checks, permission checks, and exact known-secret redaction. It adds no hidden settings discovery, no hidden credential loading, no persistent secret store, does not auto-load project-local code, and no sandbox.

## When to use it
Use these APIs when a host wants one explicit place to compose settings, resolve caller-supplied credentials, deny untrusted resources/extensions/tools, or redact known secret strings before runtime serialization.

## Inputs / request
- `SettingsProvider` is the settings contract (`get(key)`). Prism ships no implementation and no settings-file reader: the host implements it over whatever settings it already has.
- `AgentConfig.slots.credentials` (a `CredentialResolver`) resolves `env:`/`keyring:` refs; `createEnvRefCredentialResolver(env?)` is the kernel default for `env:` refs.
- `SecretSource` / `refSource()` / `optionalRefSource()` (`@arnilo/prism/provider-kit`) hand a ref-resolved credential to a low-level provider factory; a literal string does not type-check.
- `assertTrusted(policy, request)` and `assertPermission(policy, request)` fail closed on denial.
- `createSecretRedactor(secrets)` redacts exact known strings.
- `createPathTrustPolicy({ trustedRoots })` checks explicit trusted path roots with symlink-aware realpath checks; `isPathInside()` is the pure lexical check (Node only; exported from the root).
- `resolveContainedPath(input, options)` / `resolveContainedPathSync(input, options)` / `createContainedPathResolver(options)` return the contained path to operate on, or a typed refusal (see [Contained paths](#contained-paths)).

## Outputs / response / events
Settings and credentials use the `SettingsProvider` and `CredentialResolver` contracts. These seams are host-owned outside `AgentConfig`; `createAgent()` / `session.run()` do not call `settings.get()` or `credentials.resolve()`. Permission denial blocks tool execution, extension setup, and resource loader calls before side effects. A configured `AgentConfig.redactor` or `RunOptions.redactor` redacts provider requests, emitted `AgentEvent` payloads, stored `SessionEntry` values, and runtime `InstructionContext` input/history seen by instruction injectors.

## Request/response example
```ts
import { createSecretRedactor, createStaticPermissionPolicy, type SettingsProvider } from "@arnilo/prism";

const values: Record<string, unknown> = { "demo.enabled": true };
const settings: SettingsProvider = { get: (key) => values[key] as never };
const permission = createStaticPermissionPolicy({ allow: ["tool:echo:execute"] });
const redactor = createSecretRedactor(["token-value"]);

console.log(await settings.get("demo.enabled"));
```

## Implementation example
```ts
import { createAgent, createEnvRefCredentialResolver, createPathTrustPolicy } from "@arnilo/prism";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// The host names and reads its own settings file; Prism never discovers one.
const settings = JSON.parse(await readFile(join(homedir(), ".config", "prism", "settings.json"), "utf8"));
// The credentials slot resolves `env:`/`keyring:` refs; packages ask it per request, and every value it
// returns joins the agent's secret set for redaction.
const credentials = createEnvRefCredentialResolver({ DEMO_API_KEY: "token-value" });
const trust = createPathTrustPolicy({ trustedRoots: [process.cwd()] });

const agent = createAgent({
  model: { provider: "demo", model: "model" },
  slots: { credentials },
});
void settings;
void trust;
void agent;
```

## Extension and configuration notes
Prism reads no settings file. Trust storage, prompts, approval UI, OAuth token storage, environment-variable selection, and persistent credentials belong in the host or an extension package. For Node.js hosts, [`@arnilo/prism-extensions/keyring`](../packages/extensions/keyring/README.md) provides encrypted-file and system-keychain backends. Pass concrete settings values or credential resolvers to the provider/request edge that needs them; do not place them on `AgentConfig`.

## Security and performance notes
Prism does not sandbox host tools or extensions. Prism does not read environment variables, keychains, user config files, package manifests, resources, settings providers, credential resolvers, or project-local extensions unless the host explicitly wires those operations. Redaction is exact known-secret replacement only; it is not secret detection. Permission and trust checks are one operation per guarded call and add no workers, watchers, retries, network, or filesystem scans.

Boundary hardening summary:

| Boundary | Fail-closed rule |
| --- | --- |
| Contribution files | `SKILL.md` and `manifest.json` are realpath-checked inside the contribution directory before read. |
| Instruction resources | Markdown resources are realpath-contained unless host passes explicit `resourceTrust`; `permission` still gates reads. |
| Injector context | `InstructionContext.input` and `history` are redacted before injector `apply`; injectors grant no tools, skills, permissions, or validators. |
| System prompt sources | Unknown custom sources rank below app/run layers, so caller `run` policy cannot be overridden by sorting after it. |
| Config/manifest JSON | `__proto__`, `prototype`, and `constructor` keys are rejected at every depth before merge/clone. |
| Provider headers | Adapters merge caller headers first, then provider-owned auth/content/session/cache/security/attribution headers last. |

`createPathTrustPolicy` resolves symlinks on both the trusted root and the target path. A path that is lexically inside a trusted root but escapes it through a symlink is rejected, and realpath failures (missing root, permission error) fail closed. Contribution discovery and discovered instruction resources reuse this check before reading entry/resource files. A missing target is checked against its nearest existing ancestor's realpath plus the missing tail, and a dangling link is untrusted.

## Contained paths

`resolveContainedPath`, `resolveContainedPathSync` and `createContainedPathResolver` (root exports, Node only) are the one "is this path inside the root" check. They return the path to operate on, so a check and the tool it guards act on the same path: open the returned `path`, never the raw input. `ws/dirlink/../q` is the reason: `path.resolve` names `ws/q`, while the OS opens `<link target>/../q`.

Inputs:

| Option | Default | Meaning |
| --- | --- | --- |
| `roots` | required | One or more absolute roots. An empty list, or roots none of which resolve, fails closed (`root_unresolvable`). |
| `base` | `roots[0]` | Where a relative input resolves. `~`, `@` and `file://` are not expanded; that stays the caller's rule. |
| `links` | `"follow"` | `"follow"`: every existing component is realpath-resolved; a missing tail is joined to its nearest existing ancestor's realpath. `"refuse"`: any symlink inside a root, final component included, is refused. `"lexical"`: no filesystem access, for container roots that do not exist on the host. |
| `final` | `"follow"` | `"nofollow"` keeps a symlink final component as the link's own path (its parent is realpath-resolved), so a delete or move acts on the link. |
| `mustExist` | `false` | Refuse a missing target. Ignored with `"lexical"`. |
| `fs` | `node:fs` | An injectable `{ lstat, realpath }` slice (`{ lstatSync, realpathSync }` for the sync driver). The sync default is `realpathSync.native`: the JS `realpathSync` collapses `..` before resolving links. |

Result: `{ ok: true, path, root, relative, exists }`, or `{ ok: false, reason, input }`. Reasons: `outside_roots`, `root_unresolvable`, `dangling_link` (a dangling final link, unless `final: "nofollow"`, or a create through a dangling directory link), `link_refused` (`links: "refuse"`), `not_found` (`mustExist`), `unresolvable` (a filesystem error other than `ENOENT`/`ENOTDIR`). The resolver never throws for a filesystem error; `requireContainedPath(result)` returns the ok result or throws `PathContainmentError` (`code: "ERR_PRISM_PATH_CONTAINMENT"`, `reason`, `input`), which names the input and never file content.

```ts
import { createContainedPathResolver, requireContainedPath, resolveContainedPath } from "@arnilo/prism";

const r = await resolveContainedPath("link/escaped.docx", { roots: ["/srv/ws"] });
// with /srv/ws/link -> ../outside: { ok: false, reason: "outside_roots", input: "link/escaped.docx" }

// A hook that decides many calls realpaths its roots once.
const contain = createContainedPathResolver({ roots: ["/srv/ws"] });
const target = requireContainedPath(await contain.resolve("vlink", { final: "nofollow" })).path; // the link itself
```

Cost: one `realpath` for an existing target; for a missing one, one `realpath` per missing level plus one `lstat`. `"refuse"` costs one `lstat` per component. `createContainedPathResolver` realpaths its roots once.

## Related APIs
- [Host security guide](host-security.md): fail-closed checklist for wiring credentials, redaction, trust, permissions, persistence, extension loading, and tool validation in an embedding app.
- `SettingsProvider`
- `AgentConfig.slots.credentials`, `createEnvRefCredentialResolver`, `SecretSource` / `refSource` / `optionalRefSource` from `@arnilo/prism/provider-kit` — see [Credentials and redaction](credentials-and-redaction.md)
- `createStaticTrustPolicy`, `assertTrusted`, `isTrusted`, `TrustDeniedError`
- `createStaticPermissionPolicy`, `assertPermission`, `checkPermission`, `PermissionDeniedError`. `createStaticPermissionPolicy({ allow, deny })` keys requests as `kind:target:action`. `deny` always wins. A provided `allow` list is closed: only listed keys pass, and `allow: []` denies everything with `Permission not allowed: <key>` (presence decides, not size). With `allow` absent, everything not denied passes.
- `ExecutionPolicy`, `assertExecutionAllowed`, `checkExecution`, `ExecutionDeniedError` (core); `@arnilo/prism-tools/coding` for coding-tool approval adapters — see [Coding execution approval and sandboxing](coding-security.md)
- `createSecretRedactor`, `redactMessage`, `redactAgentEvent`, `redactSessionEntry`, `redactProviderRequest`
- `createPathTrustPolicy`, `isPathInside`, `resolveContainedPath`, `resolveContainedPathSync`, `createContainedPathResolver`, `requireContainedPath`, `PathContainmentError`
- [Contribution discovery (workspace)](manifest.md): `resolveContainedPath` gates workspace contribution roots fail-closed and supplies the path that is read.
