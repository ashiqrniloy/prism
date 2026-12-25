import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentIdentity } from "../../identity/index.js";
import {
  type AppendPolicyDecisionInput,
  canonicalJson,
  chainRecord,
  createFilePolicyDecisionStore,
  createMemoryPolicyDecisionStore,
  type PolicyDecisionRecord,
  type PolicyDecisionStore,
  PolicyError,
  type PolicyLedgerWarning,
  preparePolicyDecision,
  verifyPolicyLedger,
} from "../index.js";

const ZEROS = "0".repeat(64);

function input(id: string, tenantId = "acme", over: Partial<AppendPolicyDecisionInput> = {}): AppendPolicyDecisionInput {
  const identity: AgentIdentity = {
    tenantId,
    userId: "u1",
    principal: { kind: "user", id: "u1" },
    scopes: ["s"],
    issuedAt: "2026-07-23T00:00:00.000Z",
    verified: true,
  };
  return { id, policyId: "p", policyVersion: "1", outcome: "allow", identity, target: { kind: "tool", id: "t" }, ...over };
}

async function withDir(work: (path: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "prism-chain-"));
  try {
    await work(join(dir, "decisions.jsonl"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seed(path: string, ids: readonly string[], tenantId = "acme"): Promise<void> {
  const store = createFilePolicyDecisionStore({ path });
  for (const id of ids) await store.append(input(id, tenantId, { reason: `private-${id}` }));
}

const readLines = async (path: string) => (await readFile(path, "utf8")).split("\n").filter(Boolean);
const writeLines = (path: string, lines: readonly string[]) => writeFile(path, `${lines.join("\n")}\n`, { mode: 0o600 });
const open = (path: string, warnings?: PolicyLedgerWarning[]) =>
  createFilePolicyDecisionStore({ path, ...(warnings ? { onWarning: (warning) => warnings.push(warning) } : {}) });
const tenantChain = async (store: PolicyDecisionStore, tenantId = "acme") =>
  (await store.query({ tenantId, scope: "tenant", orderBy: "append" })).items;

/** A tamper error that names the sequence and the rule, and carries no record content. */
function tampered(sequence: number, rule: string, line?: number) {
  return (error: unknown) => {
    assert.ok(error instanceof PolicyError);
    assert.equal(error.code, "ERR_PRISM_POLICY_LEDGER_TAMPERED");
    assert.match(error.message, new RegExp(`sequence ${sequence} \\(${rule}\\)`));
    if (line !== undefined) assert.match(error.message, new RegExp(`line ${line}\\b`));
    assert.doesNotMatch(error.message, /private-/);
    return true;
  };
}

/** Records as an older Prism wrote them: no chain fields. */
function legacy(id: string, tenantId = "acme"): PolicyDecisionRecord {
  return preparePolicyDecision(input(id, tenantId, { createdAt: "2026-07-23T00:00:00.000Z" }));
}

describe("governance ledger chain", () => {
  it("edited_line_is_detected_at_open", async () => {
    await withDir(async (path) => {
      await seed(path, ["a1", "a2", "a3"]);
      const lines = await readLines(path);
      lines[1] = (lines[1] as string).replace('"outcome":"allow"', '"outcome":"deny"');
      await writeLines(path, lines);
      await assert.rejects(open(path).query({ tenantId: "acme", scope: "tenant" }), tampered(2, "digest", 2));
      await assert.rejects(open(path).append(input("a4")), tampered(2, "digest", 2));
      assert.equal((await readLines(path)).length, 3, "nothing is written to a ledger that failed its check");
      // A same-size edit is found too, and recomputing the edited record's own digest only moves the break.
      const record = JSON.parse(lines[1]) as PolicyDecisionRecord;
      const { digest: _digest, ...body } = record;
      lines[1] = JSON.stringify({ ...body, digest: createHash("sha256").update(canonicalJson(body)).digest("hex") });
      await writeLines(path, lines);
      await assert.rejects(open(path).query({ tenantId: "acme", scope: "tenant" }), tampered(3, "previous", 3));
    });
  });

  it("deleted_and_swapped_lines_are_detected", async () => {
    await withDir(async (path) => {
      await seed(path, ["a1", "a2", "a3", "a4"]);
      const [a1, a2, a3, a4] = (await readLines(path)) as [string, string, string, string];
      const query = { tenantId: "acme", scope: "tenant" } as const;
      await writeLines(path, [a1, a3, a4]);
      await assert.rejects(open(path).query(query), tampered(2, "gap", 2));
      await writeLines(path, [a2, a3, a4]);
      await assert.rejects(open(path).query(query), tampered(1, "gap", 1));
      await writeLines(path, [a1, a3, a2, a4]);
      await assert.rejects(open(path).query(query), tampered(2, "order", 2));
      // Stripping one record's chain fields does not hide it in the unchained prefix.
      const { sequence: _s, previousDigest: _p, digest: _d, ...stripped } = JSON.parse(a2) as PolicyDecisionRecord;
      await writeLines(path, [a1, JSON.stringify(stripped), a3, a4]);
      await assert.rejects(open(path).query(query), tampered(2, "order", 2));
      await writeLines(path, [a1, a2, a3, a4]);
      assert.equal((await open(path).query(query)).total, 4);
    });
  });

  it("chain_is_per_tenant", async () => {
    await withDir(async (path) => {
      const store = open(path);
      for (const [id, tenant] of [
        ["a1", "acme"],
        ["b1", "beta"],
        ["a2", "acme"],
        ["b2", "beta"],
      ] as const) {
        await store.append(input(id, tenant));
      }
      const records = (await readLines(path)).map((line) => JSON.parse(line) as PolicyDecisionRecord);
      for (const tenantId of ["acme", "beta"]) {
        const result = verifyPolicyLedger({ records, tenantId });
        assert.deepEqual([result.ok, result.checked, result.tail.sequence], [true, 2, 2], "records of other tenants are skipped");
        assert.equal(verifyPolicyLedger({ records: await tenantChain(store, tenantId), tenantId }).ok, true);
      }
      // One tenant's lines can move between the other's without breaking either chain.
      const lines = await readLines(path);
      await writeLines(path, [lines[1], lines[0], lines[3], lines[2]] as string[]);
      assert.equal((await tenantChain(open(path))).length, 2);
    });
  });

  it("legacy_unchained_prefix_is_covered_by_the_first_link", async () => {
    await withDir(async (path) => {
      const prefix = [legacy("l1"), legacy("x1", "beta"), legacy("l2")];
      await writeLines(
        path,
        prefix.map((record) => JSON.stringify(record)),
      );
      const warnings: PolicyLedgerWarning[] = [];
      const store = open(path, warnings);
      const only = verifyPolicyLedger({ records: await tenantChain(store), tenantId: "acme" });
      assert.deepEqual(
        [only.ok, only.checked, only.unchained, only.tail.sequence],
        [true, 2, 2, 0],
        "only legacy records is a valid ledger",
      );
      const first = await store.append(input("a1"));
      let fold = ZEROS;
      for (const record of [prefix[0], prefix[2]]) {
        fold = createHash("sha256")
          .update(`${fold}\n${canonicalJson(record)}`)
          .digest("hex");
      }
      assert.equal(first.sequence, 1);
      assert.equal(first.previousDigest, fold);
      await store.append(input("a2"));
      assert.deepEqual(
        warnings.map((warning) => [warning.code, warning.records]),
        [["ledger_unchained", 3]],
      );

      const records = await tenantChain(open(path));
      const result = verifyPolicyLedger({ records, tenantId: "acme" });
      assert.deepEqual([result.ok, result.checked, result.unchained], [true, 4, 2]);

      // An edited legacy record breaks the first link.
      const lines = await readLines(path);
      await writeLines(path, [(lines[0] as string).replace('"allow"', '"deny"'), ...lines.slice(1)]);
      await assert.rejects(open(path).query({ tenantId: "acme", scope: "tenant" }), tampered(1, "previous", 4));
      // An older Prism that appends to a chained file breaks it.
      await writeLines(path, [...lines, JSON.stringify(legacy("l3"))]);
      await assert.rejects(open(path).query({ tenantId: "acme", scope: "tenant" }), tampered(3, "order", 6));
    });
  });

  it("append_input_cannot_set_chain_fields", async () => {
    const forged = { sequence: 7, previousDigest: "f".repeat(64), digest: "f".repeat(64) };
    await withDir(async (path) => {
      for (const store of [createMemoryPolicyDecisionStore(), open(path)]) {
        const record = await store.append({ ...input("a1"), ...forged } as AppendPolicyDecisionInput);
        assert.deepEqual([record.sequence, record.previousDigest], [1, ZEROS]);
        const { digest, ...body } = record;
        assert.equal(digest, createHash("sha256").update(canonicalJson(body)).digest("hex"));
      }
    });
    const rechained = chainRecord(undefined, { ...legacy("a2"), ...forged });
    assert.equal(rechained.sequence, 1);
  });

  it("two_file_stores_on_one_path_keep_one_chain", async () => {
    await withDir(async (path) => {
      const stores = [open(path), open(path), open(join(path, "..", "decisions.jsonl"))];
      await Promise.all(Array.from({ length: 30 }, (_, i) => (stores[i % 3] as PolicyDecisionStore).append(input(`c${i}`))));
      const records = await tenantChain(stores[0] as PolicyDecisionStore);
      assert.deepEqual([records.length, verifyPolicyLedger({ records, tenantId: "acme" }).ok], [30, true]);
      assert.equal((await tenantChain(open(path))).length, 30);
      await assert.rejects((stores[1] as PolicyDecisionStore).append(input("c0")), /Duplicate/);
    });
  });

  it("a file that changed size is read and checked again before the next append", async () => {
    await withDir(async (path) => {
      const store = open(path);
      await store.append(input("a1"));
      // Another process appended a properly chained record.
      const [first] = await tenantChain(store);
      const foreign = chainRecord(first as never, legacy("a2"));
      await appendFile(path, `${JSON.stringify(foreign)}\n`);
      const third = await store.append(input("a3"));
      assert.deepEqual([third.sequence, third.previousDigest], [3, foreign.digest]);
      // One that forked the chain is refused, and the store stays closed until the file is whole again.
      const good = await readFile(path, "utf8");
      await appendFile(path, `${JSON.stringify(chainRecord(foreign, legacy("a4")))}\n`);
      await assert.rejects(store.append(input("a5")), tampered(4, "order", 4));
      await assert.rejects(store.query({ tenantId: "acme", scope: "tenant" }), tampered(4, "order", 4));
      await writeFile(path, good);
      assert.equal((await store.append(input("a5"))).sequence, 4);
    });
  });

  it("file_cut_back_or_deleted_while_open_is_refused", async () => {
    await withDir(async (path) => {
      const store = open(path);
      for (const id of ["a1", "a2", "a3"]) await store.append(input(id, "acme", { reason: `private-${id}` }));
      const good = await readFile(path, "utf8");
      const refused = (error: unknown) => {
        assert.ok(error instanceof PolicyError);
        assert.equal(error.code, "ERR_PRISM_POLICY_LEDGER_TAMPERED");
        assert.match(error.message, /sequence 3\b/);
        assert.doesNotMatch(error.message, /private-/);
        return true;
      };
      const [first, second] = await readLines(path);
      const cuts = [
        `${first}\n`,
        // Cut inside a record: the rest is evidence, so it is not repaired as a torn tail.
        `${first}\n${second?.slice(0, 20)}`,
        "",
        // Cut back, then continued by someone else to a chain that is valid on its own.
        `${[first, second, JSON.stringify(chainRecord(JSON.parse(second as string), legacy("b3"))), ""].join("\n")}`,
      ];
      for (const cut of cuts) {
        await writeFile(path, cut);
        await assert.rejects(store.append(input("a4")), refused);
        await assert.rejects(store.append(input("a4")), refused, "it stays refused");
        assert.equal(await readFile(path, "utf8"), cut, "nothing is written over the evidence");
      }
      await rm(path);
      await assert.rejects(store.append(input("a4")), refused);
      await writeFile(path, good);
      assert.equal((await store.append(input("a4"))).sequence, 4);
    });
  });

  it("an unchained ledger cut back while it is open is refused, and one that grew is not", async () => {
    await withDir(async (path) => {
      const lines = ["l1", "l2"].map((id) => JSON.stringify(legacy(id)));
      await writeLines(path, lines);
      const store = open(path);
      assert.equal((await tenantChain(store)).length, 2);
      await writeLines(path, lines.slice(0, 1));
      await assert.rejects(store.append(input("a1")), { code: "ERR_PRISM_POLICY_LEDGER_TAMPERED" });
      await writeLines(path, [...lines, JSON.stringify(legacy("l3"))]);
      assert.equal((await store.append(input("a1"))).sequence, 1);
      assert.equal((await tenantChain(open(path))).length, 4);
    });
  });

  it.skipIf(process.platform === "win32")("stores_on_a_symlink_and_its_file_keep_one_chain", async () => {
    await withDir(async (path) => {
      const dir = dirname(path);
      const link = join(dir, "link.jsonl");
      await symlink("decisions.jsonl", link);
      await symlink(dir, join(dir, "same"));
      // The file does not exist yet, so the link points at nothing.
      const stores = [open(link), open(path), open(join(dir, "same", "decisions.jsonl"))];
      await Promise.all(stores.map((store, i) => store.append(input(`s${i}`))));
      const records = await tenantChain(open(path));
      assert.deepEqual([records.length, verifyPolicyLedger({ records, tenantId: "acme" }).ok], [3, true]);
      assert.equal((await open(link).append(input("s3"))).sequence, 4);
    });
  });

  it("a line that is not a record names its line", async () => {
    for (const line of ["null", "7", "[]", '"text"', "{}", '{"id":7}', '{"id":"x"}']) {
      await withDir(async (path) => {
        await writeLines(path, [JSON.stringify(legacy("l1")), line]);
        for (const work of [open(path).append(input("a1")), tenantChain(open(path))]) {
          await assert.rejects(work, (error: unknown) => {
            assert.equal((error as PolicyError).code, "ERR_PRISM_POLICY_LEDGER_CORRUPT");
            assert.match((error as Error).message, /line 2\b/);
            return true;
          });
        }
      });
    }
  });

  it("chain_verifies_when_createdAt_goes_backwards", async () => {
    await withDir(async (path) => {
      for (const store of [createMemoryPolicyDecisionStore(), open(path)]) {
        for (const second of [9, 2, 5]) {
          await store.append(input(`t${second}`, "acme", { createdAt: `2026-07-23T00:00:0${second}.000Z` }));
        }
        const byTime = (await store.query({ tenantId: "acme", scope: "tenant" })).items;
        assert.equal(
          verifyPolicyLedger({ records: byTime, tenantId: "acme" }).firstBreak?.rule,
          "order",
          "createdAt order is not chain order",
        );
        assert.equal(verifyPolicyLedger({ records: await tenantChain(store), tenantId: "acme" }).ok, true);
      }
      assert.equal((await tenantChain(open(path))).length, 3);
    });
  });

  it("verifies page by page from the previous tail, and a stored tail shows a truncation", async () => {
    const store = createMemoryPolicyDecisionStore({ initial: [legacy("l1"), legacy("l2"), legacy("l3")] });
    for (let i = 0; i < 4; i++) await store.append(input(`a${i}`));
    const records = await tenantChain(store);
    let from: { sequence: number; digest: string } | undefined;
    for (let i = 0; i < records.length; i += 2) {
      const page = verifyPolicyLedger({ records: records.slice(i, i + 2), tenantId: "acme", ...(from ? { from } : {}) });
      assert.equal(page.ok, true);
      from = page.tail;
    }
    const whole = verifyPolicyLedger({ records, tenantId: "acme" });
    assert.deepEqual(from, whole.tail);
    const cut = verifyPolicyLedger({ records: records.slice(0, -1), tenantId: "acme" });
    assert.equal(cut.ok, true, "the chain alone cannot show a missing end");
    assert.notDeepEqual(cut.tail, whole.tail);
    assert.throws(
      () => verifyPolicyLedger({ records, tenantId: "acme", from: { sequence: -1, digest: "x" } }),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_VALIDATION",
    );
  });

  it("memory initial records go through the same check, and undefined members are ignored", async () => {
    const source = createMemoryPolicyDecisionStore();
    await source.append(input("a1"));
    await source.append(input("a2"));
    const records = await tenantChain(source);
    const copy = createMemoryPolicyDecisionStore({ initial: records.map((record) => ({ ...record, reason: undefined })) });
    assert.equal((await copy.append(input("a3"))).sequence, 3);
    assert.throws(() => createMemoryPolicyDecisionStore({ initial: [...records].reverse() }), tampered(1, "order"));
  });

  it("a failed write leaves the tail where it was", async () => {
    await withDir(async (path) => {
      const store = open(path);
      await store.append(input("a1"));
      await store.append(input("a2"));
      const good = await readFile(path, "utf8");
      await rm(path);
      await mkdir(path);
      await assert.rejects(store.append(input("a3")));
      await rm(path, { recursive: true });
      await writeFile(path, good);
      const next = await store.append(input("a3"));
      assert.equal(next.sequence, 3);
      assert.equal((await tenantChain(open(path))).length, 3);
    });
  });
});
