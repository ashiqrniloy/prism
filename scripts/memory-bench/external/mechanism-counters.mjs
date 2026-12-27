/**
 * Plan 220.1 Task 11: the mechanism counters every external adapter reports (AMA-Bench, FrontierMemory), so an external
 * run also shows whether the treatment arm's capabilities activated. Counts and ids only, never text.
 *
 * The block sources are gate M-4.1's (`work-outcome/m41-run.mjs` `m41Observer`): `fabric-triggers` (conditioned
 * responses, their fires, raises and cautions), `fabric-procedures` (cue-delivered procedures), `memory-priming` (scope
 * and exemplar priming), `fabric-rules` (standing rules, captured rules among them). Tool calls count `memory.*` use and
 * lesson writes; the session ledger gives STM's observations and Rehearsal's writes.
 *
 * ```js
 * const record = createMechanismRecord();
 * const agent = await createAgent({ packages: [..., mechanismObserver(record)] });
 * // ... run, dispose ...
 * addLedgerCounters(record, await sessionStore.list(sessionId));
 * const counters = mechanismCounters(record);
 * ```
 */
import { definePackage } from "@arnilo/prism";
import { requestContextBlocks } from "../multi-session-live.mjs";
import { findTyped } from "../work-outcome/run.mjs";

export const MECHANISM_COUNTER_KEYS = Object.freeze([
  "requests",
  "memoryBlockRequests",
  "triggerBlocks",
  "triggerFires",
  "raised",
  "cautionBlocks",
  "proceduresDelivered",
  "primedItems",
  "rulesItems",
  "probationItems",
  "tailItems",
  "userNoteItems",
  "memoryToolCalls",
  "recallCalls",
  "lessonWrites",
  "asks",
  "captureAsks",
  "stmObservations",
  "stmErrors",
  "rehearsalPasses",
]);

/** A fresh record: counters plus the id sets the delivered-item counts read from. */
export function createMechanismRecord() {
  return {
    counters: Object.fromEntries(MECHANISM_COUNTER_KEYS.map((key) => [key, 0])),
    rehearsalWrites: {},
    procedures: new Set(),
    primed: new Set(),
    rules: new Set(),
    // The opening turn's lanes (gate M-4.1 FrontierMemory: uncounted, they looked like no delivery at all).
    probation: new Set(),
    tail: new Set(),
    userNotes: new Set(),
  };
}

/**
 * The observer package: every main-model request's memory blocks, every tool call's memory use. `isMain(request)`
 * picks the main agent's requests when the same agent's providers also serve workers (default: every request that
 * offers tools).
 */
export function mechanismObserver(record, { isMain = (request) => (request.tools ?? []).length > 0, name = "mechanism-observer" } = {}) {
  return definePackage({
    name,
    version: "0.13.0",
    requires: { api: 4 },
    setup(api) {
      api.hooks.on("model.request", (request) => {
        if (!isMain(request)) return;
        const counters = record.counters;
        counters.requests += 1;
        const blocks = requestContextBlocks(request);
        let memory = false;
        for (const block of blocks) {
          if (block.source === "fabric-triggers") {
            memory = true;
            counters.triggerBlocks += 1;
            counters.triggerFires += Number(block.fired ?? 0);
            counters.raised += Number(block.raised ?? 0);
            if (Number(block.caution ?? 0) > 0) counters.cautionBlocks += 1;
          }
          if (block.source === "fabric-procedures") {
            memory = true;
            for (const id of block.itemIds ?? []) record.procedures.add(id);
          }
          if (block.source === "memory-priming") {
            memory = true;
            for (const id of block.itemIds ?? []) record.primed.add(id);
          }
          if (block.source === "fabric-rules") {
            memory = true;
            for (const id of block.itemIds ?? []) record.rules.add(id);
          }
          const lane = { "fabric-probation": record.probation, "fabric-semantic": record.tail, "fabric-user-notes": record.userNotes }[
            block.source
          ];
          if (lane !== undefined) for (const id of block.itemIds ?? []) lane.add(id);
          if (String(block.source).startsWith("fabric") || String(block.source).startsWith("memory")) memory = true;
        }
        if (memory) counters.memoryBlockRequests += 1;
      });
      api.hooks.on("tool.call", (call) => {
        const name = String(call.name ?? "");
        if (!name.startsWith("memory.")) return;
        record.counters.memoryToolCalls += 1;
        if (name === "memory.recall") record.counters.recallCalls += 1;
        if (name === "memory.insert" && (call.arguments?.tags ?? []).includes("lesson")) record.counters.lessonWrites += 1;
      });
    },
  });
}

/** A host confirm, classified the way gate M-4.1 does: a kernel approval ask (a trigger) or rule capture's confirm. */
export function countConfirm(record, request) {
  const title = String(request?.title ?? "");
  if (title.startsWith("Approve tool ")) record.counters.asks += 1;
  if (title.startsWith("Activate ")) record.counters.captureAsks += 1;
}

/** STM's observations and Rehearsal's reports, from a session ledger (read after dispose). */
export function addLedgerCounters(record, ledger) {
  const observations = findTyped(ledger, "memory.session.observations.recorded").flatMap((entry) => entry.observations ?? []);
  record.counters.stmObservations += observations.length;
  record.counters.stmErrors += observations.filter((observation) => observation.kind === "error").length;
  for (const entry of findTyped(ledger, "memory.session.rehearsal.recorded")) {
    record.counters.rehearsalPasses += 1;
    for (const [kind, n] of Object.entries(entry.report?.written ?? {}))
      record.rehearsalWrites[kind] = (record.rehearsalWrites[kind] ?? 0) + Number(n);
  }
}

/** The plain counters: numbers, the delivered-item counts, and Rehearsal's writes by kind. */
export function mechanismCounters(record) {
  return {
    ...record.counters,
    proceduresDelivered: record.procedures.size,
    primedItems: record.primed.size,
    rulesItems: record.rules.size,
    probationItems: record.probation.size,
    tailItems: record.tail.size,
    userNoteItems: record.userNotes.size,
    rehearsalWrites: { ...record.rehearsalWrites },
  };
}

/** Sum counters across rows (numbers add; `rehearsalWrites` adds per kind). */
export function sumMechanismCounters(list) {
  const total = { ...Object.fromEntries(MECHANISM_COUNTER_KEYS.map((key) => [key, 0])), rehearsalWrites: {} };
  for (const counters of list) {
    if (!counters) continue;
    for (const key of MECHANISM_COUNTER_KEYS) total[key] += Number(counters[key] ?? 0);
    for (const [kind, n] of Object.entries(counters.rehearsalWrites ?? {}))
      total.rehearsalWrites[kind] = (total.rehearsalWrites[kind] ?? 0) + Number(n);
  }
  return total;
}

/** Whether any treatment mechanism showed (a delivered block, a fire, a capture ask, a Rehearsal procedure or trigger). */
export function mechanismsActivated(counters) {
  if (!counters) return false;
  const written = counters.rehearsalWrites ?? {};
  return (
    counters.triggerBlocks > 0 ||
    counters.proceduresDelivered > 0 ||
    counters.primedItems > 0 ||
    counters.rulesItems > 0 ||
    counters.captureAsks > 0 ||
    counters.lessonWrites > 0 ||
    Number(written.procedure ?? 0) + Number(written.trigger ?? 0) > 0
  );
}
