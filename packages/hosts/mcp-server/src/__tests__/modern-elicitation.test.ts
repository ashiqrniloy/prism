import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type Agent,
  createAgent,
  createMemorySessionStore,
  createSecretRedactor,
  definePackage,
  type HostUiResponse,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mcpHost, serveMcp } from "../index.js";
import type { ServeMcpOptions } from "../types.js";

// Plan 269 Task 11: a package's mid-run `host.ui` question parks the live run behind `input_required`.

const STATE_KEY = new Uint8Array(32).fill(7);
const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()?.close();
});

type Handler = (request: Request) => Promise<Response>;

/** An agent whose `deploy` tool asks `questions` confirms (in parallel) through its package's `host.ui`, then reports the answers. */
async function askingAgent(
  answers: HostUiResponse<"confirm">[],
  options: { rounds?: number; parallel?: number; events?: string[] } = {},
): Promise<Agent> {
  const asker = definePackage({
    name: "asker",
    version: "1.0.0",
    requires: { api: 3 },
    capabilities: ["host-ui"],
    setup(prism) {
      prism.hooks.on("run.failed", (event) => void options.events?.push(`failed:${event.error.code}`));
      prism.hooks.on("session.closed", () => void options.events?.push("closed"));
      const ask = async (title: string) => {
        const answer = await prism.host.ui?.request({ kind: "confirm", title, detail: "uses hunter2-secret" });
        if (answer) answers.push(answer);
      };
      prism.tools.register({
        name: "deploy",
        parameters: { type: "object" },
        execute: async (_args, context) => {
          for (let round = 0; round < (options.rounds ?? 1); round += 1)
            await Promise.all(Array.from({ length: options.parallel ?? 1 }, (_, i) => ask(`Deploy ${round}.${i}?`)));
          return { toolCallId: context.toolCallId, name: "deploy", value: "ok" };
        },
      });
    },
  });
  const agent = await createAgent({
    id: "mcp-asking-agent",
    model: { provider: "mock", model: "mock" },
    slots: { store: createMemorySessionStore() },
    host: mcpHost(),
    redactor: createSecretRedactor(["hunter2-secret"]),
    packages: [
      asker(),
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate(request) {
            if (request.messages.at(-1)?.role === "tool") yield providerTextDelta("deployed");
            else yield { type: "tool_call" as const, call: toolCallContent("call-1", "deploy", {}) };
            yield providerDone();
          },
        },
      ]),
    ],
  });
  open.push({ close: () => agent.dispose() });
  return agent;
}

function httpServer(agent: Agent, extra: Partial<ServeMcpOptions> = {}): Handler {
  const handle = serveMcp(agent, {
    http: {
      requestStateKey: STATE_KEY,
      resolveAuthInfo: (request) => {
        const token = request.headers.get("authorization")?.replace(/^Bearer /, "");
        return token ? { token, clientId: `client-${token}`, scopes: [] } : undefined;
      },
    },
    authorize: ({ authInfo }) => (authInfo ? { allowed: true, ownership: { tenantId: "tenant-a", userId: authInfo.clientId } } : false),
    ...extra,
  });
  open.push(handle);
  return handle.handler as Handler;
}

interface Sent {
  readonly url: string;
  readonly init: RequestInit;
}

/** A 2026-era client; `route` picks the handler and token per `tools/call` attempt. */
async function modernClient(
  route: (attempt: number) => { handler: Handler; token?: string },
  onElicit: (message: string) => unknown = () => ({ action: "accept", content: { approved: true } }),
) {
  const sent: Sent[] = [];
  let attempt = 0;
  const client = new Client(
    { name: "modern-client", version: "1.0.0" },
    { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  client.setRequestHandler("elicitation/create", (async (request: { params: { message: string } }) =>
    onElicit(request.params.message)) as never);
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
    fetch: async (url, init) => {
      const isCall = typeof init?.body === "string" && init.body.includes('"tools/call"');
      const target = route(isCall ? attempt : 0);
      if (isCall) attempt += 1;
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${target.token ?? "alice"}`);
      const next = { ...init, headers };
      if (isCall) sent.push({ url: String(url), init: next });
      return target.handler(new Request(url, next));
    },
  });
  await client.connect(transport);
  open.push({ close: () => client.close() });
  return { sent, call: () => client.callTool({ name: "prompt", arguments: { prompt: "deploy it" } }) };
}

const textOf = (result: { content?: unknown }) => JSON.stringify(result.content);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i += 1) await sleep(5);
  assert.ok(check(), "condition not reached");
}

describe("serveMcp 2026-era package questions", () => {
  it("modern_era_package_confirm_round_trips_through_input_required", async () => {
    const answers: HostUiResponse<"confirm">[] = [];
    const events: string[] = [];
    const handler = httpServer(await askingAgent(answers, { events }));
    const messages: string[] = [];
    const { call, sent } = await modernClient(
      () => ({ handler }),
      (message) => {
        messages.push(message);
        return { action: "accept", content: { approved: true } };
      },
    );
    const result = await call();
    assert.notEqual(result.isError, true, textOf(result));
    assert.match(textOf(result), /deployed/);
    assert.deepEqual(answers, [{ status: "answered", value: true }]);
    assert.equal(sent.length, 2, "one parked call, one follow-up");
    assert.deepEqual(events, ["closed"], "one handle, closed once the run ended");
    assert.equal(messages.length, 1);
    assert.match(messages[0] as string, /^Deploy 0\.0\?\n/);
    assert.doesNotMatch(messages[0] as string, /hunter2/);
    // The answered request is single-use: a replay runs and answers nothing.
    const replayed = await (await handler(new Request(sent[1]?.url as string, sent[1]?.init))).text();
    assert.match(replayed, /ERR_PRISM_MCP_PARKED_UNAVAILABLE/);
    assert.equal(answers.length, 1);
  });

  it("later_and_parallel_questions_each_reach_the_client", async () => {
    const answers: HostUiResponse<"confirm">[] = [];
    const handler = httpServer(await askingAgent(answers, { rounds: 2, parallel: 2 }), { limits: { maxParkedRuns: 1 } });
    const { call } = await modernClient(
      () => ({ handler }),
      (message) => (message.startsWith("Deploy 1.") ? { action: "decline" } : { action: "accept", content: { approved: true } }),
    );
    assert.match(textOf(await call()), /deployed/);
    assert.deepEqual(
      answers.map((answer) => answer.status),
      ["answered", "answered", "dismissed", "dismissed"],
    );
  });

  it("parked_run_expires_with_elicitation_timeout", async () => {
    const answers: HostUiResponse<"confirm">[] = [];
    const events: string[] = [];
    const handler = httpServer(await askingAgent(answers, { events }), { limits: { parkedTtlMs: 40 } });
    const { call } = await modernClient(
      () => ({ handler }),
      async () => {
        await until(() => events.includes("closed"));
        return { action: "accept", content: { approved: true } };
      },
    );
    const result = await call();
    assert.equal(result.isError, true);
    assert.match(textOf(result), /ERR_PRISM_MCP_PARKED_UNAVAILABLE/);
    assert.deepEqual(answers, [{ status: "unavailable" }]);
    assert.deepEqual(events, ["failed:elicitation_timeout", "closed"]);
  });

  it("retry_on_other_instance_is_reported_unavailable", async () => {
    const answers: HostUiResponse<"confirm">[] = [];
    const first = httpServer(await askingAgent(answers), { limits: { parkedTtlMs: 60 } });
    const second = httpServer(await askingAgent([]));
    const { call } = await modernClient((attempt) => ({ handler: attempt === 0 ? first : second }));
    const result = await call();
    assert.equal(result.isError, true);
    assert.match(textOf(result), /ERR_PRISM_MCP_PARKED_UNAVAILABLE: Parked request [0-9a-f-]{36} is unavailable on this server instance/);
    // The run on the first instance ends at its TTL.
    await until(() => answers.length === 1);
    assert.deepEqual(answers, [{ status: "unavailable" }]);
  });

  it("answer_from_other_principal_is_refused", async () => {
    const answers: HostUiResponse<"confirm">[] = [];
    let tenant = "tenant-a";
    const handler = httpServer(await askingAgent(answers), {
      authorize: ({ authInfo }) => (authInfo ? { allowed: true, ownership: { tenantId: tenant } } : false),
    });
    // Another client id: the SDK codec's bind check refuses the state.
    const stolen = await modernClient((attempt) => ({ handler, token: attempt === 1 ? "bob" : "alice" }));
    await assert.rejects(stolen.call(), /Invalid or expired requestState/);
    // The same client id under another ownership scope is told the session does not exist.
    const followUp = stolen.sent[1] as Sent;
    const headers = new Headers(followUp.init.headers);
    headers.set("authorization", "Bearer alice");
    const send = () => handler(new Request(followUp.url, { ...followUp.init, headers })).then((response) => response.text());
    tenant = "tenant-b";
    assert.match(await send(), /ERR_PRISM_MCP_SESSION_NOT_FOUND/);
    assert.deepEqual(answers, []);
    // Neither refusal consumed the question: its owner still answers it.
    tenant = "tenant-a";
    assert.match(await send(), /deployed/);
    assert.deepEqual(answers, [{ status: "answered", value: true }]);
  });

  it("parked_cap_answers_unavailable", async () => {
    const answers: HostUiResponse<"confirm">[] = [];
    const handler = httpServer(await askingAgent(answers), { limits: { maxParkedRuns: 1 } });
    let second: string | undefined;
    const other = await modernClient(() => ({ handler }));
    const { call } = await modernClient(
      () => ({ handler }),
      async () => {
        // The first run is parked: the second run's question is refused at once and its call still finishes.
        second = textOf(await other.call());
        return { action: "accept", content: { approved: true } };
      },
    );
    assert.match(textOf(await call()), /deployed/);
    assert.match(second ?? "", /deployed/);
    assert.equal(other.sent.length, 1);
    assert.deepEqual(answers, [{ status: "unavailable" }, { status: "answered", value: true }]);
  });

  it("close_ends_parked_runs_and_releases_their_sessions", async () => {
    const answers: HostUiResponse<"confirm">[] = [];
    const events: string[] = [];
    const agent = await askingAgent(answers, { events });
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 20_000 });
    const handle = serveMcp(agent, {
      http: { requestStateKey: STATE_KEY, lifecycle },
      authorize: () => ({ allowed: true }),
    });
    const { call } = await modernClient(
      () => ({ handler: handle.handler as Handler }),
      async () => {
        // Well under the drain bound: a parked run is ended, not waited for.
        await handle.close();
        return { action: "accept", content: { approved: true } };
      },
    );
    await assert.rejects(call());
    assert.deepEqual(answers, [{ status: "unavailable" }]);
    assert.deepEqual(events, ["failed:host_draining", "closed"]);
  });

  it("approvals_deny_without_a_state_key_still_parks_questions", async () => {
    const answers: HostUiResponse<"confirm">[] = [];
    const handler = httpServer(await askingAgent(answers), { http: {}, approvals: "deny", authorize: () => ({ allowed: true }) });
    const { call } = await modernClient(() => ({ handler }));
    assert.match(textOf(await call()), /deployed/);
    assert.deepEqual(answers, [{ status: "answered", value: true }]);
  });

  it("invalid_parked_limits_are_refused", async () => {
    const agent = await askingAgent([]);
    for (const limits of [{ maxParkedRuns: 0 }, { parkedTtlMs: 1.5 }])
      assert.throws(() => serveMcp(agent, { stdio: true, limits }), /limits\.(maxParkedRuns|parkedTtlMs) must be a positive safe integer/);
  });

  it("legacy_era_mid_run_question_uses_elicit_input", async () => {
    const answers: HostUiResponse<"confirm">[] = [];
    const client = new Client({ name: "legacy", version: "1.0.0" }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler("elicitation/create", () => ({ action: "accept", content: { approved: true } }) as never);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    open.push(serveMcp(await askingAgent(answers), { transport: serverTransport }), { close: () => client.close() });
    await client.connect(clientTransport);
    assert.match(textOf(await client.callTool({ name: "prompt", arguments: { prompt: "deploy it" } })), /deployed/);
    assert.deepEqual(answers, [{ status: "answered", value: true }]);
  });
});
