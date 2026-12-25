import { test } from "bun:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import { runHostCommand } from "../run.js";

test("run_host_command_drains_before_dispose", async () => {
  const order: string[] = [];
  let release!: () => void;
  const work = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lifecycle = createHostLifecycle({ drainTimeoutMs: 100 });
  lifecycle.track(work, () => order.push("abort"));
  const signals = new EventEmitter();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const pending = runHostCommand({
    signals: ["SIGTERM"],
    signalSource: signals,
    lifecycle,
    onSignal: "stop",
    out: { async write() {}, async end() {} },
    err: () => undefined,
    open: () => ({ dispose: () => order.push("dispose") }),
    body: async ({ signal }) => {
      started();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return 0;
    },
  });
  await ready;
  signals.emit("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(order.length, 0, "the first signal starts draining before cleanup");
  release();
  order.push("work");
  assert.equal(await pending, 0);
  assert.deepEqual(order, ["work", "dispose"]);
});
