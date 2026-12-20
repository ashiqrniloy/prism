/**
 * Plan 255 Task 12: a run's state lives in one `RunScope`, created at its claim and dropped whole at its end, so
 * nothing of one run (its redactor, ledger, ownership, limits, steer queue, prompt tail) survives into the next.
 */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type JsonObject,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

const MODEL = { provider: "mock", model: "demo" } as const;

interface Internals {
  runScope?: { readonly id: string; readonly settling: boolean };
  durable?: unknown;
}
const internals = (session: object) => session as unknown as Internals;

describe("plan 255 Task 12: RunScope", () => {
  it("no_run_field_survives_run_end", async () => {
    let mode: "text" | "fail" | "ask" = "text";
    const seen: (string | undefined)[] = [];
    let session: object | undefined;
    const agent = await createAgent({
      id: "scope-agent",
      model: MODEL,
      slots: { store: createMemorySessionStore() },
      hooks: askEveryTool(),
      packages: [
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              // The scope is the live run's, and it is live (not settling) while the provider turn runs.
              const scope = internals(session!).runScope;
              seen.push(scope && !scope.settling ? scope.id : undefined);
              if (mode === "fail") throw new Error("provider down");
              if (mode === "ask") {
                yield { type: "tool_call" as const, call: toolCallContent("call-1", "write", { value: "ok" }) };
                yield providerDone();
                return;
              }
              yield providerTextDelta("done");
              yield providerDone();
            },
          },
        ]),
      ],
      tools: {
        add: [
          {
            name: "write",
            parameters: { type: "object", properties: { value: { type: "string" } } },
            execute: async (_args: JsonObject, context: { toolCallId: string }) => ({
              toolCallId: context.toolCallId,
              name: "write",
              value: "done",
            }),
          },
        ],
      },
    });
    session = await agent.session();
    const run = (session as { run(input: string): Promise<{ status: string; runId: string }> }).run.bind(session);

    const succeeded = await run("hello");
    assert.equal(succeeded.status, "completed");
    assert.equal(seen.at(-1), succeeded.runId);
    assert.equal(internals(session).runScope, undefined, "a succeeded run leaves no scope");
    assert.equal(internals(session).durable, undefined);

    mode = "fail";
    const failed = await run("again");
    assert.equal(failed.status, "failed");
    assert.equal(seen.at(-1), failed.runId);
    assert.equal(internals(session).runScope, undefined, "a failed run leaves no scope");

    mode = "ask";
    const suspended = await run("ask");
    assert.equal(suspended.status, "suspended");
    assert.equal(seen.at(-1), suspended.runId);
    assert.equal(internals(session).runScope, undefined, "a suspended run leaves no scope");
    assert.notEqual(internals(session).durable, undefined, "a suspension keeps its durable state for the resume");
    await agent.dispose();
  });
});
