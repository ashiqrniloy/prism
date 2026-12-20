import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Agent, type PackageInstance, type RunLimits, resolveContainedPathSync } from "@arnilo/prism";
import { type HostConfig, loadHostConfig } from "../host/config.js";
import { HostStartError, startAgent } from "../host/start.js";
import { loadAgent, mockPackages } from "./agents.js";
import type { AgentName } from "./args.js";
import { UsageError } from "./args.js";
import { signalExitCode } from "./exit-codes.js";
import { exitLine, type LineIO, writeEvent } from "./jsonl.js";

/** Where SIGINT/SIGTERM arrive. `process` by default; tests pass an `EventEmitter`. */
export interface SignalSource {
  on(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

export interface RunDeps {
  readonly packages?: readonly PackageInstance[];
  readonly cwd?: string;
  /** Agent-wide ceilings, handed to the worker (the coding worker honours them). */
  readonly limits?: RunLimits;
  /** Default `process`. */
  readonly signals?: SignalSource;
  /** What a second signal calls. Default `process.exit`. */
  readonly exit?: (code: number) => void;
}

export function configFile(args: { readonly config?: string }, cwd: string): string {
  return args.config ?? join(cwd, "prism-agent.json");
}

export function readHostConfig(path: string): HostConfig {
  if (!existsSync(path) || !statSync(path).isFile()) throw new HostStartError(`prism-agent config must name a file: ${path}`);
  let config: HostConfig;
  try {
    config = loadHostConfig(path);
  } catch (error) {
    throw new HostStartError(error instanceof Error ? error.message : String(error), { cause: error });
  }
  const location = resolveContainedPathSync(path, { roots: [config.workspace], base: process.cwd(), mustExist: true });
  if (location.ok) {
    throw new HostStartError(
      `prism-agent config ${path} is inside the workspace ${config.workspace}; the agent can write it. Keep the host config outside the workspace.`,
    );
  }
  if (location.reason !== "outside_roots") {
    throw new HostStartError(`prism-agent cannot verify config ${path} is outside the workspace ${config.workspace} (${location.reason})`);
  }
  return config;
}

/** The named worker, with the caller's packages, the `PRISM_AGENT_MOCK` seam and the agent-wide limits. */
export async function openAgent(name: AgentName, config: HostConfig, deps: RunDeps = {}): Promise<Agent> {
  const packages = [...(deps.packages ?? []), ...(await mockPackages())];
  const create = await loadAgent(name);
  return startAgent(() =>
    create(config, { ...(packages.length === 0 ? {} : { packages }), ...(deps.limits === undefined ? {} : { limits: deps.limits }) }),
  );
}

export interface CommandScope {
  readonly config: HostConfig;
  readonly configPath: string;
  /** Aborted by the first SIGINT/SIGTERM. */
  readonly signal: AbortSignal;
  /** Run `close` when the command ends, last registered first. */
  defer(close: () => unknown): void;
}

export interface CommandContext extends CommandScope {
  readonly agent: Agent;
}

export interface WithAgentOptions {
  /**
   * `abort` (default): a signal aborts the run and the command exits 130/143.
   * `stop`: a signal only asks the body to finish; the body's own code stands (`schedule`).
   */
  readonly onSignal?: "abort" | "stop";
  /**
   * `stdout` (default): the exit line ends the JSONL stream. `stderr-once-open`: stdout belongs to a
   * protocol once the agent is open (`acp`), so later exit lines go to stderr.
   */
  readonly exitLineTo?: "stdout" | "stderr-once-open";
}

/**
 * The skeleton every command shares: read the config, open the agent, run `body` under one abort
 * signal tied to SIGINT/SIGTERM, write one `prism-agent.exit` line for every outcome, and release
 * the agent and every deferred handle. A second signal exits at once with the same code.
 */
export async function withAgent(
  args: { readonly config?: string },
  io: LineIO,
  deps: RunDeps,
  open: (scope: CommandScope) => Promise<Agent>,
  body: (context: CommandContext) => Promise<number>,
  options: WithAgentOptions = {},
): Promise<number> {
  const signals = deps.signals ?? process;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const controller = new AbortController();
  const closers: (() => unknown)[] = [];
  let signalled: number | undefined;
  let opened = false;
  const listener = (name: "SIGINT" | "SIGTERM") => () => {
    if (signalled !== undefined) {
      exit(signalled);
      return;
    }
    signalled = signalExitCode(name);
    controller.abort(new Error(`prism-agent received ${name}`));
  };
  const onInt = listener("SIGINT");
  const onTerm = listener("SIGTERM");
  signals.on("SIGINT", onInt);
  signals.on("SIGTERM", onTerm);
  let code: number;
  try {
    const configPath = configFile(args, deps.cwd ?? process.cwd());
    const config = readHostConfig(configPath);
    const scope: CommandScope = { config, configPath, signal: controller.signal, defer: (close) => closers.push(close) };
    const agent = await open(scope);
    closers.push(() => agent.dispose());
    opened = true;
    code = await body({ ...scope, agent });
  } catch (error) {
    if (error instanceof HostStartError || error instanceof UsageError) {
      io.writeError(error.message);
      code = 2;
    } else if (signalled !== undefined && options.onSignal !== "stop") {
      // The abort surfaced as a throw; the signal decides the code.
      code = signalled;
    } else {
      io.writeError(error instanceof Error ? error.message : String(error));
      code = 1;
    }
  }
  try {
    for (const close of closers.reverse()) {
      try {
        await close();
      } catch (error) {
        io.writeError(error instanceof Error ? error.message : String(error));
      }
    }
  } finally {
    signals.off("SIGINT", onInt);
    signals.off("SIGTERM", onTerm);
  }
  if (signalled !== undefined && options.onSignal !== "stop" && code !== 2) code = signalled;
  if (opened && options.exitLineTo === "stderr-once-open") io.writeError(JSON.stringify(exitLine(code)));
  else await writeEvent(io, exitLine(code));
  return code;
}
