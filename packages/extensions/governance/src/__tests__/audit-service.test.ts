import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, definePackage, type ModelProvider, type PackageInstance } from "@arnilo/prism";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { sqliteStore } from "@arnilo/prism-extensions/store-sqlite";
import governance, {
  type AppendPolicyDecisionInput,
  createAudit,
  createMemoryAuditCursorStore,
  createMemoryPolicyDecisionStore,
  type GovernanceAuditConfig,
  type GovernanceAuditService,
} from "../index.js";

const decision = (id: string, userId = "u1"): AppendPolicyDecisionInput => ({
  id,
  policyId: "p",
  policyVersion: "1",
  outcome: "allow",
  identity: {
    tenantId: "acme",
    userId,
    principal: { kind: "user", id: userId },
    scopes: ["s"],
    issuedAt: "2026-07-23T00:00:00.000Z",
    verified: true,
  },
  target: { kind: "tool", id: "read_file" },
});

/** An agent that calls `read_file` once, and its audit service. */
async function audited(audit: GovernanceAuditConfig, before: readonly PackageInstance[] = []) {
  let turn = 0;
  const executed: string[] = [];
  const provider: ModelProvider = {
    id: "mock",
    async *generate() {
      turn += 1;
      if (turn % 2 === 1) yield providerToolCall(toolCallContent("c1", "read_file", {}));
      else yield providerTextDelta("done");
      yield providerDone();
    },
  };
  let service: GovernanceAuditService | undefined;
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    packages: [
      ...before,
      governance({ default: "allow", audit }),
      definePackage({
        name: "@test/audit-service",
        version: "0.0.0",
        requires: { api: 3 },
        setup(prism) {
          prism.providers.register(provider);
          service = prism.services.require<GovernanceAuditService>("governance.audit");
        },
      }),
    ],
    tools: {
      add: [
        {
          name: "read_file",
          parameters: { type: "object" },
          execute: (_args, ctx) => {
            executed.push("read_file");
            return { toolCallId: ctx.toolCallId, name: "read_file", value: "ok" };
          },
        },
      ],
    },
  });
  assert.ok(service);
  return { agent, executed, service };
}

describe("governance.audit service", () => {
  it("exporter_reads_the_whole_tenant_with_the_configured_page_size", async () => {
    const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const { agent, service } = await audited({ store: "memory", export: { pageSize: 250 } });
    for (let i = 0; i < 300; i++) await service.store.append(decision(`r${i}`, `u${i % 3}`));
    const exported: { id: string; digest: string }[] = [];
    const exporter = service.exporter({
      cursorStore: createMemoryAuditCursorStore(),
      signer: { sign: (bytes) => createSign("sha256").update(bytes).sign(keys.privateKey) },
      wormSink: {
        async write({ batchId, digest, artifactBytes }) {
          const { records } = JSON.parse(JSON.parse(Buffer.from(artifactBytes).toString("utf8")).document);
          for (const { record } of records) exported.push(record);
          return { batchId, digest };
        },
      },
    });
    const counts: number[] = [];
    for (let i = 0; i < 3; i++) counts.push((await exporter.exportNext({ tenantId: "acme" })).recordCount);
    assert.deepEqual(counts, [250, 50, 0]);
    assert.equal(new Set(exported.map((record) => record.id)).size, 300);
    assert.ok(exported.every((record) => /^[0-9a-f]{64}$/.test(record.digest)));
    // The same page size used to fail in export(): the store capped a page at 100.
    const pages: number[] = [];
    for await (const page of service.export({ tenantId: "acme", scope: "tenant" })) pages.push(page.items.length);
    assert.deepEqual(pages, [250, 50]);
    await agent.dispose();
  });

  it("an_edited_file_ledger_denies_the_next_call", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prism-audit-service-"));
    try {
      const path = join(dir, "audit.jsonl");
      const seeded = createAudit({ store: "file", path });
      await seeded.store.append(decision("r1"));
      await seeded.store.append(decision("r2"));
      await writeFile(path, (await readFile(path, "utf8")).replace('"outcome":"allow"', '"outcome":"deny"'));
      const { agent, executed } = await audited({ store: "file", path });
      const result = await (await agent.session()).run("read");
      assert.deepEqual(executed, []);
      assert.match(JSON.stringify(result.messages), /policy evaluation failed/);
      await agent.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("governance_audit_service_store_uses_the_ledger_service", async () => {
    const { agent, executed, service } = await audited({ store: "service", export: { pageSize: 500 } }, [
      sqliteStore({ path: ":memory:", ledger: true }),
    ]);
    try {
      await (await agent.session({ ownership: { tenantId: "acme", userId: "u1" } })).run("read");
      assert.deepEqual(executed, ["read_file"]);
      const { items } = await service.store.query({ tenantId: "acme", scope: "tenant", orderBy: "append" });
      assert.deepEqual(
        items.map((record) => [record.sequence, record.target.id, record.outcome]),
        [[1, "read_file", "allow"]],
      );
      // The ledger serves 100 records a page, so a larger configured page is read in pages of 100.
      for (let i = 0; i < 150; i++) await service.store.append(decision(`r${i}`));
      const pages: number[] = [];
      for await (const page of service.export({ tenantId: "acme", scope: "tenant" })) pages.push(page.items.length);
      assert.deepEqual(pages, [100, 51]);
    } finally {
      await agent.dispose();
    }
  });

  it("audit_service_names_the_ledger_service_to_use", async () => {
    const store = createMemoryPolicyDecisionStore();
    const provider = definePackage({
      name: "@test/own-ledger",
      version: "0.0.0",
      requires: { api: 3 },
      setup: (prism) => prism.services.provide("acme.ledger", store),
    })({});
    const { agent, service } = await audited({ store: "service", service: "acme.ledger" }, [provider]);
    assert.equal(service.store, store);
    await agent.dispose();
  });

  it("missing_ledger_service_fails_create_agent", async () => {
    const missing = { code: "missing_service", message: /governance\.ledger/ };
    await assert.rejects(audited({ store: "service" }), missing);
    // A store that does not offer its ledger is no ledger, also when the append is not required.
    await assert.rejects(audited({ store: "service", required: false }, [sqliteStore({ path: ":memory:" })]), missing);
    assert.throws(() => createAudit({ store: "service" }), /requires a ledger/);
  });

  it("the entry exports what a store package needs to chain", async () => {
    const entry = await import("@arnilo/prism-extensions/governance");
    for (const name of [
      "chainRecord",
      "verifyPolicyLedger",
      "preparePolicyDecision",
      "canonicalJson",
      "resolvePolicyLimits",
      "requireOwnership",
      "PolicyError",
    ]) {
      assert.equal(typeof entry[name as keyof typeof entry], "function", name);
    }
  });
});
