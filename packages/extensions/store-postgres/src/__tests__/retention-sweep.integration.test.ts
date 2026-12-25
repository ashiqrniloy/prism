import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { RunRecord } from "@arnilo/prism";
import type { RetentionArchive } from "@arnilo/prism-extensions/store-codecs";
import { Pool } from "pg";
import { daysFromNow, type GovernedStore } from "../../../store-codecs/src/__tests__/retention-hold-cases.js";
import {
  ARCHIVE_CASES,
  type ArchiveHarness,
  assertArchiveServicesAreLate,
  SWEEP_CASES,
} from "../../../store-codecs/src/__tests__/retention-sweep-cases.js";
import { createPostgresPersistence, postgresStore, qualifyTable } from "../index.js";

const url = process.env.PRISM_TEST_POSTGRES_URL;
const describeLive = url ? describe : describe.skip;

async function withStore(run: (harness: ArchiveHarness) => Promise<void>): Promise<void> {
  const pool = new Pool({ connectionString: url, max: 5 });
  const schema = `prism_t_${randomUUID().replace(/-/g, "")}`;
  const archives: Record<string, RetentionArchive> = {};
  try {
    const store = await createPostgresPersistence({ pool, schema, archives });
    await run({
      store: store as unknown as GovernedStore,
      archives,
      sql: async (text, params = []) => {
        let index = 0;
        const bound = text.replace(/\{(\w+)\}/g, (_, table) => qualifyTable(schema, table)).replace(/\?/g, () => `$${++index}`);
        return (await pool.query(bound, [...params])).rows;
      },
    });
    await store.close();
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
}

describeLive("postgres retention sweep", () => {
  for (const [name, run] of SWEEP_CASES) it(name, () => withStore(run));
});

describeLive("postgres archive before delete", () => {
  for (const [name, run] of ARCHIVE_CASES) it(name, () => withStore(run));

  it("a_ledger_row_that_arrives_during_the_delete_is_not_deleted_unarchived", async () => {
    const pool = new Pool({ connectionString: url, max: 6 });
    const schema = `prism_t_${randomUUID().replace(/-/g, "")}`;
    const T = { tenantId: "acme", accountId: "a", userId: "u" };
    const old = daysFromNow(-9);
    let archived = () => {};
    const archive: RetentionArchive = {
      async write(item) {
        archived();
        return { ref: item.sessionId, sha256: item.sha256 };
      },
    };
    try {
      const store = await createPostgresPersistence({ pool, schema, archives: { vault: archive } });
      const policy = await store.lifecycle.putRetentionPolicy({ ...T, maxAgeDays: 1, archiveStore: "vault" });
      const evaluation = { scorerId: "sc", status: "scored", score: 1, sampled: true, createdAt: old, ...T } as const;
      const late: Record<string, (id: string) => Promise<unknown>> = {
        feedback: async (id) => store.feedback.append({ id: `fb-${id}`, runId: `run-${id}`, rating: 1, createdAt: old, ...T }),
        evaluation: async (id) => store.evaluations.append({ ...evaluation, id: `late-${id}`, sessionId: id, runId: `run-${id}` }),
      };
      for (const [id, write] of Object.entries(late)) {
        await store.append({ id: `en-${id}`, sessionId: id, kind: "label", label: "x", timestamp: old, metadata: { ...T } } as never);
        await store.appendRun({ id: `run-${id}`, sessionId: id, status: "succeeded", startedAt: old, ...T } as RunRecord);
        await store.evaluations.append({ ...evaluation, id: `first-${id}`, sessionId: id, runId: `run-${id}` });
        await store.lifecycle.assignRetentionPolicy({ ...T, sessionId: id, policyId: policy.id });
        await pool.query(`UPDATE ${qualifyTable(schema, "prism_sessions")} SET updated_at = $1 WHERE id = $2`, [old, id]);
        // The delete stops at the session's entries, after its last check of the ledger.
        const blocker = await pool.connect();
        await blocker.query("BEGIN");
        await blocker.query(`SELECT 1 FROM ${qualifyTable(schema, "prism_session_entries")} WHERE session_id = $1 FOR UPDATE`, [id]);
        const written = new Promise<void>((resolve) => {
          archived = resolve;
        });
        const sweep = store.lifecycle.sweep();
        await written;
        await new Promise((resolve) => setTimeout(resolve, 200));
        const accepted = write(id).then(
          () => true,
          () => false,
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
        await blocker.query("COMMIT");
        blocker.release();
        const { deleted } = await sweep;
        const table = id === "feedback" ? "prism_run_feedback" : "prism_evaluations";
        const { rows } = await pool.query(`SELECT 1 FROM ${qualifyTable(schema, table)} WHERE id = $1`, [
          id === "feedback" ? `fb-${id}` : `late-${id}`,
        ]);
        // Either the write failed because its run is gone, or the row is still there.
        assert.equal(rows.length === 1, await accepted, `${id}: an accepted row was deleted without an archive (deleted ${deleted})`);
      }
      await store.close();
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });

  it("the package entry finds an archive service at use", async () => {
    const pool = new Pool({ connectionString: url, max: 5 });
    const schema = `prism_t_${randomUUID().replace(/-/g, "")}`;
    try {
      await assertArchiveServicesAreLate({ schema }, (prism) => postgresStore({}, { pool }).definition.setup(prism));
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });
});
