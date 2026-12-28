import { mock, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { toExperimentReportRecord } from "@arnilo/prism-hosts/evals";
import { runHostEvalSuite } from "../evals/suite.js";

// `cli.test.ts` mocks this module for the whole process. Without the same mock here the research worker's browser
// tools, and with them the token estimates, depend on which file ran first.
mock.module("playwright-core", () => ({
  chromium: {
    launch: async (): Promise<never> => {
      throw new Error("playwright-core is not installed");
    },
  },
}));

// Plan 266 Task 5: pins the mock-dataset report so splitting `runHostEvalSuite` cannot change it.
// Only run-specific values are masked: generated ids, timestamps, timings and the temp workspace root.
const TIMING_KEYS = new Set(["durationMs", "p50", "p95"]);
// Token counts in the mock report are estimated from rendered messages, whose temp workspace path length varies
// between hosts (TMPDIR and HOME differ), so mask them like timings.
const TOKEN_KEYS = new Set(["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens"]);
const ID_RE = /^(eval|session|run|entry)_[A-Za-z0-9_-]+$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const TEMP_ROOT_RE = /\/[^"\s]*prism-agent-eval-suite-[A-Za-z0-9]+/g;

function normalize(value: unknown, key?: string): unknown {
  if (typeof value === "number" && key !== undefined && TIMING_KEYS.has(key)) return "<ms>";
  if (typeof value === "number" && key !== undefined && TOKEN_KEYS.has(key)) return "<tokens>";
  if (typeof value === "string") {
    if (key === "traceId" && /^[a-f0-9]{32}$/.test(value)) return "<trace-id>";
    if (ID_RE.test(value)) return `<${value.slice(0, value.indexOf("_"))}-id>`;
    if (ISO_RE.test(value)) return "<time>";
    return value.replace(TEMP_ROOT_RE, "<root>");
  }
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, k)]));
  }
  return value;
}

function digest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(normalize(value)), "utf8")
    .digest("hex");
}

const PINNED_REPORT = "df4dfdd66016a3eba9d1aaa9fe0dcaba195109efe64954a2d74605c1fe231c3e";
const PINNED_RECORD = "9a5f1de07aa4a7c2850d927aa9478d4035f04b1298a0e30c2ae47306397c3b72";

test("host_eval_report_bytes_unchanged", async () => {
  const report = await runHostEvalSuite();
  const record = toExperimentReportRecord(report);
  if (process.env.PRINT_EVAL_PIN) console.log(digest(report), digest(record));
  assert.equal(digest(report), PINNED_REPORT);
  assert.equal(digest(record), PINNED_RECORD);
}, 180_000);
