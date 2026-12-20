import { serveAcp } from "@arnilo/prism-hosts/acp";
import type { AcpArgs } from "./args.js";
import type { LineIO } from "./jsonl.js";
import { openAgent, type RunDeps, withAgent } from "./with-agent.js";

/** ACP over stdio only. The editor owns the other half of the stream, so a late exit line goes to stderr. */
export async function acpCommand(args: AcpArgs, io: LineIO, deps: RunDeps = {}): Promise<number> {
  return withAgent(
    args,
    io,
    deps,
    ({ config }) => openAgent(args.agent, config, deps),
    async ({ agent, signal, defer }) => {
      const server = serveAcp(agent, { stdio: true });
      defer(() => server.close());
      await Promise.race([
        server.closed,
        new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
      return 0;
    },
    { exitLineTo: "stderr-once-open" },
  );
}
