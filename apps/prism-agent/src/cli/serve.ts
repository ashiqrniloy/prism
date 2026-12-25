import { runHostCommand } from "@arnilo/prism-hosts/cli";
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import type { ServeHost } from "../host/serve.js";
import { startServeHost } from "../host/serve.js";
import { configFile, type HostIO, mockPackages, prismAgentExitLine, type RunDeps, readHostConfig } from "./agents.js";
import type { ServeArgs } from "./args.js";

export interface ServeDeps extends RunDeps {
  /** Where `env:` key refs resolve. Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Test seam: resolve to stop serving. Default: the first SIGTERM or SIGINT. */
  readonly stopped?: Promise<void>;
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

interface ServeHandle {
  readonly host: ServeHost;
  dispose(): Promise<void>;
}

/** Serve the reference agents over AG-UI until SIGTERM/SIGINT, then close the listener and dispose the agents. */
export async function serveCommand(args: ServeArgs, io: HostIO, deps: ServeDeps = {}): Promise<number> {
  const lifecycle = createHostLifecycle();
  return runHostCommand<ServeHandle>({
    out: io.out,
    lifecycle,
    err: (text) => io.writeError(text),
    signalSource: deps.signals,
    exit: deps.exit,
    onSignal: "stop",
    exitLine: prismAgentExitLine,
    open: async () => {
      const config = await readHostConfig(configFile(args, deps.cwd ?? process.cwd()));
      const packages = [...(deps.packages ?? []), ...(await mockPackages())];
      const host = await startServeHost(config, {
        ...(packages.length === 0 ? {} : { packages }),
        ...(args.port === undefined ? {} : { port: args.port }),
        ...(deps.env === undefined ? {} : { env: deps.env }),
        lifecycle,
      });
      io.writeError(`prism-agent serve listening on http://${host.hostname}:${host.port} (routes: /ag-ui/<agent>)`);
      return { host, dispose: () => host.close() };
    },
    body: async ({ agent, signal }) => {
      await (deps.stopped ?? aborted(signal));
      await agent.host.close();
      return 0;
    },
  });
}
