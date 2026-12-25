import { expect, test } from "bun:test";
import type { EvaluationRecord } from "@arnilo/prism";
import { formatEvaluationReport } from "../format.js";
import type { EvaluationReportFormat, ExperimentItemResult, ExperimentReport, ScorerStats } from "../index.js";

const FORMATS: readonly EvaluationReportFormat[] = ["junit", "markdown", "csv"];
const SECRET = "tok-4f9a8b7c6d5e";
const run = { sessionId: "s", runId: "r", status: "completed", text: "TRANSCRIPT", content: [], messages: [] } as never;

const record = (scorerId: string, fields: Partial<EvaluationRecord> = {}): EvaluationRecord => ({
  id: "e",
  scorerId,
  status: "scored",
  sampled: true,
  createdAt: "2026-12-24T00:00:00.000Z",
  ...fields,
});
const item = (id: string, evaluations: EvaluationRecord[], fields: Partial<ExperimentItemResult> = {}): ExperimentItemResult => ({
  item: { id, input: "INPUT-TEXT", expected: "EXPECTED-TEXT" },
  result: run,
  trials: [{ status: "completed", costComplete: true, durationMs: 1500, usage: { cost: 0.01, currency: "USD" } }],
  evaluations,
  ...fields,
});
const stats = (fields: Partial<ScorerStats> = {}): ScorerStats => ({
  items: 1,
  records: 1,
  mean: 0.5,
  passRate: 0.5,
  method: "single_item",
  ...fields,
});
function report(items: ExperimentItemResult[], scorers: Record<string, ScorerStats> = {}, datasetId = "ds"): ExperimentReport {
  return {
    experimentId: "exp",
    datasetId,
    datasetContentHash: "sha256:a",
    status: "succeeded",
    items,
    evaluations: items.flatMap((entry) => entry.evaluations),
    aggregate: {
      itemCount: items.length,
      scoredCount: 0,
      skippedCount: 0,
      failedCount: 0,
      macroMean: 0.5,
      scorers,
      cost: {
        costComplete: true,
        cost: 0.02,
        currency: "USD",
        meanPerItem: { cost: 0.01, currency: "USD" },
        durationMs: { p50: 1000, p95: 1500 },
      },
    },
  };
}

type XmlNode = Record<string, unknown>;
const xml = (text: string) => (globalThis as unknown as { Bun: { XML: { parse(text: string): XmlNode } } }).Bun.XML.parse(text);
const list = (value: unknown) => (value === undefined ? [] : Array.isArray(value) ? value : [value]) as XmlNode[];
const suites = (text: string) => list((xml(text).testsuites as XmlNode).testsuite);
const cases = (text: string) => suites(text).flatMap((suite) => list(suite.testcase));

test("junit_marks_failures_and_errors_separately", () => {
  const timeout = { code: "ERR_PRISM_EVAL_ITEM_TIMEOUT", message: "item slow exceeded itemTimeoutMs 5" };
  const output = formatEvaluationReport(
    report(
      [
        item("pass", [record("exact", { score: 0.8 })]),
        item("low", [record("exact", { score: 0.2, reason: "wrong city" })]),
        item("judge-down", [record("exact", { status: "failed", error: { code: "ERR_PRISM_EVAL_SCORE", message: "judge down" } })]),
        item("partial", [record("exact", { score: 1 }), record("exact", { status: "failed" })]),
        item("threw", [], { result: undefined, error: { message: "factory failed" } }),
        item("slow", [record("exact", { status: "skipped", reason: "item_timeout" })], {
          trials: [{ status: "failed", reason: "item_timeout", costComplete: false }],
          error: timeout,
        }),
        item("simulator", [record("exact", { status: "skipped" })], { error: { message: "simulator failed" } }),
        item("unsampled", []),
      ],
      { exact: stats({ passThreshold: 0.7 }) },
    ),
    "junit",
  );
  const outcomes = Object.fromEntries(
    cases(output).map((node) => [node["@name"], ["failure", "error", "skipped"].find((kind) => node[kind] !== undefined) ?? "passed"]),
  );
  expect(outcomes).toEqual({
    pass: "passed",
    low: "failure",
    "judge-down": "error",
    partial: "error",
    threw: "error",
    slow: "error",
    simulator: "error",
    unsampled: "skipped",
  });
  const [suite] = suites(output);
  expect(suite).toMatchObject({ "@name": "exact", "@tests": "8", "@failures": "1", "@errors": "5", "@skipped": "1" });
  const low = cases(output)[1];
  expect(low).toMatchObject({
    "@classname": "ds",
    "@time": "1.5",
    failure: { "@message": "exact: score 0.2 < 0.7", "#text": "wrong city" },
  });
  expect(cases(output)[5]).toMatchObject({ error: { "@type": timeout.code, "@message": `exact: ${timeout.message}` } });
  const properties = Object.fromEntries(
    list((suite?.properties as XmlNode | undefined)?.property).map((node) => [node["@name"], node["@value"]]),
  );
  expect(properties).toMatchObject({ cost: "0.02", currency: "USD", p95DurationMs: "1500", datasetContentHash: "sha256:a" });
});

test("junit has one suite per scorer, and an experiment that scored nothing is not green", () => {
  const two = formatEvaluationReport(report([item("a", [record("x", { score: 1 }), record("y", { score: 0 })])]), "junit");
  expect(suites(two).map((suite) => [suite["@name"], suite["@tests"], suite["@failures"]])).toEqual([
    ["x", "1", "0"],
    ["y", "1", "1"],
  ]);
  // The item ran once, so its time is in one suite only, and the message says which scorer failed.
  expect(cases(two).map((node) => node["@time"])).toEqual(["1.5", "0"]);
  expect(cases(two)[1]).toMatchObject({ failure: { "@message": "y: score 0 < 1" } });
  const nothing = formatEvaluationReport(report([item("a", [], { result: undefined })]), "junit");
  expect(suites(nothing)).toMatchObject([{ "@name": "ds", "@errors": "1" }]);
});

test("the pass threshold comes from the report, then the option, then 1", () => {
  const items = [item("a", [record("s", { score: 0.6 })])];
  const failed = (scorers: Record<string, ScorerStats>, passThresholds?: Record<string, number>) =>
    suites(formatEvaluationReport(report(items, scorers), "junit", { passThresholds }))[0]?.["@failures"];
  expect(failed({ s: stats({ passThreshold: 0.6 }) }, { s: 0.9 })).toBe("0");
  expect(failed({ s: stats() }, { s: 0.5 })).toBe("0");
  expect(failed({ s: stats() })).toBe("1");
  expect(() => failed({ s: stats() }, { s: 2 })).toThrow("passThresholds.s");
  // Summing three equal scores rounds their mean below the score itself.
  const equal = [
    item(
      "a",
      [1, 2, 3].map(() => record("s", { score: 0.7 })),
    ),
  ];
  const output = formatEvaluationReport(report(equal), "junit", { passThresholds: { s: 0.7 } });
  expect(suites(output)[0]?.["@failures"]).toBe("0");
});

test("junit_output_is_xml_escaped", () => {
  const hostile = `<a b="1">&'\u0000\u001b ]]>\ud800\nnext`;
  const output = formatEvaluationReport(report([item(hostile, [record(hostile, { score: 0, reason: hostile })])], {}, hostile), "junit");
  const expected = `<a b="1">&'\ufffd\ufffd ]]>\ufffd\nnext`;
  const [testcase] = cases(output);
  expect(suites(output)[0]?.["@name"]).toBe(expected);
  expect(testcase).toMatchObject({ "@name": expected, "@classname": expected, failure: { "#text": expected } });
});

test("csv_neutralizes_formula_cells", () => {
  const output = formatEvaluationReport(
    report([
      item("=1+1", [record("+s", { score: 0.25, reason: '@cmd, "x"\r\ny' })]),
      item("-1", [record("+s", { score: 1 })]),
      item("\t=1", [record("+s", { score: 1 })]),
    ]),
    "csv",
  );
  const [header, first] = output.split("\r\n");
  expect(header).toBe(
    "experiment_id,dataset_id,item_id,scorer_id,outcome,score,pass_threshold,records,trials,duration_ms,cost,currency,error_code,reason",
  );
  expect(first).toBe(`exp,ds,'=1+1,'+s,failed,0.25,1,1,1,1500,0.01,USD,,"'@cmd, ""x""`);
  expect(output).toContain("exp,ds,'-1,'+s,passed,1,");
  expect(output).toContain("exp,ds,'\t'=1,'+s,passed,1,");
  expect(output.endsWith("\r\n")).toBe(true);
  // An import that splits on ";", tabs or line breaks starts a new cell inside the text.
  const cell = (reason: string) =>
    formatEvaluationReport(report([item("i", [record("s", { score: 0, reason })])]), "csv").split(",USD,,")[1];
  expect(cell("x;=1+1")).toBe("x;'=1+1\r\n");
  expect(cell("a\t @b")).toBe("a\t '@b\r\n");
  expect(cell('ok\n"-1')).toBe('"ok\n""\'-1"\r\n');
  expect(cell("2 - 1 = 1; fine")).toBe("2 - 1 = 1; fine\r\n");
});

test("markdown_summary_lists_failed_gates", () => {
  const output = formatEvaluationReport(
    report([item("low", [record("exact", { score: 0.2 })]), item("ok", [record("exact", { score: 1 })])], {
      exact: stats({ passThreshold: 0.7, ci95: { low: 0.1, high: 0.9 } }),
    }),
    "markdown",
    {
      gates: [
        { gate: "maximumFailures", passed: true },
        { gate: "maximumCostPerItem", passed: false, message: "maximumCostPerItem 0.03 USD > 0.02 USD" },
      ],
    },
  );
  expect(output).toContain("| Scorer | Mean | Pass rate | 95% CI | Cost | p95 |");
  expect(output).toContain("| <code>exact</code> | 0.5 | 0.5 | 0.1 to 0.9 | | |");
  expect(output).toContain("| All | 0.5 | | | 0.02 <code>USD</code> | 1500 ms |");
  expect(output).toContain("maximumCostPerItem 0.03 USD &#62; 0.02 USD");
  expect(output).not.toContain("maximumFailures");
  expect(output).toContain("<code>low</code>: <code>exact</code> score 0.2 &lt; 0.7");
  expect(output).not.toContain("<code>ok</code>");
});

test("markdown bounds the failed list and cannot be restructured by an id", () => {
  const items = Array.from({ length: 5 }, (_, i) => item(`i${i}`, [record("s", { score: 0 })]));
  const bounded = formatEvaluationReport(report(items), "markdown", { maxFailedItems: 2 });
  expect(bounded).toContain("<code>i1</code>");
  expect(bounded).not.toContain("<code>i2</code>");
  expect(bounded).toContain("3 more");
  const hostile = "a|b\n# x [y](http://evil.example) www.evil.example @team <img> `c` *d*";
  const output = formatEvaluationReport(report([item(hostile, [record(hostile, { score: 0 })])], { [hostile]: stats() }), "markdown");
  expect(output).not.toMatch(/a\|b|\n# x|\]\(|http:\/\/|www\.|@team|<img|`|\*d/);
  expect(() => formatEvaluationReport(report(items), "markdown", { maxFailedItems: -1 })).toThrow("maxFailedItems");
});

test("redaction runs before formatting, and no format holds inputs, answers or a secret", () => {
  const secretReport = report([
    item(`id-${SECRET}`, [record("s", { score: 0, reason: `said ${SECRET}` })]),
    item("threw", [], { result: undefined, error: { code: "E", message: `key ${SECRET} refused` } }),
  ]);
  const gates = [{ gate: "g", passed: false, message: `limit ${SECRET}` }];
  for (const format of FORMATS) {
    const output = formatEvaluationReport(secretReport, format, { secrets: [SECRET], gates });
    expect(output).not.toContain(SECRET);
    expect(output).not.toMatch(/INPUT-TEXT|EXPECTED-TEXT|TRANSCRIPT/);
    expect(formatEvaluationReport(secretReport, format)).toContain(SECRET);
  }
});

test("every format is bounded and an unknown format is refused", () => {
  const bounds = expect.objectContaining({ code: "ERR_PRISM_EVAL_REPORT_BOUNDS" });
  for (const format of FORMATS) {
    expect(() => formatEvaluationReport(report([item("a", [])]), format, { maxBytes: 20 })).toThrow(bounds);
  }
  expect(() => formatEvaluationReport(report([]), "html" as never)).toThrow("unknown report format");
});
