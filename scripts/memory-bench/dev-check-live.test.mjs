/**
 * Gate A-dev's live path without a network: the real campaign, the real job children and the real cash guard, in front of a
 * mock of the model hosts (`fixtures-dev-check-upstream.mjs`). It runs in its own folder, so its checkpoints, stores and
 * ledger never meet a real run's.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ADEV_JUDGE_CALLS, ADEV_RUNS, adevGo, adevJobs } from "./dev-check.mjs";
import { openCashLedger } from "./dev-check-cash.mjs";
import { ADEV_LEGS, legModels } from "./dev-check-legs.mjs";

const REPO = resolve(import.meta.dir, "../..");
const MOCK = join(import.meta.dir, "fixtures-dev-check-upstream.mjs");
const TIMEOUT = 240_000;
/** Downloaded data, not in the repository: LoCoMo with its scorer's Python, and AMA-Bench. */
const CACHE = ".cache/memory-bench";
const DATA = [
  `${CACHE}/locomo.json`,
  `${CACHE}/locomo.json.license.json`,
  `${CACHE}/python`,
  `${CACHE}/219/ama-bench/open_end_qa_set.jsonl`,
];
let dir;
/** One campaign over the named smoke jobs, from a script of its own, as the coordinator would start it. */
const RUNNER = `
import { runCampaign } from ${JSON.stringify(join(import.meta.dir, "campaign.mjs"))};
import { writeFileSync } from "node:fs";
import { adevSpec, buildAdevManifest, finishedJob, finishedJobs, preflightAdev } from ${JSON.stringify(join(import.meta.dir, "dev-check.mjs"))};
const [out, names, edit] = process.argv.slice(2);
const { journal = "journal", leg = "glm-flash", skipOrder = false, keepIds = false, ...change } = JSON.parse(edit ?? "{}");
let built;
let finished = [];
const spec = adevSpec({ phase: "smoke", leg, waitMs: 200, ledgerPath: out + "/cash.sqlite" });
await runCampaign("gateADev", { parallelArms: 3, spec: {
  ...spec,
  evidence: out + "/runs",
  logs: out + "/logs",
  assertPin: async () => {},
  // Its own folder holds no smoke of another leg, whatever this checkout has run since.
  preflight: async (manifest) => {
    if (!skipOrder) await preflightAdev(manifest, { root: out, ledgerPath: out + "/cash.sqlite" });
  },
  build: async () => {
    const manifest = await buildAdevManifest({ phase: "smoke", leg, tree: { commit: "1".repeat(40) } });
    const wanted = names.split(",");
    const jobs = manifest.jobs
      .filter((job) => wanted.includes(job.block + "/" + job.arm))
      .map((job) => ({ ...job, concurrency: job.concurrency && 1, ...change[job.arm], id: keepIds ? job.id : out.split("/").at(-1) + "." + job.id }));
    built = { ...manifest, jobs, productRevision: Object.fromEntries(jobs.map((job) => [job.role, "a".repeat(64)])), results: [], journalPath: out + "/" + journal + ".json", summaryPath: out + "/summary.json" };
    return built;
  },
  childEnv: (job) => {
    const env = spec.childEnv(job);
    return { ...env, BUN_OPTIONS: ${JSON.stringify(`--preload=${MOCK} `)} + env.BUN_OPTIONS };
  },
  finishedJob: (job) => finishedJob(finished, job, built),
  write: async () => {
    finished = await finishedJobs(out + "/execution.json");
    writeFileSync(out + "/execution.json", JSON.stringify({ ...built, finished }));
  },
} });
`;
/** The claim audit alone, through the real judges' path: panel, diagnostic budget, wire proxy, cash guard, stream parser. */
const AUDIT = `
import { createClaimPanel, judgeClaims, openClaimJudges } from ${JSON.stringify(join(import.meta.dir, "ontology-audit.mjs"))};
import { judgeBreaker } from ${JSON.stringify(join(import.meta.dir, "work-outcome/live.mjs"))};
const [out, budget] = process.argv.slice(2);
const calls = Number(budget);
const panel = await openClaimJudges({ refs: ${JSON.stringify(legModels("glm-flash").judges)}, calls, root: out + "/wire", quota: {}, limits: { inputTokens: calls * 900_000 } });
const breaker = judgeBreaker(panel.judges);
const claims = Array.from({ length: 28 }, (_, i) => ({ id: "c" + i, text: "claim " + i, notes: ["note"], cites: ["n"] }));
const rows = await judgeClaims(claims, { panel: createClaimPanel({ judges: breaker.judges }), retries: 2 });
await panel.account();
let stopped = null;
try { breaker.check(); } catch (error) { stopped = error.name; }
console.log(JSON.stringify({ judged: rows.filter((row) => row.judged).length, attempts: panel.usage().wireAttempts, failures: breaker.failures(), stopped }));
await panel.close();
process.exit(0);
`;
async function campaign(name, jobs, { edit = {}, limit, wire } = {}) {
  const out = join(dir, "out", name);
  mkdirSync(out, { recursive: true });
  const child = Bun.spawn(["timeout", "200s", "bun", join(dir, "runner.mjs"), out, jobs.join(","), JSON.stringify(edit)], {
    cwd: dir,
    env: {
      ...process.env,
      PRISM_LIVE_ENV_FILE: join(dir, "live.env"),
      PRISM_MEMORY_BENCH_SOURCE: "",
      ...(wire ? { DEV_CHECK_MOCK_WIRE: wire } : {}),
      ...(limit ? { DEV_CHECK_MOCK_LIMIT: String(limit) } : {}),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = (await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])).join("\n");
  await child.exited;
  if (!existsSync(join(out, `${edit.journal ?? "journal"}.json`))) return { text, calls: [], reports: [] };
  const ledger = openCashLedger(join(out, "cash.sqlite"));
  const calls = ledger.summary();
  const state = Object.fromEntries(ledger.jobs().map((row) => [row.job, row]));
  ledger.close();
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  const stores = Object.fromEntries(
    readdirSync(join(out, "jobs")).map((file) => [
      file.replace(/\.jsonl$/, ""),
      readFileSync(join(out, "jobs", file), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === "store")
        .map((row) => row.path),
    ]),
  );
  return {
    text,
    calls,
    state,
    stores,
    journal: read(join(out, `${edit.journal ?? "journal"}.json`)),
    results: read(join(out, "summary.json")).results,
    reports: readdirSync(join(out, "runs"))
      .filter((file) => file.endsWith(".json"))
      .map((file) => read(join(out, "runs", file))),
  };
}
const total = (calls, key, pick = () => true) => calls.filter(pick).reduce((sum, row) => sum + row[key], 0);
const id = (name, block, arm, leg = "glm-flash") => `${name}.223-adev-${leg}-smoke.${block}.${arm}`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "adev-live-"));
  for (const name of ["scripts", "packages", "src", "docs", "node_modules", "package.json", "tsconfig.json"])
    symlinkSync(join(REPO, name), join(dir, name));
  for (const name of DATA.filter((path) => existsSync(join(REPO, path)))) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    symlinkSync(join(REPO, name), join(dir, name));
  }
  writeFileSync(join(dir, "runner.mjs"), RUNNER);
  writeFileSync(join(dir, "audit.mjs"), AUDIT);
  writeFileSync(join(dir, "live.env"), "ANTHROPIC_API_KEY=mock-value-0a1b2c3d4e\nBEDROCK_API_KEY=mock-value-5f6a7b8c9d\n");
});
// The links are removed as links: nothing outside the folder is touched.
afterAll(() => dir && rmSync(dir, { recursive: true, force: true }));

describe("a campaign in front of mock model hosts", () => {
  test(
    "every_call_is_metered_once_and_each_arm_opens_its_own_store",
    async () => {
      const run = await campaign("arms", ["work-outcome/P", "work-outcome/agent", "work-outcome/agent-sleep"]);
      expect([run.text.slice(-500), run.results.map((row) => row.status)]).toEqual([
        expect.any(String),
        ["completed", "completed", "completed"],
      ]);
      const byArm = Object.fromEntries(run.reports.map((report) => [report.arm, report]));
      for (const arm of ["P", "agent", "agent-sleep"]) {
        const own = run.calls.filter((row) => row.job === id("arms", "work-outcome", arm));
        // The ledger and the wire proxy count the same tokens.
        expect([arm, total(own, "input"), total(own, "output")]).toEqual([arm, byArm[arm].inputTokens, byArm[arm].outputTokens]);
        expect(total(own, "open")).toBe(0);
        expect(own.some((row) => row.role === "stm")).toBe(arm !== "P");
      }
      const stores = Object.values(run.stores).flat();
      expect(Object.values(run.stores).every((list) => list.length >= 2)).toBe(true);
      expect(new Set(stores).size).toBe(stores.length);
      expect(byArm["agent-sleep"].report.personas.every((row) => row.sleep.passes > 0)).toBe(true);
      expect(byArm.agent.report.personas.some((row) => row.sleep)).toBe(false);
      // A leg's smoke judges no claim; the gate does.
      expect(byArm["agent-sleep"].report.claimsNotAudited).toEqual(["agent-sleep"]);
      expect(run.calls.every((row) => row.ref === "bedrock/zai.glm-4.7-flash")).toBe(true);
    },
    TIMEOUT,
  );
  for (const leg of ["glm-flash", "nemotron"])
    test.skipIf(DATA.some((path) => !existsSync(join(REPO, path))))(
      `every_smoke_job_of_leg_${leg}_ends_on_its_own_route_and_settings`,
      async () => {
        const jobs = adevJobs({ phase: "smoke", leg });
        const names = jobs.map((job) => `${job.block}/${job.arm}`);
        const [first] = names;
        if (leg !== "glm-flash") {
          const early = await campaign(`early-${leg}`, [first], { edit: { leg } });
          expect([early.text, early.calls]).toEqual([
            expect.stringContaining("leg glm-flash comes first and its go rule reads pending"),
            [],
          ]);
        }
        const wire = join(dir, `wire-${leg}.jsonl`);
        const run = await campaign(`leg-${leg}`, names, { edit: { leg, skipOrder: true, keepIds: true }, wire });
        expect(run.results.map((row) => [row.id, row.status]).sort()).toEqual(jobs.map((job) => [job.id, "completed"]).sort());
        const { ref, settings } = ADEV_LEGS[leg];
        const { judges } = legModels(leg);
        expect(new Set(run.calls.map((row) => row.ref))).toEqual(new Set([ref, ...judges]));
        const sent = readFileSync(wire, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((row) => `bedrock/${row.model}` === ref);
        expect(sent.length).toBeGreaterThan(50);
        for (const { model: _, max_tokens, reasoning, reasoning_effort, ...rest } of sent) {
          expect(max_tokens).toBeGreaterThan(0);
          expect(max_tokens).toBeLessThanOrEqual(settings.wireMaxOutput);
          expect(rest).toEqual({ temperature: 0 });
          if (leg === "glm-flash") expect([reasoning, reasoning_effort]).toEqual([undefined, undefined]);
        }
        // The go rule reads these reports and journals as it will read the paid ones. A model that says "Done." is no model.
        const root = join(dir, "out", `go-${leg}`);
        mkdirSync(join(root, dirname(ADEV_RUNS)), { recursive: true });
        symlinkSync(join(dir, "out", `leg-${leg}`, "runs"), join(root, ADEV_RUNS));
        const { verdicts } = await adevGo({ root, ledgerPath: join(dir, "out", `leg-${leg}`, "cash.sqlite") });
        const { verdict, lines } = verdicts.find((row) => row.leg === leg);
        const failed = lines.filter((line) => !line.ok).map((line) => line.name);
        expect(verdict).toBe("no-go");
        expect(failed).toEqual(expect.arrayContaining(["valid tool calls", "Rehearsal: accepted writes"]));
        for (const name of ["smoke jobs completed", "empty or cut replies", "provider errors but 429", "prompts fit"])
          expect(failed).not.toContain(name);
      },
      TIMEOUT,
    );
  test(
    "a_stopped_job_resumes_and_pays_only_for_what_it_had_not_saved",
    async () => {
      const whole = total((await campaign("whole", ["work-outcome/P"])).calls, "calls");
      const stopped = await campaign("resume", ["work-outcome/P"], { limit: Math.ceil(whole * 0.7) });
      expect([stopped.journal.status, stopped.reports[0].status]).toEqual(["quota-exhausted", "failed"]);
      const again = await campaign("resume", ["work-outcome/P"]);
      expect(again.results.at(-1).status).toBe("completed");
      const paid = total(again.calls, "ok");
      // The first persona was saved. Counting it again would make this 1.7 times a whole run.
      expect(paid).toBeGreaterThanOrEqual(whole);
      expect(paid).toBeLessThan(whole * 1.35);
      expect(total(again.calls, "usd")).toBeCloseTo((total(again.calls, "input") * 0.07 + total(again.calls, "output") * 0.4) / 1e6, 9);
      const third = await campaign("resume", ["work-outcome/P"]);
      expect([third.results.at(-1).reused, total(third.calls, "calls")]).toEqual([true, total(again.calls, "calls")]);
    },
    TIMEOUT,
  );
  test(
    "a_new_manifest_reruns_only_what_the_last_one_did_not_finish",
    async () => {
      const jobs = ["work-outcome/P", "work-outcome/agent"];
      const first = await campaign("rebind", jobs, { edit: { journal: "one", agent: { capUsd: 0.001 } } });
      expect(first.results.map((row) => row.status).sort()).toEqual(["completed", "unsupported"]);
      const paid = (run, arm) => total(run.calls, "calls", (row) => row.job === id("rebind", "work-outcome", arm));
      const second = await campaign("rebind", jobs, { edit: { journal: "two" } });
      const row = (arm) => second.results.find((item) => item.id === id("rebind", "work-outcome", arm));
      expect(row("P")).toMatchObject({ status: "completed", reused: true, charged: 0 });
      expect(row("agent")).toMatchObject({ status: "completed" });
      expect([row("agent").reused, paid(second, "P")]).toEqual([undefined, paid(first, "P")]);
      const third = await campaign("rebind", jobs, { edit: { journal: "three" } });
      expect(third.results.map((item) => item.reused)).toEqual([true, true]);
      expect(total(third.calls, "calls")).toBe(total(second.calls, "calls"));
    },
    TIMEOUT,
  );
  test(
    "a_claim_audit_fits_its_judge_budget_and_an_overrun_is_named",
    async () => {
      // The smoke's failure: 28 claims, two judges, and a budget of 10 calls (30 wire attempts for the 56 it needed).
      const run = async (calls) => {
        const out = join(dir, "out", `audit-${calls}`);
        mkdirSync(out, { recursive: true });
        const child = Bun.spawn(["timeout", "100s", "bun", join(dir, "audit.mjs"), out, String(calls)], {
          cwd: dir,
          env: {
            ...process.env,
            PRISM_LIVE_ENV_FILE: join(dir, "live.env"),
            PRISM_ADEV_CASH: join(out, "cash.sqlite"),
            PRISM_ADEV_JOB: "audit",
            PRISM_ADEV_PHASE: "smoke",
            BUN_OPTIONS: `--preload=${MOCK} --preload=${join(import.meta.dir, "dev-check-cash.mjs")}`,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [text, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
        await child.exited;
        expect(existsSync(join(out, "cash.sqlite"))).toBe(true);
        return JSON.parse(text.trim().split("\n").at(-1) || JSON.stringify({ errors }));
      };
      const short = await run(10);
      expect(short).toMatchObject({ attempts: 30, stopped: "JudgeBudgetSpent" });
      expect(Object.values(short.failures).flatMap(Object.keys)).toEqual(expect.arrayContaining(["judge_budget"]));
      expect(await run(ADEV_JUDGE_CALLS)).toEqual({ judged: 28, attempts: 56, failures: {}, stopped: null });
    },
    TIMEOUT,
  );
  test(
    "a_job_at_its_own_cash_cap_ends_alone_and_no_call_leaves_past_it",
    async () => {
      const run = await campaign("cap", ["work-outcome/P", "work-outcome/agent"], { edit: { P: { capUsd: 0.02 } } });
      const status = Object.fromEntries(run.results.map((row) => [row.id, [row.status, row.cause ?? null]]));
      expect(status[id("cap", "work-outcome", "P")]).toEqual(["unsupported", "job-cash-cap"]);
      expect(status[id("cap", "work-outcome", "agent")][0]).toBe("completed");
      expect(total(run.calls, "usd", (row) => row.job.endsWith(".P"))).toBeLessThanOrEqual(0.02);
      expect(run.state[id("cap", "work-outcome", "P")].stoppedBy).toBe("job-cap");
    },
    TIMEOUT,
  );
  test(
    "no_job_starts_when_it_no_longer_fits_under_the_owners_cap",
    async () => {
      const out = join(dir, "out", "full");
      mkdirSync(join(out, "jobs"), { recursive: true });
      const ledger = openCashLedger(join(out, "cash.sqlite"));
      ledger.reserve({ phase: "smoke", job: "earlier", ref: legModels("glm-flash").answer, usd: 44.95 });
      ledger.close();
      const run = await campaign("full", ["work-outcome/P"]);
      expect(run.journal.status).toBe("budget-exhausted");
      expect(run.text).toContain("over the $45 cap");
      expect(run.reports).toEqual([]);
      expect(total(run.calls, "calls")).toBe(1);
    },
    TIMEOUT,
  );
});
