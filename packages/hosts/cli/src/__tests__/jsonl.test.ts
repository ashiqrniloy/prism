import { test } from "bun:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { createJsonlWriter } from "../jsonl.js";

test("jsonl_writer_waits_for_drain_and_loses_nothing", async () => {
  const chunks: Buffer[] = [];
  let drainEvents = 0;
  let backpressured = false;

  const slow = new Writable({
    highWaterMark: 1024,
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      if (chunks.length % 8 === 0) {
        setTimeout(callback, 1);
      } else {
        callback();
      }
    },
  });
  slow.on("drain", () => {
    drainEvents += 1;
  });
  const origWrite = slow.write.bind(slow);
  slow.write = ((chunk: unknown, ...rest: unknown[]) => {
    const ok = (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    if (!ok) backpressured = true;
    return ok;
  }) as typeof slow.write;

  const writer = createJsonlWriter(slow);
  const payload = "x".repeat(64 * 1024);
  const count = 52; // > 3.2 MiB total
  for (let i = 0; i < count; i += 1) {
    await writer.write({ type: "chunk", index: i, text: payload });
  }
  await writer.write({ type: "host.exit", code: 0 });
  await writer.end();

  const output = Buffer.concat(chunks).toString("utf8");
  assert.ok(output.length > 3_000_000, `expected > 3MB, got ${output.length}`);
  assert.equal(backpressured, true, "expected slow writable to trigger backpressure");
  assert.ok(drainEvents > 0, "expected drain events to fire");

  const lines = output.split("\n").filter((line) => line.length > 0);
  assert.equal(lines.length, count + 1);
  for (let i = 0; i < count; i += 1) {
    const parsed = JSON.parse(lines[i] ?? "null") as { type?: string; index?: number };
    assert.equal(parsed.type, "chunk");
    assert.equal(parsed.index, i);
  }
  assert.deepEqual(JSON.parse(lines.at(-1) ?? "null"), { type: "host.exit", code: 0 });
});

test("jsonl_writer_does_not_wait_for_drain_when_write_succeeds", async () => {
  const chunks: Buffer[] = [];
  let drainRegistered = false;
  const fast = new Writable({
    highWaterMark: 64 * 1024,
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  const origOnce = fast.once.bind(fast);
  fast.once = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
    if (event === "drain") drainRegistered = true;
    return origOnce(event, listener);
  }) as typeof fast.once;

  const writer = createJsonlWriter(fast);
  await writer.write({ ok: true });
  await writer.end();
  assert.equal(drainRegistered, false);
  assert.equal(Buffer.concat(chunks).toString("utf8"), '{"ok":true}\n');
});

test("jsonl_writer_end_is_idempotent_and_safe_on_stdout", async () => {
  const writer = createJsonlWriter(process.stdout);
  const first = writer.end();
  const second = writer.end();
  assert.equal(first, second);
  await first;
  assert.equal(process.stdout.writableEnded, false);
});

test("jsonl_writer_rejects_failed_write_without_poisoning_next_write", async () => {
  const seen: string[] = [];
  let failNext = true;
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      if (failNext) {
        failNext = false;
        callback(new Error("boom"));
        return;
      }
      seen.push(chunk.toString());
      callback();
    },
  });
  // Capture sync error thrown inside writeLine test via overriding stream.write for the first call.
  const origWrite = stream.write.bind(stream);
  let throwFirst = true;
  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (throwFirst) {
      throwFirst = false;
      throw new Error("sync write failure");
    }
    return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof stream.write;

  const writer = createJsonlWriter(stream);
  await assert.rejects(() => writer.write({ n: 1 }), /sync write failure/);
  failNext = false;
  await writer.write({ n: 2 });
  await writer.end();
  assert.deepEqual(seen, ['{"n":2}\n']);
});
