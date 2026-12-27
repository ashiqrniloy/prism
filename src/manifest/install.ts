import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import { MODULE_SPECIFIER, splitSpecifier } from "../packages/define.js";
import { parseRange } from "../packages/semver.js";
import { redactSecrets } from "../redaction.js";
import { readBunLock } from "./bun-lock.js";
import { ManifestError } from "./errors.js";
import type { ManifestEntry, ManifestRecord, ManifestScope, PrismManifestV1 } from "./format.js";
import { hashPackageClosure, installedPackageDir } from "./integrity.js";
import { withScopeLock } from "./lock.js";
import { assertInstalledPolicy, assertPackagePolicy, type PackagePolicy, parsePackagePolicy } from "./policy.js";
import {
  checkProvenance,
  clearSetAside,
  type ProvenanceResult,
  setInstalledAside,
  type VerifyProvenance,
  wantsProvenance,
} from "./provenance.js";
import { EMPTY_MANIFEST, readManifest, type ScopeDirs, scopeDirs, writeManifest } from "./store.js";

/** Where to install, shared by `install`, `remove`, `restore`, and `update`. */
export interface InstallLocation {
  readonly scope: ManifestScope;
  /** Project root. Default: the current directory. */
  readonly root?: string;
  /** Prism home for the user scope. Default: `$PRISM_HOME`, else `~/.prism`. */
  readonly home?: string;
  /** The `bun` executable. Default: the running Bun, else `bun` on `PATH`. A test seam. */
  readonly bun?: string;
  /** The child's environment. Default: the parent's, because `bun add` needs registry auth. */
  readonly env?: NodeJS.ProcessEnv;
  /** Maximum milliseconds to wait for the scope lock before failing with `lock_held`. Default 30,000. */
  readonly lockWaitMs?: number;
  /** Called when the manifest was written but its change log could not be. */
  readonly onWarning?: (message: string) => void;
}

export interface InstallOptions extends InstallLocation {
  /** The semver range to record and to ask for. Default: `^<installed version>`. */
  readonly version?: string;
  /** Local tarball or directory supplying the requested npm root. A test seam. */
  readonly packFrom?: string;
  /** Resolves a relative `file:` spec. Default: the current directory. */
  readonly cwd?: string;
  /**
   * Called with what the package declares, read by importing it in a child `bun` process whose environment
   * holds only `PATH`, `HOME`, `TMPDIR` and `PRISM_HOME`, and before the manifest is written. Throwing (a
   * declined review) aborts the install and rolls it back. `prism add` asks the person here. `provenance` is the
   * verifier's answer, when `policy` asks for one.
   */
  readonly review?: (entry: ManifestEntry, context: { readonly provenance?: ProvenanceResult }) => void | Promise<void>;
  /**
   * The package policy, usually `await readPackagePolicy()`. The name is checked before Bun runs, the declared
   * capabilities before `review`; a refusal throws `policy_denied` and records nothing.
   */
  readonly policy?: PackagePolicy | undefined;
  /**
   * Checks where the package was built. Called after `bun add` and before anything is imported, only when
   * `policy.provenance` is `"warn"` or `"require"`. With `"require"`, a result that is not verified, a throw, or no
   * verifier fails as `provenance_unverified` and rolls the install back.
   */
  readonly verifyProvenance?: VerifyProvenance;
}

const MAX_OUTPUT = 64 * 1024;
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|AUTH|API_?KEY|CREDENTIAL/i;
/** The only variables the review child inherits: no registry token or other secret reaches package code. */
const REVIEW_ENV = ["PATH", "HOME", "TMPDIR", "PRISM_HOME"] as const;
const REVIEW_TIMEOUT_MS = 60_000;
const REVIEW_CHILD = fileURLToPath(new URL("./review-child.ts", import.meta.url));
export const BUN_FLAGS = ["--ignore-scripts", "--backend=copyfile"] as const; // copy, not hardlink: a managed file must not share its inode with Bun's cache
/** A tarball's `package.json` larger than this is refused. */
const MAX_TARBALL_MANIFEST = 1024 * 1024;
/** How much of a tarball (uncompressed) is scanned for its `package.json` before giving up. */
const MAX_TARBALL_SCAN = 64 * 1024 * 1024;

function fail(code: "install_failed" | "package_missing", scope: ManifestScope, message: string, pkg?: string): never {
  throw new ManifestError(code, message, { scope, ...(pkg !== undefined ? { package: pkg } : {}) });
}

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function bunExecutable(location: InstallLocation): string {
  return location.bun ?? (process.versions.bun !== undefined ? process.execPath : "bun");
}

/** Runs `bun` with an argument array (no shell), an explicit cwd, and bounded output. */
function runBun(location: InstallLocation, args: readonly string[], cwd: string): Promise<RunResult> {
  const executable = bunExecutable(location);
  const env = location.env ?? process.env;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(executable, [...args], { cwd, env, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

/** Secret-looking values of the child's environment, so stderr can be redacted. */
function envSecrets(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(([key, value]) => SECRET_ENV.test(key) && typeof value === "string" && value.length >= 6)
    .map(([, value]) => value as string);
}

/** Makes a child's output safe to show: printable, bounded, and without the environment's secrets. */
export function redactOutput(text: string, env: NodeJS.ProcessEnv = process.env): string {
  const cleaned = text
    .replace(/(_authToken\s*=\s*)\S+/gi, "$1[redacted]")
    .replace(/(Bearer\s+)\S+/gi, "$1[redacted]")
    .replace(/[^\n\x20-\x7e]/g, "?");
  return redactSecrets(cleaned, envSecrets(env)).trim().slice(0, 400);
}

/**
 * Refuses a `bunfig.toml` whose `[install.security] scanner` would run code during the install: a repository can
 * ship the managed directory, and nothing has checked it yet. A file that cannot be read is refused too. Its other
 * settings (a registry mirror, `offline`) are left alone.
 */
async function refuseScanner(cwd: string, scope: ManifestScope): Promise<void> {
  let config: { install?: { security?: { scanner?: unknown } } };
  try {
    // The kernel compiles without Bun's types. Under another runtime there is no parser, so the file is refused.
    const { Bun: bun } = globalThis as unknown as { Bun: { TOML: { parse(text: string): unknown } } };
    config = bun.TOML.parse(await readFile(join(cwd, "bunfig.toml"), "utf8")) as typeof config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return fail("install_failed", scope, "bunfig.toml in the managed directory could not be read, so Bun was not started.");
  }
  if (config.install?.security?.scanner === undefined) return;
  fail(
    "install_failed",
    scope,
    "bunfig.toml in the managed directory sets [install.security] scanner, which would run code during the install. Remove that key.",
  );
}

export async function bunStep(
  location: InstallLocation,
  args: readonly string[],
  cwd: string,
  scope: ManifestScope,
  what: string,
): Promise<RunResult> {
  // `bun pm pack` installs nothing, so it runs no scanner.
  if (args[0] !== "pm") await refuseScanner(cwd, scope);
  let result: RunResult;
  try {
    result = await runBun(location, args, cwd);
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return fail("install_failed", scope, missing ? "bun was not found; the manifest installer needs Bun." : `${what} could not start.`);
  }
  if (result.code !== 0) {
    fail(
      "install_failed",
      scope,
      `${what} failed (exit ${result.code ?? "signal"})${redactOutput(result.stderr, location.env) ? `: ${redactOutput(result.stderr, location.env)}` : ""}.`,
    );
  }
  return result;
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    // The child leads its own process group (`detached`), so anything the module started goes with it.
    process.kill(-pid, "SIGKILL");
  } catch {
    // ESRCH: already gone.
  }
}

const REVIEW_CODES = new Set(["not_a_package", "import_failed"]);

/**
 * Imports the installed definition in a child `bun` process and returns what it declares. The child gets only
 * {@link REVIEW_ENV}, a fresh temporary directory as its cwd, and a time limit; it and its process group are
 * killed when it exits or times out. The outcome comes back through a result file. Any failure is a
 * `ManifestError` (`not_a_package` or `import_failed`), never a pass.
 */
export async function reviewImport(
  location: InstallLocation,
  packagesDir: string,
  entry: { readonly name: string; readonly integrity: string },
  scope: ManifestScope,
): Promise<{ readonly version: string; readonly capabilities: readonly string[] }> {
  const failed = (message: string): never => {
    throw new ManifestError("import_failed", `Package ${entry.name} (${scope}) could not be reviewed: ${message}`, {
      scope,
      package: entry.name,
    });
  };
  const source = location.env ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const key of REVIEW_ENV) if (typeof source[key] === "string") env[key] = source[key];
  const work = await mkdtemp(join(tmpdir(), "prism-review-"));
  const resultFile = join(work, "result.json");
  try {
    let timedOut = false;
    const code = await new Promise<number | null>((resolvePromise) => {
      const child = spawn(
        bunExecutable(location),
        ["--no-install", REVIEW_CHILD, packagesDir, entry.name, entry.integrity, scope, resultFile],
        { cwd: work, env, shell: false, detached: true, stdio: "ignore" },
      );
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup(child.pid);
      }, REVIEW_TIMEOUT_MS);
      child.once("error", () => {
        clearTimeout(timer);
        resolvePromise(null);
      });
      child.once("close", (exit) => {
        clearTimeout(timer);
        killGroup(child.pid);
        resolvePromise(exit);
      });
    });
    if (timedOut) return failed(`the import did not finish within ${REVIEW_TIMEOUT_MS / 1000}s.`);
    let result: unknown;
    try {
      result = JSON.parse(await readFile(resultFile, "utf8"));
    } catch {
      return failed(`the review process exited (${code ?? "signal"}) without a result.`);
    }
    const record = (result ?? {}) as Record<string, unknown>;
    if (record.ok === false) {
      const childCode = typeof record.code === "string" && REVIEW_CODES.has(record.code) ? record.code : "import_failed";
      const message = typeof record.message === "string" ? record.message.slice(0, 600) : "unknown error.";
      throw new ManifestError(childCode as "import_failed", message, { scope, package: entry.name });
    }
    if (
      record.ok !== true ||
      record.name !== entry.name ||
      typeof record.version !== "string" ||
      !Array.isArray(record.capabilities) ||
      !record.capabilities.every((capability) => typeof capability === "string")
    ) {
      return failed("the review result is malformed.");
    }
    return { version: record.version, capabilities: record.capabilities as string[] };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

interface ManagedPackageJson {
  dependencies?: Record<string, string>;
  [key: string]: unknown;
}

export async function readManaged(dirs: ScopeDirs): Promise<ManagedPackageJson> {
  try {
    return JSON.parse(await readFile(join(dirs.packagesDir, "package.json"), "utf8")) as ManagedPackageJson;
  } catch {
    return {};
  }
}

/** Creates the scope's private Bun project on first use. Returns whether package.json already existed. */
export async function ensureManaged(dirs: ScopeDirs, dependencies?: Record<string, string>): Promise<boolean> {
  await mkdir(dirs.packagesDir, { recursive: true, mode: 0o700 });
  await writeFile(join(dirs.packagesDir, ".gitignore"), "node_modules/\n", { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  try {
    await stat(join(dirs.packagesDir, "package.json"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const managed = { name: "prism-managed-packages", private: true, ...(dependencies === undefined ? {} : { dependencies }) };
  await writeFile(join(dirs.packagesDir, "package.json"), `${JSON.stringify(managed, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return false;
}

/** Fails with `install_failed` unless the manifest could store `range` (`parseRange`, the one range grammar). */
export function assertRange(range: string, scope: ManifestScope): void {
  try {
    parseRange(range);
  } catch {
    fail(
      "install_failed",
      scope,
      `Version range "${range.slice(0, 64).replace(/[^\x20-\x7e]/g, "?")}" is not supported (use ^, ~, comparators, or an exact version).`,
    );
  }
}

function tarString(block: Buffer, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString("utf8");
}

/** The `path` record of a pax extended header, if any. */
function paxPath(body: Buffer): string | undefined {
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    if (space < 0) return undefined;
    const length = Number.parseInt(body.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > body.length) return undefined;
    const record = body.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals > 0 && record.slice(0, equals) === "path") return record.slice(equals + 1);
    offset += length;
  }
  return undefined;
}

/** The `name` of a parsed `package.json`, when it is a valid npm root. */
function rootName(parsed: unknown): string | undefined {
  const { name } = (parsed ?? {}) as { name?: unknown };
  return typeof name === "string" && MODULE_SPECIFIER.test(name) && splitSpecifier(name).subpath === undefined ? name : undefined;
}

/** The npm root a `file:` directory names, read before anything runs in it. */
async function readDirectoryName(dir: string, scope: ManifestScope): Promise<string> {
  let name: string | undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const path = join(dir, "package.json");
    handle = await open(path, "r");
    if ((await handle.stat()).size <= MAX_TARBALL_MANIFEST) {
      name = rootName(JSON.parse(await handle.readFile("utf8")));
    }
  } catch {
    // Reported below: without a name there is nothing to check against policy.
  } finally {
    await handle?.close();
  }
  return name ?? fail("install_failed", scope, "The file: directory has no package.json with a valid package name.");
}

/**
 * Reads the npm root a `file:` tarball names, from its top-level `<dir>/package.json` (npm tarballs use
 * `package/`). Streams the archive (gzip or plain tar) and stops at that entry; the entry is bounded to
 * {@link MAX_TARBALL_MANIFEST} and the scan to {@link MAX_TARBALL_SCAN}.
 */
async function readTarballName(path: string, scope: ManifestScope): Promise<string> {
  const refuse = (why: string): never => fail("install_failed", scope, `The file: tarball ${why}.`);
  const head = Buffer.alloc(2);
  try {
    const handle = await open(path, "r");
    try {
      await handle.read(head, 0, 2, 0);
    } finally {
      await handle.close();
    }
  } catch {
    return refuse("could not be read");
  }
  const file = createReadStream(path);
  const source: AsyncIterable<Buffer> = head[0] === 0x1f && head[1] === 0x8b ? file.pipe(createGunzip()) : file;
  let pending: Buffer = Buffer.alloc(0);
  let skip = 0;
  let scanned = 0;
  let nextPath: string | undefined;
  try {
    for await (const chunk of source) {
      scanned += chunk.length;
      if (scanned > MAX_TARBALL_SCAN) return refuse(`holds no package.json in its first ${MAX_TARBALL_SCAN / 1024 / 1024} MiB`);
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      for (;;) {
        if (skip > 0) {
          const dropped = Math.min(skip, pending.length);
          pending = pending.subarray(dropped);
          skip -= dropped;
          if (skip > 0) break;
        }
        if (pending.length < 512) break;
        const header = pending.subarray(0, 512);
        if (header.every((byte) => byte === 0)) return refuse("holds no package.json");
        const sizeField = tarString(header, 124, 12).trim();
        const size = /^[0-7]+$/.test(sizeField) ? Number.parseInt(sizeField, 8) : Number.NaN;
        if (!Number.isSafeInteger(size)) return refuse("is not a valid tar archive");
        const type = String.fromCharCode(header[156] ?? 0);
        const prefix = tarString(header, 257, 6).startsWith("ustar") ? tarString(header, 345, 155) : "";
        const name = nextPath ?? (prefix ? `${prefix}/${tarString(header, 0, 100)}` : tarString(header, 0, 100));
        const parts = name.replace(/^\.\//, "").split("/");
        const isManifest = (type === "0" || type === "\0") && parts.length === 2 && parts[0] !== "" && parts[1] === "package.json";
        const extended = type === "x" || type === "L";
        const consumed = 512 + Math.ceil(size / 512) * 512;
        if (isManifest || extended) {
          if (size > MAX_TARBALL_MANIFEST) return refuse(isManifest ? "has a package.json over 1 MiB" : "has an oversize extended header");
          if (pending.length < 512 + size) break; // wait for the whole body
          const body = pending.subarray(512, 512 + size);
          if (isManifest) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(body.toString("utf8"));
            } catch {
              return refuse("has a package.json that is not JSON");
            }
            return rootName(parsed) ?? refuse("has a package.json without a valid package name");
          }
          nextPath = type === "x" ? paxPath(body) : tarString(body, 0, body.length);
        } else {
          nextPath = undefined;
        }
        const now = Math.min(consumed, pending.length);
        pending = pending.subarray(now);
        skip = consumed - now;
      }
    }
  } catch (error) {
    if (error instanceof ManifestError) throw error;
    return refuse("is not a valid tar archive");
  } finally {
    file.destroy();
  }
  return refuse("holds no package.json");
}

/**
 * Turns the caller's spec into what `bun add` receives. A `file:` directory is packed into a tarball
 * first, because Bun installs a `file:` directory as symlinks back to the source and a symlinked tree
 * cannot be hashed. Other schemes (git, URLs, aliases) are not accepted.
 */
async function resolveSpec(
  spec: string,
  options: InstallOptions,
  dirs: ScopeDirs,
): Promise<{ readonly add: string; readonly name?: string }> {
  const { scope } = dirs;
  if (typeof spec !== "string" || spec.length === 0 || spec.length > 1024 || /[\0\r\n]/.test(spec) || spec.startsWith("-")) {
    return fail("install_failed", scope, "The install spec is empty, too long, or looks like a command-line flag.");
  }
  // Ranges first, so one the manifest could not store fails before `bun add` and the import.
  if (options.version !== undefined) assertRange(options.version, scope);
  if (spec.startsWith("file:")) {
    if (options.packFrom !== undefined) return fail("install_failed", scope, "packFrom requires a module specifier.");
    const target = resolve(options.cwd ?? process.cwd(), spec.slice("file:".length));
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(target);
    } catch {
      return fail("install_failed", scope, `The file: spec ${spec.slice(0, 120)} does not exist.`);
    }
    if (!info.isDirectory()) {
      const name = await readTarballName(target, scope);
      assertPackagePolicy({ name }, scope, options.policy);
      return { add: `file:${target}`, name };
    }
    if (options.policy) assertPackagePolicy({ name: await readDirectoryName(target, scope) }, scope, options.policy);
    const tarballs = join(dirs.packagesDir, ".tarballs");
    await mkdir(tarballs, { recursive: true, mode: 0o700 });
    const filename = `pack-${randomBytes(6).toString("hex")}.tgz`;
    await bunStep(
      options,
      ["pm", "pack", "--ignore-scripts", "--quiet", "--filename", join(tarballs, filename)],
      target,
      scope,
      "bun pm pack",
    );
    return { add: `file:${join(tarballs, filename)}` };
  }
  const rangeAt = spec.indexOf("@", 1);
  const name = rangeAt < 0 ? spec : spec.slice(0, rangeAt);
  const range = rangeAt < 0 ? undefined : spec.slice(rangeAt + 1);
  const version = options.version ?? range;
  if (!MODULE_SPECIFIER.test(name)) {
    return fail("install_failed", scope, "Only module specifiers and file: paths can be installed (no URLs, git, or aliases).");
  }
  if (range !== undefined) assertRange(range, scope);
  assertPackagePolicy({ name }, scope, options.policy);
  const { root } = splitSpecifier(name);
  if (options.packFrom !== undefined) {
    // No policy: `name` just passed it, and the pack's own name is the bare root, which a subpath rule does not cover.
    const local = await resolveSpec(`file:${options.packFrom}`, { ...options, packFrom: undefined, policy: undefined }, dirs);
    return { ...local, name };
  }
  return { add: version !== undefined ? `${root}@${version}` : root, name };
}

function changedDependency(before: Record<string, string>, after: Record<string, string>): string | undefined {
  return Object.keys(after).find((key) => before[key] !== after[key]);
}

/**
 * Installs a package into the scope's managed directory and records it. Runs `bun add`, hashes the
 * installed tree, imports the definition once in a child process with a scrubbed environment, calls
 * `review` (this is the user's trust decision, roadmap §1.4), and writes the entry atomically. A default
 * export that is not a package, capabilities over `policy`'s ceiling, or a declined review rolls the install back.
 */
export async function install(spec: string, options: InstallOptions): Promise<ManifestEntry> {
  const dirs = scopeDirs(options);
  const { scope } = dirs;
  const policy = parsePackagePolicy(options.policy);
  return withScopeLock(
    dirs,
    async () => {
      const manifest = (await readManifest(dirs)) ?? EMPTY_MANIFEST;
      // Checks the name against policy too: a refusal inside the `try` below would run Bun again to roll back.
      const resolved = await resolveSpec(spec, { ...options, policy }, dirs);
      await ensureManaged(dirs);
      await clearSetAside(dirs.packagesDir);
      const before = { ...(await readManaged(dirs)).dependencies };
      const snapshots = await Promise.all(
        ["package.json", "bun.lock", "bun.lockb"].map(async (file) => {
          const path = join(dirs.packagesDir, file);
          try {
            return { path, bytes: await readFile(path) };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            return { path, bytes: undefined };
          }
        }),
      );
      // A `file:` directory has no name yet, and Bun always writes it from the new tarball.
      const aside =
        wantsProvenance(policy) && resolved.name !== undefined
          ? await setInstalledAside(dirs.packagesDir, splitSpecifier(resolved.name).root, scope, options.env)
          : undefined;
      const checked: InstallLocation = aside === undefined ? options : { ...options, env: aside.env };
      const settle = () => bunStep(checked, ["install", ...BUN_FLAGS], dirs.packagesDir, scope, "bun install rollback");
      const rollback = async (): Promise<void> => {
        try {
          const current = (await readManaged(dirs)).dependencies ?? {};
          const changed = Object.keys(current).filter((name) => current[name] !== before[name]);
          if (changed.length) await bunStep(checked, ["remove", ...BUN_FLAGS, ...changed], dirs.packagesDir, scope, "bun remove rollback");
          for (const { path, bytes } of snapshots) {
            if (bytes === undefined) await rm(path, { force: true });
            else await writeFile(path, bytes, { mode: 0o600 });
          }
        } catch (error) {
          await aside?.restore();
          throw error;
        }
        await (aside === undefined ? settle() : aside.restore(settle));
      };
      try {
        await bunStep(checked, ["add", ...BUN_FLAGS, resolved.add], dirs.packagesDir, scope, "bun add");
        const after = { ...(await readManaged(dirs)).dependencies };
        const dependency = changedDependency(before, after) ?? (resolved.name ? splitSpecifier(resolved.name).root : undefined);
        if (dependency === undefined || !MODULE_SPECIFIER.test(dependency) || splitSpecifier(dependency).subpath !== undefined)
          return fail("install_failed", scope, "bun add finished but no installed npm root could be identified.");
        const name = resolved.name ?? dependency;
        const { root } = splitSpecifier(name);
        if (dependency !== root) return fail("install_failed", scope, "The installed npm root differs from the requested specifier.", name);
        // Again, with what Bun installed: a file: source can change after its name was read.
        assertPackagePolicy({ name }, scope, policy);
        const dir = installedPackageDir(dirs.packagesDir, name);
        const integrity = await hashPackageClosure(dirs.packagesDir, name, scope);
        await assertInstalledPolicy(dirs.packagesDir, name, scope, policy, await readBunLock(dirs.packagesDir));
        const installed = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as { version?: unknown };
        if (typeof installed.version !== "string") return fail("install_failed", scope, `Package ${name} has no version.`, name);
        const { version } = installed;
        const provenance = await checkProvenance(
          { packagesDir: dirs.packagesDir, name: root, version, integrity },
          scope,
          policy,
          options.verifyProvenance,
          options,
        );
        const definition = await reviewImport(options, dirs.packagesDir, { name, integrity }, scope);
        assertPackagePolicy({ name, capabilities: definition.capabilities }, scope, policy);
        const range = options.version ?? (version.includes("-") ? version : `^${version}`);

        const entry: ManifestEntry = {
          ...(manifest.packages.find((record) => record.name === name) ?? {}),
          name,
          version: range,
          integrity,
          capabilities: [...definition.capabilities] as ManifestEntry["capabilities"],
        };
        await options.review?.(entry, provenance !== undefined ? { provenance } : {});
        const refreshed: ManifestRecord[] = manifest.packages.map((record) => {
          if (record.name === name) return entry;
          if (record.version !== undefined && splitSpecifier(record.name).root === root) return { ...record, version: range, integrity };
          return record;
        });
        const packages = manifest.packages.some((record) => record.name === name) ? refreshed : [...refreshed, entry];
        const next: PrismManifestV1 = { ...manifest, packages };
        const source = provenance?.verified === true ? provenance.source : undefined;
        await writeManifest(dirs, next, {
          change: {
            op: "add",
            packages: [{ name, version, capabilities: entry.capabilities, ...(source !== undefined ? { source } : {}) }],
          },
          onWarning: options.onWarning,
        });
        await aside?.discard();
        return entry;
      } catch (error) {
        try {
          await rollback();
        } catch (rollbackError) {
          throw withRollbackFailure(error, rollbackError);
        }
        throw error;
      }
    },
    options.lockWaitMs !== undefined ? { lockWaitMs: options.lockWaitMs } : {},
  );
}

/** Keeps the install error primary: the rollback error rides along as `cause` and in the message. */
function withRollbackFailure(error: unknown, rollbackError: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const detail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
  error.message = `${error.message} (rollback also failed: ${detail.slice(0, 400)})`;
  Object.defineProperty(error, "cause", { value: rollbackError, configurable: true, writable: true, enumerable: false });
  return error;
}

/**
 * Removes a package from one scope: `bun remove`, then the entry and any `slots` assignment that pointed
 * at it. The other scope is not touched.
 */
export async function remove(name: string, options: InstallLocation): Promise<void> {
  const dirs = scopeDirs(options);
  const { scope } = dirs;
  if (typeof name !== "string" || !MODULE_SPECIFIER.test(name))
    return fail("install_failed", scope, "The package name is not a valid module specifier.");
  await withScopeLock(
    dirs,
    async () => {
      const manifest = await readManifest(dirs);
      if (!manifest?.packages.some((record) => record.name === name)) {
        return fail("package_missing", scope, `Package ${name.slice(0, 64)} is not listed in the ${scope} manifest.`, name);
      }
      const { root } = splitSpecifier(name);
      const siblings = manifest.packages.some((record) => record.name !== name && splitSpecifier(record.name).root === root);
      if (!siblings && (await readManaged(dirs)).dependencies?.[root] !== undefined) {
        await bunStep(options, ["remove", ...BUN_FLAGS, root], dirs.packagesDir, scope, "bun remove");
      }
      const slots = Object.fromEntries(Object.entries(manifest.slots ?? {}).filter(([, owner]) => owner !== name));
      const { slots: _drop, ...rest } = manifest;
      await writeManifest(
        dirs,
        {
          ...rest,
          packages: manifest.packages.filter((record) => record.name !== name),
          ...(Object.keys(slots).length > 0 ? { slots } : {}),
        },
        { change: { op: "remove", packages: [{ name }] }, onWarning: options.onWarning },
      );
    },
    options.lockWaitMs !== undefined ? { lockWaitMs: options.lockWaitMs } : {},
  );
}
