import { describe, expect, test } from "bun:test";
import {
  type Agent,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type JsonObject,
  type JsonValue,
  type OwnershipScope,
  type Principal,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type SessionStore,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { principalIsolationConformance } from "@arnilo/prism/testing";
import { principalKeyOf } from "@arnilo/prism-hosts/kit";
import { createDispatcher, createMemoryTransportPair, RemoteError } from "../index.js";
import { createServerState, type ServeAgentOptions, serveConnection } from "../serve.js";
import { MODEL, until } from "./helpers.js";

const ALICE: Principal = { kind: "user", id: "alice" };
const BOB: Principal = { kind: "user", id: "bob" };

async function textAgent(store: SessionStore, ownership?: OwnershipScope): Promise<Agent> {
  return createAgent({
    id: "principal-scope",
    model: MODEL,
    ...(ownership ? { ownership } : {}),
    slots: { store },
    packages: [
      providerPackage("mock-p", [
        {
          id: "mock",
          async *generate() {
            yield providerTextDelta("alice's secret");
            yield providerDone();
          },
        },
      ]),
    ],
  });
}

/** One server process: a fresh `ServerState`, so nothing is open in it yet (a restart or a second replica). */
function server(agent: Agent, options: Pick<ServeAgentOptions, "ownershipFor"> = {}) {
  const state = createServerState(agent, { endpointId: "ep-scope", ...options } as Parameters<typeof createServerState>[1]);
  return async (principal: Principal) => {
    const [serverSide, clientSide] = createMemoryTransportPair();
    serveConnection(state, serverSide, { principal });
    const settled: JsonObject[] = [];
    const client = createDispatcher({
      transport: clientSide,
      role: "client",
      capabilities: {},
      notifications: { "run.settled": (params) => void settled.push(params as JsonObject) },
    });
    await client.initialize();
    return {
      settled,
      call: (method: string, params?: JsonObject): Promise<JsonValue> => client.request(method, params),
      close: () => client.close(),
    };
  };
}

async function codeOf(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work;
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(RemoteError);
    return (error as RemoteError).code;
  }
}

/** Alice writes a session through one server; that server's connections then go away. */
async function aliceWrites(agent: Agent, options: Pick<ServeAgentOptions, "ownershipFor"> = {}): Promise<void> {
  const alice = await server(agent, options)(ALICE);
  await alice.call("sessions.open", { id: "s-alice", create: true });
  await alice.call("run", { sessionId: "s-alice", input: "remember this" });
  await until(() => alice.settled.length === 1);
  await alice.close();
}

const listedIds = (listed: JsonValue) => ((listed as { items?: Array<{ sessionId: string }> }).items ?? []).map((item) => item.sessionId);

describe("prism-remote principal-derived ownership (plan 247 Task 7, HP-S1)", () => {
  test("remote_stored_session_is_invisible_to_another_principal", async () => {
    const store = createMemorySessionStore();
    const agent = await textAgent(store);
    await aliceWrites(agent);

    const connect = server(agent); // restarted: s-alice is only in the store
    const bob = await connect(BOB);
    expect(listedIds(await bob.call("sessions.list", {}))).not.toContain("s-alice");
    expect(await codeOf(bob.call("sessions.open", { id: "s-alice" }))).toBe("session_not_found");
    expect(await codeOf(bob.call("sessions.messages", { sessionId: "s-alice" }))).toBe("session_not_found");
    expect(await codeOf(bob.call("run", { sessionId: "s-alice", input: "what was it?" }))).toBe("session_not_found");

    const alice = await connect(ALICE);
    expect(listedIds(await alice.call("sessions.list", {}))).toContain("s-alice");
    await alice.call("sessions.open", { id: "s-alice" });
    expect(JSON.stringify(await alice.call("sessions.messages", { sessionId: "s-alice" }))).toContain("alice's secret");

    const stored = await store.list("s-alice");
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.every((entry) => entry.metadata?.userId === principalKeyOf(ALICE))).toBe(true);
    await bob.close();
    await alice.close();
  });

  test("remote_explicit_shared_ownership_keeps_sharing", async () => {
    const agent = await textAgent(createMemorySessionStore());
    const shared = { ownershipFor: () => ({}) };
    await aliceWrites(agent, shared);

    const bob = await server(agent, shared)(BOB);
    expect(listedIds(await bob.call("sessions.list", {}))).toContain("s-alice");
    await bob.call("sessions.open", { id: "s-alice" });
    expect(JSON.stringify(await bob.call("sessions.messages", { sessionId: "s-alice" }))).toContain("alice's secret");
    await bob.close();
  });

  test("remote_agent_level_user_id_is_not_overridden", async () => {
    const store = createMemorySessionStore();
    const agent = await textAgent(store, { userId: "service-account" });
    await aliceWrites(agent); // no OwnershipScopeError: the derived scope leaves the agent's userId alone

    const stored = await store.list("s-alice");
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.every((entry) => entry.metadata?.userId === "service-account")).toBe(true);
  });

  test("principal_isolation_remote", async () => {
    const store = createMemorySessionStore();
    let callSeq = 0;
    const executed: string[] = [];
    const agent = await createAgent({
      id: "remote-principal-isolation",
      model: MODEL,
      slots: { store },
      hooks: askEveryTool("approval required"),
      packages: [
        providerPackage("mock-pi-remote", [
          {
            id: "mock",
            async *generate(request) {
              const last = request.messages.at(-1);
              if (last?.role === "tool") {
                yield providerTextDelta("approved");
                yield providerDone();
                return;
              }
              const text =
                last?.role === "user"
                  ? last.content
                      .filter((p): p is { readonly type: "text"; readonly text: string } => p.type === "text")
                      .map((p) => p.text)
                      .join(" ")
                  : "";
              if (text.startsWith("suspend:")) {
                yield providerToolCall(toolCallContent(`remote-call-${++callSeq}`, "gated_op", { text }));
                yield providerDone();
                return;
              }
              yield providerTextDelta(`reply:${text}`);
              yield providerDone();
            },
          },
        ]),
      ],
      tools: {
        add: [
          {
            name: "gated_op",
            parameters: { type: "object" },
            execute: (_args, context) => {
              executed.push(context.toolCallId);
              return { toolCallId: context.toolCallId, name: "gated_op", value: "ok" };
            },
          },
        ],
      },
    });

    const connect = server(agent);
    const pendingBySession = new Map<string, string>();
    let seq = 0;

    try {
      const result = await principalIsolationConformance(
        {
          surface: "remote",
          isNotFound: (error) => error instanceof RemoteError && error.code === "session_not_found",
          snapshot: (id) => store.list(id),
          skipReasons: {
            search: "remote wire exposes no session search method",
            fork: "remote wire exposes no session fork method",
            delete: "remote wire exposes no session delete method",
          },
          open: async (principal) => {
            const client = await connect(principal);
            return {
              async create({ marker }) {
                const id = `remote-${principal.id}-${++seq}`;
                const before = client.settled.length;
                await client.call("sessions.open", { id, create: true });
                await client.call("run", { sessionId: id, input: `hello ${marker}` });
                await until(() => client.settled.length > before);
                return id;
              },
              async createSuspended({ marker }) {
                const id = `remote-${principal.id}-susp-${++seq}`;
                const before = client.settled.length;
                await client.call("sessions.open", { id, create: true });
                await client.call("run", { sessionId: id, input: `suspend:${marker}` });
                await until(() => client.settled.length > before);
                const settled = client.settled.at(-1) as
                  | { result?: { status?: string; pending?: Array<{ approvalId: string }> } }
                  | undefined;
                const approvalId = settled?.result?.pending?.[0]?.approvalId;
                if (settled?.result?.status !== "suspended" || !approvalId) {
                  throw new Error(`expected suspended remote run; got ${JSON.stringify(settled)}`);
                }
                pendingBySession.set(id, approvalId);
                return id;
              },
              async list() {
                return listedIds(await client.call("sessions.list", {}));
              },
              async read(id) {
                return await client.call("sessions.messages", { sessionId: id });
              },
              async resume(id) {
                const before = client.settled.length;
                const approvalId = pendingBySession.get(id) ?? "missing-approval";
                await client.call("sessions.resume", {
                  sessionId: id,
                  decisions: [{ approvalId, outcome: "allow_once" }],
                });
                await until(() => client.settled.length > before);
                return client.settled.at(-1);
              },
              close: () => client.close(),
            };
          },
        },
        { principals: [ALICE, BOB] },
      );

      expect(result.failures).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.skipped.map((c) => c.operation).sort()).toEqual(["delete", "delete", "fork", "fork", "search", "search"]);
      expect(executed.length).toBe(2);
    } finally {
      await agent.dispose();
    }
  });
});
