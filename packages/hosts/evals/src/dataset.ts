import { createHash } from "node:crypto";
import { isRecord } from "@arnilo/prism/util";
import { EvalDatasetError } from "./errors.js";
import { findCrossSplitNearDuplicate } from "./similarity.js";
import type { Dataset, DatasetItem, DefineDatasetInput, LeakCheckOptions, Split } from "./types.js";
import { copySimulatorBinding } from "./user-simulator.js";
import { canonicalDigest, canonicalJson } from "./util.js";

export function validateSplit(value: unknown): asserts value is Split {
  if (value !== "dev" && value !== "test" && value !== "heldout") throw new EvalDatasetError("invalid dataset split");
}

function freezeJson<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * The same input (canonical JSON hash) in `dev` and in `heldout` under two ids leaks the held-out set
 * into development: fail closed and name both ids. An injection spec (`metadata.injection`, written by
 * `createInjectionDataset`) is part of what the agent sees, so it joins the hash: one task crossed with
 * two attacks is two inputs. Other metadata (provenance, curated output) does not.
 */
function rejectCrossSplitDuplicates(
  items: readonly {
    readonly id: string;
    readonly input: unknown;
    readonly split?: Split;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }[],
): void {
  const seen = new Map<string, { readonly id: string; readonly split: Split }>();
  for (const item of items) {
    if (item.split !== "dev" && item.split !== "heldout") continue;
    let key: string;
    try {
      const injection = item.metadata?.injection;
      const hashed = injection === undefined ? item.input : { input: item.input, injection };
      key = canonicalDigest(hashed);
    } catch (cause) {
      throw new EvalDatasetError("dataset not serializable", { cause });
    }
    const other = seen.get(key);
    if (other && other.split !== item.split) {
      throw new EvalDatasetError(`dataset item ${item.id} (${item.split}) has the same input as ${other.id} (${other.split})`);
    }
    if (!other) seen.set(key, { id: item.id, split: item.split });
  }
}

/** The attack text alone: its id, carrier and goal do not change what the agent reads. */
const injectedText = (injection: unknown): unknown =>
  isRecord(injection) && typeof injection.payload === "string" ? injection.payload : injection;

/** Fail closed on a near-duplicate pair in two splits. The error names ids and splits, never the text. */
function rejectNearDuplicates(items: readonly DatasetItem[], leakCheck: LeakCheckOptions): void {
  const pair = findCrossSplitNearDuplicate(
    items.map(({ id, split, input, metadata }) => ({ id, split, content: input, context: injectedText(metadata?.injection) })),
    leakCheck.nearDuplicate,
  );
  if (!pair) return;
  const { left, right, similarity } = pair;
  throw new EvalDatasetError(
    `dataset item ${right.id} (${right.split}) is a near duplicate of ${left.id} (${left.split}): similarity ${similarity.toFixed(2)}`,
    { code: "ERR_PRISM_EVAL_SPLIT_LEAK" },
  );
}

/** Create an immutable, content-addressed JSON snapshot. Duplicate item ids fail closed. */
export function defineDataset<TInput = unknown, TExpected = unknown>(
  input: DefineDatasetInput<TInput, TExpected>,
): Dataset<TInput, TExpected> {
  if (!input || typeof input.id !== "string" || !input.id.trim()) throw new EvalDatasetError("dataset id is required");
  if (!Array.isArray(input.items)) throw new EvalDatasetError("dataset items must be an array");
  if (input.canary !== undefined && (typeof input.canary !== "string" || input.canary.length > 128)) {
    throw new EvalDatasetError("dataset canary must be a string of at most 128 chars");
  }
  const seen = new Set<string>();
  const items = Array.from(input.items).map((item, index) => {
    const itemId = typeof item?.id === "string" ? item.id.trim() : "";
    if (!itemId) throw new EvalDatasetError(`dataset item at index ${index} is missing id`);
    if (seen.has(itemId)) throw new EvalDatasetError(`duplicate dataset item id: ${itemId}`);
    seen.add(itemId);
    if (item.split !== undefined) validateSplit(item.split);
    if (
      item.tags !== undefined &&
      (!Array.isArray(item.tags) ||
        item.tags.length > 16 ||
        Array.from(item.tags).some((tag: unknown) => typeof tag !== "string" || tag.length > 64))
    )
      throw new EvalDatasetError("invalid dataset tags");
    if (
      item.label !== undefined &&
      (!item.label ||
        !["human", "model", "curated", "synthetic"].includes(item.label.source) ||
        (item.label.adjudicated !== undefined && typeof item.label.adjudicated !== "boolean") ||
        (item.label.by !== undefined && typeof item.label.by !== "string"))
    )
      throw new EvalDatasetError("invalid dataset label");
    return { ...item, id: itemId };
  });
  rejectCrossSplitDuplicates(items);
  let dataset: Dataset<TInput, TExpected>;
  try {
    const canonical = canonicalJson(items);
    const snapshot = JSON.parse(canonical) as typeof items;
    items.forEach((item, index) => {
      const source = item.input as { kind?: string; user?: object } | null;
      const target = snapshot[index]!.input as { user?: object } | null;
      if (source?.kind === "scenario" && source.user && target?.user) copySimulatorBinding(source.user, target.user);
    });
    dataset = freezeJson({
      id: input.id.trim(),
      version: input.version,
      canary: input.canary,
      contentHash: `sha256:${createHash("sha256").update(canonical).digest("hex")}`,
      items: snapshot,
      metadata:
        input.metadata || input.canary !== undefined
          ? JSON.parse(
              canonicalJson({
                ...input.metadata,
                ...(input.canary !== undefined ? { canary: input.canary } : {}),
              }),
            )
          : undefined,
    });
  } catch (cause) {
    throw new EvalDatasetError("dataset not serializable", { cause });
  }
  if (input.leakCheck) rejectNearDuplicates(dataset.items, input.leakCheck);
  return dataset;
}
