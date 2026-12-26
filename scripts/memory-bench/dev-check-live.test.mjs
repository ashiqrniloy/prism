/**
 * Gate A-dev's live path without a network: the real campaign, the real job children and the real cash guard, in front of a
 * mock of the model hosts (`fixtures-dev-check-upstream.mjs`). It runs in its own folder, so its checkpoints, stores and
 * ledger never meet a real run's.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ADEV_MODELS } from "./dev-check.mjs";
import { openCashLedger } from "./dev-check-cash.mjs";

const REPO = resolve(import.meta.dir, "../..");
const MOCK = join(import.meta.dir, "fixtures-dev-check-upstream.mjs");
const TIMEOUT = 240_000;
let dir;
/** One campaign over the named smoke jobs, from a script of its own, as the coordinator would start it. */
const RUNNER = `
import { runCampaign } from ${JSON.stringify(join(import.meta.dir, "campaign.mjs"))};
import { adevSpec, buildAdevManifest } from ${JSON.stringify(join(import.meta.dir, "dev-check.mjs"))};
const [out, names, edit] = process.argv.slice(2);
const change = JSON.parse(edit ?? "{}");
const spec = adevSpec({ phase: "smoke", ledgerPath: out + "/cash.sqlite" });
await runCampaign("gateADev", { parallelArms: 3, spec: {
  ...spec,
  evidence: out + "/runs",
  logs: out + "/logs",
  assertPin: async () => {},
  build: async () => {
    const manifest = await buildAdevManifest({ phase: "smoke", tree: { commit: "1".repeat(40) } });
    const wanted = names.split(",");
    const jobs = manifest.jobs
      .filter((job) => wanted.includes(job.block + "/" + job.arm))
      .map((job) => ({ ...job, concurrency: job.concurrency && 1, ...change[job.arm], id: out.split("/").at(-1) + "." + job.id }));
    return { ...manifest, jobs, results: [], journalPath: out + "/journal.json", summaryPath: out + "/summary.json" };
  },
  childEnv: (job) => {
    const env = spec.childEnv(job);
    return { ...env, BUN_OPTIONS: ${JSON.stringify(`--preload=${MOCK} `)} + env.BUN_OPTIONS };
  },
  write: async () => {},
} });
`;
async function campaign(name, jobs, { edit = {}, limit } = {}) {
  const out = join(dir, "out", name);
  mkdirSync(out, { recursive: true });
  const child = Bun.spawn(["timeout", "200s", "bun", join(dir, "runner.mjs"), out, jobs.join(","), JSON.stringify(edit)], {
    cwd: dir,
    env: {
      ...process.env,
      PRISM_LIVE_ENV_FILE: join(dir, "live.env"),
      PRISM_MEMORY_BENCH_SOURCE: "",
      ...(limit ? { DEV_CHECK_MOCK_LIMIT: String(limit) } : {}),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = (await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])).join("\n");
  await child.exited;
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
    journal: read(join(out, "journal.json")),
    results: read(join(out, "summary.json")).results,
    reports: readdirSync(join(out, "runs"))
      .filter((file) => file.endsWith(".json"))
      .map((file) => read(join(out, "runs", file))),
  };
}
const total = (calls, key, pick = () => true) => calls.filter(pick).reduce((sum, row) => sum + row[key], 0);
const id = (name, block, arm) => `${name}.223-adevs.${block}.${arm}`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "adev-live-"));
  for (const name of ["scripts", "packages", "src", "docs", "node_modules", "package.json", "tsconfig.json"])
    symlinkSync(join(REPO, name), join(dir, name));
  writeFileSync(join(dir, "runner.mjs"), RUNNER);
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
      expect(byArm.P.report.claimsNotAudited).toEqual(["P"]);
      expect(Object.keys(byArm["agent-sleep"].report.w5)).toEqual(["agent-sleep"]);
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
      expect(total(again.calls, "usd")).toBeCloseTo((total(again.calls, "input") * 0.1 + total(again.calls, "output") * 0.5) / 1e6, 9);
      const third = await campaign("resume", ["work-outcome/P"]);
      expect([third.results.at(-1).reused, total(third.calls, "calls")]).toEqual([true, total(again.calls, "calls")]);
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
      ledger.reserve({ phase: "smoke", job: "earlier", ref: ADEV_MODELS.answer, usd: 44.95 });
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
