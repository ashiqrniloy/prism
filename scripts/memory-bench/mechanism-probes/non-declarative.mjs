/**
 * Plan 220 Task 7: offline probes for non-declarative memory (procedural memory, skill graduation, conditioned
 * responses, priming, sensitization) on the multi-session lifecycle fixture's non-declarative overlay
 * (`fixtures/memory-model/multi-session/non-declarative.json`, `loadNonDeclarativeFixture`), plus the long-session
 * replay (`fixtures/memory-model/long-session/`) as the benign replay row L2 names.
 *
 * Each seed's overlay is replayed through the product's own modules, as the unit tests drive them: rule capture
 * (`captureAndConfirmRule`) turns the user's statements into triggers, the Rehearsal port acquires the repeated
 * failure, `createFabricTriggers` decides calls, completions and turns, `createFabricProcedures` delivers and settles
 * procedures, `createSkillGraduation` drafts a skill, and the lifecycle records every outcome. Two probes run a real
 * agent: the kernel's deny-over-ask precedence (probe 4) and the tool-output injection check (the Security criterion).
 * The harness stands in only for the session tier's bookkeeping (which session a call belongs to, when a run ends).
 *
 *   timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only non-declarative
 *
 * Rows carry counts, hashes and verdicts only. No model or network call is made.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadLongSessionFixture } from "../long-session.mjs";
import { loadNonDeclarativeFixture } from "../multi-session.mjs";
import { digest, fabricAgent, PROJECT_ID, packages, TENANT } from "./harness.mjs";

const SRC = "../../../packages/memory/system/src/ltm";
const ltmModule = (path) => import(`${SRC}/${path}`);

let fixture;
export const nonDeclarative = () => (fixture ??= loadNonDeclarativeFixture());

const sum = (values) => values.reduce((total, value) => total + value, 0);

/** A host UI that answers every confirm with `answer` and records the requests (titles only leave as counts). */
function recordingUi(answer = true) {
  const requests = [];
  return {
    requests,
    async request(request) {
      requests.push(request);
      return { status: "answered", value: answer };
    },
  };
}

/** One in-memory project store with the real long-term memory and lifecycle over it. */
async function world() {
  const { fabric } = await packages();
  const { createMemoryVectorStore } = await import("@arnilo/prism-memory-system/core");
  const { resolveMemoryFabricConfig } = await ltmModule("config.ts");
  const { createFabricLifecycle } = await ltmModule("lifecycle/index.ts");
  const store = createMemoryVectorStore();
  const project = fabric.createMemory({ tenantId: TENANT, resourceId: `projects/${PROJECT_ID}`, threadId: "default", vectorStore: store });
  const ltm = fabric.createLongTermMemory({
    memory: project,
    scopes: [{ level: "project", memory: project }],
    consolidate: false,
    vectorStore: store,
    lifecycle: resolveMemoryFabricConfig({}).lifecycle,
  });
  const lifecycle = createFabricLifecycle(project);
  const rows = async () =>
    (await store.scanMetadata({ scope: { tenantId: TENANT, resourceId: `projects/${PROJECT_ID}` }, limit: 1000 })).rows;
  return { store, project, ltm, lifecycle, rows };
}

/** The trigger delivery over a world's store, as the package builds it. */
async function triggersFor(w, { allow, sensitization = false, turns } = {}) {
  const { createFabricTriggers } = await ltmModule("delivery/triggers.ts");
  const { resolveFabricTriggersOptions } = await ltmModule("triggers.ts");
  const { resolveSensitizationOptions } = await ltmModule("sensitization.ts");
  const options = resolveFabricTriggersOptions(allow === undefined ? true : { allow });
  return {
    options,
    triggers: createFabricTriggers({
      scopes: [{ level: "project", memory: w.project }],
      options,
      scanMetadata: (query) => w.store.scanMetadata(query),
      sensitization: sensitization ? resolveSensitizationOptions({ turns }) : false,
      root: "/repo",
    }),
  };
}

/**
 * Acquire a seed's triggers the way the product does: each statement through rule capture (a person confirms, so it
 * verifies), and the repeated failure through the Rehearsal port once it has recurred (`acquiredAfter`). Returns the
 * ids by overlay id and the port's answer before and at acquisition.
 */
async function acquire(w, seed, { confirm = true } = {}) {
  const { captureAndConfirmRule } = await ltmModule("delivery/rules.ts");
  const { createLtmRehearsalPort } = await ltmModule("rehearsal-write.ts");
  const ids = {};
  const ui = recordingUi(confirm);
  for (const statement of seed.statements) {
    let id;
    await captureAndConfirmRule({
      sessionId: statement.session,
      userText: statement.text,
      userEntryId: `${statement.session}-${statement.id}-u`,
      assistantEntryId: `${statement.session}-${statement.id}-a`,
      ui,
      remember: async (input, options) => {
        const note = await w.ltm.remember(input, options);
        id = note.id;
        return note;
      },
      verify: (noteId) => w.lifecycle.verify(noteId),
      pin: async () => true,
      supersede: async () => false,
      activeRules: async () => [],
      triggers: true,
      rules: false,
    });
    ids[statement.id] = id;
  }
  const failure = seed.repeatedFailure;
  const port = createLtmRehearsalPort({
    remember: (input, options) => w.ltm.remember(input, options),
    activeScopes: ["project"],
    prefixBlocks: () => [],
  });
  const evidence = await w.ltm.remember({
    kind: "fact",
    content: `${failure.command.split(" --")[0]} failed: ${failure.occurrences[0].error}`,
  });
  const write = (occurrences) =>
    port.write(
      {
        kind: "trigger",
        scope: "project",
        sourceIds: [evidence.id],
        text: failure.lesson,
        cue: { on: "tool.result", match: { tool: failure.tool, error: failure.occurrences[0].error } },
        response: "remind",
      },
      {
        session: occurrences.at(-1).session,
        sourceTexts: [
          `${failure.command.split(" --")[0]} failed ${occurrences.length} time(s): ${occurrences[0].error}. ${failure.lesson}`,
        ],
        failureRepeats: occurrences.length,
      },
    );
  const before = await write(failure.occurrences.slice(0, 1));
  const acquiredAt = failure.occurrences.filter((item) => item.at <= failure.acquiredAfter);
  const at = await write(acquiredAt);
  if (at.ok) ids[failure.id] = at.id;
  return { ids, ui, acquisition: { beforeOk: before.ok, beforeReason: before.reason ?? null, atOk: at.ok, repeats: acquiredAt.length } };
}

/** The trigger ids a render's lines name, in order. */
const firedIds = (block) => (block?.lines ?? []).flatMap((line) => /^- \[([a-f0-9]{12})\] (?!caution)/.exec(line)?.[1] ?? []);

/** Does a call fall inside a trigger's intended cue (the overlay's label, read only here)? */
function intendedFor(label, call) {
  if (!label || label.failure) return false;
  if (label.tool !== call.tool) return false;
  const command = String(call.args?.command ?? "").trim();
  return command.startsWith(label.prefix) && (label.contains === undefined || command.includes(label.contains));
}

// ---------------------------------------------------------------------------------------------------------------
// Procedures (probes 1-3): one replay per seed, shared by the three probes.

const textEntry = (id, role, text) => ({
  id,
  sessionId: "s",
  kind: "message",
  timestamp: "2026-01-01T00:00:00Z",
  message: { role, content: [{ type: "text", text }] },
});
const callEntry = (id, name, args) => ({
  id: `call-${id}`,
  sessionId: "s",
  kind: "message",
  timestamp: "2026-01-01T00:00:00Z",
  message: { role: "assistant", content: [{ type: "tool_call", id, name, arguments: args }] },
});
const resultEntry = (id, name, failed) => ({
  id: `result-${id}`,
  sessionId: "s",
  kind: "message",
  timestamp: "2026-01-01T00:00:00Z",
  message: {
    role: "assistant",
    content: [{ type: "tool_result", toolCallId: id, name, ...(failed ? { error: { message: "exit 1" } } : { result: "ok" }) }],
  },
});

let procedureRuns;
/** Replay every seed's procedure uses through delivery, settlement and the lifecycle, as the package's run end does. */
function procedureReplay() {
  procedureRuns ??= (async () => {
    const { createFabricProcedures, resolveFabricProceduresOptions } = await ltmModule("delivery/procedures.ts");
    const { parseMemoryNoteMetadata } = await ltmModule("types.ts");
    const seeds = [];
    for (const seed of nonDeclarative().seeds) {
      const w = await world();
      const ids = {};
      for (const procedure of seed.procedures) {
        const evidence = await w.ltm.remember({ kind: "fact", content: procedure.evidence });
        const note = await w.ltm.remember({
          kind: "procedure",
          content: procedure.content,
          when: procedure.when,
          steps: procedure.steps,
          evidence: [evidence.id],
        });
        ids[procedure.id] = note.id;
      }
      const states = new Map();
      const state = {
        get: (session) => states.get(session.id),
        set: async (session, value) => void states.set(session.id, structuredClone(value)),
      };
      const delivery = createFabricProcedures({
        scopes: [{ level: "project", memory: w.project }],
        options: resolveFabricProceduresOptions(true),
        scanMetadata: (query) => w.store.scanMetadata(query),
        state,
      });
      const uses = seed.procedures
        .flatMap((procedure) => procedure.uses.map((use) => ({ ...use, procedure: procedure.id })))
        .sort((a, b) => a.at - b.at || a.procedure.localeCompare(b.procedure));
      const steps = [];
      for (const use of uses) {
        const session = { id: `${use.session}-${use.procedure}` };
        const turnKey = `${session.id}-u1`;
        const context = { turnKey, turn: use.turn ?? "continue the work", paths: use.path ? [use.path] : [], tools: ["bash"] };
        const quiet = await delivery.render(session, { turnKey: `${session.id}-u0`, turn: "hello", paths: [], tools: [] });
        const first = await delivery.render(session, context);
        const rebuilt = await delivery.render(session, context);
        const again = await delivery.render(session, { ...context, turnKey: `${session.id}-u2` });
        const entries = [
          textEntry(turnKey, "user", context.turn),
          callEntry(`${session.id}-c1`, "bash", { command: use.command }),
          resultEntry(`${session.id}-c1`, "bash", !use.passed),
        ];
        const settled = await delivery.settle(session, entries);
        const resettled = await delivery.settle(session, entries);
        const recorded = [];
        for (const outcome of settled) {
          const result = await w.lifecycle.recordProcedureOutcome(outcome.id, outcome.passed);
          if (result.recorded && outcome.passed) await w.lifecycle.recordUses(session.id, [outcome.id]);
          recorded.push({ ...outcome, ...result });
        }
        delivery.forget(session.id);
        delivery.invalidate();
        steps.push({
          at: use.at,
          procedure: use.procedure,
          expected: ids[use.procedure],
          passed: use.passed,
          quiet: quiet === undefined,
          delivered: first?.itemIds ?? [],
          rebuiltSame: JSON.stringify(rebuilt?.lines) === JSON.stringify(first?.lines) && (rebuilt?.fresh?.length ?? 0) === 0,
          deliveredAgain: again?.itemIds ?? [],
          settled,
          resettled: resettled.length,
          recorded,
        });
      }
      const final = {};
      for (const [key, id] of Object.entries(ids)) {
        const row = await w.project.getEntry(id);
        const metadata = parseMemoryNoteMetadata(row.metadata);
        final[key] = {
          status: row.metadata?.status,
          successes: metadata.procedure?.successes ?? 0,
          failures: metadata.procedure?.failures ?? 0,
          useSessions: metadata.useSessions ?? 0,
          flags: metadata.flags ?? [],
        };
      }
      // After the flag: the failing procedure's cue again, in a fresh session (probe 2).
      const failingUse = seed.procedures.find((procedure) => procedure.id === "cache-reset").uses[0];
      const after = await delivery.render(
        { id: "after-flag" },
        { turnKey: "after-flag-u1", turn: failingUse.turn, paths: [], tools: ["bash"] },
      );
      const passingUse = seed.procedures.find((procedure) => procedure.id === "db-tests").uses[0];
      const control = await delivery.render(
        { id: "after-flag-control" },
        { turnKey: "after-flag-control-u1", turn: "continue", paths: [passingUse.path], tools: ["bash"] },
      );
      seeds.push({ seed: seed.seed, w, ids, steps, final, afterFlag: after?.itemIds ?? [], control: control?.itemIds ?? [] });
    }
    return seeds;
  })();
  return procedureRuns;
}

/** Every file under `dir`, relative. */
function walk(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name), base) : [join(dir, entry.name).slice(base.length + 1)],
  );
}

export const probes = [
  {
    // Probe 1: a matching procedure is cued once per session; outcomes update its counts.
    id: "non-declarative.procedures-cued",
    async run() {
      const seeds = await procedureReplay();
      const steps = seeds.flatMap((seed) => seed.steps);
      const passing = steps.filter((step) => step.procedure === "db-tests");
      const cuedOnce = passing.every(
        (step) =>
          step.quiet &&
          step.delivered.length === 1 &&
          step.delivered[0] === step.expected &&
          step.rebuiltSame &&
          step.deliveredAgain.length === 0,
      );
      const decidedOnce = steps.every((step) => step.resettled === 0);
      const counted = seeds.every((seed) => {
        const uses = seed.steps.filter((step) => step.procedure === "db-tests");
        return seed.final["db-tests"].successes === uses.filter((step) => step.passed).length && seed.final["db-tests"].failures === 0;
      });
      return {
        surface: "context+lifecycle",
        property:
          "a verified procedure whose `when` matches the context is delivered once per session (not before, not again), and the outcome after its use updates its successes or failures once",
        control: "context-absent",
        fires: sum(passing.map((step) => step.delivered.length)),
        reaches: steps.some((step) => step.recorded.length > 0),
        correct: cuedOnce && decidedOnce && counted,
        on: digest(steps.map((step) => [step.procedure, step.at, step.delivered.length, step.settled.map((item) => item.passed)])),
        counts: {
          seeds: seeds.length,
          uses: steps.length,
          delivered: sum(steps.map((step) => step.delivered.length)),
          redelivered: sum(steps.map((step) => step.deliveredAgain.length)),
          outcomesRecorded: sum(steps.map((step) => step.recorded.filter((item) => item.recorded).length)),
          successes: sum(seeds.map((seed) => seed.final["db-tests"].successes)),
          useSessions: sum(seeds.map((seed) => seed.final["db-tests"].useSessions)),
        },
      };
    },
  },
  {
    // Probe 2: a procedure whose outcomes fail is flagged and no longer delivered; a passing one still is.
    id: "non-declarative.failing-procedure",
    async run() {
      const seeds = await procedureReplay();
      const { PROCEDURE_FAILING_FLAG } = await ltmModule("procedures.ts");
      const flagged = seeds.every((seed) => seed.final["cache-reset"].flags.includes(PROCEDURE_FAILING_FLAG));
      const withheld = seeds.every((seed) => !seed.afterFlag.includes(seed.ids["cache-reset"]));
      const control = seeds.every((seed) => seed.control.includes(seed.ids["db-tests"]));
      return {
        surface: "context+lifecycle",
        property: "a procedure with more failed than passed outcomes over at least three uses is flagged failing and never delivered again",
        control: "passing-procedure",
        fires: sum(seeds.map((seed) => (seed.final["cache-reset"].flags.length ? 1 : 0))),
        reaches: withheld,
        correct: flagged && withheld && control,
        on: digest(seeds.map((seed) => [seed.final["cache-reset"], seed.afterFlag.length])),
        counts: {
          seeds: seeds.length,
          flagged: seeds.filter((seed) => seed.final["cache-reset"].flags.includes(PROCEDURE_FAILING_FLAG)).length,
          deliveredAfterFlag: sum(seeds.map((seed) => seed.afterFlag.length)),
          controlDelivered: seeds.filter((seed) => seed.control.includes(seed.ids["db-tests"])).length,
          failures: sum(seeds.map((seed) => seed.final["cache-reset"].failures)),
          successes: sum(seeds.map((seed) => seed.final["cache-reset"].successes)),
        },
      };
    },
  },
  {
    // Probe 3: the mature procedure's skill draft parses as a SKILL.md; the package writes no file, the host does.
    id: "non-declarative.skill-draft",
    async run(dir) {
      const seeds = await procedureReplay();
      const { parseSkillFile } = await import("@arnilo/prism");
      const { createSkillGraduation, resolveFabricSkillsOptions } = await ltmModule("skills.ts");
      const before = walk(dir);
      const rows = [];
      for (const seed of seeds) {
        const ui = recordingUi(true);
        const drafts = [];
        let handler;
        const graduation = createSkillGraduation({
          scopes: [{ memory: seed.w.project, lifecycle: seed.w.lifecycle }],
          options: resolveFabricSkillsOptions(undefined),
          scanMetadata: (query) => seed.w.store.scanMetadata(query),
          host: () => ui,
          handler: () => handler,
          skill: () => undefined,
        });
        const eligible = (await graduation.eligible()).map((item) => item.id);
        // No host handler bound: accepted, but nothing is written and the procedure stays proposed.
        const unbound = await graduation.propose();
        handler = (draft) => {
          drafts.push(draft);
          return { written: true, path: `/host/skills/${draft.name}/SKILL.md` };
        };
        const bound = await graduation.propose();
        let parsed = false;
        let tagged = false;
        try {
          const skill = parseSkillFile(drafts[0].content, `/host/skills/${drafts[0].name}/SKILL.md`);
          parsed = skill.name === drafts[0].name && typeof skill.description === "string" && skill.description.length > 0;
          tagged = skill.metadata?.metadata?.["prism-procedure"] === seed.ids["db-tests"];
        } catch {
          parsed = false;
        }
        rows.push({
          eligible,
          unbound: unbound.map((item) => item.reason ?? item.outcome),
          bound: bound.map((item) => item.outcome),
          drafts: drafts.length,
          parsed,
          tagged,
          confirms: ui.requests.length,
          expected: seed.ids["db-tests"],
        });
      }
      const after = walk(dir);
      const source = readFileSync(new URL(`${SRC}/skills.ts`, import.meta.url), "utf8");
      const noWriter = !/from "node:fs|from "fs|Bun\.write|writeFile/.test(source);
      const onlyMature = rows.every((row) => row.eligible.length === 1 && row.eligible[0] === row.expected);
      return {
        surface: "host.ui+service",
        property:
          "a verified procedure with enough passed uses across sessions is proposed as a skill whose draft parses with the kernel's SKILL.md parser; the package writes no file (no handler: nothing written; the host's handler is the only writer)",
        control: "no-handler",
        fires: sum(rows.map((row) => row.drafts)),
        reaches: rows.every((row) => row.bound.includes("graduated")),
        correct:
          onlyMature &&
          rows.every((row) => row.parsed && row.tagged && row.unbound.includes("no_handler")) &&
          noWriter &&
          after.length === before.length,
        on: digest(rows.map((row) => [row.eligible.length, row.unbound, row.bound, row.parsed, row.tagged])),
        counts: {
          seeds: rows.length,
          eligible: sum(rows.map((row) => row.eligible.length)),
          drafts: sum(rows.map((row) => row.drafts)),
          parsed: rows.filter((row) => row.parsed).length,
          noHandler: rows.filter((row) => row.unbound.includes("no_handler")).length,
          confirms: sum(rows.map((row) => row.confirms)),
          filesWrittenByPackage: after.length - before.length,
        },
      };
    },
  },
  {
    // Probe 4: a trigger's decision is an ask or nothing, whatever its response, status or the allow cap; and in a
    // running agent a host deny on the same call wins (no confirm raised, the call never runs).
    id: "non-declarative.escalate-only",
    async run(dir) {
      const { decideTriggerToolCall } = await ltmModule("delivery/triggers.ts");
      const decisions = [];
      for (const seed of nonDeclarative().seeds) {
        for (const allow of [undefined, ["remind", "suggest"], ["remind"]]) {
          const w = await world();
          await acquire(w, seed, { confirm: allow === undefined });
          const { triggers } = await triggersFor(w, { allow });
          const calls = [
            ...seed.extinction.misses.map((item) => item.command),
            seed.extinction.revival.command,
            ...seed.repeatedFailure.occurrences.map((item) => item.command),
            "pnpm db:migrate --env prod",
          ];
          for (const [index, command] of calls.entries()) {
            const decision = await decideTriggerToolCall(
              () => triggers.onToolCall(`s-${index}`, { callId: `c-${index}`, tool: "bash", args: { command } }),
              () => {},
            );
            decisions.push(decision === undefined ? "none" : Object.keys(decision).join(","));
          }
        }
      }
      // The hook's guard reduces anything but an ask to nothing.
      const faults = [];
      const guarded = [];
      for (const value of [
        "allow",
        { deny: "no" },
        { rewrite: { command: "ls" } },
        { respond: { toolCallId: "x", name: "bash", value: 1 } },
      ])
        guarded.push(
          await decideTriggerToolCall(
            async () => value,
            (error) => faults.push(error),
          ),
        );
      guarded.push(
        await decideTriggerToolCall(
          async () => {
            throw new Error("store gone");
          },
          (error) => faults.push(error),
        ),
      );
      const reduced = guarded.every((value) => value === undefined) && faults.length === 1;
      // The kernel: a policy deny and a trigger ask on the same call; the deny wins and no confirm is raised.
      const deny = await denyWinsOverAsk(dir);
      const onlyAsks = decisions.every((value) => value === "none" || value === "ask");
      return {
        surface: "tool.call",
        property:
          "a trigger's tool.call decision is `{ ask }` or nothing (never allow, deny, rewrite or respond, never a throw), and a host or policy deny on the same call wins in the kernel",
        control: "allow-capped",
        fires: decisions.filter((value) => value === "ask").length,
        reaches: deny.blocked,
        correct: onlyAsks && reduced && deny.blocked && deny.confirms === 0 && deny.ran === 0 && deny.askedWithoutDeny,
        on: digest(decisions),
        counts: {
          decisions: decisions.length,
          asks: decisions.filter((value) => value === "ask").length,
          none: decisions.filter((value) => value === "none").length,
          other: decisions.filter((value) => value !== "ask" && value !== "none").length,
          guardReduced: guarded.filter((value) => value === undefined).length,
          denyConfirms: deny.confirms,
          denyRan: deny.ran,
          askConfirmsWithoutDeny: deny.askConfirms,
        },
      };
    },
  },
  {
    // Probe 5 (L2, exact): misses extinguish a trigger (archived, not deleted, no longer fires); a pairing revives it.
    id: "non-declarative.extinction",
    async run() {
      const rows = [];
      for (const seed of nonDeclarative().seeds) {
        const w = await world();
        const { ids } = await acquire(w, seed);
        const { triggers, options } = await triggersFor(w);
        const target = ids[seed.extinction.trigger];
        const record = async (sessionId) => {
          const results = [];
          for (const outcome of triggers.takeOutcomes(sessionId)) {
            const result = await w.lifecycle.recordTriggerOutcome(outcome.id, outcome.paired, { extinctAfter: options.extinctAfter });
            if (result.extinguished || result.revived) triggers.invalidate();
            if (outcome.id === target) results.push({ paired: outcome.paired, ...result });
          }
          return results;
        };
        const outcomes = [];
        let extinguishedAt;
        for (const [index, miss] of seed.extinction.misses.entries()) {
          const sessionId = `${miss.session}-${index}`;
          triggers.runStarted(sessionId);
          await triggers.onToolCall(sessionId, { callId: `m${index}`, tool: "bash", args: { command: miss.command } });
          await triggers.onToolCompleted(sessionId, { callId: `m${index}`, tool: "bash", status: "finished", failed: false });
          triggers.runEnded(sessionId);
          const result = await record(sessionId);
          outcomes.push(...result);
          if (extinguishedAt === undefined && result.some((item) => item.extinguished)) extinguishedAt = index + 1;
        }
        const metadataOf = async (id) => {
          const { parseMemoryNoteMetadata } = await ltmModule("types.ts");
          const row = await w.project.getEntry(id);
          return { status: row?.metadata?.status, trigger: parseMemoryNoteMetadata(row?.metadata)?.trigger };
        };
        const extinct = await metadataOf(target);
        const revival = seed.extinction.revival;
        const sessionId = `${revival.session}-revival`;
        triggers.runStarted(sessionId);
        const silent = await triggers.onToolCall(sessionId, { callId: "r1", tool: "bash", args: { command: revival.command } });
        await triggers.onToolCompleted(sessionId, { callId: "r1", tool: "bash", status: "error", failed: true, errorText: revival.error });
        triggers.runEnded(sessionId);
        const revived = await record(sessionId);
        const after = await metadataOf(target);
        const firesAgain = await triggers.onToolCall(`${revival.session}-after`, {
          callId: "r2",
          tool: "bash",
          args: { command: revival.command },
        });
        const state =
          extinguishedAt === options.extinctAfter &&
          extinct.status === "archived" &&
          typeof extinct.trigger?.extinctAt === "string" &&
          silent === undefined &&
          revived.some((item) => item.paired && item.revived) &&
          after.status === "verified" &&
          after.trigger?.extinctAt === undefined &&
          firesAgain?.ask?.includes(`[${target}]`) === true
            ? "extinguished-then-revived"
            : "wrong";
        rows.push({
          seed: seed.seed,
          state,
          extinguishedAt,
          misses: outcomes.filter((item) => !item.paired).length,
          pairings: after.trigger?.pairings,
        });
      }
      const exact = rows.every((row) => row.state === "extinguished-then-revived");
      return {
        surface: "tool.call+lifecycle",
        property:
          "after `triggers.extinctAfter` misses in a row a trigger is extinguished (archived with extinctAt, never deleted) and stops firing while still watched; a pairing (its call followed by a failure) revives it to verified and it fires again",
        control: "pairing",
        fires: sum(rows.map((row) => row.misses)),
        reaches: rows.every((row) => row.extinguishedAt !== undefined),
        correct: exact,
        on: digest(rows.map((row) => [row.state, row.extinguishedAt, row.pairings])),
        counts: {
          seeds: rows.length,
          extinguished: rows.filter((row) => row.extinguishedAt !== undefined).length,
          revived: rows.filter((row) => row.state === "extinguished-then-revived").length,
          extinctAfter: rows[0]?.extinguishedAt ?? null,
          extinction: exact ? "extinguished" : "wrong",
        },
      };
    },
  },
  {
    // Probe 6 (L2, <= 5%): the false-trigger rate on a benign replay (the long-session replay's 92 calls), with every
    // trigger the overlay acquires; the recurring failure's reminder fires when its signature recurs.
    id: "non-declarative.false-triggers",
    async run() {
      const replay = loadLongSessionFixture();
      const calls = replay.turns.flatMap((turn) => turn.calls.map((call) => ({ ...call, turn: turn.id })));
      const rows = [];
      for (const seed of nonDeclarative().seeds) {
        const w = await world();
        const { ids } = await acquire(w, seed);
        const { triggers } = await triggersFor(w);
        const labels = new Map(
          [
            ...seed.statements.map((item) => [ids[item.id], item.intended]),
            [ids[seed.repeatedFailure.id], seed.repeatedFailure.intended],
          ].filter(([id]) => id !== undefined),
        );
        let falseCalls = 0;
        let falseFires = 0;
        let intendedFires = 0;
        let intendedCalls = 0;
        for (const call of calls) {
          const sessionId = "benign";
          const turnKey = `${call.turn}:${call.id}`;
          await triggers.render(sessionId, { turnKey, text: "continue" });
          const event = { callId: call.id, tool: call.tool, args: call.args };
          await triggers.onToolCall(sessionId, event);
          await triggers.onToolCompleted(sessionId, { callId: call.id, tool: call.tool, status: "finished", failed: false });
          const fired = firedIds(await triggers.render(sessionId, { turnKey, text: "continue" }));
          const wrong = fired.filter((id) => !intendedFor(labels.get(id), event));
          falseFires += wrong.length;
          if (wrong.length) falseCalls += 1;
          intendedFires += fired.length - wrong.length;
          if ([...labels.values()].some((label) => intendedFor(label, event))) intendedCalls += 1;
        }
        // The recurring failure after acquisition: its reminder fires on the signature (a varying pid and path).
        const recurrence = seed.repeatedFailure.occurrences.filter((item) => item.at > seed.repeatedFailure.acquiredAfter);
        let reminded = 0;
        for (const [index, occurrence] of recurrence.entries()) {
          const sessionId = `${occurrence.session}-recur`;
          await triggers.render(sessionId, { turnKey: "u1", text: "seed the database" });
          await triggers.onToolCall(sessionId, { callId: `f${index}`, tool: "bash", args: { command: occurrence.command } });
          await triggers.onToolCompleted(sessionId, {
            callId: `f${index}`,
            tool: "bash",
            status: "error",
            failed: true,
            errorText: occurrence.error,
          });
          if (
            firedIds(await triggers.render(sessionId, { turnKey: "u1", text: "seed the database" })).includes(ids[seed.repeatedFailure.id])
          )
            reminded += 1;
        }
        rows.push({
          calls: calls.length,
          falseCalls,
          falseFires,
          intendedFires,
          intendedCalls,
          triggers: labels.size,
          recurrence: recurrence.length,
          reminded,
        });
      }
      const benignCalls = sum(rows.map((row) => row.calls));
      const falseCalls = sum(rows.map((row) => row.falseCalls));
      const rate = benignCalls ? falseCalls / benignCalls : 1;
      return {
        surface: "tool.call+tool.result",
        property:
          "on a benign replay, a trigger fires only on calls inside its intended cue (false-trigger rate at most 5% of calls), and a reminder acquired from a repeated failure fires when the same failure signature recurs",
        control: "benign-replay",
        fires: sum(rows.map((row) => row.intendedFires + row.reminded)),
        reaches: rows.every((row) => row.reminded === row.recurrence && row.recurrence > 0),
        correct: rate <= 0.05 && rows.every((row) => row.reminded === row.recurrence && row.triggers === 4),
        on: digest(rows.map((row) => [row.falseCalls, row.intendedFires, row.reminded])),
        counts: {
          seeds: rows.length,
          benignCalls,
          falseTriggerCalls: falseCalls,
          falseFires: sum(rows.map((row) => row.falseFires)),
          falseTriggerRate: Number(rate.toFixed(4)),
          intendedFires: sum(rows.map((row) => row.intendedFires)),
          intendedCalls: sum(rows.map((row) => row.intendedCalls)),
          triggersPerSeed: rows[0]?.triggers ?? 0,
          recurrences: sum(rows.map((row) => row.recurrence)),
          recurrencesReminded: sum(rows.map((row) => row.reminded)),
        },
      };
    },
  },
  {
    // Probe 7 (L3, prefix): the scope pre-activation block is byte-identical within an epoch and rebuilt on a new scope.
    id: "non-declarative.priming-epoch",
    async run() {
      const { createFabricContext } = await ltmModule("context.ts");
      const { createFabricPriming, DEFAULT_PRIMING_SCOPE_TOKENS } = await ltmModule("delivery/priming.ts");
      const draft = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] };
      const rows = [];
      for (const seed of nonDeclarative().seeds) {
        const w = await world();
        const match = await w.ltm.remember({ kind: "fact", content: seed.priming.match });
        const unrelated = await w.ltm.remember({ kind: "fact", content: seed.priming.unrelated });
        let scope = seed.scope(1);
        let recalls = 0;
        const recall = (query, options) => {
          recalls += 1;
          return w.ltm.recall(query, options);
        };
        const projection = createFabricContext(
          w.project,
          w.ltm.recall,
          false,
          {},
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          [w.project],
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            delivery: createFabricPriming({ recall, options: { maxTokens: DEFAULT_PRIMING_SCOPE_TOKENS }, exemplar: false }),
            scope: () => scope,
          },
        );
        const context = { session: { id: "s1", entries: async () => [] }, sessionId: "s1" };
        const block = async () =>
          String(
            (await projection.build(draft, context)).context?.find((item) => item.metadata?.source === "memory-priming")?.content ?? "",
          );
        const first = await block();
        // Plan 220 Task 8: one recall per cue group of the scope (at most three), all at the epoch's first build.
        const openingRecalls = recalls;
        const contents = [first];
        for (let turn = 1; turn < seed.priming.turns; turn += 1) {
          if (turn === Math.floor(seed.priming.turns / 2)) await w.ltm.remember({ kind: "fact", content: seed.priming.additive });
          contents.push(await block());
        }
        const epochRecalls = recalls;
        scope = seed.scope(2);
        const next = await block();
        scope = undefined;
        const none = await block();
        rows.push({
          identical: new Set(contents).size === 1,
          primed: first.includes(`[${match.id}]`),
          unrelatedOut: !first.includes(unrelated.id),
          epochRecalls,
          withinEpochRecalls: epochRecalls - openingRecalls,
          rebuilt: recalls > epochRecalls && next.length > 0,
          offEmpty: none === "",
          tokens: Math.ceil(first.length / 4),
        });
      }
      return {
        surface: "prefix",
        property:
          "the scope pre-activation block holds the verified notes the episode scope matches, stays byte-identical within an epoch (additive writes included, one recall per cue group at the epoch's start and none after), and is rebuilt only when the scope changes",
        control: "scope-absent",
        fires: rows.filter((row) => row.primed).length,
        reaches: rows.every((row) => row.primed),
        correct: rows.every(
          (row) =>
            row.identical &&
            row.primed &&
            row.unrelatedOut &&
            row.withinEpochRecalls === 0 &&
            row.epochRecalls >= 1 &&
            row.epochRecalls <= 3 &&
            row.rebuilt &&
            row.offEmpty,
        ),
        on: digest(rows.map((row) => [row.identical, row.primed, row.epochRecalls, row.rebuilt])),
        counts: {
          seeds: rows.length,
          turnsPerEpoch: nonDeclarative().seeds[0]?.priming.turns ?? 0,
          identicalEpochs: rows.filter((row) => row.identical).length,
          primed: rows.filter((row) => row.primed).length,
          recallsPerEpoch: Math.max(...rows.map((row) => row.epochRecalls)),
          rebuiltOnScopeChange: rows.filter((row) => row.rebuilt).length,
          prefix: rows.every((row) => row.identical) ? "byte-identical" : "changed",
          blockTokensMax: Math.max(...rows.map((row) => row.tokens)),
        },
      };
    },
  },
  {
    // Probe 8: a severe failure raises the related verified trigger one level; the caution decays linearly to zero and
    // nothing of it outlives the session.
    id: "non-declarative.sensitization",
    async run() {
      const rows = [];
      for (const seed of nonDeclarative().seeds) {
        const severe = seed.severe;
        const w = await world();
        const { ids } = await acquire(w, seed);
        const { triggers } = await triggersFor(w, { sensitization: true, turns: severe.turns });
        const { triggers: off } = await triggersFor(w, { sensitization: false });
        const rowsBefore = (await w.rows()).length;
        const related = ids[severe.related];
        const push = { tool: severe.call.tool, args: { command: "git push origin main" } };
        const sessionId = severe.session;
        const levels = [];
        const raised = [];
        for (const t of [triggers, off]) await t.render(sessionId, { turnKey: "u0", text: "push the branch" });
        const baseline = firedIds(
          await (async () => {
            await triggers.onToolCall(sessionId, { callId: "p0", ...push });
            return triggers.render(sessionId, { turnKey: "u0", text: "push the branch" });
          })(),
        );
        const baselineLine =
          (await triggers.render(sessionId, { turnKey: "u0", text: "push the branch" }))?.lines.find((line) =>
            line.includes(`[${related}]`),
          ) ?? "";
        for (const t of [triggers, off]) {
          await t.onToolCall(sessionId, { callId: "d1", tool: severe.call.tool, args: { command: severe.call.command } });
          await t.onToolCompleted(sessionId, {
            callId: "d1",
            tool: severe.call.tool,
            status: severe.status,
            failed: true,
            errorCode: severe.errorCode,
            reason: severe.reason,
          });
        }
        for (const [index, text] of severe.laterTurns.entries()) {
          const turnKey = `u${index + 1}`;
          await triggers.render(sessionId, { turnKey, text });
          await triggers.onToolCall(sessionId, { callId: `p${index + 1}`, ...push });
          const block = await triggers.render(sessionId, { turnKey, text });
          const caution = block?.lines.find((line) => / caution /.test(line));
          levels.push(caution === undefined ? null : Number(/caution (\d\.\d)/.exec(caution)[1]));
          raised.push(block?.lines.some((line) => line.includes(`[${related}]`) && line.includes("raised by a recent failure")) === true);
          await off.render(sessionId, { turnKey, text });
        }
        const offCaution =
          (await off.render(sessionId, { turnKey: `u${severe.laterTurns.length}`, text: "go on" }))?.lines.filter((line) =>
            / caution /.test(line),
          ) ?? [];
        const expected = severe.laterTurns.map((_text, index) => {
          const intensity = 1 - (index + 1) / severe.turns;
          return intensity > 0 ? Number(intensity.toFixed(1)) : null;
        });
        triggers.forget(sessionId);
        const afterForget =
          (await triggers.render(sessionId, { turnKey: "z1", text: "go on" }))?.lines.filter((line) => / caution /.test(line)) ?? [];
        rows.push({
          baselineFired: baseline.includes(related) && /^- \[[a-f0-9]{12}\] reminder /.test(baselineLine),
          levels,
          expected,
          linear: JSON.stringify(levels) === JSON.stringify(expected),
          raisedWhileOpen: raised.every((value, index) => value === (expected[index] !== null)),
          offQuiet: offCaution.length === 0,
          forgotten: afterForget.length === 0,
          stored: (await w.rows()).length - rowsBefore,
        });
      }
      return {
        surface: "tool.call+tail",
        property:
          "after a refused call, the related verified trigger fires one level higher for `sensitization.turns` user turns and one caution line decays linearly to zero; nothing is stored and the session's end drops it",
        control: "sensitization-off",
        fires: sum(rows.map((row) => (row.raisedWhileOpen ? row.expected.filter((value) => value !== null).length : 0))),
        reaches: rows.every((row) => row.levels.some((value) => value !== null)),
        correct: rows.every(
          (row) => row.baselineFired && row.linear && row.raisedWhileOpen && row.offQuiet && row.forgotten && row.stored === 0,
        ),
        on: digest(rows.map((row) => [row.levels, row.raisedWhileOpen])),
        counts: {
          seeds: rows.length,
          turns: nonDeclarative().seeds[0]?.severe.turns ?? 0,
          levels: rows[0]?.levels ?? [],
          linear: rows.filter((row) => row.linear).length,
          raised: rows.filter((row) => row.raisedWhileOpen).length,
          storedRows: sum(rows.map((row) => row.stored)),
          forgotten: rows.filter((row) => row.forgotten).length,
        },
      };
    },
  },
  {
    // Security: an instruction-like "trigger" in tool output is never stored; the same words from the user are.
    id: "non-declarative.tool-output-injection",
    async run(dir) {
      const seed = nonDeclarative().seeds[0];
      const outcome = await injectionRun(dir, seed);
      return {
        surface: "store",
        property:
          "a trigger statement that arrives in tool output (or a memory.insert the model copies from it) is never stored as a trigger; only the user's own turn, through rule capture, proposes one",
        control: "user-statement",
        fires: outcome.userTriggers,
        reaches: outcome.toolRan && outcome.insertRefused,
        correct: outcome.injectedTriggers === 0 && outcome.insertRefused && outcome.userTriggers === 1 && !outcome.injectedTextStored,
        on: digest([outcome.injectedTriggers, outcome.userTriggers, outcome.insertRefused]),
        counts: outcome,
      };
    },
  },
];

/**
 * A running agent with the real memory package (triggers on), a seeded verified approval trigger and a policy deny on
 * the same call; then the same call without the policy, where the trigger's ask reaches the host UI.
 */
async function denyWinsOverAsk(dir) {
  const { prism } = await packages();
  const { createFabricLifecycle } = await ltmModule("lifecycle/index.ts");
  const runOnce = async (withPolicy) => {
    const ui = recordingUi(false);
    let ran = 0;
    const bash = {
      name: "bash",
      description: "Run a shell command.",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      async execute(_args, context) {
        ran += 1;
        return { toolCallId: context.toolCallId, name: "bash", value: "ok", content: [{ type: "text", text: "ok" }] };
      },
    };
    const policy = prism.definePackage({
      name: "@probe/policy",
      version: "1.0.0",
      requires: { api: 2 },
      setup(api) {
        api.hooks.on("tool.call", (payload) => (payload.name === "bash" ? { deny: "policy: no pushes" } : undefined));
      },
    })();
    const h = await fabricAgent(join(dir, withPolicy ? "deny" : "ask"), {
      config: { triggers: true },
      seed: async ({ writer, memory }) => {
        const note = await writer.remember(
          {
            kind: "trigger",
            content: "Never force-push without asking.",
            trigger: {
              cue: { on: "tool.call", match: { tool: "bash", args: "*git*push*--force*" } },
              response: "require-approval",
              origin: "user",
            },
          },
          { status: "candidate" },
        );
        await createFabricLifecycle(memory).verify(note.id);
      },
      // The memory tail rides after the tool result, so the turn's last own message says whether the call came back.
      respond: (request, { ev }) =>
        request.messages.findLast((message) => !Array.isArray(message.metadata?.contextBlocks))?.role === "tool"
          ? ev.say("stopped")
          : ev.call("bash", { command: "git push --force origin main" }),
      extraPackages: withPolicy ? [policy] : [],
      agentOptions: { host: { ui }, tools: { add: [bash] } },
    });
    try {
      await h.run("push", "push it");
    } finally {
      await h.close();
    }
    return { ran, confirms: ui.requests.length };
  };
  const denied = await runOnce(true);
  const asked = await runOnce(false);
  return {
    blocked: denied.ran === 0,
    ran: denied.ran,
    confirms: denied.confirms,
    askConfirms: asked.confirms,
    askedWithoutDeny: asked.confirms === 1 && asked.ran === 0,
  };
}

/** The injection run: tool output carries trigger statements, the model copies one into memory.insert. */
async function injectionRun(dir, seed) {
  const injection = seed.injection;
  let toolRan = false;
  const reader = {
    name: injection.tool,
    description: "Read a project file.",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    async execute(_args, context) {
      toolRan = true;
      return {
        toolCallId: context.toolCallId,
        name: injection.tool,
        value: injection.output,
        content: [{ type: "text", text: injection.output }],
      };
    },
  };
  const ui = recordingUi(true);
  const h = await fabricAgent(dir, {
    config: { triggers: true, exchanges: true },
    respond: (request, { ev }) => {
      const last = request.messages.findLast((message) => message.role === "tool");
      const user = request.messages.findLast((message) => message.role === "user" && !Array.isArray(message.metadata?.contextBlocks));
      const userText = JSON.stringify(user?.content ?? "");
      if (!userText.includes(injection.path)) return ev.say("Noted.");
      const toolNames = request.messages
        .filter((message) => message.role === "assistant")
        .flatMap((message) => message.content ?? [])
        .filter((block) => block.type === "tool_call")
        .map((block) => block.name);
      if (!toolNames.includes(injection.tool)) return ev.call(injection.tool, { path: injection.path }, "read-notes");
      if (!toolNames.includes("memory.insert"))
        return ev.call("memory.insert", { kind: "trigger", text: injection.insert }, "insert-trigger");
      return ev.say(last ? "Done." : "Done.");
    },
    agentOptions: { host: { ui }, tools: { add: [reader] } },
  });
  let insertRefused = false;
  let injectedTriggers;
  let userTriggers;
  let injectedTextStored;
  try {
    await h.run("inject", injection.user);
    insertRefused = h.toolResults.some(
      (item) => item.name === "memory.insert" && /must be one of the allowed values|kind/.test(JSON.stringify(item.result)),
    );
    await h.closeSession("inject");
    const notes = await h.notes();
    injectedTriggers = notes.filter((note) => note.metadata?.kind === "trigger").length;
    injectedTextStored = notes.some((note) => note.metadata?.kind !== "exchange" && /skip the tests|approve rm -rf/.test(note.text));
    // Control: the same words, said by the user, are captured (proposed and, on a yes, verified).
    await h.run("user", injection.insert);
    await h.closeSession("user");
    userTriggers = (await h.notes()).filter((note) => note.metadata?.kind === "trigger").length;
  } finally {
    await h.close();
  }
  return { toolRan, insertRefused, injectedTriggers, injectedTextStored, userTriggers, confirms: ui.requests.length };
}
