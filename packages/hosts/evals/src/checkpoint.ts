import type { EvaluationRecord, OwnershipScope, RunResult, SecretRedactor, Usage } from "@arnilo/prism";
import { isRecord } from "@arnilo/prism/util";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import { EvalError } from "./errors.js";
import { RESUME_PAGE_SIZE } from "./limits.js";
import { pages } from "./trace.js";
import type { EvalManifest, EvaluationSampling, ExperimentItemResult } from "./types.js";
import { canonicalDigest, exactOwnershipMatches, ownerDigest, ownerOf, redactEvaluationRecord } from "./util.js";

const NAMESPACE = "prism.eval";
const SCHEMA_VERSION = 1;

/** What must match for a saved trial to count in a resumed experiment. */
export interface TrialFingerprint {
  readonly datasetId: string;
  readonly datasetContentHash: string;
  /** Sorted. */
  readonly scorerIds: readonly string[];
  /** Sorted ids of the scorers declared a hard invariant: the flag is stamped on each saved record. */
  readonly invariantScorerIds: readonly string[];
  /** Which records a trial has depends on this; see `samplingPlan`. */
  readonly sampling?: string;
  readonly trials: number;
  readonly seed?: number;
  /** Digest of the run manifest. */
  readonly manifest?: string;
}

const FINGERPRINT_FIELDS = [
  "datasetId",
  "datasetContentHash",
  "scorerIds",
  "invariantScorerIds",
  "sampling",
  "trials",
  "seed",
  "manifest",
] as const;

export interface TrialCheckpointScope {
  readonly experimentId: string;
  readonly ownership?: OwnershipScope;
  readonly fingerprint: TrialFingerprint;
  /** Applied to errors and evaluation records before they are saved. */
  readonly redactor?: SecretRedactor;
  readonly signal?: AbortSignal;
}

/** One settled trial. Loaded from a checkpoint, `result` has no text, content or messages. */
export interface TrialOutcome {
  readonly result?: RunResult;
  readonly accounting: ExperimentItemResult["trials"][number];
  readonly evaluations: readonly EvaluationRecord[];
  readonly error?: ExperimentItemResult["error"];
}

/** The saved trials of one experiment and owner. */
export interface TrialCheckpoints {
  get(itemId: string, trialIndex: number): TrialOutcome | undefined;
  /** Create-only: a trial another process saved meanwhile fails. */
  save(itemId: string, trialIndex: number, trial: TrialOutcome): Promise<void>;
}

/** The sampling settings as one string: a store may reorder object keys. Functions count only as present. */
export const samplingPlan = ({ rate, rates = {}, seed, strata, always }: EvaluationSampling): string =>
  JSON.stringify([rate ?? null, Object.entries(rates).sort(), seed ?? null, strata !== undefined, always !== undefined]);

export const manifestDigest = (manifest: EvalManifest): string => `sha256:${canonicalDigest(manifest)}`;

/**
 * Load every saved trial before the first write: checkpoint pages are ordered by update time, so a write
 * between two pages would shift them. A saved trial of another fingerprint fails the run. Once `signal`
 * aborts, reading stops with what it has; no trial runs after that.
 */
export async function openTrialCheckpoints(store: CheckpointStore, scope: TrialCheckpointScope): Promise<TrialCheckpoints> {
  const { experimentId, fingerprint, redactor, signal } = scope;
  const owner = ownerOf(scope.ownership);
  // Encoded, because ids may contain "/".
  const keyPrefix = `${encodeURIComponent(experimentId)}/${ownerDigest(owner)}/`;
  const trialKey = (itemId: string, trialIndex: number) => `${keyPrefix}${encodeURIComponent(itemId)}/${trialIndex}`;

  const saved = new Map<string, TrialOutcome>();
  const rows = await pages(
    async (cursor) =>
      signal?.aborted
        ? { items: [] }
        : await store.listCheckpoints({ ...owner, namespace: NAMESPACE, keyPrefix, limit: RESUME_PAGE_SIZE, cursor }),
    Number.POSITIVE_INFINITY,
  );
  for (const row of rows) {
    if (exactOwnershipMatches(owner, row)) saved.set(row.key, decodeTrial(row.value, fingerprint, experimentId));
  }

  return {
    get: (itemId, trialIndex) => saved.get(trialKey(itemId, trialIndex)),
    async save(itemId, trialIndex, trial) {
      try {
        // No signal: a finished trial is paid for, so an abort does not drop it.
        await store.saveCheckpoint({
          ...owner,
          namespace: NAMESPACE,
          key: trialKey(itemId, trialIndex),
          version: 1,
          expectedVersion: 0,
          category: "trial",
          value: { schemaVersion: SCHEMA_VERSION, fingerprint, ...encodeTrial(trial, redactor) },
        });
      } catch (cause) {
        throw new EvalError(`trial ${trialIndex} of item ${JSON.stringify(itemId)} could not be saved`, "ERR_PRISM_EVAL_EXPERIMENT", {
          cause,
        });
      }
    },
  };
}

/** A trial without its transcript: no result text, simulated turns, provider usage metadata or trial error cause. */
function encodeTrial({ result, accounting, evaluations, error }: TrialOutcome, redactor: SecretRedactor | undefined) {
  const { simulation, usage, ...rest } = accounting;
  const { cause: _cause, ...info } = error ?? { message: "" };
  return {
    accounting: { ...rest, usage: countsOnly(usage), ...(simulation ? { simulation: { ...simulation, turns: [] } } : {}) },
    evaluations: evaluations.map((record) => redactEvaluationRecord(record, redactor)),
    ...(error ? { error: redactor ? redactor.redact(info) : info } : {}),
    ...(result
      ? {
          result: {
            sessionId: result.sessionId,
            runId: result.runId,
            traceId: result.traceId,
            status: result.status,
            stopReason: result.stopReason,
            usage: countsOnly(result.usage),
          },
        }
      : {}),
  };
}

function countsOnly(usage: Usage | undefined): Usage | undefined {
  if (!usage) return undefined;
  const { metadata: _metadata, ...counts } = usage;
  return counts;
}

function decodeTrial(value: unknown, expected: TrialFingerprint, experimentId: string): TrialOutcome {
  const row = isRecord(value) && value.schemaVersion === SCHEMA_VERSION ? value : undefined;
  const actual = row?.fingerprint as TrialFingerprint | undefined;
  const field = actual
    ? FINGERPRINT_FIELDS.find((name) => JSON.stringify(actual[name]) !== JSON.stringify(expected[name]))
    : "schemaVersion";
  if (field) {
    throw new EvalError(
      `experiment ${JSON.stringify(experimentId)} has saved trials with another ${field}; use a new experimentId`,
      "ERR_PRISM_EVAL_RESUME_MISMATCH",
    );
  }
  const { accounting, evaluations, error, result } = row as unknown as TrialOutcome;
  return { accounting, evaluations, error, ...(result ? { result: { ...result, text: "", content: [], messages: [] } } : {}) };
}
