import type { Pool } from "pg";
import { buildRollback021Ddl, buildRollback022Ddl, buildRollback023Ddl, buildRollback024Ddl, buildRollback025Ddl } from "../ddl.js";

/** Takes a current schema back to schema 20 with the published rollbacks, newest first. */
export async function rewindToSchema20(pool: Pool, schema: string): Promise<void> {
  for (const rollback of [buildRollback025Ddl, buildRollback024Ddl, buildRollback023Ddl, buildRollback022Ddl, buildRollback021Ddl]) {
    await pool.query(rollback(schema));
  }
}
