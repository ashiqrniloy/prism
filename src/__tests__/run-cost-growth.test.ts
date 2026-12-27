/**
 * Plan 255 Task 11 (kernel-run P1, probe `kernel-run/p7.ts`): per-run kernel time must not grow with the branch.
 * Before the task a run at ~12,000 branch entries cost 13× a run at ~400 (whole-branch walks at every run start
 * and every request: the history repair, the capability check, three snapshot copies per append). An instant
 * provider, compaction off and limits off isolate the kernel's own work: one tool call and one answer per run.
 *
 * Wall-clock ratio: runs once in the serial "timing benchmarks" stage (`scripts/run-all-tests.mjs`), never in the
 * parallel root pool. Each window is compared by its median run, so one GC pause does not decide it.
 */

import { test } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, createMemorySessionStore, providerDone, providerTextDelta, toolCallContent } from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

const MAX_GROWTH = 3;
const LIMITS_OFF = {
  maxTurns: null,
  maxProviderAttempts: null,
  maxToolCalls: null,
  maxToolRounds: null,
  maxWallTimeMs: null,
  maxInputTokens: null,
  maxTotalTokens: null,
  maxOutputTokens: null,
};

async function probeSession() {
  let turn = 0;
  const agent = await createAgent({
    id: "run-cost",
    model: { provider: "mock", model: "demo" },
    slots: { store: createMemorySessionStore() },
    compaction: false,
    limits: LIMITS_OFF as never,
    packages: [
      providerPackage("p", [
        {
          id: "mock",
          async *generate() {
            turn += 1;
            if (turn % 2 === 1) {
              yield { type: "tool_call" as const, call: toolCallContent(`c${turn}`, "work", {}) };
              yield providerDone({ inputTokens: 10, outputTokens: 5 });
              return;
            }
            yield providerTextDelta("answer ".repeat(40));
            yield providerDone({ inputTokens: 10, outputTokens: 5 });
          },
        },
      ]),
    ],
    tools: {
      add: [
        {
          name: "work",
          effects: ["read"],
          parameters: { type: "object", properties: {} },
          execute: async (_args: unknown, context: { toolCallId: string }) => ({
            toolCallId: context.toolCallId,
            name: "work",
            value: "r".repeat(400),
          }),
        },
      ],
    },
  });
  return { agent, session: await agent.session() };
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
};

test("per_run_cost_growth_is_bounded", async () => {
  // JIT warm-up on a throwaway session, so the early window measures steady-state code, not compilation.
  const warm = await probeSession();
  for (let run = 0; run < 300; run += 1) await warm.session.run(`warm ${run}`);
  await warm.agent.dispose();

  const { agent, session } = await probeSession();
  const early: number[] = [];
  const late: number[] = [];
  // Four entries per run: runs 101–200 sit at ~400–800 entries, runs 1901–2000 at ~7,600–8,000.
  for (let run = 1; run <= 2000; run += 1) {
    const started = process.cpuUsage();
    const result = await session.run(`question ${run}`);
    const used = process.cpuUsage(started);
    const elapsed = (used.user + used.system) / 1000;
    assert.equal(result.status, "completed", `run ${run}`);
    if (run > 100 && run <= 200) early.push(elapsed);
    if (run > 1900) late.push(elapsed);
  }
  const ratio = median(late) / median(early);
  await agent.dispose();
  assert.ok(
    ratio <= MAX_GROWTH,
    `median ms per run ${median(early).toFixed(2)} at ~400 entries vs ${median(late).toFixed(2)} at ~8,000 (${ratio.toFixed(2)}×, max ${MAX_GROWTH}×)`,
  );
});
