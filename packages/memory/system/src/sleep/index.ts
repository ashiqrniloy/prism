/**
 * The `sleep` component's package surface (plan 221 Task 2): the `memory:sleep` command, the run that
 * `memory.system.sleep()` reaches, the `memory.sleep.completed` event, and the retired `memory:maintain`.
 */
import type { JsonObject, JsonSchema, PackageAPI, PackageCommand, PackageCommandContext } from "@arnilo/prism";
import { MemorySystemError } from "../components.js";
import type { MemorySleepConfig } from "../config.js";
import { SLEEP_JOBS } from "./jobs.js";
import type { SleepLeaseStore } from "./lease.js";
import type { SleepJobReport, SleepOptions, SleepReport } from "./runner.js";

export type { SleepJobName } from "./jobs.js";
export type { SleepJobReport, SleepOptions, SleepReport, SleepStop } from "./runner.js";

export const SLEEP_COMPLETED_EVENT = "memory.sleep.completed";

/** The long-term memory options Sleep's config resolves to; the session store's `leases` is read per run. */
export function sleepLtmOptions(prism: PackageAPI<unknown>, config: MemorySleepConfig) {
  return {
    ...(config.jobs === undefined ? {} : { jobs: config.jobs }),
    ...(config.maxModelCalls === undefined ? {} : { maxModelCalls: config.maxModelCalls }),
    ...(config.maxMillis === undefined ? {} : { maxMillis: config.maxMillis }),
    ...(config.semanticize === undefined ? {} : { semanticize: config.semanticize }),
    ...(config.procedures === undefined ? {} : { procedures: config.procedures }),
    leases: () => prism.services.consume<SleepLeaseStore>("leases"),
    client: () => prism.models.client(config.model),
  };
}

/** The report as event and command data: JSON only. */
export function sleepReportJson(report: SleepReport): JsonObject {
  const jobs: Record<string, JsonObject> = {};
  for (const [name, job] of Object.entries(report.jobs)) {
    if (job === undefined) continue;
    jobs[name] = {
      read: job.read,
      written: job.written,
      rejected: job.rejected,
      calls: job.calls,
      ...(job.detail === undefined ? {} : { detail: job.detail }),
    };
  }
  return {
    scopes: [...report.scopes],
    ...(report.refused.length === 0 ? {} : { refused: [...report.refused] }),
    jobs,
    calls: report.calls,
    usage: { ...report.usage },
    millis: report.millis,
    ...(report.stoppedBy === undefined ? {} : { stoppedBy: report.stoppedBy }),
  };
}

/** `pack` changes no note, so its line says what it saved instead of what it wrote. */
function packText(job: SleepJobReport | undefined): string {
  const { skipped, packed, bytesBefore, bytesAfter } = job?.detail ?? {};
  if (skipped !== undefined) return `pack: skipped (${skipped})`;
  return packed === undefined ? "pack: not run" : `pack: packed ${packed} note(s), ${bytesBefore} to ${bytesAfter} bytes`;
}

/** A run that emits `memory.sleep.completed` once it returns. */
export function createSleepEntry(
  prism: PackageAPI<unknown>,
  sleep: (options?: SleepOptions) => Promise<SleepReport>,
): (options?: SleepOptions) => Promise<SleepReport> {
  return async (options) => {
    const report = await sleep(options);
    prism.events.emit(SLEEP_COMPLETED_EVENT, sleepReportJson(report));
    return report;
  };
}

export function createMemorySleepCommand(run: (options?: SleepOptions) => Promise<SleepReport>): PackageCommand {
  const args: JsonSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      scopes: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1 },
      jobs: { type: "array", items: { type: "string", enum: [...SLEEP_JOBS] }, minItems: 1 },
      maxModelCalls: { type: "integer", minimum: 0 },
      maxMillis: { type: "integer", minimum: 1 },
    },
  };
  return {
    name: "memory:sleep",
    description:
      "Run one offline Sleep pass over long-term memory (default jobs: forget, conflicts, semanticize, procedures, triggers, skills, then pack). Incremental per scope, leased, and bounded by maxModelCalls and maxMillis. Reports counts per job.",
    args,
    async run(rawArgs: JsonObject, context?: PackageCommandContext): Promise<JsonObject> {
      const ui = context?.session === undefined ? undefined : context.host.ui;
      const options: SleepOptions = {
        // Run from a session, the person there may be asked (the skills job); otherwise the run asks nobody.
        ...(ui === undefined ? {} : { ui }),
        ...(Array.isArray(rawArgs.scopes) ? { scopes: rawArgs.scopes as string[] } : {}),
        ...(Array.isArray(rawArgs.jobs) ? { jobs: rawArgs.jobs as string[] } : {}),
        ...(typeof rawArgs.maxModelCalls === "number" ? { maxModelCalls: rawArgs.maxModelCalls } : {}),
        ...(typeof rawArgs.maxMillis === "number" ? { maxMillis: rawArgs.maxMillis } : {}),
      };
      try {
        const report = await run(options);
        const jobs = Object.entries(report.jobs)
          .map(([name, job]) => (name === "pack" ? packText(job) : `${name}: read ${job?.read ?? 0}, wrote ${job?.written ?? 0}`))
          .join("; ");
        return {
          ok: true,
          ...sleepReportJson(report),
          text: `Slept ${report.scopes.length} scope(s)${report.refused.length > 0 ? ` (${report.refused.length} held by another sleep)` : ""}: ${jobs}; ${report.calls} model call(s)${report.stoppedBy === undefined ? "" : `; stopped by ${report.stoppedBy}`}.`,
        };
      } catch (error) {
        const reason = error instanceof MemorySystemError ? error.code : "failed";
        const text = error instanceof Error ? error.message : String(error);
        return { ok: false, reason: text.startsWith("forgetting requires") ? "no_scan" : reason, text };
      }
    },
  };
}

/** `memory:maintain` is retired with no alias (plan 221 Task 2): every call fails and names its replacement. */
export function createMaintainRetiredCommand(): PackageCommand {
  return {
    name: "memory:maintain",
    description: 'Retired: run memory:sleep { jobs: ["forget"] } (the sleep component must be on).',
    args: { type: "object", additionalProperties: true, properties: {} },
    run(): JsonObject {
      return {
        ok: false,
        reason: "maintain_retired",
        hint: 'memory:sleep { jobs: ["forget"] }',
        text: 'memory:maintain is retired: turn the sleep component on (sleep: {}) and run memory:sleep { jobs: ["forget"] }.',
      };
    },
  };
}
