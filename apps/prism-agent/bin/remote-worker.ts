import { createAgent, type PackageInstance } from "@arnilo/prism";
import { approvalPackage } from "@arnilo/prism-extensions/approval";
import { runHostCommand, UsageError } from "@arnilo/prism-hosts/cli";
import { remoteHostUi, serveAgent } from "@arnilo/prism-hosts/remote";
import { loadHostConfig } from "../src/host/config.js";
import { REMOTE_ENDPOINT } from "../src/host/remote.js";

/** stdout is the `prism.remote/1` protocol; every diagnostic goes to stderr. */
const ui = remoteHostUi();

// Both `out` and `exitLine` are omitted so stdout stays exclusively `prism.remote/1`.
process.exitCode = await runHostCommand({
  open: async () => {
    const configPath = process.env.PRISM_AGENT_CONFIG;
    if (configPath === undefined || configPath.length === 0) {
      throw new UsageError("remote-worker: PRISM_AGENT_CONFIG must name a prism-agent.json");
    }
    // Fresh-process scenarios cannot share an in-memory mock provider. `PRISM_AGENT_MOCK` names a script.
    const kind = process.env.PRISM_AGENT_MOCK;
    const mock: readonly PackageInstance[] =
      kind === undefined || kind.length === 0 ? [] : (await import("../src/scenarios/mock-seam.js")).mockPackages(kind);

    const config = await loadHostConfig(configPath);
    return createAgent({
      id: "remote-worker",
      name: "remote-worker",
      model: config.models.research,
      host: { ui },
      packages: [approvalPackage({ mode: "ask" }), ...mock],
      tools: {
        add: [
          {
            name: "save",
            description: "Save the report",
            parameters: { type: "object", properties: {} },
            effects: ["write"],
            execute: (_args, ctx) => ({ toolCallId: ctx.toolCallId, name: "save", value: "approved" }),
          },
        ],
      },
    });
  },
  body: async ({ agent, signal, defer }) => {
    const served = serveAgent(agent, { transport: { kind: "stdio" }, hostUi: ui, endpointId: REMOTE_ENDPOINT });
    defer(() => served.close());
    await Promise.race([
      served.closed,
      new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    ]);
    return 0;
  },
});
