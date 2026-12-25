import type { Database } from "bun:sqlite";
import {
  ROLLBACK_021_POLICY_DECISIONS,
  ROLLBACK_022_LEGAL_HOLD_EXPIRY,
  ROLLBACK_023_DATA_KEYS,
  ROLLBACK_024_EVENT_POSITION,
  ROLLBACK_025_TOOL_RESULTS,
} from "../ddl.js";

/** Takes a current database back to schema 20 with the published rollbacks, newest first. */
export function rewindToSchema20(db: Database): void {
  for (const rollback of [
    ROLLBACK_025_TOOL_RESULTS,
    ROLLBACK_024_EVENT_POSITION,
    ROLLBACK_023_DATA_KEYS,
    ROLLBACK_022_LEGAL_HOLD_EXPIRY,
    ROLLBACK_021_POLICY_DECISIONS,
  ]) {
    db.exec(rollback);
  }
}
