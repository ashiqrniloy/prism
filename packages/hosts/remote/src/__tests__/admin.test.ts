import { describe, expect, test } from "bun:test";
import type { Decision, JsonObject, PendingDecision } from "@arnilo/prism";
import { createDispatcher, createMemoryTransportPair, type ServeAgentOptions, serveAgent } from "../index.js";
import { holdingAgent, networkClient, refusalOf, type Tokens, tokenAuth, until } from "./helpers.js";

const TOKENS: Tokens = { alice: { id: "alice" }, ops: { id: "ops" } };

async function serve(options: Partial<ServeAgentOptions> = {}, agent?: { gate?: boolean }) {
  const held = await holdingAgent(agent);
  const served = serveAgent(held.agent, {
    transport: { kind: "websocket", port: 0 },
    authenticate: tokenAuth(TOKENS),
    ...options,
  });
  await served.ready;
  const connect = (token: string) => networkClient(served.url ?? "", "websocket", token);
  return {
    ...held,
    connect,
    async stop() {
      held.release();
      await served.close();
      await held.agent.dispose();
    },
  };
}

const runsOf = async (call: Promise<unknown>) => ((await call) as { runs: JsonObject[] }).runs;

describe("remote admin runs", () => {
  test("admin_methods_absent_without_callback", async () => {
    const server = await serve();
    try {
      const ops = await server.connect("ops");
      expect(ops.initialized.capabilities.admin).toBeUndefined();
      expect(await refusalOf(ops.call("admin.runs.list"))).toBe("method_not_found");
      expect(await refusalOf(ops.call("admin.runs.abort", { runId: "run_x" }))).toBe("method_not_found");
    } finally {
      await server.stop();
    }
  });

  test("admin_methods_need_an_authenticated_principal", async () => {
    const held = await holdingAgent();
    const [a, b] = createMemoryTransportPair();
    const served = serveAgent(held.agent, { transport: a, authorizeAdmin: () => true });
    const dispatcher = createDispatcher({ transport: b, role: "client" });
    try {
      await dispatcher.initialize();
      expect(await refusalOf(dispatcher.request("admin.runs.list"))).toBe("method_not_found");
    } finally {
      await served.close();
      await held.agent.dispose();
    }
  });

  test("admin_abort_aborts_another_principals_run", async () => {
    const server = await serve({ authorizeAdmin: (principal) => principal.id === "ops" });
    try {
      const alice = await server.connect("alice");
      const ops = await server.connect("ops");
      expect(ops.initialized.capabilities.admin).toBe(true);
      const { sessionId, runId } = await alice.run();

      const [run, ...rest] = await runsOf(ops.call("admin.runs.list"));
      expect(rest).toEqual([]);
      expect(run).toMatchObject({ runId, sessionId, principalId: "alice", principalKind: "user", status: "running" });
      expect(Date.parse(String(run?.startedAt))).not.toBeNaN();
      expect(run?.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(await runsOf(ops.call("admin.runs.list", { principal: "alice", sessionId, status: "running" }))).toHaveLength(1);
      for (const filter of [{ principal: "ops" }, { sessionId: "other" }, { status: "aborting" }] as JsonObject[]) {
        expect(await runsOf(ops.call("admin.runs.list", filter))).toEqual([]);
      }
      expect(await refusalOf(ops.call("admin.runs.list", { status: "done" }))).toBe("invalid_params");

      // Only the callback makes an admin.
      expect(await refusalOf(alice.call("admin.runs.list"))).toBe("forbidden");
      expect(await refusalOf(alice.call("admin.runs.abort", { runId }))).toBe("forbidden");
      expect(await refusalOf(ops.call("admin.runs.abort", { runId: "run_unknown" }))).toBe("not_found");

      await ops.call("admin.runs.abort", { runId });
      await until(() => alice.settled.length === 1);
      expect(alice.settled[0]?.result).toMatchObject({ status: "aborted", error: { code: "admin_abort" } });
      expect(await runsOf(ops.call("admin.runs.list"))).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  test("authorize_still_applies_to_admin_methods", async () => {
    const server = await serve({ authorizeAdmin: () => true, authorize: ({ method }) => method !== "admin.runs.list" });
    try {
      const ops = await server.connect("ops");
      expect(await refusalOf(ops.call("admin.runs.list"))).toBe("forbidden");
      expect(await refusalOf(ops.call("admin.runs.abort", { runId: "run_x" }))).toBe("not_found");
    } finally {
      await server.stop();
    }
  });

  test("admin_abort_reaches_a_resume_authority_with_its_own_session", async () => {
    let authorityAgent: Awaited<ReturnType<typeof holdingAgent>>["agent"];
    const server = await serve(
      {
        authorizeAdmin: () => true,
        resumeAuthority: {
          async *resume(id, decisions, options) {
            const own = await authorityAgent.session({ id, ...(options?.ownership ? { ownership: options.ownership } : {}) });
            try {
              yield* own.resume(decisions, options);
            } finally {
              await own.close();
            }
          },
        },
      },
      { gate: true },
    );
    authorityAgent = server.agent;
    try {
      const alice = await server.connect("alice");
      const { sessionId } = await alice.run();
      await until(() => alice.settled.length === 1);
      const pending = alice.settled[0]?.result.pending as unknown as PendingDecision[];
      const decisions: Decision[] = pending.map((item) => ({ approvalId: item.approvalId, outcome: "allow_once" }));
      const { runId } = (await alice.call("sessions.resume", { sessionId, decisions: decisions as never })) as { runId: string };
      await alice.call("admin.runs.abort", { runId });
      await until(() => alice.settled.length === 2);
      expect(alice.settled[1]?.result.status).toBe("aborted");
    } finally {
      await server.stop();
    }
  });
});
