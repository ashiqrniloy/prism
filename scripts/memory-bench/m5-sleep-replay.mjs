/**
 * Plan 221 Task 7 follow-up (gate M-5 miss investigation): one sleep on copies of the gate's kept persona stores, with
 * every job's `detail` (reason counts, no note text). It reads the `no-sleep` arm's stores by default: six sessions
 * of Rehearsal's writes that no sleep has read, so one sleep shows what Sleep makes of them on this checkout.
 *
 *   bun scripts/memory-bench/m5-sleep-replay.mjs --stores .cache/memory-bench/221/keep --jobs conflicts --offline
 *   bun scripts/memory-bench/m5-sleep-replay.mjs --stores .cache/memory-bench/221/keep --jobs semanticize,procedures
 *
 * `--offline` answers every model call with "nothing" (conflicts: no pair judged), so duplicate merges are counted
 * at no cost. Live runs use Claude Haiku 5.5 through the live env file (a diagnostic, outside the campaign journal).
 * The copies live in a temp directory and are removed; the kept stores are never written.
 */
import { Database } from "bun:sqlite";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createAgent, createMemorySessionStore, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { mockProvider } from "@arnilo/prism/testing";
import memorySystem from "@arnilo/prism-memory-system";
import { liveProviders, loadEnv, refOf } from "./run.mjs";
import { M5_LEG } from "./sleep-gate.mjs";

const { values } = parseArgs({
  options: {
    stores: { type: "string" },
    arm: { type: "string", default: "no-sleep" },
    jobs: { type: "string", default: "conflicts" },
    offline: { type: "boolean", default: false },
    limit: { type: "string" },
    out: { type: "string" },
  },
});
if (!values.stores) throw new Error("MemoryBenchArguments: --stores <keep dir> is required");
const jobs = values.jobs.split(",").filter(Boolean);

async function storesOf(dir, arm) {
  const out = [];
  for (const sub of [join(dir, "m41", arm), join(dir, arm)]) {
    const names = await readdir(sub).catch(() => []);
    for (const name of names.filter((name) => name.endsWith(".sqlite")).sort()) out.push(join(sub, name));
  }
  return values.limit ? out.slice(0, Number(values.limit)) : out;
}

const temp = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "m5-replay-"));
let model;
let providers;
let live;
if (values.offline) {
  model = { provider: "mock", model: "sleep", limits: { contextWindow: 200_000, maxOutputTokens: 4096 } };
  providers = mockProvider([[providerTextDelta('{"pairs":[],"notes":[],"procedure":null}'), providerDone()]]);
} else {
  loadEnv();
  live = await liveProviders([refOf(M5_LEG.answer)], join(temp, "wire"), { catalogPacing: true, maxOutputTokens: 4096 });
  model = live.models.get(M5_LEG.answer);
  providers = providerPackage("m5-replay", live.providers);
}

const totals = { stores: 0, projects: 0, passes: 0, failed: 0, calls: 0, inputTokens: 0, outputTokens: 0, jobs: {} };
const add = (into, from) => {
  for (const [key, value] of Object.entries(from ?? {})) {
    if (typeof value === "number") into[key] = (into[key] ?? 0) + value;
    else if (value && typeof value === "object") add((into[key] ??= {}), value);
  }
};
try {
  for (const source of await storesOf(values.stores, values.arm)) {
    totals.stores += 1;
    const dir = join(temp, `s${totals.stores}`);
    await mkdir(join(dir, "root"), { recursive: true });
    await mkdir(join(dir, "memory"), { recursive: true });
    const path = join(dir, "memory", "notes.sqlite");
    await cp(source, path);
    const db = new Database(path, { readonly: true });
    const scopes = db
      .query("select distinct tenant_id as tenant, resource_id as resource from semantic_memory where resource_id like 'projects/%'")
      .all();
    db.close();
    for (const { tenant, resource } of scopes) {
      totals.projects += 1;
      const agent = await createAgent({
        model,
        compaction: false,
        packages: [
          providers,
          memorySystem({
            ltm: {
              preset: "conversational",
              exchanges: { steps: true },
              triggers: true,
              tools: { root: join(dir, "memory") },
              store: { sqlite: { path } },
              scopes: { tenantId: tenant, project: { id: resource.slice("projects/".length), root: join(dir, "root") } },
            },
            sleep: {},
          }),
        ],
        slots: { store: createMemorySessionStore() },
      });
      try {
        const out = await agent.commands.run("memory:sleep", { jobs });
        totals.passes += 1;
        if (out?.ok !== true) {
          totals.failed += 1;
          continue;
        }
        totals.calls += Number(out.calls ?? 0);
        totals.inputTokens += Number(out.usage?.inputTokens ?? 0);
        totals.outputTokens += Number(out.usage?.outputTokens ?? 0);
        for (const [name, job] of Object.entries(out.jobs ?? {})) {
          const { read, written, rejected, calls, detail } = job;
          add((totals.jobs[name] ??= {}), { read, written, rejected, calls, detail });
        }
      } finally {
        await agent.dispose();
      }
    }
    process.stderr.write(`${totals.stores} stores, ${totals.calls} calls\n`);
  }
} finally {
  await live?.close?.();
  await rm(temp, { recursive: true, force: true });
}
const body = { kind: "221-m5-sleep-replay", arm: values.arm, jobs, offline: values.offline, ...totals };
if (values.out) await writeFile(values.out, `${JSON.stringify(body, null, 2)}\n`);
console.log(JSON.stringify(body, null, 2));
// The live providers keep proxy handles open; the report is written, so end the process.
process.exit(0);
