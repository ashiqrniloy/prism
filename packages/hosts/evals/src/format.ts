import type { ErrorInfo, EvaluationRecord } from "@arnilo/prism";
import { EvalError } from "./errors.js";
import { DEFAULT_REPORT_MAX_FAILED_ITEMS } from "./limits.js";
import { boundReport, redactReport } from "./threshold.js";
import type {
  EvaluationGateResult,
  EvaluationReportFormat,
  ExperimentItemResult,
  ExperimentReport,
  FormatEvaluationReportOptions,
  ScorerStats,
} from "./types.js";
import { assertFiniteUnitInterval } from "./util.js";

/** One item under one scorer: the only report data the formats read. No input, answer or transcript. */
interface ReportRow {
  readonly itemId: string;
  /** Absent when the experiment produced no evaluation record at all. */
  readonly scorerId?: string;
  /** `failed`: scored below the pass threshold. `error`: the run or the scorer broke, so there is no fair score. */
  readonly outcome: "passed" | "failed" | "error" | "skipped";
  readonly score?: number;
  readonly passThreshold?: number;
  readonly records: number;
  readonly trials: number;
  readonly durationMs?: number;
  readonly cost?: number;
  readonly currency?: string;
  readonly reason?: string;
  readonly error?: Pick<ErrorInfo, "code" | "message">;
}

interface ScorerSummary {
  readonly id: string;
  readonly stats?: ScorerStats;
}

/** The redacted view of a report that every format renders. */
interface ReportView {
  readonly experimentId: string;
  readonly datasetId: string;
  readonly datasetContentHash?: string;
  readonly status: ExperimentReport["status"];
  readonly itemCount: number;
  readonly macroMean?: number;
  readonly cost?: number;
  readonly currency?: string;
  readonly p95DurationMs?: number;
  readonly scorers: readonly ScorerSummary[];
  readonly rows: readonly ReportRow[];
  readonly failedGates: readonly EvaluationGateResult[];
}

const own = <T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined =>
  record && Object.hasOwn(record, key) ? record[key] : undefined;
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/** The item's cost over its trials, only when every trial was priced in one currency. */
function itemAccounting({ trials }: ExperimentItemResult): Pick<ReportRow, "trials" | "durationMs" | "cost" | "currency"> {
  const durations = trials.flatMap((trial) => trial.durationMs ?? []);
  const currency = trials[0]?.usage?.currency;
  const priced =
    trials.length > 0 &&
    trials.every((trial) => trial.costComplete && trial.usage?.cost !== undefined && trial.usage.currency === currency);
  return {
    trials: trials.length,
    ...(durations.length ? { durationMs: sum(durations) } : {}),
    ...(priced ? { cost: sum(trials.map((trial) => trial.usage?.cost ?? 0)), ...(currency === undefined ? {} : { currency }) } : {}),
  };
}

function judge(
  entry: ExperimentItemResult,
  records: readonly EvaluationRecord[],
  passThreshold: number,
): Pick<ReportRow, "outcome" | "score" | "reason" | "error"> {
  const scores = records.flatMap((record) => (record.status === "scored" && record.score !== undefined ? [record.score] : []));
  const score = scores.length ? sum(scores) / scores.length : undefined;
  const broken = records.find((record) => record.status === "failed");
  const timedOut = entry.trials.some((trial) => trial.reason === "item_timeout");
  if (entry.result === undefined || timedOut || (score === undefined && (broken || entry.error))) {
    const { code, message } = entry.error ?? broken?.error ?? { message: "no run result" };
    return { outcome: "error", score, error: { code, message } };
  }
  if (score === undefined) return { outcome: "skipped", reason: records.find((record) => record.reason)?.reason ?? "not scored" };
  // Rounding can put the mean of equal scores just below them, so one score has to be low too.
  if (score < passThreshold && scores.some((value) => value < passThreshold)) {
    const low = records.find((record) => record.reason && record.score !== undefined && record.score < passThreshold);
    return { outcome: "failed", score, reason: low?.reason };
  }
  if (broken) {
    const { code, message } = broken.error ?? { message: "scorer failed" };
    return { outcome: "error", score, error: { code, message } };
  }
  return { outcome: "passed", score };
}

function projectReport(report: ExperimentReport, options: FormatEvaluationReportOptions): ReportView {
  const { aggregate } = report;
  const scorerIds = [
    ...new Set([...Object.keys(aggregate.scorers), ...report.items.flatMap((entry) => entry.evaluations.map((record) => record.scorerId))]),
  ];
  const thresholds = new Map(
    scorerIds.map((id) => [
      id,
      own(aggregate.scorers, id)?.passThreshold ?? assertFiniteUnitInterval(own(options.passThresholds, id) ?? 1, `passThresholds.${id}`),
    ]),
  );
  const rows = report.items.flatMap((entry): ReportRow[] => {
    const accounting = itemAccounting(entry);
    // Nothing was scored anywhere: one row per item, so that a broken experiment never exports as empty.
    if (!scorerIds.length) return [{ itemId: entry.item.id, records: 0, ...accounting, ...judge(entry, [], 1) }];
    return scorerIds.map((scorerId) => {
      const records = entry.evaluations.filter((record) => record.scorerId === scorerId);
      const passThreshold = thresholds.get(scorerId) ?? 1;
      return {
        itemId: entry.item.id,
        scorerId,
        passThreshold,
        records: records.length,
        ...accounting,
        ...judge(entry, records, passThreshold),
      };
    });
  });
  const cost = aggregate.cost?.costComplete === true ? aggregate.cost : undefined;
  return {
    experimentId: report.experimentId,
    datasetId: report.datasetId,
    datasetContentHash: report.datasetContentHash,
    status: report.status,
    itemCount: report.items.length,
    macroMean: aggregate.macroMean,
    cost: cost?.cost,
    currency: cost?.currency,
    p95DurationMs: aggregate.cost?.durationMs?.p95,
    scorers: scorerIds.map((id) => ({ id, stats: own(aggregate.scorers, id) })),
    rows,
    failedGates: (options.gates ?? []).filter((gate) => !gate.passed),
  };
}

/** Escape text for XML content and attributes. Characters XML 1.0 forbids become U+FFFD. */
function xml(value: unknown): string {
  return String(value)
    .replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "\uFFFD")
    .replace(/[&<>"'\t\n\r]/g, (char) => `&#${char.charCodeAt(0)};`);
}

function xmlTag(name: string, attributes: Readonly<Record<string, unknown>>, children = ""): string {
  const text = Object.entries(attributes)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ` ${key}="${xml(value)}"`)
    .join("");
  return children ? `<${name}${text}>${children}</${name}>` : `<${name}${text}/>`;
}

function xmlProperties(values: Readonly<Record<string, unknown>>): string {
  const properties = Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => xmlTag("property", { name, value }));
  return properties.length ? xmlTag("properties", {}, properties.join("")) : "";
}

/** Names the scorer: GitLab shows the class and case name, not the suite, so two scorers' cases look alike. */
const caseMessage = (row: ReportRow, message: string) => (row.scorerId === undefined ? message : `${row.scorerId}: ${message}`);
const failureText = (row: ReportRow) => caseMessage(row, `score ${row.score} < ${row.passThreshold}`);

function junitCase(view: ReportView, row: ReportRow): string {
  const outcome = {
    passed: () => "",
    failed: () => xmlTag("failure", { message: failureText(row), type: "score" }, xml(row.reason ?? failureText(row))),
    error: () => xmlTag("error", { message: caseMessage(row, row.error?.message ?? "error"), type: row.error?.code ?? "error" }),
    skipped: () => xmlTag("skipped", { message: row.reason }),
  }[row.outcome]();
  const { score, durationMs, cost, currency } = row;
  // The run is timed once per item: repeating it in every scorer's suite would multiply the CI system's total.
  const time = row.scorerId === view.scorers[0]?.id ? (durationMs ?? 0) / 1000 : 0;
  return xmlTag(
    "testcase",
    { classname: view.datasetId, name: row.itemId, time },
    xmlProperties({ score, durationMs, cost, currency }) + outcome,
  );
}

function junitSuite(view: ReportView, name: string, rows: readonly ReportRow[], stats?: ScorerStats): string {
  const count = (outcome: ReportRow["outcome"]) => rows.filter((row) => row.outcome === outcome).length;
  const { experimentId, datasetContentHash, status, cost, currency, p95DurationMs } = view;
  const properties = xmlProperties({
    experimentId,
    datasetContentHash,
    status,
    mean: stats?.mean,
    passRate: stats?.passRate,
    cost,
    currency,
    p95DurationMs,
  });
  const cases = rows.map((row) => junitCase(view, row)).join("\n");
  return xmlTag(
    "testsuite",
    { name, tests: rows.length, failures: count("failed"), errors: count("error"), skipped: count("skipped") },
    `${properties}\n${cases}\n`,
  );
}

function formatJUnit(view: ReportView): string {
  const suites = view.scorers.length
    ? view.scorers.map(({ id, stats }) =>
        junitSuite(
          view,
          id,
          view.rows.filter((row) => row.scorerId === id),
          stats,
        ),
      )
    : [junitSuite(view, view.datasetId, view.rows)];
  return `<?xml version="1.0" encoding="UTF-8"?>\n${xmlTag("testsuites", { name: view.experimentId }, `\n${suites.join("\n")}\n`)}\n`;
}

/**
 * Untrusted text for Markdown: a `<code>` element, where GitHub makes no mentions, with every character that
 * could form markup, a table cell, a line break or a link as a numeric entity.
 */
function md(value: string): string {
  const text = value.replace(/[^\p{L}\p{N} _.,:;()=%/-]|:(?=\/\/)|(?<=www)\./giu, (char) => `&#${char.codePointAt(0)};`);
  return `<code>${text}</code>`;
}

const round = (value: number | undefined) => (value === undefined ? "" : String(Number(value.toFixed(4))));
/** A table row. Empty cells stay `| |`. */
const mdRow = (cells: readonly string[]) => `|${cells.map((cell) => (cell ? ` ${cell} |` : " |")).join("")}`;

function mdFailure(row: ReportRow): string {
  const scorer = row.scorerId === undefined ? "" : `${md(row.scorerId)} `;
  return row.outcome === "failed"
    ? `${scorer}score ${row.score} &lt; ${row.passThreshold}`
    : `${scorer}error${row.error?.code ? ` ${md(String(row.error.code))}` : ""}`;
}

function formatMarkdown(view: ReportView, maxFailedItems: number): string {
  const failed = new Map<string, ReportRow[]>();
  for (const row of view.rows) {
    if (row.outcome !== "failed" && row.outcome !== "error") continue;
    const rows = failed.get(row.itemId) ?? [];
    rows.push(row);
    failed.set(row.itemId, rows);
  }
  const cost = view.cost === undefined ? "" : `${round(view.cost)}${view.currency === undefined ? "" : ` ${md(view.currency)}`}`;
  const lines = [
    `## Evaluation of ${md(view.datasetId)}`,
    "",
    `Experiment ${md(view.experimentId)}: ${view.status}, ${view.itemCount} items, ${failed.size} with a failure or error.`,
    "",
    mdRow(["Scorer", "Mean", "Pass rate", "95% CI", "Cost", "p95"]),
    mdRow(Array.from({ length: 6 }, () => "---")),
    ...view.scorers.map(({ id, stats }) =>
      mdRow([
        md(id),
        round(stats?.mean),
        round(stats?.passRate),
        stats?.ci95 ? `${round(stats.ci95.low)} to ${round(stats.ci95.high)}` : "",
        "",
        "",
      ]),
    ),
    mdRow(["All", round(view.macroMean), "", "", cost, view.p95DurationMs === undefined ? "" : `${Math.round(view.p95DurationMs)} ms`]),
  ];
  if (view.failedGates.length) {
    lines.push("", "### Failed gates", "", ...view.failedGates.map((gate) => `- ${md(gate.message ?? gate.gate)}`));
  }
  if (failed.size) {
    const listed = [...failed].slice(0, maxFailedItems);
    lines.push("", "### Failed items", "", ...listed.map(([itemId, rows]) => `- ${md(itemId)}: ${rows.map(mdFailure).join("; ")}`));
    if (failed.size > listed.length) lines.push(`- and ${failed.size - listed.length} more`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * An RFC 4180 cell. Text a spreadsheet would run as a formula gets an apostrophe; numbers stay numbers. That includes
 * a formula character after `;`, a tab or a line break: an import with another separator starts a new cell there.
 */
function csvCell(value: string | number | undefined): string {
  if (value === undefined) return "";
  if (typeof value === "number") return String(value);
  const text = (/^[=+\-@\t\r\n＝＋－＠]/.test(value) ? `'${value}` : value).replace(
    /([;\t\r\n](?:[^\S\t\r\n]|["'])*)(?=[=+\-@＝＋－＠])/g,
    "$1'",
  );
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

const CSV_COLUMNS: Readonly<Record<string, (row: ReportRow, view: ReportView) => string | number | undefined>> = {
  experiment_id: (_row, view) => view.experimentId,
  dataset_id: (_row, view) => view.datasetId,
  item_id: (row) => row.itemId,
  scorer_id: (row) => row.scorerId,
  outcome: (row) => row.outcome,
  score: (row) => row.score,
  pass_threshold: (row) => row.passThreshold,
  records: (row) => row.records,
  trials: (row) => row.trials,
  duration_ms: (row) => row.durationMs,
  cost: (row) => row.cost,
  currency: (row) => row.currency,
  error_code: (row) => row.error?.code,
  reason: (row) => row.reason ?? row.error?.message,
};

function formatCsv(view: ReportView): string {
  const cells = Object.values(CSV_COLUMNS);
  const lines = view.rows.map((row) => cells.map((cell) => csvCell(cell(row, view))).join(","));
  return `${[Object.keys(CSV_COLUMNS).join(","), ...lines].join("\r\n")}\r\n`;
}

/**
 * Format a report as JUnit XML, Markdown or CSV: redacted first, escaped for the format, and bounded. The output
 * holds ids, scores, costs, scorer reasons and error messages, never inputs, expected values or transcripts.
 */
export function formatEvaluationReport(
  report: ExperimentReport,
  format: EvaluationReportFormat,
  options: FormatEvaluationReportOptions = {},
): string {
  const maxFailedItems = options.maxFailedItems ?? DEFAULT_REPORT_MAX_FAILED_ITEMS;
  if (!Number.isInteger(maxFailedItems) || maxFailedItems < 0) {
    throw new EvalError("maxFailedItems must be an integer >= 0", "ERR_PRISM_EVAL_REPORT_BOUNDS");
  }
  const formatters: Readonly<Record<EvaluationReportFormat, (view: ReportView) => string>> = {
    junit: formatJUnit,
    markdown: (view) => formatMarkdown(view, maxFailedItems),
    csv: formatCsv,
  };
  const formatter = own(formatters, format);
  if (!formatter) throw new EvalError("unknown report format; use junit, markdown or csv", "ERR_PRISM_EVAL_REPORT_BOUNDS");
  return boundReport(formatter(redactReport(projectReport(report, options), options)), options);
}
