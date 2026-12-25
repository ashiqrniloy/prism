import type { JsonObject, JsonSchema, PackageCommand } from "@arnilo/prism";
import { MemoryValidationError } from "@arnilo/prism-memory-system/core";
import type { Curator } from "../consolidate/curator.js";
import { reportJson } from "../consolidate/curator.js";
import type { WikiPassReport } from "../consolidate/pass.js";
import { WRITE_SCOPES } from "../consolidate/triggers.js";
import type { WikiScopeLevel } from "../ontology/types.js";

export const WIKI_CONSOLIDATE_COMMAND_NAME = "wiki:consolidate";

export function renderPass(report: WikiPassReport): string {
  const calls = `${report.modelCalls} model call${report.modelCalls === 1 ? "" : "s"}${report.correctionCalls > 0 ? ` (${report.correctionCalls} repair)` : ""}`;
  const tokens = `${report.inputTokens} in / ${report.outputTokens} out / ${report.cacheReadTokens} cached tokens`;
  const rejected = report.rejected.trust + report.rejected.secret + report.rejected.invalid;
  const failures = Object.entries(report.failures)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, count]) => `${code} ${count}`)
    .join(", ");
  return [
    `${report.trigger} pass ${report.at}: ${report.due} due, ${report.subjects} concept${report.subjects === 1 ? "" : "s"} written, ${report.edits} edit${report.edits === 1 ? "" : "s"}, ${report.binds} bound, ${report.declined} declined, ${report.left} left due.`,
    `${calls}; ${tokens}.`,
    ...(rejected > 0
      ? [`rejected: trust ${report.rejected.trust}, secret ${report.rejected.secret}, invalid ${report.rejected.invalid}.`]
      : []),
    ...(failures ? [`left due: ${failures}.`] : []),
    ...(report.reconciled.removed + report.reconciled.stale + report.reconciled.repointed > 0
      ? [
          `memory changes: ${report.reconciled.removed} claim${report.reconciled.removed === 1 ? "" : "s"} retracted, ${report.reconciled.stale} marked for repair, ${report.reconciled.repointed} citation${report.reconciled.repointed === 1 ? "" : "s"} repointed.`,
        ]
      : []),
  ].join("\n");
}

const ARGS: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    scopes: { type: "array", items: { type: "string", enum: [...WRITE_SCOPES] }, minItems: 1 },
    maxSubjects: { type: "integer", minimum: 1 },
  },
};

/** `{ scopes?, maxSubjects? }`, checked again here: a scheduler's stored input is not trusted to have been validated. */
function parseArgs(args: JsonObject | undefined): { scopes?: readonly WikiScopeLevel[]; maxSubjects?: number } {
  const out: { scopes?: readonly WikiScopeLevel[]; maxSubjects?: number } = {};
  if (args?.scopes !== undefined) {
    const scopes = args.scopes;
    if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((scope) => !(WRITE_SCOPES as readonly unknown[]).includes(scope))) {
      throw new MemoryValidationError(`wiki:consolidate scopes is a non-empty list of ${WRITE_SCOPES.join(", ")}`);
    }
    out.scopes = [...new Set(scopes as WikiScopeLevel[])];
  }
  if (args?.maxSubjects !== undefined) {
    if (typeof args.maxSubjects !== "number" || !Number.isSafeInteger(args.maxSubjects) || args.maxSubjects < 1) {
      throw new MemoryValidationError("wiki:consolidate maxSubjects is a positive integer");
    }
    out.maxSubjects = args.maxSubjects;
  }
  return out;
}

/**
 * `wiki:consolidate { scopes?, maxSubjects? }`: one concept pass now, inline, over every due subject in the readable
 * write scopes. It first reads every cited memory note back, so a host that schedules it after `memory:sleep` has
 * Sleep's supersessions, merges and archives applied to the claims in the same run.
 */
export function createWikiConsolidateCommand(curator: Curator): PackageCommand {
  return {
    name: WIKI_CONSOLIDATE_COMMAND_NAME,
    description:
      "Run one concept pass now: apply memory's changes to the claims, then consolidate cited evidence into the ontology. Makes model calls, at most one per due subject (maxSubjects caps them).",
    args: ARGS,
    async run(args, context): Promise<JsonObject> {
      const narrow = parseArgs(args);
      const report = await curator.runNow({ ...narrow, ...(context?.session === undefined ? {} : { session: context.session }) });
      if (report === undefined) return { text: "wiki: not available." };
      return { ...reportJson(report), text: report.due === 0 ? "wiki: nothing is due." : renderPass(report) };
    },
  };
}
