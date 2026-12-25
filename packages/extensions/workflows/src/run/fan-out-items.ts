/** Per-item outcomes of a fan-out node: what to reuse, what to record, and what each item may cost the checkpoint. */
import { createHash } from "node:crypto";
import type { SecretRedactor } from "@arnilo/prism";
import { errorMessage } from "@arnilo/prism/util";
import { arrayByteLength } from "../checkpoint-core.js";
import { WorkflowRuntimeError } from "../errors.js";
import { DEFAULT_MAX_CONCURRENCY } from "../limits.js";
import type { FanOutItemOutcome, FanOutNodeDefinition, RunWorkflowOptions, WorkflowNodeContext, WorkflowNodeItemRecord } from "../types.js";
import { errorCode, type MeasuredNodeOutput, measureJsonBytes, measureNodeOutput, redactValue, tryStableStringify } from "../util.js";
import { recordNodeItem, resolveMaxNodeOutputBytes } from "./checkpoint.js";
import type { RuntimeNodeState, SchedulerState } from "./main.js";

export const CHECKPOINT_BOUNDS_CODE = "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS";

export interface FanOutItems {
  /** Hash of the item; undefined without checkpoints, or for an item JSON cannot carry. */
  key(index: number): string | undefined;
  /** The result of an item an earlier attempt or process finished; undefined when the item has to run. */
  finished(index: number): { readonly result: unknown } | undefined;
  /** Records a finished item and returns its entry of the node output; throws, or returns the failure, when it does not fit. */
  succeed(index: number, output: unknown): Promise<unknown>;
  /** Throws under "failFast"; under "all" records the failure and returns its outcome. */
  fail(index: number, error: unknown): Promise<unknown>;
}

export function itemConcurrency(node: { readonly maxConcurrency?: number }, state: SchedulerState, options: RunWorkflowOptions): number {
  const limit = state.workflow.limits?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  return Math.min(node.maxConcurrency ?? limit, options.concurrency ?? limit, limit);
}

/** Identifies an item across a resume. Undefined for an item JSON cannot carry: it runs, but is never recorded. */
export function itemKey(item: unknown, redactor?: SecretRedactor): string | undefined {
  try {
    const json = tryStableStringify(redactValue(item, redactor));
    if (json === undefined && item !== undefined) return undefined;
    return createHash("sha256")
      .update(json ?? "undefined")
      .digest("hex")
      .slice(0, 32);
  } catch {
    return undefined;
  }
}

/** An item output, redacted and measured. One over `maxNodeOutputBytes` fails with the checkpoint-bounds code. */
export function measureItemOutput(label: string, output: unknown, state: SchedulerState, options: RunWorkflowOptions): MeasuredNodeOutput {
  try {
    return measureNodeOutput(output, { maxNodeOutputBytes: resolveMaxNodeOutputBytes(state, options), redactor: options.redactor });
  } catch (error) {
    if (errorCode(error) !== "ERR_PRISM_WORKFLOW_CHECKPOINT") throw error;
    throw new WorkflowRuntimeError(`${label}: ${errorMessage(error)}`, CHECKPOINT_BOUNDS_CODE);
  }
}

const EMPTY_SUCCESS_BYTES = measureJsonBytes({ ok: true });
const SUCCESS_WRAPPER_BYTES = measureJsonBytes({ ok: true, value: 0 }) - 1;

export function createFanOutItems(input: {
  readonly node: FanOutNodeDefinition;
  readonly ctx: WorkflowNodeContext;
  readonly items: readonly unknown[];
  readonly state: SchedulerState;
  readonly nodeState: RuntimeNodeState;
  readonly options: RunWorkflowOptions;
  readonly persist: () => Promise<void>;
}): FanOutItems {
  const { node, ctx, items, state, nodeState, options, persist } = input;
  const all = node.settle === "all";
  const durable = options.checkpoints !== undefined && node.checkpointItems !== false;
  const keys = options.checkpoints ? items.map((item) => itemKey(item, options.redactor)) : [];
  const reused = new Map<number, WorkflowNodeItemRecord>();
  for (const record of durable ? (nodeState.items ?? []) : []) {
    const known = keys[record.index] !== undefined && record.key === keys[record.index];
    if (known && (record.status === "succeeded" || (all && record.status === "failed"))) reused.set(record.index, record);
  }
  // A timed-out attempt runs on beside its retry, so it may not write to the node state they share.
  const live = () => !ctx.signal?.aborted;
  if (live()) nodeState.items = reused.size === 0 ? undefined : [...reused.values()];

  const maxOutputBytes = resolveMaxNodeOutputBytes(state, options);
  let settled = 0;
  let settledBytes = 0;
  const count = (bytes: number) => {
    settled += 1;
    settledBytes += bytes;
  };
  const successBytes = (omitted: boolean, bytes: number) => {
    if (!all) return bytes;
    return omitted ? EMPTY_SUCCESS_BYTES : SUCCESS_WRAPPER_BYTES + bytes;
  };
  const success = (value: unknown): unknown => (all ? ({ ok: true, value } satisfies FanOutItemOutcome) : value);
  const failure = (error: WorkflowNodeItemRecord["error"]): FanOutItemOutcome => ({
    ok: false,
    error: error ?? { message: "Item failed" },
  });
  for (const record of reused.values()) {
    if (record.status === "failed") count(measureJsonBytes(failure(record.error)));
    else count(successBytes(record.output === undefined, measureJsonBytes(record.output)));
  }

  const fail = async (index: number, error: unknown): Promise<unknown> => {
    if (!all) throw error;
    const code = errorCode(error);
    const outcome = failure(redactValue({ message: errorMessage(error), ...(code === undefined ? {} : { code }) }, options.redactor));
    if (!durable || !live()) return outcome;
    count(measureJsonBytes(outcome));
    const key = keys[index];
    if (key !== undefined && !outcome.ok) {
      const recorded = recordNodeItem(state, nodeState, { index, key, status: "failed", error: outcome.error }, options);
      if (recorded) await persist();
    }
    return outcome;
  };

  return {
    key: (index) => keys[index],
    finished(index) {
      const record = reused.get(index);
      if (!record) return undefined;
      return { result: record.status === "failed" ? failure(record.error) : success(record.output) };
    },
    async succeed(index, output) {
      if (!durable || !live()) return success(output);
      const label = `Fan-out "${ctx.nodeId}" item ${index}`;
      const key = keys[index];
      let measured: MeasuredNodeOutput;
      try {
        measured = measureItemOutput(label, output, state, options);
        const bytes = successBytes(measured.omitted, measured.bytes);
        const total = arrayByteLength(settledBytes + bytes, settled + 1);
        if (total > maxOutputBytes) {
          throw new WorkflowRuntimeError(
            `${label}: the outputs so far exceed max bytes (${total} > ${maxOutputBytes})`,
            CHECKPOINT_BOUNDS_CODE,
          );
        }
        const record: WorkflowNodeItemRecord = {
          index,
          key,
          status: "succeeded",
          ...(measured.omitted ? {} : { output: measured.value }),
        };
        if (key !== undefined && !recordNodeItem(state, nodeState, record, options)) {
          throw new WorkflowRuntimeError(`${label}: checkpoint would exceed maxCheckpointBytes`, CHECKPOINT_BOUNDS_CODE);
        }
        count(bytes);
      } catch (error) {
        return fail(index, error);
      }
      if (key !== undefined) await persist();
      return success(measured.value);
    },
    fail,
  };
}
