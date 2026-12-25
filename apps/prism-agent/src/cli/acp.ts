import { serveAcp } from "@arnilo/prism-hosts/acp";
import { runHostCommand } from "@arnilo/prism-hosts/cli";
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import { configFile, type HostIO, openAgent, prismAgentExitLine, type RunDeps, readHostConfig } from "./agents.js";
import type { AcpArgs } from "./args.js";

/** ACP over stdio only. The editor owns the other half of the stream, so a late exit line goes to stderr. */
export async function acpCommand(args: AcpArgs, io: HostIO, deps: RunDeps = {}): Promise<number> {
  const lifecycle = createHostLifecycle();
  return runHostCommand({
    out: io.out,
    lifecycle,
    err: (text) => io.writeError(text),
    signalSource: deps.signals,
    exit: deps.exit,
    exitLineTo: "stderr-once-open",
    exitLine: prismAgentExitLine,
    open: async () => {
      const config = await readHostConfig(configFile(args, deps.cwd ?? process.cwd()));
      return openAgent(args.agent, config, deps);
    },
    body: async ({ agent, signal, defer }) => {
      const server = serveAcp(agent, { stdio: true, lifecycle });
      defer(() => server.close());
      await Promise.race([
        server.closed,
        new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
      return 0;
    },
  });
}
