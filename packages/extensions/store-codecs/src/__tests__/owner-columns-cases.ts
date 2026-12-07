// Plan 246 Task 1: the owner-column rule, as one table both SQL dialects' tests run. A session row's
// tenant/account/user column holds the value every entry of the session carries for that key, or NULL
// when the entries disagree or carry none; a non-null owner from `appendSession` on an entry-less row
// counts as one more stamp.
import assert from "node:assert/strict";
import type { SessionEntry } from "@arnilo/prism";

export interface OwnerColumnHarness {
  append(entry: SessionEntry): Promise<void>;
  appendMany(entries: readonly SessionEntry[]): Promise<void>;
  appendSession(session: { id: string; tenantId?: string; createdAt: string; updatedAt: string }): Promise<void>;
  appendRun(run: { id: string; sessionId: string; startedAt: string; tenantId?: string }): Promise<void>;
  /** The session row's owner columns, `null` for SQL NULL. */
  owner(sessionId: string): Promise<{ tenantId: string | null; accountId: string | null; userId: string | null }>;
}

type Step =
  | { readonly append: string | null }
  | { readonly appendMany: readonly (string | null)[] }
  | { readonly appendSession: string }
  | { readonly appendRun: true };

/** Each case: the steps on a fresh session (tenant stamps, `null` = unstamped), then the expected `tenant_id`. */
export const OWNER_COLUMN_CASES: readonly { readonly name: string; readonly steps: readonly Step[]; readonly tenant: string | null }[] = [
  { name: "first stamp", steps: [{ append: "A" }], tenant: "A" },
  { name: "same stamp", steps: [{ append: "A" }, { append: "A" }], tenant: "A" },
  { name: "different stamp", steps: [{ append: "A" }, { append: "B" }], tenant: null },
  { name: "different stamp then the first again", steps: [{ append: "A" }, { append: "B" }, { append: "A" }], tenant: null },
  { name: "unstamped later entry", steps: [{ append: "A" }, { append: null }], tenant: null },
  { name: "unstamped first then stamped", steps: [{ append: null }, { append: "A" }], tenant: null },
  { name: "appendRun before the first entry", steps: [{ appendRun: true }, { append: "A" }, { append: "A" }], tenant: "A" },
  { name: "appendSession owner then the same stamp", steps: [{ appendSession: "A" }, { append: "A" }], tenant: "A" },
  { name: "appendSession owner then a different stamp", steps: [{ appendSession: "A" }, { append: "A" }, { append: "B" }], tenant: null },
  { name: "appendSession owner then an unstamped entry", steps: [{ appendSession: "A" }, { append: null }], tenant: null },
  { name: "appendSession owner on an entry-less row is kept", steps: [{ appendSession: "A" }], tenant: "A" },
  { name: "batch with one owner", steps: [{ appendMany: ["A", "A", "A"] }], tenant: "A" },
  { name: "batch that disagrees", steps: [{ appendMany: ["A", "B"] }], tenant: null },
  { name: "batch with an unstamped entry", steps: [{ appendMany: ["A", null] }], tenant: null },
  { name: "entry then a batch with the same owner", steps: [{ append: "A" }, { appendMany: ["A", "A"] }], tenant: "A" },
  { name: "entry then a batch with another owner", steps: [{ append: "A" }, { appendMany: ["B", "B"] }], tenant: null },
];

/** Runs every case on its own session and asserts the tenant column, plus account/user staying independent. */
export async function assertOwnerColumnsFollowEveryEntry(harness: OwnerColumnHarness, prefix: string): Promise<void> {
  const at = "2026-01-01T00:00:00.000Z";
  for (const [index, testCase] of OWNER_COLUMN_CASES.entries()) {
    const sessionId = `${prefix}-owner-${index}`;
    let n = 0;
    let parentId: string | undefined;
    const entry = (tenantId: string | null): SessionEntry => {
      const id = `${sessionId}-e${n++}`;
      const written: SessionEntry = {
        id,
        sessionId,
        parentId,
        timestamp: at,
        kind: "label",
        label: id,
        // The user stamp is the same on every entry, so its column must survive whatever the tenant does.
        metadata: tenantId === null ? { userId: "U" } : { tenantId, userId: "U" },
      };
      parentId = id;
      return written;
    };
    for (const step of testCase.steps) {
      if ("append" in step) await harness.append(entry(step.append));
      else if ("appendMany" in step) await harness.appendMany(step.appendMany.map(entry));
      else if ("appendSession" in step)
        await harness.appendSession({ id: sessionId, tenantId: step.appendSession, createdAt: at, updatedAt: at });
      else await harness.appendRun({ id: `${sessionId}-run`, sessionId, startedAt: at });
    }
    const owner = await harness.owner(sessionId);
    assert.equal(owner.tenantId, testCase.tenant, `${testCase.name}: tenant_id`);
    assert.equal(owner.accountId, null, `${testCase.name}: account_id`);
    const wroteEntries = testCase.steps.some((step) => "append" in step || "appendMany" in step);
    assert.equal(owner.userId, wroteEntries ? "U" : null, `${testCase.name}: user_id`);
  }
}
