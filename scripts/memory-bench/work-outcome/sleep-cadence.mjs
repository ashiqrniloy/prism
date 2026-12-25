/**
 * Plan 221 Task 7 (gate M-5): the host's Sleep cadence in the persona runners. After every `every`th session of a
 * persona, the host sleeps each of the persona's projects once (`memory:sleep`, no session: the skills job asks
 * nobody), the way an overnight scheduler sleeps a whole store. Each pass is a fresh agent over the persona's store
 * with the arm's memory-system config for that project; its model calls go through the job's metered providers.
 *
 * Reports carry counts only: per pass the scopes slept, per job read/written/rejected/calls, total calls, usage,
 * millis and any stop. No note text.
 */
import { Database } from "bun:sqlite";
import { stat } from "node:fs/promises";
import { createAgent, createMemorySessionStore } from "@arnilo/prism";
import memorySystem from "@arnilo/prism-memory-system";

/** A SQLite store's size on disk: the file plus its WAL, if any (gate M-5's Z3 reads it). */
export async function fileBytes(path) {
  const size = async (file) => (await stat(file).catch(() => null))?.size ?? 0;
  return (await size(path)) + (await size(`${path}-wal`));
}

/**
 * What a store holds by lifecycle tier (plan 223 Task 0.6): records and text bytes, active against archived or retired.
 * Sleep archives and never deletes, so file bytes cannot show what `forget` took out of recall. Counts only.
 */
export function storeTiers(path) {
  const out = {
    active: { notes: 0, textBytes: 0 },
    archived: { notes: 0, textBytes: 0 },
    retired: { notes: 0, textBytes: 0 },
    archivedByKind: {},
  };
  const db = new Database(path, { readonly: true });
  try {
    for (const { text, record } of db.query("select text, record from semantic_memory").iterate()) {
      const metadata = JSON.parse(record).metadata ?? {};
      const tier = metadata.status === "archived" || metadata.status === "retired" ? metadata.status : "active";
      out[tier].notes += 1;
      out[tier].textBytes += Buffer.byteLength(text ?? "");
      const kind = metadata.fabric?.kind ?? "unknown";
      if (tier === "archived") out.archivedByKind[kind] = (out.archivedByKind[kind] ?? 0) + 1;
    }
  } finally {
    db.close();
  }
  return out;
}

/**
 * Sleep's output bound. At the runs' 16,384 Hy4 Flash spent it all on reasoning in 2 of 3 consolidation calls and
 * answered nothing, which Sleep reads as "nothing to learn"; at 60,000 the same calls answered in about 19,000.
 */
export const SLEEP_MAX_OUTPUT_TOKENS = 60_000;
const sleepModel = (model) => ({
  ...model,
  parameters: {
    ...model.parameters,
    maxTokens: Math.min(SLEEP_MAX_OUTPUT_TOKENS, model.limits?.maxOutputTokens ?? SLEEP_MAX_OUTPUT_TOKENS),
  },
});

/** True when the session at `index` (0-based) closes a sleep cycle of `every` sessions. */
export const sleepDue = (index, every) => every > 0 && (index + 1) % every === 0;

/**
 * The job's providers for Sleep's calls. The pinned product sends no session id with them, and OpenCode Go refuses such
 * a call, so Sleep did nothing there without a word (plan 223 Task 0.6's smoke; fixed in the product after the pin).
 * An id is added only when the call has none, and every failed call is counted, so a silent Sleep shows in the report.
 */
export function sleepProviders(providers, totals) {
  const sessionId = `memory.sleep:${crypto.randomUUID()}`;
  return providers.map((provider) =>
    Object.create(provider, {
      generate: {
        value: async function* (request) {
          let failed = true;
          try {
            for await (const event of provider.generate(
              request.options?.sessionId ? request : { ...request, options: { ...request.options, sessionId } },
            )) {
              if (event.type === "done") {
                failed = false;
                if (event.stopReason === "max_output_tokens") totals.truncated += 1;
              }
              yield event;
            }
          } finally {
            if (failed) totals.modelFailures += 1;
          }
        },
      },
    }),
  );
}

/** One sleep pass's report as counts (the command's JSON, minus its text line). */
export function sleepPassCounts(out) {
  // A reason is a short code (reports carry no text); anything else reads "failed".
  const code = String(out?.reason ?? "failed");
  if (out?.ok !== true) return { ok: false, reason: /^[\w.:-]{1,60}$/.test(code) ? code : "failed" };
  return {
    ok: true,
    scopes: Array.isArray(out.scopes) ? out.scopes.length : 0,
    refused: Array.isArray(out.refused) ? out.refused.length : 0,
    calls: Number(out.calls ?? 0),
    usage: {
      inputTokens: Number(out.usage?.inputTokens ?? 0),
      outputTokens: Number(out.usage?.outputTokens ?? 0),
      cacheReadTokens: Number(out.usage?.cacheReadTokens ?? 0),
    },
    millis: Number(out.millis ?? 0),
    stoppedBy: out.stoppedBy ?? null,
    jobs: Object.fromEntries(
      Object.entries(out.jobs ?? {}).map(([name, job]) => [
        name,
        {
          read: Number(job.read ?? 0),
          written: Number(job.written ?? 0),
          rejected: Number(job.rejected ?? 0),
          calls: Number(job.calls ?? 0),
        },
      ]),
    ),
  };
}

/** An empty running total over a persona's sleeps (Z4 reads it per pass and per job). */
export function emptySleepTotals() {
  return {
    sleeps: 0,
    passes: 0,
    failed: 0,
    modelFailures: 0,
    truncated: 0,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    millis: 0,
    stopped: {},
    jobs: {},
    perPass: [],
  };
}

export function addSleepPass(totals, counts, { session }) {
  totals.passes += 1;
  if (!counts.ok) {
    totals.failed += 1;
    totals.perPass.push({ session, ok: false, reason: counts.reason });
    return totals;
  }
  totals.calls += counts.calls;
  totals.inputTokens += counts.usage.inputTokens;
  totals.outputTokens += counts.usage.outputTokens;
  totals.millis += counts.millis;
  if (counts.stoppedBy) totals.stopped[counts.stoppedBy] = (totals.stopped[counts.stoppedBy] ?? 0) + 1;
  for (const [name, job] of Object.entries(counts.jobs)) {
    const into = (totals.jobs[name] ??= { read: 0, written: 0, rejected: 0, calls: 0 });
    for (const key of Object.keys(into)) into[key] += job[key];
  }
  totals.perPass.push({
    session,
    ok: true,
    calls: counts.calls,
    tokens: counts.usage.inputTokens + counts.usage.outputTokens,
    millis: counts.millis,
    written: Object.values(counts.jobs).reduce((sum, job) => sum + job.written, 0),
    ...(counts.stoppedBy ? { stoppedBy: counts.stoppedBy } : {}),
  });
  return totals;
}

/**
 * Sleeps every project of the persona once. `systemFor(project)` gives the arm's memory-system config for that project
 * (with `sleep` on); `providerPackage` the job's metered providers.
 */
export async function sleepPersona({ projects, systemFor, model, providerPackage, totals, session }) {
  totals.sleeps += 1;
  for (const project of projects) {
    const agent = await createAgent({
      model: sleepModel(model),
      compaction: false,
      packages: [providerPackage, memorySystem(systemFor(project))],
      slots: { store: createMemorySessionStore() },
    });
    try {
      let out;
      try {
        out = await agent.commands.run("memory:sleep", {});
      } catch (error) {
        out = { ok: false, reason: error?.code ?? "threw" };
      }
      addSleepPass(totals, sleepPassCounts(out), { session });
    } finally {
      await agent.dispose();
    }
  }
  return totals;
}
