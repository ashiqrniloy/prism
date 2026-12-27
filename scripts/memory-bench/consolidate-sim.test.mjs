import { afterAll, describe, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import {
  BASE_VARIANT,
  cleanText,
  decide,
  detailValues,
  holdsValue,
  noteOf,
  renderCarried,
  resolveVariant,
  SURVIVOR_CAP_BYTES,
} from "./consolidate-rules.mjs";
import {
  better,
  buildProbes,
  checkPick,
  confirmationVariant,
  cornerVariants,
  measureStore,
  openPersona,
  PROBES,
  runGrid,
  splitHalves,
  summarize,
  summarizeProbe,
  verdict,
} from "./consolidate-sim.mjs";

const TENANT = "p1";
const PROJECT = "projects/alpha--1";
const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const roots = [];
const temp = () => {
  const root = mkdtempSync(join(tmpdir(), "prism-consolidate-"));
  roots.push(root);
  return root;
};
afterAll(() => {
  for (const root of roots) {
    for (const file of readdirSync(root)) unlinkSync(join(root, file));
    rmdirSync(root);
  }
});

let sequence = 0;
/** One stored record; `created` is the session ordinal and also sets the session id and the time. */
function record(id, kind, created, text, { status, by = "host", resourceId = PROJECT, ...fabric } = {}) {
  const at = `2026-12-${String(created).padStart(2, "0")}T00:00:00.000Z`;
  return {
    id,
    tenantId: TENANT,
    resourceId,
    threadId: "default",
    embedding: [],
    sequence: ++sequence,
    createdAt: at,
    text,
    metadata: {
      fabric: { v: 1, kind, scope: "project", session: `alpha-s${created}`, created, ...fabric },
      ...(status ? { status } : {}),
      generated: { by, at },
    },
  };
}
const episode = (id, created, text, extra = {}) =>
  record(id, "episode", created, text, {
    status: "candidate",
    by: "rehearsal",
    episode: {
      title: extra.title ?? "Deploy the billing service",
      startedAt: "2026-12-01T00:00:00.000Z",
      endedAt: "2026-12-01T01:00:00.000Z",
      outcome: "done",
      scopeHash: "aaaaaaaaaaaaaaaa",
      ...extra.episode,
    },
  });
const sleepFact = (id, cites, text, extra = {}) =>
  record(id, "fact", 9, text, {
    status: "verified",
    by: "sleep",
    links: cites.map((cited) => ({ id: cited, relation: "evidence" })),
    ...extra,
  });

const REQUEST = "user: Please deploy the billing service with the usual release script and then report the outcome of the rollout to me.";
const turn = (id, created, tail, extra) =>
  record(
    id,
    "exchange",
    created,
    `${REQUEST}\n\nassistant: The deployment of the billing service finished and everything looks healthy. ${tail}`,
    extra,
  );

const run = (records, variant = {}, extra = {}) => decide({ notes: records.map(noteOf), clock: 10, ...extra }, variant);
const survivorText = (result, records, id) =>
  `${records.find((one) => one.id === id).text}\n${renderCarried(result.carried.get(id) ?? [])}`;
const probesOf = (probe) => Object.fromEntries(PROBES.map((set) => [set, probe(set)]));
const skipOf = (result, id) => result.skips.find((skip) => skip.id === id)?.reason;

describe("rules", () => {
  test("detail values", () => {
    const values = detailValues(
      'Ran `make bundle-66ab` on q-cc1db1, src/a/record.ts, v1.2.3, E_RUNNER_CONFIG, startPairings, 3107 and "quiet mode"; see https://x.dev/a.',
    );
    for (const value of [
      "make bundle-66ab",
      "bundle-66ab",
      "q-cc1db1",
      "src/a/record.ts",
      "v1.2.3",
      "E_RUNNER_CONFIG",
      "startPairings",
      "3107",
      "quiet mode",
      "https://x.dev/a",
    ])
      assert.ok(values.has(value), value);
    const none = detailValues(
      "In session 12 on 2026-12-25T12:58:34.522Z note 3372841cb944 (entry entry_0827a4f6-9c8a-4a99-adae-d8deba608814, failure 63bfb91ad6e4) </think> was plain.",
    );
    assert.deepEqual([...none], []);
    assert.equal(holdsValue("value of alpha-s1", "s1"), false);
    assert.equal(holdsValue('{"s1":1}', "s1"), true);
  });

  test("fold_keeps_every_detail_that_only_the_source_held", () => {
    for (const carry of ["strict", "loose", "values"]) {
      const records = [
        turn("a", 1, "It went to queue `q-1a2b`."),
        turn("b", 5, "It went to queue `q-9z8y`."),
        turn("c", 9, "It went to queue `q-9z8y`."),
      ];
      const result = run(records, { carry });
      assert.equal(result.folds.find((fold) => fold.sourceId === "a").survivorId, "c");
      const text = survivorText(result, records, "c");
      for (const value of detailValues(records[0].text)) assert.ok(holdsValue(text, value), `${carry}: ${value}`);
      // The same value twice is carried once.
      assert.equal(result.folds.find((fold) => fold.sourceId === "b").lines.length, 0);
    }
  });

  test("turns_that_differ_in_one_value_do_not_lose_it", () => {
    const records = [turn("a", 1, "Port 8080 is open."), turn("b", 9, "Port 9090 is open.")];
    const result = run(records);
    assert.deepEqual(result.folds[0].lines, ["Port 8080 is open."]);
  });

  test("a_source_whose_details_do_not_fit_is_not_folded", () => {
    // More than half of the source is new.
    const half = [turn("a", 1, `Values: ${Array.from({ length: 40 }, (_, at) => `\`key-${at}\``).join(", ")}.`), turn("b", 9, "")];
    const refused = run(half, { exchange: 0.3 });
    assert.deepEqual(refused.folds, []);
    assert.equal(refused.carried.size, 0);
    assert.equal(skipOf(refused, "a"), "details-do-not-fit");
    // The survivor's cap holds over many sources, and what is refused stays whole.
    const long = "word ".repeat(400);
    const many = [
      ...Array.from({ length: 12 }, (_, at) => episode(`e${at}`, 1, `${long}. Setting \`${"x".repeat(1000)}${at}\` was used.`)),
      episode("newest", 9, "Nothing new."),
      sleepFact(
        "s",
        Array.from({ length: 12 }, (_, at) => `e${at}`),
        long,
      ),
    ];
    const capped = run(many);
    assert.ok(capped.folds.length > 0 && capped.folds.length < 12);
    assert.ok(Buffer.byteLength(renderCarried(capped.carried.get("s"))) <= SURVIVOR_CAP_BYTES);
    for (const { sourceId, lines } of capped.folds) assert.ok(lines.join().includes(`x${sourceId.slice(1)}\``));
    assert.equal(capped.folds.length + capped.skips.filter(({ reason }) => reason === "details-do-not-fit").length, 12);
  });

  test("protected_records_are_never_folded_or_purged", () => {
    const old = (id, extra) => turn(id, 1, "", extra);
    const records = [
      old("pinned", { pinned: true }),
      old("human", { by: "human" }),
      old("team", { scope: "team" }),
      old("flagged", { flags: ["untrusted-source"] }),
      old("held"),
      old("seeded"),
      old("free"),
      turn("recent", 8, ""),
      turn("failed", 2, "", { tags: ["failure:63bfb91ad6e4"] }),
      turn("newest", 9, ""),
    ];
    const result = run(records, { purgeOrphans: true, grace: 0 }, { heldIds: ["held"], protectedIds: ["seeded"] });
    assert.deepEqual(
      result.folds.map(({ sourceId }) => sourceId),
      ["free"],
    );
    for (const id of ["pinned", "human", "team", "flagged", "held", "seeded", "recent"]) assert.equal(skipOf(result, id), id);
    assert.equal(skipOf(result, "failed"), "newest-failed");
    assert.equal(skipOf(result, "newest"), "newest-successful");
    const corrected = [
      episode("wrong", 1, "The billing service is deployed."),
      episode("right", 9, "It is not.", { episode: { corrects: "wrong" } }),
      sleepFact("s", ["wrong"], "The billing service is deployed."),
    ];
    assert.equal(skipOf(run(corrected), "wrong"), "corrected");
  });

  test("an_unproven_note_absorbs_nothing", () => {
    const records = (extra) => [
      episode("e", 1, "The billing service is deployed."),
      episode("last", 9, "Done."),
      sleepFact("s", ["e"], "The billing service is deployed.", extra),
    ];
    const folds = (episodeRule, extra) => run(records(extra), { episode: episodeRule }).folds.length;
    assert.deepEqual([folds(false), folds("verified"), folds("used"), folds("any")], [0, 1, 1, 1]);
    const candidate = { status: "candidate" };
    assert.deepEqual([folds("verified", candidate), folds("used", candidate), folds("any", candidate)], [0, 0, 1]);
    assert.equal(folds("used", { ...candidate, uses: [{ s: 9 }] }), 1);
    assert.equal(folds("any", { status: "archived" }), 0);
  });

  test("a_chain_ends_at_the_last_survivor_with_its_details", () => {
    const records = [
      turn("a", 1, "It went to queue `q-1a2b`."),
      turn("b", 2, "It went out."),
      turn("last", 9, ""),
      episode("e", 2, `${REQUEST} The deployment of the billing service finished and everything looks healthy. It went out.`),
      episode("later", 9, "Done."),
      sleepFact(
        "s",
        ["e"],
        "Please deploy the billing service with the usual release script, report the outcome of the rollout. The deployment finished, everything looks healthy, it went out.",
      ),
    ];
    // `last` keeps the newest-of-its-task protection but shares no run, so a -> b -> e -> s is the only way.
    records[2].text = "user: What is the weather like today in the harbour town over there?";
    const result = run(records, { exchangeToEpisode: true });
    assert.deepEqual(result.folds.map(({ sourceId, via, survivorId }) => [sourceId, via, survivorId]).sort(), [
      ["a", "b", "s"],
      ["b", "e", "s"],
      ["e", "s", "s"],
    ]);
    assert.deepEqual([...result.carried.keys()], ["s"]);
    assert.ok(holdsValue(survivorText(result, records, "s"), "q-1a2b"));
    assert.equal(result.carried.get("s")[0].sourceId, "a");
  });

  test("a_chain_keeps_a_value_the_middle_record_holds_as_plain_words", () => {
    const records = [
      turn("a", 1, "The runner is `yarn check` here."),
      turn("b", 2, "The runner is yarn check here."),
      turn("last", 9, ""),
      episode("e", 2, `${REQUEST} The deployment of the billing service finished and everything looks healthy.`),
      episode("later", 9, "Done."),
    ];
    records[2].text = "user: What is the weather like today in the harbour town over there?";
    // `runner` and `check` are two new words, under loose's three: only the value `a` handed on makes the line move.
    records[3].text = records[3].text.replace("finished", "finished here with a yarn");
    for (const carry of ["loose", "values"]) {
      const result = run(records, { carry, exchangeToEpisode: true, episode: false });
      assert.deepEqual(result.folds.map(({ sourceId, via, survivorId }) => [sourceId, via, survivorId]).sort(), [
        ["a", "b", "e"],
        ["b", "e", "e"],
      ]);
      assert.ok(holdsValue(survivorText(result, records, "e"), "yarn check"), carry);
    }
  });

  test("an_episodes_title_is_part_of_what_must_move", () => {
    const records = [
      episode("e", 1, "The billing service is deployed. The rollout of the billing service finished and nobody complained about it.", {
        title: "Migrate `ledger-v7`",
      }),
      episode("last", 9, "Done."),
      sleepFact("s", ["e"], "The billing service is deployed. The rollout of the billing service finished and nobody complained about it."),
    ];
    const result = run(records);
    assert.deepEqual(result.folds[0].lines, ["Migrate `ledger-v7`"]);
  });

  test("cleaning_twice_changes_nothing", () => {
    const text = 'Ran \\\\\\"npm test\\\\\\" twice.';
    assert.equal(cleanText(text), 'Ran "npm test" twice.');
    assert.equal(cleanText(cleanText(text)), cleanText(text));
  });

  test("an_archived_source_whose_details_did_not_move_is_not_purged", () => {
    const values = Array.from({ length: 40 }, (_, at) => `\`key-${at}\``).join(", ");
    const records = [
      episode("cited", 1, `Values: ${values}.`),
      episode("free", 1, `Values: ${values}.`),
      episode("last", 9, "Done."),
      sleepFact("s", ["cited"], "The billing service is deployed.", { status: "candidate" }),
    ];
    for (const one of records.slice(0, 2))
      Object.assign(one.metadata, { status: "archived" }).fabric.archivedAt = "2026-12-02T00:00:00.000Z";
    for (const [rule, reason] of [
      ["any", "details-do-not-fit"],
      ["verified", "no-survivor"],
      [false, "cited"],
    ]) {
      const result = run(records, { purgeOrphans: true, episode: rule });
      assert.deepEqual(result.purges, [{ id: "free", reason: "orphan" }]);
      assert.equal(skipOf(result, "cited"), reason);
    }
  });

  test("grace_and_orphans", () => {
    const records = [
      turn("a", 1, ""),
      turn("b", 6, ""),
      turn("c", 9, ""),
      episode("early", 1, "Archived in session 2."),
      episode("late", 1, "Archived in session 9."),
      episode("newest", 9, "Done."),
      record("merged", "fact", 1, "Merged.", { status: "archived", mergedInto: "x", archivedAt: "2026-12-02T00:00:00.000Z" }),
    ];
    Object.assign(records[3].metadata, { status: "archived" }).fabric.archivedAt = "2026-12-02T00:00:00.000Z";
    Object.assign(records[4].metadata, { status: "archived" }).fabric.archivedAt = "2026-12-09T12:00:00.000Z";
    const result = run(records, { purgeOrphans: true });
    assert.deepEqual(result.folds.map(({ sourceId, purged }) => [sourceId, purged]).sort(), [
      ["a", true],
      ["b", false],
    ]);
    assert.deepEqual(result.purges, [
      { id: "a", reason: "folded" },
      { id: "early", reason: "orphan" },
    ]);
    assert.equal(skipOf(result, "late"), "in-grace");
    assert.equal(skipOf(result, "merged"), "has-successor");
  });

  test("decisions_do_not_depend_on_input_order", () => {
    const records = [1, 2, 3, 4, 5, 9].flatMap((at) => [
      turn(`t${at}`, at, `Port ${8000 + at} is open.`),
      episode(`e${at}`, at, `The billing service runs on port ${8000 + at}.`),
    ]);
    records.push(
      sleepFact("s1", ["e1", "e2"], "The billing service runs."),
      sleepFact("s2", ["e2", "e3"], "The billing service runs on some port."),
    );
    const plain = (result) =>
      JSON.stringify([
        result.folds.toSorted((a, b) => (a.sourceId < b.sourceId ? -1 : 1)),
        [...result.carried].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
      ]);
    const variant = { keepRecent: 0, exchangeToEpisode: true, episode: "any", exchange: 0.5 };
    assert.ok(run(records, variant).folds.length > 4);
    assert.equal(plain(run(records, variant)), plain(run(records.toReversed(), variant)));
  });

  test("an_unregistered_knob_value_is_refused", () => {
    assert.throws(() => resolveVariant({ exchange: 0.6 }));
    assert.throws(() => resolveVariant({ other: true }));
  });
});

/** Two stores of one persona: old turns with values of their own, covered otherwise by a later turn. */
async function persona() {
  const root = temp();
  const topics = ["ledger", "gateway", "importer", "renderer", "notifier", "archiver"];
  const records = topics.flatMap((topic, at) => {
    const text = (tail) =>
      `user: Please check the ${topic} and tell me in a few words whether its nightly job is healthy or not.\n\nassistant: The ${topic} nightly job is healthy and I left its settings exactly as they were before.${tail}`;
    return [
      record(
        `old${at}`,
        "exchange",
        1,
        text(` Its spool volume is \`vol-${topic}-7f\`. Operators mentioned flaky ${"abcdef"[at]}thernet cabling upstairs.`),
      ),
      record(`new${at}`, "exchange", 9, text("")),
    ];
  });
  // Unique wording per topic for P4, letters only.
  for (const [at, word] of ["walrus", "badger", "heron", "otter", "marten", "falcon"].entries())
    records[at * 2].text += ` Remember the ${topics[at]} mascot ${word} painting hung beside ${word}s corridor ${word}ish.`;
  const paths = { full: join(root, "kept-full.sqlite"), noSleep: join(root, "kept-none.sqlite") };
  for (const path of Object.values(paths)) {
    const stores = await createSqliteMemoryStores({ path });
    await stores.vectorStore.upsert(records);
    for (let at = 0; at < 10; at++)
      await stores.vectorStore.scopeCounter.increment({ tenantId: TENANT, resourceId: PROJECT, name: "sessions" });
    stores.close();
  }
  return {
    root,
    persona: {
      id: TENANT,
      family: "recurring",
      paths,
      protectedIds: [],
      sessions: [{ id: "s1", resource: PROJECT, request: "Which spool volume does the ledger use?", needs: ["vol-ledger-7f"] }],
    },
  };
}

describe("simulator", () => {
  test("naive_delete_loses_removed_only_details", async () => {
    const { persona: one, root } = await persona();
    const open = await openPersona(one, root);
    const variant = { ...BASE_VARIANT, exchange: 0.3 };
    const carried = summarize(variant, [await open.score(variant)]);
    const naive = summarize(variant, [await open.score(variant, { control: true })], { control: true });
    open.close();
    assert.equal(carried.counts.folds, 6);
    assert.ok(carried.probes.P1.queries >= 6 && carried.probes.P4.queries >= 6);
    for (const set of ["P1", "P4"]) {
      assert.ok(carried.probes[set].change >= -1, `${set} with carried lines: ${carried.probes[set].change}`);
      assert.ok(naive.probes[set].change <= -5, `${set} with nothing carried: ${naive.probes[set].change}`);
    }
    assert.equal(naive.probes.P2.change, -100);
    assert.equal(carried.probes.P2.change, 0);
  });

  test("an_identical_rewrite_costs_nothing", async () => {
    const path = join(temp(), "rewrite.sqlite");
    const records = Array.from({ length: 400 }, (_, at) =>
      turn(`r${at}`, 1 + (at % 9), Array.from({ length: 60 }, (_, word) => `w${(at * 31 + word * 7) % 997}x`).join(" ")),
    );
    const write = async () => {
      const stores = await createSqliteMemoryStores({ path });
      for (let at = 0; at < records.length; at += 50) await stores.vectorStore.upsert(records.slice(at, at + 50));
      stores.close();
      return measureStore(path).usedBytes;
    };
    const first = await write();
    const second = await write();
    assert.ok(Math.abs(second / first - 1) < 0.01, `${first} -> ${second}`);
  });

  test("probes_ask_what_recall_could_have_shown", () => {
    const other = "projects/beta--1";
    const scope = (resourceId, records) => ({ resourceId, notes: records.map(noteOf) });
    const records = [
      turn("gone", 1, "Queue `q-1a2b` and `q-3c4d`."),
      turn("old", 1, "Queue `q-5e6f`.", { status: "archived" }),
      turn("stays", 9, ""),
    ];
    const scopes = [scope(PROJECT, records), scope(other, [turn("far", 9, "Queue `q-1a2b`.", { resourceId: other })])];
    const none = { folds: [], purges: [], carried: new Map(), skips: [] };
    const decisions = [{ ...none, purges: [{ id: "gone" }, { id: "old" }] }, none];
    const probes = buildProbes({ id: "p", sessions: [] }, scopes, decisions);
    const golds = (set) => probes[set].map(({ gold }) => gold).sort();
    // A value held only in another project cannot be found from this one, so it is asked.
    assert.deepEqual(golds("P1"), ["q-1a2b", "q-3c4d", "q-5e6f"]);
    // Recall did not show the archived record before either.
    assert.deepEqual(golds("P1a"), ["q-1a2b", "q-3c4d"]);
    // An archived record that stays does not hold a value for the active reading.
    decisions[0].purges = [{ id: "gone" }];
    records[1].text += " Also `q-3c4d`.";
    scopes[0].notes = records.map(noteOf);
    const again = buildProbes({ id: "p", sessions: [] }, scopes, decisions);
    assert.deepEqual(
      again.P1.map(({ gold }) => gold),
      ["q-1a2b"],
    );
    assert.deepEqual(again.P1a.map(({ gold }) => gold).sort(), ["q-1a2b", "q-3c4d"]);
  });

  test("a_summary_shows_empty_sets_and_losses_that_cancel", async () => {
    const size = { usedBytes: 100, rowBytes: 100, textCopyBytes: 0, schema: 8 };
    const row = (id, family, P1) => ({
      id,
      family,
      size: { before: size, noSleep: size, after: size },
      asKept: { before: size, noSleep: size },
      counts: {},
      probes: { ...probesOf(() => Array.from({ length: 40 }, (_, at) => [`${at}`, 1, 1])), stillHeld: [], P1 },
    });
    const cancel = summarize(BASE_VARIANT, [
      row("a", "recurring", [
        ["x", 1, 0],
        ["y", 1, 1],
      ]),
      row("b", "scale", [
        ["x", 0, 1],
        ["y", 1, 1],
      ]),
    ]);
    assert.equal(cancel.probes.P1.change, 0);
    assert.equal(cancel.probes.P1.families.recurring.lost, 1);
    assert.equal(cancel.probes.P1.families.recurring.change, -50);
    assert.equal(cancel.probes.P1.families.scale.gained, 1);
    const empty = summarize(BASE_VARIANT, [row("a", "recurring", [])]);
    assert.deepEqual([empty.noLoss, empty.recall, empty.unread, empty.probes.P1.reading], [true, "unread", ["P1"], "unread"]);
    const full = summarize(BASE_VARIANT, [
      row(
        "a",
        "recurring",
        Array.from({ length: 30 }, (_, at) => [`${at}`, 1, 1]),
      ),
    ]);
    assert.equal(full.recall, "held");
  });

  test("skip_counts_belong_to_the_variant_asked", async () => {
    const { persona: one, root } = await persona();
    const open = await openPersona(one, root);
    // Both remove nothing: one because the turns are recent, one because the rule is off.
    const recent = await open.score({ ...BASE_VARIANT, keepRecent: 10 });
    const off = await open.score({ ...BASE_VARIANT, exchange: false });
    open.close();
    assert.deepEqual([recent.counts.folds, off.counts.folds], [0, 0]);
    assert.ok(recent.counts.skips.recent > 0);
    assert.equal(off.counts.skips.recent, undefined);
  });

  test("originals_are_unchanged", async () => {
    const { persona: one, root } = await persona();
    const before = Object.values(one.paths).map(hash);
    const open = await openPersona(one, root);
    const [first, second] = [await open.score(BASE_VARIANT), await open.score({ ...BASE_VARIANT, exchange: 0.3 })];
    assert.notDeepEqual(first.counts, second.counts);
    open.close();
    assert.deepEqual(Object.values(one.paths).map(hash), before);
  });

  test("text_copy_saving_is_reported_apart", async () => {
    const { persona: one, root } = await persona();
    const open = await openPersona(one, root);
    const result = await open.score(BASE_VARIANT);
    open.close();
    // A store that still holds the second copy of the text: the column is a line of its own, not part of the row bytes.
    const db = new (await import("bun:sqlite")).Database(join(root, "with-text.sqlite"));
    db.exec(
      "CREATE TABLE semantic_memory (id TEXT, text TEXT, record TEXT); INSERT INTO semantic_memory VALUES ('ab', 'twelve bytes', '{}')",
    );
    db.close();
    const size = measureStore(join(root, "with-text.sqlite"));
    assert.deepEqual([size.rowBytes, size.textCopyBytes], [4, 12]);
    // Sleep's change compares stores of one schema; what the schema itself saved never enters it.
    const asKept = structuredClone(result.asKept);
    for (const arm of Object.values(asKept)) Object.assign(arm, { usedBytes: arm.usedBytes * 3, textCopyBytes: 5000 });
    const [plain, larger] = [summarize(BASE_VARIANT, [result]), summarize(BASE_VARIANT, [{ ...result, asKept }])];
    assert.deepEqual(larger.families, plain.families);
    assert.equal(larger.saving, plain.saving);
    assert.equal(larger.textCopy.recurring.textBytes.before, 5000);
  });

  test("halves_are_disjoint_and_stable", () => {
    const ids = Array.from({ length: 13 }, (_, at) => `x${at}`);
    const { dev, confirm } = splitHalves(ids);
    assert.deepEqual([dev.length, confirm.length], [7, 6]);
    assert.deepEqual([...dev, ...confirm].sort(), [...ids].sort());
    assert.deepEqual(splitHalves(ids.toReversed()), { dev, confirm });
  });

  test("intervals_resample_personas", () => {
    const same = summarizeProbe([[["a", 1, 1]], [["b", 0, 0]]]);
    assert.deepEqual([same.change, same.low, same.high], [0, 0, 0]);
    // One persona lost everything: many queries do not make the interval narrow.
    const one = summarizeProbe([Array.from({ length: 50 }, (_, at) => [`${at}`, 1, 0]), ...Array.from({ length: 4 }, () => [["k", 1, 1]])]);
    assert.ok(one.low < -90 && one.high === 0);
    assert.equal(summarizeProbe([[], []]).queries, 0);
  });

  test("the_grid_climbs_to_the_largest_saving_that_holds_recall", async () => {
    const probe = (change) => ({ queries: 40, change, low: change });
    const calls = [];
    const { best, bestRead, smallest, scored } = await runGrid(async (variants) =>
      variants.map((variant) => {
        calls.push(JSON.stringify(variant));
        const saving =
          (variant.exchange === 0.5 ? 5 : variant.exchange === 0.3 ? 9 : 0) + (3 - variant.keepRecent / 5) + (variant.purgeOrphans ? 2 : 0);
        const change = variant.exchange === 0.3 ? -3 : 0;
        return {
          variant,
          saving,
          noLoss: change >= -1,
          recall: change >= -1 ? "held" : "lost",
          probes: probesOf((set) => probe(set === "P1" ? change : 0)),
        };
      }),
    );
    assert.deepEqual([best.variant.exchange, best.variant.keepRecent, best.variant.purgeOrphans], [0.5, 0, true]);
    assert.equal(bestRead, best);
    assert.equal(smallest.variant.exchange, 0.3);
    // Everything that ties is left at the more cautious setting.
    assert.deepEqual([best.variant.carry, best.variant.episode, best.variant.grace], ["strict", false, 10]);
    assert.equal(new Set(calls).size, calls.length);
    assert.equal(scored.length, calls.length);
    assert.ok(
      better(
        best,
        scored.find(({ variant }) => variant.exchange === 0.3),
      ),
    );
  });

  test("the_corner_covers_every_carry_and_exchange_setting_once", () => {
    const corner = cornerVariants();
    assert.equal(new Set(corner.map((variant) => JSON.stringify(resolveVariant(variant)))).size, 36);
  });

  test("the_confirmation_half_stays_closed_without_a_pick", () => {
    const dir = temp();
    const [design, rules] = ["d1", "r1"];
    const ask = (more = {}) => confirmationVariant({ half: "confirm", dir, design, rules, ...more });
    assert.throws(() => ask(), /no variant is recorded/);
    writeFileSync(join(dir, "pick.json"), JSON.stringify({ design, rules, variant: { exchange: 0.7 } }));
    assert.equal(ask().variant.exchange, 0.7);
    assert.throws(() => ask({ variant: { exchange: 0.5 } }), /only the picked variant/);
    assert.throws(() => ask({ design: "d2" }), /another design/);
    assert.throws(() => ask({ rules: "r2" }), /changed after the pick/);
    assert.throws(() => ask({ half: "all" }), /needs the confirmation first/);
    // A run that only started already closes the half to every other variant.
    writeFileSync(join(dir, "confirm.json"), JSON.stringify({ variant: { exchange: 0.5 } }));
    assert.throws(() => ask(), /another variant was already scored/);
  });

  test("a_pick_is_the_grids_best_with_a_control_that_fails", () => {
    const control = (change) => ({ probes: probesOf(() => ({ change })) });
    const out = { design: "d", rules: "r", variant: BASE_VARIANT, summary: { noLoss: true }, control: control(-5) };
    const grid = { design: "d", rules: "r", best: BASE_VARIANT };
    checkPick(out, grid);
    assert.throws(() => checkPick(out, undefined), /run --grid/);
    assert.throws(() => checkPick(out, { ...grid, best: { exchange: 0.3 } }), /best variant/);
    assert.throws(() => checkPick({ ...out, summary: { noLoss: false } }, grid), /does not hold recall/);
    assert.throws(() => checkPick({ ...out, control: control(-4.9) }, grid), /void/);
  });

  test("verdict_needs_size_recall_and_enough_queries", () => {
    const summary = (used, change, queries = 40) => ({
      families: { recurring: { usedVsNoSleep: used }, w: { usedVsNoSleep: used }, scale: { usedVsNoSleep: 0 } },
      probes: probesOf(() => ({ queries, change, low: change - 1 })),
    });
    assert.equal(verdict(summary(-10, -2)).result, "go");
    assert.equal(verdict(summary(-9, 0)).result, "no-go");
    assert.equal(verdict(summary(-20, -2.5)).result, "no-go");
    assert.equal(verdict(summary(-20, 0, 29)).result, "needs-owner");
  });
});
