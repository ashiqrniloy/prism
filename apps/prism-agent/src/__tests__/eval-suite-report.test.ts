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
const ID_RE = /^(eval|session|run|entry)_[A-Za-z0-9_-]+$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const TEMP_ROOT_RE = /\/[^"\s]*prism-agent-eval-suite-[A-Za-z0-9]+/g;

function normalize(value: unknown, key?: string): unknown {
  if (typeof value === "number" && key !== undefined && TIMING_KEYS.has(key)) return "<ms>";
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

const PINNED_REPORT = "2d5eddcb0abb0a642aa1d161136f170496d08e1f325342358f110afdc6d42175";
const PINNED_RECORD = "ed4f3c09feb4640d7190794d3631a2ac16c0e46f6b6462ea812a37312827c1da";

test("host_eval_report_bytes_unchanged", async () => {
  const report = await runHostEvalSuite();
  const record = toExperimentReportRecord(report);
  if (process.env.PRINT_EVAL_PIN) console.log(digest(report), digest(record));
  assert.equal(digest(report), PINNED_REPORT);
  assert.equal(digest(record), PINNED_RECORD);
}, 180_000);
