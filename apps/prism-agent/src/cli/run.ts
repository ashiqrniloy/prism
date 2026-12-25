import type { Agent, AgentEvent, Session } from "@arnilo/prism";
import { type JsonlWriter, runHostCommand, streamRun } from "@arnilo/prism-hosts/cli";
import { configFile, type HostIO, openAgent, prismAgentExitLine, type RunDeps, readHostConfig } from "./agents.js";
import type { AgentName, RunArgs } from "./args.js";
import { type CitationVerdict, exitCode, verdictOf } from "./exit-codes.js";

export { configFile, type HostIO, openAgent, type RunDeps, readHostConfig } from "./agents.js";

/**
 * Write each event as it arrives (waiting on a full pipe), then the exit code. A research run that
 * ended `completed` or `stopped` is checked by `research.verify`, so a failed citation verdict exits 4.
 */
export async function streamToExit(
  out: Pick<JsonlWriter, "write">,
  events: AsyncIterable<AgentEvent>,
  agent: Agent,
  name: AgentName,
  session: Session,
): Promise<number> {
  const terminal = await streamRun(out, events);
  const verify: CitationVerdict | undefined =
    name === "research" && (terminal === "completed" || terminal === "stopped")
      ? verdictOf(await agent.commands.run("research.verify", {}, { session }))
      : undefined;
  return exitCode(terminal, verify);
}

/** One prompt, each session event written as it arrives. No host redactor and no reshaping. */
export async function runCommand(args: RunArgs, io: HostIO, deps: RunDeps = {}): Promise<number> {
  return runHostCommand({
    out: io.out,
    err: (text) => io.writeError(text),
    signalSource: deps.signals,
    exit: deps.exit,
    exitLine: prismAgentExitLine,
    open: async () => {
      const config = await readHostConfig(configFile(args, deps.cwd ?? process.cwd()));
      return openAgent(args.agent, config, deps);
    },
    body: async ({ agent, signal, out }) => {
      const session = await agent.session({
        ...(args.session === undefined ? {} : { id: args.session, create: true }),
        actor: { kind: "prism", agent: args.agent },
      });
      return streamToExit(out, session.stream(args.prompt, { signal }), agent, args.agent, session);
    },
  });
}
