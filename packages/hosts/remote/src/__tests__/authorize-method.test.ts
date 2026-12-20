import { describe, expect, test } from "bun:test";
import {
  type Agent,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type HostUi,
  type JsonObject,
  type JsonValue,
  type Principal,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import {
  connectAgent,
  createDispatcher,
  createMemoryTransportPair,
  type RemoteAuthorizeInput,
  RemoteError,
  remoteHostUi,
  serveAgent,
} from "../index.js";
import { createServerState, serveConnection } from "../serve.js";
import { MODEL, sleep, until } from "./helpers.js";

const ALICE: Principal = { kind: "user", id: "alice" };
const BOB: Principal = { kind: "user", id: "bob" };
const ADMIN: Principal = { kind: "user", id: "admin" };

function commandPackage(runs: Array<{ name: string; args: JsonObject | undefined; sessionId?: string }>) {
  return definePackage({
    name: "test-commands",
    version: "1.0.0",
    requires: { api: 2 },
    setup(prism) {
      prism.commands.register({
        name: "ping",
        description: "record a command run",
        args: { type: "object", properties: { a: { type: "number" } } },
        run: (args, ctx) => {
          runs.push({ name: "ping", args: args as JsonObject | undefined, ...(ctx.session ? { sessionId: ctx.session.id } : {}) });
          return { ok: true, sessionId: ctx.session?.id ?? null };
        },
      });
    },
  });
}

async function makeAgent(
  options: {
    store?: ReturnType<typeof createMemorySessionStore>;
    ui?: HostUi;
    gate?: boolean;
    commandRuns?: Array<{ name: string; args: JsonObject | undefined; sessionId?: string }>;
  } = {},
) {
  const executed: JsonObject[] = [];
  const commandRuns = options.commandRuns ?? [];
  const store = options.store ?? createMemorySessionStore();
  let turn = 0;
  const agent = await createAgent({
    id: "auth-agent",
    name: "auth-agent",
    model: MODEL,
    slots: { store },
    ...(options.gate ? { hooks: askEveryTool() } : {}),
    ...(options.ui ? { host: { ui: options.ui } } : {}),
    packages: [
      providerPackage("mock-p", [
        {
          id: "mock",
          async *generate() {
            turn += 1;
            if (options.gate && turn % 2 === 1) {
              yield { type: "tool_call" as const, call: toolCallContent(`call-${turn}`, "write", { value: "ok" }) };
              yield providerDone();
              return;
            }
            yield providerTextDelta("hello");
            yield providerDone();
          },
        },
      ]),
      commandPackage(commandRuns),
    ],
    tools: {
      add: [
        {
          name: "write",
          parameters: { type: "object", properties: { value: { type: "string" } } },
          execute: (args, context) => {
            executed.push(args);
            return { toolCallId: context.toolCallId, name: "write", value: "done" };
          },
        },
      ],
    },
  });
  return { agent, store, executed, commandRuns };
}

function connectOn(
  state: ReturnType<typeof createServerState>,
  principal?: Principal,
  options: {
    capabilities?: { hostUi?: boolean };
    onHostUi?: (params: JsonObject) => JsonValue | Promise<JsonValue>;
  } = {},
) {
  const [serverSide, clientSide] = createMemoryTransportPair();
  const inboundFrames: JsonObject[] = [];
  const rawFrames = clientSide.frames.bind(clientSide);
  clientSide.frames = () => {
    const source = rawFrames();
    return (async function* () {
      for await (const frame of source) {
        if (typeof frame === "string") {
          try {
            inboundFrames.push(JSON.parse(frame) as JsonObject);
          } catch {}
        }
        yield frame;
      }
    })();
  };
  serveConnection(state, serverSide, { ...(principal ? { principal } : {}) });
  const settled: Array<{ sessionId: string; runId: string; result: JsonObject }> = [];
  const asked: JsonObject[] = [];
  const dispatcher = createDispatcher({
    transport: clientSide,
    role: "client",
    capabilities: options.capabilities ?? {},
    requests: {
      async "hostUi.request"(params) {
        asked.push(params);
        if (options.onHostUi) return await options.onHostUi(params);
        return { status: "unavailable" };
      },
    },
    notifications: {
      "run.settled"(params) {
        settled.push(params as unknown as { sessionId: string; runId: string; result: JsonObject });
      },
    },
  });
  return {
    dispatcher,
    inboundFrames,
    settled,
    asked,
    initialize: () => dispatcher.initialize(),
    call: (method: string, params?: JsonObject) => dispatcher.request(method, params),
    close: () => dispatcher.close(),
  };
}

async function catchRemoteError(work: Promise<unknown>): Promise<RemoteError | undefined> {
  try {
    await work;
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(RemoteError);
    return error as RemoteError;
  }
}

describe("prism-remote per-method authorization (plan 254 Task 8, HP-S4)", () => {
  test("refused_commands_run_runs_nothing", async () => {
    const { agent, commandRuns } = await makeAgent();
    const state = createServerState(agent, {
      endpointId: "ep-auth",
      authorize: ({ principal, method }) => {
        if (method === "commands.run" || method === "inspect" || method === "models.list") {
          return principal?.id === "admin";
        }
        return true;
      },
    });

    const bob = connectOn(state, BOB);
    await bob.initialize();

    const sessionLessErr = await catchRemoteError(bob.call("commands.run", { name: "ping" }));
    expect(sessionLessErr?.code).toBe("forbidden");
    expect(sessionLessErr?.message).toBe("forbidden");

    const opened = (await bob.call("sessions.open", { id: "s-bob", create: true })) as { sessionId: string };
    const withSessionErr = await catchRemoteError(bob.call("commands.run", { name: "ping", sessionId: opened.sessionId }));
    expect(withSessionErr?.code).toBe("forbidden");

    const inspectErr = await catchRemoteError(bob.call("inspect"));
    expect(inspectErr?.code).toBe("forbidden");

    const modelsErr = await catchRemoteError(bob.call("models.list"));
    expect(modelsErr?.code).toBe("forbidden");

    // Verify wire JSON-RPC error code is -32016 ("forbidden") and command never ran.
    const forbiddenFrames = bob.inboundFrames.filter((frame) => {
      const err = frame.error as { code?: number; message?: string; data?: { code?: string } } | undefined;
      return err?.data?.code === "forbidden";
    });
    expect(forbiddenFrames.length).toBe(4);
    for (const frame of forbiddenFrames) {
      const err = frame.error as { code: number; message: string; data: { code: string } };
      expect(err.code).toBe(-32016);
      expect(err.message).toBe("forbidden");
      expect(err.data.code).toBe("forbidden");
    }
    expect(commandRuns).toHaveLength(0);

    // Admin is allowed and runs the command.
    const admin = connectOn(state, ADMIN);
    const adminInit = await admin.initialize();
    expect(adminInit.agent.inspection).toBeDefined();
    expect(await admin.call("commands.run", { name: "ping" })).toEqual({ ok: true, sessionId: null });
    expect(commandRuns).toHaveLength(1);
    expect(await admin.call("inspect")).toBeDefined();
    expect(await admin.call("models.list")).toBeDefined();

    await bob.close();
    await admin.close();
    await agent.dispose();
  });

  test("refused_inspect_omits_inspection_at_initialize", async () => {
    const { agent } = await makeAgent();
    let inspectCalls = 0;
    const origInspect = agent.inspect.bind(agent);
    agent.inspect = () => {
      inspectCalls += 1;
      return origInspect();
    };

    const state = createServerState(agent, {
      endpointId: "ep-no-inspect",
      authorize: ({ method }) => method !== "inspect" && method !== "commands.list",
    });

    const bob = connectOn(state, BOB);
    const init = await bob.initialize();
    expect("inspection" in init.agent).toBe(false);
    expect(init.agent.inspection).toBeUndefined();
    expect(inspectCalls).toBe(0);

    // Direct inspect also fails closed without invoking agent.inspect().
    const err = await catchRemoteError(bob.call("inspect"));
    expect(err?.code).toBe("forbidden");
    expect(inspectCalls).toBe(0);

    // Connection remains usable for allowed methods.
    const opened = (await bob.call("sessions.open", { id: "s-ok", create: true })) as { sessionId: string };
    expect(opened.sessionId).toBe("s-ok");

    // connectAgent also connects cleanly when inspect and commands.list are forbidden.
    const [serverSide, clientSide] = createMemoryTransportPair();
    serveConnection(state, serverSide, { principal: BOB });
    const proxy = await connectAgent({ kind: "memory", transport: clientSide });
    expect(proxy.commands.list()).toEqual([]);
    const proxyInspection = proxy.inspect() as unknown as Record<string, unknown>;
    expect(proxyInspection.remote).toBeDefined();
    expect("packages" in proxyInspection).toBe(false);
    expect(inspectCalls).toBe(0);

    await proxy.dispose();
    await bob.close();
    await agent.dispose();
  });

  test("authorize_sees_method_params_and_principal", async () => {
    const { agent } = await makeAgent();
    const seen: RemoteAuthorizeInput[] = [];
    const state = createServerState(agent, {
      endpointId: "ep-audit",
      authorize: async (input) => {
        seen.push(input);
        return true;
      },
    });

    const alice = connectOn(state, ALICE);
    await alice.initialize();
    await alice.call("commands.list");
    await alice.call("commands.run", { name: "ping", args: { a: 1 } });
    await alice.call("models.list");
    await alice.call("inspect");
    await alice.call("sessions.open", { id: "s-1", create: true });
    await alice.call("sessions.list", { query: { limit: 10 } });
    await alice.call("run", { sessionId: "s-1", input: "hi" });
    await until(() => alice.settled.length === 1);
    await alice.call("sessions.messages", { sessionId: "s-1" });
    await alice.call("commands.run", { name: "ping", sessionId: "s-1" });
    await alice.call("abort", { sessionId: "s-1", reason: "test" });
    await catchRemoteError(alice.call("steer", { sessionId: "s-1", input: "x" }));
    await catchRemoteError(alice.call("sessions.continue", { sessionId: "s-1" }));
    await alice.call("sessions.close", { sessionId: "s-1" });

    expect(seen.map((s) => s.method)).toEqual([
      "inspect", // initialize inspection projection
      "commands.list",
      "commands.run",
      "models.list",
      "inspect",
      "sessions.open",
      "sessions.list",
      "run",
      "sessions.messages",
      "commands.run",
      "abort",
      "steer",
      "sessions.continue",
      "sessions.close",
    ]);
    for (const entry of seen) {
      expect(entry.principal).toEqual(ALICE);
    }

    // Session-less methods carry no sessionId.
    expect(seen[0]?.sessionId).toBeUndefined();
    expect(seen[1]?.sessionId).toBeUndefined();
    expect(seen[2]?.sessionId).toBeUndefined();
    expect(seen[2]?.params).toEqual({ name: "ping", args: { a: 1 } });
    expect(seen[3]?.sessionId).toBeUndefined();
    expect(seen[4]?.sessionId).toBeUndefined();
    expect(seen[6]?.sessionId).toBeUndefined();

    // Session-targeted methods (including sessions.open with id) carry sessionId.
    expect(seen[5]?.sessionId).toBe("s-1");
    expect(seen[5]?.params).toEqual({ id: "s-1", create: true });
    expect(seen[7]?.sessionId).toBe("s-1");
    expect(seen[8]?.sessionId).toBe("s-1");
    expect(seen[9]?.sessionId).toBe("s-1");
    expect(seen[10]?.sessionId).toBe("s-1");
    expect(seen[11]?.sessionId).toBe("s-1");
    expect(seen[12]?.sessionId).toBe("s-1");
    expect(seen[13]?.sessionId).toBe("s-1");

    // Throwing authorize fails closed: omits inspection on initialize and returns forbidden (-32016) on dispatch.
    const throwingState = createServerState(agent, {
      endpointId: "ep-throw",
      authorize: () => {
        throw new Error("internal secret failure detail");
      },
    });
    const bob = connectOn(throwingState, BOB);
    const bobInit = await bob.initialize();
    expect("inspection" in bobInit.agent).toBe(false);
    const err = await catchRemoteError(bob.call("models.list"));
    expect(err?.code).toBe("forbidden");
    expect(err?.message).toBe("forbidden");

    await alice.close();
    await bob.close();
    await agent.dispose();
  });

  test("no_authorize_is_unchanged", async () => {
    const { agent, commandRuns } = await makeAgent();
    const state = createServerState(agent, { endpointId: "ep-default" });

    const bob = connectOn(state, BOB);
    const init = await bob.initialize();
    expect(init.agent.inspection).toBeDefined();
    expect(await bob.call("commands.run", { name: "ping" })).toEqual({ ok: true, sessionId: null });
    expect(commandRuns).toHaveLength(1);
    expect(await bob.call("inspect")).toBeDefined();
    expect(await bob.call("models.list")).toBeDefined();

    await bob.close();
    await agent.dispose();
  });

  test("reconnect_auto_resume_respects_sessions_resume_policy", async () => {
    const ui = remoteHostUi();
    const { agent, executed } = await makeAgent({ ui, gate: true });
    let allowResume = false;
    let rejectAllowOnce = false;
    const resumeAuthCalls: RemoteAuthorizeInput[] = [];

    const state = createServerState(agent, {
      endpointId: "ep-resume",
      hostUi: ui,
      authorize: (input) => {
        if (input.method === "sessions.resume") {
          resumeAuthCalls.push(input);
          if (!allowResume) return false;
          if (rejectAllowOnce && Array.isArray(input.params.decisions)) {
            return !(input.params.decisions as Array<{ outcome?: string }>).some((d) => d.outcome === "allow_once");
          }
        }
        return true;
      },
    });

    // 1. First connection has no hostUi: run suspends durably waiting for approval.
    const first = connectOn(state, ALICE, { capabilities: {} });
    await first.initialize();
    await first.call("sessions.open", { id: "s-susp", create: true });
    await first.call("run", { sessionId: "s-susp", input: "go" });
    await until(() => first.settled.length === 1);
    expect(first.settled[0]?.result.status).toBe("suspended");
    await first.close();

    // 2. Reconnect with hostUi while sessions.resume is forbidden: no hostUi.request, no resume, tool not executed.
    const blocked = connectOn(state, ALICE, {
      capabilities: { hostUi: true },
      onHostUi: () => ({ status: "answered", value: true }),
    });
    await blocked.initialize();
    await blocked.call("sessions.open", { id: "s-susp" });
    await sleep(50);
    expect(blocked.asked).toHaveLength(0);
    expect(blocked.settled).toHaveLength(0);
    expect(executed).toHaveLength(0);
    expect(resumeAuthCalls.length).toBeGreaterThanOrEqual(1);
    expect(resumeAuthCalls[0]?.sessionId).toBe("s-susp");
    await blocked.close();

    // 3. Explicit sessions.resume is also forbidden.
    const explicitBlocked = connectOn(state, ALICE);
    await explicitBlocked.initialize();
    const resumeErr = await catchRemoteError(
      explicitBlocked.call("sessions.resume", {
        sessionId: "s-susp",
        decisions: [{ approvalId: "a1", outcome: "allow_once" }],
      }),
    );
    expect(resumeErr?.code).toBe("forbidden");
    await explicitBlocked.close();

    // 4. Decision-level denial blocks auto-resume before resume() executes even after hostUi answer.
    allowResume = true;
    rejectAllowOnce = true;
    const decisionBlocked = connectOn(state, ALICE, {
      capabilities: { hostUi: true },
      onHostUi: () => ({ status: "answered", value: true }),
    });
    await decisionBlocked.initialize();
    await until(() => decisionBlocked.asked.length === 1);
    await sleep(50);
    expect(decisionBlocked.settled).toHaveLength(0);
    expect(executed).toHaveLength(0);
    await decisionBlocked.close();

    // 5. Once authorize allows sessions.resume, reconnect auto-resumes to completion.
    rejectAllowOnce = false;
    const allowed = connectOn(state, ALICE, {
      capabilities: { hostUi: true },
      onHostUi: () => ({ status: "answered", value: true }),
    });
    await allowed.initialize();
    await until(() => allowed.settled.length === 1);
    expect(allowed.settled[0]?.result.status).toBe("completed");
    expect(executed).toHaveLength(1);

    await allowed.close();
    await agent.dispose();
  });

  test("session_visibility_boundary_stays_session_not_found", async () => {
    const { agent } = await makeAgent();
    const state = createServerState(agent, {
      endpointId: "ep-vis",
      authorize: ({ principal, method }) => method !== "commands.run" || principal?.id === "admin",
    });

    const alice = connectOn(state, ALICE);
    await alice.initialize();
    await alice.call("sessions.open", { id: "s-alice", create: true });

    const bob = connectOn(state, BOB);
    await bob.initialize();

    // Session methods allowed by authorize still enforce session visibility with session_not_found (never forbidden).
    expect((await catchRemoteError(bob.call("sessions.open", { id: "s-alice" })))?.code).toBe("session_not_found");
    expect((await catchRemoteError(bob.call("sessions.messages", { sessionId: "s-alice" })))?.code).toBe("session_not_found");
    expect((await catchRemoteError(bob.call("run", { sessionId: "s-alice", input: "hi" })))?.code).toBe("session_not_found");
    expect((await catchRemoteError(bob.call("sessions.close", { sessionId: "s-alice" })))?.code).toBe("session_not_found");

    // Denied method rejects with forbidden before touching session lookup.
    expect((await catchRemoteError(bob.call("commands.run", { name: "ping", sessionId: "s-alice" })))?.code).toBe("forbidden");

    await alice.close();
    await bob.close();
    await agent.dispose();
  });

  test("network_transport_enforces_per_method_authorize", async () => {
    const { agent, commandRuns } = await makeAgent();
    const served = serveAgent(agent, {
      transport: { kind: "http", port: 0 },
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer tok-bob") return { principal: BOB };
        if (auth === "Bearer tok-admin") return { principal: ADMIN };
        return undefined;
      },
      authorize: ({ principal, method }) => {
        if (method === "commands.run" || method === "inspect" || method === "models.list") {
          return principal?.id === "admin";
        }
        return true;
      },
    });
    await served.ready;

    const bob = await connectAgent({ kind: "http", url: served.url!, token: "tok-bob" });
    expect((await catchRemoteError(bob.commands.run("ping")))?.code).toBe("forbidden");
    expect((await catchRemoteError(bob.models.list()))?.code).toBe("forbidden");
    expect("packages" in (bob.inspect() as unknown as Record<string, unknown>)).toBe(false);
    expect(commandRuns).toHaveLength(0);

    const admin = await connectAgent({ kind: "http", url: served.url!, token: "tok-admin" });
    expect(await admin.commands.run("ping")).toEqual({ ok: true, sessionId: null });
    expect(commandRuns).toHaveLength(1);
    expect("packages" in (admin.inspect() as unknown as Record<string, unknown>)).toBe(true);

    await bob.dispose();
    await admin.dispose();
    await served.close();
    await agent.dispose();
  });
});
