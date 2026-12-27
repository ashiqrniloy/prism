import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { adevStoreDir, assertCampaignArgv } from "./campaign.mjs";
import {
  ADEV_EVIDENCE,
  ADEV_JUDGE_CALLS,
  ADEV_LEDGER,
  ADEV_LONG_SESSIONS,
  ADEV_OWNER_GATE,
  ADEV_PROBES,
  adevChildEnv,
  adevDependencyHash,
  adevGo,
  adevHealth,
  adevJobHash,
  adevJobId,
  adevJobs,
  adevManifestHash,
  adevManifestPath,
  adevSpec,
  assertAdevArgv,
  assertAdevGate,
  assertAdevPaired,
  assertAdevTree,
  bindAdevGate,
  buildAdevManifest,
  finishedJob,
  finishedJobs,
  jobWarnings,
  judgesAnswered,
  movedSincePin,
  smokeMissing,
} from "./dev-check.mjs";
import {
  ADEV_CASH_CAP_USD,
  ADEV_GATE_CEILING_USD,
  ADEV_LEG_SMOKE_CAP_USD,
  ADEV_PRICES,
  callUsd,
  classifyRequest,
  guardedFetch,
  jobJournalPath,
  openCashLedger,
  providerErrorNote,
  replyFlags,
  replyHealth,
  reserveUsd,
} from "./dev-check-cash.mjs";
import { adevAmaConfig, parseAdevJobArgs } from "./dev-check-jobs.mjs";
import {
  ADEV_LEG_ORDER,
  ADEV_LEGS,
  assertLeg,
  decideLeg,
  glmModel,
  goVerdict,
  isCoreJob,
  legBody,
  legModels,
  legOutputPrefix,
  legRouteFetch,
} from "./dev-check-legs.mjs";
import {
  auditsClaims,
  JudgeBudgetSpent,
  JudgeRouteDown,
  judgeBreaker,
  judgeVerdictCache,
  workOutcomeOutputTokens,
} from "./work-outcome/live.mjs";
import { ADEV_WORK_ARMS, m3SystemConfig } from "./work-outcome/memory-arms.mjs";

const HAIKU = legModels("haiku").answer;
const GLM = legModels("glm-flash").answer;
const root = mkdtempSync(join(tmpdir(), "adev-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const ledgerPath = () => join(root, `cash-${++n}.sqlite`);
const call = (extra) => ({ phase: "gate", job: "j", ref: HAIKU, usd: 1, ...extra });

describe("prices", () => {
  test("a_prompt_over_100k_tokens_costs_five_times_as_much_on_every_part", () => {
    const usage = { inputTokens: 100_000, cacheReadTokens: 40_000, cacheWriteTokens: 50_000, outputTokens: 1000 };
    const usd = (10_000 * 0.1 + 40_000 * 0.01 + 50_000 * 0.125 + 1000 * 0.5) / 1e6;
    expect(callUsd(HAIKU, usage)).toBeCloseTo(usd, 12);
    expect(callUsd(HAIKU, { ...usage, inputTokens: 100_001 })).toBeCloseTo(5 * (usd + 0.1 / 1e6), 12);
  });
  test("a_reservation_is_never_under_the_price_of_the_reply_it_books", () => {
    const body = { model: "claude-haiku-5-5", max_tokens: 16_384, messages: [{ role: "user", content: "word ".repeat(60_000) }] };
    const text = JSON.stringify(body);
    const most = { inputTokens: Math.floor(text.length / 3), outputTokens: 16_384 };
    expect(reserveUsd(HAIKU, text, body)).toBeGreaterThanOrEqual(callUsd(HAIKU, { ...most, cacheWriteTokens: most.inputTokens }));
    expect(() => reserveUsd("other/model", text, body)).toThrow(/no registered price/);
  });
  test("only_model_calls_are_metered_and_an_unknown_host_is_not_free", () => {
    const kind = (url, method = "POST", body = { model: "m" }) => classifyRequest(new URL(url), method, body);
    expect(kind("http://127.0.0.1:9/v1/messages")).toBeNull();
    expect(kind("https://api.openai.com/v1/models", "GET")).toBeNull();
    expect(kind("https://auth.openai.com/oauth/token")).toBeNull();
    expect(kind("https://api.anthropic.com/v1/messages", "POST", { model: "claude-haiku-5-5" })).toEqual({ ref: HAIKU });
    expect(ADEV_PRICES[kind("https://elsewhere.example/v1/chat/completions").ref]).toBeUndefined();
  });
  test("an_empty_or_declined_reply_is_told_from_a_tool_call", () => {
    expect(replyFlags('{"content":[],"stop_reason":"end_turn"}')).toEqual({ empty: true, refused: false });
    expect(replyFlags('{"type":"tool_use","name":"x"}').empty).toBe(false);
    expect(replyFlags('{"type":"text","text":"hi"}').empty).toBe(false);
    expect(replyFlags('{"stop_reason":"refusal"}').refused).toBe(true);
  });
});

describe("the cash cap", () => {
  test("holds_across_processes_that_reserve_at_the_same_time", async () => {
    const path = ledgerPath();
    openCashLedger(path, { cap: 10 }).close();
    const code = `const {openCashLedger}=await import(${JSON.stringify(join(import.meta.dir, "dev-check-cash.mjs"))});
      const l=openCashLedger(${JSON.stringify(path)},{cap:10}); let ok=0;
      for(let i=0;i<20;i++) if(l.reserve({phase:"gate",job:"p"+process.pid,ref:"${HAIKU}",usd:0.3}).id) ok++;
      console.log(ok);`;
    const outs = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const child = Bun.spawn(["bun", "-e", code], { stdout: "pipe", stderr: "inherit" });
        return Number(await new Response(child.stdout).text());
      }),
    );
    // 33 calls of $0.30 fit under $10; the 34th does not.
    expect(outs.reduce((a, b) => a + b, 0)).toBe(33);
    const ledger = openCashLedger(path, { cap: 10 });
    expect(ledger.total()).toBeLessThanOrEqual(10);
    ledger.close();
  });
  test("survives_a_restart_and_keeps_a_call_that_never_came_back", () => {
    const path = ledgerPath();
    const first = openCashLedger(path, { cap: 3 });
    const { id } = first.reserve(call());
    first.settle(id, { usd: 0.25 });
    first.settle(id, { usd: 0 });
    first.reserve(call()); // The process dies here.
    first.close();
    const again = openCashLedger(path, { cap: 3 });
    expect(again.total()).toBeCloseTo(1.25, 9);
    expect(again.reserve(call({ usd: 1.8 }))).toEqual({ refused: "cap" });
    expect(again.reserve(call({ usd: 1.7 })).id).toBeGreaterThan(0);
    again.close();
    expect(() => openCashLedger(path, { cap: 30 })).toThrow(/cap is \$3/);
    expect(ADEV_CASH_CAP_USD).toBe(45);
  });
  test("a_job_starts_only_if_running_jobs_still_fit_beside_it", () => {
    const ledger = openCashLedger(ledgerPath(), { cap: 10 });
    const start = (job, expected, pid) => ledger.admit({ phase: "gate", job, expected, pid });
    expect(start("a", 6).admitted).toBe(true);
    // Task 0.5's guard saw no spend here and would have started it.
    expect(start("b", 5).admitted).toBe(false);
    expect(start("c", 4).admitted).toBe(true);
    ledger.settle(ledger.reserve(call({ job: "a", usd: 2 })).id, { usd: 1 });
    ledger.finish("a");
    expect(start("b", 5).admitted).toBe(true);
    expect(start("d", 1).admitted).toBe(false);
    // A booking of a campaign that died is free again.
    const dead = openCashLedger(ledgerPath(), { cap: 10 });
    expect(dead.admit({ phase: "gate", job: "x", expected: 9, pid: 2 ** 22 + 1 }).admitted).toBe(true);
    expect(dead.admit({ phase: "gate", job: "y", expected: 9 }).admitted).toBe(true);
    ledger.close();
    dead.close();
  });
  test("a_resumed_job_is_charged_once_for_what_it_already_paid", () => {
    const ledger = openCashLedger(ledgerPath(), { cap: 10 });
    ledger.admit({ phase: "gate", job: "a", expected: 6 });
    ledger.settle(ledger.reserve(call({ job: "a", usd: 5 })).id, { usd: 4 });
    ledger.finish("a");
    const again = ledger.admit({ phase: "gate", job: "a", expected: 6 });
    expect([again.admitted, again.committed, again.need]).toEqual([true, 4, 2]);
    expect(ledger.summary()).toHaveLength(1);
    ledger.close();
  });
  test("a_probe_stops_at_its_own_cap_and_leaves_the_others_running", () => {
    const ledger = openCashLedger(ledgerPath(), { cap: 10 });
    ledger.admit({ phase: "smoke", job: "probe", expected: 1, cap: 1.5 });
    ledger.reserve(call({ job: "probe" }));
    expect(ledger.reserve(call({ job: "probe" }))).toEqual({ refused: "job-cap" });
    expect(ledger.stoppedBy("probe")).toBe("job-cap");
    expect(ledger.reserve(call({ job: "other" })).id).toBeGreaterThan(0);
    ledger.close();
  });
});

describe("the guard in front of fetch", () => {
  const url = "https://api.anthropic.com/v1/messages";
  const init = { method: "POST", body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 100, messages: [] }) };
  const reply = (usage) => () => Promise.resolve(new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }], usage })));
  const guard = (inner, ledger, notes = []) => guardedFetch(inner, { ledger, phase: "gate", job: "j", note: (row) => notes.push(row) });
  test("settles_at_the_usage_the_reply_reports_and_passes_the_reply_on", async () => {
    const ledger = openCashLedger(ledgerPath());
    const notes = [];
    const response = await guard(reply({ input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 50 }), ledger, notes)(url, init);
    expect((await response.json()).content[0].text).toBe("ok");
    await Bun.sleep(20);
    expect(ledger.total()).toBeCloseTo((1000 * 0.1 + 50 * 0.5) / 1e6, 12);
    expect(notes[0]).toMatchObject({ type: "call", ref: HAIKU, empty: false });
    expect(JSON.stringify(notes)).not.toContain("ok");
    ledger.close();
  });
  test("keeps_the_reservation_without_usage_or_reply_and_frees_a_refused_request", async () => {
    const ledger = openCashLedger(ledgerPath());
    const booked = reserveUsd(HAIKU, init.body, JSON.parse(init.body));
    await guard(() => Promise.reject(new Error("socket")), ledger)(url, init).catch(() => {});
    expect(ledger.total()).toBeCloseTo(booked, 12);
    await (await guard(reply(undefined), ledger)(url, init)).text();
    await Bun.sleep(20);
    expect(ledger.total()).toBeCloseTo(2 * booked, 12);
    await guard(() => Promise.resolve(new Response("busy", { status: 529 })), ledger)(url, init);
    expect(ledger.total()).toBeCloseTo(2 * booked, 12);
    ledger.close();
  });
  test("a_stream_cut_before_its_end_keeps_the_reservation", async () => {
    const start = { type: "message_start", message: { usage: { input_tokens: 1000, output_tokens: 1 } } };
    const end = [{ type: "message_delta", delta: {}, usage: { output_tokens: 50 } }, { type: "message_stop" }];
    const stream = (events) => () => Promise.resolve(new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")));
    const booked = reserveUsd(HAIKU, init.body, JSON.parse(init.body));
    for (const [events, usd] of [
      [[start], booked],
      [[start, end[0]], booked],
      [[start, ...end], (1000 * 0.1 + 50 * 0.5) / 1e6],
    ]) {
      const ledger = openCashLedger(ledgerPath());
      await (await guard(stream(events), ledger)(url, init)).text();
      await Bun.sleep(20);
      expect(ledger.total()).toBeCloseTo(usd, 12);
      ledger.close();
    }
  });
  test("a_child_left_behind_by_a_dead_campaign_stops_when_the_job_restarts", async () => {
    const ledger = openCashLedger(ledgerPath());
    const child = (campaign) =>
      guardedFetch(reply({ input_tokens: 1, output_tokens: 1 }), { ledger, phase: "gate", job: "j", campaign })(url, init);
    const dead = 2 ** 22 + 1;
    ledger.admit({ phase: "gate", job: "j", expected: 1, pid: dead });
    expect((await child(dead)).status).toBe(200);
    ledger.admit({ phase: "gate", job: "j", expected: 1 });
    expect((await child(dead)).status).toBe(402);
    expect((await child(process.pid)).status).toBe(200);
    expect(ledger.stoppedBy("j")).toBeNull();
    await Bun.sleep(20);
    ledger.close();
  });
  test("a_refused_call_keeps_the_providers_words_and_none_of_the_request", async () => {
    const ledger = openCashLedger(ledgerPath());
    const notes = [];
    const prompt = "the private words of a persona that no log may hold";
    const said = `messages.3: refused near ${prompt} (key sk-ant-abcdefgh12345678)`;
    const body = JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 100, messages: [{ role: "user", content: prompt }] });
    const inner = () =>
      Promise.resolve(Response.json({ type: "error", error: { type: "invalid_request_error", message: said } }, { status: 400 }));
    const response = await guard(inner, ledger, notes)(url, { ...init, body });
    expect((await response.json()).error.message).toBe(said);
    await Bun.sleep(20);
    expect(notes.find((row) => row.type === "error")).toMatchObject({
      status: 400,
      errorType: "invalid_request_error",
      message: "messages.3: refused near [request text] (key [redacted])",
    });
    expect(JSON.stringify(notes)).not.toMatch(/private words|abcdefgh/);
    expect(providerErrorNote(529, "x ".repeat(5000))).toMatchObject({ errorType: null, message: expect.stringMatching(/^.{300}$/) });
    ledger.close();
  });
  test("sends_nothing_past_the_cap_or_to_a_route_without_a_price", async () => {
    let sent = 0;
    const inner = () => {
      sent += 1;
      return reply({ input_tokens: 1, output_tokens: 1 })();
    };
    const ledger = openCashLedger(ledgerPath(), { cap: 1e-9 });
    const refused = await guard(inner, ledger)(url, init);
    expect([refused.status, await refused.text()]).toEqual([402, expect.stringMatching(/usage limit/)]);
    const foreign = await guard(inner, ledger)(url, { ...init, body: JSON.stringify({ model: "claude-opus-5" }) });
    expect(foreign.status).toBe(402);
    expect(sent).toBe(0);
    ledger.close();
  });
});

describe("the registered design", () => {
  test("blocks_arms_and_sizes_are_the_design's", async () => {
    const jobs = assertAdevPaired(adevJobs());
    expect(jobs).toHaveLength(14);
    // Every leg runs the same design; only the model, its limits and its folders differ.
    for (const leg of Object.keys(ADEV_LEGS)) {
      const own = assertAdevPaired(adevJobs({ leg }));
      expect(own.map((job) => `${job.block}.${job.arm}`).sort()).toEqual(jobs.map((job) => `${job.block}.${job.arm}`).sort());
      expect(new Set(own.map((job) => `${job.provider}/${job.model}`))).toEqual(new Set([ADEV_LEGS[leg].ref]));
    }
    // The verdict's jobs come first, session-bench-long last.
    expect(jobs.map(isCoreJob)).toEqual([...Array(6).fill(true), ...Array(8).fill(false)]);
    expect(jobs.slice(-6).every((job) => job.block.startsWith("long."))).toBe(true);
    expect(jobs.some((job) => job.personaLimit || job.questionIds || job.capUsd)).toBe(false);
    const { pilotIds } = await import("./session-bench-long/live.mjs");
    expect([...pilotIds()].sort()).toEqual([...ADEV_LONG_SESSIONS].sort());
    for (const [suite, ids] of Object.entries(ADEV_PROBES)) {
      const draw = JSON.parse(readFileSync(join(import.meta.dir, `robustness-${suite}.json`), "utf8"));
      const dev = Object.values(draw.abilities.dev).flat();
      expect(ids.every((id) => dev.includes(id))).toBe(true);
      expect(new Set(ids.map((id) => id.split(":")[0])).size).toBe(1);
    }
  });
  test("arms_that_differ_in_more_than_the_arm_are_refused", () => {
    const edit = (change) => () => {
      const jobs = structuredClone(adevJobs());
      change(jobs);
      return assertAdevPaired(jobs);
    };
    const find = (jobs, arm, block = "work-outcome") => jobs.find((job) => job.arm === arm && job.block === block);
    expect(edit(() => {})).not.toThrow();
    expect(edit((jobs) => void (find(jobs, "agent").concurrency = 2))).toThrow(/more than the arm/);
    expect(edit((jobs) => void (find(jobs, "full-r", "locomo").maxOutputTokens = 1))).toThrow(/more than the arm/);
    expect(edit((jobs) => void find(jobs, "agent", "ama-bench").args.push("--episodes", "1"))).toThrow(/more than the arm/);
    expect(edit((jobs) => void jobs.shift())).toThrow(/work-outcome runs/);
    expect(edit((jobs) => void (find(jobs, "P", "locomo").answersDir = find(jobs, "full-r", "locomo").answersDir))).toThrow(
      /share a folder/,
    );
    expect(edit((jobs) => jobs.forEach((job) => void (job.subset = "heldout-a")))).toThrow(/dev partition/);
  });
  test("agent_is_the_preset_and_what_the_preset_leaves_off_is_off", async () => {
    const { resolveMemoryFabricConfig, resolveMemorySystemComponents } = await import("@arnilo/prism-memory-system");
    const bare = (config) => {
      const { preset, ...fields } = resolveMemoryFabricConfig(config);
      expect(preset.name).toBe("agent");
      return JSON.parse(JSON.stringify(fields));
    };
    expect(bare(ADEV_WORK_ARMS.agent.ltm)).toEqual(bare({ preset: "agent" }));
    const run = m3SystemConfig("agent", { worker: HAIKU });
    expect(run.ltm.delivery.priming).toMatchObject({ scope: false, exemplar: false, rules: { capture: "off" } });
    expect(run.stm.model).toBe(HAIKU);
    const { sleep, ...rest } = ADEV_WORK_ARMS["agent-sleep"];
    expect(rest).toEqual(ADEV_WORK_ARMS.agent);
    expect(sleep).toEqual({ model: "$worker" });
    expect(resolveMemorySystemComponents(ADEV_WORK_ARMS["agent-sleep"])).toMatchObject({
      stm: true,
      rehearsal: true,
      ltm: true,
      sleep: true,
    });
    const ama = adevAmaConfig("agent", { worker: HAIKU });
    expect(ama.ltm).toEqual(ADEV_WORK_ARMS.agent.ltm);
    expect(ama.sleep).toBeUndefined();
    expect(adevAmaConfig("P", { worker: HAIKU })).toEqual({ ltm: { preset: "conversational" } });
  });
  test("only_agent_sleep_has_its_claims_judged", () => {
    const audited = ["P", "agent", "agent-sleep"].filter((arm) => auditsClaims({ gate: "A-dev", arm }));
    expect(audited).toEqual(["agent-sleep"]);
    expect(auditsClaims({ gate: "M-5", arm: "full" })).toBe(true);
    expect(workOutcomeOutputTokens({ gate: "A-dev" })).toBe(16_384);
  });
  test("a_dead_judge_stops_the_audit_before_the_other_is_paid_again", async () => {
    let paid = 0;
    const { judges, check } = judgeBreaker(
      [
        { ref: "dead", generate: () => Promise.reject(new Error("no route")) },
        { ref: "alive", generate: () => Promise.resolve(++paid) },
      ],
      { limit: 3 },
    );
    for (let i = 0; i < 2; i++) await judges[0].generate().catch(() => {});
    expect(check).not.toThrow();
    await judges[1].generate();
    await judges[0].generate().catch(() => {});
    expect(check).toThrow(JudgeRouteDown);
    await expect(judges[1].generate()).rejects.toThrow(/dead/);
    expect(paid).toBe(1);
  });
  const failing = (message, cause) => () => Promise.reject(new Error(message, cause && { cause: new Error(cause) }));
  test("an_unreadable_verdict_is_not_a_dead_route", async () => {
    const script = ["json", "json", "MemoryBenchJudgeError:503", "json", "MemoryBenchJudgeError:503", "MemoryBenchJudgeError:503"];
    const say = (text) => (text === "json" ? "MemoryBenchJudgeError: invalid claim-support verdict JSON" : text);
    const { judges, check, failures } = judgeBreaker([{ ref: "ergo", generate: () => failing(say(script.shift()))() }], {
      limit: 2,
      unreadable: 9,
    });
    for (let i = 0; i < 5; i++) await judges[0].generate().catch(() => {});
    expect(check).not.toThrow();
    await judges[0].generate().catch(() => {});
    expect(check).toThrow("judge ergo failed 2 calls in a row (http_503 x2)");
    expect(failures()).toEqual({ ergo: { verdict_json: 3, http_503: 3 } });
    const mute = judgeBreaker([{ ref: "mute", generate: failing(say("json")) }], { limit: 2, unreadable: 3 });
    for (let i = 0; i < 3; i++) await mute.judges[0].generate().catch(() => {});
    expect(mute.check).toThrow(/verdict_json x3/);
  });
  test("the_audits_own_budget_is_not_blamed_on_a_judge", async () => {
    const { judges, check } = judgeBreaker([{ ref: "ergo", generate: failing("MemoryBenchJudgeError:failed", "ZeroScoreCeiling") }]);
    await judges[0].generate().catch(() => {});
    expect(check).toThrow(JudgeBudgetSpent);
    // Two judges, 200 claims of each audit; a third of the wire attempts would do.
    expect(ADEV_JUDGE_CALLS).toBe(800);
    for (const phase of ["smoke", "gate"])
      expect(new Set(adevJobs({ phase }).flatMap((job) => job.judgeCalls ?? []))).toEqual(new Set([ADEV_JUDGE_CALLS]));
  });
  test("a_verdict_is_paid_once_over_retries_and_restarts", async () => {
    const path = join(root, "verdicts", "judge-verdicts.jsonl");
    let paid = 0;
    const open = async () =>
      judgeBreaker([{ ref: "ergo", generate: () => Promise.resolve({ label: "supported", needed: [++paid] }) }], {
        verdicts: await judgeVerdictCache(path),
      }).judges[0];
    const options = { instruction: "reply as JSON" };
    const first = await open();
    expect(await first.generate("claim one", options)).toEqual({ label: "supported", needed: [1] });
    await first.generate("claim one", options);
    writeFileSync(path, `${readFileSync(path, "utf8")}\n{"key":"torn`);
    await (await open()).generate("claim two", options);
    const again = await open();
    expect(await again.generate("claim one", options)).toEqual({ label: "supported", needed: [1] });
    await again.generate("claim two", options);
    expect(paid).toBe(2);
    expect(readFileSync(path, "utf8")).not.toMatch(/claim (one|two)/);
  });
  test("job_arguments_read_the_development_data_only", () => {
    const argv = ["--block", "long", "--job", "j", "--arm", "STM-only", "--session", "sbl-sc-05", "--output", "x", "--offline"];
    expect(parseAdevJobArgs(argv).arm).toBe("STM-only");
    expect(() => parseAdevJobArgs([...argv, "--partition", "heldout-a"])).toThrow(/dev partition/);
    expect(() => parseAdevJobArgs([...argv, "--arm", "full-r"])).toThrow(/--arm/);
    const on = (...rest) => assertAdevArgv(["--partition", "dev", ...rest]);
    expect(() => assertAdevArgv(["--partition", "heldout-a"])).toThrow(/dev partition/);
    expect(() => on("--parallel-arms", "6")).toThrow(/5 parallel/);
    expect(on("--leg", "glm-flash", "--smoke")).toEqual({ phase: "smoke", leg: "glm-flash" });
    // No silent default, and the stopped leg never starts again.
    expect(() => on("--smoke")).toThrow(/--leg names one of glm-flash, nemotron, gpt-oss/);
    expect(() => on("--leg", "haiku")).toThrow(/stopped/);
    expect(assertCampaignArgv(["--plan", "memory-model", "--gate", "A-dev", "--leg", "glm-flash"])).toBeTruthy();
    expect(() => assertCampaignArgv(["--plan", "memory-model", "--gate", "M-5", "--leg", "glm-flash"])).toThrow(/--leg belongs/);
  });
});

describe("the committed tree", () => {
  const repo = join(root, "repo");
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: repo, encoding: "utf8" }).trim();
  const write = (path, text) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  test("a_dirty_tree_is_refused_and_own_evidence_does_not_move_the_pin", () => {
    mkdirSync(repo);
    git("init", "-q");
    write("src/a.ts", "1");
    write(`${ADEV_EVIDENCE}/design.md`, "design");
    git("add", ".");
    git("commit", "-qm", "one");
    const commit = git("rev-parse", "HEAD");
    const tree = (source) => assertAdevTree({ root: repo, source });
    expect(tree()).toEqual({ commit });
    expect(tree(commit)).toEqual({ commit });
    expect(() => tree("0".repeat(40))).toThrow(/PRISM_MEMORY_BENCH_SOURCE/);
    // The gate's own outputs, uncommitted and committed.
    write(ADEV_OWNER_GATE, "{}");
    write(`${ADEV_EVIDENCE}/runs/a.json`, "{}");
    expect(tree()).toEqual({ commit });
    git("add", ".");
    git("commit", "-qm", "evidence");
    expect(tree()).toEqual({ commit });
    // A running gate halts before its next job when what that job would load has moved; notes and evidence may.
    const moved = () => movedSincePin(commit, { root: repo });
    write("plans/notes.md", "x");
    expect(moved()).toEqual([]);
    write("src/a.ts", "2");
    write("scripts/new.mjs", "x");
    expect(moved()).toEqual(["src/a.ts", "scripts/new.mjs"]);
    git("add", ".");
    git("commit", "-qm", "moved");
    expect(moved()).toEqual(["scripts/new.mjs", "src/a.ts"]);
    for (const path of [`${ADEV_EVIDENCE}/design.md`, "src/a.ts", "src/new.ts", "scripts/memory-bench/x.mjs"]) {
      write(path, "changed");
      expect(() => tree()).toThrow(/tree is dirty/);
      git("add", ".");
      expect(() => tree()).toThrow(/tree is dirty/);
      git("commit", "-qm", path);
      expect(tree().commit).toBe(git("rev-parse", "HEAD"));
    }
  });
});

describe("the owner gate", () => {
  const tree = { commit: "1".repeat(40) };
  const record = () => JSON.parse(readFileSync(ADEV_OWNER_GATE, "utf8"));
  /** The record with every ordered leg open: which ones the owner has stopped since is not what these tests read. */
  const opened = () => {
    const gate = record();
    for (const leg of ADEV_LEG_ORDER) gate.legs[leg].status = "open";
    return gate;
  };
  test("the_manifest_pins_product_criteria_design_partition_and_commit", async () => {
    const manifest = await buildAdevManifest({ tree });
    for (const key of ["frozenProductHash", "productHash", "dependencyHash", "criteriaHash", "memoryModelCriteriaHash"])
      expect(manifest[key]).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.keys(manifest.criteriaPins)).toHaveLength(4);
    expect(manifest.design.sha256).toBe("0325f21153d4391adcd456854193bf95875cace7635ead790714306177566a0a");
    expect([manifest.partition, manifest.tree, manifest.cashCapUsd]).toEqual(["dev", tree, 45]);
    const other = await buildAdevManifest({ tree: { commit: "2".repeat(40) } });
    expect(other.manifestHash).not.toBe(manifest.manifestHash);
    expect(adevManifestHash({ ...manifest, generatedAt: "now" })).toBe(manifest.manifestHash);
  });
  test("a_smoke_runs_on_the_choice_of_models_and_the_gate_on_the_owners_yes_to_the_amendment", async () => {
    const smoke = await buildAdevManifest({ phase: "smoke", tree });
    const manifest = await buildAdevManifest({ tree });
    const gate = opened();
    const { live } = gate.legs["glm-flash"];
    live.smoke.manifestHash = null;
    expect(() => assertAdevGate(gate, smoke)).toThrow(/no manifest is bound/);
    live.smoke.manifestHash = smoke.manifestHash;
    live.gate.manifestHash = manifest.manifestHash;
    expect(assertAdevGate(gate, smoke)).toBe(gate);
    gate.amendment = { ...gate.amendment, status: "proposed" };
    expect(() => assertAdevGate(gate, manifest)).toThrow(/amendment 1 is not approved/);
    gate.amendment = { ...gate.amendment, status: "approved", approvedBy: "owner", sha256: manifest.amendment.sha256 };
    expect(assertAdevGate(gate, manifest)).toBe(gate);
    const broken =
      (edit, of = manifest) =>
      () => {
        const copy = structuredClone(gate);
        edit(copy, copy.legs["glm-flash"]);
        return assertAdevGate(copy, of);
      };
    expect(broken((g) => void (g.amendment.approvedBy = "assistant"))).toThrow(/not approved by the owner/);
    expect(broken((g) => void (g.amendment.sha256 = "0"))).toThrow(/differs from the text/);
    expect(broken((_, leg) => void (leg.live.gate.manifestHash = "0"))).toThrow(/differs from the bound/);
    expect(broken((_, leg) => void (leg.live.smoke.approved = false), smoke)).toThrow(/not approved/);
    expect(broken((_, leg) => void (leg.status = "stopped"))).toThrow(/leg glm-flash is stopped/);
    expect(broken((g) => void (g.budget.cashCapUsd = 90))).toThrow(/cash cap/);
    expect(broken((g) => void (g.designSha256 = "0"))).toThrow(/another design/);
    expect(broken((_, leg) => void (leg.models.answer = "x/y"))).toThrow(/other models/);
    await expect(buildAdevManifest({ leg: "haiku", tree })).rejects.toThrow(/stopped/);
  });
  test("the_record_quotes_the_owner_keeps_the_haiku_leg_and_names_the_others", () => {
    const { ownerDecisions, legs, legOrder } = record();
    expect(ownerDecisions["2026-12-26"]).toHaveLength(10);
    expect(ownerDecisions["2026-12-26, model change"]).toEqual([
      "Use nemotron 3 super and gpt-oss-120b whichever works",
      "glm 4.7 flash if it is cheaper that the ones mentioned",
    ]);
    expect(legs.haiku).toMatchObject({
      status: "stopped",
      models: { answer: HAIKU },
      live: { gate: { commit: expect.stringMatching(/^9d7d58f0/) } },
    });
    expect(legOrder).toEqual([...ADEV_LEG_ORDER]);
    for (const leg of ADEV_LEG_ORDER) expect([leg, legs[leg].models]).toEqual([leg, JSON.parse(JSON.stringify(legModels(leg)))]);
    expect(adevManifestPath("smoke", "haiku")).toEndWith("/manifest-smoke.json");
    expect(adevManifestPath("smoke", "nemotron")).toEndWith("/manifest-nemotron-smoke.json");
  });
  test("binding_fills_every_open_legs_hashes_approves_nothing_and_keeps_an_earlier_one", async () => {
    const at = join(root, "bind");
    mkdirSync(join(at, ADEV_EVIDENCE), { recursive: true });
    const unbound = opened();
    unbound.amendment = { path: unbound.amendment.path, status: "proposed", sha256: "0" };
    for (const leg of ADEV_LEG_ORDER)
      for (const phase of ["smoke", "gate"]) {
        unbound.legs[leg].live[phase].manifestHash = null;
        delete unbound.legs[leg].live[phase].superseded;
      }
    const save = (value) => writeFileSync(join(at, ADEV_OWNER_GATE), JSON.stringify(value));
    save(unbound);
    const bind = (commit) =>
      bindAdevGate({
        root: at,
        write: async ({ phase, leg }) => ({ manifest: await buildAdevManifest({ phase, leg, tree: { commit } }) }),
      });
    const read = () => JSON.parse(readFileSync(join(at, ADEV_OWNER_GATE), "utf8"));
    const first = await bind("1".repeat(40));
    expect(Object.keys(first)).toEqual([...ADEV_LEG_ORDER]);
    expect(new Set(ADEV_LEG_ORDER.flatMap((leg) => Object.values(first[leg]))).size).toBe(6);
    expect(read().legs.nemotron.live.gate.manifestHash).toBe(first.nemotron.gate);
    expect(read().amendment).toMatchObject({ status: "proposed", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(read().legs.haiku).toEqual(unbound.legs.haiku);
    expect(await bind("1".repeat(40))).toEqual(first);
    expect(read().legs["glm-flash"].live.gate.superseded).toBeUndefined();
    await bind("2".repeat(40));
    const { live } = read().legs["glm-flash"];
    expect(live.gate.superseded.map((row) => row.manifestHash)).toEqual([first["glm-flash"].gate]);
    expect(live.gate).toMatchObject({ commit: "2".repeat(40), jobs: 14 });
    // An approved text that changed since is not approved.
    const approved = read();
    Object.assign(approved.amendment, { status: "approved", approvedBy: "owner", sha256: "0".repeat(64) });
    save(approved);
    await expect(bind("3".repeat(40))).rejects.toThrow(/differs from the text the owner approved/);
  });
  test("the_spec_pins_the_frozen_product", async () => {
    await expect(adevSpec({ phase: "gate", leg: "glm-flash" }).assertPin({ frozenProductHash: "0" })).rejects.toThrow(
      /freeze-manifest-unpinned/,
    );
  });
});

describe("a new manifest", () => {
  test("keeps_the_jobs_an_earlier_one_finished_while_product_and_job_stand", async () => {
    const at = join(root, "finished");
    const build = { productHash: "one", dependencyHash: "packages" };
    mkdirSync(at, { recursive: true });
    const [p, sleep, agent] = adevJobs({ phase: "smoke", leg: "haiku" });
    const report = (job, status = "completed") => {
      const output = join(at, `${job.id}.json`);
      writeFileSync(output, JSON.stringify({ status, productHash: "one" }));
      return output;
    };
    const journal = (name, rows) => {
      const attempts = rows.map(([job, status]) => ({ jobId: job.id, attemptId: `${job.id}@${name}`, status, output: report(job) }));
      writeFileSync(join(at, `${name}.json`), JSON.stringify({ attempts }));
      return `${name}.json`;
    };
    const path = join(at, "execution.json");
    const save = (extra) =>
      writeFileSync(path, JSON.stringify({ productHash: "one", dependencyHash: "packages", manifestHash: "m", ...extra }));
    expect(await finishedJobs(path)).toEqual([]);
    // Another budget is the same job.
    save({
      jobs: [{ ...p, judgeCalls: 10 }, sleep],
      journalPath: journal("a", [
        [p, "completed"],
        [sleep, "failed"],
      ]),
    });
    const first = await finishedJobs(path, { root: at });
    expect(first.map((row) => row.id)).toEqual([p.id]);
    expect((await finishedJob(first, p, build)).attemptId).toBe(`${p.id}@a`);
    expect(await finishedJob(first, sleep, build)).toBeNull();
    expect(await finishedJob(first, p, { ...build, productHash: "two" })).toBeNull();
    expect(await finishedJob(first, { ...p, concurrency: 1 }, build)).toBeNull();
    // The compactor and the provider packages are outside the product hash, and an arm runs on them (plan 223 Task 1).
    expect(await finishedJob(first, p, { ...build, dependencyHash: "other" })).toBeNull();
    expect(await finishedJob([{ ...first[0], dependencyHash: undefined }], p, build)).toBeNull();
    // The list outlives a second commit.
    save({ jobs: [p, agent], journalPath: journal("b", [[agent, "completed"]]), finished: first });
    const second = await finishedJobs(path, { root: at });
    expect(second.map((row) => row.id).sort()).toEqual([p.id, agent.id].sort());
    report(p, "failed");
    expect(await finishedJob(second, p, build)).toBeNull();
    expect(adevJobHash({ ...p, revision: 2 })).not.toBe(adevJobHash(p));
  });
  test("an_ingested_store_is_read_by_its_own_build_only", () => {
    const job = { gate: "A-dev", role: "full-r", writeSnapshot: "stores/full-r" };
    const at = (revision) => adevStoreDir(job, { productRevision: { "full-r": revision.repeat(64) } });
    expect(at("a")).toBe(`stores/full-r/${"a".repeat(16)}`);
    expect(at("a")).not.toBe(at("b"));
    expect(adevStoreDir({ ...job, gate: "M-T" }, {})).toBe("stores/full-r");
  });

  test("runs_again_after_a_change_in_the_compactor_or_a_provider", async () => {
    const at = join(root, "dependencies");
    const files = ["packages/extensions/compaction/src/prepare.ts", "packages/providers/anthropic/src/provider.ts"];
    const write = (path, body) => {
      mkdirSync(dirname(join(at, path)), { recursive: true });
      writeFileSync(join(at, path), body);
    };
    for (const path of files) write(path, "one");
    const before = await adevDependencyHash(at);
    write("packages/providers/anthropic/README.md", "docs");
    write("packages/providers/anthropic/src/__tests__/provider.test.ts", "test");
    write("packages/providers/node_modules/x/src/index.js", "dependency");
    write("packages/extensions/hooks-json/src/index.ts", "another package");
    expect(await adevDependencyHash(at)).toBe(before);
    for (const path of files) {
      write(path, "two");
      expect(await adevDependencyHash(at)).not.toBe(before);
      write(path, "one");
    }
    expect(await adevDependencyHash(at)).toBe(before);
  });
  test("the_gate_needs_a_smoke_on_the_same_packages", () => {
    const manifest = { leg: "nemotron", productHash: "one", dependencyHash: "packages" };
    const jobs = adevJobs({ phase: "smoke", leg: "nemotron" });
    const reports = new Map(jobs.map((job) => [job.id, { status: "completed", productHash: "one" }]));
    const finished = (dependencyHash) => jobs.map((job) => ({ id: job.id, productHash: "one", dependencyHash }));
    const needed = jobs.map((job) => job.id);
    expect(smokeMissing(manifest, { reports, finished: finished("packages") })).toEqual([]);
    expect(smokeMissing(manifest, { reports, finished: finished("other") })).toEqual(needed);
    expect(smokeMissing(manifest, { reports: new Map(), finished: finished("packages") })).toEqual(needed);
  });
});

describe("health", () => {
  const job = (arm, block = "work-outcome") => adevJobs().find((row) => row.arm === arm && row.block === block);
  const row = (extra) => ({ ref: HAIKU, role: "agent", calls: 50, usd: 0.1, empty: 0, refused: 0, httpErrors: 0, ok: 50, ...extra });
  const store = { type: "store", path: "/tmp/a/notes.sqlite" };
  test("an_arm_whose_memory_never_fires_is_reported", () => {
    const read = (arm, input) => jobWarnings(job(arm), { calls: [row()], notes: [store], ...input }).join("\n");
    expect(read("agent")).toContain("no STM call");
    expect(read("P")).toBe("");
    const calls = [row(), row({ role: "stm", calls: 3 })];
    expect(read("agent", { calls })).toBe("");
    const personas = [{ notes: 3, rehearsal: { passes: 2, written: { fact: 1 } }, sleep: { passes: 0, calls: 0 } }];
    const report = { status: "completed", report: { personas } };
    expect(read("agent-sleep", { calls, report })).toContain("Sleep never ran");
    personas[0].sleep.passes = 2;
    expect(read("agent-sleep", { calls, report })).toBe("zero memory activity: Sleep never called its model");
    personas[0].sleep.calls = 1;
    personas[0].rehearsal.written = {};
    expect(read("agent-sleep", { calls, report })).toBe("zero memory activity: Rehearsal wrote nothing");
    personas[0].rehearsal.written = { fact: 1 };
    expect(read("agent-sleep", { calls, report })).toBe("");
    expect(read("agent-sleep", { calls, report, notes: [] })).toContain("no store was opened");
    personas[0].notes = 0;
    expect(read("agent-sleep", { calls, report })).toContain("no note was kept");
  });
  test("the_monitor_reads_status_cost_and_store_paths_of_every_job", async () => {
    const at = join(root, "health");
    expect(await adevHealth({ root: at })).toEqual({ spentUsd: 0, capUsd: 45, jobs: [] });
    const path = join(at, ADEV_LEDGER);
    const ledger = openCashLedger(path);
    const { id, expectedUsd } = job("agent");
    ledger.admit({ phase: "gate", job: id, expected: expectedUsd });
    const { id: done } = ledger.reserve(call({ job: id, role: "agent" }));
    ledger.settle(done, { usd: 0.5, http: 200, usage: { inputTokens: 120_000, outputTokens: 5 }, empty: true });
    ledger.reserve(call({ job: id, role: "agent" }));
    ledger.close();
    mkdirSync(dirname(jobJournalPath(dirname(path), id)), { recursive: true });
    writeFileSync(jobJournalPath(dirname(path), id), `${JSON.stringify(store)}\n{"type":"st`);
    const { spentUsd, jobs } = await adevHealth({ root: at });
    expect([spentUsd, jobs.length]).toEqual([1.5, 1]);
    expect(jobs[0]).toMatchObject({
      job: id,
      status: "running",
      calls: 2,
      inFlight: 1,
      emptyReplies: 1,
      largestPrompt: 120_000,
      stores: [store.path],
    });
  });
  test("cost_empty_replies_and_guard_refusals_are_reported", () => {
    const read = (calls, notes = [store]) => jobWarnings(job("P"), { calls, notes }).join("\n");
    expect(read([row({ usd: 4 })])).toContain("over 1.5 times");
    expect(read([row({ empty: 9 })])).toContain("9 of 50 calls");
    expect(read([row()], [store, { type: "guard", reason: "cap" }])).toContain("cash guard refused calls: cap");
    const error = { type: "error", ref: HAIKU, status: 400, errorType: "invalid_request_error", message: "why" };
    expect(read([row()], [store, error, error])).toBe(`${HAIKU}: http 400 invalid_request_error: why`);
  });
  test("a_judge_without_one_usable_reply_in_the_smoke_is_not_ready", () => {
    const [terra, ergo] = legModels("glm-flash").judges;
    const summary = [
      row({ phase: "smoke", ref: terra, ok: 3, empty: 3 }),
      row({ phase: "smoke", ref: ergo, ok: 1 }),
      row({ phase: "gate", ref: terra }),
    ];
    expect(judgesAnswered(summary)).toEqual([ergo]);
  });
});

describe("the legs", () => {
  const smoke = (leg) => adevJobs({ phase: "smoke", leg });
  test("no_two_legs_share_an_id_a_folder_a_manifest_or_a_report_name", () => {
    const names = Object.keys(ADEV_LEGS);
    const jobs = names.flatMap((leg) => ["smoke", "gate"].flatMap((phase) => adevJobs({ phase, leg })));
    const folders = jobs.flatMap((job) => [job.answersDir, job.judgeCacheDir, job.writeSnapshot].filter(Boolean));
    expect(new Set(jobs.map((job) => job.id)).size).toBe(jobs.length);
    expect(new Set(folders).size).toBe(folders.length);
    const pairs = names.flatMap((leg) => ["smoke", "gate"].map((phase) => [leg, phase]));
    expect(new Set(pairs.map(([leg, phase]) => adevManifestPath(phase, leg))).size).toBe(8);
    const prefixes = pairs.map(([leg, phase]) => `${legOutputPrefix(leg, phase)}-`);
    for (const one of prefixes) expect(prefixes.filter((other) => other.startsWith(one))).toEqual([one]);
    // The stopped leg keeps the ids its records carry.
    expect(adevJobId("locomo", "P", "smoke", "haiku")).toBe("223-adevs.locomo.P");
    expect(() => assertLeg(undefined)).toThrow(/none/);
  });
  test("haikus_jobs_are_the_ones_it_ran", () => {
    for (const phase of ["smoke", "gate"]) {
      const { jobs } = JSON.parse(readFileSync(adevManifestPath(phase, "haiku"), "utf8"));
      expect(JSON.parse(JSON.stringify(adevJobs({ phase, leg: "haiku" })))).toEqual(jobs);
    }
  });
  test("a_leg_smoke_covers_every_block_for_under_its_cap", async () => {
    const { loadAmaDraw, partitionEpisodeIds } = await import("./ama-bench/run.mjs");
    const dev = partitionEpisodeIds((await loadAmaDraw()).draw, "dev");
    for (const leg of ADEV_LEG_ORDER) {
      const jobs = assertAdevPaired(smoke(leg));
      expect([leg, jobs.length]).toEqual([leg, 10]);
      expect(jobs.reduce((sum, job) => sum + job.expectedUsd, 0)).toBeLessThan(ADEV_LEG_SMOKE_CAP_USD);
      const work = jobs.filter((job) => job.block === "work-outcome");
      expect(work.map((job) => [job.personaLimit, job.auditClaims])).toEqual(Array(3).fill([2, false]));
      const ama = jobs.find((job) => job.block === "ama-bench").args;
      expect(dev).toContain(ama[ama.indexOf("--episodes") + 1]);
      expect(ama[ama.indexOf("--max-output-tokens") + 1]).toBe(String(ADEV_LEGS[leg].settings.maxOutputTokens));
    }
    expect(auditsClaims({ gate: "A-dev", arm: "agent-sleep", claimAudit: false })).toBe(false);
  });
  test("prices_have_no_cache_discount_and_a_long_prompt_no_surcharge", () => {
    const usage = { inputTokens: 1e6, cacheReadTokens: 4e5, cacheWriteTokens: 1e5, outputTokens: 1e6 };
    const usd = Object.fromEntries(ADEV_LEG_ORDER.map((leg) => [leg, callUsd(ADEV_LEGS[leg].ref, usage)]));
    expect(usd["glm-flash"]).toBeCloseTo(0.47, 9);
    expect(usd.nemotron).toBeCloseTo(0.8, 9);
    expect(usd["gpt-oss"]).toBeCloseTo(0.75, 9);
    // Bytes over two is an upper bound on tokens; without an output limit the model's own is booked.
    const text = "x".repeat(2e6);
    expect(reserveUsd(GLM, text, { max_tokens: 1e6 })).toBeCloseTo(0.47, 9);
    expect(reserveUsd(GLM, "", {})).toBeCloseTo((131_072 * 0.4) / 1e6, 9);
  });
  test("each_model_gets_its_own_wire_and_other_gates_keep_theirs", async () => {
    const base = { messages: [], temperature: 0, max_tokens: 60_000, reasoning: { effort: "none" }, reasoning_effort: "max" };
    const glm = legBody({ ...base, model: "zai.glm-4.7-flash" });
    expect(glm).toEqual({ model: "zai.glm-4.7-flash", messages: [], temperature: 0, max_tokens: 32_000 });
    expect(legBody({ model: "zai.glm-4.7-flash" }).max_tokens).toBe(16_384);
    const nemotron = legBody({ ...base, model: "nvidia.nemotron-super-3-120b" });
    expect(nemotron).toMatchObject({ reasoning: { effort: "none" }, reasoning_effort: "max", max_tokens: 32_000 });
    const oss = (body) => legBody({ model: "openai.gpt-oss-120b-1:0", ...body });
    expect(oss({ max_completion_tokens: 16_384 })).toEqual({
      model: "openai.gpt-oss-120b-1:0",
      max_tokens: 16_000,
      reasoning_effort: "low",
    });
    expect(oss({ reasoning: { effort: "medium" } }).reasoning_effort).toBe("medium");
    const ergo = { ...base, model: "global.amazon.ergo-1.0" };
    expect(legBody(ergo)).toBe(ergo);
    const sent = [];
    const inner = (_url, init) => Promise.resolve(sent.push(init.body));
    const body = JSON.stringify({ ...base, model: "nvidia.nemotron-super-3-120b" });
    expect(legRouteFetch(inner, undefined)).toBe(inner);
    await legRouteFetch(inner, "nemotron")("https://x.example", { body });
    expect(JSON.parse(sent[0]).max_tokens).toBe(32_000);
    const [work] = adevJobs({ phase: "smoke", leg: "nemotron" });
    expect(adevChildEnv(work)).toMatchObject({
      PRISM_ADEV_LEG: "nemotron",
      PRISM_ADEV_GROUP: "223-adev-nemotron-smoke.",
      PRISM_ADEV_GROUP_CAP: "2.5",
    });
    expect(adevChildEnv(adevJobs()[0])).toMatchObject({ PRISM_ADEV_GROUP: "", PRISM_ADEV_GROUP_CAP: "42" });
  });
  test("glm_is_defined_from_its_model_card_and_never_asked_to_think", async () => {
    const { defineBedrockModel, bedrockModels } = await import("@arnilo/prism-ai/bedrock");
    const model = glmModel(defineBedrockModel);
    expect(model).toMatchObject({
      provider: "bedrock",
      limits: { contextWindow: 203_000, maxOutputTokens: 32_000 },
      compat: { thinkingFamily: "noop" },
    });
    // The other legs' settings are the package's own rows.
    for (const leg of ["nemotron", "gpt-oss"]) {
      const { contextWindow, declaredOutput } = ADEV_LEGS[leg].settings;
      const row = bedrockModels.find((item) => `bedrock/${item.model}` === ADEV_LEGS[leg].ref);
      expect(row.limits).toEqual({ contextWindow, maxOutputTokens: declaredOutput });
    }
  });
  test("a_legs_smoke_stops_at_its_own_cap_and_the_gate_under_the_owners", () => {
    const ledger = openCashLedger(ledgerPath());
    const group = { prefix: "223-adev-nemotron-smoke.", cap: 2.5 };
    const own = (job, usd) => ledger.reserve(call({ phase: "smoke", job: `${group.prefix}${job}`, usd, group }));
    ledger.reserve(call({ job: "223-adev-nemotron.work-outcome.P", usd: 20 }));
    expect(own("a", 2).id).toBeGreaterThan(0);
    expect(own("b", 0.6)).toEqual({ refused: "group-cap" });
    const admit = (extra) => ledger.admit({ phase: "smoke", job: `${group.prefix}b`, expected: 0.6, group, ...extra });
    expect(admit().admitted).toBe(false);
    expect(admit({ expected: 0.4 }).admitted).toBe(true);
    const all = { prefix: "", cap: ADEV_GATE_CEILING_USD };
    expect(ledger.reserve(call({ usd: 20.1, group: all }))).toEqual({ refused: "group-cap" });
    expect(ledger.reserve(call({ usd: 19.9, group: all })).id).toBeGreaterThan(0);
    ledger.close();
    // A job outside the verdict counts half as much again for what runs beside it.
    const beside = openCashLedger(ledgerPath(), { cap: 10 });
    beside.admit({ phase: "gate", job: "core", expected: 5 });
    expect(beside.admit({ phase: "gate", job: "extra", expected: 3, margin: 1.5 })).toMatchObject({ admitted: false, running: 1 });
    expect(beside.admit({ phase: "gate", job: "extra", expected: 2.4, margin: 1.5 }).admitted).toBe(true);
    beside.close();
  });
  test("a_reply_is_read_for_cuts_bad_tool_calls_and_leaked_markup", () => {
    const tool = { function: { name: "recall", parameters: { required: ["query"] } } };
    const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    const part = (index, name, args) => chunk({ tool_calls: [{ index, function: { ...(name ? { name } : {}), arguments: args } }] });
    const read = (text) => replyHealth(text, { tools: [tool] });
    const good = part(0, "recall", '{"que') + part(0, "", 'ry":"x"}') + chunk({}, "tool_calls");
    expect(read(`${good}data: [DONE]\n\n`)).toEqual({ empty: false, cut: false, toolCalls: 1, badToolCalls: 0, leaked: false });
    expect(read(good + part(1, "recall", "{}") + part(2, "other", "{}") + part(3, "recall", "["))).toMatchObject({
      toolCalls: 4,
      badToolCalls: 3,
    });
    expect(read(chunk({ content: "a <th" }) + chunk({ content: "ink> b" }, "length"))).toMatchObject({ cut: true, leaked: true });
    expect(read(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }))).toMatchObject({
      cut: false,
      leaked: false,
    });
    expect(read('event: x\ndata: {"type":"message_start"}')).toBeNull();
  });
  test("a_reply_is_judged_as_the_provider_reads_it_and_never_priced_as_free", async () => {
    const { createBedrockProvider } = await import("@arnilo/prism-ai/bedrock");
    const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
    const call = (index, id, args) => ({ tool_calls: [{ index, id, type: "function", function: { name: "recall", arguments: args } }] });
    const more = (args) => ({ tool_calls: [{ index: 0, function: { arguments: args } }] });
    const cases = [
      // Only reasoning, as Bedrock's Chat stream wraps it, then blanks: nothing for the caller.
      [[{ content: "<reasoning>17*20</reasoning>" }, { content: "\n" }], { empty: true, toolCalls: 0, badToolCalls: 0, leaked: false }],
      [[{ reasoning_content: "17*20" }, { content: "" }], { empty: true, toolCalls: 0, badToolCalls: 0, leaked: false }],
      [[{ content: "<reasoning>17*20</reasoning>" }, { content: "340" }], { empty: false, toolCalls: 0, badToolCalls: 0, leaked: false }],
      // An element split over two pieces reaches the answer text.
      [[{ content: "<reasoning>17" }, { content: "*20</reasoning>340" }], { empty: false, toolCalls: 0, badToolCalls: 0, leaked: true }],
      // Two calls at index 0, padded arguments, and a call that streams no arguments at all.
      [
        [call(0, "a", '\n{"query": '), more('"x"} \n'), call(0, "b", '{"query":"y"}')],
        { empty: false, toolCalls: 2, badToolCalls: 0, leaked: false },
      ],
      [[call(0, "a", "")], { empty: false, toolCalls: 1, badToolCalls: 1, leaked: false }],
    ];
    for (const [deltas, want] of cases) {
      const path = ledgerPath();
      const ledger = openCashLedger(path);
      const notes = [];
      const text = [
        ...deltas.map((delta) => ({ choices: [{ index: 0, delta, finish_reason: null }] })),
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { choices: [], usage },
      ]
        .map((row) => `data: ${JSON.stringify(row)}\n\n`)
        .join("");
      const answer = async () => new Response(`${text}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      const provider = createBedrockProvider({
        region: "us-west-2",
        apiKey: async () => "mock-value",
        fetch: guardedFetch(answer, { ledger, phase: "smoke", job: "j", attempt: null, note: (row) => notes.push(row) }),
      });
      const seen = { text: "", calls: 0, bad: 0 };
      const events = provider.generate({
        model: glmModel((await import("@arnilo/prism-ai/bedrock")).defineBedrockModel),
        messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
        tools: [
          {
            name: "recall",
            description: "r",
            parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
          },
        ],
      });
      for await (const event of events) {
        if (event.type === "error") throw new Error(event.error.message);
        if (event.type === "content_delta" && event.content.type === "text") seen.text += event.content.text;
        if (event.type === "tool_call") {
          seen.calls += 1;
          seen.bad += Number(Boolean(event.call.argumentsError) || !("query" in event.call.arguments));
        }
      }
      for (let i = 0; i < 50 && !notes.length; i += 1) await Bun.sleep(5);
      expect(notes[0]).toMatchObject({ type: "call", http: 200, input: 100, ...want });
      expect([!seen.text.trim() && !seen.calls, seen.calls, seen.bad]).toEqual([want.empty, want.toolCalls, want.badToolCalls]);
      expect(ledger.summary()[0].empty).toBe(Number(want.empty));
      ledger.close();
    }
    // A reply that reports no usage costs its reservation in the journal too: the go rule projects from it.
    const ledger = openCashLedger(ledgerPath());
    const notes = [];
    const silent = async () => Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    const metered = guardedFetch(silent, { ledger, phase: "smoke", job: "j", attempt: null, note: (row) => notes.push(row) });
    const body = JSON.stringify({ model: "zai.glm-4.7-flash", max_tokens: 1_000, messages: [] });
    await (await metered("https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1/chat/completions", { method: "POST", body })).text();
    for (let i = 0; i < 50 && !notes.length; i += 1) await Bun.sleep(5);
    expect(notes[0].usd).toBeCloseTo(ledger.total(), 9);
    expect(notes[0].usd).toBeGreaterThan(0.0004);
    ledger.close();
  });
});

describe("the go rule", () => {
  const leg = "glm-flash";
  const jobs = adevJobs({ phase: "smoke", leg });
  const gateJobs = adevJobs({ leg });
  const id = (block, arm) => adevJobId(block, arm, "smoke", leg);
  /** A healthy smoke; `edit` breaks one thing in it. */
  function read(edit = () => {}, rest = {}) {
    const persona = {
      rehearsal: { judged: 9, written: { fact: 2 } },
      sleep: { calls: 2, modelFailures: 0, truncated: 0, jobs: { semanticize: { written: 1 }, pack: { written: 9 } } },
    };
    const rows = Array.from({ length: 24 }, (_, i) => ({
      W1: i < 8 ? 0 : null,
      W2: i % 2,
      W3: i % 4 ? 0 : 1,
      W6: i % 3 ? 1 : 0,
      failureCode: null,
    }));
    const reports = new Map(jobs.map((job) => [job.id, { status: "completed" }]));
    for (const arm of ["P", "agent", "agent-sleep"])
      reports.get(id("work-outcome", arm)).report = {
        rows: { [arm]: structuredClone(rows) },
        personas: Array.from({ length: 4 }, () => structuredClone(persona)),
      };
    const notes = Object.fromEntries(
      jobs.map((job) => [
        job.id,
        Array.from({ length: 10 }, () => ({
          type: "call",
          ref: GLM,
          http: 200,
          usd: job.expectedUsd / 10,
          input: 20_000,
          toolCalls: 1,
          badToolCalls: 0,
        })),
      ]),
    );
    const state = { reports, notes, stopped: () => null, leftUsd: 33 };
    edit(state);
    return goVerdict({ leg, jobs, gateJobs, ...state, notes: (job) => state.notes[job], ...rest });
  }
  const failed = (verdict) => verdict.lines.filter((line) => !line.ok).map((line) => line.name);
  const calls = (state) => Object.values(state.notes).flat();
  test("a_healthy_smoke_goes_and_its_price_is_scaled_from_what_it_paid", () => {
    const verdict = read();
    expect([verdict.verdict, failed(verdict)]).toEqual(["go", []]);
    expect(verdict.projected.coreUsd).toBeCloseTo(
      gateJobs.filter(isCoreJob).reduce((sum, job) => sum + job.expectedUsd, 0),
      0,
    );
    // A baseline that repeats nothing over eight tries is normal: said, not failed.
    expect(verdict.warnings.join()).toContain("P W1: no error in 8");
    const dearer = read((state) => calls(state).forEach((row) => void (row.usd *= 3)));
    expect([dearer.verdict, failed(dearer)]).toEqual(["no-go", ["the decision jobs fit the cash"]]);
  });
  test("each_mechanical_fault_and_a_dead_or_perfect_baseline_is_a_no", () => {
    const work = (state, arm) => state.reports.get(id("work-outcome", arm)).report;
    const some = (state, n, change) =>
      calls(state)
        .slice(0, n)
        .forEach((row) => void Object.assign(row, change));
    const base = (key, value) => (state) => work(state, "P").rows.P.forEach((row) => void (row[key] = value));
    const memory = (change) => (state) => ["agent", "agent-sleep"].flatMap((arm) => work(state, arm).personas).map(change);
    for (const [name, edit] of [
      ["smoke jobs completed", (state) => state.reports.set(id("lifecycle", "full-r"), { status: "failed", failure: { name: "X" } })],
      ["valid tool calls", (state) => some(state, 6, { badToolCalls: 1 })],
      ["empty or cut replies", (state) => some(state, 6, { cut: true })],
      ["reasoning or tool markup in the text", (state) => some(state, 3, { leaked: true })],
      ["provider errors but 429", (state) => some(state, 6, { http: 500, toolCalls: 0 })],
      ["rate limited", (state) => some(state, 51, { http: 429 })],
      [
        "run-limit stops",
        (state) =>
          work(state, "agent")
            .rows.agent.slice(0, 8)
            .forEach((row) => void (row.failureCode = "ERR_PRISM_RUN_LIMIT")),
      ],
      ["STM: accepted records", memory((row) => void (row.rehearsal.judged = 0))],
      ["Rehearsal: accepted writes", memory((row) => void (row.rehearsal.written = {}))],
      ["Rehearsal: accepted writes", memory((row) => void (row.rehearsal.written = { episode: 6 }))],
      ["Sleep: accepted writes", memory((row) => void (row.sleep.jobs.semanticize.written = 0))],
      ["prompts fit", (state) => some(state, 1, { input: 190_000 })],
      [
        "prompts fit",
        (state) => state.notes[jobs[0].id].push({ type: "error", ref: GLM, status: 400, message: "Input is too long for the model" }),
      ],
      ["P W2 off both ends", base("W2", 1)],
      ["P W6 off both ends", base("W6", 0)],
      ["P W1 not at the bad end", base("W1", 1)],
      ["P W3 not at the bad end", base("W3", 1)],
    ]) {
      const verdict = read(edit);
      expect([name, verdict.verdict, failed(verdict)]).toEqual([name, "no-go", [name]]);
    }
  });
  test("no_score_of_a_memory_arm_moves_it", () => {
    const flip = (value) => (state) => {
      for (const arm of ["agent", "agent-sleep"])
        for (const row of state.reports.get(id("work-outcome", arm)).report.rows[arm])
          Object.assign(row, { W1: value, W2: value, W3: value, W6: value });
    };
    expect(read(flip(0))).toEqual(read(flip(1)));
  });
  test("an_unfinished_smoke_decides_nothing_and_one_out_of_cash_is_a_no", () => {
    const gone = (state) => state.reports.delete(jobs.at(-1).id);
    expect(read(gone)).toMatchObject({ verdict: "pending", waiting: [jobs.at(-1).id] });
    const cut = (state) => state.reports.set(jobs[0].id, { status: "failed", failure: { name: "QuotaExhausted" } });
    expect(read(cut).verdict).toBe("pending");
    const broke = read((state) => {
      gone(state);
      state.stopped = (job) => job === jobs.at(-1).id;
    });
    expect([broke.verdict, failed(broke)]).toEqual(["no-go", ["smoke jobs completed"]]);
    // The owner's stop ends an unfinished smoke, and never reads as a go, even on a leg that passed every other line.
    for (const edit of [gone, () => {}]) {
      const ended = read((state) => {
        edit(state);
        state.ownerStopped = true;
      });
      expect([ended.verdict, failed(ended).includes("not stopped by the owner")]).toEqual(["no-go", true]);
    }
    // Reservations of calls in flight can look like an empty purse: a leg that still runs has no verdict.
    const busy = read((state) => {
      gone(state);
      state.stopped = (job) => job === jobs.at(-1).id;
      state.running = (job) => job === jobs[1].id;
    });
    expect(busy).toMatchObject({ verdict: "pending", waiting: [jobs[1].id] });
  });
  test("the_first_leg_that_passes_runs_and_no_later_one_is_tried", async () => {
    const at = (...verdicts) => decideLeg(verdicts.map((verdict, index) => ({ leg: ADEV_LEG_ORDER[index], verdict })));
    expect(at("pending", "go", "go")).toEqual({ smoke: "glm-flash" });
    expect(at("go", "go", "go")).toEqual({ run: "glm-flash" });
    expect(at("no-go", "pending", "go")).toEqual({ smoke: "nemotron" });
    expect(at("no-go", "no-go", "go")).toEqual({ run: "gpt-oss" });
    expect(at("no-go", "no-go", "no-go")).toEqual({ none: true });
    // What the gate itself has paid does not count against it: a resumed gate keeps its verdict.
    const path = ledgerPath();
    const ledger = openCashLedger(path);
    ledger.reserve(call({ job: jobs[0].id, phase: "smoke", usd: 1 }));
    ledger.reserve(call({ job: gateJobs[0].id, usd: 30 }));
    ledger.close();
    const { verdicts } = await (async () => {
      const at = join(root, "resumed");
      mkdirSync(join(at, ADEV_EVIDENCE, "runs"), { recursive: true });
      for (const job of jobs) writeFileSync(join(at, ADEV_EVIDENCE, "runs", `${legOutputPrefix(leg, "smoke")}-${job.id}-1.json`), "{}");
      return adevGo({ root: at, ledgerPath: path });
    })();
    expect(verdicts[0].lines.find((line) => line.name === "the decision jobs fit the cash").need).toBe("at most $41.00");
    const empty = await adevGo({ root: join(root, "nothing") });
    expect([empty.spentUsd, empty.decision]).toEqual([0, { smoke: "glm-flash" }]);
  });
});
