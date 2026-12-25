import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { ignore } from "@arnilo/prism/util";
import { assertAbsoluteExecutable } from "./docker-cli.js";
import { type CreateNativeSandboxOptions, NativeSandboxSession, resolveNativeSandboxLimits, validateEnv } from "./native-sandbox.js";
import type { DisposableSandbox } from "./sandbox.js";

export interface LocalSandboxConfig {
  readonly engine?: "auto" | "bubblewrap" | "seatbelt" | "landlock";
  readonly executable?: string;
  readonly network?: "none" | "host";
  readonly readPaths?: readonly string[];
  readonly writePaths?: readonly string[];
}

export interface CreateLocalSandboxOptions extends LocalSandboxConfig, Omit<CreateNativeSandboxOptions, "unshare"> {
  readonly roots?: readonly string[];
  readonly skillRoots?: readonly string[] | (() => readonly string[]);
}

export interface LocalSandboxProfile {
  readonly roots: readonly string[];
  readonly readPaths: readonly string[];
  readonly writePaths: readonly string[];
  readonly network: "none" | "host";
  readonly cwd: string;
  readonly tmp: string;
}

export function buildBubblewrapArgs(p: LocalSandboxProfile, command: readonly string[]): string[] {
  const bind = (flag: string, paths: readonly string[]) => paths.flatMap((path) => [flag, path, path]);
  return [
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    ...(p.network === "host" ? ["--share-net"] : []),
    "--ro-bind",
    "/usr",
    "/usr",
    ...bind("--ro-bind-try", ["/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt"]),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    ...bind("--bind", [...p.roots, ...p.writePaths]),
    ...bind("--ro-bind", p.readPaths),
    "--remount-ro",
    "/",
    "--chdir",
    p.cwd,
    "--",
    ...command,
  ];
}

export function buildSeatbeltProfile(p: LocalSandboxProfile): { profile: string; params: Record<string, string> } {
  const params: Record<string, string> = {};
  let index = 0;
  function grant(path: string) {
    const key = `PATH_${index++}`;
    params[key] = path;
    return `(subpath (param "${key}"))`;
  }
  const read = ["/usr", "/bin", "/sbin", "/System", "/Library", "/private/etc", "/dev", ...p.readPaths].map(grant);
  const write = [...p.roots, ...p.writePaths, p.tmp].map(grant);
  const profile = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec process-fork)",
    `(allow file-read* ${[...read, ...write].join(" ")})`,
    `(allow file-write* ${write.join(" ")})`,
    ...(p.network === "host" ? ["(allow network*)"] : []),
  ].join("\n");
  return { profile, params };
}

export function buildSeatbeltArgs(p: LocalSandboxProfile, command: readonly string[]): string[] {
  const { profile, params } = buildSeatbeltProfile(p);
  return [...Object.entries(params).flatMap(([key, value]) => ["-D", `${key}=${value}`]), "-p", profile, ...command];
}

export function buildLandlockArgs(
  p: LocalSandboxProfile,
  command: readonly string[],
  env: readonly string[] = ["PATH", "HOME", "TMPDIR"],
): string[] {
  const grant = (flag: string, paths: readonly string[]) =>
    paths.flatMap((path) => {
      if (path.includes(",")) throw new Error("Landlock paths cannot contain commas");
      return [flag, path];
    });
  return [
    ...grant("--rox", ["/usr", "/bin", "/lib", "/lib64"]),
    ...grant("--ro", ["/etc", ...p.readPaths]),
    ...grant("--rw", [...p.roots, p.tmp, ...p.writePaths]),
    ...env.flatMap((name) => ["--env", name]),
    ...(p.network === "host" ? ["--unrestricted-network"] : []),
    "--",
    ...command,
  ];
}

export class LocalPathError extends Error {}

async function checkedPaths(field: string, paths: readonly string[], home: string, landlock: boolean) {
  return Promise.all(
    paths.map(async (path, index) => {
      const label = `local.${field}[${index}]`;
      if ((field === "readPaths" || field === "writePaths") && index >= 64) throw new LocalPathError(`${label} exceeds the 64 path limit`);
      if (typeof path !== "string" || !isAbsolute(path) || path.split("/").includes(".."))
        throw new LocalPathError(`${label} must be absolute without ..`);
      const resolved = await realpath(path).catch(() => {
        throw new LocalPathError(`${label} must exist`);
      });
      if (resolved === "/" || resolved === home || home.startsWith(`${resolved}/`))
        throw new LocalPathError(`${label} cannot expose / or the home directory`);
      if (landlock && resolved.includes(",")) throw new LocalPathError(`${label} cannot contain a comma for Landlock`);
      return resolved;
    }),
  );
}

async function bubblewrapPath() {
  for (const dir of (process.env.PATH ?? "/usr/bin:/bin").split(":").filter(isAbsolute)) {
    try {
      return await assertAbsoluteExecutable(join(dir, "bwrap"), "bwrap");
    } catch (error) {
      ignore("keep searching absolute PATH entries for bwrap")(error);
    }
  }
  throw new Error("bwrap not found on PATH");
}

export async function createLocalSandbox(options: CreateLocalSandboxOptions): Promise<DisposableSandbox> {
  const engine =
    !options.engine || options.engine === "auto" ? (process.platform === "darwin" ? "seatbelt" : "bubblewrap") : options.engine;
  const home = await realpath(homedir()).catch(() => homedir());
  const paths = (field: string, values: readonly string[] = []) => checkedPaths(field, values, home, engine === "landlock");
  const reads = await paths("readPaths", options.readPaths);
  const writePaths = await paths("writePaths", options.writePaths);
  const roots = await paths("roots", [options.root, ...(options.roots ?? [])]);
  // The kernel exposes registered skills only after package setup. Snapshot them once before the first spawn.
  const skills = options.skillRoots;
  let skillPaths: Promise<string[]> | undefined;
  const root = roots[0]!;
  if (process.platform !== (engine === "seatbelt" ? "darwin" : "linux")) throw new Error(`${engine} is unsupported on ${process.platform}`);
  if (engine === "landlock" && !options.executable) throw new Error("local.executable is required for landlock");
  const executable = await realpath(
    await assertAbsoluteExecutable(
      options.executable ?? (engine === "seatbelt" ? "/usr/bin/sandbox-exec" : await bubblewrapPath()),
      engine,
    ),
  );
  if ([...roots, ...writePaths].some((path) => executable === path || executable.startsWith(`${path}/`)))
    throw new Error("local engine must be outside writable paths");
  const info = await stat(executable);
  if (!info.isFile() || (info.mode & 0o6000) !== 0) throw new Error("local engine must be a regular executable without setuid/setgid");
  const probe = {
    bubblewrap: ["--die-with-parent", "--unshare-all", "--ro-bind", "/", "/", "true"],
    seatbelt: ["-p", "(version 1)(allow default)", "/usr/bin/true"],
    landlock: ["--rox", "/usr", "--", "/usr/bin/true"],
  }[engine];
  const { stderr } = await promisify(execFile)(executable, probe, {
    env: { PATH: "/usr/bin:/bin" },
    timeout: 5000,
    killSignal: "SIGKILL",
    maxBuffer: 16384,
  });
  if (engine === "landlock" && stderr.trim()) throw new Error(`Landlock preflight: ${stderr.trim()}`);
  const network = options.network ?? "none";
  const isolated = network === "none";
  // Background children hold their slots until exit. Reserve capacity beyond the default four.
  const limits = resolveNativeSandboxLimits({ maxConcurrentExecs: 8, ...options.limits });
  const build = { bubblewrap: buildBubblewrapArgs, seatbelt: buildSeatbeltArgs, landlock: buildLandlockArgs }[engine];
  return new NativeSandboxSession({
    root,
    limits,
    shell: options.shell ?? "/bin/sh",
    env: validateEnv(options.env, limits),
    secrets: options.secrets ?? [],
    backend: {
      image: `local:${engine}`,
      capabilities: Object.freeze({
        workspaceCoherent: true,
        filesystemIsolated: true,
        networkIsolated: isolated,
        egressRestricted: isolated,
        processIsolated: engine === "bubblewrap",
        privilegeIsolated: false,
      }),
      async prepare(cwd, argv, env) {
        skillPaths ??= paths("skillRoots", typeof skills === "function" ? skills() : skills);
        const readPaths = [...reads, ...(await skillPaths)];
        // A previous command may have replaced a nested grant with a symlink.
        for (const path of [...roots, ...readPaths, ...writePaths]) {
          if ((await realpath(path)) !== path) throw new Error(`local sandbox path changed: ${path}`);
        }
        const tmp = engine === "bubblewrap" ? "/tmp" : await mkdtemp(join(await realpath(tmpdir()), "prism-local-"));
        const cleanup = engine === "bubblewrap" ? undefined : () => rm(tmp, { recursive: true, force: true });
        try {
          env.HOME = root;
          env.TMPDIR = tmp;
          const args = build({ cwd, tmp, roots, readPaths, writePaths, network }, argv, Object.keys(env));
          return { file: executable, args, cwd, env, ...(cleanup ? { cleanup } : {}) };
        } catch (error) {
          await cleanup?.();
          throw error;
        }
      },
    },
  });
}
