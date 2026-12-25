import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, definePackage, type HostPort } from "@arnilo/prism";
import workflows, {
  createMemoryLeaseStore,
  createMemoryWorkflowCheckpoints,
  type DefineWorkflowInput,
  defineWorkflow,
  expireHumanSteps,
  functionNode,
  type HumanGateNodeDefinition,
  humanGate,
  listPendingHumanSteps,
  loopNode,
  resumeWorkflow,
  runWorkflow,
  startWorkflow,
  suspend,
  type WorkflowCheckpointAdapter,
  type WorkflowDefinition,
  WorkflowDefinitionError,
  type WorkflowRun,
  workflowNode,
} from "../index.js";
import { startDeadline } from "../util.js";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const HOUR = 3_600_000;
const at = (ms: number) => () => T0 + ms;
const iso = (ms: number) => new Date(T0 + ms).toISOString();

type GateConfig = Omit<HumanGateNodeDefinition, "kind" | "request">;

/** `plan` -> `approve` -> `ship`, with `later` as a second successor and `plan` as the back edge. */
function approval(gate: GateConfig, ran: string[] = [], id = "approval"): WorkflowDefinition {
  const step = (name: string) => functionNode({ execute: () => ran.push(name) });
  return defineWorkflow({
    id,
    revision: "1",
    limits: { maxSupersteps: 6 },
    nodes: {
      start: step("start"),
      plan: functionNode({ activation: "any", execute: () => ran.push("plan") }),
      approve: humanGate({ request: { kind: "confirm", title: "Ship?" }, ...gate }),
      ship: step("ship"),
      later: step("later"),
    },
    edges: [
      ["start", "plan"],
      ["plan", "approve"],
      ["approve", "plan"],
      ["approve", "ship"],
      ["approve", "later"],
    ],
  });
}

/** Runs `workflow` from a command of an agent whose host UI answers with `request`. */
async function withUi(workflow: WorkflowDefinition, request: () => Promise<unknown>) {
  const agent = await createAgent({
    model: { provider: "openai-compatible", model: "test" },
    host: { ui: { request } as unknown as HostPort["ui"] },
    packages: [
      definePackage({
        ...workflows,
        setup(prism) {
          workflows.setup(prism);
          prism.commands.register({
            name: "go",
            description: "run",
            run: (_args, ctx) => {
              assert.ok(ctx.session);
              return startWorkflow(workflow, null, { prism, session: ctx.session });
            },
          });
        },
      }),
    ],
  });
  return (await agent.commands.run("go", undefined, { session: await agent.session() })) as WorkflowRun;
}

const never = () => new Promise<never>(() => {});

async function suspended(workflow: WorkflowDefinition, checkpoints: WorkflowCheckpointAdapter, runId = "r1", extra = {}) {
  const result = await runWorkflow(workflow, null, { checkpoints, runId, now: at(0), ...extra });
  assert.equal(result.status, "suspended");
  return result;
}

describe("human step deadlines with a UI", () => {
  it("ui_request_past_deadline_fails", async () => {
    const ran: string[] = [];
    let asked = 0;
    const run = await withUi(approval({ timeoutMs: 20 }, ran), () => {
      asked += 1;
      return asked === 1 ? never() : Promise.resolve({ status: "answered", value: true });
    });
    const result = await run.result();
    assert.equal(result.status, "succeeded");
    // The timed-out gate went back to `plan`, like a declined one, and the second question was answered.
    assert.deepEqual(ran.sort(), ["later", "plan", "plan", "ship", "start"]);
  });

  it("on_timeout_route_routes", async () => {
    const ran: string[] = [];
    const run = await withUi(approval({ timeoutMs: 20, onTimeout: { route: "later" } }, ran), never);
    const result = await run.result();
    assert.equal(result.status, "succeeded");
    assert.deepEqual(result.outputs.approve, { pass: false, reason: "timeout", route: ["later"] });
    assert.deepEqual(ran, ["start", "plan", "later"]);
  });

  it("timeout_route_is_not_taken_on_pass", async () => {
    const ran: string[] = [];
    const run = await withUi(approval({ timeoutMs: 60_000, onTimeout: { route: "later" } }, ran), async () => ({
      status: "answered",
      value: true,
    }));
    assert.equal((await run.result()).status, "succeeded");
    assert.deepEqual(ran, ["start", "plan", "ship"]);
  });

  it("on_timeout_pass_passes_without_an_answer", async () => {
    const run = await withUi(approval({ timeoutMs: 20, onTimeout: "pass" }), never);
    assert.deepEqual((await run.result()).outputs.approve, { pass: true });
  });

  it("deadline_over_24_days_does_not_fire_early", async () => {
    const ran: string[] = [];
    const run = await withUi(approval({ timeoutMs: 30 * 24 * HOUR }, ran), async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { status: "answered", value: true };
    });
    assert.deepEqual((await run.result()).outputs.approve, { pass: true, output: true });
    assert.equal(ran.filter((name) => name === "plan").length, 1);
  });

  it("a_long_deadline_is_armed_in_steps", () => {
    const delays: number[] = [];
    let fire: () => void = () => {};
    let reached = false;
    const arm = (callback: () => void, ms: number) => {
      delays.push(ms);
      fire = callback;
      return undefined as unknown as ReturnType<typeof setTimeout>;
    };
    startDeadline(
      2_147_483_647 + 5,
      () => {
        reached = true;
      },
      arm,
    );
    fire();
    assert.equal(reached, false);
    fire();
    assert.equal(reached, true);
    assert.deepEqual(delays, [2_147_483_647, 5]);
  });

  it("abort_ends_a_gate_waiting_on_ui", async () => {
    let asked: () => void = () => {};
    const open = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const run = await withUi(approval({}), () => {
      asked();
      return never();
    });
    await open;
    run.abort(new Error("stop"));
    await assert.rejects(run.result(), { code: "ERR_PRISM_WORKFLOW_ABORTED" });
  });

  it("a_request_that_fails_after_the_deadline_is_ignored", async () => {
    let failLate: (error: Error) => void = () => {};
    const run = await withUi(approval({ timeoutMs: 10, onTimeout: "pass" }), () => {
      const request = new Promise<never>((_resolve, reject) => {
        failLate = reject;
      });
      return request;
    });
    assert.equal((await run.result()).status, "succeeded");
    failLate(new Error("window closed"));
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
});

describe("human step deadlines without a UI", () => {
  const resumeAt = (
    workflow: WorkflowDefinition,
    checkpoints: WorkflowCheckpointAdapter,
    ms: number,
    decision: "approve" | "deny" | "expire",
    expectedVersion: number,
    nodeId?: string,
  ) =>
    resumeWorkflow(workflow, "r1", {
      checkpoints,
      now: at(ms),
      resume: { decision, input: true, expectedVersion, ...(nodeId ? { nodeId } : {}) },
    });

  it("resume_after_deadline_applies_on_timeout", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const ran: string[] = [];
    const workflow = approval({ timeoutMs: HOUR, onTimeout: { route: "later" } }, ran);
    const { version, suspension } = await suspended(workflow, checkpoints);
    assert.equal(suspension?.deadlineAt, iso(HOUR));
    assert.deepEqual(suspension?.onTimeout, { route: "later" });
    const result = await resumeAt(workflow, checkpoints, HOUR, "approve", version);
    assert.equal(result.status, "succeeded");
    assert.deepEqual(result.outputs.approve, { pass: false, reason: "timeout", route: ["later"] });
    assert.deepEqual(ran, ["start", "plan", "later"]);
    assert.deepEqual(result.resume?.timedOut, { route: "later" });
    assert.equal(result.resume?.input, undefined);
  });

  it("resume_before_deadline_uses_the_answer", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const workflow = approval({ timeoutMs: HOUR });
    const { version } = await suspended(workflow, checkpoints);
    const result = await resumeAt(workflow, checkpoints, HOUR - 1, "approve", version);
    assert.deepEqual(result.outputs.approve, { pass: true, output: true });
    assert.equal(result.resume?.timedOut, undefined);
  });

  it("late_deny_stays_denied", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const ran: string[] = [];
    const workflow = approval({ timeoutMs: HOUR, onTimeout: "pass" }, ran);
    const { version } = await suspended(workflow, checkpoints);
    assert.equal((await resumeAt(workflow, checkpoints, 2 * HOUR, "deny", version)).status, "denied");
    assert.deepEqual(ran, ["start", "plan"]);
  });

  it("expire_before_deadline_is_refused", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const workflow = approval({ timeoutMs: HOUR, onTimeout: "pass" });
    const { version } = await suspended(workflow, checkpoints);
    await assert.rejects(resumeAt(workflow, checkpoints, HOUR - 1, "expire", version), /has not reached its deadline/);
    assert.equal((await checkpoints.load({ workflowId: "approval", runId: "r1" }))?.version, version);
    const open = createMemoryWorkflowCheckpoints();
    const forever = approval({});
    const waiting = await suspended(forever, open);
    await assert.rejects(resumeAt(forever, open, HOUR, "expire", waiting.version), /has no deadline/);
  });

  it("an_unknown_decision_is_refused", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const workflow = approval({ timeoutMs: HOUR });
    const { version } = await suspended(workflow, checkpoints);
    await assert.rejects(resumeAt(workflow, checkpoints, 0, "reject" as never, version), /Resume decision must be/);
  });

  it("a_suspend_deadline_fails_the_node_without_a_retry", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    let calls = 0;
    const workflow = defineWorkflow({
      id: "ask",
      revision: "1",
      nodes: {
        a: functionNode({
          retries: 3,
          execute: () => {
            calls += 1;
            return suspend({ reason: "review", timeoutMs: HOUR });
          },
        }),
      },
    });
    const { version } = await suspended(workflow, checkpoints);
    await assert.rejects(resumeAt(workflow, checkpoints, HOUR, "approve", version), { code: "ERR_PRISM_WORKFLOW_SUSPEND_TIMEOUT" });
    assert.equal(calls, 1);
    assert.equal((await checkpoints.load({ workflowId: "ask", runId: "r1" }))?.value.status, "failed");
  });

  it("a_suspend_deadline_that_passes_reenters_the_node", async () => {
    const seen: unknown[] = [];
    const execute = (ctx: { resume?: unknown }) => {
      if (!ctx.resume) return suspend({ reason: "review", timeoutMs: HOUR, onTimeout: "pass", resumeSchema: { type: "string" } });
      seen.push(ctx.resume);
      return "done";
    };
    for (const node of [functionNode({ execute }), loopNode({ execute, until: () => true, maxIterations: 1 })]) {
      const checkpoints = createMemoryWorkflowCheckpoints();
      const workflow = defineWorkflow({ id: "ask", revision: "1", nodes: { a: node } });
      const { version } = await suspended(workflow, checkpoints);
      // The outcome is the definition's, not an answer, so the resume schema and its validator are not asked.
      const result = await resumeAt(workflow, checkpoints, HOUR, "expire", version);
      assert.equal(result.outputs.a, "done");
      const resume = seen.pop() as { timedOut?: boolean; resumedAt: string };
      assert.deepEqual(resume, { resumedAt: resume.resumedAt, timedOut: true });
    }
  });

  it("a_timed_out_resume_survives_a_crash", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const workflow = approval({ timeoutMs: HOUR, onTimeout: { route: "later" } });
    const { version } = await suspended(workflow, checkpoints);
    // The process dies right after the first write of the resume: every later write is refused.
    let writes = 0;
    const dying: WorkflowCheckpointAdapter = {
      ...checkpoints,
      save: (input) => {
        writes += 1;
        return writes > 1 ? Promise.reject(new Error("killed")) : checkpoints.save(input);
      },
    };
    await assert.rejects(resumeAt(workflow, dying, HOUR, "expire", version));
    const result = await resumeWorkflow(workflow, "r1", { checkpoints });
    assert.deepEqual(result.outputs.approve, { pass: false, reason: "timeout", route: ["later"] });
  });

  it("invalid_deadlines_are_refused", () => {
    const bad: GateConfig[] = [
      { timeoutMs: 0 },
      { onTimeout: "pass" },
      { timeoutMs: 1, onTimeout: "later" as never },
      { timeoutMs: 1, onTimeout: { route: "start" } },
      { timeoutMs: 1, onTimeout: { route: "nowhere" } },
    ];
    for (const gate of bad) assert.throws(() => approval(gate), WorkflowDefinitionError);
    assert.throws(() => suspend({ reason: "r", timeoutMs: 1.5 }), WorkflowDefinitionError);
    assert.throws(() => suspend({ reason: "r", onTimeout: "pass" }), /timeoutMs/);
    assert.throws(() => suspend({ reason: "r", timeoutMs: 1, onTimeout: { route: "a" } as never }), /onTimeout/);
  });
});

describe("deadlines in nested runs", () => {
  const child = defineWorkflow({
    id: "child",
    revision: "1",
    nodes: { ask: functionNode({ execute: (ctx) => (ctx.resume ? ctx.resume.input : suspend({ reason: "r", timeoutMs: HOUR })) }) },
  });
  const parent = defineWorkflow({ id: "parent", revision: "1", nodes: { sub: workflowNode({ workflow: child }) } });
  const answer = (expectedVersion: number) => ({ nodeId: "sub/ask", decision: "approve" as const, input: "yes", expectedVersion });

  it("an_answer_accepted_in_time_survives_a_crash_before_the_child", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspended(parent, checkpoints);
    const killed: WorkflowCheckpointAdapter = {
      ...checkpoints,
      save: async (input) => {
        if (input.workflowId === "child" || input.value.nodes.sub?.status === "failed") throw new Error("killed");
        return checkpoints.save(input);
      },
    };
    await assert.rejects(resumeWorkflow(parent, "r1", { checkpoints: killed, now: at(HOUR - 1), resume: answer(version) }));
    const record = await checkpoints.load({ workflowId: "parent", runId: "r1" });
    assert.equal(record?.value.resume?.input, "yes");
    const result = await resumeWorkflow(parent, "r1", { checkpoints, now: at(5 * HOUR) });
    assert.deepEqual(result.outputs.sub, { ask: "yes" });
  });

  it("the_deadline_is_compared_once_for_the_whole_run", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspended(parent, checkpoints);
    let reads = 0;
    const now = () => T0 + HOUR + (reads++ === 0 ? -1 : 1);
    const result = await resumeWorkflow(parent, "r1", { checkpoints, now, resume: answer(version) });
    assert.deepEqual(result.outputs.sub, { ask: "yes" });
  });
});

describe("listPendingHumanSteps and expireHumanSteps", () => {
  const nested = (ran: string[] = []): DefineWorkflowInput => ({
    id: "outer",
    revision: "1",
    nodes: { sub: workflowNode({ workflow: approval({ timeoutMs: HOUR, onTimeout: { route: "later" } }, ran, "inner") }) },
  });

  it("list_pending_returns_deadlines", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const early = await suspended(approval({ timeoutMs: HOUR }), checkpoints, "early");
    await suspended(approval({ timeoutMs: 3 * HOUR }), checkpoints, "late");
    await suspended(approval({}), checkpoints, "open");
    const { items, nextCursor } = await listPendingHumanSteps({ checkpoints });
    assert.equal(nextCursor, undefined);
    assert.deepEqual(items.map((item) => [item.runId, item.deadlineAt]).sort(), [
      ["early", iso(HOUR)],
      ["late", iso(3 * HOUR)],
      ["open", undefined],
    ]);
    const first = items.find((item) => item.runId === "early");
    assert.deepEqual(first, {
      workflowId: "approval",
      runId: "early",
      nodeId: "approve",
      version: early.version,
      reason: "human_gate_unavailable",
      kind: "confirm",
      requestedAt: early.suspension?.requestedAt,
      deadlineAt: iso(HOUR),
    });
    const due = await listPendingHumanSteps({ checkpoints, before: iso(HOUR) });
    assert.deepEqual(
      due.items.map((item) => item.runId),
      ["early"],
    );
    await assert.rejects(listPendingHumanSteps({ checkpoints, before: "soon" }), /before/);
  });

  it("list_pages_with_a_cursor", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    for (const runId of ["a", "b", "c"]) await suspended(approval({}), checkpoints, runId);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listPendingHumanSteps({ checkpoints, limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map((item) => item.runId));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor);
    assert.equal(pages, 2);
    assert.deepEqual(seen.sort(), ["a", "b", "c"]);
  });

  it("expire_resumes_only_expired_steps", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const ran: string[] = [];
    const short = approval({ timeoutMs: HOUR, onTimeout: { route: "later" } }, ran, "short");
    const long = approval({ timeoutMs: 3 * HOUR, onTimeout: { route: "later" } }, ran, "long");
    await suspended(short, checkpoints, "s1");
    await suspended(long, checkpoints, "l1");
    ran.length = 0;
    const swept = await expireHumanSteps({ checkpoints, leases: createMemoryLeaseStore(), workflows: [short, long], now: at(2 * HOUR) });
    assert.deepEqual(swept, { expired: [{ workflowId: "short", runId: "s1", nodeId: "approve", status: "succeeded" }], skipped: [] });
    assert.deepEqual(ran, ["later"]);
    assert.equal((await checkpoints.load({ workflowId: "long", runId: "l1" }))?.value.status, "suspended");
    const again = await expireHumanSteps({ checkpoints, workflows: (id) => (id === "long" ? long : undefined), now: at(2 * HOUR) });
    assert.deepEqual(again, { expired: [], skipped: [] });
  });

  it("expire_resumes_every_expired_step_of_one_run", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const ask = (timeoutMs: number) =>
      functionNode({ execute: (ctx) => (ctx.resume ? ctx.resume.timedOut : suspend({ reason: "r", timeoutMs, onTimeout: "pass" })) });
    const workflow = defineWorkflow({ id: "many", revision: "1", nodes: { a: ask(HOUR), b: ask(2 * HOUR), c: ask(9 * HOUR) } });
    await suspended(workflow, checkpoints);
    const { expired } = await expireHumanSteps({ checkpoints, workflows: [workflow], now: at(2 * HOUR) });
    assert.deepEqual(
      expired.map((step) => [step.nodeId, step.status]),
      [
        ["a", "suspended"],
        ["b", "suspended"],
      ],
    );
    const record = await checkpoints.load({ workflowId: "many", runId: "r1" });
    assert.deepEqual(Object.keys(record?.value.suspensions ?? {}), ["c"]);
  });

  it("a_step_that_suspends_again_is_expired_once_per_sweep", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    let asked = 0;
    const workflow = defineWorkflow({
      id: "again",
      revision: "1",
      nodes: {
        a: functionNode({
          execute: () => {
            asked += 1;
            return suspend({ reason: "r", timeoutMs: 1, onTimeout: "pass" });
          },
        }),
      },
    });
    await suspended(workflow, checkpoints);
    let clock = HOUR;
    const now = () => {
      clock += 10;
      return T0 + clock;
    };
    const { expired } = await expireHumanSteps({ checkpoints, workflows: [workflow], now });
    assert.equal(expired.length, 1);
    assert.equal(asked, 2);
  });

  it("nested_step_is_listed_once_and_expires_through_the_parent", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const ran: string[] = [];
    const outer = defineWorkflow(nested(ran));
    await suspended(outer, checkpoints);
    const { items } = await listPendingHumanSteps({ checkpoints });
    assert.deepEqual(
      items.map((item) => [item.workflowId, item.nodeId, item.deadlineAt]),
      [["outer", "sub/approve", iso(HOUR)]],
    );
    ran.length = 0;
    const swept = await expireHumanSteps({ checkpoints, workflows: [outer], now: at(HOUR) });
    assert.deepEqual(swept, { expired: [{ workflowId: "outer", runId: "r1", nodeId: "sub/approve", status: "succeeded" }], skipped: [] });
    assert.deepEqual(ran, ["later"]);
  });

  it("list_without_ownership_returns_no_tenant_rows", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const workflow = approval({ timeoutMs: HOUR });
    await suspended(workflow, checkpoints, "mine", { ownership: { tenantId: "t1", userId: "u1" } });
    await suspended(workflow, checkpoints, "open");
    const runs = async (ownership?: { tenantId: string; userId?: string }) =>
      (await listPendingHumanSteps({ checkpoints, ...(ownership ? { ownership } : {}) })).items.map((item) => item.runId);
    assert.deepEqual(await runs(), ["open"]);
    assert.deepEqual(await runs({ tenantId: "t1" }), []);
    assert.deepEqual(await runs({ tenantId: "t1", userId: "u1" }), ["mine"]);
    const swept = await expireHumanSteps({ checkpoints, workflows: [workflow], ownership: { tenantId: "t1" }, now: at(2 * HOUR) });
    assert.deepEqual(swept, { expired: [], skipped: [] });
  });

  it("expire_reports_what_it_could_not_resume", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const leases = createMemoryLeaseStore();
    const gate = approval({ timeoutMs: HOUR, onTimeout: { route: "later" } });
    await suspended(gate, checkpoints, "held");
    await suspended(approval({ timeoutMs: HOUR }, [], "unknown"), checkpoints, "lost");
    const fails = defineWorkflow({
      id: "fails",
      revision: "1",
      nodes: { a: functionNode({ execute: () => suspend({ reason: "r", timeoutMs: HOUR }) }) },
    });
    await suspended(fails, checkpoints, "f1");
    const old = approval({ timeoutMs: HOUR }, [], "old");
    await suspended(old, checkpoints, "o1");
    const changedOld = defineWorkflow({ ...approval({ timeoutMs: HOUR }, [], "old"), revision: "2" });
    await leases.tryAcquireLease({ namespace: "workflow-run", key: "approval/held", ownerId: "other", ttlMs: 60_000 });
    const swept = await expireHumanSteps({ checkpoints, leases, workflows: [gate, fails, changedOld], now: at(HOUR) });
    assert.deepEqual(
      [...swept.skipped].sort((a, b) => a.runId.localeCompare(b.runId)),
      [
        { workflowId: "approval", runId: "held", reason: "claimed" },
        { workflowId: "unknown", runId: "lost", reason: "no_definition" },
      ],
    );
    assert.deepEqual(
      [...swept.expired].sort((a, b) => a.runId.localeCompare(b.runId)),
      [
        {
          workflowId: "fails",
          runId: "f1",
          nodeId: "a",
          status: "failed",
          error: { message: 'Suspension "a" passed its deadline without an answer', code: "ERR_PRISM_WORKFLOW_SUSPEND_TIMEOUT" },
        },
        {
          workflowId: "old",
          runId: "o1",
          nodeId: "approve",
          status: "suspended",
          error: { message: "Workflow definition hash mismatch on resume", code: "ERR_PRISM_WORKFLOW_CHECKPOINT" },
        },
      ],
    );
  });

  it("a_run_answered_during_the_sweep_is_changed", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const gate = approval({ timeoutMs: HOUR, onTimeout: { route: "later" } });
    const { version } = await suspended(gate, checkpoints);
    const racing: WorkflowCheckpointAdapter = {
      ...checkpoints,
      async list(input) {
        const page = await checkpoints.list?.(input);
        assert.ok(page);
        await resumeWorkflow(gate, "r1", {
          checkpoints,
          now: at(0),
          resume: { decision: "approve", input: true, expectedVersion: version },
        });
        return page;
      },
    };
    const swept = await expireHumanSteps({ checkpoints: racing, workflows: [gate], now: at(HOUR) });
    assert.deepEqual(swept, { expired: [], skipped: [{ workflowId: "approval", runId: "r1", reason: "changed" }] });
  });

  it("a_sweep_reads_one_page_of_limit_runs", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const gate = approval({ timeoutMs: HOUR, onTimeout: { route: "later" } });
    for (const runId of ["a", "b", "c"]) await suspended(gate, checkpoints, runId);
    let lists = 0;
    const counted: WorkflowCheckpointAdapter = {
      ...checkpoints,
      list: async (input) => {
        lists += 1;
        const page = await checkpoints.list?.(input);
        assert.ok(page);
        return page;
      },
    };
    const swept = await expireHumanSteps({ checkpoints: counted, workflows: [gate], now: at(HOUR), limit: 2 });
    assert.equal(swept.expired.length, 2);
    assert.equal(typeof swept.nextCursor, "string");
    assert.equal(lists, 1);
  });

  it("a_store_without_list_is_refused", async () => {
    const { list: _list, ...checkpoints } = createMemoryWorkflowCheckpoints();
    await assert.rejects(listPendingHumanSteps({ checkpoints }), { code: "ERR_PRISM_WORKFLOW_CHECKPOINT" });
    await assert.rejects(expireHumanSteps({ workflows: [] }), { code: "ERR_PRISM_WORKFLOW_CHECKPOINT" });
  });
});
