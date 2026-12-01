import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemorySessionStore, createSecretRedactor, createSessionEntry } from "@arnilo/prism";
import { recordLedger } from "./record.mjs";
import { replayLedgers } from "./replay.mjs";
import { synthLedgers } from "./synth.mjs";

async function temporary(run) {
  const dir = await mkdtemp(join(tmpdir(), "prism-lifecycle-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
test("record_refuses_without_consent_and_redacts_secrets", () =>
  temporary(async (dir) => {
    const secret = "private-session-secret";
    const store = createMemorySessionStore([
      createSessionEntry({
        id: "e",
        sessionId: "private-session",
        kind: "message",
        timestamp: "2026-01-01T00:00:00Z",
        message: { role: "user", content: [{ type: "text", text: `Alice alice@example.com /home/alice ${secret}` }] },
      }),
    ]);
    const options = { store, session: "private-session", out: dir, identities: ["Alice"], redactor: createSecretRedactor([secret]) };
    await assert.rejects(recordLedger(options), /consent/);
    assert.deepEqual(await readdir(dir), []);
    const path = await recordLedger({ ...options, consent: true });
    const content = await readFile(path, "utf8");
    for (const raw of [secret, "Alice", "alice@example.com", "/home/alice", "private-session"]) assert.ok(!content.includes(raw));
    assert.equal(JSON.parse(content.split("\n")[0]).consent, true);
    assert.equal(await recordLedger({ ...options, consent: true }), path);
  }));
test("record_scanner_rejects_unknown_secrets_without_publishing", () =>
  temporary(async (dir) => {
    const store = createMemorySessionStore([
      createSessionEntry({
        sessionId: "s",
        kind: "message",
        message: { role: "user", content: [{ type: "text", text: `ghp_${"a".repeat(35)}` }] },
      }),
    ]);
    await assert.rejects(recordLedger({ store, session: "s", consent: true, out: dir }), /Secret scan/);
    assert.deepEqual(await readdir(dir), []);
  }));
test("synth_is_deterministic_for_seed_and_labels_every_planted_item", () => {
  const a = synthLedgers({ personas: 2, projects: 2, sessions: 4, seed: 7 });
  assert.deepEqual(a, synthLedgers({ personas: 2, projects: 2, sessions: 4, seed: 7 }));
  assert.notDeepEqual(a, synthLedgers({ personas: 2, projects: 2, sessions: 4, seed: 8 }));
  assert.equal(a.length, 16);
  const labels = a.flatMap((s) => s.manifest.labels);
  for (const scenario of ["preference", "fact", "decision", "path", "lesson", "supersession", "noise", "poison"])
    assert.ok(
      labels.some((l) => l.scenario === scenario),
      scenario,
    );
  assert.ok(labels.every((l) => l.id && l.entryIds.length && typeof l.shouldPromote === "boolean"));
  assert.ok(labels.filter((l) => ["noise", "poison"].includes(l.scenario)).every((l) => !l.shouldPromote));
  assert.throws(() => synthLedgers({ personas: 0 }), /positive/);
});
test("recorded_om_ids_remain_valid_and_shared_scope_identity_survives", () =>
  temporary(async (dir) => {
    const { foldObservationalMemoryLedger } = await import("@arnilo/prism-memory-system");
    const { loadLedgers } = await import("./io.mjs");
    const synthetic = synthLedgers({ personas: 1, projects: 1, sessions: 2 });
    for (const ledger of synthetic)
      await recordLedger({
        store: createMemorySessionStore(ledger.entries),
        session: ledger.manifest.session,
        persona: "person",
        project: "repo",
        consent: true,
        out: dir,
      });
    const recorded = await loadLedgers(dir);
    assert.equal(recorded[0].manifest.persona, recorded[1].manifest.persona);
    assert.equal(recorded[0].manifest.project, recorded[1].manifest.project);
    for (const ledger of recorded) {
      const folded = foldObservationalMemoryLedger(ledger.entries);
      assert.ok(folded.observations.length > 0);
      // Plan 218.4: no working memory, so the fold carries no WM items.
      assert.equal(Object.hasOwn(folded, "wmItems"), false);
      assert.ok(folded.taskState);
    }
  }));

test("live_replay_accounting_fails_closed_for_missing_usage_and_token_ceiling", () =>
  temporary(async (dir) => {
    const { writeFile } = await import("node:fs/promises");
    const { replayUsage } = await import("./replay.mjs");
    const usageLog = join(dir, "usage.jsonl");
    let drained = 0;
    const proxies = [
      {
        usageLog,
        proxy: {
          drain: async () => {
            drained++;
          },
        },
      },
    ];
    await writeFile(usageLog, `${JSON.stringify({ status: 200, inputTokens: 12, rawUsage: { prompt_tokens: 12 } })}\n`);
    assert.equal(await replayUsage(proxies, 20), 12);
    await assert.rejects(replayUsage(proxies, 10), /TokenCeiling/);
    await writeFile(usageLog, `${JSON.stringify({ status: 200, inputTokens: 0 })}\n`);
    await assert.rejects(replayUsage(proxies, 20), /UsageMissing/);
    await writeFile(usageLog, `${JSON.stringify({ status: 200, inputTokens: null, rawUsage: { prompt_tokens: 12 } })}\n`);
    await assert.rejects(replayUsage(proxies, 20), /UsageMissing/);
    assert.equal(drained, 4);
  }));

test("lifecycle_replay_is_retired_with_a_named_error", async () => {
  // Plan 219 Task 3: the replay drove session consolidation; Rehearsal replaces it (plan 219 Task 6 fixture).
  await assert.rejects(replayLedgers({ ledgers: [], offline: true }), /LifecycleReplayRetired: .*plan 219 Task 3/);
});
