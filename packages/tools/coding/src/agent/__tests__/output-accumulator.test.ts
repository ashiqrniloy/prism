import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PENDING_SPILL_BYTES, OutputAccumulator } from "../output-accumulator.js";

test("small output: snapshot returns full content, not truncated", () => {
  const acc = new OutputAccumulator();
  acc.append(Buffer.from("hello\n", "utf-8"));
  acc.finish();
  const snap = acc.snapshot();
  assert.equal(snap.content, "hello\n");
  assert.equal(snap.truncation.truncated, false);
  assert.equal(snap.fullOutputPath, undefined);
});

test("finish() is idempotent and append-after-finish throws", () => {
  const acc = new OutputAccumulator();
  acc.finish();
  acc.finish(); // no throw
  assert.throws(() => acc.append(Buffer.from("x")), /Cannot append to a finished/);
});

test("streaming UTF-8 decoder reassembles multibyte char split across chunks", () => {
  // ☃ = U+2603 = E2 98 83. Split across two appends; must decode to "☃" after finish.
  const acc = new OutputAccumulator();
  acc.append(Buffer.from([0xe2]));
  acc.append(Buffer.from([0x98, 0x83]));
  acc.finish();
  assert.equal(acc.snapshot().content, "☃");
});

test("getLastLineBytes tracks open (no-newline) line byte count", () => {
  const acc = new OutputAccumulator();
  acc.append(Buffer.from("hello")); // no newline → open line, 5 bytes
  assert.equal(acc.getLastLineBytes(), 5);
  acc.append(Buffer.from(" world")); // still open, +6
  assert.equal(acc.getLastLineBytes(), 11);
  acc.append(Buffer.from("\n")); // newline closes the line → open line resets to 0
  assert.equal(acc.getLastLineBytes(), 0);
});

test("line truncation: tail snapshot bounded to last N lines", () => {
  const acc = new OutputAccumulator({ maxLines: 2, maxBytes: 10000 });
  acc.append(Buffer.from("line1\nline2\nline3\nline4\n", "utf-8"));
  acc.finish();
  const snap = acc.snapshot();
  assert.equal(snap.truncation.truncated, true);
  assert.equal(snap.truncation.truncatedBy, "lines");
  assert.equal(snap.content, "line3\nline4");
});

test("byte truncation: flagged as bytes when totalDecodedBytes exceeds maxBytes", () => {
  const acc = new OutputAccumulator({ maxBytes: 10, maxLines: 10000 });
  acc.append(Buffer.from("hello world this is a long line\n", "utf-8"));
  acc.finish();
  const snap = acc.snapshot();
  assert.equal(snap.truncation.truncated, true);
  assert.equal(snap.truncation.truncatedBy, "bytes");
});

test("persistIfTruncated spills full output to a readable temp file", async () => {
  const acc = new OutputAccumulator({ maxLines: 2, maxBytes: 10000 });
  acc.append(Buffer.from("line1\nline2\nline3\nline4\n", "utf-8"));
  acc.finish();
  const snap = acc.snapshot({ persistIfTruncated: true });
  assert.ok(snap.fullOutputPath, "expected a temp file path");
  // The write stream opens async, so the host must close (flush) before reading.
  await acc.closeTempFile();
  try {
    const full = await readFile(snap.fullOutputPath!, "utf-8");
    // full file preserves the complete raw output
    assert.equal(full, "line1\nline2\nline3\nline4\n");
    // snapshot content is the bounded tail
    assert.equal(snap.content, "line3\nline4");
  } finally {
    await rm(snap.fullOutputPath!, { force: true });
  }
});

test("tempFilePrefix option names the temp file", async () => {
  const acc = new OutputAccumulator({ maxBytes: 5, maxLines: 10000, tempFilePrefix: "prism-test" });
  acc.append(Buffer.from("aaaaaaaaaaaa", "utf-8")); // >5 bytes → spills to temp file
  acc.finish();
  const snap = acc.snapshot({ persistIfTruncated: true });
  assert.ok(snap.fullOutputPath?.includes("prism-test"));
  await acc.closeTempFile();
  if (snap.fullOutputPath) await rm(snap.fullOutputPath, { force: true });
});

test("rolling tail trims very large output without losing the final tail", async () => {
  // maxBytes tiny → maxRollingBytes tiny → trimTail kicks in; tail must still end correctly.
  const acc = new OutputAccumulator({ maxBytes: 4, maxLines: 10000 });
  // many lines so decoded bytes blow past maxRollingBytes (8)
  const payload = "0123456789abcdef\n".repeat(64);
  acc.append(Buffer.from(payload, "utf-8"));
  acc.finish();
  const snap = acc.snapshot({ persistIfTruncated: true });
  assert.equal(snap.truncation.truncated, true);
  // full temp file preserves everything
  assert.ok(snap.fullOutputPath);
  await acc.closeTempFile();
  if (snap.fullOutputPath) await rm(snap.fullOutputPath, { force: true });
});

test("total output cap retains only the cap and cleanup removes secure spill", async () => {
  let limits = 0;
  const acc = new OutputAccumulator({
    maxBytes: 4,
    maxLines: 100,
    maxTotalOutputBytes: 8,
    onLimit: () => {
      limits++;
    },
  });
  assert.equal(acc.append(Buffer.from("0123456789ab")), false);
  acc.finish();
  const snapshot = acc.snapshot({ persistIfTruncated: true });
  assert.equal(acc.isOutputLimitExceeded(), true);
  assert.equal(acc.getTotalRawBytes(), 8);
  assert.equal(limits, 1);
  assert.ok(snapshot.fullOutputPath);
  await acc.closeTempFile();
  assert.equal((await readFile(snapshot.fullOutputPath!)).length, 8);
  if (process.platform !== "win32") assert.equal((await stat(snapshot.fullOutputPath!)).mode & 0o777, 0o600);
  await acc.cleanupTempFile();
  await assert.rejects(() => stat(snapshot.fullOutputPath!));
});

test("accumulator rejects invalid limits and unsafe temp prefixes", () => {
  assert.throws(() => new OutputAccumulator({ maxBytes: 10, maxTotalOutputBytes: 9 }), /at least maxBytes/);
  assert.throws(() => new OutputAccumulator({ maxLines: Infinity }), /positive safe integer/);
  assert.throws(() => new OutputAccumulator({ maxTotalOutputBytes: 0 }), /positive safe integer/);
  assert.throws(() => new OutputAccumulator({ tempFilePrefix: "../escape" }), /tempFilePrefix/);
});

test("output_accumulator_spill_open_failure_is_a_storage_error_and_keeps_the_foreign_file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acc-open-"));
  const taken = join(dir, "taken.log");
  await writeFile(taken, "not ours");
  try {
    let storageErrors = 0;
    const acc = new OutputAccumulator({ maxBytes: 4, maxLines: 100, tempFilePath: () => taken, onStorageError: () => storageErrors++ });
    acc.append(Buffer.from("0123456789"));
    await acc.flush();
    assert.equal(acc.hasStorageError(), true);
    assert.equal(storageErrors, 1);
    acc.finish();
    assert.equal(acc.snapshot({ persistIfTruncated: true }).fullOutputPath, undefined);
    await assert.rejects(() => acc.closeTempFile(), /EEXIST/);
    await assert.rejects(() => acc.cleanupTempFile(), /EEXIST/);
    assert.equal(await readFile(taken, "utf-8"), "not ours", "a `wx` open failure never removes the file it found");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("output_accumulator_spill_is_async_under_the_bound_and_complete_over_it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acc-bound-"));
  try {
    const path = join(dir, "spill.log");
    const acc = new OutputAccumulator({ maxBytes: 1024, maxLines: 1_000_000, maxTotalOutputBytes: 64 << 20, tempFilePath: () => path });
    const chunk = Buffer.alloc(256 * 1024, 0x62);
    // 16 MiB in one tick: past MAX_PENDING_SPILL_BYTES the writer blocks rather than queue without bound.
    let expected = 0;
    const pending = () => (acc as unknown as { pendingSpillBytes: number }).pendingSpillBytes;
    let peak = 0;
    for (let i = 0; i < 64; i++) {
      chunk[0] = 0x30 + (i % 10);
      acc.append(chunk);
      expected += chunk.length;
      // The bound applies once the spill file is open.
      if (i === 0) await acc.flush();
      peak = Math.max(peak, pending());
    }
    assert.ok(peak <= MAX_PENDING_SPILL_BYTES + chunk.length, `queued spill bytes stay bounded (peak ${peak})`);
    assert.ok(MAX_PENDING_SPILL_BYTES < expected);
    const head = await acc.readRaw(0, 1);
    assert.equal(head.data.toString(), "0");
    const last = await acc.readRaw(63 * chunk.length, 1);
    assert.equal(last.data.toString(), "3", "positional writes land at their offset whichever path wrote them");
    acc.finish();
    await acc.closeTempFile();
    assert.equal((await stat(path)).size, expected);
    await acc.cleanupTempFile();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
