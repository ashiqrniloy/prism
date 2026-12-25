import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, definePackage } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { createMemoryHostKms } from "@arnilo/prism-extensions/keyring";
import { createSqlitePersistence, sqliteStore } from "@arnilo/prism-extensions/store-sqlite";

// Encryption at rest: one data key per tenant, wrapped by the host's key service (`HostKms`).
// An agent writes a session, the database file does not hold its text, the key is rotated, and destroying
// the tenant's keys makes the content unreadable. Network-free: the key service is in memory, for demos only.

const TENANT = { tenantId: "acme" };
const PROMPT = "the merger closes on friday";

async function demo(): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), "prism-encrypted-store-"));
  const path = join(dir, "sessions.db");
  const kms = createMemoryHostKms();
  // In production this package wraps your cloud KMS or HSM client. It must come before the store.
  const kmsPackage = definePackage({
    name: "host-kms",
    version: "1.0.0",
    requires: { api: 3 },
    setup: (prism) => prism.services.provide("persistence.kms", kms),
  });
  try {
    const agent = await createAgent({
      model: { provider: "mock", model: "demo" },
      packages: [mockProvider(), kmsPackage, sqliteStore({ path, encryption: { enabled: true } })],
    });
    const session = await agent.session({ id: "deal", create: true, ownership: TENANT });
    await session.run(PROMPT);
    await session.close();
    await agent.dispose();

    const files = readdirSync(dir).map((name) => readFileSync(join(dir, name)));
    const textOnDisk = files.some((bytes) => bytes.includes(PROMPT));

    // Key maintenance is host code, on a store of its own over the same database.
    const store = createSqlitePersistence({ filename: path, encryption: { kms } });
    const keys = store.dataKeys;
    if (!keys) throw new Error("this store has no data keys");
    const readable = async () => JSON.stringify(await store.list("deal")).includes(PROMPT);
    const readableWithKey = await readable();

    const rotation = await keys.rotateTenantKey(TENANT);
    let rewritten = 0;
    let cursor: string | undefined;
    do {
      const batch = await keys.reencrypt({ ...TENANT, cursor });
      rewritten += batch.rewritten;
      cursor = batch.nextCursor;
    } while (cursor);
    const readableAfterRotation = await readable();

    const { destroyed } = await keys.destroyTenantKeys(TENANT);
    const afterDestruction = await store.list("deal").then(
      () => "readable",
      (error: { code?: string }) => error.code,
    );
    store.close();

    assert.equal(textOnDisk, false);
    assert.ok(readableWithKey && readableAfterRotation);
    assert.ok(rotation.retiredKeyId && rewritten > 0);
    assert.equal(afterDestruction, "ERR_PRISM_PERSISTENCE_KEY_DESTROYED");
    return { textOnDisk, readableWithKey, readableAfterRotation, rewrittenRows: rewritten, destroyedKeys: destroyed, afterDestruction };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await demo()));
