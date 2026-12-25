import { mock, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askEveryTool, createAgent, providerDone, providerTextDelta, toolCallContent } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { parseArgs, UsageError } from "../cli/args.js";
import { pendingCommand } from "../cli/pending.js";
import { sessionsCommand } from "../cli/sessions.js";
import { DEFAULT_OWNERSHIP, type HostConfig } from "../host/config.js";
import { sqlitePackage } from "../host/store.js";

mock.module("playwright-core", () => ({
  chromium: {
    launch: async (): Promise<never> => {
      throw new Error("playwright-core is not installed");
    },
  },
}));

const MODEL = { provider: "mock", model: "m", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };

function layout() {
  const root = mkdtempSync(join(tmpdir(), "prism-agent-pending-"));
  mkdirSync(join(root, "workspace"));
  const config = join(root, "prism-agent.json");
  writeFileSync(
    config,
    JSON.stringify({
      models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
      storePath: join(root, "sessions.db"),
      workspace: join(root, "workspace"),
      approval: "ask",
      web: { backend: "obscura" },
    } satisfies HostConfig),
  );
  return { root, config };
}

function capture() {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    io: {
      out: {
        async write(value: unknown) {
          lines.push(`${JSON.stringify(value)}\n`);
        },
        async end() {},
      },
      writeError: (text: string) => errors.push(text),
    },
  };
}

test("prism_agent_pending_prints_decision_lines", async () => {
  const host = layout();
  let turn = 0;
  const agent = await createAgent({
    id: "pending-seed",
    model: MODEL,
    ownership: DEFAULT_OWNERSHIP,
    packages: [
      sqlitePackage(join(host.root, "sessions.db")),
      providerPackage("mock-provider", [
        {
          id: "mock",
          async *generate() {
            turn += 1;
            if (turn === 1) {
              yield { type: "tool_call" as const, call: toolCallContent("call-1", "write", { value: "ok" }) };
              yield providerDone();
              return;
            }
            yield providerTextDelta("finished");
            yield providerDone();
          },
        },
      ]),
    ],
    hooks: (hooks) => {
      askEveryTool()(hooks);
      hooks.on("tool.call", () => ({ hold: "needs two leads" }));
    },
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
  try {
    const session = await agent.session({ id: "pending-session", create: true, actor: { kind: "prism", agent: "coding" } });
    const result = await session.run("write");
    assert.equal(result.status, "suspended");
    assert.ok(result.pending?.length);
    await session.close();
  } finally {
    await agent.dispose();
  }

  const bySession = capture();
  assert.equal(await pendingCommand({ command: "pending", config: host.config, session: "pending-session" }, bySession.io), 0);
  const decision = JSON.parse(bySession.lines[0] ?? "{}") as Record<string, unknown>;
  assert.equal(decision.sessionId, "pending-session");
  assert.equal(decision.kind, "tool_approval");
  assert.equal(decision.tool, "write");
  assert.equal(typeof decision.approvalId, "string");
  assert.equal(typeof decision.summary, "string");
  assert.deepEqual(decision.heldBy, ["host"]);
  assert.deepEqual(JSON.parse(bySession.lines.at(-1) ?? "{}"), { type: "prism-agent.exit", code: 0 });

  const suspended = capture();
  assert.equal(await sessionsCommand({ command: "sessions", config: host.config, suspended: true, agent: "coding" }, suspended.io), 0);
  const summary = JSON.parse(suspended.lines[0] ?? "{}") as Record<string, unknown>;
  assert.equal(summary.sessionId, "pending-session");
  assert.equal(summary.suspended, true);

  const allPending = capture();
  assert.equal(await pendingCommand({ command: "pending", config: host.config }, allPending.io), 0);
  assert.equal(JSON.parse(allPending.lines[0] ?? "{}").approvalId, decision.approvalId);
  rmSync(host.root, { recursive: true, force: true });
});

test("pending_and_sessions_args", () => {
  assert.deepEqual(parseArgs(["pending"]), { command: "pending", config: undefined });
  assert.deepEqual(parseArgs(["pending", "--session", "s", "--config", "c.json"]), {
    command: "pending",
    config: "c.json",
    session: "s",
  });
  assert.deepEqual(parseArgs(["sessions", "--agent", "coding", "--suspended", "--limit", "5", "--config", "c.json"]), {
    command: "sessions",
    agent: "coding",
    config: "c.json",
    suspended: true,
    limit: 5,
  });
  assert.throws(() => parseArgs(["pending", "--agent", "coding"]), UsageError);
  assert.throws(() => parseArgs(["sessions", "--limit", "0"]), UsageError);
  assert.throws(() => parseArgs(["sessions", "--session", "s"]), UsageError);
});
