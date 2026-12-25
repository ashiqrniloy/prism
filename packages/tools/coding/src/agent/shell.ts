/**
 * Shell tool: execute a command in the host shell.
 *
 * Behavioral port of pi's core/tools/bash for @arnilo/prism-tools/coding, adapted to
 * Prism's `ToolDefinition` contract. Drops pi's TUI (live `onUpdate` streaming,
 * `renderCall`/`renderResult`) and process-shutdown child tracking; re-ports spawn/
 * kill/waitForChildProcess directly over stdlib so the package stays self-contained.
 *
 * Deviations from pi (documented):
 *  - Tool named `"shell"` (pi: `"bash"`).
 *  - `timeout` param is in **seconds** (matches pi).
 *  - Shell resolution (`getShellConfig`, once at setup): `options.shellPath` → `/bin/bash` → `bash`
 *    on `PATH` → `$SHELL` only when it is a POSIX-family shell (bash, zsh, sh, dash, ksh) → `sh`
 *    (pi forces `/bin/bash`). Rationale: the model writes bash; a fish or nushell login shell is
 *    the person's preference, not the model's dialect.
 *  - Non-zero exit is **not** a tool error: returned as a normal `ToolResult` with `exitCode` in
 *    `metadata` and a status footer in `content` (pi throws). timeout/abort and a command killed by a
 *    signal (`[Command killed by SIGSEGV]`, `metadata.signal`) *are* error results (the command did not complete). Rationale: `ToolResult.error` should mean the tool call failed,
 *    not that the command returned non-zero.
 *  - Drops detached-child PID tracking (`killTrackedDetachedChildren`): the tool kills the tree on
 *    timeout/abort, and after a local command's shell exits it stops whatever the command left in its
 *    process group (`SIGTERM`, `SIGKILL` after 2 s) and says how many (plan 258 Task 4).
 *    Drops the stdin command transport
 *    (argv `-c` only). Default spawn env is the allow-list from `env.ts` (PATH,
 *    locale, HOME, TERM) — never the full `process.env` (P1 hardening).
 */

import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { access as fsAccess, readdir, readFile } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join } from "node:path";
import type { JsonObject, ToolDefinition, ToolResult } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { CODING_UNSUPPORTED_EFFECT } from "./effects.js";
import { buildChildEnv, DEFAULT_CHILD_ENV_INHERIT } from "./env.js";
import type { ExecutionPolicy } from "./execution-policy.js";
import { enforceExecutionPolicy } from "./execution-policy.js";
import {
  type CodingArgCeilings,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  DEFAULT_MAX_TOTAL_OUTPUT_BYTES,
  DEFAULT_SHELL_TIMEOUT_SECONDS,
  resolveCodingArgCeilings,
  validateCodingLimit,
} from "./limits.js";
import { OutputAccumulator, type OutputSnapshot } from "./output-accumulator.js";
import type { BackgroundProcesses } from "./shell-background.js";
import type { ShellSpillDir } from "./shell-spill.js";
import { formatSize, type TruncationResult } from "./truncate.js";

const EXIT_STDIO_GRACE_MS = 100;

export interface ShellConfig {
  shell: string;
  args: string[];
  /** The shell's basename (`bash`, `sh`, …), named in the tool description. */
  family?: string;
}

export interface BashSpawnContext {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

export interface BashExecOptions {
  onData: (data: Buffer) => void;
  signal?: AbortSignal;
  timeout?: number;
  env?: NodeJS.ProcessEnv;
}

/** Result of one `BashOperations.exec`: the exit code, or `null` plus the signal that ended the command. */
export interface BashExecResult {
  readonly exitCode: number | null;
  /** Set when a signal ended the command (local and `native` backends; container backends report `128 + n` exit codes). */
  readonly signal?: NodeJS.Signals;
  /**
   * Processes the command left running in its process group that the backend stopped after the
   * shell exited (local backend only; plan 258 Task 4). `shell({ background: true })` keeps one running.
   */
  readonly stoppedProcesses?: number;
}

export interface BashOperations {
  /** Execute a command and stream combined output. Resolves to the exit code (null if killed, with `signal` when known). */
  exec: (command: string, cwd: string, options: BashExecOptions) => Promise<BashExecResult>;
}

export interface ShellToolOptions {
  /** Structured pre-execution policy checked before spawn. */
  executionPolicy?: ExecutionPolicy;
  /** Custom operations backend (default: local shell). Override to delegate to remote shells. */
  operations?: BashOperations;
  /** Command prefix prepended to every command (e.g. shell setup commands). */
  commandPrefix?: string;
  /** Explicit shell binary path; overrides the default resolution. Ignored when `shell` is set. */
  shellPath?: string;
  /** An already-resolved shell (from {@link getShellConfig}); the local backend spawns it. */
  shell?: ShellConfig;
  /**
   * The shell family the description names ("POSIX shell (bash)"). Defaults to the resolved local
   * shell, or `sh` when a custom `operations` backend runs the command.
   */
  shellFamily?: string;
  /** Hook to adjust command, cwd, or env before execution. */
  spawnHook?: BashSpawnHook;
  /** Restrict the process environment cloned for the spawn hook / child process to these
   *  names (e.g. scrub secrets). Unset uses the default allow-list (PATH, locale, HOME,
   *  TERM) — never the full `process.env`. */
  envAllowlist?: readonly string[];
  /** Max lines kept in the tail snapshot (default 2000). */
  maxLines?: number;
  /** Max bytes kept in the tail snapshot (default 50KB). */
  maxBytes?: number;
  /** Default wall timeout in seconds (default 600). */
  timeout?: number;
  /** Ceiling on the model's `timeout` (`shellTimeoutSeconds`, default 3,600; plan 239 Task 5). */
  ceilings?: CodingArgCeilings;
  /** Maximum combined raw stdout/stderr retained or spilled (default 64 MiB). */
  maxTotalOutputBytes?: number;
  /** Temp-file prefix for spilled full output (default "prism-shell"). */
  tempFilePrefix?: string;
  /**
   * Where spilled full output goes (plan 258 Task 2): one directory per session, with a budget the
   * directory enforces after each kept spill. The package passes its per-session store. Default: a
   * new file in `os.tmpdir()` that nothing removes.
   */
  spillDir?: ShellSpillDir;
  /**
   * Background-process runtime (plan 189 Task 9). When set, `background: true` starts the command
   * through the process-session library and returns its id instead of waiting for exit.
   */
  background?: BackgroundProcesses;
}

// --- spawn internals (re-ported from pi utils/shell.js + utils/child-process.js) ---

/** Default allow-list env for the spawn hook / child process (never the full process.env). */
function pickSpawnEnv(allowlist?: readonly string[]): NodeJS.ProcessEnv {
  if (!allowlist) return buildChildEnv({ inherit: DEFAULT_CHILD_ENV_INHERIT });
  const env: NodeJS.ProcessEnv = {};
  for (const name of allowlist) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** Login shells accepted from `$SHELL`: the POSIX family. fish, nushell, csh, and the rest are skipped. */
export const POSIX_SHELL_NAMES: readonly string[] = Object.freeze(["bash", "zsh", "sh", "dash", "ksh"]);

/** What {@link getShellConfig} looks at. Defaults to the live process; tests pass their own. */
export interface ShellResolutionProbe {
  readonly env?: NodeJS.ProcessEnv;
  /** True when `path` is an existing executable file. */
  readonly isExecutable?: (path: string) => boolean;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  isExecutable: (path: string) => boolean = isExecutableFile,
): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir.length === 0 || !isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolve the shell model-written commands run in, once at setup: `customShellPath` (must be an
 * executable file, else this throws) → `/bin/bash` → `bash` on `PATH` → `$SHELL` when its basename
 * is a POSIX-family shell → `sh`. A login shell is the person's preference, not the model's
 * dialect, so fish or nushell in `$SHELL` is never used.
 */
export function getShellConfig(customShellPath?: string, probe: ShellResolutionProbe = {}): ShellConfig {
  const env = probe.env ?? process.env;
  const isExecutable = probe.isExecutable ?? isExecutableFile;
  const config = (shell: string): ShellConfig => ({ shell, args: ["-c"], family: basename(shell) });
  if (customShellPath !== undefined) {
    if (isExecutable(customShellPath)) return config(customShellPath);
    throw new Error(`shell path is not an executable file: ${customShellPath}`);
  }
  if (isExecutable("/bin/bash")) return config("/bin/bash");
  const bash = findOnPath("bash", env, isExecutable);
  if (bash !== undefined) return config(bash);
  const login = env.SHELL;
  if (login && isAbsolute(login) && POSIX_SHELL_NAMES.includes(basename(login)) && isExecutable(login)) return config(login);
  if (isExecutable("/bin/sh")) return config("/bin/sh");
  return config("sh");
}

/** Kill a process and all its descendants (cross-platform). */
export function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
    } catch {
      // ignore — best effort
    }
    return;
  }
  try {
    // child is spawned detached, so it is its own process-group leader: -pid targets the group.
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      ignore("the process already exited; nothing is left to kill")(error);
    }
  }
}

/** How long a leftover process group gets after `SIGTERM` before `SIGKILL`. */
export const LEFTOVER_GROUP_GRACE_MS = 2_000;

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    // EPERM: a member exists that this process may not signal (it changed user); still alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The members of a process group: `/proc` on Linux, `ps` elsewhere; `undefined` when neither answers. */
async function groupMembers(pgid: number): Promise<number | undefined> {
  if (process.platform === "linux") {
    try {
      let count = 0;
      for (const entry of await readdir("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "");
        // `pid (comm) state ppid pgrp …`: comm may hold spaces and parens, so split after the last `)`.
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (fields[0] !== "Z" && Number(fields[2]) === pgid) count++;
      }
      return count;
    } catch {
      return undefined;
    }
  }
  return new Promise((resolveCount) => {
    try {
      const ps = spawn("ps", ["-A", "-o", "pgid=,stat="], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      ps.stdout?.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
      });
      ps.once("error", () => resolveCount(undefined));
      ps.once("close", () => {
        const rows = out.split("\n").map((line) => line.trim().split(/\s+/));
        resolveCount(rows.filter((row) => Number(row[0]) === pgid && !(row[1] ?? "").startsWith("Z")).length);
      });
    } catch {
      resolveCount(undefined);
    }
  });
}

/**
 * Stop what a foreground command left in its process group after its shell exited: `SIGTERM`, then
 * `SIGKILL` after {@link LEFTOVER_GROUP_GRACE_MS}. Returns how many processes were stopped (at
 * least 1 when the group was alive but could not be counted). One `kill(-pgid, 0)` when none is left.
 */
export async function stopLeftoverGroup(pgid: number, graceMs = LEFTOVER_GROUP_GRACE_MS): Promise<number> {
  if (process.platform === "win32" || !groupAlive(pgid)) return 0;
  const counted = await groupMembers(pgid);
  if (counted === 0) return 0;
  try {
    process.kill(-pgid, "SIGTERM");
  } catch {
    return 0; // the group ended between the check and the signal
  }
  const deadline = Date.now() + graceMs;
  while (groupAlive(pgid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  if (groupAlive(pgid)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch (error) {
      ignore("the process group already exited before the kill")(error);
    }
  }
  return counted ?? 1;
}

/**
 * Wait for a child to terminate without hanging on inherited stdio handles held by detached descendants.
 *
 * A short-lived child can `exit` while a detached descendant keeps its stdout/stderr pipe open. After
 * `exit` we wait for the pipes to fall idle: the grace timer is re-armed on every chunk, so an actively
 * writing descendant keeps us reading, while a quiet inherited handle releases us after the grace elapses.
 */
export async function waitForChildProcess(child: ChildProcess): Promise<number | null> {
  return (await waitForChildExit(child)).exitCode;
}

/** {@link waitForChildProcess}, keeping the signal of the child's `exit` event. */
function waitForChildExit(child: ChildProcess): Promise<BashExecResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let postExitTimer: NodeJS.Timeout | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;
    const cleanup = () => {
      if (postExitTimer) {
        clearTimeout(postExitTimer);
        postExitTimer = undefined;
      }
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
      child.stdout?.removeListener("data", onData);
      child.stderr?.removeListener("data", onData);
    };
    const finalize = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(signal ? { exitCode: code, signal } : { exitCode: code });
    };
    const maybeFinalizeAfterExit = () => {
      if (!exited || settled) return;
      if (stdoutEnded && stderrEnded) finalize(exitCode, exitSignal);
    };
    const armIdleTimer = () => {
      if (postExitTimer) clearTimeout(postExitTimer);
      postExitTimer = setTimeout(() => finalize(exitCode, exitSignal), EXIT_STDIO_GRACE_MS);
    };
    const onData = () => {
      if (exited && !settled) armIdleTimer();
    };
    const onStdoutEnd = () => {
      stdoutEnded = true;
      maybeFinalizeAfterExit();
    };
    const onStderrEnd = () => {
      stderrEnded = true;
      maybeFinalizeAfterExit();
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      maybeFinalizeAfterExit();
      if (!settled) armIdleTimer();
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      finalize(code, signal);
    };
    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
  });
}

/** Default local-shell operations: spawn the command in a shell, stream combined stdout+stderr. */
export function createLocalBashOperations(options?: { shellPath?: string; shell?: ShellConfig }): BashOperations {
  // Resolved once here, not per command.
  const shellConfig = options?.shell ?? getShellConfig(options?.shellPath);
  return {
    exec: async (command, cwd, { onData, signal, timeout, env }) => {
      // The tool already bounded a model's timeout by `ceilings.shellTimeoutSeconds`; a host caller's value is its own cap.
      const timeoutSeconds = validateCodingLimit("timeout", timeout ?? DEFAULT_SHELL_TIMEOUT_SECONDS);
      try {
        await fsAccess(cwd, constants.F_OK);
      } catch {
        throw new Error(`Working directory does not exist: ${cwd}\nCannot execute shell commands.`);
      }
      if (signal?.aborted) {
        throw new Error("aborted");
      }
      const child = spawn(shellConfig.shell, [...shellConfig.args, command], {
        cwd,
        detached: process.platform !== "win32",
        env: env ?? buildChildEnv({ inherit: DEFAULT_CHILD_ENV_INHERIT }), // allow-list; never pass process.env through
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let timedOut = false;
      let timeoutHandle: NodeJS.Timeout | undefined;
      const onAbort = () => {
        if (child.pid) killProcessTree(child.pid);
      };
      try {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          if (child.pid) killProcessTree(child.pid);
        }, timeoutSeconds * 1000);
        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
        const result = await waitForChildExit(child);
        if (signal?.aborted) throw new Error("aborted");
        if (timedOut) throw new Error(`timeout:${timeoutSeconds}`);
        // The shell exited; anything still in its process group was started in the background by
        // the command and would outlive the call untracked (plan 258 Task 4).
        const stopped = child.pid !== undefined ? await stopLeftoverGroup(child.pid) : 0;
        return stopped > 0 ? { ...result, stoppedProcesses: stopped } : result;
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (signal) signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

// --- result formatting (adapted from pi, minus TUI) ---

function formatOutput(
  snapshot: OutputSnapshot,
  lastLineBytes: number,
  emptyText = "(no output)",
): { text: string; truncation: TruncationResult; fullOutputPath?: string } {
  const truncation = snapshot.truncation;
  let text = snapshot.content || emptyText;
  if (truncation.truncated) {
    const startLine = truncation.totalLines - truncation.outputLines + 1;
    const endLine = truncation.totalLines;
    if (truncation.lastLinePartial) {
      const lastLineSize = formatSize(lastLineBytes);
      text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${lastLineSize}).${snapshot.fullOutputPath ? ` Full output: ${snapshot.fullOutputPath}` : ""}]`;
    } else if (truncation.truncatedBy === "lines") {
      text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}.${snapshot.fullOutputPath ? ` Full output: ${snapshot.fullOutputPath}` : ""}]`;
    } else {
      text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(truncation.maxBytes)} limit).${snapshot.fullOutputPath ? ` Full output: ${snapshot.fullOutputPath}` : ""}]`;
    }
  }
  return { text, truncation, fullOutputPath: snapshot.fullOutputPath };
}

function leftoverStatus(count: number, backgroundAvailable: boolean): string {
  const stopped = `${count} background process${count === 1 ? "" : "es"} stopped`;
  return backgroundAvailable ? `[${stopped}; run the command with background: true to keep a process running]` : `[${stopped}]`;
}

function appendStatus(text: string, status: string): string {
  return text ? `${text}\n\n${status}` : status;
}

// --- tool factory ---

export function createShellTool(cwd: string, options?: ShellToolOptions): ToolDefinition {
  let ops = options?.operations;
  let family = options?.shellFamily;
  if (ops === undefined) {
    const shell = options?.shell ?? getShellConfig(options?.shellPath);
    ops = createLocalBashOperations({ shell });
    family ??= shell.family ?? basename(shell.shell);
  }
  family ??= "sh";
  const commandPrefix = options?.commandPrefix;
  const spawnHook = options?.spawnHook;
  const maxLines = validateCodingLimit("maxLines", options?.maxLines ?? DEFAULT_MAX_LINES);
  const maxBytes = validateCodingLimit("maxBytes", options?.maxBytes ?? DEFAULT_MAX_BYTES);
  const ceilings = resolveCodingArgCeilings(options?.ceilings);
  const defaultTimeout = validateCodingLimit("timeout", options?.timeout ?? DEFAULT_SHELL_TIMEOUT_SECONDS);
  const maxTotalOutputBytes = validateCodingLimit("maxTotalOutputBytes", options?.maxTotalOutputBytes ?? DEFAULT_MAX_TOTAL_OUTPUT_BYTES);
  if (maxTotalOutputBytes < maxBytes) throw new Error("maxTotalOutputBytes must be at least maxBytes");
  const tempFilePrefix = options?.tempFilePrefix ?? "prism-shell";
  const background = options?.background;
  const spillDir = options?.spillDir;

  return {
    name: "shell",
    kind: "execute",
    effect: CODING_UNSUPPORTED_EFFECT,
    effects: ["execute"],
    exclusive: true,
    description: `Execute a command in a POSIX shell (${family}) in the current working directory. Returns combined stdout and stderr. Prefer grep, glob, read, write, or edit for those jobs; use shell for everything else (git, rm, mv, directory listings). Output is truncated to the last ${maxLines} lines or ${maxBytes / 1024}KB and capped at ${formatSize(maxTotalOutputBytes)} total. Truncated successful output is saved to a temp file. Timeout defaults to ${defaultTimeout} seconds.${background ? " With background: true the command keeps running: the call returns a process id and the first output, and shell_output reads, waits on, or kills it." : ""}`,
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute" },
        timeout: {
          type: "number",
          description: `Timeout in seconds (default ${defaultTimeout}, max ${Math.max(defaultTimeout, ceilings.shellTimeoutSeconds)})`,
        },
        ...(background
          ? { background: { type: "boolean", description: "Start the command and return a process id instead of waiting for it to exit" } }
          : {}),
      },
      required: ["command"],
      additionalProperties: false,
    } as JsonObject,
    async execute(args, context): Promise<ToolResult> {
      const toolCallId = context.toolCallId;
      const command = typeof args.command === "string" ? args.command : "";
      const timeoutInput = typeof args.timeout === "number" ? args.timeout : undefined;

      if (command.length === 0) {
        return {
          toolCallId,
          name: "shell",
          content: [{ type: "text", text: "Error: command is required and must be a non-empty string." }],
          error: { message: "command is required and must be a non-empty string." },
        };
      }

      let timeout: number;
      try {
        // The model's timeout is bounded by the host's ceiling (or the host's own default, when that is higher).
        timeout =
          timeoutInput === undefined
            ? defaultTimeout
            : validateCodingLimit("timeout", timeoutInput, Math.max(defaultTimeout, ceilings.shellTimeoutSeconds));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { toolCallId, name: "shell", content: [{ type: "text", text: message }], error: { message } };
      }

      const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
      const baseEnv = pickSpawnEnv(options?.envAllowlist);
      let spawnContext = spawnHook
        ? spawnHook({ command: resolvedCommand, cwd, env: baseEnv })
        : { command: resolvedCommand, cwd, env: baseEnv };

      const policyCheck = await enforceExecutionPolicy(
        options?.executionPolicy,
        {
          kind: "shell",
          operation: "execute",
          command: spawnContext.command,
          paths: [spawnContext.cwd],
          risk: "high",
          metadata: { timeout, sessionId: context.sessionId, runId: context.runId, signal: context.signal },
        },
        toolCallId,
        "shell",
      );
      if (!policyCheck.allowed) return policyCheck.result;
      if (policyCheck.action.command) {
        spawnContext = { ...spawnContext, command: policyCheck.action.command };
      }

      if (args.background === true && background !== undefined) {
        try {
          const started = await background.start({
            command: spawnContext.command,
            cwd: spawnContext.cwd,
            env: spawnContext.env,
            sessionId: context.sessionId ?? "",
          });
          const status = started.running
            ? `[process is still running; read it with shell_output({ id: "${started.id}" })]`
            : started.exitCode === null
              ? "[process already ended]"
              : `[process exited with code ${started.exitCode}]`;
          return {
            toolCallId,
            name: "shell",
            content: [{ type: "text", text: `Started process ${started.id}${started.output ? `\n\n${started.output}` : ""}\n\n${status}` }],
            metadata: { processId: started.id, background: true, running: started.running, exitCode: started.exitCode },
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { toolCallId, name: "shell", content: [{ type: "text", text: message }], error: { message } };
        }
      }

      const outputAbort = new AbortController();
      const output = new OutputAccumulator({
        maxLines,
        maxBytes,
        maxTotalOutputBytes,
        tempFilePrefix,
        ...(spillDir !== undefined
          ? {
              tempFilePath: () => spillDir.filePath(context.sessionId, tempFilePrefix),
              tempFileReady: async (path: string) => await spillDir.ready?.(path),
            }
          : {}),
        onLimit: () => outputAbort.abort("output-limit"),
        onStorageError: () => outputAbort.abort("output-storage-error"),
      });
      const signal = context.signal ? AbortSignal.any([context.signal, outputAbort.signal]) : outputAbort.signal;
      let acceptingOutput = true;
      const handleData = (data: Buffer) => {
        if (acceptingOutput) output.append(data);
      };
      const finishOutput = async (retainSpill: boolean): Promise<OutputSnapshot> => {
        acceptingOutput = false;
        output.finish();
        const snapshot = output.snapshot({ persistIfTruncated: true });
        await output.flush();
        if (retainSpill) {
          await output.closeTempFile();
          if (spillDir !== undefined && snapshot.fullOutputPath !== undefined)
            await spillDir.settle(context.sessionId, snapshot.fullOutputPath);
          return snapshot;
        }
        const hadStorageError = output.hasStorageError();
        try {
          await output.cleanupTempFile();
        } catch (error) {
          if (!hadStorageError) throw error;
        }
        return { ...snapshot, fullOutputPath: undefined };
      };

      try {
        let exitCode: number | null = null;
        let exitSignal: NodeJS.Signals | undefined;
        let stoppedProcesses = 0;
        let executionError: unknown;
        try {
          const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
            onData: handleData,
            signal,
            timeout,
            env: spawnContext.env,
          });
          exitCode = result.exitCode;
          exitSignal = result.signal ?? undefined;
          stoppedProcesses = result.stoppedProcesses ?? 0;
        } catch (error) {
          executionError = error;
        }

        // Spill writes are async: settle them so a storage error is known before the result is chosen.
        await output.flush();
        if (executionError !== undefined || output.isOutputLimitExceeded() || output.hasStorageError() || context.signal?.aborted) {
          const outputLimitExceeded = output.isOutputLimitExceeded();
          const outputStorageFailed = output.hasStorageError();
          const snapshot = await finishOutput(false);
          const { text } = formatOutput(snapshot, output.getLastLineBytes(), "");
          const rawMessage = executionError instanceof Error ? executionError.message : String(executionError ?? "");
          const status = outputLimitExceeded
            ? `Command output exceeded ${formatSize(maxTotalOutputBytes)} limit`
            : outputStorageFailed
              ? "Command output spill failed"
              : rawMessage.startsWith("timeout:")
                ? `Command timed out after ${rawMessage.split(":")[1]} seconds`
                : context.signal?.aborted
                  ? "Command aborted"
                  : rawMessage || "Command failed";
          return {
            toolCallId,
            name: "shell",
            content: [{ type: "text", text: appendStatus(text, `[${status}]`) }],
            error: { message: status },
            metadata: {
              exitCode: null,
              truncation: snapshot.truncation,
              totalOutputBytes: output.getTotalRawBytes(),
              outputLimitExceeded,
              outputStorageFailed,
            },
          };
        }

        const snapshot = await finishOutput(true);
        if (exitSignal !== undefined) {
          // Neither aborted nor timed out (both returned above): the command was killed (segfault, OOM kill, `kill`).
          const status = `Command killed by ${exitSignal}`;
          return {
            toolCallId,
            name: "shell",
            content: [
              {
                type: "text",
                text: [`[${status}]`, ...(stoppedProcesses > 0 ? [leftoverStatus(stoppedProcesses, background !== undefined)] : [])].reduce(
                  appendStatus,
                  formatOutput(snapshot, output.getLastLineBytes(), "").text,
                ),
              },
            ],
            error: { message: status },
            metadata: {
              exitCode: null,
              signal: exitSignal,
              truncation: snapshot.truncation,
              fullOutputPath: snapshot.fullOutputPath,
              totalOutputBytes: output.getTotalRawBytes(),
              outputLimitExceeded: false,
            },
          };
        }
        let text = formatOutput(snapshot, output.getLastLineBytes()).text;
        if (exitCode !== 0 && exitCode !== null) text = appendStatus(text, `[Command exited with code ${exitCode}]`);
        if (stoppedProcesses > 0) text = appendStatus(text, leftoverStatus(stoppedProcesses, background !== undefined));
        return {
          toolCallId,
          name: "shell",
          content: [{ type: "text", text }],
          metadata: {
            exitCode,
            ...(stoppedProcesses > 0 ? { stoppedProcesses } : {}),
            truncation: snapshot.truncation,
            fullOutputPath: snapshot.fullOutputPath,
            totalOutputBytes: output.getTotalRawBytes(),
            outputLimitExceeded: false,
          },
        };
      } catch (err) {
        try {
          await output.cleanupTempFile();
        } catch {
          /* retain primary error */
        }
        const message = err instanceof Error ? err.message : String(err);
        return { toolCallId, name: "shell", content: [{ type: "text", text: message }], error: { message } };
      }
    },
  };
}
