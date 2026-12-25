import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, providerDone, providerTextDelta, providerUsage } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { readBaseline, writeBaseline } from "../baseline.js";
import { formatEvaluationReport } from "../format.js";
import {
  compareExperiments,
  defineDataset,
  defineScorer,
  type ExperimentReport,
  type RunExperimentOptions,
  runExperiment,
} from "../index.js";
import { thresholdResult } from "../threshold.js";

const SECRET = "tok-4f9a8b7c6d5e";
const refused = expect.objectContaining({ code: "ERR_PRISM_EVAL_BASELINE" });
const dataset = defineDataset({
  id: "ds",
  version: "1",
  canary: "CANARY",
  items: Array.from({ length: 12 }, (_, i) => ({ id: `i${i}`, input: "INPUT-TEXT", expected: "EXPECTED-TEXT", tags: ["t"] })),
});

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "prism-eval-baseline-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function evaluate(answer: string, cost: number, options: Partial<RunExperimentOptions> = {}): Promise<ExperimentReport> {
  const agent = await createAgent({
    model: { provider: "mock", model: "demo" },
    packages: [
      mockProvider([
        [providerTextDelta(answer), providerUsage({ inputTokens: 5, outputTokens: 1, cost, currency: "USD" }), providerDone()],
      ]),
    ],
  });
  try {
    return await runExperiment({
      ...options,
      agent,
      dataset,
      trials: 2,
      seed: 7,
      manifest: { runtimeRevision: "r1", datasetVersion: "1" },
      scorers: [
        defineScorer({
          id: "good",
          score: ({ result }) => ({ score: result.text === "good" ? 1 : 0.25, reason: `answer was ${result.text} ${SECRET}` }),
        }),
      ],
    });
  } finally {
    await agent.dispose();
  }
}

test("a baseline read back gives the same regression verdicts as the live report", async () => {
  const path = join(dir, "round-trip.json");
  const live = await evaluate("good", 0.01);
  await writeBaseline(live, path);
  const baseline = await readBaseline(path, { datasetContentHash: dataset.contentHash });
  const worse = await evaluate("bad", 0.02);
  for (const candidate of [live, worse]) {
    expect(compareExperiments(baseline, candidate, { byTag: true })).toEqual(compareExperiments(live, candidate, { byTag: true }));
    const verdict = (from: ExperimentReport) =>
      thresholdResult(candidate, { maximumRegression: { baseline: from }, maximumCostRegression: { baseline: from, ratio: 1.2 } });
    expect(verdict(baseline)).toEqual(verdict(live));
  }
  expect(thresholdResult(worse, { maximumRegression: { baseline }, maximumCostRegression: { baseline, ratio: 1.2 } }).passed).toBe(false);
  expect(baseline.aggregate).toEqual(JSON.parse(JSON.stringify(live.aggregate)));
});

test("a baseline holds no input, answer, reason or canary, and replaces the file whole", async () => {
  const path = join(dir, "slim.json");
  await writeFile(path, "old");
  await writeBaseline(await evaluate("good", 0.01), path);
  const text = await readFile(path, "utf8");
  expect(text).not.toMatch(/INPUT-TEXT|EXPECTED-TEXT|answer was|CANARY|tok-/);
  expect(JSON.parse(text)).toMatchObject({
    schemaVersion: 1,
    datasetContentHash: dataset.contentHash,
    scorers: ["good"],
    manifest: { runtimeRevision: "r1" },
  });
  expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

test("a baseline is redacted and bounded", async () => {
  const path = join(dir, "redacted.json");
  const live = await evaluate("good", 0.01);
  await writeBaseline({ ...live, manifest: { runtimeRevision: SECRET, datasetVersion: "1" } }, path, { secrets: [SECRET] });
  expect(await readFile(path, "utf8")).not.toContain(SECRET);
  await expect(writeBaseline(live, join(dir, "never.json"), { maxBytes: 10 })).rejects.toMatchObject({
    code: "ERR_PRISM_EVAL_REPORT_BOUNDS",
  });
  expect(await readdir(dir)).not.toContain("never.json");
  await expect(readBaseline(path, { datasetContentHash: dataset.contentHash, maxBytes: 10 })).rejects.toEqual(refused);
  await expect(readBaseline(path, { datasetContentHash: dataset.contentHash, maxBytes: 0 })).rejects.toThrow("maxBytes");
});

test("baseline_for_another_dataset_version_is_refused", async () => {
  const path = join(dir, "version.json");
  const live = await evaluate("good", 0.01);
  await writeBaseline(live, path);
  for (const datasetContentHash of ["sha256:other", undefined]) {
    await expect(readBaseline(path, { datasetContentHash })).rejects.toEqual(refused);
  }
  await expect(writeBaseline({ ...live, datasetContentHash: undefined }, path)).rejects.toEqual(refused);
});

test("a missing or malformed baseline is refused without its content", async () => {
  const path = join(dir, "bad.json");
  await writeBaseline(await evaluate("good", 0.01), path);
  const valid = JSON.parse(await readFile(path, "utf8"));
  const bad = [
    `{ "${SECRET}`,
    "[]",
    JSON.stringify({ ...valid, schemaVersion: 2 }),
    JSON.stringify({ ...valid, report: undefined }),
    JSON.stringify({ ...valid, report: { ...valid.report, items: [{ id: 1 }] } }),
    JSON.stringify({ ...valid, report: { ...valid.report, items: [{ id: "a", tags: 1, trials: [], evaluations: [] }] } }),
    JSON.stringify({ ...valid, report: { ...valid.report, items: [{ id: "a", trials: [], evaluations: [null] }] } }),
    JSON.stringify({ ...valid, report: { ...valid.report, aggregate: null } }),
  ];
  for (const text of bad) {
    await writeFile(path, text);
    const error = await readBaseline(path, { datasetContentHash: dataset.contentHash }).then(
      () => undefined,
      (caught: Error) => caught,
    );
    expect(error).toEqual(refused);
    expect(String(error)).not.toContain(SECRET);
  }
  await expect(readBaseline(join(dir, "missing.json"), { datasetContentHash: "x" })).rejects.toEqual(refused);
  await expect(readBaseline(dir, { datasetContentHash: "x" })).rejects.toEqual(refused);
});

test("a resumed report gives the same gates, formats and baseline as an uninterrupted one", async () => {
  const experimentId = "resumed";
  const whole = await evaluate("bad", 0.01, { experimentId });
  const checkpoints = createMemoryCheckpointStore();
  const controller = new AbortController();
  let finished = 0;
  const partial = await evaluate("bad", 0.01, {
    experimentId,
    checkpoints,
    signal: controller.signal,
    onItem: () => {
      if (++finished === 4) controller.abort(new Error("stop"));
    },
  });
  expect(partial.status).toBe("aborted");
  const resumed = await evaluate("bad", 0.01, { experimentId, checkpoints });

  const thresholds = {
    minimumByScorer: { good: 0.9 },
    maximumCostPerItem: { amount: 0.01, currency: "USD" },
    maximumCostRegression: { baseline: whole, ratio: 1 },
  };
  const gates = thresholdResult(whole, thresholds);
  expect(gates.gates.filter((gate) => !gate.passed).map((gate) => gate.gate)).toEqual(["minimumByScorer", "maximumCostPerItem"]);
  expect(thresholdResult(resumed, thresholds)).toEqual(gates);

  // Measured run times differ between any two runs.
  const untimed = (report: ExperimentReport): ExperimentReport => ({
    ...report,
    items: report.items.map((item) => ({ ...item, trials: item.trials.map((trial) => ({ ...trial, durationMs: 1 })) })),
    aggregate: { ...report.aggregate, cost: report.aggregate.cost && { ...report.aggregate.cost, durationMs: { p50: 1, p95: 1 } } },
  });
  for (const format of ["junit", "markdown", "csv"] as const) {
    expect(formatEvaluationReport(untimed(resumed), format)).toBe(formatEvaluationReport(untimed(whole), format));
  }
  const path = join(dir, "resumed.json");
  await writeBaseline(resumed, path);
  const baseline = await readBaseline(path, { datasetContentHash: dataset.contentHash });
  expect(compareExperiments(baseline, whole).scorers.good?.difference).toBe(0);
});
