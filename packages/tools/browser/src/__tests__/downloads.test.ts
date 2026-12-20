/**
 * Plan 264 Task 2: downloads reserve their slot before they stream and account their bytes per
 * chunk against one live aggregate, so concurrent downloads cannot pass `maxDownloads` or
 * `maxDownloadAggregateBytes` (probe p7: six concurrent downloads under `maxDownloads: 2` and a
 * 1 MB aggregate ended with 6 files and 3.6 MB on disk).
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { createDownloadBudget, quarantineDownload, resolveBrowserLimits } from "../index.js";
import type { PlaywrightDownload } from "../types.js";
import { FakeDownload } from "./fake-playwright.js";

/** A download whose body streams in `chunks` pieces with a tick between them, so streams interleave. */
class ChunkedDownload implements PlaywrightDownload {
  cancelled = false;
  constructor(
    private readonly name: string,
    private readonly chunkBytes: number,
    private readonly chunks: number,
    private readonly failAfter?: number,
  ) {}
  url(): string {
    return `https://example.com/${this.name}`;
  }
  suggestedFilename(): string {
    return this.name;
  }
  async createReadStream(): Promise<NodeJS.ReadableStream> {
    const { chunkBytes, chunks, failAfter } = this;
    return Readable.from(
      (async function* () {
        for (let i = 0; i < chunks; i++) {
          if (failAfter !== undefined && i === failAfter) throw new Error("network reset");
          await sleep(1);
          yield Buffer.alloc(chunkBytes, 1);
        }
      })(),
    );
  }
  async cancel(): Promise<void> {
    this.cancelled = true;
  }
}

async function withQuarantine(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "prism-dl-budget-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function diskBytes(dir: string): Promise<{ files: number; bytes: number }> {
  const names = await readdir(dir);
  let bytes = 0;
  for (const name of names) bytes += (await stat(join(dir, name))).size;
  return { files: names.length, bytes };
}

describe("download budget reservation", () => {
  it("concurrent_downloads_respect_max_downloads", async () => {
    await withQuarantine(async (quarantine) => {
      const limits = resolveBrowserLimits({ maxDownloads: 2, maxDownloadBytes: 1_000_000, maxDownloadAggregateBytes: 10_000_000 });
      const budget = createDownloadBudget();
      const downloads = Array.from(
        { length: 6 },
        (_, i) => new FakeDownload(`https://example.com/f${i}`, `f${i}.bin`, Buffer.alloc(1000, i)),
      );
      const settled = await Promise.allSettled(downloads.map((d) => quarantineDownload(d, { quarantine }, limits, budget)));
      const ok = settled.filter((s) => s.status === "fulfilled");
      const refused = settled.filter((s) => s.status === "rejected");
      assert.equal(ok.length, 2);
      assert.equal(refused.length, 4);
      for (const r of refused) assert.match(String((r as PromiseRejectedResult).reason), /maxDownloads 2 exceeded/);
      assert.equal(downloads.filter((d) => d.cancelled).length, 4);
      assert.equal(budget.count, 2);
      assert.equal(budget.items.size, 2);
      assert.deepEqual(await diskBytes(quarantine), { files: 2, bytes: 2000 });
    });
  });

  it("concurrent_downloads_respect_aggregate_bytes", async () => {
    await withQuarantine(async (quarantine) => {
      // Six 600 KB downloads (probe p7's sizes) under a 1 MB aggregate: at most one fits.
      const limits = resolveBrowserLimits({ maxDownloads: 10, maxDownloadBytes: 1_000_000, maxDownloadAggregateBytes: 1_000_000 });
      const budget = createDownloadBudget();
      const downloads = Array.from({ length: 6 }, (_, i) => new ChunkedDownload(`f${i}.bin`, 60_000, 10));
      const settled = await Promise.allSettled(downloads.map((d) => quarantineDownload(d, { quarantine }, limits, budget)));
      const refused = settled.filter((s) => s.status === "rejected");
      for (const r of refused) assert.match(String((r as PromiseRejectedResult).reason), /maxDownloadAggregateBytes 1000000/);
      const ok = settled.filter((s) => s.status === "fulfilled");
      assert.ok(ok.length <= 1, `at most one 600 KB download fits a 1 MB aggregate, got ${ok.length}`);
      const disk = await diskBytes(quarantine);
      assert.ok(disk.bytes <= 1_000_000, `disk holds ${disk.bytes} bytes`);
      assert.equal(disk.files, ok.length, "partial files of cancelled downloads are removed");
      assert.equal(budget.count, ok.length, "cancelled downloads return their slot");
      assert.equal(budget.aggregateBytes, ok.length * 600_000, "cancelled downloads return their bytes");
      assert.ok(downloads.filter((d) => d.cancelled).length >= 5);
    });
  });

  it("failed_download_releases_its_slot", async () => {
    await withQuarantine(async (quarantine) => {
      const limits = resolveBrowserLimits({ maxDownloads: 1, maxDownloadBytes: 1_000_000, maxDownloadAggregateBytes: 1_000_000 });
      const budget = createDownloadBudget();
      const failing = new ChunkedDownload("broken.bin", 1000, 5, 3);
      await assert.rejects(() => quarantineDownload(failing, { quarantine }, limits, budget), /download quarantine failed/);
      assert.equal(budget.count, 0);
      assert.equal(budget.aggregateBytes, 0);
      assert.deepEqual(await diskBytes(quarantine), { files: 0, bytes: 0 });

      // An over-cap download also releases what it streamed.
      const big = new ChunkedDownload("big.bin", 400_000, 3);
      await assert.rejects(() => quarantineDownload(big, { quarantine, maxBytes: 500_000 }, limits, budget), /maxDownloadBytes 500000/);
      assert.equal(budget.count, 0);
      assert.equal(budget.aggregateBytes, 0);

      // The freed slot takes the next download.
      const meta = await quarantineDownload(
        new FakeDownload("https://example.com/ok", "ok.bin", Buffer.from("ok")),
        { quarantine },
        limits,
        budget,
      );
      assert.equal(meta.bytes, 2);
      assert.equal(budget.count, 1);
      assert.equal(budget.aggregateBytes, 2);
      assert.deepEqual(await diskBytes(quarantine), { files: 1, bytes: 2 });
    });
  });
});
