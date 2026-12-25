import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentIdentity } from "../../identity/index.js";
import {
  type AppendPolicyDecisionInput,
  type AuditCursorStore,
  createAuditExporter,
  createFilePolicyDecisionStore,
  createMemoryAuditCursorStore,
  createMemoryPolicyDecisionStore,
  type PolicyDecisionAuditSourceOptions,
  type PolicyDecisionRecord,
  type PolicyDecisionStore,
  PolicyError,
  policyDecisionAuditSource,
  preparePolicyDecision,
  verifyAuditBatch,
  verifyPolicyLedger,
} from "../index.js";

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const signer = { sign: (bytes: Uint8Array) => createSign("sha256").update(bytes).sign(keys.privateKey) };

function input(id: string, over: Partial<AppendPolicyDecisionInput> & { tenantId?: string } = {}): AppendPolicyDecisionInput {
  const tenantId = over.tenantId ?? "acme";
  const userId = over.userId ?? "u1";
  const identity: AgentIdentity = {
    tenantId,
    userId,
    principal: { kind: "user", id: userId },
    scopes: ["s"],
    issuedAt: "2026-07-23T00:00:00.000Z",
    verified: true,
  };
  return { id, policyId: "p", policyVersion: "1", outcome: "allow", identity, target: { kind: "tool", id: "t" }, ...over };
}

type Exported = { readonly record: PolicyDecisionRecord; readonly legalHold?: boolean };

/** An exporter over the ledger whose WORM sink keeps every artifact. A new one with the same cursor store is a restart. */
function exporting(
  store: PolicyDecisionStore,
  cursorStore: AuditCursorStore = createMemoryAuditCursorStore(),
  options: PolicyDecisionAuditSourceOptions = {},
) {
  const artifacts: Uint8Array[] = [];
  const exporter = createAuditExporter({
    source: policyDecisionAuditSource(store, options),
    cursorStore,
    signer,
    wormSink: {
      async write({ batchId, digest, artifactBytes }) {
        artifacts.push(artifactBytes);
        return { batchId, digest };
      },
    },
  });
  const records = (): Exported[] =>
    artifacts.flatMap((bytes) => JSON.parse(JSON.parse(Buffer.from(bytes).toString("utf8")).document).records as Exported[]);
  return {
    exporter,
    artifacts,
    records,
    ids: () => records().map(({ record }) => record.id),
    async drain(tenantId = "acme"): Promise<number> {
      for (let batches = 0; ; batches++) if ((await exporter.exportNext({ tenantId })).recordCount === 0) return batches;
    },
  };
}

const range = (count: number, prefix = "r") => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

describe("policy ledger audit source", () => {
  it("ledger_source_exports_every_user_of_the_tenant", async () => {
    const store = createMemoryPolicyDecisionStore();
    for (const [i, id] of range(250).entries()) await store.append(input(id, { userId: `u${i % 7}` }));
    const out = exporting(store);
    assert.equal(await out.drain(), 3, "a page of 100 records is a batch");
    assert.deepEqual(out.ids(), range(250));
    let previousDigest: string | undefined;
    for (const artifactBytes of out.artifacts) {
      const verified = verifyAuditBatch({
        artifactBytes,
        publicKey,
        expectedTenantId: "acme",
        ...(previousDigest ? { previousDigest } : {}),
      });
      assert.equal(verified.ok, true, verified.errors.join());
      previousDigest = verified.batch?.nextDigest;
    }
  });

  it("ledger_source_never_reads_another_tenant", async () => {
    const store = createMemoryPolicyDecisionStore();
    await store.append(input("a1"));
    await store.append(input("b1", { tenantId: "beta" }));
    await store.append(input("a2"));
    const source = policyDecisionAuditSource(store);
    const page = await source.read({ tenantId: "acme", limit: 10 });
    assert.deepEqual(
      page.items.map((item) => item.record.id),
      ["a1", "a2"],
    );
    assert.deepEqual(await source.read({ tenantId: "gamma", limit: 10 }), { items: [] });
    // A cursor belongs to its tenant, and a store that leaks a foreign record is refused.
    await assert.rejects(source.read({ tenantId: "beta", cursor: page.nextCursor, limit: 10 }), { code: "ERR_PRISM_POLICY_CURSOR" });
    const leaky: PolicyDecisionStore = { ...store, query: () => store.query({ tenantId: "beta", scope: "tenant" }) };
    await assert.rejects(policyDecisionAuditSource(leaky).read({ tenantId: "acme", limit: 10 }), { code: "ERR_PRISM_POLICY_OWNERSHIP" });
  });

  it("ledger_source_survives_exporter_restart_mid_page", async () => {
    const store = createMemoryPolicyDecisionStore();
    for (const id of range(10)) await store.append(input(id));
    const cursorStore = createMemoryAuditCursorStore();
    const before = exporting(store, cursorStore, { pageSize: 6 });
    assert.equal((await before.exporter.exportNext({ tenantId: "acme", maxRecords: 4 })).recordCount, 4);
    assert.equal((await cursorStore.load("acme"))?.pageOffset, 4);
    await store.append(input("r10"));
    const after = exporting(store, cursorStore, { pageSize: 6 });
    await after.drain();
    assert.deepEqual([...before.ids(), ...after.ids()], range(11));
  });

  it("the last page is not exported again, and later records are", async () => {
    const store = createMemoryPolicyDecisionStore();
    const cursorStore = createMemoryAuditCursorStore();
    for (const id of range(3)) await store.append(input(id, { createdAt: "2026-07-23T10:00:00.000Z" }));
    const out = exporting(store, cursorStore);
    assert.equal(await out.drain(), 1);
    assert.equal(await out.drain(), 0);
    assert.equal(await exporting(store, cursorStore).drain(), 0, "also after a restart");
    // Its createdAt sorts before everything already exported.
    await store.append(input("late", { createdAt: "2026-07-23T09:00:00.000Z" }));
    assert.equal(await out.drain(), 1);
    assert.deepEqual(out.ids(), [...range(3), "late"]);
  });

  it("exported_records_carry_ledger_digest", async () => {
    const store = createMemoryPolicyDecisionStore();
    for (const id of range(3)) await store.append(input(id));
    const out = exporting(store, undefined, { isHeld: async (record) => record.id === "r1" });
    await out.drain();
    const stored = (await store.query({ tenantId: "acme", scope: "tenant", orderBy: "append" })).items;
    assert.deepEqual(
      out.records().map(({ record, legalHold }) => [record.sequence, record.digest, legalHold]),
      stored.map((record) => [record.sequence, record.digest, record.id === "r1" ? true : undefined]),
    );
    assert.equal(verifyPolicyLedger({ records: out.records().map(({ record }) => record), tenantId: "acme" }).ok, true);
  });

  it("a tampered record is never written to WORM", async () => {
    const store = createMemoryPolicyDecisionStore();
    for (const id of range(4)) await store.append(input(id, { reason: `private-${id}` }));
    let altered = false;
    const tampering: PolicyDecisionStore = {
      append: (decision) => store.append(decision),
      async query(query) {
        const page = await store.query(query);
        return { ...page, items: page.items.map((record) => (altered && record.id === "r3" ? { ...record, outcome: "deny" } : record)) };
      },
    };
    const cursorStore = createMemoryAuditCursorStore();
    const out = exporting(tampering, cursorStore, { pageSize: 2 });
    await out.exporter.exportNext({ tenantId: "acme" });
    altered = true;
    await assert.rejects(out.exporter.exportNext({ tenantId: "acme" }), (error: unknown) => {
      assert.ok(error instanceof PolicyError);
      assert.equal(error.code, "ERR_PRISM_POLICY_LEDGER_TAMPERED");
      assert.match(error.message, /sequence 4 \(digest\)/);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.equal(out.artifacts.length, 1);
    altered = false;
    await out.drain();
    assert.deepEqual(out.ids(), range(4));
  });

  it("unchained records are exported before the first link, across pages, and from a store that never chains", async () => {
    const legacy = range(5, "l").map((id) => preparePolicyDecision(input(id)));
    const store = createMemoryPolicyDecisionStore({ initial: legacy });
    for (const id of range(3)) await store.append(input(id));
    const out = exporting(store, undefined, { pageSize: 2 });
    await out.drain();
    assert.deepEqual(out.ids(), [...range(5, "l"), ...range(3)]);

    const host: PolicyDecisionStore = {
      append: () => Promise.reject(new Error("unused")),
      async query({ cursor }) {
        const start = cursor ? legacy.findIndex((record) => record.id === cursor) + 1 : 0;
        return { items: legacy.slice(start, start + 2).map((record) => ({ ...record, reason: undefined })), nextCursor: "ignored" };
      },
    };
    const unchained = exporting(host, undefined, { pageSize: 2 });
    await unchained.drain();
    assert.deepEqual(unchained.ids(), range(5, "l"));
  });

  it("a truncated ledger or a made-up cursor fails instead of starting over", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prism-ledger-source-"));
    try {
      const path = join(dir, "decisions.jsonl");
      const store = createFilePolicyDecisionStore({ path });
      for (const id of range(3)) await store.append(input(id));
      const { nextCursor } = await policyDecisionAuditSource(store).read({ tenantId: "acme", limit: 1 });
      const lines = (await readFile(path, "utf8")).split("\n");
      // Another path, as a restarted process would open it: this one still knows the tail and refuses the cut file.
      const cut = join(dir, "cut.jsonl");
      await writeFile(cut, `${lines.slice(0, 2).join("\n")}\n`);
      const reopened = policyDecisionAuditSource(createFilePolicyDecisionStore({ path: cut }));
      await assert.rejects(reopened.read({ tenantId: "acme", cursor: nextCursor, limit: 1 }), { code: "ERR_PRISM_POLICY_CURSOR" });
      for (const cursor of ["r0", "[]", '["r0",-1,"x"]', `["",1,"${"0".repeat(64)}"]`]) {
        await assert.rejects(reopened.read({ tenantId: "acme", cursor, limit: 1 }), { code: "ERR_PRISM_POLICY_CURSOR" });
      }
      assert.throws(() => policyDecisionAuditSource(store, { pageSize: 0 }), { code: "ERR_PRISM_POLICY_LIMITS" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
