import { createSqlCheckpointStore } from "@arnilo/prism-extensions/store-codecs";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import type { Pool } from "pg";
import { buildPostgresCheckpointsDdl } from "./ddl.js";
import { createPostgresDriver, retryingSetup } from "./driver.js";
import { qualifyTable } from "./identifiers.js";

export function createPostgresCheckpointStore(pool: Pool, schema = "prism", maxQueryLimit?: number): CheckpointStore {
  return createPostgresCheckpointStoreInternal(pool, schema, maxQueryLimit, false);
}

export function createPostgresCheckpointStoreOnMigratedDb(pool: Pool, schema = "prism", maxQueryLimit?: number): CheckpointStore {
  return createPostgresCheckpointStoreInternal(pool, schema, maxQueryLimit, true);
}

function createPostgresCheckpointStoreInternal(
  pool: Pool,
  schema: string,
  maxQueryLimit: number | undefined,
  skipSchemaSetup: boolean,
): CheckpointStore {
  return createSqlCheckpointStore(createPostgresDriver(pool), {
    table: qualifyTable(schema, "prism_checkpoints"),
    maxQueryLimit,
    ...(skipSchemaSetup ? {} : { ready: retryingSetup(() => pool.query(buildPostgresCheckpointsDdl(schema))) }),
  });
}
