import { spawn } from "node:child_process";
import type { Agent } from "@arnilo/prism";
import { agentNode, defineWorkflow, fanOut, gateNode, humanGate, type WorkflowDefinition } from "@arnilo/prism-extensions/workflows";
import type { HostConfig } from "./config.js";

/** The four workers the build graph closes over. The host passes these factories' agents; it never loads a manifest. */
export interface BuildWorkers {
  readonly research: Agent;
  readonly coding: Agent;
  readonly external: Agent;
  readonly remote: Agent;
}

const SLICES = ["coding", "external", "remote"] as const;

function sliceAgent(workers: BuildWorkers, item: unknown): Agent {
  if (item === "coding" || item === "external" || item === "remote") return workers[item];
  throw new Error("prism-agent build slice is not a worker");
}

/** Default build-gate timeout: ten minutes. `gate.timeoutMs` overrides it. */
export const DEFAULT_GATE_TIMEOUT_MS = 600_000;

export type GateResult = { pass: true } | { pass: false; reason: string };

/** Kill the gate's whole process group (it is spawned detached), so a test runner's children go with it. */
function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
  } catch {
    // The process group may already be gone.
  }
}

/**
 * Exit 0 passes. A spawn error, a non-zero exit, the timeout or an abort is a failed gate; the graph's back edge owns
 * the retry. Runs asynchronously in the configured workspace, so the event loop (leases, ACP stdio) stays free.
 */
export function runGateCommand(config: HostConfig, signal?: AbortSignal): Promise<GateResult> {
  const command = config.gate?.command;
  if (command === undefined || command.length === 0) return Promise.resolve({ pass: false, reason: "gate_command_unset" });
  if (signal?.aborted) return Promise.resolve({ pass: false, reason: "aborted" });
  const timeoutMs = config.gate?.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled: string | undefined;
    const child = spawn(command[0]!, command.slice(1), {
      cwd: config.workspace,
      stdio: "ignore",
      detached: process.platform !== "win32",
    });
    const stop = (reason: string) => {
      if (settled !== undefined) return;
      settled = reason;
      killGroup(child.pid);
    };
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    const onAbort = () => stop("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (result: GateResult) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    child.once("error", () => finish({ pass: false, reason: settled ?? "exit_error" }));
    child.once("exit", (code) => {
      if (settled !== undefined) finish({ pass: false, reason: settled });
      else finish(code === 0 ? { pass: true } : { pass: false, reason: `exit_${code ?? "error"}` });
    });
  });
}

/**
 * One declarative graph (roadmap §2.12.13). No engine here: nodes, edges, and a fixed argv check.
 * `fanOut` leaves concurrency at `resolveMaxFanOut`'s default. The tests gate's back edge is the coding worker.
 */
export function buildWorkflow(config: HostConfig, workers: BuildWorkers): WorkflowDefinition {
  return defineWorkflow({
    id: "prism-agent.build",
    revision: "1",
    limits: { maxSupersteps: 24 },
    nodes: {
      brief: agentNode({ agent: workers.research, input: () => "Write the research brief." }),
      slices: fanOut({
        items: () => SLICES,
        route: (item) => agentNode({ agent: sliceAgent(workers, item), input: () => `Implement the ${String(item)} slice.` }),
      }),
      // `any`: the repair back edge is not an upstream this gate waits for on the first pass.
      tests: gateNode({
        activation: "any",
        check: (ctx) => runGateCommand(config, ctx.signal),
        onFail: "coding",
        maxIterations: 2,
      }),
      coding: agentNode({
        agent: workers.coding,
        activation: "any",
        input: () => "Fix the failing tests.",
      }),
      signoff: humanGate({
        request: { kind: "confirm", title: "Ship the change?" },
        onFail: "tests",
      }),
      report: agentNode({ agent: workers.research, input: () => "Write the report and cite the ledger." }),
    },
    edges: [
      ["brief", "slices"],
      ["slices", "tests"],
      ["tests", "coding"],
      ["coding", "tests"],
      ["tests", "signoff"],
      ["signoff", "tests"],
      ["signoff", "report"],
    ],
  });
}
