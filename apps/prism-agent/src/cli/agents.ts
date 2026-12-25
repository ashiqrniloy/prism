import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Agent, type PackageInstance, type RunLimits, resolveContainedPathSync } from "@arnilo/prism";
import type { JsonlWriter, SignalSource } from "@arnilo/prism-hosts/cli";
import { type HostConfig, type HostDeps, loadHostConfig } from "../host/config.js";
import { HostStartError, startAgent } from "../host/start.js";
import type { AgentName } from "./args.js";

type Factory = (config: HostConfig, deps?: HostDeps) => Promise<Agent>;

export interface HostIO {
  readonly out: JsonlWriter;
  writeError(text: string): void;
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

export function prismAgentExitLine(code: number): { readonly type: "prism-agent.exit"; readonly code: number } {
  return { type: "prism-agent.exit", code };
}

export function configFile(args: { readonly config?: string }, cwd: string): string {
  return args.config ?? join(cwd, "prism-agent.json");
}

export async function readHostConfig(path: string): Promise<HostConfig> {
  if (!existsSync(path) || !statSync(path).isFile()) throw new HostStartError(`prism-agent config must name a file: ${path}`);
  let config: HostConfig;
  try {
    config = await loadHostConfig(path);
  } catch (error) {
    if (error instanceof HostStartError) throw error;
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

/**
 * One dynamic import per agent module, so `run --agent coding` does not load the research worker.
 * The specifiers are literals: the boundary gate rejects a non-literal import().
 */
export async function loadAgent(name: AgentName): Promise<Factory> {
  if (name === "coding") {
    const mod = await import("../host/coding.js");
    return mod.createCodingWorker;
  }
  if (name === "research") {
    const mod = await import("../host/research.js");
    return mod.createResearchWorker;
  }
  const mod = await import("../host/orchestrator.js");
  return mod.createOrchestrator;
}

/**
 * Fresh-process tests cannot share an in-memory mock provider. `PRISM_AGENT_MOCK` names a script
 * the scenarios seam registers. Unset on a real run.
 */
export async function mockPackages(): Promise<readonly PackageInstance[]> {
  const kind = process.env.PRISM_AGENT_MOCK;
  if (kind === undefined || kind.length === 0) return [];
  const seam = await import("../scenarios/mock-seam.js");
  return seam.mockPackages(kind);
}

/** The named worker, with the caller's packages, the `PRISM_AGENT_MOCK` seam and the agent-wide limits. */
export async function openAgent(name: AgentName, config: HostConfig, deps: RunDeps = {}): Promise<Agent> {
  const packages = [...(deps.packages ?? []), ...(await mockPackages())];
  const create = await loadAgent(name);
  return startAgent(() =>
    create(config, { ...(packages.length === 0 ? {} : { packages }), ...(deps.limits === undefined ? {} : { limits: deps.limits }) }),
  );
}
