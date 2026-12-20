// Offline replay (not gate evidence): each FrontierMemory task's first main request against a copy of a learned store,
// with a scripted model. Prints which memory blocks the request carries and their item counts. Usage:
//   bun .diag/fm-replay.mjs <learned dir> [arm=RT]
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, createMemorySessionStore, definePackage, providerDone, providerTextDelta } from "@arnilo/prism";
import memorySystem from "@arnilo/prism-memory-system";
import { FRONTIERMEMORY_LIVE_TASKS } from "../scripts/memory-bench/external/frontiermemory/run.mjs";
import { FRONTIERMEMORY_PROJECT, frontierMemoryArmConfig, scopeLine, taskPhaseConfig } from "../scripts/memory-bench/external/frontiermemory/adapter.mjs";
import { SESSION_SCOPE } from "../scripts/memory-bench/work-outcome/memory-arms.mjs";

const [learned, arm = "RT"] = process.argv.slice(2);
const TASKS = join(process.env.HOME, ".cache/prism/frontiermemory/tasks-v1.2");
const out = {};
for (const task of FRONTIERMEMORY_LIVE_TASKS.map((t) => t.replace(/^.*\//, ""))) {
  const dir = mkdtempSync(join(tmpdir(), "fm-replay-"));
  cpSync(learned, dir, { recursive: true });
  const instruction = readFileSync(join(TASKS, task, "instruction.md"), "utf8");
  const requests = [];
  const provider = {
    id: "mock",
    async *generate(request) {
      if ((request.tools ?? []).length === 0) return yield providerDone();
      requests.push(request);
      yield providerTextDelta("Done.");
      yield providerDone();
    },
  };
  const config = taskPhaseConfig(frontierMemoryArmConfig(arm, { worker: "mock/worker" }));
  const scope = scopeLine(instruction);
  const ltmConfig = {
    ...structuredClone(config),
    ...(config.scope?.text === SESSION_SCOPE ? { scope: { ...config.scope, text: scope } } : {}),
    ltm: {
      ...structuredClone(config.ltm),
      tools: { root: join(dir, "memory") },
      store: { sqlite: { path: join(dir, "memory", "notes.sqlite") } },
      scopes: { tenantId: "frontiermemory", project: { id: FRONTIERMEMORY_PROJECT, root: join(dir, "project") } },
    },
  };
  const host = definePackage({ name: "@diag/host", version: "0.0.0", requires: { api: 2 }, setup(prism) { prism.providers.register(provider); } })();
  const agent = await createAgent({
    model: { provider: "mock", model: "main", limits: { contextWindow: 200_000, maxOutputTokens: 0 } },
    packages: [host, memorySystem(ltmConfig)],
    slots: { store: createMemorySessionStore() },
  });
  try {
    const session = await agent.session({ id: `replay-${task}`, create: true });
    await session.run(instruction);
  } finally {
    await agent.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
  const first = requests[0];
  const blocks = [
    ...(first?.context ?? []).map((b) => ({ where: "prefix", source: b.metadata?.source, ids: b.metadata?.itemIds ?? [], text: String(b.content) })),
    ...(first?.messages ?? []).flatMap((m) => (m.metadata?.contextBlocks ?? []).map((b) => ({ where: "tail", source: b.source, ids: b.itemIds ?? [], text: "" }))),
  ];
  out[task] = blocks.map((b) => ({ where: b.where, source: b.source, items: b.ids.length, ids: b.ids }));
  console.log(task.padEnd(48), blocks.map((b) => `${b.source}:${b.ids.length}`).join(" "));
  const primed = blocks.find((b) => b.source === "memory-priming");
  if (primed) console.log("    primed:", primed.text.split("\n").slice(1).map((l) => l.slice(0, 110)).join("\n            "));
}
if (process.env.OUT) (await import("node:fs")).writeFileSync(process.env.OUT, JSON.stringify(out, null, 2));
