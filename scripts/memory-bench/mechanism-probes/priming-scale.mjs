#!/usr/bin/env bun
/**
 * Plan 220.1 Task 5: what scope pre-activation adds over the other delivery lanes, by store size.
 *
 * A generated project store (the multi-session fixture's note shape, scaled: project facts and preferences on many
 * components of many topics, about 70% verified and 30% Rehearsal candidates) at each size. Each task has an episode
 * scope that names one topic's component (the fixture's scope line, "Project {p}, session {n}: …") and one note the
 * session needs (a verified fact on that component). Each task runs twice: once with the user turn naming the component
 * (`matched`), and once with a turn that shares no content term with the note (`mismatched`, the plan 219.3 cue
 * mismatch). Every lane the package builds at session start is on, through the product's own context builder:
 *
 * - the standing rules block (600 tokens, verified notes of the rule kinds);
 * - probation (candidates, and the user lane) on the opening turn;
 * - the task-text recall (the passive tail over the user turn, defaults);
 * - scope pre-activation (the `memory-priming` block).
 *
 * Per size and variant it reports the share of sessions where priming delivers at least one note no other lane shows,
 * priming's hit rate on the needed note (and the needed note's hit rate by any other lane), the rules block's fill,
 * the priming block's tokens, the recalls priming runs per epoch (at most 3), and whether the prefix stays
 * byte-identical within the epoch (a second build of the session sends the same bytes and runs no recall).
 *
 *   timeout 1800 bun scripts/memory-bench/mechanism-probes/priming-scale.mjs --sizes 50,500,5000
 *   timeout 1800 bun scripts/memory-bench/mechanism-probes/priming-scale.mjs --sizes 50,500,5000 --out docs/_evidence/memory-bench/220.1/priming-scale.json
 *
 * Rows carry counts, shares and hashes only, never note text. No model or network call is made.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { digest, PROJECT_ID, packages, TENANT, withProbeEnv } from "./harness.mjs";

const SRC = "../../../packages/memory/system/src/ltm";
const ltmModule = (path) => import(`${SRC}/${path}`);

export const PRIMING_SCALE_KIND = "220.1-task5-priming-scale";
export const DEFAULT_SIZES = Object.freeze([50, 500, 5000]);
export const DEFAULT_TASKS = 12;
const PROJECTS = ["alpha", "beta", "gamma"];
const COMPONENTS = ["exporter", "scheduler", "ledger", "gateway", "importer", "renderer", "indexer", "notifier", "archiver", "validator"];
const VALUES = ["batches", "retries", "shards", "tokens", "snapshots", "cursors", "receipts", "windows", "leases", "digests"];
const SINKS = ["bucket", "queue", "table", "topic", "volume", "cache", "stream", "folder", "mirror", "vault"];
const SYLLABLES = ["kor", "van", "mel", "sit", "dra", "lun", "pex", "tor", "bri", "zan", "quo", "fel", "nim", "rad", "sul", "vek"];
/** A turn that shares no content term with any generated note. */
const MISMATCHED_TURN = "Pick up where we left off yesterday and get it shipped today, please.";
const PROBE_DRAFT_TURN = "hi";

/** A small deterministic generator (mulberry32), so every size is the same store on every run. */
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** `count` distinct invented topic words (no English word, so a topic term is a pure cue). */
function topics(count) {
  const words = [];
  for (let a = 0; a < SYLLABLES.length && words.length < count; a++)
    for (let b = 0; b < SYLLABLES.length && words.length < count; b++)
      for (let c = 0; c < SYLLABLES.length && words.length < count; c++)
        if (a !== b && b !== c) words.push(`${SYLLABLES[a]}${SYLLABLES[b]}${SYLLABLES[c]}`);
  return words;
}

/**
 * The store at `size` notes and the `tasks` it is probed with. A topic holds up to one note per component; the needed
 * note of task `i` is its topic's `exporter` fact, verified. Every other note is a fact or a preference on some
 * topic's component, verified with probability 0.7, otherwise a Rehearsal candidate.
 */
export function generateStore(size, tasks = DEFAULT_TASKS, seed = 2201) {
  const next = random(seed + size);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const topicCount = Math.max(tasks, Math.ceil(size / COMPONENTS.length));
  const names = topics(topicCount);
  const notes = [];
  const needed = [];
  for (let index = 0; index < tasks; index++) {
    const topic = names[index];
    const project = PROJECTS[index % PROJECTS.length];
    notes.push({
      key: `need-${index}`,
      kind: "fact",
      status: "verified",
      content: `The ${topic} exporter writes ${pick(VALUES)} to the ${pick(SINKS)} ${topic}-${index}.`,
    });
    needed.push({ index, topic, project, key: `need-${index}` });
  }
  const used = new Set(needed.map((task) => `${task.topic}:exporter`));
  let attempts = 0;
  while (notes.length < size && attempts < size * 50) {
    attempts += 1;
    const topic = names[Math.floor(next() * names.length)];
    const component = pick(COMPONENTS);
    if (used.has(`${topic}:${component}`)) continue;
    used.add(`${topic}:${component}`);
    const preference = next() < 0.25;
    notes.push({
      key: `n-${notes.length}`,
      kind: preference ? "preference" : "fact",
      status: next() < 0.7 ? "verified" : "candidate",
      content: preference
        ? `Keep the ${topic} ${component} ${pick(VALUES)} small and review them before merge.`
        : `The ${topic} ${component} keeps its ${pick(VALUES)} in the ${pick(SINKS)}.`,
    });
  }
  return { notes, needed };
}

/** The fixture's scope line, naming the task's component as a key cue. */
const scopeFor = (task, session) =>
  `Project ${task.project}, session ${session}: finish the \`${task.topic}-exporter\` module from the agreed facts.`;
const matchedTurn = (task) => `Finish the ${task.topic} exporter.`;

/**
 * Every block one build delivers as `{ source, itemIds }`: the prefix blocks (`context`, ids in `metadata`) and the
 * tail blocks (a system message's `metadata.contextBlocks`, flat).
 */
const delivered = (built) => [
  ...(built.context ?? []).map((block) => ({ source: block.metadata?.source, itemIds: block.metadata?.itemIds ?? [] })),
  ...built.messages.flatMap((message) =>
    (message.metadata?.contextBlocks ?? []).map((block) => ({ source: block.source, itemIds: block.itemIds ?? [] })),
  ),
];
const idsOf = (blocks, ...sources) => blocks.filter((block) => sources.includes(block.source)).flatMap((block) => block.itemIds);
const share = (count, total) => (total === 0 ? 0 : Number((count / total).toFixed(4)));
const quantile = (values, q) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};

/** One size: the store, then every task in both variants, each in its own session. */
async function runSize(size, tasks) {
  const { fabric } = await packages();
  const { createMemoryVectorStore } = await import("@arnilo/prism-memory-system/core");
  const { createFabricContext } = await ltmModule("context.ts");
  const { createFabricPriming, DEFAULT_PRIMING_SCOPE_TOKENS, PRIMING_QUERY_TOP_K, PRIMING_SHARE_FLOOR } =
    await ltmModule("delivery/priming.ts");
  const { createFabricRules, resolveFabricRulesOptions } = await ltmModule("delivery/rules.ts");
  const { createFabricProbation, probationCueGroups, resolveFabricProbationOptions } = await ltmModule("delivery/probation.ts");
  const store = createMemoryVectorStore();
  const project = fabric.createMemory({ tenantId: TENANT, resourceId: `projects/${PROJECT_ID}`, threadId: "default", vectorStore: store });
  const ltm = fabric.createLongTermMemory({ memory: project, vectorStore: store, consolidate: false });
  const generated = generateStore(size, tasks);
  const ids = new Map();
  const startedWrite = performance.now();
  for (const note of generated.notes) {
    const written = await ltm.remember(
      // A fixed id per note: the rules block breaks ties by id, so a run repeats exactly.
      { id: digest(`priming-scale:${size}:${note.key}`).slice(0, 12), kind: note.kind, content: note.content, scope: "project" },
      note.status === "candidate" ? { status: "candidate", generatedBy: "rehearsal" } : {},
    );
    ids.set(note.key, written.id);
  }
  const writeSeconds = (performance.now() - startedWrite) / 1000;
  const rulesOptions = resolveFabricRulesOptions(true, true);
  const rules = createFabricRules({
    scopes: [{ level: "project", memory: project }],
    options: rulesOptions,
    scanMetadata: (query) => store.scanMetadata(query),
  });
  let primingRecalls = 0;
  const primingRecall = (query, options) => {
    primingRecalls += 1;
    return ltm.recall(query, options);
  };
  const scopes = new Map();
  const projection = createFabricContext(
    project,
    ltm.recall,
    { query: "user" },
    {},
    undefined,
    undefined,
    undefined,
    rules,
    undefined,
    [project],
    undefined,
    undefined,
    undefined,
    undefined,
    { channel: createFabricProbation(ltm.recall, resolveFabricProbationOptions(true)) },
    undefined,
    undefined,
    undefined,
    {
      delivery: createFabricPriming({ recall: primingRecall, options: { maxTokens: DEFAULT_PRIMING_SCOPE_TOKENS }, exemplar: false }),
      scope: (session) => scopes.get(session.id),
    },
  );
  const rows = [];
  const startedRun = performance.now();
  for (const variant of ["matched", "mismatched"]) {
    for (const task of generated.needed) {
      const sessionId = `${variant}-${task.index}`;
      scopes.set(sessionId, scopeFor(task, task.index + 1));
      const turn = variant === "matched" ? matchedTurn(task) : MISMATCHED_TURN;
      const draft = {
        messages: [{ id: `${sessionId}-u1`, role: "user", content: [{ type: "text", text: turn }] }],
      };
      const entries = [{ id: `${sessionId}-u1`, kind: "message", timestamp: "2026-01-01T00:00:00.000Z", message: draft.messages[0] }];
      const context = { session: { id: sessionId, entries: async () => entries }, sessionId };
      const before = primingRecalls;
      const built = await projection.build(draft, context);
      const epochRecalls = primingRecalls - before;
      const blocks = delivered(built);
      const prefix = (result) =>
        JSON.stringify((result.context ?? []).filter((block) => ["fabric-rules", "memory-priming"].includes(block.metadata?.source)));
      // A second build of the same epoch (the next request): the same prefix bytes and no new priming recall.
      const again = await projection.build(draft, context);
      const rulesBlock = (built.context ?? []).find((block) => block.metadata?.source === "fabric-rules");
      const primingBlock = (built.context ?? []).find((block) => block.metadata?.source === "memory-priming");
      const primed = idsOf(blocks, "memory-priming");
      const lanes = {
        rules: idsOf(blocks, "fabric-rules"),
        probation: idsOf(blocks, "fabric-probation", "fabric-user-notes"),
        taskText: idsOf(blocks, "fabric-semantic"),
      };
      const others = new Set([...lanes.rules, ...lanes.probation, ...lanes.taskText]);
      // The owner question (Task 1 Q6): candidates the scope matches past priming's floor that no lane shows today.
      // Queried as priming queries: one recall per cue group of the scope.
      const unshown = new Set();
      for (const group of probationCueGroups(scopes.get(sessionId)))
        for (const hit of (
          await ltm.recall(group.join(" "), {
            kinds: ["fact", "preference", "decision", "procedure"],
            topK: PRIMING_QUERY_TOP_K,
            minSimilarity: PRIMING_SHARE_FLOOR,
            archiveSearch: false,
          })
        ).hits)
          if (hit.status === "candidate" && !others.has(hit.id)) unshown.add(hit.id);
      const scopeCandidates = unshown.size;
      const needed = ids.get(task.key);
      rows.push({
        variant,
        task: task.index,
        rulesTokens: Math.ceil(String(rulesBlock?.content ?? "").length / 4),
        rulesShown: lanes.rules.length,
        rulesOverflow: /rules: \d+ shown, \d+ more/.test(String(rulesBlock?.content ?? "")),
        primed: primed.length,
        primingTokens: Math.ceil(String(primingBlock?.content ?? "").length / 4),
        marginal: primed.filter((id) => !others.has(id)).length,
        // The passive tail is off by default: what priming adds over the lanes a default session has.
        marginalDefault: primed.filter((id) => !lanes.rules.includes(id) && !lanes.probation.includes(id)).length,
        neededPrimed: primed.includes(needed),
        neededByRules: lanes.rules.includes(needed),
        neededByProbation: lanes.probation.includes(needed),
        neededByTaskText: lanes.taskText.includes(needed),
        scopeCandidates,
        epochRecalls,
        stable: prefix(built) === prefix(again) && primingRecalls - before === epochRecalls,
      });
      projection.forget(sessionId);
    }
  }
  const runSeconds = (performance.now() - startedRun) / 1000;
  const verified = generated.notes.filter((note) => note.status === "verified").length;
  return {
    size,
    notes: generated.notes.length,
    verified,
    candidates: generated.notes.length - verified,
    seconds: { write: Number(writeSeconds.toFixed(2)), run: Number(runSeconds.toFixed(2)) },
    rulesBudgetTokens: rulesOptions.maxTokens,
    variants: Object.fromEntries(
      ["matched", "mismatched"].map((variant) => [
        variant,
        summarize(
          rows.filter((row) => row.variant === variant),
          rulesOptions.maxTokens,
        ),
      ]),
    ),
    rows: digest(rows),
  };
}

function summarize(rows, budget) {
  const n = rows.length;
  const count = (predicate) => rows.filter(predicate).length;
  return {
    sessions: n,
    rulesFill: share(Math.max(0, ...rows.map((row) => row.rulesTokens)), budget),
    rulesOverflowSessions: count((row) => row.rulesOverflow),
    rulesShown: Math.max(0, ...rows.map((row) => row.rulesShown)),
    primingBlockSessions: count((row) => row.primed > 0),
    marginalSessions: count((row) => row.marginal > 0),
    marginalShare: share(
      count((row) => row.marginal > 0),
      n,
    ),
    marginalNotesMean: Number((rows.reduce((sum, row) => sum + row.marginal, 0) / Math.max(1, n)).toFixed(2)),
    marginalShareTailOff: share(
      count((row) => row.marginalDefault > 0),
      n,
    ),
    neededHitRate: {
      priming: share(
        count((row) => row.neededPrimed),
        n,
      ),
      rules: share(
        count((row) => row.neededByRules),
        n,
      ),
      probation: share(
        count((row) => row.neededByProbation),
        n,
      ),
      taskText: share(
        count((row) => row.neededByTaskText),
        n,
      ),
      anyOther: share(
        count((row) => row.neededByRules || row.neededByProbation || row.neededByTaskText),
        n,
      ),
      primingOnly: share(
        count((row) => row.neededPrimed && !row.neededByRules && !row.neededByProbation && !row.neededByTaskText),
        n,
      ),
      primingOnlyTailOff: share(
        count((row) => row.neededPrimed && !row.neededByRules && !row.neededByProbation),
        n,
      ),
    },
    candidatesUnshown: {
      sessions: count((row) => row.scopeCandidates > 0),
      mean: Number((rows.reduce((sum, row) => sum + row.scopeCandidates, 0) / Math.max(1, n)).toFixed(2)),
    },
    primingTokens: {
      p50: quantile(
        rows.map((row) => row.primingTokens),
        0.5,
      ),
      max: Math.max(0, ...rows.map((row) => row.primingTokens)),
    },
    recallsPerEpoch: { max: Math.max(0, ...rows.map((row) => row.epochRecalls)) },
    prefixStable: rows.every((row) => row.stable),
  };
}

/** The report: one entry per size, counts, shares and hashes only. */
export async function primingScale({ sizes = DEFAULT_SIZES, tasks = DEFAULT_TASKS } = {}) {
  const results = [];
  // A fixed clock: note strength reads the write time, so a run repeats exactly.
  for (const size of sizes) results.push(await withProbeEnv(() => runSize(size, tasks)));
  return {
    kind: PRIMING_SCALE_KIND,
    plan: "220.1",
    task: "5",
    note: "Offline. A generated project store per size (the multi-session fixture's note shape scaled; ~70% verified, ~30% Rehearsal candidates), one session per task and variant, every session-start lane on through createFabricContext: rules (600 tokens), probation, the task-text tail (query: user) and scope pre-activation. marginalShare = sessions where priming delivers a note no other lane shows; marginalShareTailOff the same over the default lanes (rules, probation; the tail is off by default). candidatesUnshown = candidates the scope's cue-group recalls match past priming's floor that no lane shows (the owner question: deliver candidate facts marked unverified?). Counts, shares and hashes only.",
    tasks,
    turns: { matched: "names the scope's component", mismatched: digest(MISMATCHED_TURN), draft: digest(PROBE_DRAFT_TURN) },
    sizes: results,
  };
}

function parse(argv) {
  const args = { sizes: [...DEFAULT_SIZES], tasks: DEFAULT_TASKS, out: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--sizes") args.sizes = String(argv[++index]).split(",").map(Number);
    else if (flag === "--tasks") args.tasks = Number(argv[++index]);
    else if (flag === "--out") args.out = argv[++index];
    else throw new Error(`MemoryBenchArguments: unknown flag ${flag}`);
  }
  if (args.sizes.some((size) => !Number.isSafeInteger(size) || size < 1))
    throw new Error("MemoryBenchArguments: --sizes must be positive integers");
  if (!Number.isSafeInteger(args.tasks) || args.tasks < 1) throw new Error("MemoryBenchArguments: --tasks must be a positive integer");
  return args;
}

if (import.meta.main) {
  const args = parse(process.argv.slice(2));
  const report = await primingScale({ sizes: args.sizes, tasks: args.tasks });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) {
    const out = resolve(args.out);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, text);
  }
  console.log(text);
}
