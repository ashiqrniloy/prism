// Stored retention policies, session expiry and legal holds: one list of named cases both SQL stores run (SQLite in
// store-sqlite/src/__tests__/holds.test.ts and retention-policies.test.ts, Postgres live in
// store-postgres/src/__tests__/holds.integration.test.ts). Each case gets its own empty store.
import assert from "node:assert/strict";
import type { SessionEntry } from "@arnilo/prism";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import { checkpointResourceId } from "../holds.js";
import { PersistenceLifecycleError, type PersistenceLifecycleStore, type PersistenceResourceKind } from "../lifecycle.js";
import type { BuilderParityStore } from "./builder-parity-cases.js";

export type GovernedStore = Required<BuilderParityStore> & {
  readonly lifecycle: PersistenceLifecycleStore;
  readonly checkpoints: CheckpointStore;
  deleteSession(sessionId: string, scope?: object): Promise<boolean>;
};

export interface GovernedHarness {
  readonly store: GovernedStore;
  /** Runs SQL on the store's own database; `{table}` is qualified for the store and `?` is a parameter. */
  sql(text: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>;
}

export type GovernedCase = readonly [name: string, run: (harness: GovernedHarness) => Promise<void>];

export const A = { tenantId: "tenant-a", userId: "user-a" } as const;
export const B = { tenantId: "tenant-b", userId: "user-b" } as const;
const DAY = 86_400_000;
/** Marks a policy as a default for the sessions of its owner that have no policy of their own. */
export const DEFAULT = { default: true } as const;
export const daysFromNow = (days: number) => new Date(Date.now() + days * DAY).toISOString();

export const withCode = (code: string) => (error: unknown) => error instanceof PersistenceLifecycleError && error.code === code;

/** A session row as a host writes it, with its last activity `age` days ago. */
export async function session(
  { sql }: GovernedHarness,
  id: string,
  owner: { tenantId?: string; accountId?: string; userId?: string },
  age: number,
  expiresAt?: string,
): Promise<void> {
  const at = daysFromNow(-age);
  await sql(
    "INSERT INTO {prism_sessions} (id, tenant_id, account_id, user_id, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, owner.tenantId ?? null, owner.accountId ?? null, owner.userId ?? null, at, at, expiresAt ?? null],
  );
}

export const sessionIds = async ({ sql }: GovernedHarness) =>
  (await sql("SELECT id FROM {prism_sessions} ORDER BY id")).map((row) => row.id);

/** Ends a hold now, which `putLegalHold` itself refuses to do. */
const endHold = ({ sql }: GovernedHarness, id: string) =>
  sql("UPDATE {prism_legal_holds} SET expires_at = ? WHERE id = ?", [daysFromNow(-1), id]);

/** One session, inactive for 100 days, with one row of every kind a hold can name. */
export async function seedRows({ store, sql }: GovernedHarness): Promise<void> {
  const at = "2026-03-01T00:00:00.000Z";
  await store.append({
    id: "en",
    sessionId: "s",
    timestamp: at,
    kind: "message",
    message: { role: "user", content: [{ type: "text", text: "x" }] },
    metadata: { ...A },
  } as SessionEntry);
  await store.appendRun({
    id: "ru",
    sessionId: "s",
    status: "succeeded",
    startedAt: at,
    provider: "mock",
    model: { provider: "mock", model: "m" },
    ...A,
  });
  await store.appendEvent({
    id: "ev",
    sessionId: "s",
    // No run record has this id: a run hold must still find the event.
    runId: "ru-events-only",
    type: "run.started",
    timestamp: at,
    event: { type: "run.started", sessionId: "s", runId: "ru-events-only" } as never,
    redacted: false,
    ...A,
  });
  await store.appendToolCall({
    id: "tc",
    sessionId: "s",
    runId: "ru",
    toolCallId: "call",
    name: "bash",
    arguments: {},
    status: "finished",
    startedAt: at,
    redacted: false,
    ...A,
  });
  await store.appendUsage({
    id: "us",
    sessionId: "s",
    runId: "ru",
    scope: "provider_turn",
    usage: { inputTokens: 1 },
    recordedAt: at,
    ...A,
  });
  await store.feedback.append({ id: "fb", runId: "ru", rating: 1, createdAt: at, ...A });
  // Appends stamp the session with the current time.
  await sql("UPDATE {prism_sessions} SET updated_at = ? WHERE id = 's'", [daysFromNow(-100)]);
}

export const RETENTION_POLICY_CASES: readonly GovernedCase[] = [
  [
    "put_policy_is_returned_by_query_retention_policies",
    async ({ store }) => {
      const policy = await store.lifecycle.putRetentionPolicy({
        tenantId: "acme",
        name: "90d",
        maxAgeDays: 90,
        archiveStore: "s3-archive",
        metadata: { basis: "contract" },
      });
      assert.deepEqual((await store.queryRetentionPolicies({ tenantId: "acme" })).items, [policy]);
      assert.equal(policy.maxAgeDays, 90);
      assert.equal(policy.archiveStore, "s3-archive");
      // The same id under the same owner replaces the policy and keeps when it was first stored.
      const replaced = await store.lifecycle.putRetentionPolicy({ tenantId: "acme", id: policy.id, name: "30d", maxAgeDays: 30 });
      assert.deepEqual(replaced, { ...policy, name: "30d", maxAgeDays: 30, archiveStore: undefined, metadata: undefined });
      assert.deepEqual((await store.queryRetentionPolicies({ tenantId: "acme" })).items, [replaced]);
      // Another owner can neither replace nor delete it, a narrower one included.
      for (const owner of [{ tenantId: "other" }, { tenantId: "acme", userId: "u" }]) {
        await assert.rejects(
          store.lifecycle.putRetentionPolicy({ ...owner, id: policy.id, maxAgeDays: 0 }),
          withCode("ERR_PRISM_LIFECYCLE_OWNERSHIP"),
        );
        assert.equal(await store.lifecycle.deleteRetentionPolicy({ ...owner, id: policy.id }), false);
      }
      await assert.rejects(store.lifecycle.putRetentionPolicy({ maxAgeDays: 1 }), withCode("ERR_PRISM_LIFECYCLE_OWNERSHIP"));
      assert.equal(await store.lifecycle.deleteRetentionPolicy({ tenantId: "acme", id: policy.id }), true);
      assert.equal(await store.lifecycle.deleteRetentionPolicy({ tenantId: "acme", id: policy.id }), false);
      assert.deepEqual((await store.queryRetentionPolicies({ tenantId: "acme" })).items, []);
    },
  ],
  [
    "unenforced_policy_field_is_refused_at_put",
    async ({ store }) => {
      for (const field of [{ maxEntriesPerSession: 10 }, { maxTotalBytes: 10 }, { appliedKinds: ["message"] as const }]) {
        await assert.rejects(
          store.lifecycle.putRetentionPolicy({ tenantId: "acme", maxAgeDays: 1, ...field }),
          withCode("ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED"),
        );
      }
      for (const maxAgeDays of [-1, 1.5, Number.NaN, 2 ** 31]) {
        await assert.rejects(store.lifecycle.putRetentionPolicy({ tenantId: "acme", maxAgeDays }), withCode("ERR_PRISM_LIFECYCLE_LIMITS"));
      }
      // Postgres cannot read a NUL or half of an emoji as `jsonb`, and one such row would stop every policy lookup.
      const unreadable = [{ note: "a\0b" }, { note: "\ud83d" }, { "\udc00": 1 }, { deep: [{ note: "x\ud800x" }] }];
      for (const field of [{ archiveStore: "" }, ...unreadable.map((metadata) => ({ metadata }))]) {
        await assert.rejects(
          store.lifecycle.putRetentionPolicy({ tenantId: "acme", ...field }),
          withCode("ERR_PRISM_LIFECYCLE_LIMITS"),
          JSON.stringify(field),
        );
      }
      assert.deepEqual((await store.queryRetentionPolicies({ tenantId: "acme" })).items, []);
      // The largest storable age is stored and applied, and reaches no session.
      const longest = await store.lifecycle.putRetentionPolicy({ tenantId: "acme", maxAgeDays: 2 ** 31 - 1 });
      assert.deepEqual((await store.lifecycle.applyRetention({ tenantId: "acme", policyId: longest.id })).deleted, []);
    },
  ],
  [
    "assign_policy_across_tenants_is_refused",
    async (harness) => {
      const { store, sql } = harness;
      await session(harness, "sa", A, 1);
      await session(harness, "sb", B, 1);
      const own = await store.lifecycle.putRetentionPolicy({ tenantId: A.tenantId, maxAgeDays: 1 });
      const foreign = await store.lifecycle.putRetentionPolicy({ tenantId: B.tenantId, maxAgeDays: 1 });
      const before = await sql("SELECT updated_at, version FROM {prism_sessions} WHERE id = 'sa'");
      const assign = (tenantId: string, sessionId: string, policyId: string | null) =>
        store.lifecycle.assignRetentionPolicy({ tenantId, sessionId, policyId });
      assert.equal(await assign(A.tenantId, "sb", own.id), false, "another tenant's session");
      assert.equal(await assign(A.tenantId, "sa", foreign.id), false, "another tenant's policy");
      assert.equal(await assign(B.tenantId, "sa", foreign.id), false);
      assert.equal(await assign(A.tenantId, "sa", "absent"), false);
      assert.equal(await assign(A.tenantId, "absent", own.id), false);
      assert.deepEqual(
        (await sql("SELECT retention_policy_id FROM {prism_sessions}")).map((row) => row.retention_policy_id),
        [null, null],
      );
      assert.equal(await assign(A.tenantId, "sa", own.id), true, "an entry-less session can be assigned");
      assert.deepEqual(await sql("SELECT updated_at, version FROM {prism_sessions} WHERE id = 'sa'"), before, "not session activity");
      assert.equal((await store.querySessions({ id: "sa" })).items[0]?.retentionPolicyId, own.id);
      assert.equal(await assign(A.tenantId, "sa", null), true);
      assert.equal((await store.querySessions({ id: "sa" })).items[0]?.retentionPolicyId, undefined);
    },
  ],
  [
    "set_session_expiry_is_scope_checked_and_canonical",
    async (harness) => {
      const { store, sql } = harness;
      await session(harness, "sa", A, 1);
      const before = await sql("SELECT updated_at, version FROM {prism_sessions}");
      const set = (tenantId: string, expiresAt: string | null) =>
        store.lifecycle.setSessionExpiry({ tenantId, sessionId: "sa", expiresAt });
      assert.equal(await set(B.tenantId, "2027-01-01T00:00:00Z"), false);
      await assert.rejects(set(A.tenantId, "2027-01-01"), withCode("ERR_PRISM_LIFECYCLE_LIMITS"));
      // In UTC this is the year 10000, whose text sorts before today: the sweep would delete the session at once.
      await assert.rejects(set(A.tenantId, "9999-12-31T23:59:59-05:00"), withCode("ERR_PRISM_LIFECYCLE_LIMITS"));
      assert.equal(await set(A.tenantId, "2027-01-01T02:00:00+02:00"), true);
      assert.equal((await store.querySessions({ id: "sa" })).items[0]?.expiresAt, "2027-01-01T00:00:00.000Z");
      assert.equal(await set(A.tenantId, null), true);
      assert.equal((await store.querySessions({ id: "sa" })).items[0]?.expiresAt, undefined);
      assert.deepEqual(await sql("SELECT updated_at, version FROM {prism_sessions}"), before);
      // `appendSession` writes the same form, because the sweep compares the column as text.
      await store.appendSession({
        id: "sc",
        createdAt: daysFromNow(0),
        updatedAt: daysFromNow(0),
        expiresAt: "2027-01-01T02:00:00+02:00",
        ...A,
      });
      assert.equal((await store.querySessions({ id: "sc" })).items[0]?.expiresAt, "2027-01-01T00:00:00.000Z");
    },
  ],
  [
    "expired_session_is_due_without_a_policy_age",
    async (harness) => {
      const { store } = harness;
      await session(harness, "expired", A, 0, daysFromNow(-0.01));
      await session(harness, "expires-later", A, 400, daysFromNow(1));
      await session(harness, "no-expiry", A, 400);
      const result = await store.lifecycle.applyRetention({ ...A, policy: { id: "p", createdAt: daysFromNow(0) } });
      assert.deepEqual(result, { deleted: ["expired"], skippedHeld: [] });
      // Its own date passed yesterday, long before the policy's age: still due.
      await session(harness, "expired-recently", A, 1, daysFromNow(-1));
      const aged = await store.lifecycle.applyRetention({ ...A, policy: { id: "p", createdAt: daysFromNow(0), maxAgeDays: 1_000 } });
      assert.deepEqual(aged.deleted, ["expired-recently"]);
    },
  ],
  [
    "apply_retention_by_policy_id",
    async (harness) => {
      const { store, sql } = harness;
      const T = A.tenantId;
      const tenantWide = await store.lifecycle.putRetentionPolicy({ tenantId: T, maxAgeDays: 90, metadata: DEFAULT });
      const keep = await store.lifecycle.putRetentionPolicy({ tenantId: T, userId: "vip", maxAgeDays: 1_000, metadata: DEFAULT });
      const short = await store.lifecycle.putRetentionPolicy({ tenantId: T, userId: "tmp", maxAgeDays: 10, metadata: DEFAULT });
      await session(harness, "old", { tenantId: T }, 100);
      await session(harness, "old-with-user", { tenantId: T, accountId: "acc", userId: "someone" }, 100);
      await session(harness, "old-vip", { tenantId: T, userId: "vip" }, 100);
      await session(harness, "recent", { tenantId: T }, 20);
      await session(harness, "assigned-elsewhere", { tenantId: T, userId: "tmp" }, 20);
      await session(harness, "dangling", { tenantId: T }, 100);
      await session(harness, "dangling-expired", { tenantId: T }, 0, daysFromNow(-1));
      await session(harness, "foreign", { tenantId: B.tenantId }, 100);
      await sql("UPDATE {prism_sessions} SET retention_policy_id = 'gone' WHERE id LIKE 'dangling%'");
      // A policy id written past the scope check on a foreign session does not hand that session to its owner.
      await sql("UPDATE {prism_sessions} SET retention_policy_id = ? WHERE id = 'foreign'", [tenantWide.id]);

      const apply = (policyId: string, owner: object = { tenantId: T }) => store.lifecycle.applyRetention({ ...owner, policyId });
      // The policy covers what it names; a more specific policy and an assignment win over it.
      assert.deepEqual([...(await apply(tenantWide.id)).deleted].sort(), ["old", "old-with-user"]);
      assert.deepEqual((await apply(keep.id, { tenantId: T, userId: "vip" })).deleted, []);
      assert.deepEqual((await apply(short.id, { tenantId: T, userId: "tmp" })).deleted, ["assigned-elsewhere"]);
      assert.deepEqual(await sessionIds(harness), ["dangling", "dangling-expired", "foreign", "old-vip", "recent"]);

      // An assigned session follows its own policy only.
      const strict = await store.lifecycle.putRetentionPolicy({ tenantId: T, maxAgeDays: 5, metadata: DEFAULT });
      // `strict` is newer than `tenantWide` with the same owner, so it is now the default.
      assert.equal(await store.lifecycle.assignRetentionPolicy({ tenantId: T, sessionId: "recent", policyId: tenantWide.id }), true);
      assert.deepEqual((await apply(strict.id)).deleted, []);
      assert.equal(await store.lifecycle.assignRetentionPolicy({ tenantId: T, sessionId: "recent", policyId: strict.id }), true);
      assert.deepEqual((await apply(tenantWide.id)).deleted, []);
      assert.deepEqual((await apply(strict.id)).deleted, ["recent"]);

      // Without the exact mark, a policy covers only the sessions it is assigned to, however specific its owner is.
      await session(harness, "marked", { tenantId: T, userId: "plain" }, 100);
      for (const metadata of [undefined, {}, { default: "true" }, { default: 1 }, { default: false }]) {
        const plain = await store.lifecycle.putRetentionPolicy({ tenantId: T, userId: "plain", id: "plain", maxAgeDays: 1, metadata });
        assert.deepEqual((await apply(plain.id, { tenantId: T, userId: "plain" })).deleted, [], JSON.stringify(metadata));
      }
      assert.deepEqual((await apply(strict.id)).deleted, ["marked"]);

      await assert.rejects(apply("absent"), withCode("ERR_PRISM_LIFECYCLE_POLICY_NOT_FOUND"));
      await assert.rejects(apply(strict.id, { tenantId: B.tenantId }), withCode("ERR_PRISM_LIFECYCLE_POLICY_NOT_FOUND"));
      await assert.rejects(
        store.lifecycle.applyRetention({ tenantId: T, policyId: strict.id, candidates: ["dangling"] }),
        withCode("ERR_PRISM_LIFECYCLE_LIMITS"),
      );
      await assert.rejects(store.lifecycle.applyRetention({ tenantId: T }), withCode("ERR_PRISM_LIFECYCLE_LIMITS"));
      await assert.rejects(
        store.lifecycle.applyRetention({ tenantId: T, policyId: strict.id, policy: strict }),
        withCode("ERR_PRISM_LIFECYCLE_LIMITS"),
      );
      assert.deepEqual(await sessionIds(harness), ["dangling", "dangling-expired", "foreign", "old-vip"]);
    },
  ],
  [
    "stored_archive_policy_is_not_applied_without_an_archive",
    async (harness) => {
      const { store } = harness;
      await session(harness, "old", { tenantId: "acme" }, 100);
      const policy = await store.lifecycle.putRetentionPolicy({
        tenantId: "acme",
        maxAgeDays: 1,
        archiveStore: "s3-archive",
        metadata: DEFAULT,
      });
      await assert.rejects(
        store.lifecycle.applyRetention({ tenantId: "acme", policyId: policy.id }),
        withCode("ERR_PRISM_LIFECYCLE_ARCHIVE_UNKNOWN"),
      );
      const swept = await store.lifecycle.sweep();
      assert.equal(swept.deleted, 0);
      assert.deepEqual(await sessionIds(harness), ["old"]);
    },
  ],
];

export const HOLD_CASES: readonly GovernedCase[] = [
  [
    "held_checkpoint_is_not_deleted",
    async ({ store }) => {
      const key = { namespace: "wf", key: "run/1" };
      const save = (version: number) => store.checkpoints.saveCheckpoint({ ...key, version, value: { version }, ...A });
      await save(1);
      const hold = await store.lifecycle.putLegalHold({
        tenantId: "legal",
        resourceKind: "checkpoint",
        resourceId: checkpointResourceId(key),
        reason: "secret reason",
      });
      await assert.rejects(
        store.checkpoints.deleteCheckpoint({ ...key, ...A }),
        (error: unknown) => withCode("ERR_PRISM_LIFECYCLE_HELD")(error) && !(error as Error).message.includes("secret reason"),
      );
      // Another scope still sees a plain miss, and a hold does not stop a save.
      assert.equal(await store.checkpoints.deleteCheckpoint({ ...key, ...B }), false);
      await save(2);
      assert.equal((await store.checkpoints.loadCheckpoint({ ...key, ...A }))?.version, 2);
      // The pair is the identity: the same key in another namespace is free.
      await store.checkpoints.saveCheckpoint({ namespace: "other", key: key.key, version: 1, value: 1, ...A });
      assert.equal(await store.checkpoints.deleteCheckpoint({ namespace: "other", key: key.key, ...A }), true);
      assert.equal(await store.lifecycle.releaseLegalHold({ tenantId: "legal", id: hold.id }), true);
      assert.equal(await store.checkpoints.deleteCheckpoint({ ...key, ...A }), true);
      assert.equal(await store.checkpoints.deleteCheckpoint({ ...key, ...A }), false);
      for (const resourceId of ["run/1", '["wf"]', '["wf",1]', '["wf", "run/1"]']) {
        await assert.rejects(
          store.lifecycle.putLegalHold({ ...A, resourceKind: "checkpoint", resourceId, reason: "r" }),
          withCode("ERR_PRISM_LIFECYCLE_HOLD"),
        );
      }
    },
  ],
  [
    "expired_hold_no_longer_blocks",
    async (harness) => {
      const { store } = harness;
      await seedRows(harness);
      const expiresAt = daysFromNow(1);
      const hold = await store.lifecycle.putLegalHold({ ...A, resourceKind: "session", resourceId: "s", reason: "r", expiresAt });
      assert.equal(hold.expiresAt, expiresAt);
      assert.deepEqual((await store.lifecycle.listLegalHolds(A)).items, [hold]);
      await assert.rejects(store.deleteSession("s", A), withCode("ERR_PRISM_SESSION_HELD"));
      await endHold(harness, hold.id);
      const [listed] = (await store.lifecycle.listLegalHolds(A)).items;
      assert.equal(listed?.expired, true);
      assert.ok(String(listed?.expiresAt) < new Date().toISOString());
      const [exported] = (await store.lifecycle.exportUnderHold(A)).items;
      assert.equal(exported?.expired, true);
      assert.equal(exported?.expiresAt, listed?.expiresAt);
      const policy = { id: "p", createdAt: daysFromNow(0), maxAgeDays: 1 };
      assert.deepEqual((await store.lifecycle.applyRetention({ ...A, policy })).deleted, ["s"]);
      for (const bad of [daysFromNow(-1), "2099-01-01", "soon"]) {
        await assert.rejects(
          store.lifecycle.putLegalHold({ ...A, resourceKind: "session", resourceId: "s", reason: "r", expiresAt: bad }),
          withCode("ERR_PRISM_LIFECYCLE_HOLD"),
        );
      }
      const offset = await store.lifecycle.putLegalHold({
        ...A,
        resourceKind: "session",
        resourceId: "s",
        reason: "r",
        expiresAt: "2099-01-01T02:00:00+02:00",
      });
      assert.equal(offset.expiresAt, "2099-01-01T00:00:00.000Z");
    },
  ],
  [
    "hold_end_is_refused_past_year_9999_and_blocks_until_then",
    async (harness) => {
      const { store } = harness;
      await seedRows(harness);
      const hold = (expiresAt: string) =>
        store.lifecycle.putLegalHold({ ...A, resourceKind: "session", resourceId: "s", reason: "r", expiresAt });
      // The year 10000 in UTC: as text it would sort before today, and the hold would never block.
      await assert.rejects(hold("9999-12-31T23:59:59-05:00"), withCode("ERR_PRISM_LIFECYCLE_HOLD"));
      assert.equal((await hold("9999-12-31T23:59:59Z")).expiresAt, "9999-12-31T23:59:59.000Z");
      await assert.rejects(store.deleteSession("s", A), withCode("ERR_PRISM_SESSION_HELD"));
    },
  ],
  [
    "hold_on_a_run_without_a_run_record_blocks_the_session_delete",
    async (harness) => {
      const { store } = harness;
      await seedRows(harness);
      const at = "2026-03-01T00:00:00.000Z";
      await store.append({
        id: "en2",
        sessionId: "s",
        parentId: "en",
        runId: "r-entry",
        timestamp: at,
        kind: "message",
        message: { role: "user", content: [{ type: "text", text: "x" }] },
        metadata: { ...A },
      } as SessionEntry);
      await store.appendToolCall({
        id: "tc2",
        sessionId: "s",
        runId: "r-tool",
        toolCallId: "call",
        name: "bash",
        arguments: {},
        status: "finished",
        startedAt: at,
        redacted: false,
        ...A,
      });
      await store.appendUsage({ id: "us2", sessionId: "s", runId: "r-usage", scope: "provider_turn", usage: {}, recordedAt: at, ...A });
      for (const resourceId of ["r-entry", "r-tool", "r-usage"]) {
        const hold = await store.lifecycle.putLegalHold({ tenantId: "legal", resourceKind: "run", resourceId, reason: "r" });
        await assert.rejects(store.deleteSession("s", A), withCode("ERR_PRISM_SESSION_HELD"), resourceId);
        await store.lifecycle.releaseLegalHold({ tenantId: "legal", id: hold.id });
      }
      assert.equal(await store.deleteSession("s", A), true);
    },
  ],
  [
    "hold_on_a_run_keeps_its_evaluation_in_another_session",
    async (harness) => {
      const { store, sql } = harness;
      await seedRows(harness);
      const evaluation = {
        scorerId: "sc",
        status: "scored",
        score: 1,
        sampled: true,
        createdAt: "2026-03-01T00:00:00.000Z",
        ...A,
      } as const;
      await session(harness, "other", A, 100);
      await store.evaluations.append({ ...evaluation, id: "eva", sessionId: "other", runId: "ru" });
      // An evaluation without a session must not hide the unheld ones.
      await store.evaluations.append({ ...evaluation, id: "eva2", runId: "ru" });
      await session(harness, "free", A, 100);
      const hold = await store.lifecycle.putLegalHold({ tenantId: "legal", resourceKind: "run", resourceId: "ru", reason: "r" });
      const policy = { id: "p", createdAt: daysFromNow(0), maxAgeDays: 1 };
      assert.deepEqual((await store.lifecycle.applyRetention({ ...A, policy })).deleted, ["free"]);
      assert.equal((await sql("SELECT id FROM {prism_evaluations}")).length, 2);
      await store.lifecycle.releaseLegalHold({ tenantId: "legal", id: hold.id });
      const deleted: string[] = [];
      // Deleting "s" removes the evaluation in "other", which counts as a change: "other" goes in the next call.
      for (let call = 0; call < 2; call++) deleted.push(...(await store.lifecycle.applyRetention({ ...A, policy })).deleted);
      assert.deepEqual(deleted.sort(), ["other", "s"]);
    },
  ],
  [
    "hold_on_any_row_of_a_session_blocks_its_delete",
    async (harness) => {
      const { store } = harness;
      await seedRows(harness);
      await session(harness, "free", A, 100);
      const policy = { id: "p", createdAt: daysFromNow(0), maxAgeDays: 1 };
      const kinds: readonly (readonly [PersistenceResourceKind, string])[] = [
        ["entry", "en"],
        ["run", "ru"],
        ["run", "ru-events-only"],
        ["event", "ev"],
        ["tool_call", "tc"],
        ["usage", "us"],
        ["feedback", "fb"],
      ];
      for (const [resourceKind, resourceId] of kinds) {
        const hold = await store.lifecycle.putLegalHold({ tenantId: "legal", resourceKind, resourceId, reason: "r" });
        await assert.rejects(store.deleteSession("s", A), withCode("ERR_PRISM_SESSION_HELD"), `${resourceKind} ${resourceId}`);
        const named = await store.lifecycle.applyRetention({ ...A, policy, candidates: ["s"] });
        assert.deepEqual(named, { deleted: [], skippedHeld: ["s"] });
        // Discovery leaves it out, so it never fills a page.
        const found = await store.lifecycle.applyRetention({ ...A, policy, limit: 1 });
        assert.deepEqual([...found.deleted, ...found.skippedHeld], resourceId === "en" ? ["free"] : [], `${resourceKind} discovery`);
        assert.equal(await store.lifecycle.releaseLegalHold({ tenantId: "legal", id: hold.id }), true);
      }
      // A kind and an id must both match: an entry hold does not cover a run of the same id.
      await store.lifecycle.putLegalHold({ tenantId: "legal", resourceKind: "entry", resourceId: "ru", reason: "r" });
      assert.equal(await store.deleteSession("s", A), true);
    },
  ],
  [
    "held_feedback_is_not_deleted",
    async (harness) => {
      const { store } = harness;
      await seedRows(harness);
      for (const [resourceKind, resourceId] of [
        ["feedback", "fb"],
        ["run", "ru"],
        ["session", "s"],
      ] as const) {
        const hold = await store.lifecycle.putLegalHold({ tenantId: "legal", resourceKind, resourceId, reason: "r" });
        await assert.rejects(store.feedback.delete({ id: "fb", ...A }), withCode("ERR_PRISM_LIFECYCLE_HELD"), resourceKind);
        assert.equal(await store.feedback.delete({ id: "fb", ...B }), false, "another scope learns nothing");
        await endHold(harness, hold.id);
      }
      assert.equal(await store.feedback.delete({ id: "fb", ...A }), true);
      assert.equal(await store.feedback.delete({ id: "fb", ...A }), false);
    },
  ],
];
