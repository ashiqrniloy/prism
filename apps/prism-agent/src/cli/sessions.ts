import { runHostCommand } from "@arnilo/prism-hosts/cli";
import { DEFAULT_OWNERSHIP, type HostConfig } from "../host/config.js";
import { sessionIndex } from "../host/store.js";
import { configFile, type HostIO, prismAgentExitLine, type RunDeps, readHostConfig } from "./agents.js";
import type { SessionsArgs } from "./args.js";

/** `prism-agent sessions [--agent <name>] [--suspended] [--limit <n>]`: one JSONL session summary per line. */
export async function sessionsCommand(args: SessionsArgs, io: HostIO, deps: RunDeps = {}): Promise<number> {
  let config!: HostConfig;
  return runHostCommand<{ dispose(): void }>({
    out: io.out,
    err: (text) => io.writeError(text),
    signalSource: deps.signals,
    exit: deps.exit,
    exitLine: prismAgentExitLine,
    open: async () => {
      config = await readHostConfig(configFile(args, deps.cwd ?? process.cwd()));
      return { dispose: () => {} };
    },
    body: async ({ defer, out }) => {
      const index = sessionIndex(config.storePath, { ownership: DEFAULT_OWNERSHIP });
      defer(() => index.close());
      const page = await index.list({
        ...(args.agent === undefined ? {} : { actorAgent: args.agent }),
        ...(args.suspended === true ? { suspended: true } : {}),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
      });
      for (const summary of page.items) await out.write(summary);
      return 0;
    },
  });
}
