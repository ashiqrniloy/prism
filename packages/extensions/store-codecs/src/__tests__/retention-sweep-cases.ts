// The retention sweep and archive before delete: one list of named cases both SQL stores run (SQLite in
// store-sqlite/src/__tests__/sweep.test.ts and archive.test.ts, Postgres live in
// store-postgres/src/__tests__/retention-sweep.integration.test.ts). Each case gets its own empty store.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { importSession, type SessionEntry, type SessionStore } from "@arnilo/prism";
import { type RetentionArchive, type RetentionArchiveItem, readSessionArchive } from "../archive.js";
import { A, B, DEFAULT, daysFromNow, type GovernedHarness, seedRows, session, sessionIds, withCode } from "./retention-hold-cases.js";

export interface ArchiveHarness extends GovernedHarness {
  /** The object the store got as `archives`; a case adds its archives to it. */
  readonly archives: Record<string, RetentionArchive>;
}

export type ArchiveCase = readonly [name: string, run: (harness: ArchiveHarness) => Promise<void>];

const T = { tenantId: "acme" } as const;
const NOTHING = { deleted: 0, archived: 0, skippedHeld: 0, skippedChanged: 0, failed: 0, failures: [] };
const ACTIVE_NOW = () => new Date().toISOString();
const ALL_TABLES = [
  "prism_session_entries",
  "prism_runs",
  "prism_agent_events",
  "prism_tool_calls",
  "prism_usage",
  "prism_evaluations",
  "prism_run_feedback",
  "prism_tool_results",
  "prism_sessions",
];
const RESULT_REF = `prism-result:${"a".repeat(32)}`;

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** An archive that keeps every item and answers the digest it computed itself. */
function memoryArchive(onWrite: (item: RetentionArchiveItem) => void | Promise<void> = () => {}) {
  const items: RetentionArchiveItem[] = [];
  const archive: RetentionArchive = {
    async write(item) {
      items.push(item);
      await onWrite(item);
      return { ref: `memory/${item.sessionId}`, sha256: digest(item.bytes) };
    },
  };
  return { archive, items };
}

/** The session of `seedRows` plus an evaluation and a stored tool result, under a policy that archives. */
async function seedArchived(harness: ArchiveHarness): Promise<void> {
  await seedRows(harness);
  await harness.store.evaluations.append({
    id: "eva",
    runId: "ru",
    sessionId: "s",
    scorerId: "sc",
    status: "scored",
    score: 1,
    sampled: true,
    createdAt: "2026-03-01T00:00:00.000Z",
    ...A,
  });
  await harness.store.putToolResult({ ref: RESULT_REF, sessionId: "s", toolCallId: "call", body: '"big"', ownership: A });
  await harness.sql("UPDATE {prism_sessions} SET updated_at = ? WHERE id = 's'", [daysFromNow(-100)]);
}

export const SWEEP_CASES: readonly ArchiveCase[] = [
  [
    "sweep_applies_stored_policies_and_expiry",
    async (harness) => {
      const { store, sql } = harness;
      assert.deepEqual(await store.lifecycle.sweep(), NOTHING);
      await store.lifecycle.putRetentionPolicy({ ...T, maxAgeDays: 90, metadata: DEFAULT });
      const vip = await store.lifecycle.putRetentionPolicy({ ...T, userId: "vip", maxAgeDays: 1_000, metadata: DEFAULT });
      const short = await store.lifecycle.putRetentionPolicy({ ...T, maxAgeDays: 10 });
      await session(harness, "old", T, 100);
      await session(harness, "old-with-owner", { ...T, accountId: "acc", userId: "u" }, 100);
      await session(harness, "old-vip", { ...T, userId: "vip" }, 100);
      await session(harness, "short", T, 20);
      await session(harness, "recent", T, 20);
      await session(harness, "expired", T, 0, daysFromNow(-0.01));
      await session(harness, "expired-unowned", {}, 0, daysFromNow(-1));
      await session(harness, "expires-later", T, 0, daysFromNow(1));
      await session(harness, "dangling", T, 100);
      await sql("UPDATE {prism_sessions} SET retention_policy_id = 'gone' WHERE id = 'dangling'");
      assert.equal(await store.lifecycle.assignRetentionPolicy({ ...T, sessionId: "short", policyId: short.id }), true);

      assert.deepEqual(await store.lifecycle.sweep(), { ...NOTHING, deleted: 5 });
      assert.deepEqual(await sessionIds(harness), ["dangling", "expires-later", "old-vip", "recent"]);
      // `now` moves both the ages and the expiries.
      assert.deepEqual(await store.lifecycle.sweep({ now: new Date(Date.now() + 2 * 86_400_000) }), { ...NOTHING, deleted: 1 });
      assert.deepEqual(await sessionIds(harness), ["dangling", "old-vip", "recent"]);
      await store.lifecycle.deleteRetentionPolicy({ ...T, userId: "vip", id: vip.id });
      assert.deepEqual(await store.lifecycle.sweep(), { ...NOTHING, deleted: 1 }, "the next default takes over");
      assert.deepEqual(await sessionIds(harness), ["dangling", "recent"]);
    },
  ],
  [
    "an_expiry_in_another_form_never_ends_a_session_early",
    async (harness) => {
      const { store, sql } = harness;
      // What an older version that still runs can write: three hours ahead, but its text sorts as past.
      const raw = `${new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 19)}-08:00`;
      await session(harness, "raw", T, 0, daysFromNow(1));
      await sql("UPDATE {prism_sessions} SET expires_at = ? WHERE id = 'raw'", [raw]);
      assert.deepEqual(await store.lifecycle.sweep(), NOTHING);
      const applied = await store.lifecycle.applyRetention({ ...T, policy: { id: "p", createdAt: daysFromNow(0), maxAgeDays: 90 } });
      assert.deepEqual(applied.deleted, []);
      assert.deepEqual(await sessionIds(harness), ["raw"]);
    },
  ],
  [
    "sweep_skips_held_sessions_and_counts_them",
    async (harness) => {
      const { store } = harness;
      await seedRows(harness);
      await store.lifecycle.putRetentionPolicy({ tenantId: A.tenantId, maxAgeDays: 90, metadata: DEFAULT });
      await session(harness, "held-old", A, 100);
      // Due by its age and by its own expiry: counted once.
      await session(harness, "held-both", A, 100, daysFromNow(-1));
      await session(harness, "held-expired", {}, 0, daysFromNow(-1));
      await session(harness, "held-not-due", A, 1);
      await session(harness, "free", A, 100);
      const hold = (resourceKind: "session" | "event", resourceId: string) =>
        store.lifecycle.putLegalHold({ tenantId: "legal", resourceKind, resourceId, reason: "r" });
      for (const id of ["held-old", "held-both", "held-expired", "held-not-due"]) await hold("session", id);
      await hold("event", "ev");
      assert.deepEqual(await store.lifecycle.sweep(), { ...NOTHING, deleted: 1, skippedHeld: 4 });
      assert.deepEqual(await sessionIds(harness), ["held-both", "held-expired", "held-not-due", "held-old", "s"]);
    },
  ],
  [
    "sweep_stays_in_policy_scope",
    async (harness) => {
      const { store, sql } = harness;
      const own = await store.lifecycle.putRetentionPolicy({ ...T, userId: "u", maxAgeDays: 1, metadata: DEFAULT });
      const assignedOnly = await store.lifecycle.putRetentionPolicy({ ...T, maxAgeDays: 1 });
      await session(harness, "in", { ...T, userId: "u" }, 100);
      await session(harness, "other-user", { ...T, userId: "v" }, 100);
      await session(harness, "no-user", T, 100);
      await session(harness, "other-tenant", { tenantId: B.tenantId, userId: "u" }, 100);
      await session(harness, "unowned", {}, 100);
      // Written past the scope check of assignRetentionPolicy: the sweep checks the scope again.
      await session(harness, "forged", { tenantId: B.tenantId }, 100);
      await sql("UPDATE {prism_sessions} SET retention_policy_id = ? WHERE id = 'forged'", [assignedOnly.id]);
      await session(harness, "forged-user", { ...T, userId: "v" }, 100);
      await sql("UPDATE {prism_sessions} SET retention_policy_id = ? WHERE id = 'forged-user'", [own.id]);
      assert.deepEqual(await store.lifecycle.sweep(), { ...NOTHING, deleted: 1 });
      assert.deepEqual(await sessionIds(harness), ["forged", "forged-user", "no-user", "other-tenant", "other-user", "unowned"]);
    },
  ],
  [
    "sweep_stops_at_limit_and_on_abort",
    async (harness) => {
      const { store, archives } = harness;
      for (let i = 0; i < 3; i++) await session(harness, `a${i}`, A, 100 - i);
      for (let i = 0; i < 3; i++) await session(harness, `b${i}`, B, 100 - i);
      await session(harness, "c", {}, 0, daysFromNow(-1));
      await store.lifecycle.putRetentionPolicy({ id: "p1", tenantId: A.tenantId, maxAgeDays: 1, metadata: DEFAULT });
      await store.lifecycle.putRetentionPolicy({ id: "p2", tenantId: B.tenantId, maxAgeDays: 1, metadata: DEFAULT });
      assert.deepEqual(await store.lifecycle.sweep({ signal: AbortSignal.abort() }), NOTHING);
      // Oldest first, and the limit goes on into the next policy.
      assert.deepEqual(await store.lifecycle.sweep({ limit: 4 }), { ...NOTHING, deleted: 4 });
      assert.deepEqual(await sessionIds(harness), ["b1", "b2", "c"]);

      const controller = new AbortController();
      const { archive } = memoryArchive(() => controller.abort());
      archives.stopper = archive;
      await store.lifecycle.putRetentionPolicy({
        id: "p2",
        tenantId: B.tenantId,
        maxAgeDays: 1,
        archiveStore: "stopper",
        metadata: DEFAULT,
      });
      const aborted = await store.lifecycle.sweep({ signal: controller.signal });
      assert.deepEqual(aborted, { ...NOTHING, deleted: 1, archived: 1 }, "the session in progress is finished");
      assert.deepEqual(await sessionIds(harness), ["b2", "c"]);

      for (const bad of [{ limit: 0 }, { limit: 1.5 }, { maxFailures: 0 }, { now: new Date(Number.NaN) }]) {
        await assert.rejects(store.lifecycle.sweep(bad), withCode("ERR_PRISM_LIFECYCLE_LIMITS"));
      }
    },
  ],
  [
    "sweep_pages_past_failures_and_on_to_the_next_policy",
    async (harness) => {
      const { store, archives, sql } = harness;
      let writes = 0;
      const { archive } = memoryArchive((item) => {
        writes++;
        if (item.sessionId.startsWith("bad")) throw Object.assign(new Error("secret-token"), { code: "EHOST" });
      });
      archives.flaky = archive;
      await store.lifecycle.putRetentionPolicy({ id: "p1", ...T, maxAgeDays: 1, archiveStore: "flaky", metadata: DEFAULT });
      await store.lifecycle.putRetentionPolicy({ id: "p2", tenantId: B.tenantId, maxAgeDays: 1, metadata: DEFAULT });
      for (let i = 0; i < 4; i++) await session(harness, `bad${i}`, T, 100 - i, i === 0 ? daysFromNow(-1) : undefined);
      await session(harness, "good", T, 50);
      await session(harness, "next-policy", B, 100);
      // Every failed session is passed once, also in the expiry pass, and the good one behind them is still deleted.
      const swept = await store.lifecycle.sweep({ limit: 2 });
      const failure = (id: string) => ({ sessionId: id, policyId: "p1", code: "ERR_PRISM_LIFECYCLE_ARCHIVE_FAILED" });
      assert.deepEqual(swept, {
        ...NOTHING,
        deleted: 2,
        archived: 1,
        failed: 4,
        failures: [0, 1, 2, 3].map((i) => failure(`bad${i}`)),
      });
      assert.deepEqual(await sessionIds(harness), ["bad0", "bad1", "bad2", "bad3"]);

      await session(harness, "next-policy", B, 100);
      writes = 0;
      const bounded = await store.lifecycle.sweep({ maxFailures: 2 });
      assert.deepEqual(bounded, { ...NOTHING, deleted: 1, failed: 2, failures: [failure("bad0"), failure("bad1")] });
      assert.equal(writes, 2);
      assert.equal(JSON.stringify(swept).includes("secret-token"), false);

      // A stored field that nothing enforces (written by SQL) stops its policy, not the sweep.
      await sql("UPDATE {prism_retention_policies} SET max_total_bytes = 1 WHERE id = 'p1'");
      const refused = await store.lifecycle.sweep();
      assert.equal(refused.deleted, 0);
      assert.deepEqual(refused.failures, [
        { policyId: "p1", code: "ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED" },
        { sessionId: "bad0", policyId: "p1", code: "ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED" },
      ]);
    },
  ],
  [
    "one_broken_archive_does_not_stop_the_expiry_of_others",
    async (harness) => {
      const { store, archives } = harness;
      let writes = 0;
      archives.broken = memoryArchive(() => {
        writes++;
        throw new Error("down");
      }).archive;
      await store.lifecycle.putRetentionPolicy({ id: "p", tenantId: "broken", archiveStore: "broken", metadata: DEFAULT });
      // The oldest expiries of all, more of them than `maxFailures`.
      for (let i = 0; i < 5; i++) await session(harness, `b${i}`, { tenantId: "broken" }, 0, daysFromNow(-9));
      await session(harness, "ok", T, 0, daysFromNow(-1));
      await session(harness, "ok-unowned", {}, 0, daysFromNow(-1));
      const swept = await store.lifecycle.sweep({ maxFailures: 2 });
      assert.deepEqual([swept.deleted, swept.failed, writes], [2, 2, 2]);
      assert.deepEqual(await sessionIds(harness), ["b0", "b1", "b2", "b3", "b4"]);
    },
  ],
  [
    "sweep_pages_through_more_than_one_page",
    async (harness) => {
      const { store, sql } = harness;
      await store.lifecycle.putRetentionPolicy({ ...T, maxAgeDays: 1, metadata: DEFAULT });
      // The same last activity for all, so only the id orders them.
      const at = daysFromNow(-100);
      const ids = Array.from({ length: 230 }, (_, i) => `s${String(i).padStart(3, "0")}`);
      for (const id of ids) {
        await sql("INSERT INTO {prism_sessions} (id, tenant_id, created_at, updated_at) VALUES (?, 'acme', ?, ?)", [id, at, at]);
      }
      assert.equal((await store.lifecycle.sweep()).deleted, 230);
      assert.deepEqual(await sessionIds(harness), []);
    },
  ],
];

export const ARCHIVE_CASES: readonly ArchiveCase[] = [
  [
    "an_assigned_policy_stays_when_an_entry_clears_the_owner",
    async (harness) => {
      const { store, archives, sql } = harness;
      const { archive, items } = memoryArchive();
      archives.vault = archive;
      const policy = await store.lifecycle.putRetentionPolicy({ ...T, maxAgeDays: 1, archiveStore: "vault" });
      const message = { kind: "message", timestamp: daysFromNow(-9), message: { role: "user", content: [{ type: "text", text: "x" }] } };
      for (const id of ["expired", "aged"]) {
        await store.append({ ...message, id: `${id}1`, sessionId: id, metadata: { ...T } } as unknown as SessionEntry);
        assert.equal(await store.lifecycle.assignRetentionPolicy({ ...T, sessionId: id, policyId: policy.id }), true);
      }
      await store.lifecycle.setSessionExpiry({ ...T, sessionId: "expired", expiresAt: daysFromNow(-1) });
      // An entry without the stamp clears `tenant_id`.
      for (const id of ["expired", "aged"]) {
        await store.append({ ...message, id: `${id}2`, sessionId: id, parentId: `${id}1`, metadata: {} } as unknown as SessionEntry);
      }
      assert.deepEqual(
        (await sql("SELECT tenant_id, retention_policy_id FROM {prism_sessions}")).map((row) => [row.tenant_id, row.retention_policy_id]),
        [
          [null, policy.id],
          [null, policy.id],
        ],
      );
      await sql("UPDATE {prism_sessions} SET updated_at = ? WHERE id = 'aged'", [daysFromNow(-9)]);
      // Another tenant's session with this policy id (only SQL can write that): neither its owner's archive nor no archive.
      await session(harness, "forged", { tenantId: B.tenantId }, 0, daysFromNow(-1));
      await sql("UPDATE {prism_sessions} SET retention_policy_id = ? WHERE id = 'forged'", [policy.id]);
      assert.deepEqual(await store.lifecycle.sweep(), {
        ...NOTHING,
        deleted: 2,
        archived: 2,
        failed: 1,
        failures: [{ sessionId: "forged", policyId: policy.id, code: "ERR_PRISM_LIFECYCLE_OWNERSHIP" }],
      });
      assert.deepEqual(items.map((item) => item.sessionId).sort(), ["aged", "expired"]);
      assert.deepEqual(await sessionIds(harness), ["forged"]);
    },
  ],
  [
    "archive_write_precedes_delete",
    async (harness) => {
      const { store, archives, sql } = harness;
      await seedArchived(harness);
      const seen: unknown[] = [];
      const { archive, items } = memoryArchive(async () => {
        seen.push(await sessionIds(harness));
      });
      archives.vault = archive;
      const policy = await store.lifecycle.putRetentionPolicy({
        tenantId: A.tenantId,
        maxAgeDays: 90,
        archiveStore: "vault",
        metadata: DEFAULT,
      });
      const stored: Record<string, unknown[]> = {};
      for (const table of ALL_TABLES) stored[table] = await sql(`SELECT * FROM {${table}}`);
      const listed = await (store as unknown as SessionStore).list("s");

      assert.deepEqual(await store.lifecycle.sweep(), { ...NOTHING, deleted: 1, archived: 1 });
      assert.deepEqual(seen, [["s"]], "the session was still there during the write");
      for (const table of ALL_TABLES) assert.deepEqual(await sql(`SELECT * FROM {${table}}`), [], table);

      const [item] = items;
      assert.ok(item);
      assert.equal(items.length, 1);
      assert.equal(item.sha256, digest(item.bytes));
      assert.deepEqual(
        [item.sessionId, item.policyId, item.format, item.tenantId, item.accountId, item.userId],
        ["s", policy.id, "prism-session-archive-v2", A.tenantId, undefined, A.userId],
      );
      const lines = Buffer.from(item.bytes)
        .toString("utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(lines[0].format, "prism-session-archive-v2");
      for (const table of ALL_TABLES) {
        // The stored rows as they are, one line each.
        assert.deepEqual(
          lines.filter((line) => line.table === table).map((line) => line.row),
          JSON.parse(JSON.stringify(stored[table])),
          table,
        );
        assert.equal(stored[table]?.length, 1, table);
      }

      const read = await readSessionArchive(item.bytes);
      assert.equal(read.sessionId, "s");
      assert.equal(read.session.user_id, A.userId);
      assert.deepEqual(read.entries, listed);
      assert.deepEqual(
        Object.values(read.ledger).map((rows) => rows.length),
        [1, 1, 1, 1, 1, 1, 1],
      );
      // The entries go back in; the ledger does not.
      assert.equal(await importSession(store as unknown as SessionStore, read.entries, { onExisting: "fail" }), "imported");
      assert.deepEqual(await (store as unknown as SessionStore).list("s"), listed);
    },
  ],
  [
    "failed_archive_keeps_the_session",
    async (harness) => {
      const { store, archives } = harness;
      await session(harness, "s", T, 100);
      archives.vault = memoryArchive(() => {
        throw new Error("https://user:secret-token@host");
      }).archive;
      const policy = await store.lifecycle.putRetentionPolicy({ ...T, maxAgeDays: 1, archiveStore: "vault", metadata: DEFAULT });
      const failures = [{ sessionId: "s", policyId: policy.id, code: "ERR_PRISM_LIFECYCLE_ARCHIVE_FAILED" }];
      assert.deepEqual(await store.lifecycle.sweep(), { ...NOTHING, failed: 1, failures });
      const applied = await store.lifecycle.applyRetention({ ...T, policyId: policy.id });
      assert.deepEqual(applied, { deleted: [], skippedHeld: [], failed: failures });
      assert.deepEqual(await sessionIds(harness), ["s"]);
    },
  ],
  [
    "digest_mismatch_keeps_the_session",
    async (harness) => {
      const { store, archives } = harness;
      await session(harness, "s", T, 100);
      await store.lifecycle.putRetentionPolicy({ ...T, maxAgeDays: 1, metadata: DEFAULT, id: "p" });
      for (const receipt of [{ ref: "r", sha256: "0".repeat(64) }, { ref: "r" }, undefined]) {
        archives.vault = { write: async () => receipt as never };
        await store.lifecycle.putRetentionPolicy({ ...T, maxAgeDays: 1, archiveStore: "vault", metadata: DEFAULT, id: "p" });
        const swept = await store.lifecycle.sweep();
        assert.deepEqual([swept.deleted, swept.failures[0]?.code], [0, "ERR_PRISM_LIFECYCLE_ARCHIVE_DIGEST"]);
      }
      assert.deepEqual(await sessionIds(harness), ["s"]);
    },
  ],
  [
    "unknown_archive_name_never_deletes",
    async (harness) => {
      const { store, archives } = harness;
      await session(harness, "aged", T, 100);
      await session(harness, "expired", { ...T, userId: "u" }, 0, daysFromNow(-1));
      const put = (archiveStore: string) =>
        store.lifecycle.putRetentionPolicy({ ...T, id: "p", maxAgeDays: 1, archiveStore, metadata: DEFAULT });
      for (const name of ["absent", "constructor", "toString"])
        await assert.rejects(put(name), withCode("ERR_PRISM_LIFECYCLE_ARCHIVE_UNKNOWN"));
      archives.vault = memoryArchive().archive;
      await put("vault");
      delete archives.vault;
      const swept = await store.lifecycle.sweep();
      // The expiry pass resolves the policy too, so an expired session does not skip its archive.
      assert.deepEqual(
        [swept.deleted, swept.failures.map((failure) => [failure.sessionId, failure.code])],
        [
          0,
          [
            ["aged", "ERR_PRISM_LIFECYCLE_ARCHIVE_UNKNOWN"],
            ["expired", "ERR_PRISM_LIFECYCLE_ARCHIVE_UNKNOWN"],
          ],
        ],
      );
      await assert.rejects(store.lifecycle.applyRetention({ ...T, policyId: "p" }), withCode("ERR_PRISM_LIFECYCLE_ARCHIVE_UNKNOWN"));
      assert.deepEqual(await sessionIds(harness), ["aged", "expired"]);
    },
  ],
  [
    "append_during_archive_keeps_the_session",
    async (harness) => {
      const { store, archives, sql } = harness;
      await seedArchived(harness);
      const old = "2026-03-01T00:00:00.000Z";
      let change: () => unknown = () => {};
      const { archive, items } = memoryArchive(async () => {
        await change();
      });
      archives.vault = archive;
      await store.lifecycle.putRetentionPolicy({ ...A, maxAgeDays: 90, archiveStore: "vault", metadata: DEFAULT });
      // Each has an old timestamp, so none moves the session's last activity.
      const changes: readonly (readonly [string, () => unknown])[] = [
        [
          "entry",
          () =>
            store.append({
              id: "late",
              sessionId: "s",
              parentId: "en",
              timestamp: old,
              kind: "message",
              message: { role: "user", content: [{ type: "text", text: "late" }] },
              metadata: { ...A },
            } as SessionEntry),
        ],
        ["usage", () => store.appendUsage({ id: "u2", sessionId: "s", scope: "provider_turn", usage: {}, recordedAt: old, ...A })],
        ["finished run", () => sql("UPDATE {prism_runs} SET finished_at = ? WHERE id = 'ru'", [old])],
        [
          "updated run",
          () =>
            store.appendRun({
              id: "ru",
              sessionId: "s",
              status: "failed",
              startedAt: old,
              finishedAt: old,
              provider: "mock",
              model: { provider: "mock", model: "m" },
              metadata: { late: 1 },
              ...A,
            }),
        ],
        [
          "tool result",
          () => store.putToolResult({ ref: `prism-result:${"b".repeat(32)}`, sessionId: "s", toolCallId: "c", body: "1", ownership: A }),
        ],
        ["feedback", () => store.feedback.append({ id: "fb2", runId: "ru", rating: 1, createdAt: old, ...A })],
        ["expiry cleared", () => store.lifecycle.setSessionExpiry({ ...A, sessionId: "s", expiresAt: daysFromNow(9) })],
        ["activity", () => sql("UPDATE {prism_sessions} SET updated_at = ? WHERE id = 's'", [ACTIVE_NOW()])],
      ];
      for (const [name, run] of changes) {
        change = run;
        assert.deepEqual(await store.lifecycle.sweep(), { ...NOTHING, skippedChanged: 1 }, name);
        assert.deepEqual(await sessionIds(harness), ["s"], name);
        await sql("UPDATE {prism_sessions} SET updated_at = ? WHERE id = 's'", [daysFromNow(-100)]);
      }
      // A hold placed during the write blocks the delete, and one placed before it stops the export.
      change = () => store.lifecycle.putLegalHold({ tenantId: "legal", id: "h", resourceKind: "session", resourceId: "s", reason: "r" });
      assert.deepEqual(await store.lifecycle.sweep(), { ...NOTHING, skippedHeld: 1 });
      const written = items.length;
      assert.deepEqual(await store.lifecycle.applyRetention({ ...A, policy: await onlyPolicy(harness), candidates: ["s"] }), {
        deleted: [],
        skippedHeld: ["s"],
      });
      assert.equal(items.length, written);
      await store.lifecycle.releaseLegalHold({ tenantId: "legal", id: "h" });
      change = () => {};
      assert.deepEqual(await store.lifecycle.sweep(), { ...NOTHING, deleted: 1, archived: 1 });
      const read = await readSessionArchive(items.at(-1)?.bytes ?? "");
      assert.deepEqual(
        read.entries.map((entry) => entry.id),
        ["en", "late"],
        "append order",
      );
    },
  ],
  [
    "apply_retention_archives_only_sessions_in_scope",
    async (harness) => {
      const { store, archives } = harness;
      const { archive, items } = memoryArchive();
      archives.vault = archive;
      await seedRows(harness);
      await session(harness, "aged", A, 100);
      const policy = { id: "inline", createdAt: daysFromNow(0), maxAgeDays: 90, archiveStore: "vault" };
      // A foreign or entry-less candidate is a miss, and nothing of it reaches the archive.
      const missed = await store.lifecycle.applyRetention({ ...B, policy, candidates: ["s", "aged", "absent"] });
      assert.deepEqual(missed, { deleted: [], skippedHeld: [] });
      assert.equal(items.length, 0);
      assert.deepEqual((await store.lifecycle.applyRetention({ ...A, policy, candidates: ["s"] })).deleted, ["s"]);
      assert.deepEqual((await store.lifecycle.applyRetention({ ...A, policy })).deleted, ["aged"]);
      assert.deepEqual(
        items.map((item) => [item.sessionId, item.policyId]),
        [
          ["s", "inline"],
          ["aged", "inline"],
        ],
      );
      // An entry-less session is archived with no entries.
      const read = await readSessionArchive(items[1]?.bytes ?? "");
      assert.deepEqual([read.sessionId, read.entries], ["aged", []]);
    },
  ],
  [
    "a_repeated_archive_has_the_same_bytes",
    async (harness) => {
      const { store, archives } = harness;
      await seedArchived(harness);
      const { archive, items } = memoryArchive();
      archives.vault = { write: async (item) => ({ ...(await archive.write(item)), sha256: "wrong" }) };
      await store.lifecycle.putRetentionPolicy({ ...A, maxAgeDays: 90, archiveStore: "vault", metadata: DEFAULT });
      await store.lifecycle.sweep();
      await store.lifecycle.sweep();
      assert.equal(items.length, 2);
      assert.equal(items[0]?.sha256, items[1]?.sha256);
    },
  ],
];

const onlyPolicy = async ({ store }: GovernedHarness) => {
  const [policy] = (await store.queryRetentionPolicies({ ...A })).items;
  assert.ok(policy);
  return policy;
};

/**
 * A store package's `setup`, run with a stub API: `retention.archive.<name>` is looked up when a policy is stored or
 * applied, so a service that is provided after the store counts.
 */
export async function assertArchiveServicesAreLate(config: object, setup: (prism: never) => void | Promise<void>): Promise<void> {
  const services = new Map<string, unknown>();
  let store: (GovernedHarness["store"] & { close(): unknown }) | undefined;
  await setup({
    config,
    log: { warn() {} },
    onDispose() {},
    slots: { store: { provide: (value: typeof store) => (store = value) } },
    services: { provide: () => {}, consume: (name: string) => services.get(name) },
  } as never);
  assert.ok(store);
  try {
    const { lifecycle } = store;
    const put = () => lifecycle.putRetentionPolicy({ ...T, maxAgeDays: 0, archiveStore: "vault", metadata: DEFAULT });
    await assert.rejects(put(), withCode("ERR_PRISM_LIFECYCLE_ARCHIVE_UNKNOWN"));
    const { archive, items } = memoryArchive();
    services.set("retention.archive.vault", archive);
    await put();
    await store.appendSession({ id: "s", createdAt: daysFromNow(-1), updatedAt: daysFromNow(-1), ...T });
    assert.deepEqual(await lifecycle.sweep(), { ...NOTHING, deleted: 1, archived: 1 });
    assert.equal(items.length, 1);
  } finally {
    await store.close();
  }
}
