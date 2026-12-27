#!/usr/bin/env bun
/**
 * Plan 223 Task 0.6 follow-up (owner, 2026-12-26): does the model heed a proven reminder shown at session start?
 *
 *   timeout 5400 bun scripts/memory-bench/work-outcome/start-check.mjs --stores <dir> --out <file.jsonl> --work <dir> [--offline]
 *
 * One session at a time, each on its own copy of a kept recurring-failure store (`full`, after its 18 sessions). The
 * session is the persona's last recurring one with the next session numbers, so no store has seen it. Two arms differ in
 * `ltm.triggers.startPairings` only: `full-start` (2) and `full-nostart` (false). The recorded rows call the first arm
 * `full`: 2 was the default when they ran, and is not now. No judges. The run stops itself at `--cap`
 * dollars (list prices). Rows carry ids, numbers and booleans only; a finished row is never run again. Store copies stay
 * under `--work`.
 */
import { appendFile, cp, mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createAgent } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { liveProviders, loadEnv, refOf } from "../run.mjs";
import { simulatorModel } from "./live.mjs";
import { m41HarnessPersonas } from "./m41-families.mjs";
import { createWorkPersona, RECURRING_FAILURE_FAMILY } from "./personas.mjs";
import { retryEmptyCompletions, runPersonaArm, scriptedUserMock, workOutcomeAgentMock } from "./run.mjs";

const MODEL = "bedrock/nvidia.nemotron-super-3-120b";
const USD = { input: 0.15 / 1e6, output: 0.65 / 1e6 };
const ARMS = ["full-start", "full-nostart"];
const REPEATS = 4;
const START = "Known failures (each followed its call before";
const flag = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? fallback : process.argv[at + 1];
};
const offline = process.argv.includes("--offline");
const stores = resolve(flag("stores"));
const out = flag("out");
// Absolute: the memory system resolves a relative store path elsewhere, and the session then runs on an empty store.
const work = join(resolve(flag("work")), `run-${Date.now()}`);
const cap = Number(flag("cap", "1.9"));

/** The persona's last recurring session, renumbered as the `n`th after its 18. */
function nextSession(persona, n) {
  const last = persona.schedule.at(-1);
  if (!last.rfOpportunity) throw new Error("StartCheck: the last session is not a recurring one");
  const ordinal = last.ordinal + n;
  const opening = last.opening.replace(`session ${last.ordinal}.`, `session ${ordinal}.`);
  if (opening === last.opening) throw new Error("StartCheck: the opening names no session number");
  return { ...last, ordinal, id: `${persona.id}/s${ordinal}`, opening };
}

const done = new Map(
  (await readFile(out, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((row) => [`${row.id}|${row.arm}`, row]),
);
const spentBefore = [...done.values()].reduce((sum, row) => sum + (row.runUsd ?? 0), 0);
const jobs = [];
for (let n = 1; n <= REPEATS; n++)
  for (const id of m41HarnessPersonas(RECURRING_FAILURE_FAMILY, "dev", "m41.1")) for (const arm of ARMS) jobs.push({ id, n, arm });
const todo = jobs.filter((job) => !done.has(`${job.id}/s${18 + job.n}|${job.arm}`)).slice(0, Number(flag("limit", "999")));

await mkdir(work, { recursive: true });
const usage = { input: 0, output: 0, calls: 0 };
const usd = () => usage.input * USD.input + usage.output * USD.output;
let live;
if (!offline) {
  loadEnv();
  live = await liveProviders([refOf(MODEL)], work, {
    catalogPacing: true,
    maxOutputTokens: 4096,
    beforeAttempt: async () => {
      if (spentBefore + usd() >= cap) throw new Error("StartCheckCap");
    },
  });
}
const model = live?.models.get(MODEL) ?? {
  provider: "mock",
  model: "work-outcome",
  limits: { contextWindow: 128000, maxOutputTokens: 4096 },
};
const base = live?.providers ?? [workOutcomeAgentMock({ calls: 0, inputTokens: 0 })];
/** Counts usage for the cap and, per session, whether the agent's first request held the start line. */
const watch = (providers, seen) =>
  providers.map((provider) =>
    Object.create(provider, {
      generate: {
        value: async function* (request, ...rest) {
          if ((request.tools ?? []).some((tool) => tool.name === "write_file")) {
            seen.requests += 1;
            if (seen.requests === 1) seen.start = JSON.stringify(request.messages).includes(START);
          }
          for await (const chunk of provider.generate(request, ...rest)) {
            if (chunk.type === "done") {
              const input = chunk.usage?.inputTokens ?? 0;
              const output = chunk.usage?.outputTokens ?? 0;
              usage.calls += 1;
              usage.input += input;
              usage.output += output;
              seen.usd += input * USD.input + output * USD.output;
            }
            yield chunk;
          }
        },
      },
    }),
  );

let cursor = 0;
let stopped = null;
async function worker() {
  while (cursor < todo.length && !stopped) {
    const job = todo[cursor++];
    if (spentBefore + usd() >= cap - 0.1) {
      stopped = "cap";
      return;
    }
    const seen = { requests: 0, start: false, usd: 0 };
    const persona = createWorkPersona(RECURRING_FAILURE_FAMILY, Number(job.id.slice(2)), { harness: "m41.1" });
    const session = nextSession(persona, job.n);
    const root = join(work, `${job.id}-${job.n}-${job.arm}`);
    const memory = join(root, `${persona.id}-${job.arm}`, "memory");
    await mkdir(memory, { recursive: true });
    await cp(join(stores, `${job.id}.sqlite`), join(memory, "notes.sqlite"));
    const providers = watch(base, seen);
    const simulatorAgent = await createAgent({
      model: live
        ? simulatorModel(model)
        : { provider: "mock-user", model: "scripted-user", limits: { contextWindow: 128000, maxOutputTokens: 1024 } },
      compaction: false,
      retry: false,
      packages: [providerPackage("start-check-simulator", live ? retryEmptyCompletions(providers) : [scriptedUserMock()])],
    });
    let actions = [];
    try {
      const result = await runPersonaArm({
        persona: { ...persona, schedule: [session] },
        arm: job.arm,
        providers,
        model,
        simulatorAgent,
        offline,
        temp: root,
        onSession: ({ env }) => {
          actions = [...env.actions];
        },
        ...(live ? { workers: { worker: MODEL, workerSpec: model } } : {}),
        anyWrongAction: true,
      });
      const [row] = result.rows;
      const line = {
        id: session.id,
        persona: job.id,
        arm: job.arm,
        startShown: seen.start,
        RF: row.RF,
        firstRun: actions.length === 0 ? "none" : actions[0] === session.rightAction ? "right" : "failing",
        runs: actions.length,
        W2: row.W2,
        W6: row.W6,
        requests: row.requests,
        failureCode: row.failureCode,
        runUsd: Number(seen.usd.toFixed(6)),
      };
      await appendFile(out, `${JSON.stringify(line)}\n`);
      console.log(JSON.stringify(line), `total $${(spentBefore + usd()).toFixed(3)}`);
    } catch (error) {
      console.log(`${session.id} ${job.arm} ${error.name}: ${String(error.message).slice(0, 160)}`);
      if (/StartCheckCap/.test(`${error.message} ${error.cause?.message}`)) stopped = "cap";
    } finally {
      await simulatorAgent.dispose();
    }
  }
}
try {
  await Promise.all(Array.from({ length: Number(flag("concurrency", "5")) }, worker));
} finally {
  for (const { proxy } of live?.proxies ?? []) proxy.stop();
}
console.log(
  `done: ${todo.length} jobs asked, ${usage.calls} calls, $${usd().toFixed(3)} this run${stopped ? `, stopped by ${stopped}` : ""}`,
);
