import { Database } from "bun:sqlite";
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { PersistenceLifecycleError } from "@arnilo/prism-extensions/store-codecs";
import sqliteStore, { createSqlitePersistence } from "../index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("sqlite persistence lifecycle", () => {
  it("hold blocks retention delete; quota exhausts fail-closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-life-"));
    dirs.push(dir);
    const filename = join(dir, "db.sqlite");
    const store = createSqlitePersistence({ filename });
    try {
      const ownership = { tenantId: "t1", userId: "u1" };
      const now = new Date().toISOString();
      const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
      const db = new Database(filename);
      db.prepare(
        `INSERT INTO prism_sessions (id, tenant_id, user_id, created_at, updated_at) VALUES
         ('s-held', 't1', 'u1', ?, ?),
         ('s-free', 't1', 'u1', ?, ?)`,
      ).run(old, now, old, now);
      db.close();
      // Caller-named candidates pass the entry-scope check `deleteSession` uses (plan 241 Task 8).
      await store.append(stamped("e-held", "s-held", ownership));
      await store.append(stamped("e-free", "s-free", ownership));

      await store.lifecycle.putLegalHold({
        ...ownership,
        resourceKind: "session",
        resourceId: "s-held",
        reason: "hold",
      });
      const result = await store.lifecycle.applyRetention({
        ...ownership,
        policy: { id: "p", createdAt: now, maxAgeDays: 1 },
        candidates: ["s-held", "s-free"],
      });
      assert.deepEqual(result.skippedHeld, ["s-held"]);
      assert.deepEqual(result.deleted, ["s-free"]);

      await store.lifecycle.setTenantQuota({ ...ownership, resourceKind: "run", limit: 1 });
      await store.lifecycle.consumeTenantQuota({ ...ownership, resourceKind: "run" });
      await assert.rejects(
        () => store.lifecycle.consumeTenantQuota({ ...ownership, resourceKind: "run" }),
        (error: unknown) => error instanceof PersistenceLifecycleError && error.code === "ERR_PRISM_LIFECYCLE_QUOTA_EXHAUSTED",
      );
    } finally {
      store.close();
    }
  });

  // Phase 21 Part I Task 4: one quota row per coalesced owner and atomic conditional UPDATE consume.
  describe("atomic quotas and coalesced owner uniqueness", () => {
    it("quota_rows_with_null_owner_keys_are_unique", async () => {
      const dir = mkdtempSync(join(tmpdir(), "prism-quota-"));
      dirs.push(dir);
      const filename = join(dir, "db.sqlite");
      const store = createSqlitePersistence({ filename });
      try {
        await store.lifecycle.setTenantQuota({ tenantId: "t1", resourceKind: "session", limit: 10 });
        await store.lifecycle.setTenantQuota({ tenantId: "t1", resourceKind: "session", limit: 20 });
        // NULL and empty-string owner component map to the same coalesced key.
        await store.lifecycle.setTenantQuota({ tenantId: "t1", accountId: "", resourceKind: "session", limit: 25 });
        const consumed = await store.lifecycle.consumeTenantQuota({ tenantId: "t1", resourceKind: "session", delta: 5 });
        assert.equal(consumed.used, 5);
        assert.equal(consumed.limit, 25);
        const consumedAlias = await store.lifecycle.consumeTenantQuota({
          tenantId: "t1",
          accountId: "",
          resourceKind: "session",
          delta: 3,
        });
        assert.equal(consumedAlias.used, 8);
        assert.equal(consumedAlias.limit, 25);

        // Lowering limit below used fails closed with ERR_PRISM_LIFECYCLE_QUOTA.
        await assert.rejects(
          () => store.lifecycle.setTenantQuota({ tenantId: "t1", resourceKind: "session", limit: 7 }),
          (error: unknown) =>
            error instanceof PersistenceLifecycleError &&
            error.code === "ERR_PRISM_LIFECYCLE_QUOTA" &&
            /quota already exceeded/.test(error.message),
        );
        // Unconfigured quota throws ERR_PRISM_LIFECYCLE_QUOTA (not exhausted).
        await assert.rejects(
          () => store.lifecycle.consumeTenantQuota({ tenantId: "t-missing", resourceKind: "session", delta: 1 }),
          (error: unknown) =>
            error instanceof PersistenceLifecycleError &&
            error.code === "ERR_PRISM_LIFECYCLE_QUOTA" &&
            /not configured/.test(error.message),
        );

        const db = new Database(filename);
        try {
          const count = (db.prepare("SELECT COUNT(*) AS n FROM prism_tenant_quotas").get() as { n: number }).n;
          assert.equal(count, 1, "repeated sets and NULL/empty aliases must keep exactly one row");
        } finally {
          db.close();
        }
      } finally {
        store.close();
      }
    });

    it("concurrent_quota_consumes_do_not_lose_updates", async () => {
      const dir = mkdtempSync(join(tmpdir(), "prism-quota-conc-"));
      dirs.push(dir);
      const filename = join(dir, "db.sqlite");
      const primary = createSqlitePersistence({ filename });
      const secondary = createSqlitePersistence({ filename });
      try {
        await primary.lifecycle.setTenantQuota({ tenantId: "t-conc", resourceKind: "run", limit: 40 });
        // Two separate connections racing 50 consumes of 1 against limit 40.
        const script = `
import { createSqlitePersistence } from ${JSON.stringify(new URL("../persistence.ts", import.meta.url).pathname)};
const store = createSqlitePersistence({ filename: process.argv[1] });
let ok = 0;
let exhausted = 0;
for (let i = 0; i < 25; i++) {
  try {
    await store.lifecycle.consumeTenantQuota({ tenantId: "t-conc", resourceKind: "run", delta: 1 });
    ok += 1;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ERR_PRISM_LIFECYCLE_QUOTA_EXHAUSTED") {
      exhausted += 1;
    } else {
      throw error;
    }
  }
}
store.close();
console.log(JSON.stringify({ ok, exhausted }));
`;
        const runWorker = (workerIndex: number) =>
          new Promise<{ ok: number; exhausted: number }>((resolve, reject) => {
            const child = spawn(process.execPath, ["-e", script, filename], {
              env: { ...process.env, WORKER_INDEX: String(workerIndex) },
              stdio: ["ignore", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            child.stdout.on("data", (chunk: Buffer) => {
              stdout += chunk.toString();
            });
            child.stderr.on("data", (chunk: Buffer) => {
              stderr += chunk.toString();
            });
            child.on("error", reject);
            child.on("close", (code) => {
              if (code !== 0) reject(new Error(`worker ${workerIndex} exited ${code}: ${stderr}`));
              else resolve(JSON.parse(stdout) as { ok: number; exhausted: number });
            });
          });

        const results = await Promise.all([runWorker(0), runWorker(1)]);
        const totalOk = results.reduce((sum, item) => sum + item.ok, 0);
        const totalExhausted = results.reduce((sum, item) => sum + item.exhausted, 0);
        assert.equal(totalOk, 40);
        assert.equal(totalExhausted, 10);

        const finalQuota = await secondary.lifecycle.getTenantQuota({ tenantId: "t-conc", resourceKind: "run" });
        assert.equal(finalQuota?.used, 40);
        assert.equal(finalQuota?.limit, 40);
      } finally {
        primary.close();
        secondary.close();
      }
    });
  });

  // Plan 241 Task 8: one scoped, hold-checked delete behind `deleteSession` and `applyRetention`.
  describe("scope and every legal hold", () => {
    const now = new Date().toISOString();
    const policy = { id: "p", createdAt: now, maxAgeDays: 1 };

    function open() {
      const dir = mkdtempSync(join(tmpdir(), "prism-life-"));
      dirs.push(dir);
      const filename = join(dir, "db.sqlite");
      return { filename, store: createSqlitePersistence({ filename }) };
    }

    async function seed(store: ReturnType<typeof createSqlitePersistence>) {
      await store.append(stamped("a-1", "sess-A", { tenantId: "tenantA" }));
      await store.append(stamped("b-1", "sess-B", { tenantId: "tenantB" }));
    }

    it("retention_candidates_cannot_cross_tenants", async () => {
      const { store } = open();
      try {
        await seed(store);
        await store.lifecycle.putLegalHold({ tenantId: "tenantB", resourceKind: "session", resourceId: "sess-B", reason: "litigation" });
        const result = await store.lifecycle.applyRetention({ tenantId: "tenantA", policy, candidates: ["sess-B", "absent"] });
        assert.deepEqual(result, { deleted: [], skippedHeld: [] });
        assert.equal((await store.list("sess-B")).length, 1);
        // Without a hold, a foreign candidate is still neither deleted nor reported.
        await store.append(stamped("b-2", "sess-B2", { tenantId: "tenantB" }));
        assert.deepEqual(await store.lifecycle.applyRetention({ tenantId: "tenantA", policy, candidates: ["sess-B2"] }), {
          deleted: [],
          skippedHeld: [],
        });
        assert.equal((await store.list("sess-B2")).length, 1);
      } finally {
        store.close();
      }
    });

    it("retention_skips_a_hold_placed_under_another_scope", async () => {
      const { store } = open();
      try {
        await seed(store);
        await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "sess-A", reason: "audit" });
        const result = await store.lifecycle.applyRetention({ tenantId: "tenantA", policy, candidates: ["sess-A"] });
        assert.deepEqual(result, { deleted: [], skippedHeld: ["sess-A"] });
        assert.equal((await store.list("sess-A")).length, 1);
      } finally {
        store.close();
      }
    });

    it("retention_discovery_skips_a_foreign_hold_and_expires_entry_less_sessions", async () => {
      const { filename, store } = open();
      try {
        const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
        const db = new Database(filename);
        db.prepare(
          `INSERT INTO prism_sessions (id, tenant_id, created_at, updated_at) VALUES ('old-held', 'tenantA', ?, ?), ('old-empty', 'tenantA', ?, ?)`,
        ).run(old, old, old, old);
        db.close();
        await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "old-held", reason: "audit" });
        const result = await store.lifecycle.applyRetention({ tenantId: "tenantA", policy });
        // Held sessions are excluded in SQL discovery rather than returned in skippedHeld.
        assert.deepEqual(result, { deleted: ["old-empty"], skippedHeld: [] });
        assert.equal((await store.querySessions({ id: "old-held" })).items.length, 1);
      } finally {
        store.close();
      }
    });

    it("delete_session_refuses_a_held_session", async () => {
      const { store } = open();
      try {
        await seed(store);
        await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "sess-A", reason: "secret reason" });
        await assert.rejects(
          () => store.deleteSession("sess-A", { tenantId: "tenantA" }),
          (error: unknown) =>
            error instanceof PersistenceLifecycleError &&
            error.code === "ERR_PRISM_SESSION_HELD" &&
            error.message.includes("sess-A") &&
            !error.message.includes("secret reason"),
        );
        assert.equal((await store.list("sess-A")).length, 1);
        // An out-of-scope or absent session is still a plain miss, held or not.
        assert.equal(await store.deleteSession("sess-A", { tenantId: "tenantB" }), false);
        assert.equal(await store.deleteSession("absent", { tenantId: "tenantA" }), false);
      } finally {
        store.close();
      }
    });

    it("released_hold_allows_delete", async () => {
      const { store } = open();
      try {
        await seed(store);
        const hold = await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "sess-A", reason: "audit" });
        await assert.rejects(() => store.deleteSession("sess-A", { tenantId: "tenantA" }));
        assert.equal(await store.lifecycle.releaseLegalHold({ userId: "ops", id: hold.id }), true);
        assert.equal(await store.deleteSession("sess-A", { tenantId: "tenantA" }), true);
        assert.equal((await store.list("sess-A")).length, 0);
        assert.equal(
          await store.lifecycle.applyRetention({ tenantId: "tenantB", policy, candidates: ["sess-B"] }).then((r) => r.deleted[0]),
          "sess-B",
        );
      } finally {
        store.close();
      }
    });

    it("agent_sessions_delete_surfaces_the_hold", async () => {
      const { filename, store } = open();
      try {
        await store.append(stamped("x-1", "sess-X", {}));
        await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "sess-X", reason: "audit" });
      } finally {
        store.close();
      }
      const agent = await createAgent({
        model: { provider: "mock", model: "m" },
        packages: [mockProvider(), sqliteStore({ path: filename })],
      });
      // The kernel maps only `false` to SessionNotFoundError; the hold error passes through.
      await assert.rejects(
        () => agent.sessions.delete("sess-X"),
        (error: unknown) => error instanceof PersistenceLifecycleError && error.code === "ERR_PRISM_SESSION_HELD",
      );
      assert.equal((await agent.sessions.get("sess-X"))?.sessionId, "sess-X");
    });
  });

  // Phase 21 Part I Task 6: SQL hold anti-join, last-activity age, keyset cursor, fail-closed policy fields.
  describe("retention discovery and policy enforcement", () => {
    function open() {
      const dir = mkdtempSync(join(tmpdir(), "prism-ret-"));
      dirs.push(dir);
      const filename = join(dir, "db.sqlite");
      return { filename, store: createSqlitePersistence({ filename }) };
    }

    it("held_sessions_do_not_starve_retention", async () => {
      const { filename, store } = open();
      try {
        const baseMs = Date.now() - 30 * 86_400_000;
        const db = new Database(filename);
        const insert = db.prepare("INSERT INTO prism_sessions (id, tenant_id, created_at, updated_at) VALUES (?, 't1', ?, ?)");
        for (let i = 0; i < 5; i++) {
          const ts = new Date(baseMs + i * 1_000).toISOString();
          insert.run(`held-${i}`, ts, ts);
        }
        const freeTs = new Date(baseMs + 10_000).toISOString();
        insert.run("free-1", freeTs, freeTs);
        db.close();

        // Five held oldest sessions (> 2 * limit with limit = 2), including a foreign-scope hold.
        for (let i = 0; i < 5; i++) {
          await store.lifecycle.putLegalHold({
            ...(i === 0 ? { userId: "ops" } : { tenantId: "t1" }),
            resourceKind: "session",
            resourceId: `held-${i}`,
            reason: "hold",
          });
        }

        const result = await store.lifecycle.applyRetention({
          tenantId: "t1",
          policy: { id: "p-starve", createdAt: new Date().toISOString(), maxAgeDays: 1 },
          limit: 2,
        });
        assert.deepEqual(result, { deleted: ["free-1"], skippedHeld: [] });
        assert.equal((await store.querySessions({ tenantId: "t1", limit: 20 })).items.length, 5);
      } finally {
        store.close();
      }
    });

    it("retention_age_uses_last_activity", async () => {
      const { filename, store } = open();
      try {
        const now = Date.now();
        const hundredDaysAgo = new Date(now - 100 * 86_400_000).toISOString();
        const yesterday = new Date(now - 1 * 86_400_000).toISOString();
        const db = new Database(filename);
        db.prepare(
          `INSERT INTO prism_sessions (id, tenant_id, created_at, updated_at, expires_at) VALUES
           ('active-old-created', 't1', ?, ?, NULL),
           ('inactive-old', 't1', ?, ?, NULL),
           ('explicit-expired', 't1', ?, ?, ?)`,
        ).run(hundredDaysAgo, yesterday, hundredDaysAgo, hundredDaysAgo, yesterday, yesterday, hundredDaysAgo);
        db.close();

        const result = await store.lifecycle.applyRetention({
          tenantId: "t1",
          policy: { id: "p-age", createdAt: new Date(now).toISOString(), maxAgeDays: 90 },
        });
        assert.deepEqual([...result.deleted].sort(), ["explicit-expired", "inactive-old"]);
        assert.deepEqual(result.skippedHeld, []);
        assert.deepEqual(
          (await store.querySessions({ tenantId: "t1" })).items.map((item) => item.id),
          ["active-old-created"],
        );
      } finally {
        store.close();
      }
    });

    it("discovery_cursor_pages_by_keyset", async () => {
      const { filename, store } = open();
      try {
        const baseMs = Date.now() - 20 * 86_400_000;
        const db = new Database(filename);
        const insert = db.prepare("INSERT INTO prism_sessions (id, tenant_id, created_at, updated_at) VALUES (?, 't1', ?, ?)");
        // Seven sessions, with an intentional updated_at tie between s-2 and s-3 to exercise the id tie-breaker.
        const fixtures: [string, number][] = [
          ["s-1", 1000],
          ["s-2", 2000],
          ["s-3", 2000],
          ["s-4", 3000],
          ["s-5", 4000],
          ["s-6", 5000],
          ["s-7", 6000],
        ];
        for (const [id, offset] of fixtures) {
          const ts = new Date(baseMs + offset).toISOString();
          insert.run(id, ts, ts);
        }
        db.close();

        const policy = { id: "p-page", createdAt: new Date().toISOString(), maxAgeDays: 1 };
        const visited: string[] = [];
        const pages: string[][] = [];
        let cursor: string | undefined;
        do {
          const page = await store.lifecycle.applyRetention({
            tenantId: "t1",
            policy,
            limit: 3,
            ...(cursor === undefined ? {} : { cursor }),
          });
          pages.push([...page.deleted]);
          visited.push(...page.deleted);
          cursor = page.nextCursor;
        } while (cursor !== undefined);

        assert.equal(pages.length, 3);
        assert.deepEqual(pages, [["s-1", "s-2", "s-3"], ["s-4", "s-5", "s-6"], ["s-7"]]);
        assert.deepEqual(visited, ["s-1", "s-2", "s-3", "s-4", "s-5", "s-6", "s-7"]);
        assert.equal((await store.querySessions({ tenantId: "t1" })).items.length, 0);

        await assert.rejects(
          () => store.lifecycle.applyRetention({ tenantId: "t1", policy, cursor: "not-a-valid-cursor!!!" }),
          (error: unknown) => error instanceof PersistenceLifecycleError && /cursor/i.test(error.message),
        );
      } finally {
        store.close();
      }
    });

    it("unenforced_policy_fields_are_refused", async () => {
      const { filename, store } = open();
      try {
        const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
        const db = new Database(filename);
        db.prepare("INSERT INTO prism_sessions (id, tenant_id, created_at, updated_at) VALUES ('s-1', 't1', ?, ?)").run(old, old);
        db.close();

        const base = { id: "p-unsupported", createdAt: new Date().toISOString(), maxAgeDays: 1 };
        const cases: [string, Record<string, unknown>][] = [
          ["maxEntriesPerSession", { maxEntriesPerSession: 100 }],
          ["maxTotalBytes", { maxTotalBytes: 1e9 }],
          ["appliedKinds", { appliedKinds: ["message"] }],
        ];
        for (const [field, extra] of cases) {
          await assert.rejects(
            () => store.lifecycle.applyRetention({ tenantId: "t1", policy: { ...base, ...extra } }),
            (error: unknown) =>
              error instanceof PersistenceLifecycleError &&
              error.code === "ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED" &&
              error.message.includes(field),
          );
        }
        await assert.rejects(
          () => store.lifecycle.applyRetention({ tenantId: "t1", policy: { ...base, archiveStore: "s3://bucket" } }),
          (error: unknown) => error instanceof PersistenceLifecycleError && error.code === "ERR_PRISM_LIFECYCLE_ARCHIVE_UNKNOWN",
        );
        // Must refuse before reading or deleting anything (even after the DB handle is closed).
        assert.equal((await store.querySessions({ tenantId: "t1" })).items.length, 1);
        store.close();
        await assert.rejects(
          () => store.lifecycle.applyRetention({ tenantId: "t1", policy: { ...base, maxTotalBytes: 1 } }),
          (error: unknown) =>
            error instanceof PersistenceLifecycleError &&
            error.code === "ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED" &&
            error.message.includes("maxTotalBytes"),
        );
      } finally {
        store.close();
      }
    });
  });
});

function stamped(id: string, sessionId: string, scope: { tenantId?: string; userId?: string }) {
  return {
    id,
    sessionId,
    timestamp: new Date().toISOString(),
    kind: "message" as const,
    message: { role: "user" as const, content: [{ type: "text" as const, text: `${sessionId} body` }] },
    ...(Object.keys(scope).length === 0 ? {} : { metadata: scope }),
  };
}
