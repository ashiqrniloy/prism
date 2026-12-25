import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSecretRedactor, type JsonObject } from "@arnilo/prism";
import {
  conditionalNode,
  createMemoryWorkflowCheckpoints,
  type DefineWorkflowInput,
  defineWorkflow,
  fanOut,
  functionNode,
  gateNode,
  resumeWorkflow,
  routeNode,
  runWorkflow,
  suspend,
  type WorkflowCheckpointAdapter,
  type WorkflowDefinition,
  WorkflowDefinitionError,
  type WorkflowMigration,
  workflowNode,
} from "../index.js";

const MIGRATION = "ERR_PRISM_WORKFLOW_MIGRATION";
const HASH_MISMATCH = /Workflow definition hash mismatch on resume/;

const ask = () => functionNode({ execute: (ctx) => (ctx.resume ? { answer: ctx.resume.input } : suspend({ reason: "review" })) });

/** `build` -> `review` (suspends) -> `ship`, with the build node's id and the revision free. */
function release(revision: string, build: string, ran: string[], extra: Partial<DefineWorkflowInput> = {}) {
  return defineWorkflow({
    id: "release",
    revision,
    state: { initial: { count: 1 } },
    nodes: {
      [build]: functionNode({
        execute: () => {
          ran.push(build);
          return "artifact";
        },
      }),
      review: ask(),
      ship: functionNode({
        execute: (ctx) => {
          ran.push("ship");
          return { from: ctx.upstream, state: ctx.state };
        },
      }),
    },
    edges: [
      [build, "review"],
      ["review", "ship"],
    ],
    ...extra,
  });
}

async function suspendedRun(checkpoints: WorkflowCheckpointAdapter, workflow = release("1", "build", [])) {
  const result = await runWorkflow(workflow, { in: 1 }, { checkpoints, runId: "r1" });
  assert.equal(result.status, "suspended");
  return result;
}

const approve = (expectedVersion: number) => ({ decision: "approve" as const, input: "yes", expectedVersion });

async function saved(checkpoints: WorkflowCheckpointAdapter, workflowId = "release") {
  const record = await checkpoints.load({ workflowId, runId: "r1" });
  assert.ok(record);
  return structuredClone(record);
}

/** The resume fails with the migration code and the stored record does not change. */
async function assertRefused(migrate: WorkflowMigration, message: RegExp, extra: Partial<DefineWorkflowInput> = {}) {
  const checkpoints = createMemoryWorkflowCheckpoints();
  const { version } = await suspendedRun(checkpoints);
  const before = await saved(checkpoints);
  const ran: string[] = [];
  const next = release("2", "compile", ran, { migrations: { "1": migrate }, ...extra });
  await assert.rejects(
    resumeWorkflow(next, "r1", { checkpoints, resume: approve(version) }),
    (error: { code?: string; message: string }) => {
      assert.equal(error.code, MIGRATION);
      assert.match(error.message, message);
      return true;
    },
  );
  assert.deepEqual(await saved(checkpoints), before);
  assert.deepEqual(ran, []);
}

describe("workflow migrations", () => {
  it("resume_on_new_revision_with_migration_continues", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspendedRun(checkpoints);
    assert.equal((await saved(checkpoints)).value.revision, "1");
    const ran: string[] = [];
    const next = release("2", "compile", ran, {
      migrations: { "1": (r) => ({ ...r, nodeMap: { build: "compile" }, state: { ...r.state, migrated: true } }) },
    });
    const result = await resumeWorkflow(next, "r1", { checkpoints, resume: approve(version) });
    assert.equal(result.status, "succeeded");
    assert.deepEqual(ran, ["ship"]);
    assert.equal(result.outputs.compile, "artifact");
    assert.equal(Object.hasOwn(result.outputs, "build"), false);
    assert.deepEqual(result.state, { count: 1, migrated: true });
    const record = await saved(checkpoints);
    assert.equal(record.value.revision, "2");
    assert.equal(record.value.stateVersion, 1);
    assert.deepEqual(record.value.stateHistory, { "0": { count: 1 }, "1": { count: 1, migrated: true } });
    assert.deepEqual(record.value.completedNodeIds, ["compile", "review", "ship"]);
  });

  it("the_revision_survives_an_adapter_redactor", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints({ redactor: createSecretRedactor(["s3cr3t-value"]) });
    await suspendedRun(checkpoints);
    assert.equal((await saved(checkpoints)).value.revision, "1");
  });

  it("resume_without_migration_still_refuses", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspendedRun(checkpoints);
    const resume = approve(version);
    await assert.rejects(resumeWorkflow(release("2", "build", []), "r1", { checkpoints, resume }), HASH_MISMATCH);
    // A migration from another revision, and a change that kept its revision, do not open the run either.
    const other = release("3", "build", [], { migrations: { "2": () => ({}) } });
    await assert.rejects(resumeWorkflow(other, "r1", { checkpoints, resume }), HASH_MISMATCH);
    const same = release("1", "compile", [], { migrations: { "0": () => ({}) } });
    await assert.rejects(resumeWorkflow(same, "r1", { checkpoints, resume }), HASH_MISMATCH);
  });

  it("a_record_without_a_revision_is_not_migrated", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspendedRun(checkpoints);
    const { value } = await saved(checkpoints);
    const { revision: _revision, ...old } = value;
    await checkpoints.save({ workflowId: "release", runId: "r1", version: version + 1, expectedVersion: version, value: old });
    const next = release("2", "build", [], { migrations: { "1": () => ({}) } });
    await assert.rejects(resumeWorkflow(next, "r1", { checkpoints, resume: approve(version + 1) }), HASH_MISMATCH);
  });

  it("migration_chain_applies_in_order", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspendedRun(checkpoints);
    const seen: string[] = [];
    const step =
      (to: string | undefined, nodeMap: Record<string, string>): WorkflowMigration =>
      (r) => {
        seen.push(r.revision);
        const trail = [...((r.state.trail as string[] | undefined) ?? []), r.revision];
        return { ...(to === undefined ? {} : { to }), nodeMap, state: { ...r.state, trail } as JsonObject };
      };
    const next = release("3", "bundle", [], {
      migrations: { "1": step("2", { build: "compile" }), "2": step(undefined, { compile: "bundle" }) },
    });
    const result = await resumeWorkflow(next, "r1", { checkpoints, resume: approve(version) });
    assert.equal(result.status, "succeeded");
    assert.deepEqual(seen, ["1", "2"]);
    assert.equal(result.outputs.bundle, "artifact");
    assert.deepEqual(result.state, { count: 1, trail: ["1", "2"] });
  });

  it("a_broken_chain_is_refused", async () => {
    await assertRefused(() => ({ to: "7" }), /no migration from revision "7"/);
    await assertRefused(() => ({ to: "1" }), /revision "1" twice/);
  });

  it("throwing_migration_leaves_checkpoint_unchanged", async () => {
    await assertRefused(() => {
      throw new Error("boom");
    }, /boom/);
  });

  it("a_migration_error_is_redacted", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspendedRun(checkpoints);
    const next = release("2", "build", [], {
      migrations: {
        "1": () => {
          throw new Error("token s3cr3t-value");
        },
      },
    });
    await assert.rejects(
      resumeWorkflow(next, "r1", { checkpoints, resume: approve(version), redactor: createSecretRedactor(["s3cr3t-value"]) }),
      (error: { code?: string; message: string }) => error.code === MIGRATION && !error.message.includes("s3cr3t-value"),
    );
  });

  it("async_migration_is_refused", async () => {
    await assertRefused((async () => ({})) as never, /plain object/);
    await assertRefused((async () => Promise.reject(new Error("late"))) as never, /plain object/);
  });

  it("an_invalid_migrated_record_is_refused", async () => {
    // `build` keeps its id, which revision 2 does not have.
    await assertRefused(() => ({}), /node "build" does not exist/);
    await assertRefused(() => ({ nodeMap: { build: "missing" } }), /node "missing" does not exist/);
    await assertRefused(() => ({ nodeMap: { build: "review" } }), /two nodes map to "review"/);
    await assertRefused(() => ({ nodeMap: { build: "compile", review: null } }), /node "review" is suspended/);
    await assertRefused(() => ({ nodeMap: { build: "compile" }, state: [] as never }), /state/);
    await assertRefused(() => ({ nodeMap: { build: "compile" }, state: { big: "x".repeat(200) } }), /max bytes/, {
      limits: { maxStateBytes: 100 },
    });
  });

  it("a_dag_run_is_not_migrated_to_supersteps", async () => {
    await assertRefused(() => ({ nodeMap: { build: "compile" } }), /superstep/, { limits: { maxSupersteps: 5 } });
  });

  it("a_migrated_state_is_validated", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspendedRun(checkpoints);
    const before = await saved(checkpoints);
    const next = release("2", "build", [], { migrations: { "1": () => ({ state: { count: "no" } }) } });
    await assert.rejects(
      resumeWorkflow(next, "r1", {
        checkpoints,
        resume: approve(version),
        validateState: ({ value }) => {
          if (typeof value.count !== "number") throw new Error("count must be a number");
        },
      }),
      { code: MIGRATION },
    );
    assert.deepEqual(await saved(checkpoints), before);
  });

  it("mutating_migration_does_not_change_the_store", async () => {
    await assertRefused((r) => {
      (r.nodes as Record<string, unknown>).build = undefined;
      (r.state as { count: number }).count = 99;
      throw new Error("after a mutation");
    }, /after a mutation/);
  });

  it("stale_expected_version_with_migration_leaves_checkpoint", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspendedRun(checkpoints);
    const before = await saved(checkpoints);
    const next = release("2", "compile", [], { migrations: { "1": () => ({ nodeMap: { build: "compile" } }) } });
    await assert.rejects(resumeWorkflow(next, "r1", { checkpoints, resume: approve(version - 1) }), /Stale resume version/);
    assert.deepEqual(await saved(checkpoints), before);
    assert.equal((await resumeWorkflow(next, "r1", { checkpoints, resume: approve(version) })).status, "succeeded");
  });

  it("dropped_and_added_nodes_continue", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspendedRun(checkpoints);
    const ran: string[] = [];
    const next = defineWorkflow({
      id: "release",
      revision: "2",
      nodes: {
        review: ask(),
        notify: functionNode({ execute: (ctx) => ran.push(`notify:${Object.keys(ctx.upstream).join()}`) }),
      },
      edges: [["review", "notify"]],
      migrations: { "1": () => ({ nodeMap: { build: null, ship: null } }) },
    });
    const result = await resumeWorkflow(next, "r1", { checkpoints, resume: approve(version) });
    assert.equal(result.status, "succeeded");
    assert.deepEqual(ran, ["notify:review"]);
    assert.deepEqual(Object.keys(result.outputs).sort(), ["notify", "review"]);
  });

  it("a_superstep_run_keeps_its_selected_branch_under_new_ids", async () => {
    const make = (revision: string, ids: { a: string; b: string }, ran: string[], extra: Partial<DefineWorkflowInput> = {}) =>
      defineWorkflow({
        id: "release",
        revision,
        nodes: {
          pick: routeNode({ select: () => [ids.a] }),
          [ids.a]: ask(),
          [ids.b]: functionNode({ execute: () => ran.push("b") }),
          end: functionNode({ execute: () => ran.push("end") }),
        },
        edges: [
          ["pick", ids.a],
          ["pick", ids.b],
          [ids.a, "end"],
        ],
        ...extra,
      });
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspendedRun(checkpoints, make("1", { a: "a", b: "b" }, []));
    const ran: string[] = [];
    const next = make("2", { a: "ask", b: "other" }, ran, { migrations: { "1": () => ({ nodeMap: { a: "ask", b: "other" } }) } });
    const result = await resumeWorkflow(next, "r1", { checkpoints, resume: { nodeId: "ask", ...approve(version) } });
    assert.equal(result.status, "succeeded");
    assert.deepEqual(ran, ["end"]);
  });

  it("renaming_a_suspended_nested_node_is_refused", async () => {
    const child = (revision: string, extra: Partial<DefineWorkflowInput> = {}) =>
      defineWorkflow({ id: "child", revision, nodes: { approve: ask() }, ...extra });
    const parent = (revision: string, id: string, childDef = child("1"), migrate?: WorkflowMigration) =>
      defineWorkflow({
        id: "release",
        revision,
        nodes: { [id]: workflowNode({ workflow: childDef }) },
        ...(migrate ? { migrations: { "1": migrate } } : {}),
      });
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspendedRun(checkpoints, parent("1", "sub"));
    const resume = { nodeId: "sub/approve", ...approve(version) };
    const renamed = parent("2", "nested", child("1"), () => ({ nodeMap: { sub: "nested" } }));
    await assert.rejects(resumeWorkflow(renamed, "r1", { checkpoints, resume }), (error: { code?: string; message: string }) => {
      assert.equal(error.code, MIGRATION);
      assert.match(error.message, /"sub".*child run/);
      return true;
    });
    // Under its own id the node continues, and the child migrates through its own definition.
    const nextChild = child("2", { migrations: { "1": () => ({}) } });
    const next = parent("2", "sub", nextChild, () => ({}));
    const result = await resumeWorkflow(next, "r1", { checkpoints, resume });
    assert.equal(result.status, "succeeded");
    assert.deepEqual(result.outputs.sub, { approve: { answer: "yes" } });
  });

  it("renaming_a_finished_fan_out_continues", async () => {
    const make = (revision: string, id: string, ran: number[], migrate?: WorkflowMigration) =>
      defineWorkflow({
        id: "release",
        revision,
        nodes: {
          [id]: fanOut({ items: () => [1, 2], route: (item) => functionNode({ execute: () => ran.push(item as number) }) }),
          review: ask(),
        },
        edges: [[id, "review"]],
        ...(migrate ? { migrations: { "1": migrate } } : {}),
      });
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspendedRun(checkpoints, make("1", "each", []));
    const ran: number[] = [];
    const next = make("2", "all", ran, () => ({ nodeMap: { each: "all" } }));
    assert.equal((await resumeWorkflow(next, "r1", { checkpoints, resume: approve(version) })).status, "succeeded");
    assert.deepEqual(ran, []);
  });

  describe("placing a run in the new graph", () => {
    const step = (id: string, ran: string[]) =>
      functionNode({
        execute: () => {
          ran.push(id);
          return id;
        },
      });
    type Edges = readonly (readonly [string, string])[];
    /** Steps named by the edges, except the nodes given; revision 2 migrates revision 1 with `nodeMap`. */
    const graph = (
      revision: string,
      ran: string[],
      nodes: DefineWorkflowInput["nodes"],
      edges: Edges,
      extra: Partial<DefineWorkflowInput> = {},
    ) => {
      const steps = Object.fromEntries(edges.flat().map((id) => [id, step(id, ran)]));
      return defineWorkflow({ id: "release", revision, nodes: { ...steps, ...nodes }, edges, ...extra });
    };
    const migrateWith = (nodeMap: Record<string, string | null> = {}) => ({ migrations: { "1": () => ({ nodeMap }) } });
    const supersteps = { limits: { maxSupersteps: 20 } };

    it("a_new_node_on_an_unselected_branch_is_skipped", async () => {
      const cases: { then: string[]; edge: readonly [string, string] }[] = [
        { then: ["deploy"], edge: ["deploy", "announce"] },
        { then: ["deploy", "announce"], edge: ["check", "announce"] },
      ];
      for (const { then, edge } of cases) {
        const ran: string[] = [];
        const nodes = (targets: string[]) => ({ check: conditionalNode({ when: () => false, then: targets, else: ["ask"] }), ask: ask() });
        const edges: Edges = [
          ["check", "deploy"],
          ["check", "ask"],
        ];
        const checkpoints = createMemoryWorkflowCheckpoints();
        const { version } = await suspendedRun(checkpoints, graph("1", ran, nodes(["deploy"]), edges));
        const next = graph("2", ran, nodes(then), [...edges, edge, ["announce", "tell"]], migrateWith());
        const result = await resumeWorkflow(next, "r1", { checkpoints, resume: approve(version) });
        assert.equal(result.status, "succeeded");
        assert.deepEqual(ran, []);
        assert.equal((await saved(checkpoints)).value.nodes.tell?.status, "skipped");
      }
    });

    it("a_new_node_on_the_selected_branch_runs", async () => {
      const ran: string[] = [];
      const nodes = (targets: string[]) => ({ check: conditionalNode({ when: () => false, then: ["deploy"], else: targets }), ask: ask() });
      const edges: Edges = [
        ["check", "deploy"],
        ["check", "ask"],
      ];
      const checkpoints = createMemoryWorkflowCheckpoints();
      const { version } = await suspendedRun(checkpoints, graph("1", ran, nodes(["ask"]), edges));
      // `end` also follows the skipped `deploy`, but one of its predecessors ran.
      const added: Edges = [
        ["check", "announce"],
        ["deploy", "end"],
        ["announce", "end"],
      ];
      const next = graph("2", ran, nodes(["ask", "announce"]), [...edges, ...added], migrateWith());
      assert.equal((await resumeWorkflow(next, "r1", { checkpoints, resume: approve(version) })).status, "succeeded");
      assert.deepEqual(ran, ["announce", "end"]);
    });

    it("dropping_a_finished_superstep_node_keeps_what_it_activated", async () => {
      const ran: string[] = [];
      const checkpoints = createMemoryWorkflowCheckpoints();
      const first: Edges = [
        ["start", "ask"],
        ["start", "work"],
        ["work", "next"],
        ["next", "end"],
      ];
      const { version } = await suspendedRun(checkpoints, graph("1", ran, { ask: ask() }, first, supersteps));
      assert.deepEqual(Object.keys((await saved(checkpoints)).value.execution?.pending ?? {}), ["next"]);
      ran.length = 0;
      const next = graph(
        "2",
        ran,
        { ask: ask() },
        [
          ["start", "ask"],
          ["start", "next"],
          ["next", "end"],
        ],
        { ...supersteps, ...migrateWith({ work: null }) },
      );
      assert.equal((await resumeWorkflow(next, "r1", { checkpoints, resume: approve(version) })).status, "succeeded");
      assert.deepEqual(ran, ["next", "end"]);
    });

    it("a_waiting_join_runs_when_its_new_predecessor_is_done_or_runs", async () => {
      const first: Edges = [
        ["start", "ask"],
        ["ask", "ship"],
      ];
      const revisions: { added: Edges; expected: string[] }[] = [
        { added: [["start", "ship"]], expected: ["ship"] },
        {
          added: [
            ["start", "lint"],
            ["lint", "ship"],
          ],
          expected: ["lint", "ship"],
        },
        { added: [["root", "ship"]], expected: ["root", "ship"] },
      ];
      for (const { added, expected } of revisions) {
        const ran: string[] = [];
        const checkpoints = createMemoryWorkflowCheckpoints();
        const { version } = await suspendedRun(checkpoints, graph("1", ran, { ask: ask() }, first, supersteps));
        ran.length = 0;
        const next = graph("2", ran, { ask: ask() }, [...first, ...added], { ...supersteps, ...migrateWith() });
        assert.equal((await resumeWorkflow(next, "r1", { checkpoints, resume: approve(version) })).status, "succeeded");
        assert.deepEqual(ran, expected);
      }
    });

    it("a_new_superstep_node_before_a_finished_one_does_not_run_it_again", async () => {
      const ran: string[] = [];
      const first: Edges = [
        ["build", "ship"],
        ["build", "ask"],
      ];
      const checkpoints = createMemoryWorkflowCheckpoints();
      const { version } = await suspendedRun(checkpoints, graph("1", ran, { ask: ask() }, first, supersteps));
      ran.length = 0;
      const between: Edges = [
        ["build", "lint"],
        ["lint", "ship"],
        ["build", "ask"],
      ];
      const next = graph("2", ran, { ask: ask() }, between, { ...supersteps, ...migrateWith() });
      assert.equal((await resumeWorkflow(next, "r1", { checkpoints, resume: approve(version) })).status, "succeeded");
      assert.deepEqual(ran, []);
    });

    it("a_new_superstep_node_needed_by_finished_and_waiting_nodes_is_refused", async () => {
      const first: Edges = [
        ["build", "ship"],
        ["build", "ask"],
        ["ask", "end"],
      ];
      const checkpoints = createMemoryWorkflowCheckpoints();
      const { version } = await suspendedRun(checkpoints, graph("1", [], { ask: ask() }, first, supersteps));
      const added: Edges = [
        ["build", "lint"],
        ["lint", "ship"],
        ["lint", "end"],
      ];
      const next = graph("2", [], { ask: ask() }, [...first, ...added], { ...supersteps, ...migrateWith() });
      await assert.rejects(resumeWorkflow(next, "r1", { checkpoints, resume: approve(version) }), {
        code: MIGRATION,
        message: /new node "lint" leads to "ship".*"end"/,
      });
    });

    it("a_route_does_not_select_a_new_node_under_a_reused_id", async () => {
      const ran: string[] = [];
      const make = (revision: string, picked: string, extra: Partial<DefineWorkflowInput> = {}) =>
        graph(
          revision,
          ran,
          { pick: routeNode({ select: () => [picked] }), [picked]: ask() },
          [
            ["pick", "a"],
            ["pick", "b"],
          ],
          extra,
        );
      const checkpoints = createMemoryWorkflowCheckpoints();
      const { version } = await suspendedRun(checkpoints, make("1", "a"));
      const next = make("2", "b", migrateWith({ a: "b", b: "a" }));
      const result = await resumeWorkflow(next, "r1", { checkpoints, resume: { nodeId: "a", ...approve(version) } });
      assert.equal(result.status, "succeeded");
      assert.deepEqual(result.outputs.b, { answer: "yes" });
      assert.deepEqual(ran, []);
    });

    it("dropping_a_node_that_a_loop_waits_for_is_refused", async () => {
      // `plan` ran, the gate sent the run back, and the second activation of `plan` waits beside `ask`.
      const make = (revision: string, gate: string, extra: Partial<DefineWorkflowInput> = {}) =>
        graph(
          revision,
          [],
          {
            plan: functionNode({ activation: "any", execute: () => 1 }),
            [gate]: gateNode({ check: () => ({ pass: false, reason: "again" }), onFail: "plan" }),
            ask: ask(),
          },
          [
            ["start", "plan"],
            ["start", "wait"],
            ["wait", "ask"],
            ["plan", gate],
            [gate, "plan"],
          ],
          { ...supersteps, ...extra },
        );
      const checkpoints = createMemoryWorkflowCheckpoints();
      const { version } = await suspendedRun(checkpoints, make("1", "gate"));
      assert.deepEqual(Object.keys((await saved(checkpoints)).value.execution?.pending ?? {}), ["plan"]);
      const next = make("2", "check", migrateWith({ gate: null }));
      await assert.rejects(resumeWorkflow(next, "r1", { checkpoints, resume: approve(version) }), {
        code: MIGRATION,
        message: /node "gate" cannot be dropped: node "plan" waits to run again/,
      });
    });
  });

  it("a_failed_run_can_drop_a_later_node", async () => {
    const make = (revision: string, later: string[], ran: string[], extra: Partial<DefineWorkflowInput> = {}) =>
      defineWorkflow({
        id: "release",
        revision,
        nodes: {
          build: functionNode({
            execute: () => {
              if (revision === "1") throw new Error("broken build");
              return 1;
            },
          }),
          ...Object.fromEntries(later.map((id) => [id, functionNode({ execute: () => ran.push(id) })])),
        },
        edges: ["build", ...later.slice(0, -1)].map((id, index) => [id, later[index] ?? ""] as const),
        ...extra,
      });
    for (const limits of [undefined, { maxSupersteps: 9 }]) {
      const checkpoints = createMemoryWorkflowCheckpoints();
      await assert.rejects(runWorkflow(make("1", ["lint", "ship"], [], { limits }), null, { checkpoints, runId: "r1" }), /broken build/);
      const ran: string[] = [];
      const dropping = (id: string): Partial<DefineWorkflowInput> => ({ limits, migrations: { "1": () => ({ nodeMap: { [id]: null } }) } });
      // The failed node itself has run.
      const without = make("2", ["lint", "ship"], ran, dropping("build"));
      await assert.rejects(resumeWorkflow(without, "r1", { checkpoints }), /node "build" is failed and cannot be dropped/);
      const result = await resumeWorkflow(make("2", ["ship"], ran, dropping("lint")), "r1", { checkpoints });
      assert.equal(result.status, "succeeded");
      assert.deepEqual(ran, ["ship"]);
    }
  });

  it("a_renamed_suspended_step_is_answered_under_its_stored_id", async () => {
    const child = (revision: string, id: string, extra: Partial<DefineWorkflowInput> = {}) =>
      defineWorkflow({ id: "child", revision, nodes: { [id]: ask() }, ...extra });
    const nested = { migrations: { "1": () => ({ nodeMap: { approve: "review" } }) } };
    const parent = (revision: string, childDef = child("1", "approve"), extra: Partial<DefineWorkflowInput> = {}) =>
      defineWorkflow({ id: "release", revision, nodes: { sub: workflowNode({ workflow: childDef }) }, ...extra });

    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspendedRun(checkpoints, child("1", "approve"));
    const flat = await resumeWorkflow(child("2", "review", nested), "r1", {
      checkpoints,
      resume: { nodeId: "approve", ...approve(version) },
    });
    assert.deepEqual(flat.outputs, { review: { answer: "yes" } });

    const next = parent("2", child("2", "review", nested), { migrations: { "1": () => ({}) } });
    for (const decision of ["approve", "deny"] as const) {
      const store = createMemoryWorkflowCheckpoints();
      const run = await suspendedRun(store, parent("1"));
      const resume = { nodeId: "sub/approve", ...approve(run.version), decision };
      const result = await resumeWorkflow(next, "r1", { checkpoints: store, resume });
      if (decision === "approve") assert.deepEqual(result.outputs.sub, { review: { answer: "yes" } });
      else assert.equal(result.status, "denied");
      const [childRun] = (await store.list?.({ workflowId: "child" }))?.items ?? [];
      assert.equal(childRun?.value.nodes.review?.status, decision === "approve" ? "succeeded" : "denied");
    }
  });

  it("a_nested_run_that_cannot_migrate_stays_answerable", async () => {
    const child = (revision: string, extra: Partial<DefineWorkflowInput> = {}) =>
      defineWorkflow({ id: "child", revision, nodes: { approve: ask() }, ...extra });
    const parent = (childDef: WorkflowDefinition, revision = "2") =>
      defineWorkflow({
        id: "release",
        revision,
        nodes: { sub: workflowNode({ workflow: childDef }) },
        ...(revision === "2" ? { migrations: { "1": () => ({}) } } : {}),
      });
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await suspendedRun(checkpoints, parent(child("1"), "1"));
    await assert.rejects(
      resumeWorkflow(parent(child("2")), "r1", { checkpoints, resume: { nodeId: "sub/approve", ...approve(version) } }),
      HASH_MISMATCH,
    );
    // The parent's failed run asks again once the child has its migration.
    const fixed = defineWorkflow({
      ...parent(child("2", { migrations: { "1": () => ({}) } })),
      revision: "3",
      migrations: { "2": () => ({}) },
    });
    const again = await resumeWorkflow(fixed, "r1", { checkpoints });
    assert.equal(again.status, "suspended");
    const result = await resumeWorkflow(fixed, "r1", { checkpoints, resume: { nodeId: "sub/approve", ...approve(again.version) } });
    assert.equal(result.status, "succeeded");
  });

  it("invalid_migrations_are_definition_errors", () => {
    const nodes = { a: functionNode({ execute: () => 1 }) };
    const define = (migrations: unknown) => () => defineWorkflow({ id: "w", revision: "2", nodes, migrations: migrations as never });
    assert.throws(define({ "2": () => ({}) }), WorkflowDefinitionError);
    assert.throws(define({ " ": () => ({}) }), WorkflowDefinitionError);
    assert.throws(define({ "1": "x" }), WorkflowDefinitionError);
    assert.equal(Object.isFrozen(define({ "1": () => ({}) })().migrations), true);
  });
});
