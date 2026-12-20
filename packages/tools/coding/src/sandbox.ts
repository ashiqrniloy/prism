/**
 * Config-selected sandbox backend for the shell and file operations.
 *
 * `none` (default) runs locally. `native` builds the in-repo `unshare` backend. `e2b` builds through
 * `createE2BSandbox` with the API key the package resolved from `e2b.apiKey` (plan 242 Task 5); it
 * imports the optional `e2b` peer dynamically. `docker`
 * needs a host-provided digest-pinned image and runner, which a JSON config cannot carry, so it
 * fails closed. Any backend that cannot be built yields a warning and no `shell` registration —
 * never a throw and never a silent unsandboxed shell.
 */
import { isAbsolute, resolve } from "node:path";
import type { ToolDefinition } from "@arnilo/prism";
import type { ProcessSandboxBackend } from "./agent/process/types.js";
import type { RepositoryLimitOptions, RepositoryPathSkip } from "./agent/repository/types.js";
import type { ShellConfig } from "./agent/shell.js";
import type { ShellSpillDir } from "./agent/shell-spill.js";
import { type CreateE2BSandboxOptions, createE2BSandbox } from "./security/e2b-sandbox.js";
import { createNativeSandbox } from "./security/native-sandbox.js";
import type { SandboxAdapter, SandboxCapabilities } from "./security/sandbox.js";
import {
  createSandboxCodingComposition,
  createSandboxReadOnlyComposition,
  type SandboxCodingToolsOptions,
} from "./security/sandbox-coding-operations.js";

export type CodingSandboxKind = "none" | "native" | "docker" | "e2b";

export interface SelectCodingSandboxOptions {
  readonly root: string;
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
  readonly fileTools?: Pick<SandboxCodingToolsOptions, "read" | "write" | "edit" | "delete" | "move">;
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

async function buildAdapter(
  kind: Exclude<CodingSandboxKind, "none">,
  root: string,
  shell: string | undefined,
  e2b: SelectCodingSandboxOptions["e2b"],
  maxCommands: number,
): Promise<SandboxAdapter> {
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
  throw new Error('sandbox "docker" needs a host-provided digest-pinned image and docker runner');
}

/** The adapter's `close`, when it has one, as a callback that resolves to nothing. */
function closer(adapter: SandboxAdapter): (() => Promise<void>) | undefined {
  const close = (adapter as { close?: () => Promise<unknown> }).close;
  if (typeof close !== "function") return undefined;
  return async () => {
    await close.call(adapter);
  };
}

/** Build the selected backend. Never throws: a failure becomes a warning and no tools. */
export async function selectCodingSandbox(
  kind: Exclude<CodingSandboxKind, "none">,
  options: SelectCodingSandboxOptions,
): Promise<SelectedCodingSandbox> {
  const nativeShell = kind === "native" && options.shell !== undefined && isAbsolute(options.shell.shell) ? options.shell : undefined;
  const shellFamily = nativeShell?.family ?? "sh";
  let adapter: SandboxAdapter;
  try {
    const maxCommands = options.limits?.maxCommands ?? PACKAGE_SANDBOX_MAX_COMMANDS;
    adapter = await buildAdapter(kind, options.root, nativeShell?.shell, options.e2b, maxCommands);
  } catch (error) {
    return {
      toolRoot: resolve(options.root),
      containment: "host",
      warnings: [`sandbox "${kind}" unavailable: ${message(error)}; shell is not registered`],
    };
  }
  const close = closer(adapter);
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
    return {
      tools: composition.tools,
      capabilities: composition.composition.capabilities,
      toolRoot: workspaceRoot ?? "/workspace",
      containment: workspaceRoot === undefined ? "sandbox" : "host",
      ...(close !== undefined ? { close } : {}),
      ...(processes !== undefined ? { processes } : {}),
      warnings: [...composition.composition.warnings],
    };
  } catch (error) {
    await close?.().catch(() => undefined);
    return {
      toolRoot: resolve(options.root),
      containment: "host",
      warnings: [`sandbox "${kind}" could not be wired: ${message(error)}; shell is not registered`],
    };
  }
}
