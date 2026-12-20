import type { Decision } from "@arnilo/prism";
import { sessionIndex } from "../host/store.js";
import type { AgentName, ResumeArgs } from "./args.js";
import { UsageError } from "./args.js";
import type { LineIO } from "./jsonl.js";
import { streamToExit } from "./run.js";
import { openAgent, type RunDeps, withAgent } from "./with-agent.js";

function outcome(value: "allow" | "deny"): Decision["outcome"] {
  return value === "allow" ? "allow_once" : "reject_once";
}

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

/** Resume a suspended session from the same SQLite file. Decisions are `allow` or `deny` on the CLI. */
export async function resumeCommand(args: ResumeArgs, io: LineIO, deps: RunDeps = {}): Promise<number> {
  let name: AgentName | undefined;
  return withAgent(
    args,
    io,
    deps,
    async ({ config }) => {
      name = args.agent ?? (await namedAgent(config.storePath, args.session));
      if (name === undefined) throw new UsageError("resume needs --agent or a session actor");
      return openAgent(name, config, deps);
    },
    async ({ agent, signal }) => {
      const session = await agent.session({ id: args.session });
      const decisions: Decision[] = args.decisions.map((item) => ({ approvalId: item.approvalId, outcome: outcome(item.outcome) }));
      return streamToExit(io, session.resume(decisions, { signal }), agent, name as AgentName, session);
    },
  );
}
