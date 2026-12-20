/**
 * Plan 260.2 Task 4, Clay's "Once only": a linked session observed over several passes, then by a new agent on the
 * same JSONL store (a restart), has each linked entry cited by exactly one `memory.session.sources.recorded` batch and
 * by no `memory.session.observations.recorded` record. The watermark is the ledger's, so it survives the restart.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@arnilo/prism";
import { createJsonlSessionStore } from "@arnilo/prism-extensions/store-jsonl";
import { OBSERVATIONS_RECORDED, SOURCES_RECORDED } from "../../index.js";
import { isEligibleObservationSourceEntry } from "../coverage-helpers.js";
import { harness, LABEL, must } from "./linked-harness.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const cited = (record: JsonValue): readonly string[] =>
  ((record as { observations?: { sourceEntryIds?: string[] }[] }).observations ?? []).flatMap((item) => item.sourceEntryIds ?? []);

describe("linked sessions across passes and a restart (plan 260.2 Task 4)", () => {
  it("linked_entries_observed_once_across_flushes_and_restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prism-linked-"));
    dirs.push(dir);
    const first = await harness({ store: createJsonlSessionStore({ dir }) });
    try {
      await first.roleRun("role-1", "fail it");
      await first.link({ sessionId: "role-1", label: LABEL });
      await first.observe();
      // Nothing new: the second pass reads past the watermark and records nothing for the source.
      const batchesAfterFirst = (await first.records()).filter((record) => (record as { type?: string }).type === SOURCES_RECORDED).length;
      await first.observe();
      expect((await first.records()).filter((record) => (record as { type?: string }).type === SOURCES_RECORDED).length).toBe(
        batchesAfterFirst,
      );
      await first.roleRun("role-1", "build it");
      await first.observe();
    } finally {
      await first.dispose();
    }

    // A restart: a new store instance on the same directory, new agents, the same sessions.
    const second = await harness({ store: createJsonlSessionStore({ dir }) });
    try {
      expect((await second.ledger()).links).toMatchObject([{ sessionId: "role-1", label: LABEL, active: true }]);
      await second.roleRun("role-1", "fail it");
      await second.observe();
      await second.observe();

      const records = await second.records();
      const linkedIds = (await second.store.list("role-1")).filter(isEligibleObservationSourceEntry).map((entry) => entry.id);
      const batches = records.filter((record) => (record as { type?: string }).type === SOURCES_RECORDED);
      const own = records.filter((record) => (record as { type?: string }).type === OBSERVATIONS_RECORDED);
      for (const id of linkedIds) {
        expect(batches.filter((batch) => cited(batch).includes(id))).toHaveLength(1);
        expect(own.filter((record) => cited(record).includes(id))).toHaveLength(0);
      }
      const ledger = await second.ledger();
      expect(ledger.sourceCoverage?.["role-1"]).toBe(must((await second.store.list("role-1")).at(-1)).id);
      expect((await second.status()).sources).toMatchObject([{ label: LABEL, pending: false }]);
    } finally {
      await second.dispose();
    }
  });
});
