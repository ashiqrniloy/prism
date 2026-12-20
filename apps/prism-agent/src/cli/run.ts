import type { Agent, AgentEvent, Session } from "@arnilo/prism";
import type { AgentName, RunArgs } from "./args.js";
import { type CitationVerdict, exitCode, type TerminalStatus, verdictOf } from "./exit-codes.js";
import { type LineIO, writeEvent } from "./jsonl.js";
import { openAgent, type RunDeps, withAgent } from "./with-agent.js";

export { configFile, openAgent, type RunDeps, readHostConfig } from "./with-agent.js";

function terminalOf(event: AgentEvent, current: TerminalStatus | undefined): TerminalStatus | undefined {
  if (event.type === "run.suspended") return "suspended";
  if (event.type === "run.failed") return "failed";
  if (event.type === "run.completed") return event.status;
  return current;
}

/**
 * Write each event as it arrives (waiting on a full pipe), then the exit code. A research run that
 * ended `completed` or `stopped` is checked by `research.verify`, so a failed citation verdict exits 4.
 */
export async function streamToExit(
  io: LineIO,
  events: AsyncIterable<AgentEvent>,
  agent: Agent,
  name: AgentName,
  session: Session,
): Promise<number> {
  let terminal: TerminalStatus | undefined;
  for await (const event of events) {
    await writeEvent(io, event);
    terminal = terminalOf(event, terminal);
  }
  const verify: CitationVerdict | undefined =
    name === "research" && (terminal === "completed" || terminal === "stopped")
      ? verdictOf(await agent.commands.run("research.verify", {}, { session }))
      : undefined;
  return exitCode(terminal, verify);
}

/** One prompt, each session event written as it arrives. No host redactor and no reshaping. */
export async function runCommand(args: RunArgs, io: LineIO, deps: RunDeps = {}): Promise<number> {
  return withAgent(
    args,
    io,
    deps,
    ({ config }) => openAgent(args.agent, config, deps),
    async ({ agent, signal }) => {
      const session = await agent.session({
        ...(args.session === undefined ? {} : { id: args.session, create: true }),
        actor: { kind: "prism", agent: args.agent },
      });
      return streamToExit(io, session.stream(args.prompt, { signal }), agent, args.agent, session);
    },
  );
}
