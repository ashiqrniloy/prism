import type { Agent, AgentEvent } from "@arnilo/prism";
import { errorMessage } from "@arnilo/prism/util";
import type { HostLifecycle } from "@arnilo/prism-hosts/kit";
import { HOST_EXIT_CODES, type HostSignal, type HostTerminalStatus, signalExitCode, UsageError } from "./exit.js";
import { createJsonlWriter, type JsonlWriter } from "./jsonl.js";

/** Where process signals arrive. Defaults to `process`; tests pass an `EventEmitter`. */
export interface SignalSource {
  on(event: HostSignal, listener: () => void): unknown;
  off(event: HostSignal, listener: () => void): unknown;
}

/** Minimal agent handle managed by `runHostCommand`. */
export interface DisposableAgent {
  dispose(): unknown;
}

/** Scope passed to `open` so hosts can observe signals and register LIFO cleanup before `body` runs. */
export interface HostCommandScope {
  readonly signal: AbortSignal;
  /** Run `close` when the command ends, last registered first. */
  defer(close: () => unknown): void;
}

/** Context passed to `body` after `open` succeeds. */
export interface HostCommandContext<TAgent extends DisposableAgent = Agent> extends HostCommandScope {
  readonly agent: TAgent;
  readonly out: JsonlWriter;
}

/**
 * - `"abort"` (default): the first signal aborts the run and forces exit code 130/143 after dispose.
 * - `"stop"`: the first signal aborts `scope.signal` only; `body`'s return code stands (e.g. schedulers).
 */
export type HostSignalMode = "abort" | "stop";

/**
 * - `"stdout"` (default): write `exitLine` to `out` and flush.
 * - `"stderr-once-open"`: once `open` succeeds, stdout belongs to a protocol (e.g. ACP), so `exitLine` goes to `err`.
 */
export type HostExitLineTarget = "stdout" | "stderr-once-open";

export interface RunHostCommandOptions<TAgent extends DisposableAgent = Agent> {
  readonly open: (scope: HostCommandScope) => Promise<TAgent> | TAgent;
  readonly body: (context: HostCommandContext<TAgent>) => Promise<number> | number;
  readonly out?: JsonlWriter;
  readonly err?: NodeJS.WritableStream | ((text: string) => void);
  readonly signals?: readonly HostSignal[];
  readonly signalSource?: SignalSource;
  readonly onSignal?: HostSignalMode;
  readonly exitLineTo?: HostExitLineTarget;
  /** When provided, written as the final line for every outcome (to `out`, or `err` under `stderr-once-open`). */
  readonly exitLine?: (code: number) => unknown;
  /** Escape hatch invoked ONLY on a second signal while cleanup/abort is stuck. Defaults to `(code) => process.exit(code)`. */
  readonly exit?: (code: number) => void;
  /** Shared host lifecycle: the first signal starts its drain before the agent is disposed. */
  readonly lifecycle?: HostLifecycle;
}

function terminalOf(event: AgentEvent, current: HostTerminalStatus | undefined): HostTerminalStatus | undefined {
  if (event.type === "run.suspended") return "suspended";
  if (event.type === "run.failed") return "failed";
  if (event.type === "run.completed") return event.status;
  return current;
}

/** Write each event as a JSONL line and return the run's terminal status (or `undefined`). */
export async function streamRun(
  out: Pick<JsonlWriter, "write">,
  events: AsyncIterable<AgentEvent>,
): Promise<HostTerminalStatus | undefined> {
  let terminal: HostTerminalStatus | undefined;
  for await (const event of events) {
    await out.write(event);
    terminal = terminalOf(event, terminal);
  }
  return terminal;
}

function errorExitCode(error: unknown): number | undefined {
  if (error instanceof UsageError) return HOST_EXIT_CODES.usage;
  if (error instanceof Error) {
    if ((error as { code?: unknown }).code === "ERR_PRISM_HOST_CONFIG") return HOST_EXIT_CODES.usage;
    const explicit = (error as { exitCode?: unknown }).exitCode;
    if (typeof explicit === "number" && Number.isInteger(explicit)) return explicit;
  }
  return undefined;
}

/**
 * Shared CLI command lifecycle: installs signal listeners, opens the agent, runs `body` with a single
 * `AbortSignal` and LIFO `defer()` cleanup, disposes the agent in `finally`, writes the host's exit
 * line for every outcome, and returns the exit code.
 *
 * Normal and first-signal paths return the code without calling `process.exit` or mutating
 * `process.exitCode`. Only a second signal invokes `exit(code)`.
 */
export async function runHostCommand<TAgent extends DisposableAgent = Agent>(options: RunHostCommandOptions<TAgent>): Promise<number> {
  const signalSource = options.signalSource ?? process;
  const signalNames = [...new Set(options.signals ?? (["SIGINT", "SIGTERM"] as const))];
  const onSignal = options.onSignal ?? "abort";
  const exitLineTo = options.exitLineTo ?? "stdout";
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const out = options.out ?? createJsonlWriter();

  const writeErr = (text: string): void => {
    if (typeof options.err === "function") {
      options.err(text);
      return;
    }
    const stream = options.err ?? process.stderr;
    stream.write(text.endsWith("\n") ? text : `${text}\n`);
  };

  const controller = new AbortController();
  const closers: (() => unknown)[] = [];
  let signalled: number | undefined;
  let opened = false;
  let draining: Promise<unknown> | undefined;

  const listeners = signalNames.map((name) => {
    const listener = (): void => {
      if (signalled !== undefined) {
        exit(signalled);
        return;
      }
      signalled = signalExitCode(name);
      if (options.lifecycle !== undefined) draining = options.lifecycle.drain();
      controller.abort(new Error(`received ${name}`));
    };
    signalSource.on(name, listener);
    return { name, listener };
  });

  let code: number;
  try {
    const scope: HostCommandScope = {
      signal: controller.signal,
      defer: (close) => {
        closers.push(close);
      },
    };
    const agent = await options.open(scope);
    closers.push(() => agent.dispose());
    opened = true;
    code = await options.body({ agent, signal: controller.signal, out, defer: scope.defer });
  } catch (error) {
    const mapped = errorExitCode(error);
    if (mapped !== undefined) {
      writeErr(errorMessage(error));
      code = mapped;
    } else if (signalled !== undefined && onSignal !== "stop") {
      // The abort surfaced as a throw; the signal decides the exit code.
      code = signalled;
    } else {
      writeErr(errorMessage(error));
      code = HOST_EXIT_CODES.failed;
    }
  }

  try {
    if (draining !== undefined) {
      try {
        await draining;
      } catch (error) {
        writeErr(errorMessage(error));
      }
    }
    for (const close of closers.reverse()) {
      try {
        await close();
      } catch (error) {
        writeErr(errorMessage(error));
      }
    }
  } finally {
    for (const { name, listener } of listeners) {
      signalSource.off(name, listener);
    }
  }

  if (signalled !== undefined && onSignal !== "stop" && code !== HOST_EXIT_CODES.usage) {
    code = signalled;
  }

  if (options.exitLine !== undefined) {
    const line = options.exitLine(code);
    if (opened && exitLineTo === "stderr-once-open") {
      writeErr(JSON.stringify(line));
    } else {
      await out.write(line);
      await out.end();
    }
  } else if (options.out !== undefined && !(opened && exitLineTo === "stderr-once-open")) {
    await out.end();
  }

  return code;
}
