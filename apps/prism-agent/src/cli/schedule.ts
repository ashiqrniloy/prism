import type { Agent, PackageInstance } from "@arnilo/prism";
import { createCodingWorker } from "../host/coding.js";
import type { HostConfig } from "../host/config.js";
import { createExternalWorker } from "../host/external.js";
import { createOrchestrator } from "../host/orchestrator.js";
import { connectRemoteWorker } from "../host/remote.js";
import { createResearchWorker } from "../host/research.js";
import { clockFromEnv, createHostScheduler, SCHEDULE_OWNERSHIP } from "../host/schedule.js";
import { HostStartError, startAgent } from "../host/start.js";
import { mockPackages } from "./agents.js";
import type { ScheduleArgs } from "./args.js";
import type { LineIO } from "./jsonl.js";
import { type RunDeps, withAgent } from "./with-agent.js";

export interface ScheduleDeps extends RunDeps {
  /** Resolves when the process is told to stop. Default: the first SIGTERM or SIGINT. */
  readonly stopped?: Promise<void>;
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** The build graph's four workers. Only created when `schedule.build` is configured. */
async function buildAgents(
  config: HostConfig,
  configPath: string,
  research: Agent,
  packages: readonly PackageInstance[],
  defer: (close: () => unknown) => void,
): Promise<Agent> {
  if (config.external === undefined) throw new HostStartError("prism-agent schedule.build needs an external block");
  const deps = { ownership: SCHEDULE_OWNERSHIP, packages };
  const coding = await startAgent(() => createCodingWorker(config, { packages }));
  defer(() => coding.dispose());
  const external = await startAgent(() => createExternalWorker(config, { packages }));
  defer(() => external.dispose());
  const remote = await startAgent(() => connectRemoteWorker({ configPath }));
  defer(() => remote.dispose());
  const orchestrator = await startAgent(() => createOrchestrator(config, { ...deps, workers: { research, coding, external, remote } }));
  defer(() => orchestrator.dispose());
  return orchestrator;
}

/**
 * Runs the scheduler until signalled, then lets in-flight firings settle. Exit 0.
 * `PRISM_AGENT_CLOCK=file:<path>` swaps the clock for a shared fake one (scenarios only).
 */
export async function scheduleCommand(args: ScheduleArgs, io: LineIO, deps: ScheduleDeps = {}): Promise<number> {
  const packages = async () => [...(deps.packages ?? []), ...(await mockPackages())];
  return withAgent(
    args,
    io,
    deps,
    async ({ config }) => {
      if (config.schedule?.brief === undefined && config.schedule?.build === undefined) {
        throw new HostStartError("prism-agent config has no schedule.brief or schedule.build");
      }
      const listed = await packages();
      return startAgent(() =>
        createResearchWorker(config, { ownership: SCHEDULE_OWNERSHIP, ...(listed.length === 0 ? {} : { packages: listed }) }),
      );
    },
    async ({ agent: research, config, configPath, signal, defer }) => {
      const orchestrator =
        config.schedule?.build === undefined ? undefined : await buildAgents(config, configPath, research, await packages(), defer);
      const clock = clockFromEnv(process.env.PRISM_AGENT_CLOCK);
      const scheduler = await createHostScheduler(config, {
        research,
        ...(orchestrator === undefined ? {} : { orchestrator }),
        ...(clock === undefined ? {} : { clock }),
        onUpdate: (note) => io.writeError(note),
      });
      defer(() => scheduler.close());
      scheduler.start();
      await (deps.stopped ?? aborted(signal));
      await scheduler.stop();
      return 0;
    },
    { onSignal: "stop" },
  );
}
