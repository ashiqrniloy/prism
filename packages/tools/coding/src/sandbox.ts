/**
 * Config-selected sandbox backend for the shell and file operations.
 *
 * `local` wraps shell commands while file tools stay on the shared host tree.
 * `none` (default) runs locally. `native` builds the in-repo `unshare` backend. `e2b` builds through
 * `createE2BSandbox` with the API key the package resolved from `e2b.apiKey` (plan 242 Task 5); it
 * imports the optional `e2b` peer dynamically. Docker imports the root into a disposable workspace.
 * Any backend that cannot be built yields a warning and no `shell` registration —
 * invalid local path grants fail configuration before the engine starts.
 */

import { createWriteStream } from "node:fs";
import { link, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { resolveContainedPath, type ToolDefinition } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { createCodingTools, createReadOnlyTools } from "./agent/index.js";
import type { ProcessSandboxBackend } from "./agent/process/types.js";
import type { RepositoryLimitOptions, RepositoryPathSkip } from "./agent/repository/types.js";
import { type BashOperations, findOnPath, type ShellConfig } from "./agent/shell.js";
import type { ShellSpillDir } from "./agent/shell-spill.js";
import type { ToolsCodingConfig } from "./config.js";
import { toolRoots } from "./paths.js";
import type { DockerRunner } from "./security/docker-cli.js";
import { createDockerSandbox, validateImage, validateUser } from "./security/docker-sandbox.js";
import { type CreateE2BSandboxOptions, createE2BSandbox } from "./security/e2b-sandbox.js";
import { createLocalSandbox, LocalPathError, type LocalSandboxConfig } from "./security/local-sandbox.js";
import { createNativeSandbox } from "./security/native-sandbox.js";
import type { DisposableSandbox, SandboxCapabilities } from "./security/sandbox.js";
import {
  createSandboxCodingComposition,
  createSandboxReadOnlyComposition,
  type SandboxCodingToolsOptions,
} from "./security/sandbox-coding-operations.js";

export type CodingSandboxKind = "none" | "local" | "native" | "docker" | "e2b";

export interface SelectCodingSandboxOptions {
  readonly root: string;
  readonly docker?: ToolsCodingConfig["docker"];
  /** Test seam for the CLI only. Never read from JSON. */
  readonly dockerRunner?: DockerRunner;
  readonly local?: LocalSandboxConfig;
  readonly roots?: readonly string[];
  readonly skillRoots?: () => readonly string[];
  readonly repository?: RepositoryLimitOptions & { readonly skipPath?: RepositoryPathSkip };
  readonly readOnly: boolean;
  /**
   * The host's resolved shell. `native` shares the host filesystem, so its commands run in it;
   * container backends (`docker`, `e2b`) run `/bin/sh` in the image, whose shells are not the host's.
   */
  readonly shell?: ShellConfig;
  /**
   * What `e2b` is built with: the resolved API key (never a ref), an optional template, or a host's
   * own client. Without an `apiKey` or `client` the backend fails closed naming `e2b.apiKey`.
   */
  readonly e2b?: Pick<CreateE2BSandboxOptions, "apiKey" | "template" | "client">;
  /**
   * The host's resource limits for the built backend (plan 242 Task 7). `maxCommands` counts every
   * file-tool and `shell` exec over the adapter's lifetime; unset means no cap
   * ({@link PACKAGE_SANDBOX_MAX_COMMANDS}). Hand-built adapters keep the library default of 100.
   */
  readonly limits?: { readonly maxCommands?: number };
  /**
   * Where the backend's `shell` spills full output on the host (plan 258 Task 2): the package's
   * per-session store, so the files are deleted with the session. Default: `os.tmpdir()`.
   */
  readonly spillDir?: ShellSpillDir;
  /**
   * Options for the backend's file tools (plan 258 Task 4): the package's event listener and the
   * read-before-write guard. Operations stay the backend's.
   */
  readonly fileTools?: Pick<
    SandboxCodingToolsOptions,
    "read" | "write" | "edit" | "applyPatch" | "notebookEdit" | "repoMap" | "delete" | "move"
  >;
}

/**
 * The exec cap of a package-built sandbox when the host sets none: no cap (owner call, plan 242 Task 7).
 * The adapters take a positive safe integer, so "no cap" is the largest one.
 */
export const PACKAGE_SANDBOX_MAX_COMMANDS = Number.MAX_SAFE_INTEGER;

export interface SelectedCodingSandbox {
  /** Validated backend capabilities when the sandbox was wired. */
  readonly capabilities?: Readonly<SandboxCapabilities>;
  /** Sandbox-backed tools, or absent when the backend could not be built. */
  readonly tools?: readonly ToolDefinition[];
  /** Local shares the host tool set, including per-session spill and process handling. */
  readonly shellOperations?: BashOperations;
  /** The cwd the tools operate in (`/workspace` for container backends, the host root for native). */
  readonly toolRoot: string;
  /**
   * The same adapter when it can start a long-running process (plan 189 Task 9). Absent means
   * `background` stays out of the `shell` schema and `shell_output` is not registered — the
   * native backend implements one-shot exec only.
   */
  readonly processes?: ProcessSandboxBackend;
  readonly warnings: readonly string[];
  /**
   * How the hard-deny hook checks paths: `"sandbox"` (lexically, against `toolRoot`) for a container
   * backend whose root exists only inside it, `"host"` (realpath) for `native` and when no backend
   * was built.
   */
  readonly containment: "host" | "sandbox";
  /** Closes the built adapter; the package calls it on agent dispose. Absent when nothing was built. */
  readonly close?: () => Promise<void>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function checkExportDir(dir: string | undefined, roots: readonly string[]): Promise<string> {
  if (!dir || !isAbsolute(dir)) throw new Error("docker.exportDir must be absolute for export");
  const path = resolve(dir);
  for (const links of ["lexical", "follow"] as const) {
    const result = await resolveContainedPath(path, { roots, links });
    if (result.ok || result.reason !== "outside_roots") throw new Error("docker.exportDir must be outside all workspace roots");
  }
  await mkdir(path, { recursive: true, mode: 0o700 });
  return realpath(path);
}

async function exportWorkspace(adapter: DisposableSandbox, dir: string, roots: readonly string[]) {
  let staging: string;
  try {
    if ((await checkExportDir(dir, roots)) !== dir) throw new Error("docker.exportDir changed during the session");
    staging = await mkdtemp(join(dir, ".prism-export-"));
  } catch (error) {
    await adapter.close().catch(ignore("preserve the export directory error"));
    throw error;
  }
  const tar = `${adapter.id}.tar`;
  const json = `${adapter.id}.json`;
  try {
    const metadata = await adapter.close({
      export: (stream) => pipeline(stream, createWriteStream(join(staging, tar), { flags: "wx", mode: 0o600 })),
    });
    // Publish only after both passes agree. Links refuse to replace existing artifacts.
    if (!metadata) throw new Error("Docker workspace was unavailable for export");
    await writeFile(join(staging, json), JSON.stringify(metadata), { flag: "wx", mode: 0o600 });
    await link(join(staging, tar), join(dir, tar));
    try {
      await link(join(staging, json), join(dir, json));
    } catch (error) {
      await rm(join(dir, tar), { force: true });
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function buildAdapter(
  kind: Exclude<CodingSandboxKind, "none" | "local">,
  options: SelectCodingSandboxOptions,
  shell: string | undefined,
  maxCommands: number,
  user: string | undefined,
): Promise<DisposableSandbox> {
  const { root, e2b, docker } = options;
  const limits = { maxCommands };
  if (kind === "native") return createNativeSandbox({ root: resolve(root), limits, ...(shell !== undefined ? { shell } : {}) });
  if (kind === "e2b") {
    if (e2b?.apiKey === undefined && e2b?.client === undefined) throw new Error("e2b.apiKey is not set (an env: or keyring: ref)");
    return createE2BSandbox({
      limits,
      ...(e2b.apiKey !== undefined ? { apiKey: e2b.apiKey } : {}),
      ...(e2b.client !== undefined ? { client: e2b.client } : {}),
      ...(e2b.template !== undefined ? { template: e2b.template } : {}),
    });
  }
  if (!docker || !user) throw new Error("docker.image is required");
  const name = docker.executable ?? "docker";
  const executable = isAbsolute(name) ? name : basename(name) === name ? findOnPath(name) : undefined;
  if (!executable) throw new Error("docker.executable must be an absolute path or a binary on PATH");
  return createDockerSandbox({
    docker: executable,
    image: docker.image,
    sourceRoot: resolve(root),
    user,
    network: { mode: "none" },
    limits,
    ...(options.dockerRunner ? { runner: options.dockerRunner } : {}),
  });
}

/** Build the selected backend. Invalid local path grants fail configuration. Unavailable engines withhold shell. */
export async function selectCodingSandbox(
  kind: Exclude<CodingSandboxKind, "none">,
  options: SelectCodingSandboxOptions,
): Promise<SelectedCodingSandbox> {
  return selectPackageSandbox(kind, options);
}

export async function selectPackageSandbox(
  kind: Exclude<CodingSandboxKind, "none">,
  options: SelectCodingSandboxOptions,
  onContainer?: (adapter: DisposableSandbox) => void,
): Promise<SelectedCodingSandbox> {
  const nativeShell =
    (kind === "native" || kind === "local") && options.shell !== undefined && isAbsolute(options.shell.shell) ? options.shell : undefined;
  const shellFamily = nativeShell?.family ?? "sh";
  const docker = kind === "docker" ? options.docker : undefined;
  const roots = toolRoots(options.root, options.roots);
  let user: string | undefined;
  let exportDir: string | undefined;
  if (docker) {
    validateImage(docker.image);
    user = validateUser(docker.user ?? `${process.getuid?.()}:${process.getgid?.()}`);
    if (docker.onClose === "export") exportDir = await checkExportDir(docker.exportDir, roots);
  }
  let adapter: DisposableSandbox;
  try {
    const maxCommands = options.limits?.maxCommands ?? PACKAGE_SANDBOX_MAX_COMMANDS;
    if (kind === "local") {
      const toolRoot = resolve(options.root);
      const local = await createLocalSandbox({
        ...options.local,
        root: toolRoot,
        roots: options.roots?.map((path) => resolve(path)) ?? [],
        skillRoots: options.skillRoots ?? [],
        limits: { maxCommands },
        ...(nativeShell ? { shell: nativeShell.shell } : {}),
      });
      const shellOperations: BashOperations = {
        exec(command, cwd, { timeout, onData, signal }) {
          return local.exec({ command, cwd, onData, signal, ...(timeout !== undefined ? { timeout: timeout * 1000 } : {}) });
        },
      };
      return {
        toolRoot,
        containment: "host",
        capabilities: local.capabilities!,
        processes: local,
        shellOperations,
        warnings: [],
        close: async () => {
          await local.close();
        },
        get tools() {
          const tools = options.readOnly ? createReadOnlyTools : createCodingTools;
          return tools(toolRoot, {
            ...options.fileTools,
            roots: options.roots ?? [],
            readRoots: options.skillRoots ?? (() => []),
            repository: options.repository,
            shell: {
              operations: shellOperations,
              shellFamily,
              envAllowlist: [],
              ...(options.spillDir ? { spillDir: options.spillDir } : {}),
            },
          });
        },
      };
    }
    adapter = await buildAdapter(kind, options, nativeShell?.shell, maxCommands, user);
  } catch (error) {
    if (error instanceof LocalPathError) throw error;
    return {
      toolRoot: resolve(options.root),
      containment: "host",
      warnings: [`sandbox "${kind}" unavailable: ${message(error)}; shell is not registered`],
    };
  }
  let exporting: Promise<void> | undefined;
  const close = async () => {
    if (exportDir) return (exporting ??= exportWorkspace(adapter, exportDir, roots));
    await adapter.close();
  };
  // Native's sandbox root IS the host workspace; container backends observe `/workspace`.
  const workspaceRoot = kind === "native" ? resolve(options.root) : undefined;
  try {
    const composition = options.readOnly
      ? createSandboxReadOnlyComposition(options.root, {
          workspaceMode: "sandbox",
          sandbox: adapter,
          ...(workspaceRoot ? { workspaceRoot } : {}),
          repository: options.repository,
          ...(options.fileTools?.read !== undefined ? { read: options.fileTools.read } : {}),
          ...(options.fileTools?.repoMap !== undefined ? { repoMap: options.fileTools.repoMap } : {}),
        })
      : createSandboxCodingComposition(options.root, {
          workspaceMode: "sandbox",
          sandbox: adapter,
          ...(workspaceRoot ? { workspaceRoot } : {}),
          repository: options.repository,
          shell: { shellFamily, ...(options.spillDir !== undefined ? { spillDir: options.spillDir } : {}) },
          ...(options.fileTools ?? {}),
        });
    const processes =
      typeof (adapter as ProcessSandboxBackend).startProcess === "function" ? (adapter as ProcessSandboxBackend) : undefined;
    if (!workspaceRoot) onContainer?.(adapter);
    return {
      tools: composition.tools,
      capabilities: composition.composition.capabilities,
      toolRoot: workspaceRoot ?? "/workspace",
      containment: workspaceRoot === undefined ? "sandbox" : "host",
      close,
      ...(processes !== undefined ? { processes } : {}),
      warnings: [
        ...composition.composition.warnings,
        ...(docker && !exportDir ? ['docker workspace changes are discarded at close; set docker.onClose: "export" to keep them'] : []),
      ],
    };
  } catch (error) {
    await adapter.close().catch(ignore("close failure must not mask the composition error being reported"));
    return {
      toolRoot: resolve(options.root),
      containment: "host",
      warnings: [`sandbox "${kind}" could not be wired: ${message(error)}; shell is not registered`],
    };
  }
}
