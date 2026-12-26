import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent } from "@arnilo/prism";
import { install } from "@arnilo/prism/manifest";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { createCodingWorker } from "../host/coding.js";
import type { HostConfig } from "../host/config.js";

export const MANIFEST_FIXTURE = "@acme/manifest-fixture";
export const FIXTURE_TOOL = "fixture_echo";

const MODEL = { provider: "mock", model: "m", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };

export interface ManifestPackageResult {
  readonly status: string;
  readonly toolResult: unknown;
  readonly source: string | undefined;
}

/** Writes a plain-JS package fixture that increments a global import marker and registers `fixture_echo`. */
export function writeManifestFixturePackage(dir: string, name = MANIFEST_FIXTURE): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", type: "module", exports: { ".": "./index.js" } }));
  writeFileSync(
    join(dir, "index.js"),
    `const m = globalThis;
m.__prismManifestFixtureImports = (m.__prismManifestFixtureImports ?? 0) + 1;
export default {
  name: ${JSON.stringify(name)},
  version: "1.0.0",
  requires: { api: 3 },
  capabilities: [],
  setup(prism) {
    prism.tools.register({
      name: ${JSON.stringify(FIXTURE_TOOL)},
      description: "Echoes a value from the manifest fixture.",
      parameters: { type: "object", properties: { value: { type: "string" } } },
      execute: async (args, context) => ({
        toolCallId: context.toolCallId,
        name: ${JSON.stringify(FIXTURE_TOOL)},
        value: \`fixture:\${args.value ?? ""}\`,
      }),
    });
  },
};
`,
  );
  return dir;
}

/** Installs a `file:` fixture into a temp workspace's project manifest, starts coding with `manifest.project: "trust"`, and runs one mock turn that calls its tool. */
export async function manifestPackage(root: string): Promise<ManifestPackageResult> {
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  const fixture = writeManifestFixturePackage(join(root, "fixture"));
  await install(`file:${fixture}`, { scope: "project", root: workspace });
  const config: HostConfig = {
    models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
    storePath: join(root, "sessions.db"),
    workspace,
    approval: "auto",
    allowUnsandboxedAuto: true,
    web: { backend: "obscura" },
    manifest: { project: "trust" },
  };
  const previousHome = process.env.PRISM_HOME;
  process.env.PRISM_HOME = home;
  let agent: Awaited<ReturnType<typeof createCodingWorker>>;
  try {
    agent = await createCodingWorker(config, {
      packages: [
        mockProvider([
          [providerToolCall(toolCallContent("c1", FIXTURE_TOOL, { value: "trusted" })), providerDone()],
          [providerTextDelta("done"), providerDone()],
        ]),
      ],
    });
  } finally {
    if (previousHome === undefined) delete process.env.PRISM_HOME;
    else process.env.PRISM_HOME = previousHome;
  }
  try {
    const session = await agent.session({ create: true });
    const events: AgentEvent[] = [];
    const pump = (async () => {
      for await (const event of session.subscribe()) events.push(event);
    })();
    const result = await session.run("call the fixture tool");
    await pump;
    const completed = events.find((event) => event.type === "tool.completed" && event.name === FIXTURE_TOOL);
    return {
      status: result.status,
      toolResult: completed?.type === "tool.completed" ? completed.result.value : undefined,
      source: agent.inspect().packages.find((pkg) => pkg.name === MANIFEST_FIXTURE)?.source,
    };
  } finally {
    await agent.dispose();
  }
}
