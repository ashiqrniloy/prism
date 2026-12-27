/** biome-ignore-all lint/suspicious/noTemplateCurlyInString: Literal TypeScript source patterns must not interpolate. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const om = "packages/memory/system/src/session/";
const fabric = "packages/memory/system/src/ltm/";
// Process-local historical experiments. Package files and public config stay unchanged.
export const VARIANT_PATHS = {
  "fabric.stem=off": ["packages/memory/core/src/lexical.ts"],
  "fabric.multiQuery=off": [`${fabric}tools.ts`],
  ...Object.fromEntries([600, 1200, 2400].map((budget) => [`fabric.snippetBudget=${budget}`, [`${fabric}tools.ts`]])),
  // 188.8's passive delivery rule (whole notes, 600 tokens, top 3, similarity 0.35) so the held-out
  // baseline reproduces 188.8 post-fix instead of the 4000/12/0.2 delivery 188.9 Task 5 shipped.
  "fabric.delivery=188.8": [`${fabric}config.ts`, `${fabric}context.ts`],
  // Plan 219.1 Task 3 moved the keys weight from SQLite's FTS5 bm25() into the shared BM25F scorer's defaults.
  "fabric.keyWeight=off": ["packages/memory/core/src/sqlite/index.ts", "packages/memory/core/src/scoring.ts"],
  // Plan 218.4 Task 3 removed `workers/wm.ts` with working memory; the dates live in the serializer and the render.
  "om.dates=off": [`${om}serialize.ts`, `${om}render.ts`],
  "om.taskState=off": [`${om}workers/stm.ts`, `${om}render.ts`],
  "om.replaceOnReflect=off": [`${om}flush.ts`],
  "fabric.crossSourceDedup=off": [`${fabric}context.ts`],
  "lifecycle.verification=retrieval": [`${fabric}context.ts`],
  "lifecycle.capacity=off": [`${fabric}lifecycle/maintain.ts`],
  "lifecycle.merge=off": [`${fabric}lifecycle/maintain.ts`],
  "lifecycle.clock=calendar": [`${fabric}lifecycle/clock.ts`, `${fabric}lifecycle/maintain.ts`, `${fabric}index.ts`],
  "lifecycle.decayMode=exponential": [`${fabric}lifecycle/strength.ts`],
  // Plan 219 Task 3 retired session consolidation, and with it the `promote.signal.<name>=off` score variants.
  // Plan 210 Task 5: test-only switches for the candidates that have no config field (never a product field).
  "fabric.unmatchedTerms=off": [`${fabric}tools.ts`],
  "fabric.navigation=off": [`${fabric}tools.ts`],
  "fabric.grouping=off": [`${fabric}recall.ts`],
  "fabric.aggregation=off": [`${fabric}tools.ts`],
  // Plan 216 Task 3: the passive concept pointer moved into the wiki's own context block.
  "ontology.pointer=off": ["packages/knowledge/wiki/src/context.ts"],
  "lifecycle.exchangeExempt=on": [`${fabric}lifecycle/maintain.ts`],
};

/** Plan 210 Task 5: the switches that change what the write side stores (a snapshot keyed by config must include them). */
// Plan 210 Task 7 removed the two write-side switches (keyword enrichment, the timeline) with the features they ablated.
export const WRITE_SIDE_VARIANTS = Object.freeze([]);

export function parseVariantSpecs(value = []) {
  if (!Array.isArray(value)) throw new Error("MemoryBenchVariant: expected array");
  const seen = new Set();
  return value.map((spec) => {
    if (typeof spec !== "string") throw new Error("MemoryBenchVariant: expected path=value");
    const [path, setting, extra] = spec.split("=");
    if (extra !== undefined || seen.has(path)) throw new Error("MemoryBenchVariant: conflicting setting");
    seen.add(path);
    const target = Object.keys(VARIANT_PATHS).find((key) => key.split("=")[0] === path);
    if (
      !target ||
      ![
        ...Object.keys(VARIANT_PATHS)
          .filter((key) => key.split("=")[0] === path)
          .map((key) => key.split("=")[1]),
        "on",
        "default",
        ...(path === "lifecycle.decayMode" ? ["power-law"] : []),
        ...(path === "lifecycle.clock" ? ["scope-session"] : []),
        ...(path === "lifecycle.verification" ? ["use"] : []),
      ].includes(setting)
    )
      throw new Error("MemoryBenchVariant: unsupported setting");
    return spec;
  });
}

function replaceOne(source, before, after, path) {
  if (source.split(before).length !== 2) throw new Error(`MemoryBenchVariant source drift: ${path}`);
  return source.replace(before, after);
}

export function transformVariantSource(path, source, input = []) {
  path = path.startsWith(root) ? relative(root, path) : path;
  const specs = parseVariantSpecs(input);
  const replace = (before, after) => {
    source = replaceOne(source, before, after, path);
  };
  // Plan 216 Task 4 moved and renamed the session tiers; a pinned pre-move revision keeps the old text.
  const replaceEither = (anchors, after) => replace(anchors.find((anchor) => source.split(anchor).length === 2) ?? anchors[0], after);
  const active = (spec) => specs.includes(spec) && VARIANT_PATHS[spec].includes(path);
  // Plan 219.1 Task 3 moved stemming into `analyzeLexicalTokens`; a pinned pre-219.1 revision keeps `lexicalTerms`.
  if (active("fabric.stem=off")) {
    const [before, after] = [
      ["out.push(stemLexical(raw));", "out.push(raw);"],
      ["terms.add(stemLexical(raw));", "terms.add(raw);"],
    ].find(([anchor]) => source.split(anchor).length === 2) ?? ["out.push(stemLexical(raw));", ""];
    replace(before, after);
  }
  if (active("fabric.multiQuery=off")) {
    replace(
      "Pass `query`, or `queries` with up to 4 phrasings (synonyms, aliases) fused into one ranked list.",
      "Pass one `query` string.",
    );
    replace(
      `            queries: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              maxItems: 4,
              description: "Up to 4 phrasings, fused by rank; use it to try synonyms in one call.",
            },
`,
      "",
    );
    replace(
      "const list = Array.isArray(args.queries) ? args.queries : args.queries === undefined ? [] : undefined;",
      'if (args.queries !== undefined) throw new MemoryValidationError("multi-query is disabled in this benchmark arm");\n  const list: string[] = [];',
    );
  }
  for (const budget of [600, 1200, 2400]) {
    if (active(`fabric.snippetBudget=${budget}`)) {
      replace(
        'const budget = typeof args.budget === "number" ? args.budget : wide ? modes.gather.budget : 1200;',
        `const budget = typeof args.budget === "number" ? args.budget : wide ? modes.gather.budget : ${budget};`,
      );
      replace(
        "Ceiling on the summed tokens of the rendered snippet lines; default 1200.",
        `Ceiling on the summed tokens of the rendered snippet lines; default ${budget}.`,
      );
    }
  }
  if (active("fabric.delivery=188.8")) {
    if (path === `${fabric}config.ts`) {
      replace(
        'minSimilarity: { type: "number", minimum: -1, maximum: 1, default: 0.2 },',
        'minSimilarity: { type: "number", minimum: -1, maximum: 1, default: 0.35 },',
      );
      replace('topK: { type: "integer", minimum: 1, default: 12 },', 'topK: { type: "integer", minimum: 1, default: 3 },');
      replace(
        'budgetTokens: { type: "integer", minimum: 1, default: 4000 },',
        'budgetTokens: { type: "integer", minimum: 1, default: 600 },',
      );
    } else {
      replace("minSimilarity: inject.minSimilarity ?? 0.2,", "minSimilarity: inject.minSimilarity ?? 0.35,");
      // Plan 218.3 (6c625ae9) named the default `DEFAULT_INJECT_BUDGET_TOKENS`; older revisions carry the literal.
      replaceEither(
        ["inject.budgetTokens ?? 4000,", "inject.budgetTokens ?? DEFAULT_INJECT_BUDGET_TOKENS,"],
        "inject.budgetTokens ?? 600,",
      );
      replace("inject.topK ?? 12,", "inject.topK ?? 3,");
      // Plan 219.1 Task 3 renamed `lexicalTerms` to `analyzeLexical`; a pinned pre-219.1 revision keeps the old name.
      replaceEither(
        [
          `          const { hits, lines: semanticLines } = fitInjection(
            eligible,
            analyzeLexical(query),
            inject.budgetTokens ?? 600,
            inject.topK ?? 3,
            eligible.length,
            inject.minScore,
            fullTextScore,
            inject.cardExcerpt,
          );`,
          `          const { hits, lines: semanticLines } = fitInjection(
            eligible,
            lexicalTerms(query),
            inject.budgetTokens ?? 600,
            inject.topK ?? 3,
            eligible.length,
            inject.minScore,
            fullTextScore,
            inject.cardExcerpt,
          );`,
        ],
        `          const hits: MemoryNoteHit[] = [];
          const semanticLines: string[] = ["Cite the ids you use as [id]."];
          let tokens = Math.ceil(semanticLines[0]!.length / 4);
          for (const hit of eligible) {
            const line = \`- [\${hit.id}] \${hit.level ?? "project"} \${hit.kind} (\${hit.ingestedAt.slice(0, 10)})\${hit.tRef ? \` tRef=\${hit.tRef}\` : ""} \${hit.content}\`;
            const cost = Math.ceil(line.length / 4);
            if (tokens + cost > (inject.budgetTokens ?? 600) && hits.length > 0) continue;
            hits.push(hit);
            semanticLines.push(line);
            tokens += cost;
            if (hits.length >= (inject.topK ?? 3)) break;
          }`,
      );
    }
  }
  if (active("fabric.keyWeight=off")) {
    // A pre-219.1 revision weighs keys in SQLite's bm25(); a later one in DEFAULT_LEXICAL_FIELD_WEIGHTS. Each file is
    // transformed where it carries the weight and must otherwise show the other layout, so drift still fails.
    const weights = "DEFAULT_LEXICAL_FIELD_WEIGHTS: LexicalFieldWeights = Object.freeze({ body: 1, keys: 3, cues: 2 });";
    if (path.endsWith("sqlite/index.ts")) {
      if (source.includes("bm25(semantic_memory_fts"))
        replace("-bm25(semantic_memory_fts, 1.0, 3.0)", "-bm25(semantic_memory_fts, 1.0, 1.0)");
      else if (!source.includes("lex_keys")) throw new Error(`MemoryBenchVariant source drift: ${path}`);
    } else if (source.includes("DEFAULT_LEXICAL_FIELD_WEIGHTS")) replace(weights, weights.replace("keys: 3", "keys: 1"));
    else if (source.includes("scoreLexical")) throw new Error(`MemoryBenchVariant source drift: ${path}`);
  }
  if (active("om.dates=off")) {
    if (path === `${om}serialize.ts`) {
      // Plan 218 Task 4.1: message lines lead with their role (`label`); before it, the kind.
      replaceEither(
        ["`[${entry.timestamp}] [${entry.id}] ${label}: ${text}`", "`[${entry.timestamp}] [${entry.id}] ${entry.kind}: ${text}`"],
        source.includes("${label}: ${text}") ? "`[${entry.id}] ${label}: ${text}`" : "`[${entry.id}] ${entry.kind}: ${text}`",
      );
      replaceEither(
        ["if (elapsed < 600_000) return undefined;", "if (elapsed >= 600_000) {"],
        source.includes("if (elapsed < 600_000) return undefined;") ? "return undefined;" : "if (false && elapsed >= 600_000) {",
      );
    } else if (path === `${om}render.ts`) {
      // Plan 218 Task 2 moved the WM item span into `renderWmItem`; plan 218.4 Task 3 removed WM items from the render.
      if (source.includes("item.observedFrom && item.observedTo"))
        replaceEither(
          [
            'const span = item.observedFrom && item.observedTo ? `(${item.observedFrom} – ${item.observedTo}) ` : "";',
            '${item.observedFrom && item.observedTo ? `(${item.observedFrom} – ${item.observedTo}) ` : ""}',
          ],
          source.includes("const span = item.observedFrom") ? 'const span = "";' : "",
        );
      // Plan 260.2 Task 7 gave the renderer a second order (`memory:session:view` by rank): its header is guarded by the
      // order and each line's date or time comes from `at`. A pinned earlier revision keeps the inline forms.
      replaceEither(
        [
          'if (order === "time" && date.slice(0, 10) !== previousDate) lines.push(`### ${date.slice(0, 10)}`);',
          "if (date.slice(0, 10) !== previousDate) lines.push(`### ${date.slice(0, 10)}`);",
        ],
        "if (false) lines.push(`### ${date.slice(0, 10)}`);",
      );
      replaceEither(["${at} (${item.relevance})", "${date.slice(11, 16)} (${item.relevance})"], "(${item.relevance})");
      replace('${item.referencedAt ? ` (refers to ${item.referencedAt})` : ""}', "");
    }
  }
  if (active("om.taskState=off")) {
    if (path === `${om}render.ts`) replace("const task = options.taskState;", "const task = undefined;");
    else {
      replace("options.onRecord?.({ type: TASK_STATE_RECORDED, taskState });", "void taskState;");
      replace('...(options.taskState ? ["Current task state:", JSON.stringify(options.taskState)] : []),', "...[],");
      replace("tools: [tool, taskTool],", "tools: [tool],");
    }
  }
  // Plan 218 Task 2 removed the whole-log replacement this arm switches off: WM never replaces its set, so on the
  // current source (no `consumedObservationIds` anchor) the arm is already in effect and changes nothing.
  if (active("om.replaceOnReflect=off") && source.includes("consumedObservationIds: uncovered.map((item) => item.id),")) {
    replace("consumedObservationIds: uncovered.map((item) => item.id),", "");
    replace("supersededReflectionIds: activeReflections(afterObservations).map((item) => item.id),", "");
  }
  if (active("fabric.crossSourceDedup=off")) replace("const duplicate = visibleMemory(draft, entries);", "const duplicate = () => false;");
  if (active("lifecycle.verification=retrieval")) replace("return state ? [...state.cited] : [];", "return state ? [...state.shown] : [];");
  if (active("lifecycle.capacity=off"))
    replace(
      "if (overCapacity(usage, limits)) {\n      const result = await enforceCapacity",
      "if (false && overCapacity(usage, limits)) {\n      const result = await enforceCapacity",
    );
  if (active("lifecycle.merge=off")) {
    replace("duplicateGroups(live(), { duplicateDice: lifecycle?.merge.duplicateDice, weights: lifecycle?.storageWeights })", "[]");
    // Episode merging left with plan 216 Task 7; a pinned earlier revision still carries the step.
    const episodes = "const episodes = lifecycle?.merge.episodes;";
    if (source.split(episodes).length === 2) replace(episodes, "const episodes = undefined;");
  }
  if (active("lifecycle.clock=calendar")) {
    if (path === `${fabric}lifecycle/clock.ts`) {
      replace(
        'export const SCOPE_CLOCK_COUNTER = "sessions";',
        `export const SCOPE_CLOCK_COUNTER = "sessions";
export function benchmarkCalendarClock(): number {
  const raw = process.env.PRISM_MEMORY_BENCH_TIME_MS;
  const time = raw === undefined ? Date.now() : Number(raw);
  if (!Number.isFinite(time) || time < 0 || time > 8.64e15) throw new MemoryValidationError("benchmark calendar time");
  return Math.floor(time / 86400000);
}`,
      );
      replace(
        "read: (resourceId, options = {}) => counter.get(key(resourceId), options),",
        "read: async (resourceId, options = {}) => { await counter.get(key(resourceId), options); return benchmarkCalendarClock(); },",
      );
      replace(
        "clocks[resourceId] = await counter.increment(key(resourceId), options);",
        "await counter.increment(key(resourceId), options);\n        clocks[resourceId] = benchmarkCalendarClock();",
      );
    } else if (path === `${fabric}lifecycle/maintain.ts`) {
      replace(
        'import { SCOPE_CLOCK_COUNTER } from "./clock.js";',
        'import { benchmarkCalendarClock, SCOPE_CLOCK_COUNTER } from "./clock.js";',
      );
      replace(
        "if (Number.isSafeInteger(value) && value >= 0) return value;",
        "if (Number.isSafeInteger(value) && value >= 0) return benchmarkCalendarClock();",
      );
      replace("return deps.clock?.() ?? 0;", "return benchmarkCalendarClock();");
    } else {
      replace(
        'import { createScopeClock, readScopeClockState, SCOPE_CLOCK_COUNTER } from "./lifecycle/clock.js";',
        'import { benchmarkCalendarClock, createScopeClock, readScopeClockState, SCOPE_CLOCK_COUNTER } from "./lifecycle/clock.js";',
      );
      replace(
        "if (Number.isSafeInteger(value) && value >= 0) clock = value;",
        "if (Number.isSafeInteger(value) && value >= 0) clock = benchmarkCalendarClock();",
      );
    }
  }
  if (active("lifecycle.decayMode=exponential")) {
    replace("if (oldest <= newest) return missing * oldest ** -d;", "if (oldest <= newest) return missing * Math.exp(-d * (oldest - 1));");
    replace(
      "if (d === 1) return (missing / (oldest - newest)) * Math.log(oldest / newest);\n  return (missing / (oldest - newest)) * ((oldest ** (1 - d) - newest ** (1 - d)) / (1 - d));",
      "return (missing / (oldest - newest)) * (Math.exp(-d * (newest - 1)) - Math.exp(-d * (oldest - 1))) / d;",
    );
    replace("age ** -decay", "Math.exp(-decay * (age - 1))");
    replace(
      "Math.max(1, Math.floor(clock) - (metadata.created ?? 0) + 1) ** -decay",
      "Math.exp(-decay * (Math.max(1, Math.floor(clock) - (metadata.created ?? 0) + 1) - 1))",
    );
  }
  // Plan 210 Task 5 leave-one-out switches. Each removes one feature's effect and nothing else.
  if (active("fabric.unmatchedTerms=off")) {
    // Plan 219.1 Task 8 moved the terms into the confidence line; a pinned earlier revision has the rephrase line.
    const termLine = "            const termLists =\n              unmatchedTerms.length && hits.length > 0";
    if (source.includes(termLine)) {
      replace(termLine, "            const termLists =\n              hits.length < 0");
      replace(
        "                matchedTerms: [...queryTerms].filter((term) => matchedTerms.has(term)),\n                unmatchedTerms,\n",
        "",
      );
    } else {
      replace(
        'if (unmatchedTerms.length && hits.length > 0)\n              lines.push(`Unmatched terms in returned notes: ${unmatchedTerms.join(", ")}. Try another phrasing.`);',
        "",
      );
      replace("                unmatchedTerms,\n                page,", "                page,");
    }
  }
  if (active("fabric.navigation=off")) {
    replace(
      "Pass exactly one of `path`, `id`, `ids` (1-8), `around` (same-session ±2 exchanges), or `session` (8 exchanges per zero-based page).",
      "Pass exactly one of `path`, `id` or `ids` (1-8).",
    );
    replace(
      `            around: { type: "string", minLength: 1, description: "Exchange id whose same-session neighbours to read (±2)." },
            session: { type: "string", minLength: 1, description: "Session id to page in reference-time order." },
            page: { type: "integer", minimum: 0, description: "Zero-based session page (8 notes); defaults to 0." },
`,
      "",
    );
    replace(
      "          if ([args.path, args.id, args.ids, args.around, args.session].filter((value) => value !== undefined).length !== 1)",
      '          if (args.around !== undefined || args.session !== undefined || args.page !== undefined)\n            throw new MemoryValidationError("navigation is disabled in this benchmark arm");\n          if ([args.path, args.id, args.ids, args.around, args.session].filter((value) => value !== undefined).length !== 1)',
    );
  }
  // Read-time grouping left with plan 219.1 Task 7 (the `history` recall mode replaced it): only a pinned earlier
  // revision still has the function this switch turns off.
  if (active("fabric.grouping=off") && source.includes("export function groupRecallHits("))
    replace("  if (hits.length < 2) return [...hits];", "  if (hits.length >= 0) return [...hits];");
  if (active("fabric.aggregation=off")) {
    replace(
      " For aggregation questions, list the instances and their ids before counting or totalling, and issue two or three differently-worded queries.",
      "",
    );
    replace(
      ", preceded by a grouped summary: matches, distinct sessions, per-session counts and dates, and how many more are not shown.",
      ".",
    );
    // Plan 219.1 Task 7 adds the mode line's reserve and Task 8 the confidence line's; a pinned earlier revision has
    // the summary's alone.
    const withConfidence =
      'const summaryReserve =\n              modeReserve + confidenceReserve + Math.ceil((renderRecallSummary(summaryInput).join("\\n").length || 0) / 4);';
    const withMode = 'const summaryReserve = modeReserve + Math.ceil((renderRecallSummary(summaryInput).join("\\n").length || 0) / 4);';
    if (source.includes(withConfidence)) replace(withConfidence, "const summaryReserve = modeReserve + confidenceReserve;");
    else if (source.includes(withMode)) replace(withMode, "const summaryReserve = modeReserve;");
    else
      replace(
        'const summaryReserve = Math.ceil((renderRecallSummary(summaryInput).join("\\n").length || 0) / 4);',
        "const summaryReserve = 0;",
      );
    // Plan 219.1 Task 8: the metamemory outcome replaced the 0.34 floor; either way the abstention goes with the summary.
    if (source.includes('if (hits.length > 0 && outcome !== "none") {')) {
      replace('if (hits.length > 0 && outcome !== "none") {', "if (hits.length < 0) {");
      replace('            if (outcome === "none") {', "            if (hits.length < 0) {");
    } else {
      replace("if (hits.length > 0 && top >= RECALL_NO_MATCH_CONFIDENCE) {", "if (hits.length < 0) {");
      replace("          if (top < RECALL_NO_MATCH_CONFIDENCE) {", "          if (hits.length < 0) {");
    }
  }
  if (active("ontology.pointer=off")) replace("            if (!conceptInPlay(record, terms, touched)) continue;", "            continue;");
  if (active("lifecycle.exchangeExempt=on"))
    replace(
      "        shouldArchive(row.metadata, clock, decision) &&",
      '        row.metadata.kind !== "exchange" &&\n        shouldArchive(row.metadata, clock, decision) &&',
    );
  return source;
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
export async function variantProvenance(input = []) {
  const specs = parseVariantSpecs(input);
  const paths = [...new Set(specs.flatMap((spec) => VARIANT_PATHS[spec] ?? []))].sort();
  return Promise.all(
    paths.map(async (path) => {
      const original = await readFile(resolve(root, path), "utf8");
      const transformed = transformVariantSource(path, original, specs);
      return { path, originalSha256: sha256(original), transformedSha256: sha256(transformed) };
    }),
  );
}

if (process.env.PRISM_MEMORY_BENCH_VARIANTS) {
  const specs = parseVariantSpecs(JSON.parse(process.env.PRISM_MEMORY_BENCH_VARIANTS));
  const paths = new Set(specs.flatMap((spec) => VARIANT_PATHS[spec] ?? []).map((path) => resolve(root, path)));
  if (paths.size) {
    Bun.plugin({
      name: "memory-bench-historical-variants",
      setup(build) {
        const filter = new RegExp(`^(?:${[...paths].map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`);
        build.onLoad({ filter }, async ({ path }) => {
          return { contents: transformVariantSource(path, await readFile(path, "utf8"), specs), loader: "ts" };
        });
      },
    });
  }
}
