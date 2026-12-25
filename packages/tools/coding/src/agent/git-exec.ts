/**
 * Typed Git executable runner.
 *
 * Always uses argument arrays (never a shell), a noninteractive pager-safe
 * environment, and finite stdout/stderr retention. Hosts may inject a custom
 * runner (for example a sandbox `execFile` adapter) without changing tool code.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { ignore } from "@arnilo/prism/util";
import { DEFAULT_GIT_TIMEOUT_MS, DEFAULT_MAX_GIT_OUTPUT_BYTES, validateCodingLimit } from "./limits.js";

export class GitError extends Error {
  readonly code = "ERR_PRISM_GIT";
  readonly exitCode: number | null;
  constructor(message: string, exitCode: number | null = null) {
    super(message);
    this.name = "GitError";
    this.exitCode = exitCode;
  }
}

/**
 * Thrown before git runs when the repository's own config (local, `config.worktree`, or a file it
 * includes) sets a key that makes git run a program. The message names the keys, never their values:
 * a value can hold a command line or a token.
 */
export class GitUnsafeConfigError extends GitError {
  readonly reason = "unsafe_config";
  readonly keys: readonly string[];
  constructor(keys: readonly string[]) {
    super(`repository config sets keys that run programs: ${keys.join(", ")}; git was not run`);
    this.name = "GitUnsafeConfigError";
    this.keys = Object.freeze([...keys]);
  }
}

/**
 * Repository config keys that name a program git may run, matched against `section[.subsection].name`
 * with the section and name lowercased and the subsection kept as written (git's own folding). A repo
 * that sets any of them is refused. `include.path`, `includeIf.<cond>.path` and the `ext::` URL keys
 * depend on their value and are checked separately (see {@link findUnsafeGitConfigKeys}).
 */
export const UNSAFE_GIT_CONFIG_KEYS: readonly RegExp[] = Object.freeze([
  /^core\.fsmonitor$/,
  /^core\.sshcommand$/,
  /^core\.gitproxy$/,
  /^core\.askpass$/,
  /^core\.editor$/,
  /^diff\.external$/,
  /^diff\..+\.command$/,
  /^diff\..+\.textconv$/,
  /^filter\..+\.clean$/,
  /^filter\..+\.smudge$/,
  /^filter\..+\.process$/,
  /^merge\..+\.driver$/,
  /^gpg\.program$/,
  /^gpg\..+\.program$/,
  /^gpg\.ssh\.defaultkeycommand$/,
  /^credential\.helper$/,
  /^credential\..+\.helper$/,
  /^uploadpack\.packobjectshook$/,
  /^remote\..+\.uploadpack$/,
  /^remote\..+\.receivepack$/,
  /^remote\..+\.vcs$/,
  /^protocol\.allow$/,
  /^protocol\..+\.allow$/,
]);

const INCLUDE_KEY = /^(include\.path|includeif\..+\.path)$/;
const EXT_URL_KEY = /^(remote\..+\.(url|pushurl)|url\..+\.(insteadof|pushinsteadof))$/;

/** One entry of the preflight listing. */
export interface GitConfigEntry {
  readonly scope: string;
  /** The config file the entry came from (absolute or relative to the git cwd), when it is a file. */
  readonly file?: string;
  readonly key: string;
  readonly value?: string;
}

/** Lowercase the section and the name, keep the subsection: `Filter.X.Clean` → `filter.X.clean`. */
export function normalizeGitConfigKey(key: string): string {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  if (first < 0) return key.toLowerCase();
  if (first === last) return key.toLowerCase();
  return `${key.slice(0, first).toLowerCase()}${key.slice(first, last + 1)}${key.slice(last + 1).toLowerCase()}`;
}

/** Parse `git config --show-scope --show-origin -z --list`: `scope\0origin\0key\nvalue\0` records. */
export function parseGitConfigList(output: string): GitConfigEntry[] {
  const fields = output.split("\0");
  const entries: GitConfigEntry[] = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const scope = fields[i] ?? "";
    const origin = fields[i + 1] ?? "";
    const pair = fields[i + 2] ?? "";
    const newline = pair.indexOf("\n");
    const key = newline < 0 ? pair : pair.slice(0, newline);
    const value = newline < 0 ? undefined : pair.slice(newline + 1);
    entries.push({
      scope,
      ...(origin.startsWith("file:") ? { file: origin.slice("file:".length) } : {}),
      key,
      ...(value !== undefined ? { value } : {}),
    });
  }
  return entries;
}

async function realOrLexical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    // Sandbox paths do not exist on the host, and an include may name a missing file.
    return resolve(path);
  }
}

/**
 * An include is safe only when it names a file inside the directory of the config file that
 * includes it (the git directory, which the coding tools cannot write). Anything else, `~` paths
 * included, could be written by a tool between the preflight and the git run.
 */
async function includeStaysInGitDir(entry: GitConfigEntry, cwd: string): Promise<boolean> {
  const value = entry.value;
  if (value === undefined || value === "" || entry.file === undefined || value.startsWith("~")) return false;
  const configDir = dirname(resolve(cwd, entry.file));
  const target = await realOrLexical(resolve(configDir, value));
  const dir = await realOrLexical(configDir);
  const rel = relative(dir, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function isExtUrl(text: string | undefined): boolean {
  return text?.trim().toLowerCase().startsWith("ext::") === true;
}

/**
 * The repo-config keys of `entries` that make git run a program, normalized and deduplicated.
 * Entries git received on its command line (scope `command`, our own `-c` flags) are skipped.
 */
export async function findUnsafeGitConfigKeys(entries: readonly GitConfigEntry[], cwd: string): Promise<string[]> {
  const unsafe = new Set<string>();
  for (const entry of entries) {
    if (entry.scope === "command") continue;
    const key = normalizeGitConfigKey(entry.key);
    if (UNSAFE_GIT_CONFIG_KEYS.some((pattern) => pattern.test(key))) {
      unsafe.add(key);
    } else if (INCLUDE_KEY.test(key)) {
      if (!(await includeStaysInGitDir(entry, cwd))) unsafe.add(key);
    } else if (EXT_URL_KEY.test(key)) {
      const subsection = key.slice(key.indexOf(".") + 1, key.lastIndexOf("."));
      if (isExtUrl(entry.value) || (key.startsWith("url.") && isExtUrl(subsection))) unsafe.add(key);
    }
  }
  return [...unsafe];
}

/** The preflight: lists local, worktree and included config without running anything. */
export const GIT_CONFIG_PREFLIGHT_ARGS: readonly string[] = Object.freeze([
  "config",
  "--includes",
  "--show-scope",
  "--show-origin",
  "-z",
  "--list",
]);

/** Environment for the preflight: no global or system config, no command-line config from the caller. */
function preflightEnv(env: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    if (
      name === "GIT_CONFIG_COUNT" ||
      name === "GIT_CONFIG_PARAMETERS" ||
      name.startsWith("GIT_CONFIG_KEY_") ||
      name.startsWith("GIT_CONFIG_VALUE_")
    ) {
      continue;
    }
    out[name] = value;
  }
  out.GIT_CONFIG_GLOBAL = "/dev/null";
  out.GIT_CONFIG_NOSYSTEM = "1";
  return out;
}

/**
 * Run the preflight through `run` and throw {@link GitUnsafeConfigError} when the repository's
 * config names a program. Fails closed: a preflight that does not exit 0 refuses the operation.
 */
async function assertSafeRepoConfig(run: (request: GitExecRequest) => Promise<GitExecResult>, request: GitExecRequest): Promise<void> {
  const result = await run({
    args: GIT_CONFIG_PREFLIGHT_ARGS,
    cwd: request.cwd,
    env: preflightEnv(request.env),
    signal: request.signal,
    ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
  });
  if (result.aborted) throw new GitError("Git operation aborted", result.exitCode);
  if (result.timedOut) throw new GitError("git config preflight timed out", result.exitCode);
  if (result.exitCode !== 0) {
    const err = result.stderr.toString("utf8").trim() || `exit ${result.exitCode}`;
    throw new GitError(`git config preflight failed; git was not run: ${err}`, result.exitCode);
  }
  const keys = await findUnsafeGitConfigKeys(parseGitConfigList(result.stdout.toString("utf8")), request.cwd);
  if (keys.length > 0) throw new GitUnsafeConfigError(keys);
}

export interface GitExecRequest {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: Buffer | string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface GitExecResult {
  readonly exitCode: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly outputBytes: number;
}

export type GitRunner = (request: GitExecRequest & { gitPath: string }) => Promise<GitExecResult>;

/** Noninteractive, pager-safe, credential-prompt-free baseline for Git child processes. */
export const SAFE_GIT_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: "/usr/bin:/bin",
  LANG: "C",
  LC_ALL: "C",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_PAGER: "cat",
  PAGER: "cat",
  GCM_INTERACTIVE: "never",
  GIT_CONFIG_NOSYSTEM: "1",
});

/**
 * Config flags prepended to every git invocation to disable hooks/external helpers. Command-line
 * `-c` outranks every config file, so these hold even where the repo-config preflight cannot see
 * (a submodule's own config).
 */
export const SAFE_GIT_CONFIG_ARGS = Object.freeze([
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.pager=cat",
  "-c",
  "sequence.editor=true",
  "-c",
  "credential.helper=",
  "-c",
  "advice.detachedHead=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.external=",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "commit.gpgsign=false",
] as const);

export async function assertAbsoluteGit(path: string): Promise<string> {
  if (!isAbsolute(path)) {
    throw new GitError("gitPath must be an absolute executable path");
  }
  try {
    await access(path, fsConstants.X_OK);
  } catch {
    throw new GitError(`git executable is missing or not executable: ${path}`);
  }
  return path;
}

function mergeEnv(extra?: Readonly<Record<string, string>>): Record<string, string> {
  return { ...SAFE_GIT_ENV, ...(extra ?? {}) };
}

/** Local spawn-based Git runner. Never invokes a shell. */
export async function runGitCli(request: GitExecRequest & { gitPath: string }): Promise<GitExecResult> {
  if (request.signal?.aborted) {
    throw new GitError("Git operation aborted before start");
  }
  for (const arg of request.args) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new GitError("Git args must be strings without NUL");
    }
  }

  const maxOutputBytes = validateCodingLimit("maxOutputBytes", request.maxOutputBytes ?? DEFAULT_MAX_GIT_OUTPUT_BYTES);
  const timeoutMs = validateCodingLimit("timeoutMs", request.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS);

  return await new Promise<GitExecResult>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let outputBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let child: ChildProcessWithoutNullStreams;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
    };

    const killTree = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch (error) {
          ignore("the git child already exited; nothing is left to kill")(error);
        }
      }
    };

    const finalize = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
        timedOut,
        aborted,
        outputBytes,
      });
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onAbort = () => {
      aborted = true;
      killTree();
    };

    try {
      child = spawn(request.gitPath, [...SAFE_GIT_CONFIG_ARGS, ...request.args], {
        cwd: request.cwd,
        env: mergeEnv(request.env),
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reject(new GitError(message));
      return;
    }

    const track = (chunk: Buffer, target: Buffer[]) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        killTree();
        fail(new GitError(`Git output exceeded ${maxOutputBytes} byte limit`));
        return;
      }
      target.push(chunk);
    };

    child.stdout.on("data", (chunk: Buffer) => track(chunk, stdoutChunks));
    child.stderr.on("data", (chunk: Buffer) => track(chunk, stderrChunks));
    child.on("error", (error) => fail(new GitError(error.message)));
    child.on("close", (code) => finalize(code));

    if (request.stdin !== undefined) {
      const payload = typeof request.stdin === "string" ? Buffer.from(request.stdin) : request.stdin;
      child.stdin.end(payload);
    } else {
      child.stdin.end();
    }

    timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);

    request.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface CreateGitRunnerOptions {
  readonly gitPath?: string;
  readonly runner?: GitRunner;
  /** Optional sandbox-style execFile adapter. Collects streamed onData into stdout. */
  readonly execFile?: (request: {
    file: string;
    args: readonly string[];
    cwd?: string;
    env?: Readonly<Record<string, string>>;
    onData?: (data: Buffer) => void;
    signal?: AbortSignal;
    timeout?: number;
  }) => Promise<{ exitCode: number | null }>;
  readonly maxOutputBytes?: number;
  readonly timeoutMs?: number;
}

export interface BoundGitRunner {
  readonly gitPath: string;
  exec(request: GitExecRequest): Promise<GitExecResult>;
}

/**
 * Resolve a bound Git runner from an absolute git path, custom runner, or sandbox execFile.
 * Every operation, on all three paths, first runs the repo-config preflight and is refused with
 * {@link GitUnsafeConfigError} when the repository's config names a program.
 */
export async function createBoundGitRunner(options?: CreateGitRunnerOptions): Promise<BoundGitRunner> {
  const raw = await createRawGitRunner(options);
  return {
    gitPath: raw.gitPath,
    exec: async (request) => {
      await assertSafeRepoConfig(raw.exec, request);
      return await raw.exec(request);
    },
  };
}

async function createRawGitRunner(options?: CreateGitRunnerOptions): Promise<BoundGitRunner> {
  const gitPath = await assertAbsoluteGit(options?.gitPath ?? "/usr/bin/git");
  const maxOutputBytes = options?.maxOutputBytes;
  const timeoutMs = options?.timeoutMs;

  if (options?.runner) {
    const custom = options.runner;
    return {
      gitPath,
      exec: (request) =>
        custom({
          ...request,
          gitPath,
          maxOutputBytes: request.maxOutputBytes ?? maxOutputBytes,
          timeoutMs: request.timeoutMs ?? timeoutMs,
        }),
    };
  }

  if (options?.execFile) {
    const execFile = options.execFile;
    return {
      gitPath,
      exec: async (request) => {
        if (request.signal?.aborted) throw new GitError("Git operation aborted before start");
        const chunks: Buffer[] = [];
        let outputBytes = 0;
        const limit = validateCodingLimit("maxOutputBytes", request.maxOutputBytes ?? maxOutputBytes ?? DEFAULT_MAX_GIT_OUTPUT_BYTES);
        const args = [...SAFE_GIT_CONFIG_ARGS, ...request.args];
        try {
          const { exitCode } = await execFile({
            file: gitPath,
            args,
            cwd: request.cwd,
            env: mergeEnv(request.env),
            signal: request.signal,
            timeout: request.timeoutMs ?? timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
            onData: (data) => {
              outputBytes += data.length;
              if (outputBytes > limit) {
                throw new GitError(`Git output exceeded ${limit} byte limit`);
              }
              chunks.push(data);
            },
          });
          return {
            exitCode,
            stdout: Buffer.concat(chunks),
            stderr: Buffer.alloc(0),
            timedOut: false,
            aborted: false,
            outputBytes,
          };
        } catch (error) {
          if (error instanceof GitError) throw error;
          const message = error instanceof Error ? error.message : String(error);
          throw new GitError(message);
        }
      },
    };
  }

  return {
    gitPath,
    exec: (request) =>
      runGitCli({
        ...request,
        gitPath,
        maxOutputBytes: request.maxOutputBytes ?? maxOutputBytes,
        timeoutMs: request.timeoutMs ?? timeoutMs,
      }),
  };
}

export function gitText(result: GitExecResult, stream: "stdout" | "stderr" = "stdout"): string {
  return (stream === "stdout" ? result.stdout : result.stderr).toString("utf8");
}

export async function gitRequireOk(runner: BoundGitRunner, request: GitExecRequest, label: string): Promise<GitExecResult> {
  const result = await runner.exec(request);
  if (result.timedOut) throw new GitError(`${label} timed out`, result.exitCode);
  if (result.aborted) throw new GitError(`${label} aborted`, result.exitCode);
  if (result.exitCode !== 0) {
    const err = gitText(result, "stderr").trim() || gitText(result).trim() || `exit ${result.exitCode}`;
    throw new GitError(`${label} failed: ${err}`, result.exitCode);
  }
  return result;
}
