/**
 * Plan 258 Task 9: the JS search sniffs before it reads, and reads up to `maxConcurrency` files at
 * once while applying results in walk order.
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalRepositoryOperations, literalMatcher, type RepositoryFileMatcher } from "../repository.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-search-"));
  dirs.push(dir);
  return dir;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("JS search reads", () => {
  it("binary_file_charges_only_the_sniff", async () => {
    const root = await tempDir();
    const binary = Buffer.alloc(8 * 1024 * 1024, 0x61);
    binary[0] = 0;
    await writeFile(join(root, "blob.bin"), binary);
    const result = await createLocalRepositoryOperations().search({ root, query: "a" });
    assert.equal(result.filesSkippedBinary, 1);
    assert.equal(result.scannedBytes, 8192);
    assert.equal(result.matches.length, 0);
  });

  it("text_file_is_read_whole_after_the_sniff", async () => {
    const root = await tempDir();
    const body = `${"x".repeat(20_000)}\nneedle here\n`;
    await writeFile(join(root, "a.txt"), body);
    const result = await createLocalRepositoryOperations().search({ root, query: "needle" });
    assert.equal(result.scannedBytes, Buffer.byteLength(body));
    assert.deepEqual(
      result.matches.map((match) => [match.path, match.line, match.column]),
      [["a.txt", 2, 1]],
    );
  });

  it("scan_budget_still_truncates", async () => {
    const root = await tempDir();
    for (let index = 0; index < 4; index++) await writeFile(join(root, `f${index}.txt`), "y".repeat(1000));
    const result = await createLocalRepositoryOperations({ maxScanBytes: 2500, maxConcurrency: 1 }).search({ root, query: "z" });
    assert.equal(result.truncated, true);
    assert.equal(result.truncatedBy, "scan");
    assert.equal(result.scannedBytes, 2500);
  });

  it("search_reads_with_max_concurrency", async () => {
    const root = await tempDir();
    for (let index = 0; index < 12; index++) await writeFile(join(root, `f${String(index).padStart(2, "0")}.txt`), "hit\n");
    let active = 0;
    let peak = 0;
    const inner = literalMatcher("hit", true, 1024, 4096);
    const matcher: RepositoryFileMatcher = async (text, context) => {
      active++;
      peak = Math.max(peak, active);
      await sleep(20);
      active--;
      return inner(text, context);
    };
    const result = await createLocalRepositoryOperations({ maxConcurrency: 3 }).search({ root, query: "hit", matcher });
    assert.equal(result.matches.length, 12);
    assert.equal(peak, 3);
  });

  it("results_apply_in_walk_order_under_concurrency", async () => {
    const root = await tempDir();
    await mkdir(join(root, "d"));
    for (let index = 0; index < 6; index++) await writeFile(join(root, "d", `f${index}.txt`), `hit ${index}\n`);
    // Later files finish first; the match cap must still keep the first files in walk order.
    const inner = literalMatcher("hit", true, 1024, 4096);
    const matcher: RepositoryFileMatcher = async (text, context) => {
      const index = Number(text.trim().split(" ")[1]);
      await sleep((6 - index) * 10);
      return inner(text, context);
    };
    const result = await createLocalRepositoryOperations({ maxConcurrency: 6 }).search({ root, query: "hit", matcher, maxMatches: 2 });
    assert.deepEqual(
      result.matches.map((match) => match.path),
      ["d/f0.txt", "d/f1.txt"],
    );
    assert.equal(result.truncatedBy, "matches");
  });
});
