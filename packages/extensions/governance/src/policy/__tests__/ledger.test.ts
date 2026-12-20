import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentIdentity } from "../../identity/index.js";
import { createFilePolicyDecisionStore, type PolicyDecisionRecord, PolicyError, type PolicyLedgerWarning } from "../index.js";
import { createLedgerIndex } from "../ledger-index.js";

function identity(): AgentIdentity {
  return {
    tenantId: "tenant-1",
    userId: "user-1",
    principal: { kind: "agent", id: "agent-1" },
    scopes: ["mail.read"],
    issuedAt: "2026-07-23T00:00:00.000Z",
    verified: true,
  };
}

function input(id: string) {
  return {
    id,
    policyId: "mail",
    policyVersion: "v1",
    outcome: "allow" as const,
    identity: identity(),
    target: { kind: "mailbox", id: "inbox" },
    tenantId: "tenant-1",
    userId: "user-1",
  };
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "prism-ledger-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedLine(path: string, id: string): Promise<string> {
  const writer = createFilePolicyDecisionStore({ path });
  await writer.append(input(id));
  return readFile(path, "utf8");
}

const owner = { tenantId: "tenant-1", userId: "user-1" };

describe("governance file ledger", () => {
  it("file_ledger_torn_tail_is_moved_aside", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "decisions.jsonl");
      const first = await seedLine(path, "f1");
      const fragment = '{"id":"f2","policyId":"secret-fragment"';
      await writeFile(path, first + fragment);
      const warnings: PolicyLedgerWarning[] = [];
      const store = createFilePolicyDecisionStore({ path, onWarning: (w) => warnings.push(w) });
      await store.append(input("f3"));
      const page = await store.query(owner);
      assert.deepEqual(
        page.items.map((r) => r.id),
        ["f1", "f3"],
      );
      const text = await readFile(path, "utf8");
      assert.equal(text.split("\n").filter(Boolean).length, 2);
      assert.doesNotMatch(text, /secret-fragment/);
      assert.equal(await readFile(`${path}.torn`, "utf8"), `${fragment}\n`);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0]?.code, "ledger_torn_tail");
      assert.equal(warnings[0]?.bytes, Buffer.byteLength(fragment));
      assert.doesNotMatch(JSON.stringify(warnings), /secret-fragment/);
      // A fresh store over the repaired file loads cleanly.
      const reopened = createFilePolicyDecisionStore({ path });
      assert.equal((await reopened.query(owner)).total, 2);
    });
  });

  it("file_ledger_corrupt_middle_line_fails_with_line_number", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "decisions.jsonl");
      const first = await seedLine(path, "f1");
      await writeFile(path, `${first}not json\n${first.replace('"f1"', '"f2"')}`);
      const store = createFilePolicyDecisionStore({ path });
      await assert.rejects(
        () => store.append(input("f3")),
        (error: unknown) =>
          error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_LEDGER_CORRUPT" && /line 2\b/.test(error.message),
      );
    });
  });

  it("an unterminated complete last line gets its newline before the next append", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "decisions.jsonl");
      const first = await seedLine(path, "f1");
      await writeFile(path, first.trimEnd());
      const warnings: PolicyLedgerWarning[] = [];
      await createFilePolicyDecisionStore({ path, onWarning: (w) => warnings.push(w) }).append(input("f2"));
      assert.equal(warnings.filter((w) => w.code === "ledger_torn_tail").length, 0);
      const page = await createFilePolicyDecisionStore({ path }).query(owner);
      assert.deepEqual(
        page.items.map((r) => r.id),
        ["f1", "f2"],
      );
    });
  });

  it("concurrent appends in one process run one at a time", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "decisions.jsonl");
      const store = createFilePolicyDecisionStore({ path });
      const ids = Array.from({ length: 25 }, (_, i) => `c${i}`);
      const results = await Promise.allSettled([...ids.map((id) => store.append(input(id))), store.append(input("c0"))]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 25);
      assert.equal(results.filter((r) => r.status === "rejected").length, 1);
      const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
      assert.equal(lines.length, 25);
      for (const line of lines) JSON.parse(line);
    });
  });

  it.skipIf(process.platform === "win32")("file_ledger_is_0600", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "nested", "decisions.jsonl");
      await createFilePolicyDecisionStore({ path }).append(input("f1"));
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.equal((await stat(join(dir, "nested"))).mode & 0o777, 0o700);
      await chmod(path, 0o644);
      const warnings: PolicyLedgerWarning[] = [];
      const store = createFilePolicyDecisionStore({ path, onWarning: (w) => warnings.push(w) });
      await store.append(input("f2"));
      await store.append(input("f3"));
      await store.query(owner);
      assert.deepEqual(
        warnings.map((w) => w.code),
        ["ledger_mode"],
      );
    });
  });
});

describe("governance ledger owner index", () => {
  function referencePage(
    records: readonly PolicyDecisionRecord[],
    ownerKey: { tenantId: string; userId: string },
    order: "asc" | "desc",
    limit: number,
    cursor?: string,
  ) {
    const dir = order === "desc" ? -1 : 1;
    const sorted = records
      .filter((r) => r.tenantId === ownerKey.tenantId && r.userId === ownerKey.userId && r.accountId === undefined)
      .sort((a, b) => dir * (a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)));
    const start = cursor ? sorted.findIndex((r) => r.id === cursor) + 1 : 0;
    const items = sorted.slice(start, start + limit);
    return { ids: items.map((r) => r.id), nextCursor: start + items.length < sorted.length ? items.at(-1)?.id : undefined };
  }

  it("ledger_query_reads_only_the_owner", () => {
    const index = createLedgerIndex();
    const records: PolicyDecisionRecord[] = [];
    const touched = new Set<string>();
    let counting = false;
    // Deterministic shuffle: createdAt out of append order exercises in-place inserts.
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
    for (let i = 0; i < 10_000; i++) {
      const second = next() % 3600;
      const record = Object.freeze({
        id: `r${String(next() % 1_000_000).padStart(6, "0")}-${i}`,
        policyId: "p",
        policyVersion: "v1",
        outcome: i % 3 === 0 ? "deny" : "allow",
        actor: { tenantId: "t", principalId: "a", principalKind: "agent" },
        target: { kind: "k", id: "x" },
        evidenceRefs: [],
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
        tenantId: "t",
        userId: `u${i % 100}`,
      }) as unknown as PolicyDecisionRecord;
      records.push(record);
      index.add(
        new Proxy(record, {
          get(target, key, receiver) {
            if (counting) touched.add(target.id);
            return Reflect.get(target, key, receiver);
          },
        }),
      );
    }
    const query = { tenantId: "t", userId: "u42" };
    counting = true;
    const page = index.query({ ...query, outcome: "deny", limit: 10 }, 500);
    counting = false;
    assert.ok(page.total > 0);
    const ownerIds = new Set(records.filter((r) => r.userId === "u42").map((r) => r.id));
    assert.equal(ownerIds.size, 100);
    for (const id of touched) assert.ok(ownerIds.has(id), `touched another owner's record ${id}`);

    // Ordering and cursors equal the whole-ledger sort, in both directions.
    for (const order of ["asc", "desc"] as const) {
      let cursor: string | undefined;
      let pages = 0;
      do {
        const got = index.query({ ...query, order, limit: 7, cursor }, 500);
        const want = referencePage(records, query, order, 7, cursor);
        assert.deepEqual(
          got.items.map((r) => r.id),
          want.ids,
        );
        assert.equal(got.nextCursor, want.nextCursor);
        assert.equal(got.total, 100);
        cursor = got.nextCursor;
        pages++;
      } while (cursor);
      assert.equal(pages, 15);
    }
    assert.throws(
      () => index.query({ ...query, cursor: records.find((r) => r.userId === "u1")?.id }, 500),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_CURSOR",
    );
    const tenantPage = index.query({ tenantId: "t", scope: "tenant", limit: 500 }, 500);
    assert.equal(tenantPage.total, 10_000);
  });
});
