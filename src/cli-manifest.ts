import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { createAgent } from "./agents.js";
import type { Agent } from "./contracts.js";
import { isInside } from "./driver-kit/profiles.js";
import { runDoctorChecks } from "./manifest/doctor.js";
import {
  assignSlot,
  configure,
  createTrustStore,
  type DoctorCheck,
  install,
  list,
  listSbom,
  loadManifest,
  ManifestError,
  type ManifestLogEntry,
  type ManifestScope,
  outdated,
  type PackagePolicy,
  type ProvenanceResult,
  readManifestLog,
  readPackagePolicy,
  remove,
  scopeDirs,
  setEnabled,
  update,
  verify,
} from "./manifest/index.js";
import { bunStep } from "./manifest/install.js";
import { npmProvenanceVerifier } from "./manifest/npm-provenance.js";
import { readPolicyFile } from "./manifest/policy.js";
import { restoreEntries } from "./manifest/restore.js";
import { resolveUserHome } from "./manifest/store.js";
import { createMockProvider } from "./mock-provider.js";
import { splitSpecifier } from "./packages/define.js";
import { providerPackage } from "./provider-kit/package.js";
import { redactSecrets } from "./redaction.js";
import { SLOT_NAMES, type SlotName } from "./slots/index.js";
import { errorMessage } from "./util/index.js";

export interface ManifestCliRuntime {
  readonly stdout: Writable;
  readonly stderr: Writable;
  /** Project root and base for relative paths. Default: the current directory. */
  readonly cwd?: string;
  /** Prism home for the user scope. Default: `$PRISM_HOME`, else `~/.prism`. */
  readonly home?: string;
  /** The `bun` executable used for package installation. Test seam. */
  readonly bun?: string;
  /** The `npm` executable that verifies provenance when the package policy asks for it. Test seam. */
  readonly npm?: string;
  /** Environment of the spawned `bun` and `npm`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam: pretend the host is not Bun. */
  readonly isBun?: boolean;
  /** Where `prism add` and `prism update` read the person's answer. Default: `process.stdin`; asks only when this is a TTY. */
  readonly stdin?: Readable & { readonly isTTY?: boolean };
  /** Registry base URL override for `outdated` and `update`. Test seam. */
  readonly registry?: string;
  /** Allow plaintext loopback HTTP registry URLs for `outdated` and `update`. Test seam. */
  readonly allowLoopback?: boolean;
}

export const manifestUsage = `       prism add <spec> [--user|--project] [--version <range>] [--yes]   install, review, then record a package
       prism install [--user|--project] [--offline]                 restore and verify recorded packages
       prism outdated [--user|--project] [--json] [--offline]       check installed packages against the registry
       prism update [<name>] [--user|--project] [--to <range>] [--yes] [--accept-capabilities]   review capability and integrity changes before updating
       prism remove <name> [--user|--project]
       prism list [--json]                                        merged user + project view
       prism list --sbom [--user|--project]                       installed packages and their dependencies as CycloneDX 1.6 JSON
       prism log [--user|--project] [--json]                      who changed the manifest, and how
       prism enable|disable <name> [--user|--project]
       prism config <name> <key>=<value>... [--user|--project] [--trust-project]   values are JSON when they parse, else text
       prism slot <slot> <owner> | --clear [--user|--project]     slots: ${SLOT_NAMES.join(", ")}
       prism verify [--json] [--trust-project] [--remember]        re-hash every install and re-check config
       prism doctor [--json] [--trust-project]                    check Bun, package versions, manifest, credentials, store, and agent
       prism trust list | forget [<root>]                         manage remembered project trust answers
       prism new package [--provider] <name> [--dir <path>]      scaffold a package
       prism new host <shape> <name> [--dir <path>] [--no-install] [--deploy]   shapes: cli, worker, server, slack
       prism relay hook|mcp --run <run-dir>                       vendor hook/MCP byte relay
       add, install, update, enable, config, list, verify and doctor apply $PRISM_HOME/policy.json; --policy <path> uses another file, outside the project
`;

class UsageError extends Error {}

interface Parsed {
  readonly positional: readonly string[];
  readonly scope: ManifestScope;
  readonly explicitScope?: ManifestScope;
  readonly json: boolean;
  readonly sbom: boolean;
  readonly clear: boolean;
  readonly trustProject: boolean;
  readonly remember: boolean;
  readonly yes: boolean;
  readonly acceptCapabilities: boolean;
  readonly version?: string;
  readonly to?: string;
  readonly dir?: string;
  readonly policy?: string;
  readonly provider?: boolean;
  readonly noInstall: boolean;
  readonly offline: boolean;
  readonly deploy: boolean;
}

function parse(args: readonly string[], allowed: readonly string[]): Parsed {
  const positional: string[] = [];
  let scope: ManifestScope | undefined;
  let json = false;
  let sbom = false;
  let clear = false;
  let trustProject = false;
  let remember = false;
  let yes = false;
  let acceptCapabilities = false;
  let version: string | undefined;
  let to: string | undefined;
  let dir: string | undefined;
  let policy: string | undefined;
  let provider = false;
  let noInstall = false;
  let offline = false;
  let deploy = false;
  const flag = (name: string): void => {
    if (!allowed.includes(name)) throw new UsageError(`Unknown option for this command: ${name}`);
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    flag(arg);
    if (arg === "--user" || arg === "--project") {
      const next = arg === "--user" ? "user" : "project";
      if (scope !== undefined && scope !== next) throw new UsageError("Pass only one of --user and --project.");
      scope = next;
    } else if (arg === "--json") json = true;
    else if (arg === "--sbom") sbom = true;
    else if (arg === "--clear") clear = true;
    else if (arg === "--trust-project") trustProject = true;
    else if (arg === "--remember") remember = true;
    else if (arg === "--yes") yes = true;
    else if (arg === "--accept-capabilities") acceptCapabilities = true;
    else if (arg === "--provider") provider = true;
    else if (arg === "--no-install") noInstall = true;
    else if (arg === "--offline") offline = true;
    else if (arg === "--deploy") deploy = true;
    else if (arg === "--version" || arg === "--to" || arg === "--dir" || arg === "--policy") {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value.`);
      if (arg === "--version") version = value;
      else if (arg === "--to") to = value;
      else if (arg === "--policy") policy = value;
      else dir = value;
    }
  }
  return {
    positional,
    scope: scope ?? "project",
    ...(scope !== undefined ? { explicitScope: scope } : {}),
    json,
    sbom,
    clear,
    trustProject,
    remember,
    yes,
    acceptCapabilities,
    noInstall,
    offline,
    deploy,
    ...(version !== undefined ? { version } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(dir !== undefined ? { dir } : {}),
    ...(policy !== undefined ? { policy } : {}),
    ...(provider ? { provider } : {}),
  };
}

function need(parsed: Parsed, count: number, usage: string): readonly string[] {
  if (parsed.positional.length !== count) throw new UsageError(`Usage: prism ${usage}`);
  return parsed.positional;
}

/** `key=value`: the value is JSON when it parses (numbers, booleans, objects), else the raw text. */
function parseAssignment(text: string): readonly [string, unknown] {
  const at = text.indexOf("=");
  if (at <= 0) throw new UsageError("Config arguments are key=value.");
  const key = text.slice(0, at);
  const raw = text.slice(at + 1);
  try {
    return [key, JSON.parse(raw)];
  } catch {
    return [key, raw];
  }
}

function line(stream: Writable, text: string): void {
  stream.write(`${text}\n`);
}

/** What `prism add` and `prism update` say about provenance, before they ask. */
function provenanceLine(name: string, { verified, source, reason }: ProvenanceResult): string {
  return verified
    ? `${name} provenance verified: ${source ?? "source not given"}${reason !== undefined ? ` (${reason})` : ""}`
    : `${name} provenance NOT verified: ${reason ?? "no reason given"}`;
}

/** One log entry as text. The file can come from a repository, so nothing but printable characters gets through. */
function logLine(entry: ManifestLogEntry): string {
  const packages = (entry.packages ?? []).map(
    ({ name, version, source }) => `${name}${version !== undefined ? ` ${version}` : ""}${source !== undefined ? ` from ${source}` : ""}`,
  );
  const parts = [
    entry.at,
    entry.actor,
    entry.op,
    ...(entry.slot !== undefined ? [packages.length > 0 ? `${entry.slot}:` : `${entry.slot} cleared`] : []),
    packages.join(", "),
    ...(entry.configKeys !== undefined ? [`(${entry.configKeys.join(", ")})`] : []),
  ];
  return parts
    .filter(Boolean)
    .join(" ")
    .replace(/[^\x20-\x7e]/g, "?");
}

function trustStoreFor(runtime: ManifestCliRuntime) {
  return createTrustStore({
    path: join(runtime.home ?? resolveUserHome(runtime.env ?? process.env), "trust.json"),
    onWarning: (message) => line(runtime.stderr, `warning: ${message}`),
  });
}

/**
 * The policy a command applies: the user's `policy.json`, or the `--policy` file in its place. A path inside the
 * project is refused, and so is one that leads there through a link: the project must not choose its own policy.
 */
async function policyFor(parsed: Parsed, runtime: ManifestCliRuntime, cwd: string): Promise<PackagePolicy | undefined> {
  if (parsed.policy === undefined) return readPackagePolicy(runtime.home !== undefined ? { home: runtime.home } : {});
  const path = resolve(cwd, parsed.policy);
  const real = await realpath(path).catch(() => path);
  const root = await realpath(cwd).catch(() => resolve(cwd));
  if (isInside(cwd, path) || isInside(root, path) || isInside(root, real)) {
    throw new ManifestError("policy_invalid", `--policy must name a file outside the project directory (${root}).`, { path });
  }
  return readPolicyFile(real);
}

/** Runs one manifest subcommand. Exit codes: 0 ok, 1 a `ManifestError`, 2 usage. */
export async function runManifestCommand(argv: readonly string[], runtime: ManifestCliRuntime): Promise<number> {
  const [command = "", ...rest] = argv;
  const secrets: string[] = [];
  try {
    return await dispatch(command, rest, runtime, secrets);
  } catch (error) {
    if (error instanceof UsageError) {
      line(runtime.stderr, `${error.message}\n${manifestUsage.trimEnd()}`);
      return 2;
    }
    const message = error instanceof Error ? error.message : String(error);
    const where = error instanceof ManifestError ? ` (${error.code})` : "";
    line(runtime.stderr, `prism ${command}: ${redactSecrets(message, secrets)}${where}`);
    return 1;
  }
}

async function dispatch(command: string, args: readonly string[], runtime: ManifestCliRuntime, secrets: string[]): Promise<number> {
  const cwd = runtime.cwd ?? process.cwd();
  const location = { root: cwd, ...(runtime.home !== undefined ? { home: runtime.home } : {}) };
  const out = runtime.stdout;
  const isBun = runtime.isBun ?? process.versions.bun !== undefined;
  const onWarning = (message: string): void => line(runtime.stderr, `warning: ${message}`);
  const verifyProvenance = npmProvenanceVerifier(runtime);

  if (command === "new") {
    if (args[0] === "host") return newHost(args.slice(1), runtime, cwd, isBun);
    return newPackage(args, runtime, cwd);
  }
  if (command === "doctor") return runDoctor(args, runtime, location, isBun);
  if (!isBun) throw new ManifestError("bun_required", "Manifest commands run under Bun. Launch the CLI with bun.");

  switch (command) {
    case "install": {
      const parsed = parse(args, ["--user", "--project", "--offline", "--policy"]);
      need(parsed, 0, "install [--user|--project] [--offline] [--policy <path>]");
      const results = await restoreEntries({
        ...location,
        scope: parsed.scope,
        offline: parsed.offline,
        verifyProvenance,
        policy: await policyFor(parsed, runtime, cwd),
        ...(runtime.bun !== undefined ? { bun: runtime.bun } : {}),
        ...(runtime.env !== undefined ? { env: runtime.env } : {}),
      });
      for (const { name, scope, outcome } of results) {
        if (outcome.status === "fulfilled") line(out, `${name} [${scope}] ${outcome.value.status} (integrity ok)`);
        else {
          const error: unknown = outcome.reason;
          const code = error instanceof ManifestError ? ` (${error.code})` : "";
          const message = error instanceof Error ? error.message : String(error);
          line(runtime.stderr, `FAIL  ${name} [${scope}] ${redactSecrets(message, secrets)}${code}`);
        }
      }
      return results.every(({ outcome }) => outcome.status === "fulfilled") ? 0 : 1;
    }
    case "outdated": {
      const parsed = parse(args, ["--user", "--project", "--json", "--offline"]);
      need(parsed, 0, "outdated [--user|--project] [--json] [--offline]");
      const entries = await outdated({
        ...location,
        ...(parsed.explicitScope !== undefined ? { scope: parsed.explicitScope } : {}),
        offline: parsed.offline,
        ...(runtime.env !== undefined ? { env: runtime.env } : {}),
        ...(runtime.registry !== undefined ? { registry: runtime.registry } : {}),
        ...(runtime.allowLoopback !== undefined ? { allowLoopback: runtime.allowLoopback } : {}),
      });
      if (parsed.json) {
        line(out, JSON.stringify(entries, null, 2));
        return 0;
      }
      if (entries.length === 0) {
        line(out, "No packages are installed.");
        return 0;
      }
      for (const entry of entries) {
        const display = entry.packages.length === 1 ? entry.packages[0]! : entry.name;
        const installed = entry.installed ?? "(not installed)";
        if (parsed.offline) {
          line(out, `${display}  ${entry.range}  ${installed} [${entry.scope}] (offline)`);
        } else {
          const latest = entry.latest !== undefined ? ` (latest ${entry.latest})` : "";
          line(out, `${display}  ${entry.range}  ${installed} → ${entry.wanted ?? "?"}${latest}`);
        }
      }
      return 0;
    }
    case "update": {
      const parsed = parse(args, ["--user", "--project", "--to", "--yes", "--accept-capabilities", "--policy"]);
      if (parsed.positional.length > 1) {
        throw new UsageError(
          "Usage: prism update [<name>] [--user|--project] [--to <range>] [--yes] [--accept-capabilities] [--policy <path>]",
        );
      }
      const targetName = parsed.positional[0];
      if (parsed.to !== undefined && targetName === undefined) {
        throw new UsageError("--to requires a package name.");
      }
      const stdin = runtime.stdin ?? process.stdin;
      if (!parsed.yes && stdin.isTTY !== true) {
        throw new UsageError("prism update asks before it updates a package: run it in a terminal, or pass --yes to accept.");
      }
      const policy = await policyFor(parsed, runtime, cwd);
      let rl: ReturnType<typeof createInterface> | undefined;
      const bufferedLines: string[] = [];
      let inputClosed = false;
      let waiting: ((value: string) => void) | undefined;
      if (!parsed.yes) {
        rl = createInterface({ input: stdin, terminal: false });
        rl.on("line", (text) => {
          if (waiting) {
            const resolveLine = waiting;
            waiting = undefined;
            resolveLine(text);
          } else {
            bufferedLines.push(text);
          }
        });
        rl.once("close", () => {
          inputClosed = true;
          if (waiting) {
            const resolveLine = waiting;
            waiting = undefined;
            resolveLine("");
          }
        });
      }
      const nextLine = (): Promise<string> => {
        if (bufferedLines.length > 0) return Promise.resolve(bufferedLines.shift()!);
        if (inputClosed) return Promise.resolve("");
        return new Promise<string>((resolveLine) => {
          waiting = resolveLine;
        });
      };

      let capabilityRefused = false;
      try {
        const results = await update(targetName, {
          ...location,
          scope: parsed.scope,
          cwd,
          policy,
          verifyProvenance,
          onWarning,
          ...(parsed.to !== undefined ? { to: parsed.to } : {}),
          ...(runtime.bun !== undefined ? { bun: runtime.bun } : {}),
          ...(runtime.env !== undefined ? { env: runtime.env } : {}),
          ...(runtime.registry !== undefined ? { registry: runtime.registry } : {}),
          ...(runtime.allowLoopback !== undefined ? { allowLoopback: runtime.allowLoopback } : {}),
          review: async (change) => {
            const added = change.addedCapabilities.join(", ");
            const removed = change.removedCapabilities.join(", ");
            const integrityNote =
              change.from.integrity === change.to.integrity
                ? `integrity unchanged (${change.to.integrity})`
                : `integrity ${change.from.integrity} → ${change.to.integrity}`;
            line(out, `${change.name}: ${change.from.version} → ${change.to.version} (${integrityNote})`);
            if (change.provenance !== undefined) line(out, provenanceLine(change.name, change.provenance));
            if (parsed.yes) {
              if (change.addedCapabilities.length > 0 && !parsed.acceptCapabilities) {
                capabilityRefused = true;
                line(
                  runtime.stderr,
                  `Refused ${change.name} ${change.from.version} → ${change.to.version}: adds capabilities +[${added}]; pass --yes --accept-capabilities to accept.`,
                );
                return false;
              }
              return true;
            }
            out.write(
              `Update ${change.name} ${change.from.version} → ${change.to.version}; capabilities +[${added}] −[${removed}]? [y/N] `,
            );
            const answer = await nextLine();
            return /^\s*y(es)?\s*$/i.test(answer);
          },
        });
        if (results.length === 0) {
          line(out, "No packages are installed.");
          return 0;
        }
        for (const result of results) {
          if (result.status === "updated") {
            line(out, `Updated ${result.name} ${result.from.version} → ${result.to.version} in the ${result.scope} manifest.`);
          } else if (result.status === "up_to_date") {
            line(out, `${result.name} is up to date (${result.from.version}).`);
          } else {
            line(out, `Skipped ${result.name} (declined).`);
          }
        }
        return capabilityRefused ? 1 : 0;
      } finally {
        rl?.close();
      }
    }
    case "add": {
      const parsed = parse(args, ["--user", "--project", "--version", "--yes", "--policy"]);
      const [spec] = need(parsed, 1, "add <spec> [--user|--project] [--version <range>] [--yes] [--policy <path>]");
      const stdin = runtime.stdin ?? process.stdin;
      // Asked before anything is installed, so a script without a terminal fails fast instead of half-way.
      if (!parsed.yes && stdin.isTTY !== true) {
        throw new UsageError("prism add asks before it records a package: run it in a terminal, or pass --yes to accept.");
      }
      const entry = await install(spec as string, {
        ...location,
        scope: parsed.scope,
        cwd,
        policy: await policyFor(parsed, runtime, cwd),
        verifyProvenance,
        onWarning,
        ...(parsed.version !== undefined ? { version: parsed.version } : {}),
        ...(runtime.bun !== undefined ? { bun: runtime.bun } : {}),
        ...(runtime.env !== undefined ? { env: runtime.env } : {}),
        review: async (reviewed, { provenance }) => {
          const caps = reviewed.capabilities.length > 0 ? reviewed.capabilities.join(", ") : "none";
          line(
            out,
            `${reviewed.name} ${reviewed.version} trusts npm root ${splitSpecifier(reviewed.name).root}; declares capabilities: ${caps}`,
          );
          if (provenance !== undefined) line(out, provenanceLine(reviewed.name, provenance));
          if (parsed.yes) return;
          out.write(`Add ${reviewed.name} ${reviewed.version} with capabilities: ${caps}? [y/N] `);
          const prompt = createInterface({ input: stdin, terminal: false });
          let answer: string;
          try {
            // The first line is the answer; end of input answers no.
            answer = await new Promise<string>((resolveAnswer) => {
              prompt.once("line", resolveAnswer);
              prompt.once("close", () => resolveAnswer(""));
            });
          } finally {
            prompt.close();
          }
          // Throwing rolls the install back; nothing was written to the manifest.
          if (!/^\s*y(es)?\s*$/i.test(answer)) throw new Error(`Not added: ${reviewed.name} was declined; the install was rolled back.`);
        },
      });
      line(out, `Added ${entry.name} ${entry.version} to the ${parsed.scope} manifest.`);
      return 0;
    }
    case "remove": {
      const parsed = parse(args, ["--user", "--project"]);
      const [name] = need(parsed, 1, "remove <name> [--user|--project]");
      await remove(name as string, {
        ...location,
        scope: parsed.scope,
        onWarning,
        ...(runtime.bun !== undefined ? { bun: runtime.bun } : {}),
        ...(runtime.env !== undefined ? { env: runtime.env } : {}),
      });
      line(out, `Removed ${name} from the ${parsed.scope} manifest.`);
      return 0;
    }
    case "enable":
    case "disable": {
      const enable = command === "enable";
      const parsed = parse(args, ["--user", "--project", ...(enable ? ["--policy"] : [])]);
      const [name] = need(parsed, 1, `${command} <name> [--user|--project]${enable ? " [--policy <path>]" : ""}`);
      // Disabling needs no policy, so a broken policy file never keeps a package switched on.
      await setEnabled(name as string, enable, {
        ...location,
        scope: parsed.scope,
        onWarning,
        ...(enable ? { policy: await policyFor(parsed, runtime, cwd) } : {}),
      });
      line(out, `${enable ? "Enabled" : "Disabled"} ${name} in the ${parsed.scope} manifest.`);
      return 0;
    }
    case "config": {
      const parsed = parse(args, ["--user", "--project", "--trust-project", "--policy"]);
      const [name, ...pairs] = parsed.positional;
      if (name === undefined || pairs.length === 0)
        throw new UsageError("Usage: prism config <name> <key>=<value>... [--user|--project] [--trust-project] [--policy <path>]");
      const patch: Record<string, unknown> = {};
      for (const pair of pairs) {
        const [key, value] = parseAssignment(pair);
        // A value the user typed never reaches stderr, even if some lower layer were to echo it.
        const typed = pair.slice(pair.indexOf("=") + 1);
        if (typed.length >= 6) secrets.push(typed);
        patch[key] = value;
      }
      await configure(name, patch as never, {
        ...location,
        scope: parsed.scope,
        trustProject: () => parsed.trustProject,
        policy: await policyFor(parsed, runtime, cwd),
        onWarning,
      });
      line(out, `Updated ${Object.keys(patch).join(", ")} for ${name} in the ${parsed.scope} manifest.`);
      return 0;
    }
    case "slot": {
      const parsed = parse(args, ["--user", "--project", "--clear"]);
      const [slot, owner] = parsed.positional;
      if (slot === undefined || parsed.positional.length !== (parsed.clear ? 1 : 2) || (!parsed.clear && owner === undefined)) {
        throw new UsageError("Usage: prism slot <slot> <owner> | prism slot <slot> --clear [--user|--project]");
      }
      if (!(SLOT_NAMES as readonly string[]).includes(slot))
        throw new UsageError(`Unknown slot "${slot.slice(0, 32)}". Slots: ${SLOT_NAMES.join(", ")}.`);
      await assignSlot(slot as SlotName, parsed.clear ? null : (owner as string), { ...location, scope: parsed.scope, onWarning });
      line(
        out,
        parsed.clear
          ? `Cleared slot ${slot} in the ${parsed.scope} manifest.`
          : `Assigned slot ${slot} to ${owner} in the ${parsed.scope} manifest.`,
      );
      return 0;
    }
    case "list": {
      const parsed = parse(args, ["--json", "--policy", "--sbom", "--user", "--project"]);
      need(parsed, 0, "list [--json] [--policy <path>] | list --sbom [--user|--project]");
      if (parsed.sbom) {
        if (parsed.json || parsed.policy !== undefined) throw new UsageError("--sbom cannot be combined with --json or --policy.");
        const { explicitScope } = parsed;
        line(
          out,
          JSON.stringify(await listSbom({ ...location, ...(explicitScope !== undefined ? { scope: explicitScope } : {}) }), null, 2),
        );
        return 0;
      }
      if (parsed.explicitScope !== undefined) throw new UsageError("prism list shows both scopes; --user and --project need --sbom.");
      const listed = await list({ ...location, policy: await policyFor(parsed, runtime, cwd) });
      if (parsed.json) {
        line(out, JSON.stringify(listed, null, 2));
        return 0;
      }
      if (listed.packages.length === 0) line(out, "No packages are installed.");
      for (const pkg of listed.packages) {
        const flags = [
          pkg.enabled ? "enabled" : "disabled",
          ...(pkg.optional ? ["optional"] : []),
          ...(pkg.refusedBy ? [`outside policy (${pkg.refusedBy})`] : []),
        ].join(", ");
        const caps = pkg.capabilities.length > 0 ? ` capabilities: ${pkg.capabilities.join(", ")}` : "";
        line(out, `${pkg.name} ${pkg.version} [${pkg.scope}] ${flags}${caps}`);
        if (pkg.configKeys.length > 0) line(out, `  config: ${pkg.configKeys.join(", ")}`);
      }
      for (const [slot, owner] of Object.entries(listed.slots)) line(out, `slot ${slot}: ${owner}`);
      return 0;
    }
    case "log": {
      const parsed = parse(args, ["--user", "--project", "--json"]);
      need(parsed, 0, "log [--user|--project] [--json]");
      const entries = await readManifestLog(scopeDirs({ ...location, scope: parsed.scope }), { onWarning });
      if (parsed.json) line(out, JSON.stringify(entries, null, 2));
      else if (entries.length === 0) line(out, `No changes are logged for the ${parsed.scope} manifest.`);
      else for (const entry of entries) line(out, logLine(entry));
      return 0;
    }
    case "trust": {
      const parsed = parse(args, []);
      const [action, root] = parsed.positional;
      const store = trustStoreFor(runtime);
      if (action === "list" && parsed.positional.length === 1) {
        const entries = await store.list();
        if (entries.length === 0) line(out, "No remembered project trust.");
        for (const entry of entries) line(out, `${entry.root}  ${entry.digest}  ${entry.decidedAt}`);
        return 0;
      }
      if (action === "forget" && parsed.positional.length <= 2) {
        if (root !== undefined) {
          await store.forget(root);
          line(out, `Forgot project trust for ${resolve(root)}.`);
        } else {
          for (const entry of await store.list()) await store.forget(entry.root);
          line(out, "Forgot all project trust.");
        }
        return 0;
      }
      throw new UsageError("Usage: prism trust list | prism trust forget [<root>]");
    }
    case "verify": {
      const parsed = parse(args, ["--json", "--trust-project", "--remember", "--policy"]);
      need(parsed, 0, "verify [--json] [--trust-project] [--remember] [--policy <path>]");
      const trustProject = parsed.remember ? trustStoreFor(runtime).trustProject(() => parsed.trustProject) : () => parsed.trustProject;
      const results = await verify({ ...location, trustProject, policy: await policyFor(parsed, runtime, cwd) });
      if (parsed.json) line(out, JSON.stringify(results, null, 2));
      else {
        for (const result of results) {
          if (result.ok) line(out, `ok    ${result.name} [${result.scope}]${result.configChecked ? "" : " (integrity only)"}`);
          else {
            line(out, `FAIL  ${result.name} [${result.scope}]`);
            for (const issue of result.issues) line(out, `  ${issue.code}: ${issue.message}`);
          }
        }
      }
      return results.every((result) => result.ok) ? 0 : 1;
    }
    default:
      throw new UsageError(`Unknown command: ${command}`);
  }
}

const DOCTOR_FETCH_GUARD_ERROR = "Outbound requests are refused while prism doctor runs.";

function guardDoctorFetch(): { readonly calls: string[]; readonly restore: () => void } {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url.replace(/[?#].*$/, ""));
    throw new Error(DOCTOR_FETCH_GUARD_ERROR);
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

async function runDoctor(
  args: readonly string[],
  runtime: ManifestCliRuntime,
  location: { readonly root: string; readonly home?: string },
  isBun: boolean,
): Promise<number> {
  const parsed = parse(args, ["--json", "--trust-project", "--policy"]);
  need(parsed, 0, "doctor [--json] [--trust-project] [--policy <path>]");
  const trustProject = () => parsed.trustProject;
  const out = runtime.stdout;
  let policy: PackagePolicy | undefined;
  let policyError: unknown;
  try {
    policy = await policyFor(parsed, runtime, location.root);
  } catch (error) {
    policyError = error;
  }

  let agent: Agent | undefined;
  const extraChecks: DoctorCheck[] = [];
  const fetchGuard = guardDoctorFetch();
  try {
    let manifestLoaded = false;
    try {
      // A policy that cannot be read could refuse anything, so nothing is loaded; the manifest check reports why.
      if (policyError !== undefined) throw policyError;
      const packages = await loadManifest({ ...location, trustProject, policy });
      manifestLoaded = true;
      const mock = providerPackage(
        "prism-doctor-mock",
        [createMockProvider([{ type: "done" }], { id: "prism-doctor-mock" })],
        "Mock provider for prism doctor",
      );
      agent = await createAgent({
        model: { provider: "prism-doctor-mock", model: "doctor" },
        packages: [mock, ...packages],
      });
    } catch (error) {
      if (fetchGuard.calls.length > 0 && errorMessage(error).includes(DOCTOR_FETCH_GUARD_ERROR)) {
        extraChecks.push({
          id: "agent",
          status: "warn",
          detail: `Package setup attempted outbound fetch (refused): ${fetchGuard.calls.join(", ")}`,
        });
      } else if (manifestLoaded) {
        extraChecks.push({
          id: "agent",
          status: "fail",
          detail: `Agent failed to start: ${errorMessage(error)}`,
        });
      }
    }
  } finally {
    fetchGuard.restore();
  }

  try {
    const report = await runDoctorChecks(
      {
        ...location,
        trustProject,
        policy,
        ...(agent !== undefined ? { agent } : {}),
        ...(runtime.env !== undefined ? { env: runtime.env } : {}),
        ...(!isBun ? { bunVersion: "" } : {}),
      },
      policyError,
    );

    if (agent !== undefined && fetchGuard.calls.length > 0) {
      extraChecks.push({
        id: "agent",
        status: "warn",
        detail: `Package setup attempted outbound fetch (refused): ${fetchGuard.calls.join(", ")}`,
      });
    }

    const checks =
      extraChecks.length > 0
        ? [...report.checks.filter((check) => !(check.id === "agent" && check.status === "ok")), ...extraChecks]
        : report.checks;
    const finalReport = { checks };

    if (parsed.json) {
      line(out, JSON.stringify(finalReport, null, 2));
    } else {
      for (const check of finalReport.checks) {
        line(out, `${check.status.padEnd(4)} ${check.id.padEnd(11)} ${check.detail}`);
      }
    }
    return finalReport.checks.some((check) => check.status === "fail") ? 1 : 0;
  } finally {
    await agent?.dispose();
  }
}

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const scaffoldRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
/** Scaffold file -> template file. The test template is flat because the tarball denies `__tests__` paths. */
const TEMPLATE_FILES: Readonly<Record<string, string>> = {
  "package.json": "package.json.tmpl",
  "src/index.ts": "src/index.ts.tmpl",
  "src/__tests__/package.test.ts": "package.test.ts.tmpl",
  "README.md": "README.md.tmpl",
};

const PROVIDER_TEMPLATE_FILES: Readonly<Record<string, string>> = {
  "package.json": "package.json.tmpl",
  "src/index.ts": "src/index.ts.tmpl",
  "src/models.ts": "src/models.ts.tmpl",
  "src/provider.ts": "src/provider.ts.tmpl",
  "src/__tests__/package.test.ts": "package.test.ts.tmpl",
  "src/__tests__/live.test.ts": "live.test.ts.tmpl",
  "src/__tests__/wire/README.md": "wire-readme.md.tmpl",
  "README.md": "README.md.tmpl",
  "CHANGELOG.md": "CHANGELOG.md.tmpl",
};

const HOST_TEMPLATE_FILES: Readonly<Record<string, string>> = {
  "package.json": "package.json.tmpl",
  "tsconfig.json": "tsconfig.json.tmpl",
  "host.json": "host.json.tmpl",
  "src/config.ts": "src/config.ts.tmpl",
  "src/agent.ts": "src/agent.ts.tmpl",
  "src/main.ts": "src/main.ts.tmpl",
  "src/__tests__/host.test.ts": "host.test.ts.tmpl",
  "README.md": "README.md.tmpl",
  ".gitignore": "gitignore.tmpl",
};

const HOST_SHAPES = new Map([
  ["cli", HOST_TEMPLATE_FILES],
  ["worker", HOST_TEMPLATE_FILES],
  ["server", HOST_TEMPLATE_FILES],
  ["slack", HOST_TEMPLATE_FILES],
]);
const HOST_DEPENDENCIES = ["@arnilo/prism", "@arnilo/prism-hosts", "@arnilo/prism-extensions"];
const HOST_DEPLOY_FILES = new Map([
  ["cli", []],
  ["worker", ["prism-worker.service"]],
  ["server", ["compose.yaml", ".env.host", ".env.postgres"]],
]);

async function scaffold(
  target: string,
  templateDir: string,
  files: Readonly<Record<string, string>>,
  name: string,
  render: (text: string) => string = (text) => text,
  deployFiles: readonly string[] = [],
): Promise<void> {
  try {
    if ((await readdir(target)).length > 0) throw new ManifestError("install_failed", `${target} exists and is not empty.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const sources = [
    ...Object.entries(files).map(([file, template]) => [file, join(templateDir, template)] as const),
    ...deployFiles.map((file) => [file, join("deploy", `${file.replace(/^\./, "")}.tmpl`)] as const),
  ];
  for (const [file, template] of sources) {
    const text = await readFile(join(scaffoldRoot, "templates", template), "utf8");
    const path = join(target, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, render(text.replaceAll("{{name}}", name)), { flag: "wx", mode: file.startsWith(".env.") ? 0o600 : undefined });
  }
}

async function newHost(args: readonly string[], runtime: ManifestCliRuntime, cwd: string, isBun: boolean): Promise<number> {
  const parsed = parse(args, ["--dir", "--no-install", "--deploy"]);
  const [shape = "", name = ""] = need(parsed, 2, "new host <shape> <name> [--dir <path>] [--no-install] [--deploy]");
  const files = HOST_SHAPES.get(shape);
  if (files === undefined) throw new UsageError(`Unknown host shape. Shapes: ${[...HOST_SHAPES.keys()].join(", ")}.`);
  if (!PACKAGE_NAME.test(name) || name.length > 214) throw new UsageError("The host name is not a valid package name.");
  const recipes = HOST_DEPLOY_FILES.get(shape);
  if (parsed.deploy && recipes === undefined) throw new UsageError("Deployment recipes are available for cli, worker and server hosts.");
  if (!parsed.noInstall && !isBun) {
    throw new ManifestError("bun_required", "Host dependency installation requires Bun. Launch the CLI with bun or pass --no-install.");
  }
  const target = resolve(cwd, parsed.dir ?? basename(name));
  await scaffold(target, `host-${shape}`, files, name, undefined, parsed.deploy ? ["Dockerfile", ".dockerignore", ...(recipes ?? [])] : []);
  if (!parsed.noInstall)
    await bunStep(
      { ...runtime, scope: "project" },
      ["add", "--ignore-scripts", ...HOST_DEPENDENCIES],
      target,
      "project",
      "Host dependency installation",
    );
  line(runtime.stdout, `Created ${name} in ${target}.`);
  if (parsed.noInstall) line(runtime.stdout, `Install dependencies there with bun add --ignore-scripts ${HOST_DEPENDENCIES.join(" ")}.`);
  line(runtime.stdout, "Run bun test and bunx tsc --noEmit in the host directory.");
  return 0;
}

async function newPackage(args: readonly string[], runtime: ManifestCliRuntime, cwd: string): Promise<number> {
  if (args[0] !== "package") throw new UsageError("Usage: prism new package [--provider] <name> [--dir <path>]");
  const parsed = parse(args.slice(1), ["--dir", "--provider"]);
  const [name = ""] = need(parsed, 1, "new package [--provider] <name> [--dir <path>]");
  if (!PACKAGE_NAME.test(name) || name.length > 214) throw new UsageError("The package name is not a valid npm name.");
  const target = resolve(cwd, parsed.dir ?? basename(name));
  const kernel = (JSON.parse(await readFile(join(scaffoldRoot, "package.json"), "utf8")) as { version?: string }).version ?? "0.0.0";
  const isProvider = Boolean(parsed.provider);
  const templateDir = isProvider ? "provider" : "package";
  const templateMap = isProvider ? PROVIDER_TEMPLATE_FILES : TEMPLATE_FILES;

  const providerId =
    name
      .replace(/^@[^/]+\//, "")
      .replace(/^prism-provider-/, "")
      .replace(/-provider$/, "")
      .toLowerCase() || "custom";
  const providerPascal =
    providerId
      .split(/[-_]/)
      .filter(Boolean)
      .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
      .join("") || "Custom";
  const providerUpper = providerId.toUpperCase().replaceAll(/[^A-Z0-9]/g, "_") || "CUSTOM";

  await scaffold(target, templateDir, templateMap, name, (text) =>
    text
      .replaceAll("__PACKAGE_NAME__", name)
      .replaceAll("{{kernelVersion}}", kernel)
      .replaceAll("__PRISM_VERSION__", kernel)
      .replaceAll("{{providerId}}", providerId)
      .replaceAll("__PROVIDER_ID__", providerId)
      .replaceAll("{{providerPascal}}", providerPascal)
      .replaceAll("__PROVIDER_PASCAL__", providerPascal)
      .replaceAll("{{providerUpper}}", providerUpper)
      .replaceAll("__PROVIDER_UPPER__", providerUpper),
  );
  line(runtime.stdout, `Created ${name} in ${target}. Run bun test there, then prism add file:${target}.`);
  return 0;
}
