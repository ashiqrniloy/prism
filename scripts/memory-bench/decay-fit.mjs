#!/usr/bin/env bun
/**
 * Plan 220 Task 2: the per-kind decay fit (plan 210's transferred row `retrieval.decay-per-kind`). No model call.
 *
 * Decay reaches ranking only through plan 219.1's `decay` activation term, `(clock − lastUse + 1)^(−d_kind)`, inside
 * `ltm.retrieval.priorBand`. This script reads it where it can act: plan 219 Task 7's seven multi-session lifecycle
 * stores (`full-r-snapshots`, the same copies `retrieval-bench.mjs` opens), queried by every key a session recalled,
 * with each project's scope clock read from the store so the term sees real ages (the retrieval bench ranks at clock 0,
 * where the term is a constant).
 *
 * Arms: the shipped table, one shared value (0.4 for every kind), and a grid over `episode` × `procedure`. Each arm's
 * reading is the mean shown coverage, hit@5 and candidate recall@32 over the answerable rows, pooled and per ability.
 * A tie with the shared value means the table is non-inferior to a single value on this fixture.
 *
 *   bun scripts/memory-bench/decay-fit.mjs --output docs/_evidence/memory-bench/220/decay-fit.json
 */
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createLongTermMemory, createMemory, resolveMemoryFabricConfig } from "@arnilo/prism-memory-system";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import { SCOPE_CLOCK_COUNTER } from "../../packages/memory/system/src/ltm/lifecycle/clock.ts";
import { DEFAULT_DECAY } from "../../packages/memory/system/src/ltm/lifecycle/strength.ts";
import { hash as lifecycleHash } from "./lifecycle/io.mjs";
import { loadScenario } from "./multi-session.mjs";
import { armOverlay, directoryHash } from "./multi-session-live.mjs";
import { lifecycleQueries, measureQuery, SNAPSHOT_MANIFEST } from "./retrieval-bench.mjs";

const REPO = new URL("../../", import.meta.url);
const GRID = Object.freeze([0.2, 0.4, 0.6, 0.8]);
const SHARED = 0.4;
const round4 = (value) => Math.round(value * 10_000) / 10_000;
const projectId = (project) => `${project}--${lifecycleHash(project).slice(0, 8)}`;

/** The arms: name → the `lifecycle.decay` override (undefined = the shipped table). */
export function decayArms() {
  const arms = { shipped: undefined, shared: Object.fromEntries(Object.keys(DEFAULT_DECAY).map((kind) => [kind, SHARED])) };
  for (const episode of GRID)
    for (const procedure of GRID) arms[`episode=${episode},procedure=${procedure}`] = { ...DEFAULT_DECAY, episode, procedure };
  return arms;
}

function summarize(rows) {
  const answerable = rows.filter((row) => row.gold > 0);
  const mean = (pick) => round4(answerable.reduce((sum, row) => sum + pick(row), 0) / Math.max(1, answerable.length));
  return {
    rows: answerable.length,
    shownCoverage: mean((row) => row.shownCoverage),
    hit5: mean((row) => (row.hit5 ? 1 : 0)),
    candidateRecall32: mean((row) => (row.candidateHit ? 1 : 0)),
  };
}

export async function runDecayFit() {
  const { default: manifest } = await import(new URL(SNAPSHOT_MANIFEST, REPO).pathname, { with: { type: "json" } });
  const scenario = loadScenario();
  const arms = decayArms();
  const rows = Object.fromEntries(Object.keys(arms).map((arm) => [arm, []]));
  const base = armOverlay("full-r").ltm ?? {};
  for (const entry of manifest.lifecycle) {
    const source = new URL(entry.path, REPO).pathname;
    if ((await directoryHash(source)) !== entry.sha256) throw new Error(`DecayFit: snapshot ${entry.path} does not match its sha256`);
    const root = await mkdtemp(join(tmpdir(), "prism-decay-fit-"));
    try {
      await cp(source, root, { recursive: true });
      const stores = await createSqliteMemoryStores({ path: join(root, "notes.sqlite") });
      const tenantId = `persona-${entry.seed}`;
      const queries = lifecycleQueries(entry.seed, scenario);
      for (const [arm, decay] of Object.entries(arms)) {
        const resolved = resolveMemoryFabricConfig({
          ...base,
          ...(decay === undefined ? {} : { lifecycle: { ...base.lifecycle, decay } }),
          scopes: { tenantId, user: false, agent: false },
        });
        for (const project of [...new Set(queries.map((query) => query.project))]) {
          const resourceId = `projects/${projectId(project)}`;
          const clock = await stores.vectorStore.scopeCounter.get({ tenantId, resourceId, name: SCOPE_CLOCK_COUNTER });
          const bindings = [
            { level: "project", resourceId },
            { level: "agent", resourceId: "agent" },
            { level: "user", resourceId: "user" },
          ];
          const memories = bindings.map(({ level, resourceId: id }) => ({
            level,
            memory: createMemory({ tenantId, resourceId: id, threadId: "default", vectorStore: stores.vectorStore }),
          }));
          const fabric = createLongTermMemory({
            lifecycle: resolved.lifecycle,
            activation: resolved.retrieval,
            recallWindow: resolved.recall.window,
            memory: memories[0].memory,
            scopes: memories,
            vectorStore: stores.vectorStore,
            clock: () => clock,
          });
          const tool = fabric.tools().find((candidate) => candidate.name === "memory.recall");
          const texts = [];
          for (const { resourceId: id } of bindings) {
            let cursor;
            do {
              const page = await stores.vectorStore.listByThread({ tenantId, resourceId: id, threadId: "default", cursor, limit: 500 });
              texts.push(...page.records.map((record) => ({ id: record.id, text: record.text })));
              cursor = page.nextCursor;
            } while (cursor);
          }
          for (const query of queries.filter((item) => item.project === project)) {
            const gold = new Set(
              query.truth === undefined ? [] : texts.filter((note) => note.text.includes(query.truth)).map((note) => note.id),
            );
            const row = await measureQuery({ fabric, tool, query: query.key, gold });
            rows[arm].push({ ...row, id: query.id, ability: query.ability });
          }
        }
      }
      await stores.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  const perArm = Object.fromEntries(
    Object.entries(rows).map(([arm, armRows]) => {
      const abilities = [...new Set(armRows.map((row) => row.ability))].sort();
      return [
        arm,
        {
          decay: arms[arm] ?? DEFAULT_DECAY,
          pooled: summarize(armRows),
          byAbility: Object.fromEntries(abilities.map((ability) => [ability, summarize(armRows.filter((row) => row.ability === ability))])),
          // Ids and per-row results only: no query or note text.
          rankOf: Object.fromEntries(armRows.map((row) => [row.id, { hit5: row.hit5, shownCoverage: round4(row.shownCoverage) }])),
        },
      ];
    }),
  );
  const differs = (arm) => JSON.stringify(perArm[arm].rankOf) !== JSON.stringify(perArm.shipped.rankOf);
  return {
    schemaVersion: 1,
    kind: "memory-model-decay-fit",
    plan: "220",
    task: 2,
    snapshots: manifest.lifecycle.map((entry) => ({ seed: entry.seed, route: entry.route, sha256: entry.sha256 })),
    rule: "Each arm recalls every answerable lifecycle key through the memory.recall tool at the project's own scope clock. An arm that changes no row against `shipped` is a tie.",
    armsDifferingFromShipped: Object.keys(perArm).filter((arm) => arm !== "shipped" && differs(arm)),
    perArm: Object.fromEntries(
      Object.entries(perArm).map(([arm, value]) => [arm, { decay: value.decay, pooled: value.pooled, byAbility: value.byAbility }]),
    ),
  };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { output: { type: "string" } } });
  const report = await runDecayFit();
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (values.output) await writeFile(values.output, text);
  console.log(
    JSON.stringify({
      differing: report.armsDifferingFromShipped,
      shipped: report.perArm.shipped.pooled,
      shared: report.perArm.shared.pooled,
    }),
  );
}
