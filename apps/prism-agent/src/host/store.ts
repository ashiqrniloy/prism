import { type AgentConfig, createSessionIndex, type SessionIndex } from "@arnilo/prism";
import { createSqlitePersistence, sqliteStore } from "@arnilo/prism-extensions/store-sqlite";
import type { HostConfig } from "./config.js";

/** One SQLite file, listed on every agent. Not `AgentConfig.store`. */
export function sqlitePackage(path: string) {
  return sqliteStore({ path });
}

/** A second handle on the same file. Delegate children are not in it. `close()` releases the SQLite handle. */
export function sessionIndex(filename: string): SessionIndex & { close(): void } {
  const persistence = createSqlitePersistence({ filename });
  return Object.assign(createSessionIndex(persistence), { close: () => persistence.close() });
}

/** With `recovery` on, runs are recorded in the same SQLite file so `prism-agent recover` can list the interrupted ones. */
export function runLedgerConfig(config: HostConfig): Pick<AgentConfig, "runLedger"> {
  return config.recovery === undefined ? {} : { runLedger: createSqlitePersistence({ filename: config.storePath }) };
}
