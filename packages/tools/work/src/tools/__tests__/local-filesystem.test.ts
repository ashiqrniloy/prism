import { afterEach, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type CappedReadHandle, createLocalWorkFilesystem, readCapped } from "../local-filesystem.js";

const MAX_BYTES = 32 * 1024 * 1024;
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempFile(bytes: Uint8Array): Promise<{ root: string; path: string }> {
  const root = await mkdtemp(join(tmpdir(), "prism-local-fs-"));
  dirs.push(root);
  const path = join(root, "file.bin");
  await writeFile(path, bytes);
  return { root, path };
}

/** A handle over `content` that returns at most `chunk` bytes per read; `grow` appends after the first read. */
function stubHandle(content: Uint8Array, chunk: number, grow?: Uint8Array): CappedReadHandle & { reads: number } {
  let data = content;
  const stub = {
    reads: 0,
    async stat() {
      return { size: content.byteLength };
    },
    async read(buffer: Buffer, offset: number, length: number, position: number) {
      stub.reads += 1;
      if (stub.reads === 2 && grow !== undefined) {
        const next = new Uint8Array(data.byteLength + grow.byteLength);
        next.set(data);
        next.set(grow, data.byteLength);
        data = next;
      }
      const slice = data.subarray(position, position + Math.min(length, chunk));
      buffer.set(slice, offset);
      return { bytesRead: slice.byteLength };
    },
  };
  return stub;
}

test("small_read_allocates_file_size", async () => {
  const bytes = new Uint8Array(4096).fill(7);
  const { root, path } = await tempFile(bytes);
  const fs = createLocalWorkFilesystem(root);
  const alloc = spyOn(Buffer, "alloc");
  try {
    const read = await fs.readFile(path, { maxBytes: MAX_BYTES });
    assert.deepEqual(new Uint8Array(read), bytes);
    const sizes = alloc.mock.calls.map((call) => Number(call[0]));
    assert.ok(sizes.length > 0, "the read allocated through Buffer.alloc");
    assert.ok(Math.max(...sizes) <= 4097, `largest allocation ${Math.max(...sizes)} bytes`);
  } finally {
    alloc.mockRestore();
  }
});

test("oversize_file_fails_before_allocation", async () => {
  const { root, path } = await tempFile(new Uint8Array(2048));
  const fs = createLocalWorkFilesystem(root);
  const alloc = spyOn(Buffer, "alloc");
  try {
    await assert.rejects(fs.readFile(path, { maxBytes: 1024 }), /file exceeds the 1024 byte cap/);
    assert.equal(alloc.mock.calls.length, 0);
  } finally {
    alloc.mockRestore();
  }
});

test("file_at_the_cap_reads_whole", async () => {
  const bytes = new Uint8Array(1024).fill(3);
  const { root, path } = await tempFile(bytes);
  const read = await createLocalWorkFilesystem(root).readFile(path, { maxBytes: 1024 });
  assert.deepEqual(new Uint8Array(read), bytes);
});

test("short_reads_are_looped", async () => {
  const content = new Uint8Array(10 * 1024).map((_, i) => i % 251);
  const handle = stubHandle(content, 1024);
  const read = await readCapped(handle, MAX_BYTES);
  assert.deepEqual(new Uint8Array(read), content);
  assert.equal(handle.reads, 11, "ten 1 KiB reads and one at end of file");
});

test("growing_file_over_cap_fails", async () => {
  const handle = stubHandle(new Uint8Array(1000), 256, new Uint8Array(100));
  await assert.rejects(readCapped(handle, 1024), /file exceeds the 1024 byte cap/);
});

test("growing_file_under_cap_reads_whole", async () => {
  const content = new Uint8Array(100).fill(1);
  const grow = new Uint8Array(300).fill(2);
  const read = await readCapped(stubHandle(content, 64, grow), 1024);
  assert.equal(read.byteLength, 400);
  assert.equal(read[99], 1);
  assert.equal(read[100], 2);
});

test("empty_file_reads_empty", async () => {
  const { root, path } = await tempFile(new Uint8Array(0));
  const read = await createLocalWorkFilesystem(root).readFile(path, { maxBytes: 1024 });
  assert.equal(read.byteLength, 0);
});
