/**
 * Plan 209 Task 6: the argv of one work-outcome child. A leaf module (no imports), so `campaign.mjs` can build it
 * synchronously without loading the screen module, which itself imports the campaign.
 */
/** The work-outcome child's argv (the campaign adds `timeout` and `bun`). */
export function screen209WorkArgv(job, { output, maxInput }) {
  return [
    "scripts/memory-bench/work-outcome/live.mjs",
    "--job",
    job.id,
    "--model",
    `${job.provider}/${job.model}`,
    "--arm",
    job.arm,
    "--simulator",
    job.simulator,
    "--judges",
    job.judges,
    "--partition",
    job.subset,
    "--max-input-tokens",
    String(maxInput),
    "--concurrency",
    String(job.concurrency),
    "--judge-calls",
    String(job.judgeCalls),
    "--output",
    output,
    ...(job.personaLimit ? ["--personas", String(job.personaLimit)] : []),
    ...(job.personaIds ? ["--persona-ids", job.personaIds.join(",")] : []),
    ...(job.freeOnly ? ["--free-only"] : []),
    // Plan 223 Task 1, amendment 1: a leg's smoke leaves the claim audit to the gate.
    ...(job.auditClaims === false ? ["--no-claim-audit"] : []),
    ...(job.fabricOverlay ? ["--fabric-overlay", JSON.stringify(job.fabricOverlay)] : []),
    ...(job.worker ? ["--worker", job.worker] : []),
    ...(job.rehearsalModel ? ["--rehearsal-model", job.rehearsalModel] : []),
    ...(job.gate ? ["--gate", job.gate] : []),
    // Plan 220 Task 8: gate M-4's recurring-failure jobs name their persona family.
    ...(job.workFamily ? ["--family", job.workFamily] : []),
    // Plan 223 Task 0.6: the long-lived persona harness.
    ...(job.harness ? ["--harness", job.harness] : []),
  ];
}
