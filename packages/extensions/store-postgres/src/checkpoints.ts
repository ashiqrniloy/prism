import { type ContentCodec, createSqlCheckpointStore, type StoreDriver, staleCheckpoint } from "@arnilo/prism-extensions/store-codecs";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import type { Pool } from "pg";
import { buildPostgresCheckpointsDdl } from "./ddl.js";
import { createPostgresDriver, retryingSetup } from "./driver.js";
import { lockPostgresHolds } from "./hold-lock.js";
import { qualifyTable } from "./identifiers.js";
import { PostgresRowLevelSecurityError } from "./rls.js";
import { postgresTables } from "./store-context.js";

/** A checkpoint store that sets up only its own table. It has no legal-hold table, so its deletes check no hold. */
export function createPostgresCheckpointStore(pool: Pool, schema = "prism", maxQueryLimit?: number): CheckpointStore {
  return createPostgresCheckpointStoreInternal(pool, schema, maxQueryLimit, false);
}

export function createPostgresCheckpointStoreOnMigratedDb(
  pool: Pool,
  schema = "prism",
  maxQueryLimit?: number,
  codec?: ContentCodec,
): CheckpointStore {
  return createPostgresCheckpointStoreInternal(pool, schema, maxQueryLimit, true, codec);
}

function createPostgresCheckpointStoreInternal(
  pool: Pool,
  schema: string,
  maxQueryLimit: number | undefined,
  skipSchemaSetup: boolean,
  codec?: ContentCodec,
): CheckpointStore {
  const store = createSqlCheckpointStore(createPostgresDriver(pool), {
    table: qualifyTable(schema, "prism_checkpoints"),
    maxQueryLimit,
    codec,
    ...(skipSchemaSetup
      ? {
          holds: postgresTables(pool, schema).holds,
          lockHolds: (tx: StoreDriver) => lockPostgresHolds(tx, schema, "shared"),
        }
      : { ready: retryingSetup(() => pool.query(buildPostgresCheckpointsDdl(schema))) }),
  });
  return {
    ...store,
    async saveCheckpoint(input) {
      try {
        return await store.saveCheckpoint(input);
      } catch (error) {
        // Under row-level security the key belongs to a hidden record. As without it, that looks like a lost race.
        if (error instanceof PostgresRowLevelSecurityError) throw staleCheckpoint(input.version);
        throw error;
      }
    },
  };
}
