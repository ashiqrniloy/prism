/**
 * Live check of the Anthropic provider on Fable, Opus, Sonnet and Haiku: text, thinking, tool loop,
 * structured output, abort, error, and prompt-cache hit. Spends a few cents per run.
 *
 *   cd packages/providers/anthropic && bun scripts/live-models.ts
 *
 * Key: ANTHROPIC_API_KEY from the environment, else from $PRISM_LIVE_ENV_FILE (default
 * ~/.config/prism/live.env). The key is never printed. PRISM_LIVE_ANTHROPIC_FAMILIES=haiku,sonnet narrows
 * the run; PRISM_LIVE_ANTHROPIC_<FAMILY>_MODEL=<id> pins a model id instead of discovery.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelConfig, ProviderEvent, ProviderRequest, Usage } from "@arnilo/prism";
import { collectProviderEvents } from "@arnilo/prism/provider-kit";
import { executeProviderLiveScenarios } from "@arnilo/prism/testing";
import { anthropicModels, createAnthropicProvider, listAnthropicModels } from "../src/index.js";

const ENV_FILE = process.env.PRISM_LIVE_ENV_FILE ?? join(process.env.HOME ?? homedir(), ".config", "prism", "live.env");
if (!process.env.ANTHROPIC_API_KEY) {
  try {
    for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
      const m = /^(?:export\s+)?ANTHROPIC_API_KEY=(.*)$/.exec(line.trim());
      if (m) process.env.ANTHROPIC_API_KEY = (m[1] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
    }
  } catch {
    // No readable env file: fall back to the process environment.
  }
}
const key = process.env.ANTHROPIC_API_KEY;
if (!key) {
  console.error(`No ANTHROPIC_API_KEY in the environment or ${ENV_FILE}. Add a line:\n  ANTHROPIC_API_KEY=sk-ant-...`);
  process.exit(2);
}

const FAMILIES = (process.env.PRISM_LIVE_ANTHROPIC_FAMILIES ?? "fable,opus,sonnet,haiku").split(",").map((s) => s.trim());
const apiKeySource = async () => key;
const provider = createAnthropicProvider({ apiKey: apiKeySource });
const secrets = [key];

// Discovery: newest model of each family from the Models API; the offline catalog is the fallback.
const discovered = await listAnthropicModels({ apiKey: apiKeySource }).catch((error: Error) => {
  console.warn(`models() failed (${error.message}); using the offline catalog`);
  return [] as ModelConfig[];
});
const pool = [...(discovered ?? []), ...anthropicModels];
console.log(`Models API returned ${discovered?.length ?? 0} model(s): ${(discovered ?? []).map((m) => m.model).join(", ")}`);

const prefix = `${Math.random().toString(36).slice(2)} (run nonce, makes turn 1 a cache write)\n${"Memory is the residue of thought. We remember what we think about, not what we merely see. Retrieval re-weaves the trace; spacing widens the window in which a trace survives. ".repeat(220)}`;

function sumUsage(events: readonly ProviderEvent[]): Usage | undefined {
  return events.find((e) => e.type === "usage")?.usage;
}

async function cacheProbe(model: ModelConfig) {
  const turn = (label: string): ProviderRequest => ({
    model,
    messages: [
      { role: "system", content: [{ type: "text", text: prefix }] },
      { role: "user", content: [{ type: "text", text: `Reply with exactly the word: ${label}` }] },
    ],
    options: { sessionId: `live-cache-${model.model}`, cache: { breakpoints: [{ location: "system_prompt" }] } },
  });
  const u1 = sumUsage(await collectProviderEvents(provider, turn("one")));
  const u2 = sumUsage(await collectProviderEvents(provider, turn("two")));
  if (!u1?.cacheWriteTokens) throw new Error(`turn 1 wrote no cache (usage ${JSON.stringify(u1)})`);
  if (!u2?.cacheReadTokens) throw new Error(`turn 2 read no cache (usage ${JSON.stringify(u2)})`);
  if ((u2.inputTokens ?? 0) < u2.cacheReadTokens) throw new Error("inputTokens < cacheReadTokens");
  return `write ${u1.cacheWriteTokens}, read ${u2.cacheReadTokens}, input ${u2.inputTokens}`;
}

async function thinkingProbe(model: ModelConfig) {
  const events = await collectProviderEvents(provider, {
    model,
    messages: [{ role: "user", content: [{ type: "text", text: "What is 17 * 24? Think it through, then answer with the number." }] }],
    options: { sessionId: `live-think-${model.model}`, compat: { thinking: true, reasoning_effort: "low" } },
  });
  const last = events.at(-1);
  if (last?.type !== "done") throw new Error(`ended with ${last?.type}`);
  const kinds = new Set(events.map((e) => e.type));
  return `events: ${[...kinds].join(",")}`;
}

const scenario = (model: ModelConfig, name: "text" | "tool-loop" | "structured-output" | "abort" | "error") => async () => {
  await executeProviderLiveScenarios({
    provider,
    routes: { anthropic: model },
    secrets,
    scenarios: [name],
  });
};

const steps = (model: ModelConfig) => ({
  text: scenario(model, "text"),
  thinking: () => thinkingProbe(model),
  "tool-loop": scenario(model, "tool-loop"),
  structured: scenario(model, "structured-output"),
  abort: scenario(model, "abort"),
  error: scenario(model, "error"),
  cache: () => cacheProbe(model),
});

const rows: { model: string; step: string; ok: boolean; note: string }[] = [];
for (const family of FAMILIES) {
  const pinned = process.env[`PRISM_LIVE_ANTHROPIC_${family.toUpperCase()}_MODEL`];
  const model = pinned
    ? (pool.find((m) => m.model === pinned) ?? ({ ...(anthropicModels[0] as ModelConfig), model: pinned } as ModelConfig))
    : pool.find((m) => m.model.includes(family));
  if (!model) {
    rows.push({ model: family, step: "resolve", ok: false, note: "no model of this family" });
    continue;
  }
  console.log(`\n== ${model.model} ==`);
  for (const [step, run] of Object.entries(steps(model))) {
    try {
      const detail = await run();
      const note = typeof detail === "string" ? detail : "";
      rows.push({ model: model.model, step, ok: true, note });
      console.log(`  ok   ${step} ${note}`);
    } catch (error) {
      const note = String((error as Error).message ?? error)
        .replaceAll(key, "[redacted]")
        .slice(0, 300);
      rows.push({ model: model.model, step, ok: false, note });
      console.log(`  FAIL ${step}: ${note}`);
    }
  }
}

const failed = rows.filter((r) => !r.ok);
console.log(`\n${rows.length - failed.length}/${rows.length} steps passed`);
process.exit(failed.length ? 1 : 0);
