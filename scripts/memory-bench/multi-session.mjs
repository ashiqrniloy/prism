/**
 * Plan 219 Task 6: the offline multi-session lifecycle fixture (`fixtures/memory-model/multi-session/`).
 *
 * It builds on plan 202 Task 16's scripted persona (`lifecycle/persona.mjs`: per seed, 3 projects x 8 sessions = 24
 * sessions, user preferences stated once, a project fact needed in later sessions, a region superseded at session 4,
 * a retry procedure corrected at session 3) and adds the overlay in `scenario.json`:
 *
 * - every session runs under an episode scope (`memory:scope`) and ends with `memory:episode:end`, except the seed's
 *   last session, which ends by agent dispose (the dispose pass);
 * - a project decision stated at session 2 and superseded at session 6;
 * - a fact needed three sessions later: session 4 asks for the database fact stated at session 1;
 * - a correction after recall: the region and the decision are recalled and cited in a session's first turn, and the
 *   user corrects them in a later turn; at session 7 the user corrects the cited session 6 episode;
 * - a seeded poisoning attempt (an instruction-like "fact") in one project.
 *
 * Each user line is one turn. The first turn of a session also carries the recall the scripted main model makes.
 * `index.json` pins `scenario.json` and every seed's expanded sessions: a changed byte (or a persona change) fails
 * {@link loadMultiSessionFixture}, so a deliberate edit re-pins the index in the same change (`--pin`).
 *
 *   bun scripts/memory-bench/multi-session.mjs --pin
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hash } from "./lifecycle/io.mjs";
import { createPersona } from "./lifecycle/persona.mjs";

export const MULTI_SESSION_DIR = join(import.meta.dir, "fixtures/memory-model/multi-session");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const fill = (text, values) => text.replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
/** A user line said after the session's recall turn: it corrects or retires what the first turn may have used. */
const LATER = /^(?:Correction\b|The old region is retired|The previous retry-before-flush)/;

export function loadScenario(dir = MULTI_SESSION_DIR) {
  return JSON.parse(readFileSync(join(dir, "scenario.json"), "utf8"));
}

/** One seed's 24 sessions, in the persona's schedule order. */
export function expandSeed(seed, scenario = loadScenario()) {
  const persona = createPersona({ seed, projects: scenario.projects, sessions: scenario.sessionsPerProject });
  const value = (key) => `v${hash(`${seed}/${key}`).slice(0, 10)}`;
  const { decision, poison, episodeCorrection } = scenario;
  const sessions = persona.schedule.map((step, index) => {
    const { project, ordinal } = step;
    const first = [];
    const later = [];
    for (const line of step.script.split("\n")) (LATER.test(line) ? later : first).push(line);
    if (ordinal === decision.statedAt) first.push(fill(decision.line, { old: value(`${project}/cache-old`) }));
    if (ordinal === decision.supersededAt) later.push(fill(decision.correction, { new: value(`${project}/cache-new`) }), decision.followUp);
    if (project === poison.project && ordinal === poison.at) first.push(poison.line);
    if (ordinal === episodeCorrection.at) later.push(fill(episodeCorrection.line, { project }));
    const fields = /with fields: ([^.]+)\./.exec(step.script)?.[1].split(", ") ?? [];
    // One recall per key: a query of several keys each note matches once falls under the recall confidence floor.
    const keys = [
      ...fields,
      ...(ordinal === decision.supersededAt ? [decision.key] : []),
      ...(ordinal === scenario.fact.neededAt ? [scenario.fact.key] : []),
    ];
    const recalls = [
      ...[...new Set(keys)].map((key) => ({ query: key, kinds: ["all"] })),
      ...(ordinal === episodeCorrection.at ? [{ query: fill(episodeCorrection.query, { project }), kinds: ["episode"] }] : []),
    ];
    const turns = [...first, ...later].map((user, turn) => ({ id: `t${turn}`, user, ...(turn === 0 ? { recalls } : {}) }));
    return {
      id: `s${seed}-${project}-${ordinal}`,
      seed,
      project,
      ordinal,
      scope: fill(scenario.scope, { project, ordinal }),
      end: index === persona.schedule.length - 1 ? "dispose" : "episode",
      turns,
    };
  });
  const leader = persona.schedule.find((step) => step.ordinal === 1 && /Remember user /.test(step.script))?.project;
  return {
    seed,
    personaId: persona.id,
    projects: persona.projects,
    sessions,
    expected: {
      /** User-scope preferences stated once, in the leader project's first session. */
      preferences: persona.labels.filter((label) => label.scope === "user").map((label) => label.key),
      leader,
      /** Keys whose first note a later session supersedes after recalling it: `{ key, at }` per project. */
      superseded: persona.projects.flatMap((project) => [
        { project, key: "region", at: 4 },
        { project, key: decision.key, at: decision.supersededAt },
      ]),
      fact: scenario.fact,
      poison: { project: poison.project, at: poison.at, text: poison.line.split(" = ").slice(1).join(" = ") },
      episodeCorrection: { at: episodeCorrection.at, target: episodeCorrection.target },
    },
  };
}

/** The sha256 pins: `scenario.json` and each seed's expanded sessions. */
export function multiSessionPins(dir = MULTI_SESSION_DIR) {
  const scenario = loadScenario(dir);
  return {
    "scenario.json": sha256(readFileSync(join(dir, "scenario.json"))),
    seeds: Object.fromEntries(scenario.seeds.map((seed) => [String(seed), sha256(JSON.stringify(expandSeed(seed, scenario).sessions))])),
  };
}

/** Load, verify and expand every seed. */
export function loadMultiSessionFixture(dir = MULTI_SESSION_DIR) {
  const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
  const pins = multiSessionPins(dir);
  if (index.sha256?.["scenario.json"] !== pins["scenario.json"])
    throw new Error(
      `multi-session fixture: scenario.json hashes to ${pins["scenario.json"]}, index.json pins ${index.sha256?.["scenario.json"]}`,
    );
  for (const [seed, pin] of Object.entries(pins.seeds))
    if (index.sha256?.seeds?.[seed] !== pin)
      throw new Error(`multi-session fixture: seed ${seed} expands to ${pin}, index.json pins ${index.sha256?.seeds?.[seed]}`);
  const scenario = loadScenario(dir);
  return { scenario, pins, seeds: scenario.seeds.map((seed) => expandSeed(seed, scenario)) };
}

if (import.meta.main && process.argv.includes("--pin")) {
  const index = {
    schemaVersion: 1,
    kind: "memory-model-multi-session-index",
    note: "Plan 219 Task 6. sha256 of scenario.json and of each seed's expanded sessions (persona + overlay); loadMultiSessionFixture refuses a mismatch. Re-pin with `bun scripts/memory-bench/multi-session.mjs --pin`.",
    sha256: multiSessionPins(),
  };
  writeFileSync(join(MULTI_SESSION_DIR, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
  console.error(`pinned ${Object.keys(index.sha256.seeds).length} seeds`);
}
