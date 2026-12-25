import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GovernedHarness, GovernedStore } from "../../../store-codecs/src/__tests__/retention-hold-cases.js";
import { createSqlitePersistence, type SqlitePersistenceOptions } from "../index.js";

/** Runs one shared case on a new SQLite file, with a second connection for the case's own SQL. */
export async function withGovernedStore(
  run: (harness: GovernedHarness & { readonly db: Database }) => Promise<void>,
  options: Partial<SqlitePersistenceOptions> = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "prism-governed-"));
  const filename = join(dir, "db.sqlite");
  const store = createSqlitePersistence({ filename, ...options });
  const db = new Database(filename);
  try {
    await run({
      store: store as unknown as GovernedStore,
      db,
      sql: async (text, params = []) =>
        db.prepare(text.replace(/\{(\w+)\}/g, "$1")).all(...(params as string[])) as Record<string, unknown>[],
    });
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
