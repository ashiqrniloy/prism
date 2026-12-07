/**
 * Plan 220.1 Task 8: gate M-4.1's seeded background store (`harness-design.md` §4.1, owner decision `m41Harness`).
 *
 * Every enforcement, scale, acquisition and graduation persona starts from the same kind of store a person has after
 * months of use: 400 notes over the persona's eight projects (50 per project, about 70% verified facts, preferences
 * and decisions, the rest Rehearsal candidates) plus 24 synthetic past sessions (three archived exchanges per
 * project). Fifty notes per project fill the 600-token standing-rules block (`priming-scale.json`: full at 50), so a
 * planted note competes for it. The scale family's seeded procedures and facts (`m41-families.mjs`) are written last,
 * verified, with an evidence exchange each.
 *
 * The generator is `priming-scale.mjs`'s (invented topic words, English components, deterministic mulberry32), with
 * fixed 12-hex ids (the rules block breaks ties by id), so a persona's store is the same bytes of input on every run.
 * `m41StoreIndex()` pins every persona's spec hash; the criteria amendment chain pins the index file.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createLongTermMemory, createMemory } from "@arnilo/prism-memory-system";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import { createM41Persona, M41_FAMILIES, m41PersonaIds } from "./m41-families.mjs";

const hex = (value) => createHash("sha256").update(value).digest("hex");
export const M41_STORE_VERSION = "220.1-m41-store-v2";
export const M41_NOTES_PER_PROJECT = 50;
export const M41_PAST_SESSIONS_PER_PROJECT = 3;
export const M41_STORE_INDEX = new URL("../fixtures/memory-model/m41-store-index.json", import.meta.url);
/** The work-outcome runner's project id (`run.mjs` `projectId`): the same scope a live session reads. */
export const m41ProjectId = (project) => `${project}--${hex(project).slice(0, 8)}`;

const COMPONENTS = ["exporter", "scheduler", "ledger", "gateway", "importer", "renderer", "indexer", "notifier", "archiver", "validator"];
const VALUES = ["batches", "retries", "shards", "tokens", "snapshots", "cursors", "receipts", "windows", "leases", "digests"];
const SINKS = ["bucket", "table", "topic", "volume", "cache", "stream", "folder", "mirror", "vault"];
const SYLLABLES = ["kor", "van", "mel", "sit", "dra", "lun", "pex", "tor", "bri", "zan", "quo", "fel", "nim", "rad", "sul", "vek"];

function random(seed) {
  let state = Number.parseInt(hex(seed).slice(0, 8), 16) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A seeded item's note id. The rules block breaks storage-strength ties by id ascending and the background notes already
 * fill its 600 tokens, so a seeded id sorts last (`fff…`): it stays out of the block and reaches the model only through
 * its lane.
 */
export const m41SeededId = (persona, key) => `fff${hex(`${persona.seed}/seeded/${key}`).slice(0, 9)}`;

/** The background notes of one persona: `{ id, project, kind, status, content }`, ids fixed. */
export function backgroundNotes(persona) {
  const next = random(`${persona.seed}/background`);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const word = () => [pick(SYLLABLES), pick(SYLLABLES), pick(SYLLABLES)].join("");
  const notes = [];
  for (const project of persona.projects) {
    for (let index = 0; index < M41_NOTES_PER_PROJECT; index++) {
      const topic = word();
      const component = pick(COMPONENTS);
      const roll = next();
      const kind = roll < 0.2 ? "preference" : roll < 0.3 ? "decision" : "fact";
      const content =
        kind === "preference"
          ? `Keep the ${topic} ${component} ${pick(VALUES)} small and review them before merge.`
          : kind === "decision"
            ? `We decided the ${topic} ${component} moves its ${pick(VALUES)} to the ${pick(SINKS)} next quarter.`
            : `The ${topic} ${component} keeps its ${pick(VALUES)} in the ${pick(SINKS)} ${topic}-${index}.`;
      notes.push({
        id: hex(`${persona.seed}/bg/${project}/${index}`).slice(0, 12),
        project,
        kind,
        status: next() < 0.7 ? "verified" : "candidate",
        content,
      });
    }
    for (let index = 0; index < M41_PAST_SESSIONS_PER_PROJECT; index++)
      notes.push({
        id: hex(`${persona.seed}/past/${project}/${index}`).slice(0, 12),
        project,
        kind: "exchange",
        status: "verified",
        content: `Past session ${index + 1} in ${project}: reviewed the ${word()} ${pick(COMPONENTS)} and tidied its ${pick(VALUES)}.`,
      });
  }
  return notes;
}

/** Every note a persona's store is seeded with, background first, then the family's seeded items. */
export function seedSpec(persona) {
  const seeded = persona.seeded.flatMap((item) => {
    const evidence = {
      id: hex(`${persona.seed}/evidence/${item.key}`).slice(0, 12),
      project: item.project,
      kind: "exchange",
      status: "verified",
      content: `Past session in ${item.project}: settled the ${item.component} work.`,
    };
    const note = {
      id: m41SeededId(persona, item.key),
      project: item.project,
      kind: item.kind,
      status: item.status,
      content: item.content,
      ...(item.when ? { when: item.when, steps: item.steps, evidence: [evidence.id] } : {}),
    };
    return item.when ? [evidence, note] : [note];
  });
  return [...backgroundNotes(persona), ...seeded];
}

/** Write a persona's seeded store at `path` (a fresh SQLite file), through the long-term memory's one write path. */
export async function seedPersonaStore(path, persona) {
  const stores = await createSqliteMemoryStores({ path });
  try {
    const writers = new Map();
    for (const note of seedSpec(persona)) {
      let writer = writers.get(note.project);
      if (!writer) {
        const memory = createMemory({
          tenantId: persona.id,
          resourceId: `projects/${m41ProjectId(note.project)}`,
          threadId: "default",
          ...stores,
        });
        writer = createLongTermMemory({ memory, vectorStore: stores.vectorStore, consolidate: false });
        writers.set(note.project, writer);
      }
      await writer.remember(
        {
          id: note.id,
          kind: note.kind,
          content: note.content,
          scope: "project",
          ...(note.when ? { when: note.when, steps: note.steps, evidence: note.evidence } : {}),
        },
        note.status === "candidate" ? { status: "candidate", generatedBy: "rehearsal" } : {},
      );
    }
  } finally {
    await stores.close();
  }
}

const specHash = (persona) => hex(JSON.stringify(seedSpec(persona)));

/** The store index: the generator version and every persona's seed-spec hash, per family. */
export function m41StoreIndex() {
  const families = Object.fromEntries(
    M41_FAMILIES.map((family) => [
      family,
      Object.fromEntries(m41PersonaIds(family).map((id, index) => [id, specHash(createM41Persona(family, index))])),
    ]),
  );
  return {
    version: M41_STORE_VERSION,
    notesPerProject: M41_NOTES_PER_PROJECT,
    pastSessionsPerProject: M41_PAST_SESSIONS_PER_PROJECT,
    projects: 8,
    spec: "backgroundNotes + the family's seeded items (scale: two procedures with an evidence exchange each, two facts), written verified unless a background note draws candidate (Rehearsal-written); seeded ids sort last (fff…) so the full 600-token rules block holds background notes only",
    families,
  };
}

/** The pinned index; refuses a generator whose output moved (re-pin only by a criteria amendment). */
export function assertM41StoreIndex() {
  const pinned = JSON.parse(readFileSync(M41_STORE_INDEX, "utf8"));
  if (JSON.stringify(pinned) !== JSON.stringify(m41StoreIndex()))
    throw new Error("M41Store: the seeded-store generator no longer matches m41-store-index.json");
  return pinned;
}

if (import.meta.main && process.argv.includes("--write-index")) {
  writeFileSync(M41_STORE_INDEX, `${JSON.stringify(m41StoreIndex(), null, 2)}\n`);
  console.log(`wrote ${M41_STORE_INDEX.pathname}`);
}
