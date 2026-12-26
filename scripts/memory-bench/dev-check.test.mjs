import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { adevStoreDir } from "./campaign.mjs";
import {
  ADEV_EVIDENCE,
  ADEV_JUDGE_CALLS,
  ADEV_LEDGER,
  ADEV_LONG_SESSIONS,
  ADEV_MODELS,
  ADEV_OWNER_GATE,
  ADEV_PROBES,
  adevDependencyHash,
  adevHealth,
  adevJobHash,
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
  ADEV_PRICES,
  callUsd,
  classifyRequest,
  guardedFetch,
  jobJournalPath,
  openCashLedger,
  providerErrorNote,
  replyFlags,
  reserveUsd,
} from "./dev-check-cash.mjs";
import { adevAmaConfig, parseAdevJobArgs } from "./dev-check-jobs.mjs";
import {
  auditsClaims,
  JudgeBudgetSpent,
  JudgeRouteDown,
  judgeBreaker,
  judgeVerdictCache,
  workOutcomeOutputTokens,
} from "./work-outcome/live.mjs";
import { ADEV_WORK_ARMS, m3SystemConfig } from "./work-outcome/memory-arms.mjs";

const HAIKU = ADEV_MODELS.answer;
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
    expect(new Set(jobs.map((job) => `${job.provider}/${job.model}`))).toEqual(new Set([HAIKU]));
    expect(jobs.filter((job) => job.block === "work-outcome").map((job) => job.arm)).toEqual(["P", "agent-sleep", "agent"]);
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
    expect(() => assertAdevArgv(["--partition", "heldout-a"])).toThrow(/dev partition/);
    expect(() => assertAdevArgv(["--partition", "dev", "--parallel-arms", "6"])).toThrow(/5 parallel/);
    expect(assertAdevArgv(["--partition", "dev", "--smoke"])).toBe("smoke");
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
  test("the_record_holds_the_approval_and_starts_only_the_bound_manifest", async () => {
    const manifest = await buildAdevManifest({ tree });
    const gate = record();
    gate.live.gate.manifestHash = null;
    expect(() => assertAdevGate(gate, manifest)).toThrow(/no manifest is bound/);
    gate.live.gate.manifestHash = manifest.manifestHash;
    expect(assertAdevGate(gate, manifest)).toBe(gate);
    const broken = (edit) => () => {
      const copy = structuredClone(gate);
      edit(copy);
      return assertAdevGate(copy, manifest);
    };
    expect(broken((g) => void (g.live.gate.manifestHash = "0"))).toThrow(/differs from the bound/);
    expect(broken((g) => void (g.live.gate.approved = false))).toThrow(/not approved/);
    expect(broken((g) => void (g.budget.cashCapUsd = 90))).toThrow(/cash cap/);
    expect(broken((g) => void (g.designSha256 = "0"))).toThrow(/another design/);
    expect(broken((g) => void (g.models.answer = "x/y"))).toThrow(/other models/);
    expect(record().ownerDecisions["2026-12-26"]).toHaveLength(10);
    expect(adevManifestPath("smoke")).toEndWith("manifest-smoke.json");
  });
  test("binding_fills_both_hashes_and_keeps_an_earlier_one", async () => {
    const at = join(root, "bind");
    mkdirSync(join(at, ADEV_EVIDENCE), { recursive: true });
    const unbound = record();
    for (const phase of ["smoke", "gate"]) {
      unbound.live[phase].manifestHash = null;
      delete unbound.live[phase].superseded;
    }
    writeFileSync(join(at, ADEV_OWNER_GATE), JSON.stringify(unbound));
    const bind = (commit) =>
      bindAdevGate({ root: at, write: async ({ phase }) => ({ manifest: await buildAdevManifest({ phase, tree: { commit } }) }) });
    const read = () => JSON.parse(readFileSync(join(at, ADEV_OWNER_GATE), "utf8")).live;
    const first = await bind("1".repeat(40));
    expect([read().smoke.manifestHash, read().gate.manifestHash]).toEqual([first.smoke, first.gate]);
    expect(await bind("1".repeat(40))).toEqual(first);
    expect(read().gate.superseded).toBeUndefined();
    await bind("2".repeat(40));
    expect(read().gate.superseded.map((row) => row.manifestHash)).toEqual([first.gate]);
    expect(read().gate).toMatchObject({ approved: true, approvedBy: "owner", commit: "2".repeat(40), jobs: 14 });
  });
  test("the_spec_pins_the_frozen_product", async () => {
    await expect(adevSpec({ phase: "gate" }).assertPin({ frozenProductHash: "0" })).rejects.toThrow(/freeze-manifest-unpinned/);
  });
});

describe("a new manifest", () => {
  test("keeps_the_jobs_an_earlier_one_finished_while_product_and_job_stand", async () => {
    const at = join(root, "finished");
    const build = { productHash: "one", dependencyHash: "packages" };
    mkdirSync(at, { recursive: true });
    const [p, sleep, agent] = adevJobs({ phase: "smoke" });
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
    const manifest = { productHash: "one", dependencyHash: "packages" };
    const jobs = adevJobs({ phase: "smoke" });
    const reports = new Map(jobs.map((job) => [job.id, { status: "completed", productHash: "one" }]));
    const finished = (dependencyHash) => jobs.map((job) => ({ id: job.id, productHash: "one", dependencyHash }));
    const needed = jobs.filter((job) => !job.block.startsWith("probe-")).map((job) => job.id);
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
    const [terra, ergo] = ADEV_MODELS.judges;
    const summary = [
      row({ phase: "smoke", ref: terra, ok: 3, empty: 3 }),
      row({ phase: "smoke", ref: ergo, ok: 1 }),
      row({ phase: "gate", ref: terra }),
    ];
    expect(judgesAnswered(summary)).toEqual([ergo]);
  });
});
