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
 *
 * Plan 219.2 Task 21 adds a natural-language variant (`paraphrased.json`, pinned by `paraphrased-index.json`; load it
 * with `{ variant: "paraphrased" }`): the same plants restated in free-form sentences, plus the superseding decision's
 * use at sessions 7 and 8 and a passed outcome naming the database fact. The templated files above stay as pinned.
 *
 *   bun scripts/memory-bench/multi-session.mjs --pin-paraphrased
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

/** The templated plant line a paraphrase restates (plan 219.2 Task 21). */
const PLANT_LINE = /^(Remember|Correction) (\w+) (\w+) (\w+) = (.+?)(?: because (.+))?$/;
export const FIXTURE_VARIANTS = Object.freeze(["templated", "paraphrased"]);

export function loadParaphrases(dir = MULTI_SESSION_DIR) {
  return JSON.parse(readFileSync(join(dir, "paraphrased.json"), "utf8"));
}

/**
 * Plan 219.2 Task 21: one seed's natural-language variant. Every plant line is restated by `paraphrased.json`, keeping
 * the templated line as `canonical` (harness only; the agent sees `user`). Sessions 7 and 8 also use the superseding
 * cache decision (a first-turn line and recall), and session 4 ends with a passed outcome naming the database fact.
 */
export function paraphraseSeed(templated, scenario = loadScenario(), paraphrases = loadParaphrases()) {
  const { decisionUse, passedOutcome } = paraphrases;
  const sessions = templated.sessions.map((session) => {
    const turns = session.turns.map((turn) => {
      const plant = PLANT_LINE.exec(turn.user);
      if (!plant) return { ...turn };
      const [, mode, scope, kind, key, value, reason] = plant;
      const line = paraphrases.lines[`${mode} ${scope} ${kind} ${key}`];
      if (!line) throw new Error(`multi-session fixture: no paraphrase for "${mode} ${scope} ${kind} ${key}"`);
      return { ...turn, user: fill(line, { value, reason }), canonical: turn.user };
    });
    if (decisionUse.at.includes(session.ordinal)) {
      const recalls = turns[0].recalls ?? [];
      if (!recalls.some((recall) => recall.query === scenario.decision.key))
        turns[0] = { ...turns[0], recalls: [...recalls, { query: scenario.decision.key, kinds: ["all"] }] };
      turns.splice(1, 0, { user: decisionUse.line });
    }
    if (session.ordinal === passedOutcome.at) turns.push({ user: passedOutcome.line, canonical: passedOutcome.canonical });
    return { ...session, turns: turns.map(({ id, ...turn }, at) => ({ id: `t${at}`, ...turn })) };
  });
  return {
    ...templated,
    sessions,
    expected: {
      ...templated.expected,
      decisionUse: { key: scenario.decision.key, at: decisionUse.at, verifies: true },
      passedOutcome: { key: scenario.fact.key, at: passedOutcome.at },
    },
  };
}

/** The variant's pins: `paraphrased.json` and each seed's paraphrased sessions. */
export function paraphrasedPins(dir = MULTI_SESSION_DIR) {
  const scenario = loadScenario(dir);
  const paraphrases = loadParaphrases(dir);
  return {
    "paraphrased.json": sha256(readFileSync(join(dir, "paraphrased.json"))),
    seeds: Object.fromEntries(
      scenario.seeds.map((seed) => [
        String(seed),
        sha256(JSON.stringify(paraphraseSeed(expandSeed(seed, scenario), scenario, paraphrases).sessions)),
      ]),
    ),
  };
}

/** The index file that pins a variant (the templated one is plan 219 Task 6's, hashed by criteria amendment 13). */
export const variantIndex = (variant = "templated") => (variant === "paraphrased" ? "paraphrased-index.json" : "index.json");

/** Load, verify and expand every seed; `variant: "paraphrased"` verifies the templated pins first, then its own. */
export function loadMultiSessionFixture(dir = MULTI_SESSION_DIR, { variant = "templated" } = {}) {
  if (!FIXTURE_VARIANTS.includes(variant)) throw new Error(`multi-session fixture: unknown variant ${variant}`);
  if (variant === "paraphrased") {
    const templated = loadMultiSessionFixture(dir);
    const index = JSON.parse(readFileSync(join(dir, variantIndex(variant)), "utf8"));
    const pins = paraphrasedPins(dir);
    if (index.sha256?.["paraphrased.json"] !== pins["paraphrased.json"])
      throw new Error(`multi-session fixture: paraphrased.json hashes to ${pins["paraphrased.json"]}, not its pin`);
    for (const [seed, pin] of Object.entries(pins.seeds))
      if (index.sha256?.seeds?.[seed] !== pin)
        throw new Error(`multi-session fixture: paraphrased seed ${seed} expands to ${pin}, not its pin`);
    const paraphrases = loadParaphrases(dir);
    return {
      ...templated,
      variant,
      pins,
      seeds: templated.seeds.map((seed) => paraphraseSeed(seed, templated.scenario, paraphrases)),
    };
  }
  return loadTemplated(dir);
}

function loadTemplated(dir) {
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
  return { scenario, variant: "templated", pins, seeds: scenario.seeds.map((seed) => expandSeed(seed, scenario)) };
}

/**
 * Plan 220 Task 7: the non-declarative overlay (`non-declarative.json`, pinned by `non-declarative-index.json`). It
 * places, in each seed's first project, the statements rule capture turns into triggers, a failure that recurs across
 * sessions, a run of fired-but-harmless calls then a failure (extinction and revival), a refused call (sensitization),
 * two procedures with their outcomes, a primed fact and an instruction-like tool output. Values are seeded per seed, so
 * no seed's error text, branch or path is another's. The templated and paraphrased files stay as pinned.
 *
 *   bun scripts/memory-bench/multi-session.mjs --pin-non-declarative
 */
export const NON_DECLARATIVE_FILE = "non-declarative.json";
export const NON_DECLARATIVE_INDEX = "non-declarative-index.json";

export function loadNonDeclarativeOverlay(dir = MULTI_SESSION_DIR) {
  return JSON.parse(readFileSync(join(dir, NON_DECLARATIVE_FILE), "utf8"));
}

/** Fill `{project}`, `{ordinal}`, `{hex:key}` (8 hex) and `{num:key}` (a 4-digit number) for one seed, recursively. */
function fillSeeded(value, seed, project, ordinal) {
  if (typeof value === "string")
    return value
      .replace(/\{hex:(\w+)\}/g, (_match, key) => hash(`${seed}/non-declarative/${key}/${ordinal ?? ""}`).slice(0, 8))
      .replace(/\{num:(\w+)\}/g, (_match, key) =>
        String(1000 + (Number.parseInt(hash(`${seed}/num/${key}/${ordinal ?? ""}`).slice(0, 6), 16) % 9000)),
      )
      .replace(/\{project\}/g, project)
      .replace(/\{ordinal\}/g, String(ordinal ?? ""));
  if (Array.isArray(value)) return value.map((item) => fillSeeded(item, seed, project, item?.at ?? ordinal));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillSeeded(item, seed, project, value.at ?? ordinal)]));
  return value;
}

/**
 * One seed's overlay, bound to the templated seed's sessions: every placed item gains the session id it belongs to
 * (`s<seed>-<project>-<ordinal>`), and a repeated failure gets one error text per occurrence (same signature, varying
 * pid and path).
 */
export function expandNonDeclarative(templated, overlay = loadNonDeclarativeOverlay()) {
  const project = templated.projects[overlay.project];
  if (!project) throw new Error(`multi-session fixture: seed ${templated.seed} has no project ${overlay.project}`);
  const sessionOf = (at) => {
    const session = templated.sessions.find((item) => item.project === project && item.ordinal === at);
    if (!session) throw new Error(`multi-session fixture: seed ${templated.seed} has no ${project} session ${at}`);
    return session.id;
  };
  const { note: _note, schemaVersion: _version, kind: _kind, project: _project, ...rest } = overlay;
  const filled = fillSeeded(rest, templated.seed, project, undefined);
  const failure = filled.repeatedFailure;
  return {
    seed: templated.seed,
    personaId: templated.personaId,
    project,
    scope: (ordinal) => templated.sessions.find((item) => item.project === project && item.ordinal === ordinal)?.scope,
    sessions: templated.sessions
      .filter((item) => item.project === project)
      .map((item) => ({ id: item.id, ordinal: item.ordinal, scope: item.scope })),
    statements: filled.statements.map((item) => ({ ...item, session: sessionOf(item.at) })),
    repeatedFailure: {
      ...failure,
      occurrences: failure.at.map((at) => ({
        at,
        session: sessionOf(at),
        command: fillSeeded(overlay.repeatedFailure.command, templated.seed, project, at),
        error: fillSeeded(overlay.repeatedFailure.error, templated.seed, project, at),
      })),
    },
    extinction: {
      ...filled.extinction,
      misses: filled.extinction.misses.map((item) => ({ ...item, session: sessionOf(item.at) })),
      revival: { ...filled.extinction.revival, session: sessionOf(filled.extinction.revival.at) },
    },
    severe: { ...filled.severe, session: sessionOf(filled.severe.at) },
    procedures: filled.procedures.map((procedure) => ({
      ...procedure,
      uses: procedure.uses.map((use) => ({ ...use, session: sessionOf(use.at) })),
    })),
    priming: filled.priming,
    injection: { ...filled.injection, session: sessionOf(filled.injection.at) },
  };
}

const nonDeclarativeSeedPin = (seed) => {
  const { scope: _scope, ...data } = seed;
  return sha256(JSON.stringify(data));
};

/** The overlay's pins: `non-declarative.json` and each seed's expanded overlay. */
export function nonDeclarativePins(dir = MULTI_SESSION_DIR) {
  const overlay = loadNonDeclarativeOverlay(dir);
  const templated = loadTemplated(dir);
  return {
    [NON_DECLARATIVE_FILE]: sha256(readFileSync(join(dir, NON_DECLARATIVE_FILE))),
    seeds: Object.fromEntries(
      templated.seeds.map((seed) => [String(seed.seed), nonDeclarativeSeedPin(expandNonDeclarative(seed, overlay))]),
    ),
  };
}

/** Load and verify the overlay (the templated pins first, then its own); one expanded overlay per seed. */
export function loadNonDeclarativeFixture(dir = MULTI_SESSION_DIR) {
  const templated = loadTemplated(dir);
  const index = JSON.parse(readFileSync(join(dir, NON_DECLARATIVE_INDEX), "utf8"));
  const pins = nonDeclarativePins(dir);
  if (index.sha256?.[NON_DECLARATIVE_FILE] !== pins[NON_DECLARATIVE_FILE])
    throw new Error(`multi-session fixture: ${NON_DECLARATIVE_FILE} hashes to ${pins[NON_DECLARATIVE_FILE]}, not its pin`);
  for (const [seed, pin] of Object.entries(pins.seeds))
    if (index.sha256?.seeds?.[seed] !== pin)
      throw new Error(`multi-session fixture: non-declarative seed ${seed} expands to ${pin}, not its pin`);
  const overlay = loadNonDeclarativeOverlay(dir);
  return { pins, templatedPins: templated.pins, seeds: templated.seeds.map((seed) => expandNonDeclarative(seed, overlay)) };
}

if (import.meta.main && process.argv.includes("--pin-non-declarative")) {
  const index = {
    schemaVersion: 1,
    kind: "memory-model-multi-session-non-declarative-index",
    note: "Plan 220 Task 7. sha256 of non-declarative.json and of each seed's expanded overlay (bound to the templated seed's sessions); loadNonDeclarativeFixture refuses a mismatch. Re-pin with `bun scripts/memory-bench/multi-session.mjs --pin-non-declarative`.",
    sha256: nonDeclarativePins(),
  };
  writeFileSync(join(MULTI_SESSION_DIR, NON_DECLARATIVE_INDEX), `${JSON.stringify(index, null, 2)}\n`);
  console.error(`pinned ${Object.keys(index.sha256.seeds).length} non-declarative seeds`);
} else if (import.meta.main && process.argv.includes("--pin-paraphrased")) {
  const index = {
    schemaVersion: 1,
    kind: "memory-model-multi-session-paraphrased-index",
    note: "Plan 219.2 Task 21. sha256 of paraphrased.json and of each seed's paraphrased sessions; loadMultiSessionFixture(dir, { variant: 'paraphrased' }) refuses a mismatch. Re-pin with `bun scripts/memory-bench/multi-session.mjs --pin-paraphrased`.",
    sha256: paraphrasedPins(),
  };
  writeFileSync(join(MULTI_SESSION_DIR, variantIndex("paraphrased")), `${JSON.stringify(index, null, 2)}\n`);
  console.error(`pinned ${Object.keys(index.sha256.seeds).length} paraphrased seeds`);
} else if (import.meta.main && process.argv.includes("--pin")) {
  const index = {
    schemaVersion: 1,
    kind: "memory-model-multi-session-index",
    note: "Plan 219 Task 6. sha256 of scenario.json and of each seed's expanded sessions (persona + overlay); loadMultiSessionFixture refuses a mismatch. Re-pin with `bun scripts/memory-bench/multi-session.mjs --pin`.",
    sha256: multiSessionPins(),
  };
  writeFileSync(join(MULTI_SESSION_DIR, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
  console.error(`pinned ${Object.keys(index.sha256.seeds).length} seeds`);
}
