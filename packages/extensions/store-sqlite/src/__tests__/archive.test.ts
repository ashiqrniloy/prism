import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  PersistenceLifecycleError,
  type RetentionArchive,
  type RetentionArchiveItem,
  readSessionArchive,
} from "@arnilo/prism-extensions/store-codecs";
import { seedRows } from "../../../store-codecs/src/__tests__/retention-hold-cases.js";
import { ARCHIVE_CASES, assertArchiveServicesAreLate } from "../../../store-codecs/src/__tests__/retention-sweep-cases.js";
import sqliteStore from "../index.js";
import { withGovernedStore } from "./governed-store.js";

describe("sqlite archive before delete", () => {
  for (const [name, run] of ARCHIVE_CASES) {
    const archives: Record<string, RetentionArchive> = {};
    it(name, () => withGovernedStore((harness) => run({ ...harness, archives }), { archives }));
  }

  it("the package entry finds an archive service at use", () => {
    const config = { path: ":memory:" };
    return assertArchiveServicesAreLate(config, (prism) => sqliteStore.setup(prism));
  });
});

describe("readSessionArchive", () => {
  /** One archived session, as text. */
  async function archived(): Promise<string> {
    let item: RetentionArchiveItem | undefined;
    const archives = {
      vault: {
        write: async (written: RetentionArchiveItem) => {
          item = written;
          return { ref: "r", sha256: written.sha256 };
        },
      },
    };
    await withGovernedStore(
      async (harness) => {
        await seedRows(harness);
        await harness.store.lifecycle.putRetentionPolicy({
          tenantId: "tenant-a",
          maxAgeDays: 1,
          archiveStore: "vault",
          metadata: { default: true },
        });
        assert.equal((await harness.store.lifecycle.sweep()).archived, 1);
      },
      { archives },
    );
    assert.ok(item);
    return Buffer.from(item.bytes).toString("utf8");
  }

  const refused = (error: unknown) =>
    error instanceof PersistenceLifecycleError && error.code === "ERR_PRISM_LIFECYCLE_ARCHIVE_INVALID" && !error.message.includes("CANARY");

  it("reads_a_v1_archive_without_tool_results", async () => {
    const v2 = await archived();
    // What the store wrote before it kept tool results.
    const v1 = v2.replace("prism-session-archive-v2", "prism-session-archive-v1").replace(',"prism_tool_results":0', "");
    assert.notEqual(v1.length, v2.length);
    const read = await readSessionArchive(v1);
    assert.equal(read.format, "prism-session-archive-v1");
    assert.deepEqual([read.entries.length, read.ledger.toolCalls.length, read.ledger.toolResults], [1, 1, []]);
    const row = `${JSON.stringify({ table: "prism_tool_results", row: { id: "CANARY" } })}\n`;
    await assert.rejects(readSessionArchive(v1 + row), refused, "v1 has no such table");
    await assert.rejects(readSessionArchive(v2.replace(',"prism_tool_results":0', "")), refused, "v2 must count it");
  });

  it("refuses_an_archive_that_is_cut_off_or_changed", async () => {
    const text = await archived();
    const lines = text.trimEnd().split("\n");
    const without = (table: string) => `${lines.filter((line) => !line.includes(`"table":"${table}"`)).join("\n")}\n`;
    for (const [name, bad] of [
      ["empty", ""],
      ["no last newline", text.trimEnd()],
      ["cut in a line", text.slice(0, -20)],
      ["cut after a line", `${lines.slice(0, -1).join("\n")}\n`],
      ["no session row", without("prism_sessions")],
      ["no entry row", without("prism_session_entries")],
      ["another format", text.replace("prism-session-archive-v2", "prism-session-archive-v3")],
      ["an unknown table", text.replace('"table":"prism_usage"', '"table":"CANARY"')],
      ["an entry of another session", text.replace('"id":"en","session_id":"s"', '"id":"en","session_id":"CANARY"')],
      ["a column that is not JSON", text.replace('"message":"{', '"message":"CANARY{')],
    ] as const) {
      if (bad !== "") assert.notEqual(bad, text, name);
      await assert.rejects(readSessionArchive(bad), refused, name);
    }
  });
});
