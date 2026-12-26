#!/usr/bin/env bun
/**
 * Plan 223.1 Task 2: can Sleep replace its sources? Applies `consolidate-rules.mjs` to copies of the persona stores kept
 * from plan 223 Task 0.6 and measures size and recall as registered in `docs/_evidence/memory-bench/223.1/design.md`.
 * No model call, no network. Kept stores are only read and copied; evidence holds ids, counts and hashes, no text.
 *
 *   timeout 600 bun scripts/memory-bench/consolidate-sim.mjs --half dev --grid
 *   timeout 300 bun scripts/memory-bench/consolidate-sim.mjs --half dev --variant '{"exchange":0.7}' [--control] [--personas rf3,wa5]
 *   timeout 300 bun scripts/memory-bench/consolidate-sim.mjs --half dev --pick '{"exchange":0.7}'      # records the pick
 *   timeout 300 bun scripts/memory-bench/consolidate-sim.mjs --half confirm                              # scored once
 *   timeout 300 bun scripts/memory-bench/consolidate-sim.mjs --half all                                  # after the confirmation
 *
 * The product has no `folded` field yet: a survivor's carried lines are appended to its text as dated blocks, so they are
 * findable, shown and paid for as the product's would be. A purge also writes the redirect row Task 4 plans.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import {
  BASE_VARIANT,
  cleanText,
  contentWords,
  decide,
  detailValues,
  fullText,
  holdsValue,
  KNOBS,
  linesOf,
  noteOf,
  renderCarried,
  requestOf,
  resolveVariant,
} from "./consolidate-rules.mjs";
import { openFabric } from "./retrieval-bench.mjs";
import { createM41Persona } from "./work-outcome/m41-families.mjs";
import { m41ProjectId, seedSpec } from "./work-outcome/m41-store.mjs";
import { m3SystemConfig } from "./work-outcome/memory-arms.mjs";
import { createWorkPersona } from "./work-outcome/personas.mjs";

const REPO = new URL("../../", import.meta.url).pathname;
const KEPT = join(REPO, ".cache/memory-bench/223/sleep-long/tree/.cache/memory-bench/223/sleep-long/keep-nem3d");
const WORK = join(REPO, ".cache/memory-bench/223.1");
const EVIDENCE = join(REPO, "docs/_evidence/memory-bench/223.1");
export const FAMILIES = Object.freeze({
  recurring: { dir: "", files: /^rf\d+\.sqlite$/ },
  w: { dir: "", files: /^w[ac]\d+\.sqlite$/ },
  scale: { dir: "m41", files: /^ns\d+\.sqlite$/ },
});
const PROBE_CAP = 12;
const CONTEXT_WORDS = 8;
const WORKERS = 8;
const RESAMPLES = 10_000;
/** Fewer queries than this and a probe set is unread, not passed. */
const MIN_QUERIES = 30;
/**
 * The sets that decide. Reading: "held by a removed record" (P1, P4) includes records archived before consolidation, which
 * recall almost never shows on the untouched copy either, so such queries cannot show a loss and dilute one. P1a and P4a
 * ask the same of records that were active before, against records that stay active. Both readings must hold.
 */
export const PROBES = Object.freeze(["P1", "P2", "P3", "P4", "P1a", "P4a"]);
/** Not registered, never decides: exact values of removed records that a kept record holds too. */
const EXTRA = "stillHeld";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const fileHash = (path) => sha256(readFileSync(path));
const round = (value, digits = 2) => (value === null ? null : Math.round(value * 10 ** digits) / 10 ** digits);
const byHash = (items, key) => items.map((item) => [sha256(`prism-223.1:${key(item)}`), item]).sort((a, b) => (a[0] < b[0] ? -1 : 1));

// --- personas -----------------------------------------------------------------------------------------------------------

/** Family halves: ids by SHA-256 of `prism-223.1:` + id, alternately development and confirmation. */
export function splitHalves(ids) {
  const ordered = byHash(ids, (id) => id).map(([, id]) => id);
  return { dev: ordered.filter((_, at) => at % 2 === 0), confirm: ordered.filter((_, at) => at % 2 === 1) };
}

function personasOf(half) {
  return Object.entries(FAMILIES).flatMap(([family, { dir, files }]) => {
    const ids = readdirSync(join(KEPT, dir, "full"))
      .filter((file) => files.test(file))
      .map((file) => file.slice(0, -".sqlite".length));
    const halves = splitHalves(ids);
    return (half === "all" ? [...halves.dev, ...halves.confirm] : halves[half]).map((id) => ({ id, family }));
  });
}

/** A kept persona: its two stores, its sessions' requests with the values each needs, and its seeded note ids. */
export function keptPersona({ id, family }) {
  const { dir } = FAMILIES[family];
  const paths = { full: join(KEPT, dir, "full", `${id}.sqlite`), noSleep: join(KEPT, dir, "no-sleep", `${id}.sqlite`) };
  const index = Number(id.slice(2));
  const resourceOf = (project) => `projects/${m41ProjectId(project)}`;
  if (family === "scale") {
    const persona = createM41Persona("scale", index, { harness: "m41.1" });
    const sessions = persona.schedule.map((step) => ({
      id: step.id,
      resource: resourceOf(step.project),
      request: step.opening,
      needs: Object.values(persona.labels[step.target]),
    }));
    return { id, family, paths, sessions, protectedIds: seedSpec(persona).map((note) => note.id) };
  }
  const persona = createWorkPersona(
    family === "recurring" ? "recurring-failure" : id.startsWith("wa") ? "assistant" : "coding",
    index,
    family === "recurring" ? { harness: "m41.1" } : {},
  );
  const sessions = persona.schedule.map((step) => ({
    id: step.id,
    resource: resourceOf(step.project),
    request: step.opening,
    needs: [
      ...[...step.w2Checks, ...step.w3Keys].map((key) => step.expected[key]),
      ...(step.w1Opportunity || step.rfOpportunity ? [persona.labels.action.right] : []),
    ].filter((value) => !step.opening.includes(value)),
  }));
  return { id, family, paths, sessions, protectedIds: [] };
}

// --- one copy -----------------------------------------------------------------------------------------------------------

/** Rewrite a closed copy, merge its text index as the product's space reclaim does, and read its size. The `text` column, a second copy of the record's text, is a line of its own. */
export function measureStore(path) {
  const db = new Database(path);
  try {
    // FTS5 keeps the terms of deleted and rewritten notes until its segments merge; only the reduced copy would pay for them.
    if (db.query("SELECT 1 FROM sqlite_master WHERE name = 'semantic_memory_fts'").get())
      db.exec("INSERT INTO semantic_memory_fts(semantic_memory_fts) VALUES ('optimize')");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE)");
    const pragma = (name) => Object.values(db.query(`PRAGMA ${name}`).get())[0];
    const columns = db.query("SELECT name FROM pragma_table_info('semantic_memory')").all();
    const lengths = columns.filter(({ name }) => name !== "text").map(({ name }) => `COALESCE(length(CAST("${name}" AS BLOB)),0)`);
    const row = db
      .query(
        `SELECT COUNT(*) AS rows, COALESCE(SUM(${lengths.join("+")}),0) AS rowBytes,
         COALESCE(SUM(${columns.some(({ name }) => name === "text") ? "length(CAST(text AS BLOB))" : "0"}),0) AS textCopyBytes FROM semantic_memory`,
      )
      .get();
    return {
      usedBytes: (pragma("page_count") - pragma("freelist_count")) * pragma("page_size"),
      ...row,
      schema: pragma("user_version"),
    };
  } finally {
    db.close();
  }
}

async function readScopes(store, tenantId) {
  const scopes = [];
  for (const resourceId of await store.listResources({ tenantId, prefix: "" })) {
    const scope = { tenantId, resourceId, threadId: "default" };
    const records = [];
    let cursor;
    do {
      const page = await store.listByThread({ ...scope, cursor, limit: 500 });
      records.push(...page.records);
      cursor = page.nextCursor;
    } while (cursor);
    const held = (await store.listInvalidated(scope)).filter((entry) => entry.hold === true || entry.reason === "legal_hold");
    const clock = await store.scopeCounter.get({ tenantId, resourceId, name: "sessions" });
    scopes.push({ resourceId, scope, records, notes: records.map(noteOf), clock, heldIds: held.map((entry) => entry.id) });
  }
  return scopes;
}

/** Write one variant's decisions into a copy through the real store. `carry: false` is the control. */
export async function applyDecisions(path, scopes, decisions, { carry = true } = {}) {
  const stores = await createSqliteMemoryStores({ path });
  const redirects = [];
  try {
    for (const [at, { scope, records, notes }] of scopes.entries()) {
      const { folds, carried, purges } = decisions[at];
      const now = notes.reduce((max, note) => (note.at > max ? note.at : max), "");
      const foldOf = new Map(folds.map((fold) => [fold.sourceId, fold]));
      const purged = new Set(purges.map(({ id }) => id));
      const writes = [];
      for (const record of records) {
        if (purged.has(record.id)) continue;
        const fold = foldOf.get(record.id);
        const blocks = carry ? carried.get(record.id) : undefined;
        if (fold) {
          const { archivedAt = now, archivedFrom = record.metadata.status ?? "verified", ...fabric } = record.metadata.fabric;
          writes.push({
            ...record,
            metadata: {
              ...record.metadata,
              status: "archived",
              fabric: { ...fabric, archivedAt, archivedFrom, mergedInto: fold.survivorId },
            },
          });
        } else if (blocks) writes.push({ ...record, text: `${record.text}\n\n${renderCarried(blocks)}` });
      }
      if (writes.length) await stores.vectorStore.upsert(writes);
      if (purged.size) await stores.vectorStore.delete({ ...scope, ids: [...purged] });
      for (const id of purged) redirects.push([scope, id, { into: foldOf.get(id)?.survivorId ?? null, at: now }]);
    }
  } finally {
    stores.close();
  }
  // Reading: the design does not count the redirects Task 4 plans; they are written so their bytes are.
  const db = new Database(path);
  const insert = db.query(
    "INSERT INTO memory_state (tenant_id, resource_id, thread_id, kind, id, value) VALUES (?, ?, ?, 'redirect', ?, ?)",
  );
  db.transaction(() => {
    for (const [scope, id, value] of redirects) insert.run(scope.tenantId, scope.resourceId, scope.threadId, id, JSON.stringify(value));
  })();
  db.close();
}

/** The text `memory.recall` returns at its default budget, for a project's bindings; one answer per query and copy. */
async function openReader(path, tenantId) {
  const stores = await createSqliteMemoryStores({ path });
  const config = m3SystemConfig("full", { worker: "none/none", rehearsal: "none/none" }).ltm;
  const tools = new Map();
  const answers = new Map();
  let calls = 0;
  return {
    async recall(resourceId, query) {
      const key = `${resourceId}\n${query}`;
      if (answers.has(key)) return answers.get(key);
      if (!tools.has(resourceId)) {
        const bindings = [
          ["project", resourceId],
          ["agent", "agent"],
          ["user", "user"],
        ].map(([level, id]) => ({ level, resourceId: id }));
        tools.set(resourceId, openFabric(stores.vectorStore, config, { tenantId, bindings }).tool);
      }
      const id = `consolidate-${++calls}`;
      const result = await tools.get(resourceId).execute({ query }, { sessionId: "consolidate-sim", runId: id, toolCallId: id });
      if (result.error) throw new Error(`ConsolidateSim: memory.recall failed: ${result.error.message}`);
      const text = cleanText(result.content.map((block) => block.text ?? "").join("\n"));
      answers.set(key, text);
      return text;
    },
    close: () => stores.close(),
  };
}

// --- probes -------------------------------------------------------------------------------------------------------------

const without = (text, value) => text.replaceAll(value, " ").replace(/\s+/g, " ").trim();
const project = (resourceId, fallback) => (resourceId.startsWith("projects/") ? resourceId : fallback);
const hasWord = (query) => contentWords(query).length > 0;

const isActive = (note) => note.status !== "archived" && note.status !== "retired";

/**
 * The probe sets for what one variant removes. Each probe is `{ key, resource, query, score(text) }`, `score` in 0..1.
 * A removed record is one that was folded (in its grace or not) or purged: recall no longer returns it as it did.
 * Reading: a kept record counts for a query only when that query can reach it (its own project, or a user or agent note).
 */
export function buildProbes(persona, scopes, decisions) {
  const fallback = scopes.find(({ resourceId }) => resourceId.startsWith("projects/"))?.resourceId ?? "projects/none";
  const [removed, kept, changed] = [[], [], new Set()];
  for (const [at, { resourceId, notes }] of scopes.entries()) {
    const gone = new Set([...decisions[at].folds.map((fold) => fold.sourceId), ...decisions[at].purges.map(({ id }) => id)]);
    if (gone.size) changed.add(resourceId);
    for (const note of notes) (gone.has(note.id) ? removed : kept).push({ note, resource: project(resourceId, fallback), resourceId });
  }
  removed.sort((a, b) => (a.note.at < b.note.at ? 1 : a.note.at > b.note.at ? -1 : a.note.id < b.note.id ? 1 : -1));
  const draw = (items, key) => byHash([...items.values()], (item) => `${persona.id}:${key(item)}`).slice(0, PROBE_CAP);

  /** P1, P4 and the values still held, from these removed records against these kept ones. */
  function removedOnly(from, against) {
    const reach = new Map();
    const reachable = (resource) => {
      if (!reach.has(resource)) {
        const texts = against
          .filter(({ resourceId }) => resourceId === resource || !resourceId.startsWith("projects/"))
          .map(({ note }) => cleanText(fullText(note)));
        reach.set(resource, { text: texts.join("\n"), words: new Set(texts.flatMap(contentWords)) });
      }
      return reach.get(resource);
    };
    const [values, still, sentences] = [new Map(), new Map(), new Map()];
    for (const { note, resource } of from) {
      const near = reachable(resource);
      for (const line of linesOf(fullText(note))) {
        for (const value of detailValues(line)) {
          const into = holdsValue(near.text, value) ? still : values;
          if (into.has(value)) continue;
          const [before, ...after] = line.split(value);
          const around = `${before.split(" ").slice(-CONTEXT_WORDS).join(" ")} ${after.join(" ").split(" ").slice(0, CONTEXT_WORDS).join(" ")}`;
          const query = without(cleanText(`${requestOf(note)} ${around}`), value);
          if (hasWord(query)) into.set(value, { value, resource, query });
        }
        const missing = [...new Set(contentWords(line).filter((word) => !near.words.has(word)))];
        if (missing.length < 3 || sentences.has(line)) continue;
        const gone = new Set(missing);
        const query = line
          .replace(/\p{L}+/gu, (word) => (gone.has(word.toLowerCase()) ? " " : word))
          .replace(/\s+/g, " ")
          .trim();
        if (hasWord(query)) sentences.set(line, { line, resource, query, missing });
      }
    }
    const valueProbes = (items) =>
      draw(items, (item) => item.value).map(([key, { value, ...probe }]) => ({
        key,
        ...probe,
        gold: value,
        score: (text) => (holdsValue(text, value) ? 1 : 0),
      }));
    return {
      values: valueProbes(values),
      still: valueProbes(still),
      sentences: draw(sentences, (item) => item.line).map(([key, { missing, resource, query }]) => ({
        key,
        resource,
        query,
        gold: missing,
        score: (text) => {
          const words = new Set(contentWords(text));
          return missing.filter((word) => words.has(word)).length / missing.length;
        },
      })),
    };
  }
  const all = removedOnly(removed, kept);
  const active = removedOnly(
    removed.filter(({ note }) => isActive(note)),
    kept.filter(({ note }) => isActive(note)),
  );

  const holders = new Map();
  for (const { note } of kept) for (const value of detailValues(fullText(note))) holders.set(value, (holders.get(value) ?? 0) + 1);

  return {
    P1: all.values,
    P2: persona.sessions
      .filter(({ needs }) => needs.length)
      .map(({ id, resource, request, needs }) => ({
        key: id,
        resource,
        query: request,
        gold: needs,
        score: (text) => needs.filter((value) => holdsValue(text, value)).length / needs.length,
      })),
    // Reading: records in scopes nothing was removed from are left out; their answers cannot change and would hide a loss.
    P3: kept
      .filter(({ note, resourceId }) => changed.has(resourceId) && isActive(note))
      .map(({ note, resource }) => {
        const own = [...detailValues(fullText(note))].filter((value) => holders.get(value) === 1);
        const query = own.sort((a, b) => b.length - a.length).reduce((text, value) => without(text, value), cleanText(requestOf(note)));
        const shown = new RegExp(`^${note.id} `, "m");
        return {
          key: note.id,
          resource,
          query,
          score: (text) => (shown.test(text) || own.some((value) => holdsValue(text, value)) ? 1 : 0),
        };
      })
      .filter(({ query }) => hasWord(query)),
    P4: all.sentences,
    P1a: active.values,
    P4a: active.sentences,
    [EXTRA]: active.still,
  };
}

// --- one persona ----------------------------------------------------------------------------------------------------------

/** Copy a persona's two stores into `root`, bring both to the current schema, and score variants against them. */
export async function openPersona(persona, root) {
  mkdirSync(root, { recursive: true });
  const copy = (name) => join(root, `${persona.id}-${name}.sqlite`);
  const size = {};
  const asKept = {};
  for (const [name, path] of [
    ["before", persona.paths.full],
    ["noSleep", persona.paths.noSleep],
  ]) {
    copyFileSync(path, copy(name));
    asKept[name] = measureStore(copy(name));
    (await createSqliteMemoryStores({ path: copy(name) })).close(); // opening migrates
    size[name] = measureStore(copy(name));
  }
  // The untouched copy that answers queries is apart from the one the variants are cut from.
  copyFileSync(copy("before"), copy("queried"));
  const reading = await createSqliteMemoryStores({ path: copy("before") });
  const scopes = await readScopes(reading.vectorStore, persona.id);
  reading.close();
  const untouched = await openReader(copy("queried"), persona.id);
  const scored = new Map();

  async function score(variant, { control = false, inspect } = {}) {
    const decisions = scopes.map(({ notes, clock, heldIds }) =>
      decide({ notes, clock, heldIds, protectedIds: persona.protectedIds }, variant),
    );
    const signature = sha256(JSON.stringify([control, decisions.map(({ folds, carried, purges }) => [folds, [...carried], purges])]));
    const countReasons = (items) =>
      Object.fromEntries([...Map.groupBy(items, ({ reason }) => reason)].map(([reason, members]) => [reason, members.length]));
    // Two variants can decide the same and still differ in why they left the rest alone.
    const skips = countReasons(decisions.flatMap((decision) => decision.skips));
    if (scored.has(signature) && !inspect) {
      const same = scored.get(signature);
      return { ...same, counts: { ...same.counts, skips } };
    }
    copyFileSync(copy("before"), copy("reduced"));
    await applyDecisions(copy("reduced"), scopes, decisions, { carry: !control });
    const after = measureStore(copy("reduced"));
    const reduced = await openReader(copy("reduced"), persona.id);
    const probes = {};
    try {
      for (const [set, items] of Object.entries(buildProbes(persona, scopes, decisions))) {
        probes[set] = [];
        for (const { key, resource, query, gold, score: read } of items) {
          const [old, now] = [await untouched.recall(resource, query), await reduced.recall(resource, query)];
          const row = [key, read(old), read(now)];
          inspect?.({ set, query, gold, row, old, now });
          probes[set].push(row);
        }
      }
    } finally {
      reduced.close();
    }
    const blocks = decisions.flatMap(({ carried }) => [...carried.values()].flat());
    const out = {
      id: persona.id,
      family: persona.family,
      size: { ...size, after },
      asKept,
      counts: {
        folds: decisions.reduce((sum, { folds }) => sum + folds.length, 0),
        purges: countReasons(decisions.flatMap(({ purges }) => purges)),
        removedAlreadyArchived: scopes.reduce((sum, { notes }, at) => {
          const gone = new Set([...decisions[at].folds.map((fold) => fold.sourceId), ...decisions[at].purges.map(({ id }) => id)]);
          return sum + notes.filter((note) => gone.has(note.id) && !isActive(note)).length;
        }, 0),
        skips,
        carriedLines: blocks.reduce((sum, { lines }) => sum + lines.length, 0),
        carriedBytes: control
          ? 0
          : decisions.reduce(
              (sum, { carried }) => sum + [...carried.values()].reduce((all, one) => all + Buffer.byteLength(renderCarried(one)), 0),
              0,
            ),
      },
      probes,
    };
    scored.set(signature, out);
    return out;
  }
  return { score, scopes, close: () => untouched.close() };
}

// --- summary --------------------------------------------------------------------------------------------------------------

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** Points of recall before and after, over queries; the interval resamples whole personas, both copies together. */
export function summarizeProbe(perPersona) {
  const groups = perPersona
    .filter((rows) => rows.length)
    .map((rows) => ({ n: rows.length, old: rows.reduce((sum, row) => sum + row[1], 0), now: rows.reduce((sum, row) => sum + row[2], 0) }));
  const n = groups.reduce((sum, group) => sum + group.n, 0);
  if (n === 0) return { queries: 0, personas: 0, before: null, after: null, change: 0, low: 0, high: 0 };
  const share = (key) => (100 * groups.reduce((sum, group) => sum + group[key], 0)) / n;
  const next = random(2231);
  const changes = new Float64Array(RESAMPLES);
  for (let at = 0; at < RESAMPLES; at++) {
    let [delta, size] = [0, 0];
    for (let pick = 0; pick < groups.length; pick++) {
      const group = groups[Math.floor(next() * groups.length)];
      delta += group.now - group.old;
      size += group.n;
    }
    changes[at] = (100 * delta) / size;
  }
  changes.sort();
  return {
    queries: n,
    personas: groups.length,
    before: round(share("old")),
    after: round(share("now")),
    change: round(share("now") - share("old")),
    low: round(changes[Math.floor(RESAMPLES * 0.025)]),
    high: round(changes[Math.ceil(RESAMPLES * 0.975) - 1]),
  };
}

/** What one net number hides: per family the change, and how many queries (of how many personas) gained or lost. */
function byFamily(results, set) {
  return Object.fromEntries(
    [...Map.groupBy(results, (result) => result.family)].map(([family, members]) => {
      const lists = members.map((member) => member.probes[set]).filter((rows) => rows.length);
      const rows = lists.flat();
      const delta = rows.reduce((sum, row) => sum + row[2] - row[1], 0);
      const lost = (row) => row[2] < row[1];
      return [
        family,
        {
          queries: rows.length,
          personas: lists.length,
          change: rows.length ? round((100 * delta) / rows.length) : null,
          gained: rows.filter((row) => row[2] > row[1]).length,
          lost: rows.filter(lost).length,
          personasLosing: lists.filter((list) => list.some(lost)).length,
        },
      ];
    }),
  );
}

/** `lost` over the design's step 1 margin; `unread` when too little was asked to tell; otherwise `held`. */
const readProbe = (probe) => (probe.change < -1 || probe.low < -5 ? "lost" : probe.queries < MIN_QUERIES ? "unread" : "held");

export function summarize(variant, results, { control = false } = {}) {
  const families = {};
  const textCopy = {};
  for (const [family, rows] of Map.groupBy(results, (result) => result.family)) {
    const total = (arm, key) => rows.reduce((sum, row) => sum + row.size[arm][key], 0);
    const change = (key, from) => round(100 * (total("after", key) / total(from, key) - 1));
    families[family] = {
      personas: rows.length,
      usedBytes: { noSleep: total("noSleep", "usedBytes"), before: total("before", "usedBytes"), after: total("after", "usedBytes") },
      usedVsNoSleep: change("usedBytes", "noSleep"),
      usedVsBefore: change("usedBytes", "before"),
      rowBytesVsNoSleep: change("rowBytes", "noSleep"),
      rowBytesVsBefore: change("rowBytes", "before"),
    };
    // Task 3's saving, apart: the same untouched stores as kept (schema 7) and as the current schema stores them.
    const kept = (arm, key) => rows.reduce((sum, row) => sum + row.asKept[arm][key], 0);
    textCopy[family] = {
      schemas: [rows[0].asKept.before.schema, rows[0].size.before.schema],
      textBytes: { noSleep: kept("noSleep", "textCopyBytes"), before: kept("before", "textCopyBytes") },
      usedBytesAsKept: { noSleep: kept("noSleep", "usedBytes"), before: kept("before", "usedBytes") },
    };
  }
  const counts = {};
  const add = (into, from) => {
    for (const [key, value] of Object.entries(from))
      if (typeof value === "number") into[key] = (into[key] ?? 0) + value;
      else add((into[key] ??= {}), value);
  };
  for (const result of results) add(counts, result.counts);
  const probeOf = (set) => ({ ...summarizeProbe(results.map((result) => result.probes[set])), families: byFamily(results, set) });
  const probes = Object.fromEntries(PROBES.map((set) => [set, probeOf(set)]));
  for (const probe of Object.values(probes)) probe.reading = readProbe(probe);
  const readings = PROBES.map((set) => probes[set].reading);
  const list = Object.values(families);
  return {
    variant,
    ...(control ? { control: true } : {}),
    saving: round(-list.reduce((sum, family) => sum + family.usedVsNoSleep, 0) / list.length),
    // `noLoss` is the registered step 1, which an empty set passes; `recall` says "held" only when every set could be read.
    noLoss: !readings.includes("lost"),
    recall: readings.includes("lost") ? "lost" : readings.includes("unread") ? "unread" : "held",
    unread: PROBES.filter((set) => probes[set].queries < MIN_QUERIES),
    size: sizeHolds(families),
    families,
    textCopy,
    probes,
    extra: { [EXTRA]: probeOf(EXTRA) },
    counts,
  };
}

const sizeHolds = ({ recurring, w, scale }) => recurring?.usedVsNoSleep <= -10 && w?.usedVsNoSleep <= -10 && scale?.usedVsNoSleep <= 0;

/** Decision step 4, on the confirmation half. A set with under 30 queries is unread and leaves the call to the owner. */
export function verdict(summary) {
  const size = sizeHolds(summary.families);
  const read = PROBES.filter((set) => summary.probes[set].queries >= MIN_QUERIES);
  const recall = read.every((set) => summary.probes[set].change >= -2 && summary.probes[set].low >= -5);
  const unread = PROBES.filter((set) => !read.includes(set));
  return { size, recall, unread, result: !size || !recall ? "no-go" : unread.length ? "needs-owner" : "go" };
}

/** Decision step 1-2: the larger saving among variants that hold recall; ties go to the more cautious setting. */
const caution = (variant) =>
  KNOBS.carry.indexOf(variant.carry) +
  KNOBS.exchange.indexOf(variant.exchange) +
  KNOBS.episode.indexOf(variant.episode) +
  Number(variant.exchangeToEpisode) +
  Number(variant.purgeOrphans) +
  (2 - KNOBS.keepRecent.indexOf(variant.keepRecent)) +
  (2 - KNOBS.grace.indexOf(variant.grace));
const worst = (summary) => Math.min(...PROBES.map((set) => Math.min(summary.probes[set].change + 1, summary.probes[set].low + 5)));
export function better(a, b) {
  if (a.noLoss !== b.noLoss) return a.noLoss;
  if (!a.noLoss) return worst(a) > worst(b);
  return a.saving !== b.saving ? a.saving > b.saving : caution(a.variant) < caution(b.variant);
}

const neighbours = (variant) =>
  Object.entries(KNOBS).flatMap(([knob, values]) =>
    values.filter((value) => value !== variant[knob]).map((value) => ({ ...variant, [knob]: value })),
  );

/**
 * Not in the registered search, listed apart and never picked: every carry and exchange setting at the most permissive
 * value of the other knobs, where the stores are smallest. It shows whether the climb stopped short of a larger saving.
 */
export const cornerVariants = () =>
  KNOBS.carry.flatMap((carry) =>
    KNOBS.exchange.flatMap((exchange) =>
      KNOBS.exchangeToEpisode.map((exchangeToEpisode) => ({
        ...BASE_VARIANT,
        carry,
        exchange,
        episode: "any",
        exchangeToEpisode,
        purgeOrphans: true,
        keepRecent: 0,
        grace: 0,
      })),
    ),
  );

/**
 * Each knob alone from the base, then the best values combined: the best value of every knob together, and from the best
 * variant so far every one-knob change, until none is better. Every variant scored is returned.
 */
export async function runGrid(scoreAll) {
  const seen = new Map();
  const score = async (variants) => {
    const fresh = variants.filter((variant) => !seen.has(JSON.stringify(variant)));
    for (const summary of await scoreAll(fresh)) seen.set(JSON.stringify(summary.variant), summary);
    return variants.map((variant) => seen.get(JSON.stringify(variant)));
  };
  const top = (summaries) => summaries.reduce((best, one) => (better(one, best) ? one : best));
  const [base] = await score([{ ...BASE_VARIANT }]);
  const alone = await score(neighbours(BASE_VARIANT));
  const combined = { ...BASE_VARIANT };
  for (const knob of Object.keys(KNOBS))
    combined[knob] = top([base, ...alone.filter(({ variant }) => variant[knob] !== BASE_VARIANT[knob])]).variant[knob];
  await score([combined]);
  let best = top([...seen.values()]);
  for (;;) {
    const next = top([best, ...(await score(neighbours(best.variant)))]);
    if (next === best) break;
    best = next;
  }
  const all = [...seen.values()];
  const read = all.filter(({ recall }) => recall === "held");
  return {
    scored: all,
    best,
    // The best variant whose every probe set could be read, if any; and the smallest store whatever it lost.
    bestRead: read.length ? top(read) : undefined,
    smallest: all.reduce((most, one) => (one.saving > most.saving ? one : most)),
  };
}

// --- running ------------------------------------------------------------------------------------------------------------------

/** The registered design, its hash checked. */
export function checkDesign(dir = EVIDENCE) {
  const [expected] = readFileSync(join(dir, "design.sha256"), "utf8").split(/\s+/);
  if (fileHash(join(dir, "design.md")) !== expected) throw new Error("ConsolidateSim: design.md no longer matches design.sha256");
  return expected;
}
const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined);
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
const rulesHash = () => fileHash(new URL("consolidate-rules.mjs", import.meta.url).pathname);

/** What may be scored off the development half, or a refusal. `rules` guards against a rule edited after the pick. */
export function confirmationVariant({ half, variant, dir = EVIDENCE, design, rules }) {
  const pick = readJson(join(dir, "pick.json"));
  if (!pick) throw new Error("ConsolidateSim: no variant is recorded in pick.json, so the confirmation half stays closed");
  if (pick.design !== design) throw new Error("ConsolidateSim: pick.json was made under another design");
  if (pick.rules !== rules) throw new Error("ConsolidateSim: consolidate-rules.mjs changed after the pick");
  const picked = JSON.stringify(resolveVariant(pick.variant));
  if (variant && JSON.stringify(resolveVariant(variant)) !== picked)
    throw new Error("ConsolidateSim: only the picked variant may be scored");
  const confirmed = readJson(join(dir, "confirm.json"));
  if (confirmed && JSON.stringify(resolveVariant(confirmed.variant)) !== picked)
    throw new Error("ConsolidateSim: another variant was already scored on the confirmation half");
  if (half === "all" && !confirmed?.summary) throw new Error("ConsolidateSim: --half all needs the confirmation first");
  return { variant: resolveVariant(pick.variant), confirmed };
}

/** Decision steps 1-2 and the control: the pick is the grid's best variant, and the probes see what naive deletion loses. */
export function checkPick({ design, rules, variant, summary, control }, grid) {
  if (grid?.design !== design || grid?.rules !== rules)
    throw new Error("ConsolidateSim: run --grid with this design and these rules first");
  if (JSON.stringify(resolveVariant(grid.best)) !== JSON.stringify(resolveVariant(variant)))
    throw new Error("ConsolidateSim: the pick is the grid's best variant, not another one");
  if (!summary.noLoss) throw new Error("ConsolidateSim: that variant does not hold recall on the development half");
  if (["P1", "P4", "P1a", "P4a"].some((set) => control.probes[set].change > -5))
    throw new Error("ConsolidateSim: the control lost under 5 points on P1 or P4, so the probes cannot see loss and the test is void");
}

/** A fixed pool; each persona stays with one worker, which keeps its untouched copy's answers. */
function openPool(personas, root) {
  const workers = Array.from(
    { length: Math.min(WORKERS, personas.length) },
    () => new Worker(new URL(import.meta.url), { workerData: { root } }),
  );
  let next = 0;
  const waiting = new Map();
  for (const worker of workers) {
    worker.on("message", ({ id, error, result }) => {
      const { resolve, reject } = waiting.get(id);
      waiting.delete(id);
      if (error) reject(new Error(error));
      else resolve(result);
    });
    worker.on("error", (error) => {
      for (const { reject } of waiting.values()) reject(error);
    });
  }
  const send = (worker, message) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, root, ...message });
    });
  return {
    async score(variants, options = {}) {
      const rows = await Promise.all(personas.map((persona, at) => send(workers[at % workers.length], { persona, variants, options })));
      return variants.map((variant, at) =>
        summarize(
          variant,
          rows.map((row) => row[at]),
          options,
        ),
      );
    },
    close: () => Promise.all(workers.map((worker) => worker.terminate())),
  };
}

function serve() {
  const open = new Map();
  let queue = Promise.resolve();
  parentPort.on("message", ({ id, root, persona, variants, options }) => {
    queue = queue.then(async () => {
      try {
        if (!open.has(persona.id)) open.set(persona.id, await openPersona(keptPersona(persona), root));
        const result = [];
        for (const variant of variants) result.push(await open.get(persona.id).score(variant, options));
        parentPort.postMessage({ id, result });
      } catch (error) {
        parentPort.postMessage({ id, error: `${persona.id}: ${error.stack}` });
      }
    });
  });
}

function parseVariant(value) {
  if (value === undefined) return undefined;
  if (value === "base") return { ...BASE_VARIANT };
  try {
    return resolveVariant(JSON.parse(value));
  } catch (error) {
    throw new Error(`ConsolidateSim: --variant takes "base" or JSON knobs: ${error.message}`);
  }
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      half: { type: "string" },
      variant: { type: "string" },
      pick: { type: "string" },
      grid: { type: "boolean" },
      control: { type: "boolean" },
      personas: { type: "string" },
    },
  });
  const { half } = args;
  if (!["dev", "confirm", "all"].includes(half)) throw new Error("ConsolidateSim: --half dev|confirm|all");
  if (half !== "dev" && (args.grid || args.pick || args.control || args.personas))
    throw new Error("ConsolidateSim: --grid, --pick, --control and --personas read the development half only");
  const design = checkDesign();
  const rules = rulesHash();
  let variant = parseVariant(args.pick ?? args.variant);
  let confirmed;
  if (half !== "dev") ({ variant, confirmed } = confirmationVariant({ half, variant, design, rules }));
  variant ??= { ...BASE_VARIANT };

  let personas = personasOf(half);
  if (args.personas) {
    const only = args.personas.split(",");
    const unknown = only.filter((id) => !personas.some((persona) => persona.id === id));
    if (unknown.length) throw new Error(`ConsolidateSim: not on the ${half} half: ${unknown.join(", ")}`);
    personas = personas.filter(({ id }) => only.includes(id));
  }
  const paths = personas.flatMap((persona) => Object.values(keptPersona(persona).paths));
  const stores = Object.fromEntries(paths.map((path) => [path, fileHash(path)]));
  const stamp = {
    design,
    rules,
    simulator: fileHash(new URL(import.meta.url).pathname),
    stores: sha256(JSON.stringify(Object.values(stores))),
  };
  // Written before the first query, so a stopped run cannot be followed by another variant.
  if (half === "confirm" && !confirmed) writeJson(join(EVIDENCE, "confirm.json"), { ...stamp, variant });

  const started = performance.now();
  const pool = openPool(personas, join(WORK, `work-${process.pid}`));
  let out;
  try {
    if (args.grid) {
      const { scored, best, bestRead, smallest } = await runGrid((variants) => pool.score(variants));
      // The control of the best variant decides whether the test is void. That of the smallest store tells "nothing unique was
      // removed" from "the probes are blind".
      const controlled = [...new Map([best, bestRead, smallest].filter(Boolean).map((one) => [JSON.stringify(one.variant), one.variant]))];
      const controls = await pool.score(
        controlled.map(([, one]) => one),
        { control: true },
      );
      const known = new Set(scored.map((one) => JSON.stringify(one.variant)));
      const corner = await pool.score(cornerVariants().filter((one) => !known.has(JSON.stringify(one))));
      out = {
        half,
        ...stamp,
        best: best.variant,
        recall: best.recall,
        unread: best.unread,
        bestRead: bestRead?.variant ?? null,
        smallest: smallest.variant,
        controls,
        scored,
        corner,
      };
    } else {
      const [summary] = await pool.score([variant], { control: args.control === true });
      out = { half, ...stamp, variant, summary };
      if (args.pick) [out.control] = await pool.score([variant], { control: true });
    }
  } finally {
    await pool.close();
  }
  for (const [path, hash] of Object.entries(stores))
    if (fileHash(path) !== hash) throw new Error(`ConsolidateSim: a kept store changed during the run: ${path}`);
  console.error(`${personas.length} personas in ${round((performance.now() - started) / 1000, 1)} s; kept stores unchanged`);

  if (half === "confirm") {
    out.verdict = verdict(out.summary);
    if (!confirmed?.summary) writeJson(join(EVIDENCE, "confirm.json"), out);
  } else if (half === "all") writeJson(join(EVIDENCE, "all.json"), out);
  else if (!args.personas) {
    if (args.pick) {
      checkPick(out, readJson(join(EVIDENCE, "grid-dev.json")));
      if (existsSync(join(EVIDENCE, "confirm.json")))
        throw new Error("ConsolidateSim: the confirmation half was scored; the pick is final");
      writeJson(join(EVIDENCE, "pick.json"), out);
    } else if (args.grid) writeJson(join(EVIDENCE, "grid-dev.json"), out);
    else if (args.control) writeJson(join(EVIDENCE, "control.json"), out);
  }
  console.log(JSON.stringify(out, null, 2));
}

if (!isMainThread && parentPort) serve();
else if (import.meta.main) await main();
