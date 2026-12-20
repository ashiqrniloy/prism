// Offline (not gate evidence): replay one trial's memory.recall calls against a copy of the learned store with a
// scripted model, and measure what the model receives back (tool-result payload + text) and the confidence outcome.
//   bun .diag/fm-recall-replay.mjs <learned dir> <trajectory.json>
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, createMemorySessionStore, definePackage, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism";
import memorySystem from "@arnilo/prism-memory-system";
import { FRONTIERMEMORY_PROJECT, frontierMemoryArmConfig, taskPhaseConfig } from "../scripts/memory-bench/external/frontiermemory/adapter.mjs";

const [learned, trajectory] = process.argv.slice(2);
const calls = JSON.parse(readFileSync(trajectory, "utf8")).steps.flatMap((step) => (step.tool_calls ?? []).filter((c) => c.function_name === "memory.recall"));
const dir = mkdtempSync(join(tmpdir(), "fm-recall-"));
cpSync(learned, dir, { recursive: true });
const queue = calls.map((c, i) => toolCallContent(`r${i}`, "memory.recall", c.arguments));
const seen = [];
let seenTools = 0;
const provider = {
  id: "mock",
  async *generate(request) {
    if (!(request.tools ?? []).some((tool) => tool.name === "memory.recall")) return yield providerDone();
    const tools = request.messages.filter((message) => message.role === "tool");
    for (const message of tools.slice(seenTools)) for (const block of message.content) if (block.type === "tool_result" || block.type === "text") seen.push(block);
    seenTools = tools.length;
    const next = queue.shift();
    if (next) yield providerToolCall(next);
    else yield providerTextDelta("Done.");
    yield providerDone();
  },
};
const config = taskPhaseConfig(frontierMemoryArmConfig("RT", { worker: "mock/worker" }));
const host = definePackage({ name: "@diag/host", version: "0.0.0", requires: { api: 2 }, setup(prism) { prism.providers.register(provider); } })();
const agent = await createAgent({
  model: { provider: "mock", model: "main", limits: { contextWindow: 2_000_000, maxOutputTokens: 0 } },
  packages: [
    host,
    memorySystem({
      ...config,
      ltm: {
        ...structuredClone(config.ltm),
        tools: { root: join(dir, "memory") },
        store: { sqlite: { path: join(dir, "memory", "notes.sqlite") } },
        scopes: { tenantId: "frontiermemory", project: { id: FRONTIERMEMORY_PROJECT, root: join(dir, "project") } },
      },
    }),
  ],
  slots: { store: createMemorySessionStore() },
  limits: { maxTurns: 64 },
});
try {
  const session = await agent.session({ id: "recall-replay", create: true });
  await session.run("Build the word2vec pipeline.");
} finally {
  await agent.dispose();
  rmSync(dir, { recursive: true, force: true });
}
let total = 0;
for (const block of seen) {
  const payload = (block.type === "tool_result" ? (typeof block.result === "string" ? block.result : JSON.stringify(block.result ?? block.error ?? "")) : block.text) ?? "";
  total += payload.length;
  const conf = payload.match(/confidence[=":]+\s*"?(answer|partial|none)/)?.[1];
  if (block.type === "tool_result") console.log(`${block.type} chars=${payload.length} confidence=${conf}${payload.length < 300 ? ` ${payload}` : ""}`);
  else console.log(`  + text beside value chars=${payload.length}`);
}
console.log(`calls=${calls.length} total chars to the model=${total}`);
