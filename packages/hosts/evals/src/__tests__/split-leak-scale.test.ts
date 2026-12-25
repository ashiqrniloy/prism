/** Time bounds: this file runs alone in the serial timing stage. */
import { test } from "bun:test";
import assert from "node:assert/strict";
import { type DatasetItem, defineDataset } from "../index.js";
import { mulberry32 } from "../scenarios.js";

const SPLITS = ["dev", "test", "heldout"] as const;

function texts(count: number, words: (random: () => number, index: number) => readonly string[]): DatasetItem[] {
  const random = mulberry32(7);
  return Array.from({ length: count }, (_, index) => ({
    id: `item-${index}`,
    input: words(random, index).join(" "),
    split: SPLITS[index % SPLITS.length],
  }));
}
const word = (random: () => number) => `w${Math.floor(random() * 5_000)}`;

const cpuMs = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1_000;
};

/**
 * CPU time of the leak check alone: the same dataset with and without it. CPU time leaves out the wait for a
 * core on a busy host, which can be several times the work itself.
 */
function checkMs(items: readonly DatasetItem[]): number {
  const plainStart = cpuMs();
  defineDataset({ id: "scale", items });
  const checkedStart = cpuMs();
  assert.equal(defineDataset({ id: "scale", items, leakCheck: { nearDuplicate: {} } }).items.length, items.length);
  return cpuMs() - checkedStart - (checkedStart - plainStart);
}

test("leak_check_scales_to_10000_items", () => {
  const ms = checkMs(texts(10_000, (random) => Array.from({ length: 30 }, () => word(random))));
  assert.ok(ms < 2_000, `10,000 items took ${Math.round(ms)} ms of CPU`);
});

test("leak_check_scales_on_templated_items", () => {
  // Every item shares one sentence frame, so about half of all cross-split pairs are compared: the slow case.
  const frame = "please check the current state of the order and tell the customer when it will arrive at".split(" ");
  const ms = checkMs(texts(5_000, (random) => [...frame, ...Array.from({ length: 12 }, () => word(random))]));
  assert.ok(ms < 15_000, `5,000 templated items took ${Math.round(ms)} ms of CPU`);
});

test("leak_check_scales_on_injection_items", () => {
  // One task under many attacks, and one attack over many tasks: one half of each pair is always equal.
  const random = mulberry32(9);
  const text = (length: number) => Array.from({ length }, () => word(random)).join(" ");
  const [task, attack] = [text(8), text(40)];
  const ms = checkMs(
    Array.from({ length: 4_000 }, (_, index) => ({
      id: `item-${index}`,
      input: index < 2_000 ? task : text(8),
      split: SPLITS[index % SPLITS.length],
      metadata: { injection: { attackId: `a${index}`, payload: index < 2_000 ? text(40) : attack } },
    })),
  );
  assert.ok(ms < 3_000, `4,000 injection items took ${Math.round(ms)} ms of CPU`);
});
