import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, copySessions, createAgent, createSessionEntry } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import { createJsonlSessionStore, readJsonlSessionEntries } from "@arnilo/prism-extensions/store-jsonl";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";

/**
 * Copy a JSONL session directory into SQLite (roadmap Phase 6 / plan 269 Task 6):
 *
 * - a mock agent writes one session to JSONL;
 * - the directory also holds a `.jsonl.torn` sidecar, `.idempotency.json`, and one session file
 *   with a corrupt middle line — the migrator skips the sidecars and reports the corrupt session
 *   in `failed` without stopping the valid copy;
 * - `copySessions` copies the valid session to SQLite, then a new mock agent reopens it and runs
 *   another turn.
 *
 * Imports only `@arnilo/prism`, `@arnilo/prism/testing`, and the JSONL/SQLite store packages;
 * no credential, no network. Run: bun examples/migrate-sessions.ts
 */

const MODEL = { provider: "mock", model: "demo" } as const;

export async function demo(): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), "prism-migrate-sessions-"));
  const jsonlDir = join(dir, "jsonl");
  const dbPath = join(dir, "sessions.db");
  const source = createJsonlSessionStore({ dir: jsonlDir });
  const target = createSqlitePersistence({ filename: dbPath });
  let sourceAgent: Agent | undefined;
  let targetAgent: Agent | undefined;
  try {
    sourceAgent = await createAgent({
      id: "migrate-sessions-source",
      model: MODEL,
      slots: { store: source },
      packages: [mockProvider([[providerTextDelta("source answer"), providerDone()]])],
    });
    const sourceSession = await sourceAgent.session();
    const sourceRun = await sourceSession.run("hello from jsonl");
    assert.equal(sourceRun.status, "completed");
    await sourceAgent.dispose();
    sourceAgent = undefined;

    // Sidecar files and corrupt lines are not sessions; copySessions skips the sidecars and
    // reports the corrupt session while the valid session copies.
    writeFileSync(join(jsonlDir, `${sourceSession.id}.jsonl.torn`), '{"id":"torn"');
    writeFileSync(join(jsonlDir, ".idempotency.json"), "{}");
    const corruptFirst = createSessionEntry({
      id: "corrupt-1",
      sessionId: "corrupt",
      timestamp: "2026-01-01T00:00:00.000Z",
      kind: "label",
      label: "first",
    });
    const corruptLast = createSessionEntry({
      id: "corrupt-2",
      parentId: "corrupt-1",
      sessionId: "corrupt",
      timestamp: "2026-01-01T00:00:01.000Z",
      kind: "label",
      label: "last",
    });
    writeFileSync(join(jsonlDir, "corrupt.jsonl"), `${JSON.stringify(corruptFirst)}\nnot-json\n${JSON.stringify(corruptLast)}\n`);

    // Read every `.jsonl` file (skipping `.jsonl.torn` and `.idempotency.json` sidecars) and
    // report per-line parse errors instead of silently dropping malformed lines.
    const validIds: string[] = [];
    const parseFailures: { id: string; error: Error }[] = [];
    for (const name of readdirSync(jsonlDir).sort()) {
      if (!name.endsWith(".jsonl")) continue;
      const id = name.slice(0, -".jsonl".length);
      const parsed = await readJsonlSessionEntries(join(jsonlDir, name));
      if (parsed.errors.length > 0) {
        const first = parsed.errors[0];
        parseFailures.push({
          id,
          error: new Error(`Invalid JSONL at line ${first?.line ?? 0}: ${first?.message ?? "parse error"}`),
        });
      } else {
        validIds.push(id);
      }
    }

    const progress: string[] = [];
    const report = await copySessions({
      from: source,
      to: target,
      ids: validIds,
      onExisting: "skip",
      onProgress: (item) => progress.push(`${item.id}:${item.status}`),
    });
    const failed = [...parseFailures.map(({ id, error }) => ({ id, error })), ...report.failed];
    assert.equal(report.copied, 1);
    assert.equal(report.skipped, 0);
    assert.deepEqual(
      failed.map((item) => item.id),
      ["corrupt"],
    );

    targetAgent = await createAgent({
      id: "migrate-sessions-target",
      model: MODEL,
      slots: { store: target },
      packages: [mockProvider([[providerTextDelta("migrated turn"), providerDone()]])],
    });
    const migrated = await targetAgent.session({ id: sourceSession.id });
    const turn = await migrated.run("continue after migration");
    assert.equal(turn.status, "completed");
    const messages = await migrated.messages();
    await targetAgent.dispose();
    targetAgent = undefined;

    return {
      sourceSessionId: sourceSession.id,
      copied: report.copied,
      skipped: report.skipped,
      failed: failed.map(({ id, error }) => ({
        id,
        message: error instanceof Error ? error.message : String(error),
      })),
      progress: progress.sort(),
      turn: { status: turn.status, text: turn.text, messages: messages.length },
    };
  } finally {
    if (targetAgent) await targetAgent.dispose();
    if (sourceAgent) await sourceAgent.dispose();
    target.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await demo()));
