/** Jest `--json` and Vitest `--reporter=json` reports. */
import { isRecord } from "@arnilo/prism/util";
import type { ParsedReport } from "./index.js";

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item) => typeof item === "string" && item !== "") : []);

function assertionFailure(assertion: Record<string, unknown>, file: { file?: string }): ParsedReport["failures"][number] {
  const suite = strings(assertion.ancestorTitles).join(" > ");
  const line = isRecord(assertion.location) ? assertion.location.line : undefined;
  return {
    ...(suite !== "" ? { suite } : {}),
    test: typeof assertion.title === "string" ? assertion.title : "",
    ...file,
    ...(typeof line === "number" && Number.isSafeInteger(line) ? { line } : {}),
    message: strings(assertion.failureMessages).join("\n"),
  };
}

/** Throws when the text is not a Jest-shaped report. */
export function parseJestJson(text: string): ParsedReport {
  const root: unknown = JSON.parse(text);
  if (!isRecord(root) || !Array.isArray(root.testResults)) throw new Error("not a jest report");
  const report: ParsedReport = { passed: 0, failed: 0, skipped: 0, failures: [] };
  for (const result of root.testResults) {
    if (!isRecord(result)) continue;
    const file = typeof result.name === "string" ? { file: result.name } : {};
    const failedBefore = report.failed;
    for (const assertion of Array.isArray(result.assertionResults) ? result.assertionResults : []) {
      if (!isRecord(assertion)) continue;
      if (assertion.status === "passed") report.passed += 1;
      else if (assertion.status !== "failed") report.skipped += 1;
      else {
        report.failed += 1;
        report.failures.push(assertionFailure(assertion, file));
      }
    }
    // A file that failed with no failing test did not load, or failed in a hook outside its tests.
    if (result.status === "failed" && report.failed === failedBefore) {
      report.failed += 1;
      report.failures.push({ test: "test file failed", ...file, message: typeof result.message === "string" ? result.message : "" });
    }
  }
  return report;
}
