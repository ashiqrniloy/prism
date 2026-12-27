/**
 * Compile a validated hooks config onto Prism's public seams.
 *
 * | hooks.json event   | Prism hook                                                          |
 * | ------------------ | ------------------------------------------------------------------- |
 * | `SessionStart`     | `session.opened` (once per session; context drains on the next `context.build`) |
 * | `UserPromptSubmit` | `run.input` (block via `ctx.reject`, or queue additionalContext)       |
 * | `PreToolUse`       | `tool.call` (`updatedInput` rewrites args; `deny` blocks)             |
 * | `PostToolUse`      | `tool.result` (blocked handler withholds the result)                  |
 * | `Stop`             | `run.end` (continue ⇄ stop, bounded by `limits.maxContinuations`)     |
 *
 * Registrations are active once the package loads. No extension kernel.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import type { JsonObject, Message, PackageAPI, RunEndPayload, ToolCallDecision, ToolResult } from "@arnilo/prism";
import { PackageLoadError } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";

import { type ContextQueue, createContextQueue, hostSpillDir, privateSpillDir, type SpillDir } from "./async-queue.js";
import {
  DEFAULT_HANDLER_TIMEOUT_SECONDS,
  emptyOutcome,
  type HookHandlerInput,
  type HookOutcome,
  hookBaseEnv,
  runCommandHandler,
  tokenizeCommand,
} from "./handlers/command.js";
import { type McpToolClient, runMcpToolHandler } from "./handlers/mcp.js";
import { compileMatcher, literalAlternatives, toolMatchNames } from "./matchers.js";
import {
  type CommandHookHandler,
  type HookDefinition,
  type HookEventName,
  type HookHandler,
  type HooksConfig,
  HooksConfigError,
  parseHooksConfig,
} from "./schema.js";

/** Warning surfaced through the extension bus (`hooks:warning`) and `onWarning`. */
export interface HooksWarning {
  readonly code:
    | "untrusted_handler"
    | "trust_all"
    | "handler_failed"
    | "handler_timed_out"
    | "matcher_ignored"
    | "matcher_matches_nothing"
    | "seam_missing";
  readonly event: HookEventName;
  readonly handler: string;
  readonly message: string;
}

export interface HooksJsonOptions {
  /** Required for `mcp_tool` handlers; the host owns transport and auth. */
  readonly mcpClient?: McpToolClient;
  readonly cwd?: string;
  /** Digest algorithm for `hookCommandHash`; default `sha256`. */
  readonly hashAlgorithm?: string;
  /**
   * Spill directory for oversized context. Default: a private per-agent `mkdtemp(<tmpdir>/prism-hooks-)` (mode 0700),
   * created on first spill and removed on dispose. A host directory is created 0700 if missing and kept; a symlink or a
   * group- or world-writable directory fails the load.
   */
  readonly hookOutputDir?: string;
  readonly onWarning?: (warning: HooksWarning) => void;
  /**
   * Command allow-list: `command` → `hookCommandHash(handler, { cwd })`, or `"all"` (every command runs, with a
   * `trust_all` warning). Host code only: a hooks file can define hooks but never trust them. Default: no command runs.
   */
  readonly allowCommands?: "all" | Readonly<Record<string, string>>;
  /** Environment for command handlers: name → `env:` / `keyring:` ref, resolved through the credentials slot. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Parent variables a command hook inherits beyond the base set (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`,
   * `LC_*`, `TZ`, `TERM`, `TMPDIR`, `PWD`), or `"all"` for the whole parent environment. Host code only.
   */
  readonly inheritEnv?: "all" | readonly string[];
}

/** Config after schema defaults: hook definitions and output caps only. Trust is in `HooksJsonOptions`. */
export interface HooksJsonConfig {
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly additionalContextLimit?: number;
  /** Characters of a command hook's stdout and stderr kept. Default 1,048,576. */
  readonly maxOutputChars?: number;
  readonly SessionStart?: readonly unknown[];
  readonly UserPromptSubmit?: readonly unknown[];
  readonly PreToolUse?: readonly unknown[];
  readonly PostToolUse?: readonly unknown[];
  readonly Stop?: readonly unknown[];
}

/** Largest workspace script a pin hashes; a larger one fails the load. */
const MAX_PINNED_FILE_BYTES = 4 * 1024 * 1024;

function handlerArgv(handler: CommandHookHandler): string[] {
  try {
    return tokenizeCommand(handler.command).concat(handler.args ?? []);
  } catch (error) {
    throw new HooksConfigError((error as Error).message);
  }
}

function digestOf(algorithm: string, data: string | Uint8Array): string {
  try {
    return createHash(algorithm).update(data).digest("hex");
  } catch {
    throw new HooksConfigError(`unknown hash algorithm ${JSON.stringify(algorithm)}`);
  }
}

/** The path of an argv entry that resolves inside `cwd` (lexically), else undefined. */
function workspaceEntryPath(entry: string, cwd: string): string | undefined {
  if (entry === "") return undefined;
  const path = resolve(cwd, entry);
  const rel = relative(cwd, path);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return path;
}

/** `size` of a regular file, `undefined` for anything else or a stat failure (the entry is not pinned). */
function pinnedFileSize(
  info: { isFile(): boolean; size: number } | undefined,
  entry: string,
  handler: CommandHookHandler,
): number | undefined {
  if (info === undefined || !info.isFile()) return undefined;
  if (info.size > MAX_PINNED_FILE_BYTES) {
    throw new HooksConfigError(
      `hook ${JSON.stringify(handler.command)}: ${entry} is over ${MAX_PINNED_FILE_BYTES} bytes and cannot be pinned`,
    );
  }
  return info.size;
}

/** Bytes of an argv entry that names a regular file inside `cwd` (lexically), else undefined. Load-time pin check. */
function workspaceFileBytes(entry: string, cwd: string, handler: CommandHookHandler): Uint8Array | undefined {
  const path = workspaceEntryPath(entry, cwd);
  if (path === undefined) return undefined;
  let handle: number | undefined;
  let info: Stats | undefined;
  try {
    handle = openSync(path, "r");
    info = fstatSync(handle);
  } catch (error) {
    info = ignore("an argv entry that is not a readable file is not pinned")(error);
  }
  if (handle === undefined) return undefined;
  try {
    return pinnedFileSize(info, entry, handler) === undefined ? undefined : readFileSync(handle);
  } finally {
    closeSync(handle);
  }
}

/** {@link workspaceFileBytes} without blocking the event loop: the per-spawn re-check. */
async function workspaceFileBytesAsync(entry: string, cwd: string, handler: CommandHookHandler): Promise<Uint8Array | undefined> {
  const path = workspaceEntryPath(entry, cwd);
  if (path === undefined) return undefined;
  const handle = await open(path, "r").catch(ignore("an argv entry that is not a readable file is not pinned"));
  if (handle === undefined) return undefined;
  try {
    const info = await handle.stat().catch(ignore("an argv entry that is not a readable file is not pinned"));
    return pinnedFileSize(info, entry, handler) === undefined ? undefined : await handle.readFile();
  } finally {
    await handle.close();
  }
}

function pinDigest(algorithm: string, argv: readonly string[], files: readonly (readonly [number, string])[]): string {
  return `${algorithm}-${digestOf(algorithm, JSON.stringify({ v: 2, argv, files }))}`;
}

/**
 * Pin for a command handler: its effective argv (file + args) plus the bytes of every argv entry that resolves
 * against `cwd` (default `process.cwd()`) to a regular file inside `cwd`, each at most 4 MiB. Appending an argument
 * or changing one byte of a workspace script invalidates the pin; executables outside `cwd` are not hashed.
 * Hosts pass the result in the `allowCommands` factory option.
 */
export function hookCommandHash(handler: CommandHookHandler, options: { readonly algorithm?: string; readonly cwd?: string } = {}): string {
  const algorithm = options.algorithm ?? "sha256";
  const cwd = resolve(options.cwd ?? process.cwd());
  const argv = handlerArgv(handler);
  const files: [number, string][] = [];
  argv.forEach((entry, index) => {
    const bytes = workspaceFileBytes(entry, cwd, handler);
    if (bytes !== undefined) files.push([index, digestOf(algorithm, bytes)]);
  });
  return pinDigest(algorithm, argv, files);
}

/** {@link hookCommandHash} with asynchronous file reads, for the re-check before every spawn. Same result. */
async function hookCommandHashAsync(handler: CommandHookHandler, algorithm: string, cwdOption: string | undefined): Promise<string> {
  const cwd = resolve(cwdOption ?? process.cwd());
  const argv = handlerArgv(handler);
  const files: [number, string][] = [];
  for (const [index, entry] of argv.entries()) {
    const bytes = await workspaceFileBytesAsync(entry, cwd, handler);
    if (bytes !== undefined) files.push([index, digestOf(algorithm, bytes)]);
  }
  return pinDigest(algorithm, argv, files);
}

/** The 0.14.x pin (argv only), recognised so a stale pin fails with a re-pin message. */
function legacyArgvHash(handler: CommandHookHandler, algorithm: string): string {
  return `${algorithm}-${digestOf(algorithm, JSON.stringify(handlerArgv(handler)))}`;
}

function handlerLabel(handler: HookHandler): string {
  return handler.type === "command" ? handler.command : `${handler.server}/${handler.tool}`;
}

function handlerTimeoutMs(handler: HookHandler): number {
  return (handler.timeout ?? DEFAULT_HANDLER_TIMEOUT_SECONDS) * 1000;
}

/** Bounded FIFO: hook decisions are per-tool-call and must not grow without bound. */
function boundedMap<V>(limit = 128): DecisionMap<V> {
  const map = new Map<string, V>() as DecisionMap<V>;
  map.put = (key: string, value: V) => {
    if (map.size >= limit) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  };
  return map;
}

type DecisionMap<V> = Map<string, V> & { put(key: string, value: V): void };

/** Sessions whose hook state is kept at once; past it the least recently used session's state is dropped. */
const MAX_SESSION_STATES = 1024;

/** A cached `PreToolUse` decision, bound to the arguments it answered (and its rewrite output). */
interface PreToolUseEntry {
  /** Canonical JSON of the arguments the handlers saw. */
  readonly input: string;
  /** Canonical JSON of the rewrite, so the kernel's second gate round replays the decision. */
  readonly output?: string;
  readonly decision: ToolCallDecision;
}

/** Everything hooks-json keeps for one session: hook context and per-call state never cross sessions. */
interface SessionHookState {
  readonly queue: ContextQueue;
  readonly preToolUse: DecisionMap<PreToolUseEntry>;
  readonly callArguments: DecisionMap<Readonly<Record<string, unknown>>>;
  /** Runs where a failed `onFailure: "block"` Stop hook already continued the run once. */
  readonly failureContinued: Set<string>;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    // `fromEntries` defines every key as its own property, so a `__proto__` argument is kept too.
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonical(value));
}

interface HandlerRunResult {
  readonly blocked: boolean;
  /** Every block came from a failed `onFailure: "block"` handler, not from a handler's decision. */
  readonly failureOnly: boolean;
  /** A handler returned the common-field stop signal (`continue: false`); the Stop seam honours it. */
  readonly stopped: boolean;
  readonly reason: string;
  readonly context: string;
  /** Per-handler context with its own inline cap, so `additionalContextLimit` stays per handler. */
  readonly contextItems: readonly { readonly text: string; readonly limit: number | undefined }[];
  readonly updatedInput?: Readonly<Record<string, unknown>>;
}

function messageText(messages: readonly Message[]): string {
  return messages
    .map((message) =>
      message.content
        .filter((block) => block.type === "text")
        .map((block) => (block as { readonly text: string }).text)
        .join("\n"),
    )
    .join("\n")
    .trim();
}

function resultSummary(result: ToolResult): Record<string, unknown> {
  return {
    ...(result.value === undefined ? {} : { value: result.value }),
    ...(result.content === undefined ? {} : { content: result.content }),
    ...(result.error === undefined ? {} : { error: result.error }),
  };
}

async function withTimeout(outcome: Promise<HookOutcome>, timeoutMs: number, label: string): Promise<HookOutcome> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      outcome,
      new Promise<HookOutcome>((resolve) => {
        // ponytail: the losing call keeps running detached; cancel needs an MCP client with abort support.
        timer = setTimeout(() => resolve(emptyOutcome({ reason: `${label} timed out`, timedOut: true })), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const PACKAGE = "@arnilo/prism-extensions/hooks-json";

/**
 * The one failure-to-decision mapping: a failed or timed-out handler with `onFailure: "block"` blocks its event. An
 * aborted hook is not a failure (the kernel already stops the run), and `"continue"` (default) only warns.
 */
function failureBlock(handler: HookHandler, label: string, outcome: HookOutcome): string | undefined {
  if (handler.onFailure !== "block" || outcome.reason === "aborted") return undefined;
  return `hooks-json denied: ${label} failed (${outcome.reason !== "" ? outcome.reason : "unknown failure"})`;
}
const UNPINNED_REASON = "hooks-json denied: hook script changed since it was pinned";

const SECRET_REF = /^(env|keyring):[A-Za-z0-9_.\-/]+$/;

function assertAllowListed(parsed: HooksConfig, options: HooksJsonOptions): void {
  if (options.allowCommands === "all") return;
  const pins = options.allowCommands ?? {};
  const algorithm = options.hashAlgorithm ?? "sha256";
  for (const definitions of Object.values(parsed.events)) {
    for (const definition of definitions ?? []) {
      for (const handler of definition.hooks) {
        if (handler.type !== "command") continue;
        let actual: string;
        try {
          actual = hookCommandHash(handler, { algorithm, cwd: options.cwd });
        } catch (error) {
          throw new PackageLoadError("config_invalid", `Package ${PACKAGE}: ${(error as Error).message}`, { package: PACKAGE });
        }
        const pin = pins[handler.command];
        if (pin === actual) continue;
        let legacy = false;
        try {
          legacy = pin !== undefined && pin === legacyArgvHash(handler, algorithm);
        } catch {
          legacy = false;
        }
        throw new PackageLoadError(
          "config_invalid",
          legacy
            ? `Package ${PACKAGE} command ${JSON.stringify(handler.command)} has an argv-only pin: pins now cover script content; re-pin it with hookCommandHash(handler, { cwd }).`
            : `Package ${PACKAGE} command ${JSON.stringify(handler.command)} is not allow-listed: pin it with hookCommandHash(handler, { cwd }) in the allowCommands factory option.`,
          { package: PACKAGE },
        );
      }
    }
  }
}

export async function compileHooks(prism: PackageAPI<HooksJsonConfig>, options: HooksJsonOptions = {}): Promise<void> {
  const config = parseHooksConfig(prism.config);
  assertAllowListed(config, options);
  const pins = options.allowCommands === "all" ? undefined : (options.allowCommands ?? {});
  const algorithm = options.hashAlgorithm ?? "sha256";
  /** Re-hash before each spawn: a pinned script that changed since load does not run. */
  const stillPinned = async (handler: CommandHookHandler): Promise<boolean> => {
    if (pins === undefined) return true;
    try {
      return pins[handler.command] === (await hookCommandHashAsync(handler, algorithm, options.cwd));
    } catch (error) {
      // An unhashable handler (now over the size cap, unknown algorithm) counts as changed: it does not run.
      ignore("an unhashable pinned handler is treated as changed and refused")(error);
      return false;
    }
  };
  const env: Record<string, string> = {};
  for (const [key, ref] of Object.entries(options.env ?? {})) {
    if (typeof ref !== "string" || !SECRET_REF.test(ref)) {
      throw new PackageLoadError("secret_literal", `Package ${PACKAGE} env.${key} must be an env: or keyring: ref.`, {
        package: PACKAGE,
      });
    }
    const credential = await prism.credentials.resolve(ref);
    if (!credential?.value) {
      throw new PackageLoadError("config_invalid", `Package ${PACKAGE} env ref did not resolve.`, {
        package: PACKAGE,
      });
    }
    env[key] = credential.value;
  }
  const baseEnv = hookBaseEnv(options.inheritEnv);
  let spillDir: SpillDir;
  if (options.hookOutputDir === undefined) spillDir = privateSpillDir();
  else {
    try {
      spillDir = hostSpillDir(options.hookOutputDir);
    } catch (error) {
      throw new PackageLoadError("config_invalid", `Package ${PACKAGE} hookOutputDir refused: ${(error as Error).message}`, {
        package: PACKAGE,
      });
    }
  }
  prism.onDispose(() => spillDir.dispose());
  const warned = new Set<string>();
  /** Per-session state in least-recently-used order (a `Map` keeps insertion order; a touch re-inserts). */
  const sessions = new Map<string, SessionHookState>();

  function stateFor(sessionId: string): SessionHookState {
    let state = sessions.get(sessionId);
    if (state !== undefined) {
      sessions.delete(sessionId);
      sessions.set(sessionId, state);
      return state;
    }
    if (sessions.size >= MAX_SESSION_STATES) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) {
        sessions.delete(oldest);
        prism.status.note("warn", `hook state of the least recently used session dropped (over ${MAX_SESSION_STATES} open sessions)`);
      }
    }
    state = {
      queue: createContextQueue(config.additionalContextLimit, spillDir),
      failureContinued: new Set(),
      preToolUse: boundedMap(),
      callArguments: boundedMap(),
    };
    sessions.set(sessionId, state);
    return state;
  }

  const definitions = (event: HookEventName): readonly HookDefinition[] => config.events[event] ?? [];
  const configured = (event: HookEventName): boolean => definitions(event).length > 0;
  /** Matchers compiled once at setup, not per event. */
  const compiled = new Map<
    HookEventName,
    readonly { readonly definition: HookDefinition; readonly matches: (name: string) => boolean }[]
  >();
  for (const [event, list] of Object.entries(config.events) as [HookEventName, readonly HookDefinition[] | undefined][]) {
    compiled.set(
      event,
      (list ?? []).map((definition) => ({ definition, matches: compileMatcher(definition.matcher) })),
    );
  }

  function warn(event: HookEventName, handler: string, code: HooksWarning["code"], message: string, once = false): void {
    const key = `${code}:${handler}`;
    if (once && warned.has(key)) return;
    warned.add(key);
    const warning: HooksWarning = { code, event, handler, message };
    options.onWarning?.(warning);
    prism.status.note("warn", `${code}: ${message}`.slice(0, 240));
  }

  async function invoke(handler: HookHandler, input: HookHandlerInput, signal: AbortSignal | undefined): Promise<HookOutcome> {
    if (handler.type === "command")
      return runCommandHandler(handler, input, {
        cwd: options.cwd,
        baseEnv,
        env,
        ...(signal === undefined ? {} : { signal }),
        ...(prism.config.maxOutputChars === undefined ? {} : { maxOutputChars: prism.config.maxOutputChars }),
      });
    const call = runMcpToolHandler(handler, input, { mcpClient: options.mcpClient });
    return handler.timeout === undefined ? call : withTimeout(call, handlerTimeoutMs(handler), `${handler.server}/${handler.tool}`);
  }

  async function runHandlers(
    event: HookEventName,
    candidates: readonly string[] | undefined,
    input: HookHandlerInput & { readonly sessionId: string },
    /** The run's abort signal (`HookContext.signal`); an aborted command hook is killed and takes no decision. */
    signal?: AbortSignal,
  ): Promise<HandlerRunResult> {
    let blocked = false;
    let stopped = false;
    let reason = "";
    /** Set when every block so far came from `onFailure: "block"`, so the Stop seam continues only once. */
    let failureOnly = false;
    const contexts: string[] = [];
    const contextItems: { text: string; limit: number | undefined }[] = [];
    let updatedInput: Readonly<Record<string, unknown>> | undefined;

    for (const { definition, matches } of compiled.get(event) ?? []) {
      if (candidates !== undefined && !candidates.some((candidate) => matches(candidate))) continue;
      for (const handler of definition.hooks) {
        const label = handlerLabel(handler);
        if (handler.type === "command" && !(await stillPinned(handler))) {
          warn(event, label, "untrusted_handler", `${label} changed since it was pinned; not run`);
          if (event === "PreToolUse") {
            blocked = true;
            failureOnly = false;
            reason = UNPINNED_REASON;
          }
          continue;
        }
        if (handler.async === true) {
          void invoke(handler, input, signal)
            .then((outcome) => {
              // Late context goes to the session that invoked the handler, never the latest one.
              if (outcome.context !== "") stateFor(input.sessionId).queue.add(outcome.context, handler.additionalContextLimit);
              if (outcome.failed) warn(event, label, "handler_failed", outcome.reason);
              if (outcome.timedOut) warn(event, label, "handler_timed_out", outcome.reason);
            })
            .catch((error: unknown) => warn(event, label, "handler_failed", (error as Error).message));
          continue;
        }
        const outcome = await invoke(handler, input, signal);
        if (outcome.timedOut || outcome.failed) {
          warn(event, label, outcome.timedOut ? "handler_timed_out" : "handler_failed", outcome.reason);
          const failure = failureBlock(handler, label, outcome);
          if (failure !== undefined) {
            if (!blocked) failureOnly = true;
            blocked = true;
            reason = reason !== "" ? reason : failure;
          }
          continue;
        }
        if (outcome.context !== "") {
          contexts.push(outcome.context);
          contextItems.push({ text: outcome.context, limit: handler.additionalContextLimit });
        }
        if (outcome.updatedInput !== undefined) updatedInput = outcome.updatedInput;
        if (outcome.stopped) stopped = true;
        if (outcome.blocked) {
          blocked = true;
          failureOnly = false;
          reason = outcome.reason !== "" ? outcome.reason : reason;
          // Keep evaluating: later handlers can still contribute context, which the
          // caller drops for a blocked call (dropping beats injecting into a veto).
        }
      }
    }

    return {
      blocked,
      failureOnly: blocked && failureOnly,
      stopped,
      reason,
      context: blocked ? "" : contexts.join("\n\n"),
      contextItems: blocked ? [] : contextItems,
      ...(updatedInput === undefined ? {} : { updatedInput }),
    };
  }

  /** Queue hook context on the calling session's injector, keeping each handler's own inline cap. */
  function queueContext(sessionId: string, result: HandlerRunResult): void {
    const { queue } = stateFor(sessionId);
    for (const item of result.contextItems) queue.add(item.text, item.limit);
  }

  if (options.allowCommands === "all") {
    warn("SessionStart", "all", "trust_all", 'allowCommands "all": every command handler runs without a hash check');
  }
  for (const event of ["UserPromptSubmit", "Stop"] as const) {
    for (const definition of definitions(event)) {
      if (definition.matcher !== undefined) {
        warn(event, definition.matcher, "matcher_ignored", `${event} hooks have no matcher subject; the matcher is ignored`, true);
      }
    }
  }

  if (configured("PreToolUse") || configured("PostToolUse")) {
    // A literal tool matcher that names no registered tool (nor a Claude alias of one) guards nothing: say so once.
    // Tools are listable only after setup, so the check runs on the first run.
    let checked = false;
    prism.hooks.on("run.started", () => {
      if (checked) return;
      checked = true;
      const known = new Set(prism.tools.list().flatMap((tool) => toolMatchNames(tool.name)));
      for (const event of ["PreToolUse", "PostToolUse"] as const) {
        for (const definition of definitions(event)) {
          for (const name of literalAlternatives(definition.matcher) ?? []) {
            if (known.has(name)) continue;
            warn(event, name, "matcher_matches_nothing", `${event} matcher ${JSON.stringify(name)} names no registered tool`, true);
          }
        }
      }
    });
  }

  if (configured("SessionStart")) {
    prism.hooks.on("session.opened", async (event, context) => {
      const source = event.restored ? "resume" : "startup";
      const started = await runHandlers(
        "SessionStart",
        [source],
        {
          event: "SessionStart",
          sessionId: event.sessionId,
          runId: event.runId,
          payload: { source },
        },
        context.signal,
      );
      if (started.context !== "") queueContext(event.sessionId, started);
    });
  }

  if (configured("UserPromptSubmit")) {
    prism.hooks.on("run.input", async (messages, context) => {
      const result = await runHandlers(
        "UserPromptSubmit",
        undefined,
        {
          event: "UserPromptSubmit",
          sessionId: context.sessionId,
          runId: context.runId,
          payload: { prompt: messageText(messages) },
        },
        context.signal,
      );
      if (result.context !== "") queueContext(context.sessionId, result);
      // `run.input` is a transform: a blocking handler rejects the run instead of returning a decision.
      return result.blocked ? context.reject(result.reason !== "" ? result.reason : "blocked by UserPromptSubmit hook") : undefined;
    });
  }

  if (configured("PreToolUse")) {
    // The kernel re-runs `tool.call` on the rewritten arguments (plan 177 Task 2) and re-gates an approved call on
    // resume. Replay a decision only for the same call and the arguments it answered (or its own rewrite), so the
    // external handler runs (and its context queues) once; changed arguments run the handlers again.
    prism.hooks.on("tool.call", async (call, context) => {
      const state = stateFor(call.sessionId);
      if (configured("PostToolUse")) state.callArguments.put(call.callId, call.args);
      const args = canonicalJson(call.args);
      const cached = state.preToolUse.get(call.callId);
      if (cached !== undefined && (cached.input === args || cached.output === args)) return cached.decision;
      state.preToolUse.delete(call.callId);
      const result = await runHandlers(
        "PreToolUse",
        toolMatchNames(call.name),
        {
          event: "PreToolUse",
          sessionId: call.sessionId,
          runId: call.runId,
          payload: { tool_name: call.name, tool_input: call.args, tool_use_id: call.callId },
        },
        context.signal,
      );
      if (result.blocked) {
        const decision: ToolCallDecision = { deny: result.reason !== "" ? result.reason : `blocked by PreToolUse hook for ${call.name}` };
        state.preToolUse.put(call.callId, { input: args, decision });
        return decision;
      }
      queueContext(call.sessionId, result);
      if (result.updatedInput !== undefined) {
        const rewrite = result.updatedInput as JsonObject;
        const decision: ToolCallDecision = { rewrite };
        state.preToolUse.put(call.callId, { input: args, output: canonicalJson(rewrite), decision });
        return decision;
      }
      return undefined;
    });
  }

  if (configured("PostToolUse")) {
    prism.hooks.on("tool.result", async (result, context) => {
      const decision = await runHandlers(
        "PostToolUse",
        toolMatchNames(result.name),
        {
          event: "PostToolUse",
          sessionId: context.sessionId,
          runId: context.runId,
          payload: {
            tool_name: result.name,
            tool_input: sessions.get(context.sessionId)?.callArguments.get(result.toolCallId) ?? {},
            tool_response: resultSummary(result),
            tool_use_id: result.toolCallId,
          },
        },
        context.signal,
      );
      if (decision.context !== "") queueContext(context.sessionId, decision);
      if (decision.blocked) {
        // `tool.result` is a transform: withhold the raw result by returning an error result.
        return {
          toolCallId: result.toolCallId,
          name: result.name,
          error: { message: decision.reason !== "" ? decision.reason : `blocked by PostToolUse hook for ${result.name}` },
        };
      }
      return undefined;
    });
  }

  if (configured("Stop")) {
    prism.hooks.on(
      "run.end",
      async (payload: RunEndPayload, context) => {
        const result = await runHandlers(
          "Stop",
          undefined,
          {
            event: "Stop",
            sessionId: payload.sessionId,
            runId: payload.runId,
            payload: { stop_hook_active: payload.continuations > 0, turn: payload.turn },
          },
          context.signal,
        );
        // Codex: on Stop, `continue: false` wins over every continuation decision.
        if (result.stopped) return undefined;
        if (result.blocked) {
          // A failing Stop hook would fail again on every end: continue once per run, then let the run end.
          if (result.failureOnly) {
            const state = stateFor(payload.sessionId);
            if (state.failureContinued.has(payload.runId)) return undefined;
            if (state.failureContinued.size >= 128) state.failureContinued.clear();
            state.failureContinued.add(payload.runId);
          }
          return { continue: { reason: result.reason !== "" ? result.reason : "blocked by Stop hook" } };
        }
        if (result.context !== "") return { continue: { reason: "additional context from Stop hook", steer: result.context } };
        return undefined;
      },
      { id: "Stop" },
    );
  }

  if (configured("SessionStart") || configured("UserPromptSubmit") || configured("PreToolUse") || configured("PostToolUse")) {
    // `additionalContext` queued by any handler reaches the next turn as a system message at
    // the stable-prefix boundary, ahead of the dynamic transcript.
    prism.hooks.on(
      "context.build",
      async (draft, context) => {
        const instructions = (await sessions.get(context.sessionId)?.queue.drain()) ?? "";
        if (instructions === "") return undefined;
        const boundary = draft.messages.findIndex((message) => message.role !== "system");
        const at = boundary === -1 ? draft.messages.length : boundary;
        return {
          ...draft,
          messages: [
            ...draft.messages.slice(0, at),
            { id: `hooks-json:ctx:${at}`, role: "system", content: [{ type: "text", text: instructions }] },
            ...draft.messages.slice(at),
          ],
        };
      },
      { id: "context" },
    );
  }

  if (configured("PreToolUse") || configured("PostToolUse")) {
    // A settled call (any status) releases its cached decision and arguments. A suspended call has not
    // settled, so an in-process resume still replays its decision without re-running the hook.
    prism.hooks.on("tool.completed", (event) => {
      const state = sessions.get(event.sessionId);
      const callId = event.toolCallId ?? event.result.toolCallId;
      state?.preToolUse.delete(callId);
      state?.callArguments.delete(callId);
    });
  }

  // `session.closed` releases everything the session held.
  prism.hooks.on("session.closed", (event) => {
    sessions.delete(event.sessionId);
  });
}
