// Plan 272 Task 4: what the SQLite and Postgres ledger tests share beside governance's own store suite.
import assert from "node:assert/strict";
import {
  type AppendPolicyDecisionInput,
  type PolicyDecisionRecord,
  type PolicyDecisionStore,
  verifyPolicyLedger,
} from "@arnilo/prism-extensions/governance";

export function ledgerDecision(tenantId: string, id: string, over: Partial<AppendPolicyDecisionInput> = {}): AppendPolicyDecisionInput {
  return {
    id,
    policyId: "p",
    policyVersion: "1",
    outcome: "allow",
    identity: {
      tenantId,
      userId: "u1",
      principal: { kind: "user", id: "u1" },
      scopes: ["s"],
      issuedAt: "2026-07-23T00:00:00.000Z",
      verified: true,
    },
    target: { kind: "tool", id: "read_file" },
    reason: "ledger-secret-reason",
    ...over,
  };
}

/** Every record of a tenant in chain order; fails unless it is one gap-free chain of `count` records. */
export async function assertOneChain(store: PolicyDecisionStore, tenantId: string, count: number): Promise<PolicyDecisionRecord[]> {
  const records: PolicyDecisionRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.query({ tenantId, scope: "tenant", orderBy: "append", ...(cursor ? { cursor } : {}) });
    records.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(
    records.map((record) => record.sequence),
    Array.from({ length: count }, (_, i) => i + 1),
  );
  assert.equal(verifyPolicyLedger({ records, tenantId }).firstBreak, undefined);
  return records;
}

/**
 * Rows changed behind the store's back. `write` runs one statement on the ledger table (`?` is a parameter), and
 * `T` in it is the table name. Each edit is found by the read that returns the row, and stops the next append when
 * it is the last row. No error shows a record.
 */
export async function assertTamperingIsFound(
  store: PolicyDecisionStore,
  tenantId: string,
  write: (sql: string, params: readonly unknown[]) => Promise<unknown> | unknown,
): Promise<void> {
  const ids = ["t1", "t2", "t3"].map((label) => `${label}-${tenantId}`);
  for (const id of ids) await store.append(ledgerDecision(tenantId, id));
  const query = { tenantId, scope: "tenant", orderBy: "append" } as const;
  const tampered = (sequence: number) => (error: unknown) => {
    const { code, message } = error as { code?: string; message: string };
    assert.equal(code, "ERR_PRISM_POLICY_LEDGER_TAMPERED");
    assert.match(message, new RegExp(`sequence ${sequence}\\b`));
    assert.doesNotMatch(message, /ledger-secret/);
    return true;
  };
  const record = JSON.stringify((await store.query(query)).items[2]);
  for (const [column, value, original] of [
    ["outcome", "deny", "allow"],
    ["user_id", null, "u1"],
    ["digest", "f".repeat(64), (JSON.parse(record) as { digest: string }).digest],
    ["record", record.replace("read_file", "write_file"), undefined],
    ["record", "ledger-secret, not JSON", undefined],
  ] as const) {
    await write(`UPDATE T SET ${column} = ? WHERE id = ?`, [value, ids[2]]);
    await assert.rejects(store.query(query), tampered(3), column);
    await assert.rejects(store.append(ledgerDecision(tenantId, `t4-${tenantId}`)), tampered(3), column);
    await write(`UPDATE T SET ${column} = ? WHERE id = ?`, [original ?? record, ids[2]]);
    assert.equal((await store.query(query)).items.length, 3);
  }
  // A removed row leaves every other row whole, so only the chain check of the whole ledger finds it.
  await write("DELETE FROM T WHERE id = ?", [ids[1]]);
  const { items } = await store.query(query);
  assert.deepEqual(verifyPolicyLedger({ records: items, tenantId }).firstBreak, { sequence: 2, rule: "gap" });
}

/** Text a database would change or refuse in a filter column. Stored, it would read as tampered from then on. */
export async function assertUnstorableTextIsRefused(store: PolicyDecisionStore, tenantId: string): Promise<void> {
  const refused = { code: "ERR_PRISM_POLICY_VALIDATION" };
  await assert.rejects(store.append(ledgerDecision(tenantId, `n\u0000-${tenantId}`)), refused);
  await assert.rejects(store.append(ledgerDecision(tenantId, `s-${tenantId}`, { policyId: "p\ud800" })), refused);
  const reason = "NUL \u0000 and lone \ud800 surrogate";
  await store.append(ledgerDecision(tenantId, `ok-${tenantId}`, { reason }));
  assert.equal((await assertOneChain(store, tenantId, 1))[0]?.reason, reason);
}
