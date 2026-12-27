/**
 * Reads every note of a SQLite memory store without touching the file. Sleep packs notes (plan 223.1 Task 4), so plain
 * SQL no longer sees their text: this opens a temporary copy with the product's store, which also migrates an old schema.
 */
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";

/** The whole records, thread by thread. */
export async function readStoreNotes(path) {
  const dir = mkdtempSync(join(tmpdir(), "prism-store-notes-"));
  try {
    const copy = join(dir, "notes.sqlite");
    copyFileSync(path, copy);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copy}-wal`);
    const stores = await createSqliteMemoryStores({ path: copy });
    try {
      const db = new Database(copy, { readonly: true });
      const threads = db
        .query(
          "SELECT DISTINCT tenant_id AS tenantId, resource_id AS resourceId, thread_id AS threadId FROM semantic_memory ORDER BY 1, 2, 3",
        )
        .all();
      db.close();
      const notes = [];
      for (const thread of threads) notes.push(...(await stores.vectorStore.getByThread(thread)));
      return notes;
    } finally {
      stores.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
