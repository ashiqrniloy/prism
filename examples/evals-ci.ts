import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, providerDone, providerTextDelta, providerUsage } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import {
  defineDataset,
  defineScorer,
  formatEvaluationReport,
  readBaseline,
  runExperiment,
  thresholdResult,
  writeBaseline,
} from "@arnilo/prism-hosts/evals";

const dataset = defineDataset({
  id: "citations",
  version: "1",
  items: Array.from({ length: 20 }, (_, i) => ({ id: `case-${i}`, input: "cite" })),
});

async function evaluate(text: string, cost: number) {
  const agent = await createAgent({
    model: { provider: "mock", model: "demo" },
    packages: [
      mockProvider([[providerTextDelta(text), providerUsage({ inputTokens: 20, outputTokens: 4, cost, currency: "USD" }), providerDone()]]),
    ],
  });
  try {
    return await runExperiment({
      agent,
      dataset,
      scorers: [defineScorer({ id: "citation", score: ({ result }) => ({ score: result.text.includes("[") ? 1 : 0 }) })],
    });
  } finally {
    await agent.dispose();
  }
}

// In CI the baseline is a committed file and `dir` is the folder the job uploads.
const dir = await mkdtemp(join(tmpdir(), "prism-evals-ci-"));
try {
  const baselinePath = join(dir, "baseline.json");
  await writeBaseline(await evaluate("answer [1]", 0.001), baselinePath);

  const check = async (name: string, text: string, cost: number) => {
    const report = await evaluate(text, cost);
    const baseline = await readBaseline(baselinePath, { datasetContentHash: report.datasetContentHash });
    const { passed, gates } = thresholdResult(report, {
      maximumRegression: { baseline, delta: 0.02 },
      maximumCostRegression: { baseline, ratio: 1.5 },
      maximumTotalCost: { amount: 0.1, currency: "USD" },
      maximumP95DurationMs: 60_000,
    });
    const junit = join(dir, `${name}.junit.xml`);
    await writeFile(junit, formatEvaluationReport(report, "junit"));
    await writeFile(join(dir, `${name}.md`), formatEvaluationReport(report, "markdown", { gates, maxFailedItems: 5 }));
    // A CI job sets a non-zero exit code here when `passed` is false.
    return {
      name,
      passed,
      failedGates: gates.filter((gate) => !gate.passed).map((gate) => gate.gate),
      junitFailures: (await readFile(junit, "utf8")).split("<failure ").length - 1,
    };
  };

  console.log(JSON.stringify([await check("same", "updated answer [1]", 0.001), await check("worse", "no source", 0.004)]));
} finally {
  await rm(dir, { recursive: true, force: true });
}
