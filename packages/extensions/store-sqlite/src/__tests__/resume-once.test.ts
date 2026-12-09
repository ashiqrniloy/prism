/**
 * Plan 241 Task 9 (K1) over SQLite: two agents ("processes") on one database resume the same suspension;
 * the tip-checked claim admits one, the other fails `ERR_PRISM_DECISION_STALE`, and the tool runs once.
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentDecisionError,
  type AgentEvent,
  askEveryTool,
  createAgent,
  type JsonObject,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import sqliteStore from "../index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function drain(stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe("sqlite resume claim (plan 241 Task 9)", () => {
  it("two_handles_resume_once_on_sqlite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-resume-once-"));
    dirs.push(dir);
    const path = join(dir, "db.sqlite");
    const executed: JsonObject[] = [];
    let turn = 0;
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        turn += 1;
        if (turn === 1) yield { type: "tool_call" as const, call: toolCallContent("call_0", "write", { value: "ok" }) };
        else yield providerTextDelta("finished");
        yield providerDone();
      },
    };
    const build = () =>
      createAgent({
        id: "resume-once",
        model: { provider: "mock", model: "demo" },
        hooks: askEveryTool(),
        packages: [providerPackage("p", [provider]), sqliteStore({ path })],
        tools: {
          add: [
            {
              name: "write",
              parameters: { type: "object", properties: { value: { type: "string" } } },
              execute: async (args: JsonObject, context: { readonly toolCallId: string }) => {
                executed.push(args);
                await new Promise((resolve) => setTimeout(resolve, 20));
                return { toolCallId: context.toolCallId, name: "write", value: "done" };
              },
            },
          ],
        },
      });
    const first = await (await (await build()).session({ id: "s", create: true })).run("go");
    assert.equal(first.status, "suspended");
    const decisions = (first.pending ?? []).map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" as const }));
    const a = await (await build()).session({ id: "s" });
    const b = await (await build()).session({ id: "s" });
    const outcomes = await Promise.allSettled([drain(a.resume(decisions)), drain(b.resume(decisions))]);
    const rejected = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    assert.equal(rejected.length, 1);
    const reason = rejected[0]?.reason;
    assert.ok(reason instanceof AgentDecisionError && reason.code === "ERR_PRISM_DECISION_STALE");
    const winner = outcomes.find((outcome): outcome is PromiseFulfilledResult<AgentEvent[]> => outcome.status === "fulfilled");
    assert.equal(winner?.value.at(-1)?.type, "run.completed");
    assert.equal(executed.length, 1);
  });
});
