import { Database } from "bun:sqlite";
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSqlitePersistence } from "../persistence.js";

// Plan 246 Task 3 (stores-knowledge SK-4): concurrent first opens of a new SQLite file succeed.

const CHILD = fileURLToPath(new URL("./fixtures/open-child.ts", import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-sqlite-open-"));
  tempDirs.push(dir);
  return dir;
}

function runChild(args: string[], timeout = 30_000): Promise<string> {
  return new Promise((done, fail) => {
    execFile(process.execPath, args, { timeout }, (error, stdout, stderr) =>
      error ? fail(new Error(`child failed: ${stderr}`)) : done(stdout.trim()),
    );
  });
}

describe("sqlite concurrent first open", () => {
  it("concurrent_first_open_does_not_lock", async () => {
    const dir = tempDir();
    const results: string[] = [];
    for (let round = 0; round < 8; round++) {
      const filename = join(dir, `round-${round}.sqlite`);
      // Children take ~100–300 ms to start; release them together after that.
      const startAt = String(Date.now() + 1_000);
      results.push(...(await Promise.all(Array.from({ length: 4 }, () => runChild([CHILD, filename, startAt])))));
    }
    assert.deepEqual(
      results.filter((line) => line !== "ok"),
      [],
    );
    assert.equal(results.length, 32);
  }, 120_000);

  it("second_opener_waits_for_the_migrating_one", async () => {
    const filename = join(tempDir(), "held.sqlite");
    // The holder takes the write lock on a new WAL file, writes, and commits after 300 ms. A deferred
    // migration transaction would read first and then fail at once with a stale snapshot.
    const holder = `
      const { Database } = require("bun:sqlite");
      const db = new Database(process.argv.at(-1));
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("BEGIN IMMEDIATE");
      db.exec("PRAGMA user_version = 1");
      process.stdout.write("held\\n");
      Bun.sleepSync(300);
      db.exec("COMMIT");
      db.close();
    `;
    const held = new Promise<void>((done, fail) => {
      const child = execFile(process.execPath, ["-e", holder, filename], { timeout: 30_000 }, (error, _out, stderr) =>
        error ? fail(new Error(`holder failed: ${stderr}`)) : undefined,
      );
      child.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("held")) done();
      });
    });
    await held;
    const started = Date.now();
    const persistence = createSqlitePersistence({ filename });
    persistence.close();
    assert.ok(Date.now() - started >= 100, "the opener should have waited for the holder");
    const db = new Database(filename, { readonly: true });
    try {
      assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'prism_migrations'").get());
    } finally {
      db.close();
    }
  }, 60_000);

  it("reopen_does_not_bump_schema_version", () => {
    const filename = join(tempDir(), "schema-stable.sqlite");
    createSqlitePersistence({ filename }).close();
    const readSchemaVersion = () => {
      const db = new Database(filename, { readonly: true });
      try {
        return (db.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version;
      } finally {
        db.close();
      }
    };
    const before = readSchemaVersion();
    createSqlitePersistence({ filename }).close();
    assert.equal(readSchemaVersion(), before);
  });
});
