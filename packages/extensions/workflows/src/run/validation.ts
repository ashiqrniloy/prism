/** validation (0.2.5 plan 025 Task 1 split). Moved verbatim from run.ts; public surface unchanged behind the barrel. */

import type { JsonObject } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { serializePart } from "../checkpoint-core.js";
import { WorkflowCheckpointError, WorkflowRuntimeError } from "../errors.js";
import { DEFAULT_MAX_STATE_BYTES, DEFAULT_MAX_STATE_HISTORY } from "../limits.js";
import type { RunWorkflowOptions } from "../types.js";
import { assertWithinBytes, redactValue, stableStringify } from "../util.js";
import { cloneState, deleteStateHistoryPart, recordStateHistoryPart } from "./checkpoint.js";
import type { SchedulerState } from "./main.js";

export async function validateState(state: SchedulerState, options: RunWorkflowOptions, premeasuredBytes?: number): Promise<void> {
  const maxBytes = state.workflow.limits?.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES;
  if (premeasuredBytes !== undefined) {
    if (premeasuredBytes > maxBytes) {
      throw new WorkflowCheckpointError(`Workflow state exceeds max bytes (${premeasuredBytes} > ${maxBytes})`);
    }
  } else {
    const cached = state.parts.history.get(state.stateVersion);
    if (cached && cached.value === state.state) {
      if (cached.bytes > maxBytes) {
        throw new WorkflowCheckpointError(`Workflow state exceeds max bytes (${cached.bytes} > ${maxBytes})`);
      }
    } else {
      assertWithinBytes(state.state, maxBytes, "Workflow state");
    }
  }
  if (state.workflow.state?.schema && !options.validateState) {
    throw new WorkflowRuntimeError("Workflow state schema requires validateState", "ERR_PRISM_WORKFLOW_STATE_VALIDATOR");
  }
  if (options.validateState) {
    await awaitSignal(
      Promise.resolve(
        options.validateState({
          value: cloneState(state.state),
          schema: state.workflow.state?.schema,
          signal: options.signal,
        }),
      ),
      options.signal,
    );
  }
}

/** The promise, or the signal's reason if that comes first. The promise itself is not stopped. */
export async function awaitSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(ignore("the abort is reported instead"));
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function updateWorkflowState(
  state: SchedulerState,
  patch: JsonObject,
  updateOptions: import("../types.js").WorkflowStateUpdateOptions | undefined,
  options: RunWorkflowOptions,
): Promise<Readonly<JsonObject>> {
  return commitWorkflowState(state, options, (current) =>
    updateOptions?.mode === "replace" ? cloneState(patch) : { ...cloneState(current), ...cloneState(patch) },
  );
}

/**
 * Apply a finished nested run's changes to the parent state as one version: top-level keys the child added or
 * changed (canonical JSON comparison against `base`, the child's starting state) are set, keys it removed are
 * removed, and every other key of the parent's current state is kept. On a key both changed, the child wins.
 */
export async function applyWorkflowStateDelta(
  state: SchedulerState,
  base: JsonObject,
  final: JsonObject,
  options: RunWorkflowOptions,
): Promise<Readonly<JsonObject>> {
  return commitWorkflowState(state, options, (current) => {
    const next: Record<string, JsonObject[string]> = cloneState(current);
    for (const [key, value] of Object.entries(final)) {
      if (!Object.hasOwn(base, key) || stableStringify(base[key]) !== stableStringify(value)) next[key] = structuredClone(value);
    }
    for (const key of Object.keys(base)) {
      if (!Object.hasOwn(final, key)) delete next[key];
    }
    return next;
  });
}

async function commitWorkflowState(
  state: SchedulerState,
  options: RunWorkflowOptions,
  compute: (current: JsonObject) => JsonObject,
): Promise<Readonly<JsonObject>> {
  let result: JsonObject = state.state;
  const update = state.stateChain
    .catch(ignore("an earlier state update rejected its own caller; this update still runs"))
    .then(async () => {
      const next = compute(state.state);
      const redacted = redactValue(next, options.redactor);
      const part = serializePart(redacted) ?? { value: redacted, json: "null", bytes: 4 };
      const candidate: SchedulerState = { ...state, state: redacted };
      await validateState(candidate, options, part.bytes);
      state.state = redacted;
      state.stateVersion += 1;
      state.stateHistory.set(state.stateVersion, redacted);
      recordStateHistoryPart(state.parts, state.stateVersion, redacted, part);
      evictStateHistory(state);
      result = cloneState(redacted);
    });
  state.stateChain = update.catch(ignore("the caller awaits the update itself; this tail only keeps the chain alive"));
  await update;
  return result;
}

/**
 * Keep version 0 (the run's initial state: a resumed nested child computes its delta from it) and the newest
 * `maxStateHistory` versions; older versions are dropped, so a long-lived cycle's history stays bounded.
 */
function evictStateHistory(state: SchedulerState): void {
  const maxHistory = state.workflow.limits?.maxStateHistory ?? DEFAULT_MAX_STATE_HISTORY;
  const oldestKept = state.stateVersion - maxHistory + 1;
  for (const version of state.stateHistory.keys()) {
    if (version !== 0 && version < oldestKept) {
      state.stateHistory.delete(version);
      deleteStateHistoryPart(state.parts, version);
    }
  }
}

/** Resolve the effective fan-out limit for a node. */
