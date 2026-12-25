import type { Database } from "bun:sqlite";
import { type ContentCodec, createSqlCheckpointStore } from "@arnilo/prism-extensions/store-codecs";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import { SQLITE_CHECKPOINTS_ADD_FENCING_TOKEN_DDL, SQLITE_CHECKPOINTS_DDL } from "./ddl.js";
import { createSqliteDriver } from "./driver.js";

export function ensureSqliteCheckpointsSchema(database: Database): void {
  const columns = database.prepare("PRAGMA table_info(prism_checkpoints)").all() as { name: string }[];
  const hasIndex = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'prism_checkpoints_list_idx'").get();
  if (columns.length > 0 && hasIndex && columns.some((column) => column.name === "fencing_token")) return;
  if (columns.length === 0 || !hasIndex) {
    database.exec(SQLITE_CHECKPOINTS_DDL);
  }
  const after = database.prepare("PRAGMA table_info(prism_checkpoints)").all() as { name: string }[];
  if (!after.some((column) => column.name === "fencing_token")) {
    database.exec(SQLITE_CHECKPOINTS_ADD_FENCING_TOKEN_DDL);
  }
}

/** A checkpoint store that sets up only its own table. It has no legal-hold table, so its deletes check no hold. */
export function createSqliteCheckpointStore(database: Database, maxQueryLimit?: number): CheckpointStore {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prism_checkpoints'").get()) {
    database.transaction(() => ensureSqliteCheckpointsSchema(database)).immediate();
  } else {
    ensureSqliteCheckpointsSchema(database);
  }
  return createSqlCheckpointStore(createSqliteDriver(database), { table: "prism_checkpoints", maxQueryLimit });
}

export function createSqliteCheckpointStoreOnMigratedDb(database: Database, maxQueryLimit?: number, codec?: ContentCodec): CheckpointStore {
  return createSqlCheckpointStore(createSqliteDriver(database), {
    table: "prism_checkpoints",
    maxQueryLimit,
    holds: "prism_legal_holds",
    codec,
  });
}
