import { randomUUID } from "node:crypto";
import { open, rename, rm, writeFile } from "node:fs/promises";
import type { EvaluationRecord, Usage } from "@arnilo/prism";
import { asRecord } from "@arnilo/prism/util";
import { EvalError } from "./errors.js";
import { reportMaxBytes, serializeEvaluationReport } from "./threshold.js";
import type { EvaluationReportOutputOptions, ExperimentItemResult, ExperimentReport, ReadBaselineOptions } from "./types.js";

const SCHEMA_VERSION = 1;

type Trial = ExperimentItemResult["trials"][number];

/** One evaluation as stored: what paired comparison reads, without reason, metadata or run ids. */
type BaselineRecord = Pick<EvaluationRecord, "scorerId" | "status" | "score"> & { readonly trialIndex?: number };

interface BaselineItem extends Pick<ExperimentItemResult["item"], "id" | "split" | "tags"> {
  readonly trials: readonly Trial[];
  readonly evaluations: readonly BaselineRecord[];
}

interface BaselineFile {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly createdAt: string;
  readonly datasetContentHash: string;
  readonly scorers: readonly string[];
  readonly manifest?: ExperimentReport["manifest"];
  readonly report: Pick<ExperimentReport, "experimentId" | "datasetId" | "datasetVersion" | "split" | "status" | "aggregate" | "trials"> & {
    readonly items: readonly BaselineItem[];
  };
}

const baselineError = (message: string) => new EvalError(message, "ERR_PRISM_EVAL_BASELINE");

/** The error code of a failed file call. The file name is the host's own, so the message does not repeat it. */
function fileError(action: "read" | "written", cause: unknown): EvalError {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";
  return new EvalError(`baseline could not be ${action}: ${code}`, "ERR_PRISM_EVAL_BASELINE", { cause });
}

function slimUsage(usage: Usage): Usage {
  const { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, cost, currency, estimated } = usage;
  return { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, cost, currency, estimated };
}

function slimItem({ item, trials, evaluations }: ExperimentItemResult): BaselineItem {
  return {
    id: item.id,
    split: item.split,
    tags: item.tags,
    trials: trials.map(({ status, reason, durationMs, costComplete, usage }) => ({
      status,
      reason,
      durationMs,
      costComplete,
      usage: usage && slimUsage(usage),
    })),
    evaluations: evaluations.map(({ scorerId, status, score, metadata }) => ({
      scorerId,
      status,
      score,
      trialIndex: typeof metadata?.trialIndex === "number" ? metadata.trialIndex : undefined,
    })),
  };
}

/**
 * Write a report as a baseline file that `readBaseline` and both regression gates accept. It keeps ids, tags,
 * scores, usage and the aggregate, and leaves out inputs, answers, transcripts, reasons and errors, so it can be
 * committed. The file is redacted, bounded, and replaced atomically.
 */
export async function writeBaseline(report: ExperimentReport, path: string, options: EvaluationReportOutputOptions = {}): Promise<void> {
  const { datasetContentHash, experimentId, datasetId, datasetVersion, split, status, aggregate, trials } = report;
  if (!datasetContentHash) throw baselineError("a baseline needs a report with a datasetContentHash");
  const file: BaselineFile = {
    schemaVersion: SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    datasetContentHash,
    scorers: Object.keys(aggregate.scorers),
    manifest: report.manifest,
    report: { experimentId, datasetId, datasetVersion, split, status, aggregate, trials, items: report.items.map(slimItem) },
  };
  const text = `${serializeEvaluationReport(file, options)}\n`;
  // Same directory, so that the rename is atomic.
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text, { flag: "wx" });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw fileError("written", error);
  }
}

/** Read the file through one handle, so that the size check and the read see the same file. */
async function readBounded(path: string, maxBytes: number): Promise<string> {
  try {
    const handle = await open(path, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw baselineError("baseline is not a file");
      if (stat.size > maxBytes) throw baselineError(`baseline is larger than maxBytes ${maxBytes}`);
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw error instanceof EvalError ? error : fileError("read", error);
  }
}

/** Fail with the field's name, never its value: the file may have been edited by hand or in a pull request. */
function check(condition: unknown, field: string): asserts condition {
  if (!condition) throw baselineError(`baseline is malformed: ${field}`);
}

function parseBaseline(text: string): BaselineFile {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw baselineError("baseline is not JSON");
  }
  const file = asRecord(json);
  check(file, "root");
  if (file.schemaVersion !== SCHEMA_VERSION) throw baselineError(`baseline has another schemaVersion; expected ${SCHEMA_VERSION}`);
  check(typeof file.datasetContentHash === "string" && file.datasetContentHash, "datasetContentHash");
  check(typeof file.createdAt === "string", "createdAt");
  const report = asRecord(file.report);
  check(report, "report");
  check(typeof report.experimentId === "string", "report.experimentId");
  check(typeof report.datasetId === "string", "report.datasetId");
  check(asRecord(asRecord(report.aggregate)?.scorers), "report.aggregate.scorers");
  check(Array.isArray(report.items), "report.items");
  for (const value of report.items) {
    const item = asRecord(value);
    check(typeof item?.id === "string", "report.items.id");
    check(item.tags === undefined || Array.isArray(item.tags), "report.items.tags");
    check(Array.isArray(item.trials) && item.trials.every((trial) => asRecord(trial)), "report.items.trials");
    check(
      Array.isArray(item.evaluations) && item.evaluations.every((record) => typeof asRecord(record)?.scorerId === "string"),
      "report.items.evaluations",
    );
  }
  return json as BaselineFile;
}

/**
 * Read a baseline for `maximumRegression` and `maximumCostRegression`. A baseline of another dataset version is
 * refused with `ERR_PRISM_EVAL_BASELINE`, as is a missing, oversized or malformed file. The report has no inputs,
 * results or reasons, and its record ids are made up: use it as a baseline only.
 */
export async function readBaseline(path: string, options: ReadBaselineOptions): Promise<ExperimentReport> {
  const { createdAt, datasetContentHash, manifest, report } = parseBaseline(await readBounded(path, reportMaxBytes(options.maxBytes)));
  if (datasetContentHash !== options.datasetContentHash) {
    throw baselineError("baseline belongs to another dataset version; write a new baseline for this dataset");
  }
  const { experimentId, datasetId } = report;
  const items = report.items.map(
    ({ id, split, tags, trials, evaluations }): ExperimentItemResult => ({
      item: { id, split, tags, input: undefined },
      trials,
      evaluations: evaluations.map(({ scorerId, status, score, trialIndex }, index) => ({
        id: `${experimentId}/${id}/${index}`,
        scorerId,
        status,
        score,
        sampled: status !== "skipped",
        datasetId,
        itemId: id,
        experimentId,
        createdAt,
        ...(trialIndex === undefined ? {} : { metadata: { trialIndex } }),
      })),
    }),
  );
  return { ...report, datasetContentHash, manifest, items, evaluations: items.flatMap((item) => item.evaluations) };
}
