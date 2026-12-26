import { Database } from "bun:sqlite";
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgent, createSessionEntry, definePackage } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { describePolicyLedgerStore } from "../../../governance/src/policy/__tests__/store-suite.js";
import {
  assertOneChain,
  assertTamperingIsFound,
  assertUnstorableTextIsRefused,
  ledgerDecision,
} from "../../../store-codecs/src/__tests__/policy-ledger-cases.js";
import sqliteStore, { configureSqliteDatabase, createSqlitePersistence, createSqlitePolicyDecisionStore } from "../index.js";

// Plan 272 Task 4: the governance ledger on SQLite.

const CHILD = fileURLToPath(new URL("./fixtures/ledger-child.ts", import.meta.url));
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-sqlite-ledger-"));
  dirs.push(dir);
  return join(dir, "sessions.db");
}

describePolicyLedgerStore("sqlite", {
  create(options) {
    const filename = tempFile();
    const handles: Database[] = [];
    const open = () => {
      const db = new Database(filename);
      handles.push(db);
      configureSqliteDatabase(db, {});
      return createSqlitePolicyDecisionStore(db, options);
    };
    return {
      store: open(),
      reopen: open,
      close: () => {
        for (const db of handles) db.close();
      },
    };
  },
});

describe("sqlite policy ledger (plan 272 Task 4)", () => {
  it("two_processes_append_one_gap_free_chain", async () => {
    const filename = tempFile();
    const child = (label: string, other: string) =>
      new Promise<void>((done, fail) => {
        execFile(process.execPath, [CHILD, filename, label, other], { timeout: 60_000 }, (error, _stdout, stderr) =>
          error ? fail(new Error(`child failed: ${stderr}`)) : done(),
        );
      });
    await Promise.all([child("a", "b"), child("b", "a")]);
    const persistence = createSqlitePersistence({ filename });
    try {
      const records = await assertOneChain(persistence.policyDecisions, "acme", 100);
      const writers = records.map((record) => record.id[0]);
      const turns = writers.filter((writer, i) => i > 0 && writer !== writers[i - 1]).length;
      assert.ok(turns > 1, "the two processes should have appended at the same time");
    } finally {
      persistence.close();
    }
  }, 90_000);

  it("session_append_that_overlaps_a_failed_ledger_append_is_kept", async () => {
    const persistence = createSqlitePersistence({ filename: ":memory:" });
    try {
      const ledger = persistence.policyDecisions;
      await ledger.append(ledgerDecision("acme", "dup"));
      const entry = (id: string) => createSessionEntry({ id, sessionId: "s", kind: "custom", data: { id } });
      const results = await Promise.allSettled([
        ledger.append(ledgerDecision("acme", "dup")),
        persistence.append(entry("e1")),
        ledger.append(ledgerDecision("acme", "dup")),
        ledger.append(ledgerDecision("acme", "next")),
        persistence.append({ ...entry("e2"), parentId: "e1" }),
      ]);
      assert.deepEqual(
        results.map((result) => result.status),
        ["rejected", "fulfilled", "rejected", "fulfilled", "fulfilled"],
      );
      assert.deepEqual(
        (await persistence.list("s")).map((stored) => stored.id),
        ["e1", "e2"],
      );
      await assertOneChain(ledger, "acme", 2);
    } finally {
      persistence.close();
    }
  });

  it("changed_rows_are_tamper_errors", async () => {
    const db = new Database(":memory:");
    try {
      const { policyDecisions } = createSqlitePersistence({ filename: ":memory:", database: db });
      await assertTamperingIsFound(policyDecisions, "acme", (sql, params) =>
        db.prepare(sql.replace(" T ", " prism_policy_decisions ")).run(...(params as string[])),
      );
      await assertUnstorableTextIsRefused(policyDecisions, "globex");
    } finally {
      db.close();
    }
  });

  it("standalone_ledger_opens_as_a_store_later", async () => {
    const filename = tempFile();
    const db = new Database(filename);
    await createSqlitePolicyDecisionStore(db).append(ledgerDecision("acme", "a"));
    db.close();
    const persistence = createSqlitePersistence({ filename });
    try {
      await persistence.policyDecisions.append(ledgerDecision("acme", "b"));
      await assertOneChain(persistence.policyDecisions, "acme", 2);
    } finally {
      persistence.close();
    }
  });

  it("ledger_service_is_provided_only_with_ledger_true", async () => {
    for (const ledger of [undefined, false, true]) {
      let seen: unknown;
      const agent = await createAgent({
        model: { provider: "mock", model: "demo" },
        packages: [
          mockProvider(),
          sqliteStore({ path: ":memory:", ...(ledger === undefined ? {} : { ledger }) }),
          definePackage({
            name: "@prism-test/ledger-spy",
            version: "0.0.0",
            requires: { api: 3 },
            setup(prism) {
              seen = prism.services.consume("governance.ledger");
            },
          }),
        ],
      });
      await agent.dispose();
      assert.equal(typeof (seen as { append?: unknown } | undefined)?.append, ledger ? "function" : "undefined");
    }
  });
});
