/**
 * Plan 221 Task 5: Sleep's `triggers` job — a failure that follows the same call in at least two sessions becomes a
 * candidate `remind` trigger, with no model call; spent triggers are extinguished in batch; an extinguished or covered
 * pair is never acquired again; with triggers off the job does nothing; only Sleep writes origin `sleep`.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createMemoryVectorStore, type Memory } from "@arnilo/prism-memory-system/core";
import { createLongTermMemory } from "../../ltm/create.js";
import { parseRenderedSteps } from "../../ltm/exchanges.js";
import { EVIDENCE_RELATION } from "../../ltm/lessons.js";
import { createFabricLifecycle, exportedRecords } from "../../ltm/lifecycle/index.js";
import { createMemory } from "../../ltm/memory.js";
import { TriggerOriginError, triggerMatches } from "../../ltm/triggers.js";
import { parseMemoryNoteMetadata } from "../../ltm/types.js";
import { sleepTriggerId } from "../triggers.js";

const SIGNATURE = "abcdef012345";

function setup(options: { readonly triggers?: boolean; readonly extinctAfter?: number } = {}) {
  const store = createMemoryVectorStore();
  const project: Memory = createMemory({ tenantId: "t", resourceId: "projects/demo", threadId: "default", vectorStore: store });
  let changed = 0;
  const fabric = createLongTermMemory({
    memory: project,
    vectorStore: store,
    consolidate: false,
    clock: () => 0,
    sleep: {
      // No model: the job must never ask one.
      client: () => {
        throw new Error("unexpected model client");
      },
      triggers: {
        enabled: () => (options.triggers === false ? false : { extinctAfter: options.extinctAfter ?? 5 }),
        onChanged: () => {
          changed += 1;
        },
      },
    },
  });
  return { fabric, project, changed: () => changed };
}

let entry = 0;
/** One archived exchange of `session` whose step trace holds `steps` (rendered as the archive renders them). */
async function exchange(
  fabric: ReturnType<typeof createLongTermMemory>,
  session: string,
  steps: readonly { readonly tool: string; readonly argument: string; readonly error?: string; readonly signature?: string }[],
) {
  const lines = steps.map((step) => {
    entry += 1;
    const outcome = step.signature === undefined ? "ok" : "error";
    return `- ${step.tool} \`${step.argument}\` → ${outcome}${step.error === undefined ? "" : `: ${step.error}`} (entry e${entry}${step.signature === undefined ? "" : `, failure ${step.signature}`})`;
  });
  const signatures = [...new Set(steps.flatMap((step) => (step.signature === undefined ? [] : [step.signature])))];
  const note = await fabric.remember(
    {
      kind: "exchange",
      content: `user: run the tests\n\nassistant: The tests failed.\n\n## Steps\n${lines.join("\n")}`,
      session,
      tags: signatures.map((signature) => `failure:${signature}`),
    },
    { sessionId: session, generatedBy: "host" },
  );
  await new Promise((resolve) => setTimeout(resolve, 3));
  return note;
}

const FAILED = { tool: "bash", argument: "npm test", error: "Error: Cannot find module 'vitest'", signature: SIGNATURE };

async function triggers(memory: Memory) {
  const notes = [];
  for await (const record of exportedRecords(memory)) {
    const metadata = parseMemoryNoteMetadata(record.metadata);
    if (metadata?.kind === "trigger") notes.push({ record, metadata });
  }
  return notes;
}

describe("Sleep triggers job (plan 221 Task 5)", () => {
  it("recurring_failure_after_cue_yields_remind_trigger_without_call", async () => {
    const { fabric, project, changed } = setup();
    const first = await exchange(fabric, "s1", [{ tool: "read", argument: "package.json" }, FAILED]);
    const second = await exchange(fabric, "s2", [FAILED]);

    const report = await fabric.sleep({ jobs: ["triggers"] });
    assert.equal(report.calls, 0);
    assert.equal(report.jobs.triggers?.written, 1);
    assert.deepEqual(report.jobs.triggers?.detail, { acquired: 1, refused: 0, extinguished: 0 });
    assert.equal(changed(), 1);

    const [written, ...extra] = await triggers(project);
    assert.equal(extra.length, 0);
    assert.ok(written);
    assert.equal(written.record.id, sleepTriggerId("projects/demo", "bash", "npm test", SIGNATURE));
    assert.equal(written.record.metadata?.status, "candidate");
    assert.equal(written.metadata.generated?.by, "sleep");
    const trigger = written.metadata.trigger;
    assert.ok(trigger);
    assert.equal(trigger.origin, "sleep");
    assert.equal(trigger.response, "remind");
    assert.equal(trigger.guards, SIGNATURE);
    assert.deepEqual(trigger.cue, { on: "tool.call", match: { tool: "bash", args: "npm test" } });
    // The shared matcher fires it on the same call, and not on another.
    assert.ok(triggerMatches(trigger, { on: "tool.call", tool: "bash", args: { command: "npm test" } }));
    assert.ok(!triggerMatches(trigger, { on: "tool.call", tool: "bash", args: { command: "npm run build" } }));
    assert.match(written.record.text, /`npm test` \(bash\) failed in 2 earlier sessions with: Error: Cannot find module/);
    assert.deepEqual(
      (written.metadata.links ?? [])
        .filter((link) => link.relation === EVIDENCE_RELATION)
        .map((link) => link.id)
        .sort(),
      [first.id, second.id].sort(),
    );

    // The next sleep reads its own write and writes nothing.
    const again = await fabric.sleep({ jobs: ["triggers"] });
    assert.equal(again.jobs.triggers?.written ?? 0, 0);
    assert.equal((await triggers(project)).length, 1);
  });

  it("one_session_or_inexact_calls_yield_nothing", async () => {
    const { fabric, project } = setup();
    await exchange(fabric, "s1", [FAILED]);
    await exchange(fabric, "s1", [FAILED]);
    // A clipped summary or a wildcard cannot be matched literally.
    await exchange(fabric, "s2", [{ ...FAILED, argument: "npm test -- --grep 'a long name'…" }]);
    await exchange(fabric, "s3", [{ ...FAILED, argument: "npm test -- --grep 'a long name'…" }]);
    await exchange(fabric, "s2", [{ ...FAILED, argument: "rm build/*.js" }]);
    await exchange(fabric, "s3", [{ ...FAILED, argument: "rm build/*.js" }]);
    const report = await fabric.sleep({ jobs: ["triggers"] });
    assert.equal(report.jobs.triggers?.written ?? 0, 0);
    assert.equal((await triggers(project)).length, 0);
  });

  it("batch_extinction_and_no_reacquisition", async () => {
    const { fabric, project } = setup({ extinctAfter: 3 });
    // A user's trigger on the same call, with a miss streak the in-session limit (5) never reached.
    const user = await fabric.remember(
      {
        kind: "trigger",
        content: "Run npm test only after npm install",
        trigger: { cue: { on: "tool.call", match: { tool: "bash", args: "npm test*" } }, response: "remind", origin: "user" },
      },
      { generatedBy: "host" },
    );
    const lifecycle = createFabricLifecycle(project);
    for (let miss = 0; miss < 3; miss += 1) await lifecycle.recordTriggerOutcome(user.id, false, { extinctAfter: 5 });
    await exchange(fabric, "s1", [FAILED]);
    await exchange(fabric, "s2", [FAILED]);

    const report = await fabric.sleep({ jobs: ["triggers"] });
    assert.equal(report.jobs.triggers?.detail?.extinguished, 1);
    // The pair is covered by the (now extinguished) trigger: Sleep does not acquire it or revive what misses spent.
    assert.equal(report.jobs.triggers?.detail?.acquired, 0);
    const [only, ...extra] = await triggers(project);
    assert.equal(extra.length, 0);
    assert.equal(only?.record.id, user.id);
    assert.equal(only?.record.metadata?.status, "archived");
    assert.ok(only?.metadata.trigger?.extinctAt !== undefined);
  });

  it("more_pairs_than_one_sleep_acquires_wait_for_the_next", async () => {
    const { fabric, project } = setup();
    for (let index = 0; index < 18; index += 1) {
      const step = {
        tool: "bash",
        argument: `npm run task-${index}`,
        error: "Error: failed",
        signature: index.toString(16).padStart(12, "0"),
      };
      await exchange(fabric, "s1", [step]);
      await exchange(fabric, "s2", [step]);
    }
    const first = await fabric.sleep({ jobs: ["triggers"] });
    assert.equal(first.jobs.triggers?.written, 16);
    const second = await fabric.sleep({ jobs: ["triggers"] });
    assert.equal(second.jobs.triggers?.written, 2);
    assert.equal((await triggers(project)).length, 18);
    assert.equal((await fabric.sleep({ jobs: ["triggers"] })).jobs.triggers?.written ?? 0, 0);
  });

  it("triggers_off_does_nothing", async () => {
    const { fabric, project } = setup({ triggers: false });
    await exchange(fabric, "s1", [FAILED]);
    await exchange(fabric, "s2", [FAILED]);
    const report = await fabric.sleep({ jobs: ["triggers"] });
    assert.equal(report.jobs.triggers?.written ?? 0, 0);
    assert.equal((await triggers(project)).length, 0);
  });

  it("only_sleep_writes_origin_sleep", async () => {
    const { fabric } = setup();
    await assert.rejects(
      fabric.remember(
        {
          kind: "trigger",
          content: "Check before running npm test",
          trigger: { cue: { on: "tool.call", match: { tool: "bash", args: "npm test" } }, response: "remind", origin: "sleep" },
        },
        { generatedBy: "host" },
      ),
      TriggerOriginError,
    );
  });

  it("parses_the_rendered_step_trace", () => {
    const text =
      "user: hi\n\nassistant: ok\n\n## Steps\n- read `a.ts` → ok (entry e1)\n- bash `npm test` → error: Error: boom (x) (entry e2, failure abcdef012345)\n- bash → error (entry e3)\n- … 2 more step(s)";
    assert.deepEqual(parseRenderedSteps(text), [
      { tool: "read", argument: "a.ts", outcome: "ok" },
      { tool: "bash", argument: "npm test", outcome: "error", error: "Error: boom (x)", signature: SIGNATURE },
      { tool: "bash", outcome: "error" },
    ]);
    assert.deepEqual(parseRenderedSteps("user: no steps"), []);
  });
});
