import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryValidationError } from "../../errors.js";
import type { MemoryVectorRecord } from "../../types.js";
import { type CreateMarkdownMemoryStoresOptions, createMarkdownMemoryStores, type MarkdownMemoryStores } from "../index.js";
import { INDEX_FILE, INDEX_PENDING_FILE, LOCK_FILE, LOG_FILE } from "../layout.js";

// Plan 219.3 Task 10: the opt-in coalesced `index.md` write.

const dirs: string[] = [];
const stores: MarkdownMemoryStores[] = [];
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-index-write-"));
  dirs.push(dir);
  return dir;
}
async function open(root: string, options: Partial<CreateMarkdownMemoryStoresOptions> = {}): Promise<MarkdownMemoryStores> {
  const store = await createMarkdownMemoryStores({ root, ...options });
  stores.push(store);
  return store;
}
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scope = { tenantId: "t", resourceId: "r", threadId: "a" };
const record = (id: string, text: string): MemoryVectorRecord => ({
  ...scope,
  id,
  text,
  embedding: [],
  sequence: 1,
  createdAt: "2026-12-06T00:00:00.000Z",
});
const read = (root: string, file: string) => readFileSync(join(root, file), "utf8");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const NOTES = [
  record("aaaa0001", "the deploy runs on fridays"),
  record("aaaa0002", "coffee order is a flat white"),
  record("aaaa0003", "the staging database is postgres"),
];

/** Writes the same notes, one batch each, then a delete and an invalidation. */
async function writeAll(store: MarkdownMemoryStores): Promise<void> {
  for (const note of NOTES) await store.vectorStore.upsert([note]);
  await store.vectorStore.delete({ tenantId: "t", resourceId: "r", ids: ["aaaa0002"] });
  await store.vectorStore.invalidate(scope, [{ id: "aaaa0003", reason: "revoked", at: "2026-12-06T00:00:01.000Z" }]);
}

test("each_batch_default_is_unchanged", async () => {
  const root = tempRoot();
  const store = await open(root);
  await store.vectorStore.upsert([NOTES[0]!]);
  // Written in the same batch, the lock released and no marker.
  expect(read(root, INDEX_FILE)).toContain("the deploy runs on fridays".slice(0, 10));
  expect(existsSync(join(root, LOCK_FILE))).toBe(false);
  expect(existsSync(join(root, INDEX_PENDING_FILE))).toBe(false);
  const explicit = await open(tempRoot(), { indexWrite: "each-batch" });
  await explicit.vectorStore.upsert([NOTES[0]!]);
  expect(read(explicit.root, INDEX_FILE)).toBe(read(root, INDEX_FILE));
});

test("coalesced_index_is_byte_equal_to_each_batch_after_flush", async () => {
  const eachRoot = tempRoot();
  const each = await open(eachRoot);
  await writeAll(each);
  const coalescedRoot = tempRoot();
  const coalesced = await open(coalescedRoot, { indexWrite: { coalesceMs: 10_000 } });
  await writeAll(coalesced);
  // The delete wrote the index at once, because it quotes the note's first lines; the write after it is deferred. The
  // marker is on disk, notes and log are already written.
  expect(read(coalescedRoot, INDEX_FILE)).not.toContain("flat white");
  expect(read(coalescedRoot, INDEX_FILE)).not.toBe(read(eachRoot, INDEX_FILE));
  expect(existsSync(join(coalescedRoot, INDEX_PENDING_FILE))).toBe(true);
  expect(read(coalescedRoot, LOG_FILE).split("\n").length).toBe(read(eachRoot, LOG_FILE).split("\n").length);
  await coalesced.flush();
  expect(read(coalescedRoot, INDEX_FILE)).toBe(read(eachRoot, INDEX_FILE));
  expect(existsSync(join(coalescedRoot, INDEX_PENDING_FILE))).toBe(false);
  expect(existsSync(join(coalescedRoot, LOCK_FILE))).toBe(false);
  // A flush with nothing pending writes nothing and takes no lasting lock.
  await coalesced.flush();
  expect(existsSync(join(coalescedRoot, LOCK_FILE))).toBe(false);
});

test("coalesced_index_is_written_once_the_interval_ends", async () => {
  const root = tempRoot();
  const store = await open(root, { indexWrite: { coalesceMs: 40 } });
  await store.vectorStore.upsert([NOTES[0]!]);
  await store.vectorStore.upsert([NOTES[1]!]);
  expect(read(root, INDEX_FILE)).not.toContain("aaaa0001");
  for (let waited = 0; waited < 2_000 && existsSync(join(root, INDEX_PENDING_FILE)); waited += 20) await sleep(20);
  await sleep(20);
  const index = read(root, INDEX_FILE);
  expect(index).toContain("aaaa0001");
  expect(index).toContain("aaaa0002");
  expect(existsSync(join(root, INDEX_PENDING_FILE))).toBe(false);
  expect(existsSync(join(root, LOCK_FILE))).toBe(false);
});

test("crash_between_write_and_index_is_repaired_on_open", async () => {
  const root = tempRoot();
  const store = await open(root, { indexWrite: { coalesceMs: 10_000 } });
  await store.vectorStore.upsert([NOTES[0]!]);
  // The tree as a crash leaves it: notes and the derived map written, `index.md` stale, the marker present.
  const crashed = tempRoot();
  cpSync(root, crashed, { recursive: true, filter: (path) => !path.endsWith(`/${LOCK_FILE}`) });
  expect(existsSync(join(crashed, INDEX_PENDING_FILE))).toBe(true);
  expect(read(crashed, INDEX_FILE)).not.toContain("aaaa0001");
  await open(crashed, { indexWrite: { coalesceMs: 10_000 } });
  expect(read(crashed, INDEX_FILE)).toContain("aaaa0001");
  expect(existsSync(join(crashed, INDEX_PENDING_FILE))).toBe(false);
  await store.flush();
  expect(read(crashed, INDEX_FILE)).toBe(read(root, INDEX_FILE));
});

test("close_and_lock_release_write_the_pending_index", async () => {
  const root = tempRoot();
  const store = await open(root, { indexWrite: { coalesceMs: 10_000 } });
  await store.vectorStore.upsert([NOTES[0]!]);
  // The lock stays held while the index is stale, across runs that do not touch the index.
  expect(existsSync(join(root, LOCK_FILE))).toBe(true);
  await store.updateResourceFile(scope, "project.md", () => "# project\n");
  expect(existsSync(join(root, LOCK_FILE))).toBe(true);
  // Reconcile writes the index and releases the lock.
  await store.reconcile();
  expect(read(root, INDEX_FILE)).toContain("aaaa0001");
  expect(existsSync(join(root, LOCK_FILE))).toBe(false);
  expect(existsSync(join(root, INDEX_PENDING_FILE))).toBe(false);
  await store.vectorStore.upsert([NOTES[1]!]);
  expect(read(root, INDEX_FILE)).not.toContain("aaaa0002");
  await store.close();
  expect(read(root, INDEX_FILE)).toContain("aaaa0002");
  expect(existsSync(join(root, LOCK_FILE))).toBe(false);
  expect(existsSync(join(root, INDEX_PENDING_FILE))).toBe(false);
  // Another writer on the root then opens without waiting on a lock.
  const next = await open(root, { lock: { timeoutMs: 200 } });
  expect(read(next.root, INDEX_FILE)).toContain("aaaa0002");
});

test("index_write_option_fails_closed", async () => {
  await expect(createMarkdownMemoryStores({ root: tempRoot(), indexWrite: { coalesceMs: 0 } })).rejects.toThrow(MemoryValidationError);
  await expect(createMarkdownMemoryStores({ root: tempRoot(), indexWrite: "sometimes" as unknown as "each-batch" })).rejects.toThrow(
    MemoryValidationError,
  );
  // Holding the lock past its stale age would let another process take it.
  await expect(
    createMarkdownMemoryStores({ root: tempRoot(), indexWrite: { coalesceMs: 30_000 }, lock: { staleMs: 30_000 } }),
  ).rejects.toThrow(/lock\.staleMs/);
});
