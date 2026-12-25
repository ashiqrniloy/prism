import { describe, expect, test } from "bun:test";
import {
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type PendingDecision,
  providerDone,
  providerTextDelta,
  type SessionEntry,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import {
  decisionForAnswer,
  heldByLabel,
  pendingFromRunSuspended,
  pendingFromSuspension,
  requestForPending,
  validDecisionAnswer,
} from "../pending.js";

/** An agent whose first turn calls a gated `write`, so a run suspends on one approval. */
function gatedAgent() {
  let turn = 0;
  return createAgent({
    id: "kit-pending",
    name: "kit-pending",
    model: { provider: "mock", model: "demo" },
    slots: { store: createMemorySessionStore() },
    hooks: askEveryTool(),
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            turn += 1;
            if (turn === 1) {
              yield { type: "tool_call" as const, call: toolCallContent("call-1", "write", { value: "ok" }) };
            } else yield providerTextDelta("done");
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
          execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "write", value: "done" }),
        },
      ],
    },
  });
}

describe("pendingFromSuspension", () => {
  test("pending_tip_rule_ignores_stale_or_malformed_suspensions", async () => {
    const agent = await gatedAgent();
    const session = await agent.session();
    const result = await session.run("go");
    expect(result.status).toBe("suspended");
    const entries = await session.entries();
    const suspension = pendingFromSuspension(entries);
    expect(suspension?.runId).toBe(result.runId);
    expect(suspension?.pending).toHaveLength(1);
    expect(suspension?.version).toBeGreaterThan(0);
    const later = { id: "later", sessionId: session.id, timestamp: "t", kind: "message", data: {} } as never as SessionEntry;
    expect(pendingFromSuspension([...entries, later])).toBeUndefined();
    const state = { id: "ps", sessionId: session.id, timestamp: "t", kind: "package_state", data: {} } as never as SessionEntry;
    expect(pendingFromSuspension([...entries, state])?.pending).toHaveLength(1);
    const malformed = { id: "s", sessionId: "s", runId: "r", timestamp: "t", kind: "suspended_run", data: { malformed: true } } as never;
    expect(pendingFromSuspension([malformed])).toBeUndefined();
    expect(pendingFromSuspension([])).toBeUndefined();
    await session.close();
  });
});

describe("pendingFromRunSuspended", () => {
  const event = (interruption: object) =>
    ({ type: "run.suspended", sessionId: "s", runId: "run-1", version: 1, interruption }) as never as Parameters<
      typeof pendingFromRunSuspended
    >[0];

  test("listed_decisions_pass_through_and_a_bare_tool_interruption_becomes_one", () => {
    const listed: PendingDecision[] = [{ approvalId: "a", kind: "tool_approval", scope: {}, reason: "r" }];
    expect(pendingFromRunSuspended(event({ kind: "tool_approval", reason: "r", pendingDecisions: listed }))).toBe(listed);
    expect(pendingFromRunSuspended(event({ kind: "tool_approval", reason: "why", toolName: "write", toolCallId: "c" }))).toEqual([
      { approvalId: "run-1", kind: "tool_approval", toolCallId: "c", scope: { toolName: "write" }, reason: "why" },
    ]);
    expect(pendingFromRunSuspended(event({ kind: "tool_approval", reason: "nothing" }))).toEqual([]);
  });
});

describe("pending mapping", () => {
  const approval: PendingDecision = { approvalId: "a", kind: "tool_approval", scope: { toolName: "write" }, reason: "writes a file" };
  const ask: PendingDecision = { approvalId: "e", kind: "elicitation", scope: {}, reason: "Pick one" };
  const choice: PendingDecision = {
    approvalId: "c",
    kind: "elicitation",
    scope: {},
    reason: "Pick a colour",
    elicitationSchema: { type: "object", required: ["colour"], properties: { colour: { type: "string", enum: ["red", "blue"] } } },
  };

  test("pending_mapping_round_trips_every_decision_kind", () => {
    const confirm = requestForPending("s", approval);
    expect(confirm.request).toEqual({ kind: "confirm", sessionId: "s", title: "Approve write", detail: "writes a file" });
    expect(decisionForAnswer(approval, { status: "answered", value: true })).toEqual({ approvalId: "a", outcome: "allow_once" });
    expect(decisionForAnswer(approval, { status: "answered", value: false })?.outcome).toBe("reject_once");
    expect(decisionForAnswer(approval, { status: "dismissed" })).toEqual({ approvalId: "a", outcome: "reject_once" });
    expect(decisionForAnswer(approval, { status: "unavailable" })).toBeUndefined();
    expect(decisionForAnswer(approval, { status: "answered", value: "yes" } as never)).toBeUndefined();

    expect(requestForPending("s", ask).request).toEqual({ kind: "input", sessionId: "s", title: "Pick one" });
    expect(decisionForAnswer(ask, { status: "answered", value: '{"selectedId":"x"}' })?.elicitation).toEqual({ selectedId: "x" });
    expect(decisionForAnswer(ask, { status: "answered", value: "not json" })).toBeUndefined();
    expect(decisionForAnswer(ask, { status: "answered", value: "[1]" })).toBeUndefined();
    expect(decisionForAnswer(ask, { status: "dismissed" })).toBeUndefined();
    expect(decisionForAnswer(ask, { status: "dismissed" }, { onDismiss: "reject", dismissReason: "dismissed via web" })).toEqual({
      approvalId: "e",
      outcome: "reject_once",
      reason: "dismissed via web",
    });

    const input = requestForPending("s", choice);
    expect(input.request.kind).toBe("input");
    expect(input.property).toBeUndefined();
    const select = requestForPending("s", choice, { selectEnum: true });
    expect(select).toEqual({
      property: "colour",
      request: { kind: "select", sessionId: "s", title: "Pick a colour", options: [{ value: "red" }, { value: "blue" }] },
    });
    expect(decisionForAnswer(choice, { status: "answered", value: "red" }, { property: select.property })?.elicitation).toEqual({
      colour: "red",
    });
  });

  test("valid_decision_answer_checks_the_kind_shape", () => {
    expect(validDecisionAnswer({ kind: "confirm" }, { status: "answered", value: true })).toBe(true);
    expect(validDecisionAnswer({ kind: "confirm" }, { status: "answered", value: "yes" })).toBe(false);
    expect(validDecisionAnswer({ kind: "input" }, { status: "answered", value: "x" })).toBe(true);
    expect(validDecisionAnswer({ kind: "select" }, { status: "answered", value: ["a", "b"] })).toBe(true);
    expect(validDecisionAnswer({ kind: "select" }, { status: "answered", value: [1] })).toBe(false);
    expect(validDecisionAnswer({ kind: "terminal" }, { status: "answered", value: { exitCode: 0 } })).toBe(true);
    expect(validDecisionAnswer({ kind: "secret" }, { status: "answered" })).toBe(true);
    expect(validDecisionAnswer({ kind: "confirm" }, { status: "dismissed" })).toBe(true);
    expect(validDecisionAnswer({ kind: "confirm" }, { status: "other" })).toBe(false);
    expect(validDecisionAnswer({ kind: "confirm" }, null)).toBe(false);
    expect(validDecisionAnswer({ kind: "future" as never }, { status: "answered", value: 1 })).toBe(false);
    expect(validDecisionAnswer({ kind: "future" as never }, { status: "answered" })).toBe(true);
  });
});

describe("held calls", () => {
  const held: PendingDecision = {
    approvalId: "a1",
    kind: "tool_approval",
    scope: { toolName: "deploy" },
    reason: "waiting for 2 approvals",
    heldBy: ["@acme/quorum", "host"],
  };

  test("held_call_is_worded_as_a_recheck", () => {
    const { request } = requestForPending("s", held);
    expect(request).toMatchObject({ kind: "confirm", title: "Check deploy again" });
    expect("detail" in request ? request.detail : "").toBe(
      "Held by @acme/quorum, host. Yes checks again and cannot release the call; no rejects it.\nwaiting for 2 approvals",
    );
    expect(decisionForAnswer(held, { status: "answered", value: false })?.outcome).toBe("reject_once");
  });

  test("held_label_names_every_holder", () => {
    expect(heldByLabel(held)).toBe("@acme/quorum, host");
    expect(heldByLabel({ heldBy: [] })).toBe("another package");
    expect(heldByLabel({})).toBeUndefined();
  });
});
