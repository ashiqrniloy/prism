// Plan 263 Task 5: receivers report their state (`health()`, `onStateChange`) and recover from transient
// failures. Before: one throwing `renewLease` ended Telegram polling for the life of the process while the
// handle still looked started; a 401 ended it silently; a Discord reconnect had no Hello/READY deadline;
// a Signal daemon drop was invisible to the host.

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { createAgent, createMemorySessionStore, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createConnectionHealth } from "../adapter-kit.js";
import type { LeaseStore } from "../checkpoint-contract.js";
import { createDiscordGateway, type DiscordSocket } from "../discord-gateway.js";
import { type ChannelAuthorization, type ChannelAuthorizeInput, type ChannelConnectionHealth, connectTelegram } from "../index.js";
import { createMemoryCheckpointStore, createMemoryLeaseStore } from "../memory-stores.js";
import { createChannelRedactor } from "../secret-ref.js";
import { createSignalAdapter, SIGNAL_CLI_VERSION } from "../signal.js";
import type { ChannelConnectionState } from "../types.js";

async function until(condition: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function allowSender(input: ChannelAuthorizeInput): ChannelAuthorization {
  return {
    identity: {
      tenantId: "default",
      userId: input.externalActorId,
      principal: { kind: "user", id: input.externalActorId },
      scopes: ["chat"],
      issuedAt: new Date(0).toISOString(),
      verified: true,
    },
    grantRevision: "1",
  };
}

async function textAgent() {
  return await createAgent({
    id: "health-agent",
    model: { provider: "mock", model: "demo" },
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            yield providerTextDelta("ok");
            yield providerDone();
          },
        },
      ]),
    ],
  });
}

function never(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
}

function telegramMethod(url: string | URL | Request): string {
  return new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url).pathname.split("/").at(-1) ?? "";
}

describe("plan 263 receiver health", () => {
  it("transient_lease_renewal_failure_recovers", async () => {
    process.env.TEST_TG_TOKEN_T5 = "123456:secret-token-t5";
    const inner = createMemoryLeaseStore();
    let renewals = 0;
    const leases: LeaseStore = {
      ...inner,
      renewLease: async (input) => {
        renewals += 1;
        if (renewals === 1) throw new Error("lease store unavailable");
        return await inner.renewLease(input);
      },
    };
    let polls = 0;
    const states: ChannelConnectionHealth[] = [];
    const handle = await connectTelegram(await textAgent(), {
      token: "env:TEST_TG_TOKEN_T5",
      authorize: allowSender,
      leases,
      apiOrigin: "https://telegram.test",
      onStateChange: (health) => states.push(health),
      fetch: async (url, init) => {
        switch (telegramMethod(url)) {
          case "getMe":
            return Response.json({ ok: true, result: { id: 1, username: "prism_bot" } });
          case "getWebhookInfo":
            return Response.json({ ok: true, result: { url: "" } });
          case "getUpdates":
            polls += 1;
            // Two empty polls (the first renewal throws, the second succeeds), then a long poll.
            return polls <= 2 ? Response.json({ ok: true, result: [] }) : never(init?.signal);
          default:
            throw new Error(`unexpected ${telegramMethod(url)}`);
        }
      },
    });
    assert.equal(handle.health().state, "stopped", "a handle is stopped before start()");
    await handle.start();
    await until(() => polls >= 3);
    assert.deepEqual(
      states.map((health) => health.state),
      ["starting", "running", "degraded", "running"],
      "polling resumes after the backoff instead of ending",
    );
    assert.equal(states[2]?.lastError?.code, "ERR_PRISM_CHANNEL_LEASE");
    assert.equal(handle.health().state, "running");
    assert.equal(handle.health().lastError, undefined);
    await handle.close();
    assert.equal(handle.health().state, "stopped");
  });

  it("telegram_401_reports_stopped", async () => {
    process.env.TEST_TG_TOKEN_T5B = "123456:secret-token-t5b";
    const states: ChannelConnectionHealth[] = [];
    const handle = await connectTelegram(await textAgent(), {
      token: "env:TEST_TG_TOKEN_T5B",
      authorize: allowSender,
      apiOrigin: "https://telegram.test",
      onStateChange: (health) => states.push(health),
      fetch: async (url) => {
        switch (telegramMethod(url)) {
          case "getMe":
            return Response.json({ ok: true, result: { id: 1 } });
          case "getWebhookInfo":
            return Response.json({ ok: true, result: { url: "" } });
          case "getUpdates":
            return Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 });
          default:
            throw new Error(`unexpected ${telegramMethod(url)}`);
        }
      },
    });
    await handle.start();
    await until(() => handle.health().state === "stopped");
    const health = handle.health();
    assert.equal(health.lastError?.code, "ERR_PRISM_CHANNEL_AUTH");
    assert.match(health.lastError?.message ?? "", /HTTP 401/);
    assert.ok(!JSON.stringify(states).includes("secret-token-t5b"));
    assert.equal(states.at(-1)?.state, "stopped");
    // `close()` after the failure keeps the failure that stopped the receiver.
    await handle.close();
    assert.equal(handle.health().lastError?.code, "ERR_PRISM_CHANNEL_AUTH");
  });

  it("discord_reconnect_times_out_without_ready", async () => {
    const sockets: FakeGatewaySocket[] = [];
    const states: ChannelConnectionState[] = [];
    const gateway = createDiscordGateway({
      token: async () => "bot-token",
      intents: 0,
      gatewayUrl: async () => "wss://gateway.discord.test",
      webSocket: () => {
        const socket = new FakeGatewaySocket();
        sockets.push(socket);
        return socket;
      },
      onDispatch: () => undefined,
      maxFrameBytes: 1024 * 1024,
      reconnectBaseMs: 1,
      readyTimeoutMs: 40,
      random: () => 0.5,
      onStateChange: (state) => states.push(state),
    });
    const started = gateway.start();
    await until(() => sockets.length === 1);
    const first = sockets[0] as FakeGatewaySocket;
    first.frame({ op: 10, d: { heartbeat_interval: 60_000 } });
    first.frame({ op: 0, t: "READY", s: 1, d: { session_id: "sess-1", resume_gateway_url: "wss://resume.discord.test" } });
    await started;

    // The connection drops; the reconnect never sends Hello: it is dropped at the deadline and retried.
    first.close(4000);
    await until(() => sockets.length === 2);
    await until(() => sockets.length === 3, 2000);
    assert.equal(sockets[1]?.closed, 4000, "the silent reconnect is closed at the Hello/READY deadline");
    const third = sockets[2] as FakeGatewaySocket;
    third.frame({ op: 10, d: { heartbeat_interval: 60_000 } });
    third.frame({ op: 0, t: "RESUMED", s: 2, d: {} });
    await until(() => states.at(-1) === "running");
    assert.deepEqual(states.slice(0, 2), ["running", "degraded"]);

    // A fatal close after READY reports `stopped` with the close code.
    const reported: Array<{ code?: string; message?: string }> = [];
    const fatal = createDiscordGateway({
      token: async () => "bot-token",
      intents: 0,
      gatewayUrl: async () => "wss://gateway.discord.test",
      webSocket: () => {
        const socket = new FakeGatewaySocket();
        sockets.push(socket);
        return socket;
      },
      onDispatch: () => undefined,
      maxFrameBytes: 1024 * 1024,
      onStateChange: (state, error) => reported.push({ code: error?.code, message: `${state}:${error?.message ?? ""}` }),
    });
    const fatalStart = fatal.start();
    await until(() => sockets.length === 4);
    const fourth = sockets[3] as FakeGatewaySocket;
    fourth.frame({ op: 10, d: { heartbeat_interval: 60_000 } });
    fourth.frame({ op: 0, t: "READY", s: 1, d: { session_id: "sess-2" } });
    await fatalStart;
    fourth.close(4014);
    assert.deepEqual(reported.at(-1), {
      code: "ERR_PRISM_CHANNEL_DISCONNECTED",
      message: "stopped:Discord Gateway refused the connection (close 4014)",
    });
    gateway.stop();
    fatal.stop();
  });

  it("signal_disconnect_reports_degraded_then_running", async () => {
    const first = new FakeSignalSocket();
    const second = new FakeSignalSocket();
    let connections = 0;
    const states: ChannelConnectionState[] = [];
    const adapter = createSignalAdapter({
      connectionId: "signal-main",
      socketPath: "/run/prism/signal.sock",
      account: "+15550001111",
      signalCliVersion: SIGNAL_CLI_VERSION,
      policy: { acceptableUse: "operator_approved", gplDistribution: "operator_approved", termsVersion: "current" },
      checkpoints: createMemoryCheckpointStore(),
      leases: createMemoryLeaseStore(),
      cursorOwnership: { tenantId: "signal-service" },
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 2,
      connect: () => {
        const socket = connections++ === 0 ? first : second;
        socket.connect();
        return socket as never;
      },
      onReceiverState: (state) => states.push(state),
    });
    await adapter.start(() => ({ status: "accepted" }));
    first.destroy();
    await until(() => states.at(-1) === "running");
    assert.deepEqual(states, ["degraded", "running"]);
    await adapter.stop();
    assert.equal(states.at(-1), "stopped");
  });

  it("last_error_messages_pass_the_channel_redactor", () => {
    const seen: ChannelConnectionHealth[] = [];
    const tracker = createConnectionHealth({
      redactor: createChannelRedactor("tok-123456-secret"),
      onStateChange: (health) => {
        seen.push(health);
        throw new Error("a throwing listener is ignored");
      },
    });
    tracker.report("degraded", { code: "ERR_PRISM_CHANNEL_DISCONNECTED", message: "failed with tok-123456-secret in it" });
    tracker.report("degraded", { code: "ERR_PRISM_CHANNEL_DISCONNECTED", message: "failed with tok-123456-secret in it" });
    assert.equal(seen.length, 1, "a repeated report is not a change");
    assert.ok(!tracker.health().lastError?.message.includes("tok-123456-secret"));
  });
});

class FakeGatewaySocket implements DiscordSocket {
  readonly listeners = new Map<string, Array<(event: { data?: unknown; code?: number }) => void>>();
  closed: number | undefined;

  addEventListener(type: string, listener: (event: { data?: unknown; code?: number }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  frame(payload: unknown): void {
    for (const listener of this.listeners.get("message") ?? []) listener({ data: JSON.stringify(payload) });
  }

  send(): void {}

  close(code = 1000): void {
    if (this.closed !== undefined) return;
    this.closed = code;
    for (const listener of this.listeners.get("close") ?? []) listener({ code });
  }
}

type RpcRequest = { readonly id?: string; readonly method?: string };

class FakeSignalSocket extends Duplex {
  connect(): void {
    queueMicrotask(() => this.emit("connect"));
  }

  _read(): void {}

  _write(chunk: Buffer, _: BufferEncoding, callback: (error?: Error | null) => void): void {
    for (const line of chunk.toString("utf8").trim().split("\n")) {
      if (line.length === 0) continue;
      const request = JSON.parse(line) as RpcRequest;
      if (request.id !== undefined && (request.method === "subscribeReceive" || request.method === "unsubscribeReceive"))
        this.push(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: 0 })}\n`, "utf8"));
    }
    callback();
  }
}
