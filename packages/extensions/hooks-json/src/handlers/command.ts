/**
 * The `command` handler: spawn a process, hand it the event payload as JSON on
 * stdin, read a decision from stdout/stderr.
 *
 * Exit-code contract (Claude/Codex, re-verified 2026-09-20 — there is no code 64):
 *   0 → success; JSON stdout is parsed for a decision
 *   2 → block; stderr is the reason fed back to the model
 *   other → non-blocking error, reported as a warning
 *
 * No shell: the command string is tokenized here (quotes/escapes only, no
 * expansion, no pipes, no substitution) and spawned as an argv array.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { ignore } from "@arnilo/prism/util";
import type { CommandHookHandler } from "../schema.js";

/** Event-scoped payload handed to a handler, in the shape both references send. */
export interface HookHandlerInput {
  readonly event: string;
  readonly sessionId?: string;
  readonly runId?: string;
  /** Event-specific keys (`prompt`, `tool_name`, `tool_input`, `tool_response`, `stop_hook_active`, `source`). */
  readonly payload: Readonly<Record<string, unknown>>;
}

/** Normalized handler result; the compiler decides what a decision means per event. */
export interface HookOutcome {
  readonly blocked: boolean;
  /** Common-field `continue: false`: the handler asked to stop rather than continue. */
  readonly stopped: boolean;
  readonly reason: string;
  /** `additionalContext` (or `systemMessage`) text to inject, `""` when none. */
  readonly context: string;
  readonly updatedInput?: Readonly<Record<string, unknown>>;
  readonly timedOut: boolean;
  /** Non-blocking failure: spawn error, unexpected exit code, malformed decision. */
  readonly failed: boolean;
  readonly exitCode: number | null;
}

export interface CommandHandlerOptions {
  readonly cwd?: string;
  /** Variables added on top of `baseEnv`. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * The environment a hook starts from. Default: the parent's variables named in `HOOK_BASE_ENV_NAMES` (and `LC_*`),
   * never the whole parent environment.
   */
  readonly baseEnv?: Readonly<Record<string, string>>;
  /** Characters of a hook's stdout, and of its stderr, kept. Default 1,048,576 (`DEFAULT_MAX_HOOK_OUTPUT_CHARS`). */
  readonly maxOutputChars?: number;
  /** The run's abort signal (`HookContext.signal`): on abort the hook's process group is killed and no decision is taken. */
  readonly signal?: AbortSignal;
}

/** Default timeout in seconds when a handler omits `timeout` (Claude/Codex: 600). */
export const DEFAULT_HANDLER_TIMEOUT_SECONDS = 600;

/** Characters of a hook's stdout and stderr kept; `packageConfig["@arnilo/prism-extensions/hooks-json"].maxOutputChars`. */
export const DEFAULT_MAX_HOOK_OUTPUT_CHARS = 1024 * 1024;

/** Parent variables a command hook inherits by default, plus every `LC_*`. A hook gets no other parent variable. */
const BASE_ENV_NAMES = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TZ", "TERM", "TMPDIR", "PWD"] as const;
/** Windows needs these to start most programs. */
const WINDOWS_BASE_ENV_NAMES = [
  "SystemRoot",
  "windir",
  "PATHEXT",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
] as const;

/**
 * The environment a command hook starts from: the base names above, plus `inheritEnv` (`"all"` restores the whole
 * parent environment). Host code only; a hooks file never widens it.
 */
export function hookBaseEnv(inheritEnv?: "all" | readonly string[], parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  const take = (name: string) => {
    const value = parent[name];
    if (typeof value === "string") out[name] = value;
  };
  if (inheritEnv === "all") {
    for (const name of Object.keys(parent)) take(name);
    return out;
  }
  for (const name of BASE_ENV_NAMES) take(name);
  if (process.platform === "win32") for (const name of WINDOWS_BASE_ENV_NAMES) take(name);
  for (const name of Object.keys(parent)) if (name.startsWith("LC_")) take(name);
  for (const name of inheritEnv ?? []) take(name);
  return out;
}

/** An outcome with no decision; `overrides` set the fields that differ. */
export function emptyOutcome(overrides: Partial<HookOutcome> = {}): HookOutcome {
  return { blocked: false, stopped: false, reason: "", context: "", timedOut: false, failed: false, exitCode: null, ...overrides };
}

/**
 * Tokenize a command string without a shell: whitespace splits, single/double
 * quotes group, backslash escapes the next character. No expansion of any kind.
 */
export function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const char = command.charAt(index);
    if (quote) {
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === '"' && index + 1 < command.length) current += command.charAt((index += 1));
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char as '"' | "'";
      started = true;
      continue;
    }
    if (char === "\\" && index + 1 < command.length) {
      current += command.charAt((index += 1));
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started || current !== "") tokens.push(current);
      current = "";
      started = false;
      continue;
    }
    current += char;
    started = true;
  }
  if (quote) throw new Error(`unterminated quote in command: ${command}`);
  if (started || current !== "") tokens.push(current);
  return tokens;
}

/** The JSON payload written to a handler's stdin (Claude/Codex-compatible keys). */
export function hookStdinPayload(input: HookHandlerInput, cwd: string): Record<string, unknown> {
  return {
    ...input.payload,
    hook_event_name: input.event,
    ...(input.sessionId === undefined ? {} : { session_id: input.sessionId }),
    ...(input.runId === undefined ? {} : { run_id: input.runId }),
    cwd,
    permission_mode: "default",
  };
}

/** Parse a handler's JSON stdout into a decision. Missing/unknown keys mean "no opinion". */
export function parseHookDecision(stdout: string, exitCode: number | null, stderr: string): HookOutcome {
  const trimmed = stdout.trim();
  let parsed: unknown;
  if (trimmed !== "") {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return emptyOutcome({
        exitCode,
        // Exit 2 blocks with stderr; a non-JSON stdout on exit 0 is simply not a decision.
        blocked: exitCode === 2,
        reason: exitCode === 2 ? stderr.trim() : "",
        failed: exitCode !== 0 && exitCode !== 2,
      });
    }
  }
  const record = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const specific =
    typeof record.hookSpecificOutput === "object" && record.hookSpecificOutput !== null
      ? (record.hookSpecificOutput as Record<string, unknown>)
      : {};

  const permission = specific.permissionDecision ?? record.permissionDecision;
  const decision = specific.decision ?? record.decision;
  // `continue: false` is the common-field stop signal (Claude stops processing, Codex marks the turn
  // stopped and lets it win over continuation decisions). It reads as a refusal on a tool/input event,
  // so `blocked` keeps its per-event meaning while `stopped` carries the explicit stop.
  const stopped = record.continue === false;
  const blocked = exitCode === 2 || decision === "block" || decision === "deny" || permission === "deny" || stopped;
  const reason = firstString(
    specific.reason ?? specific.permissionDecisionReason ?? record.reason ?? record.stopReason ?? record.permissionDecisionReason,
  );
  const context = firstString(specific.additionalContext ?? record.additionalContext ?? record.systemMessage);
  const updatedInput = specific.updatedInput ?? record.updatedInput;

  return emptyOutcome({
    exitCode,
    blocked,
    stopped,
    reason: reason !== "" ? reason : exitCode === 2 ? stderr.trim() : "",
    context,
    ...(updatedInput !== undefined && typeof updatedInput === "object" && updatedInput !== null && !Array.isArray(updatedInput)
      ? { updatedInput: updatedInput as Readonly<Record<string, unknown>> }
      : {}),
    failed: exitCode !== 0 && exitCode !== 2,
  });
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

/**
 * Kill a hook and everything it started. POSIX: the hook is spawned `detached`, so it leads its own process group and
 * `-pid` reaches its children. Windows: `taskkill /T /F` when available, else the child only.
 */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
      killer.on("error", () => child.kill("SIGKILL"));
    } catch {
      child.kill("SIGKILL");
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch (error) {
      ignore("the hook process is already gone")(error);
    }
  }
}

/**
 * Run one command handler to completion, its timeout, or the run's abort. Never rejects. The timeout and the abort
 * resolve at once and kill the whole process group, so a hook cannot hold a turn by forking a child that keeps the pipes.
 */
export async function runCommandHandler(
  handler: CommandHookHandler,
  input: HookHandlerInput,
  options: CommandHandlerOptions = {},
): Promise<HookOutcome> {
  const cwd = options.cwd ?? process.cwd();
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_HOOK_OUTPUT_CHARS;
  const signal = options.signal;
  let argv: string[];
  try {
    argv = tokenizeCommand(handler.command).concat(handler.args ?? []);
  } catch (error) {
    return emptyOutcome({ failed: true, reason: (error as Error).message });
  }
  const [file, ...args] = argv;
  if (file === undefined) return emptyOutcome({ failed: true, reason: "empty command" });
  if (signal?.aborted === true) return emptyOutcome({ failed: true, reason: "aborted" });

  return new Promise<HookOutcome>((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    // A cut stdout cannot be parsed, and an unparsed deny must not read as "no opinion".
    let truncated = false;
    const timeoutSeconds = handler.timeout ?? DEFAULT_HANDLER_TIMEOUT_SECONDS;
    const child = spawn(file, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...(options.baseEnv ?? hookBaseEnv()), ...(options.env ?? {}) },
      shell: false,
      // POSIX: the hook leads its own process group, so the timeout and the abort reach its children.
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const finish = (outcome: HookOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    // Resolve on the timer, not on `close`: a forked child holding the pipes would otherwise hold the turn.
    const stop = (outcome: HookOutcome) => {
      if (settled) return;
      killTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(outcome);
    };
    const onAbort = () => stop(emptyOutcome({ failed: true, reason: "aborted" }));
    const timer = setTimeout(
      () => stop(emptyOutcome({ timedOut: true, reason: `timed out after ${timeoutSeconds}s` })),
      timeoutSeconds * 1000,
    );
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < maxOutputChars) stdout += chunk.toString("utf8");
      if (stdout.length > maxOutputChars) {
        stdout = stdout.slice(0, maxOutputChars);
        truncated = true;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < maxOutputChars) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => finish(emptyOutcome({ failed: true, reason: `spawn failed: ${error.message}` })));
    child.on("close", (code) => {
      // Exit 2 blocks whatever stdout held; any other exit with a cut stdout is a failure, not an empty decision.
      if (truncated && code !== 2) {
        finish(emptyOutcome({ failed: true, exitCode: code, reason: "output exceeded maxOutputChars" }));
        return;
      }
      const outcome = parseHookDecision(stdout, code, stderr);
      if (outcome.failed) {
        finish({ ...outcome, reason: outcome.reason !== "" ? outcome.reason : stderr.trim() || `exited with code ${String(code)}` });
        return;
      }
      finish(outcome);
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(`${JSON.stringify(hookStdinPayload(input, cwd))}\n`);
  });
}
