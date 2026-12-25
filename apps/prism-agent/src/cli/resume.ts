import { runHostCommand, UsageError } from "@arnilo/prism-hosts/cli";
import { sessionIndex } from "../host/store.js";
import { configFile, type HostIO, openAgent, prismAgentExitLine, type RunDeps, readHostConfig } from "./agents.js";
import type { AgentName, ResumeArgs } from "./args.js";
import { streamToExit } from "./run.js";

async function namedAgent(storePath: string, sessionId: string): Promise<AgentName | undefined> {
  const index = sessionIndex(storePath);
  try {
    const actor = (await index.get(sessionId))?.actor?.agent;
    if (actor === "orchestrator" || actor === "coding" || actor === "research") return actor;
    return undefined;
  } finally {
    index.close();
  }
}

/** Resume a suspended session from the same SQLite file. Decisions are parsed by `@arnilo/prism-hosts/cli`. */
export async function resumeCommand(args: ResumeArgs, io: HostIO, deps: RunDeps = {}): Promise<number> {
  let name: AgentName | undefined;
  return runHostCommand({
    out: io.out,
    err: (text) => io.writeError(text),
    signalSource: deps.signals,
    exit: deps.exit,
    exitLine: prismAgentExitLine,
    open: async () => {
      const config = await readHostConfig(configFile(args, deps.cwd ?? process.cwd()));
      name = args.agent ?? (await namedAgent(config.storePath, args.session));
      if (name === undefined) throw new UsageError("resume needs --agent or a session actor");
      return openAgent(name, config, deps);
    },
    body: async ({ agent, signal, out }) => {
      const session = await agent.session({ id: args.session });
      return streamToExit(out, session.resume(args.decisions, { signal }), agent, name as AgentName, session);
    },
  });
}
