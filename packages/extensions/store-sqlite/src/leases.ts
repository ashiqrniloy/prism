import type { Database } from "bun:sqlite";
import { createSqlLeaseStore } from "@arnilo/prism-extensions/store-codecs";
import type { LeaseStore } from "@arnilo/prism-extensions/workflows";
import { SQLITE_LEASES_DDL } from "./ddl.js";
import { createSqliteDriver } from "./driver.js";

export function ensureSqliteLeasesSchema(database: Database): void {
  const hasTable = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prism_leases'").get();
  const hasIndex = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'prism_leases_expiry_idx'").get();
  if (hasTable && hasIndex) return;
  database.exec(SQLITE_LEASES_DDL);
}

export function createSqliteLeaseStore(database: Database): LeaseStore {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prism_leases'").get()) {
    database.transaction(() => ensureSqliteLeasesSchema(database)).immediate();
  } else {
    ensureSqliteLeasesSchema(database);
  }
  return createSqliteLeaseStoreOnMigratedDb(database);
}

export function createSqliteLeaseStoreOnMigratedDb(database: Database): LeaseStore {
  return createSqlLeaseStore(createSqliteDriver(database), { table: "prism_leases" });
}
