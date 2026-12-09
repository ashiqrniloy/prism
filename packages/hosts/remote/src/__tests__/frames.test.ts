import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@arnilo/prism";
import { connectAgent, createDispatcher, createMemoryTransportPair, RemoteError, type RemoteLimitOptions, serveAgent } from "../index.js";
import type { RemoteCapabilities } from "../protocol.js";
import { connectProxy, gatedAgent, until } from "./helpers.js";

/** Plan 247 Task 6 (HP-03): every frame fits the bound, an oversized event becomes a notice, and `run.settled` always arrives. */

type Note = { method: string; params: JsonObject };

/** A scripted client over a memory pair: records every notification in order. */
async function rawClient(
  reply: string,
  options: { server?: RemoteLimitOptions; client?: RemoteLimitOptions; capabilities?: RemoteCapabilities } = {},
) {
  const agent = await gatedAgent({ gate: false, text: reply }).build();
  const [a, b] = createMemoryTransportPair();
  const served = serveAgent(agent, { transport: a, ...(options.server ? { limits: options.server } : {}) });
  const notes: Note[] = [];
  const record = (method: string) => (params: JsonObject) => void notes.push({ method, params });
  const client = createDispatcher({
    transport: b,
    role: "client",
    capabilities: options.capabilities ?? {},
    ...(options.client ? { limits: options.client } : {}),
    notifications: {
      "run.event": record("run.event"),
      "run.event.omitted": record("run.event.omitted"),
      "run.settled": record("run.settled"),
    },
  });
  await client.initialize();
  const run = async () => {
    const { sessionId } = (await client.request("sessions.open", {})) as { sessionId: string };
    await client.request("run", { sessionId, input: "go" });
    await until(() => notes.some((note) => note.method === "run.settled"));
    return (notes.find((note) => note.method === "run.settled")?.params.result ?? {}) as JsonObject;
  };
  const close = async () => {
    await client.close();
    await served.close();
    await agent.dispose();
  };
  return { notes, run, close, client };
}

const omittedTypes = (notes: readonly Note[]) => notes.filter((n) => n.method === "run.event.omitted").map((n) => n.params.type);

describe("remote frame bound (plan 247 Task 6)", () => {
  test("stdio_oversized_event_still_settles", async () => {
    const agent = await gatedAgent({ gate: false, text: "x".repeat(6000) }).build();
    const lines: string[] = [];
    const inbox: string[] = [];
    let wake: (() => void) | undefined;
    const input = (async function* () {
      for (;;) {
        while (inbox.length) yield inbox.shift() as string;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    })();
    const feed = (frame: JsonObject) => {
      inbox.push(`${JSON.stringify(frame)}\n`);
      wake?.();
    };
    const output = {
      write(chunk: string, cb?: (error?: Error | null) => void) {
        lines.push(chunk);
        cb?.();
        return true;
      },
    };
    const served = serveAgent(agent, { transport: { kind: "stdio", input, output }, limits: { maxFrameBytes: 4096 } });
    try {
      const frames = () => lines.map((line) => JSON.parse(line) as JsonObject & { params?: JsonObject });
      feed({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocol: "prism.remote/1", capabilities: {} } });
      feed({ jsonrpc: "2.0", id: 2, method: "sessions.open", params: {} });
      await until(() => frames().some((f) => f.id === 2));
      const sessionId = (frames().find((f) => f.id === 2)?.result as { sessionId: string } | undefined)?.sessionId;
      feed({ jsonrpc: "2.0", id: 3, method: "run", params: { sessionId: sessionId ?? "", input: "go" } });
      await until(() => frames().some((f) => f.method === "run.settled"));
      expect(lines.every((line) => Buffer.byteLength(line) <= 4097)).toBe(true);
      const omitted = frames().filter((f) => f.method === "run.event.omitted");
      expect(omitted.map((f) => f.params?.type)).toContain("message.completed");
      expect(omitted.every((f) => typeof f.params?.bytes === "number" && (f.params.bytes as number) > 4096)).toBe(true);
      const result = frames().find((f) => f.method === "run.settled")?.params?.result as JsonObject;
      expect(result.status).toBe("completed");
      expect(result.truncated).toBe(true);
      expect(result.message).toBeUndefined();
    } finally {
      await served.close();
      await agent.dispose();
    }
  });

  test("websocket_300kb_reply_settles", async () => {
    const reply = "y".repeat(300_000);
    const agent = await gatedAgent({ gate: false, text: reply }).build();
    const served = serveAgent(agent, { transport: { kind: "websocket", port: 0 } });
    try {
      const proxy = await connectAgent({ kind: "websocket", url: served.url ?? "", token: served.token ?? "" });
      try {
        const result = await (await proxy.session()).run("go");
        expect(result.status).toBe("completed");
        expect(result.text).toBe(reply);
        expect(result.messages.at(-1)?.role).toBe("assistant");
      } finally {
        await proxy.dispose();
      }
    } finally {
      await served.close();
      await agent.dispose();
    }
  });

  test("sse_oversized_event_still_settles", async () => {
    const agent = await gatedAgent({ gate: false, text: "z".repeat(6000) }).build();
    const served = serveAgent(agent, { transport: { kind: "http", port: 0 }, limits: { maxFrameBytes: 4096 } });
    try {
      const proxy = await connectAgent({ kind: "http", url: served.url ?? "", token: served.token ?? "" });
      try {
        const result = (await (await proxy.session()).run("go")) as { status: string; truncated?: boolean; text: string };
        expect(result.status).toBe("completed");
        expect(result.truncated).toBe(true);
        expect(result.text).toBe("");
      } finally {
        await proxy.dispose();
      }
    } finally {
      await served.close();
      await agent.dispose();
    }
  });

  test("compact_settled_carries_message_once", async () => {
    const client = await rawClient("hello there", { capabilities: { "settled.compact": true } });
    try {
      const result = await client.run();
      expect(result.status).toBe("completed");
      expect(result.message).toBeDefined();
      for (const key of ["text", "content", "messages"]) expect(result[key]).toBeUndefined();
      expect(client.client.capabilities["settled.compact"]).toBe(true);
    } finally {
      await client.close();
    }
    // The `connectAgent` client offers `settled.compact` and rebuilds the full result.
    const agent = await gatedAgent({ gate: false, text: "hello there" }).build();
    const { proxy, served } = await connectProxy(agent, undefined);
    try {
      const inspection = proxy.inspect() as unknown as { remote: { capabilities: RemoteCapabilities } };
      expect(inspection.remote.capabilities["settled.compact"]).toBe(true);
      const result = await (await proxy.session()).run("go");
      expect(result.text).toBe("hello there");
      expect(result.content).toEqual(result.message?.content ?? []);
      expect(result.messages.map((m) => m.role)).toEqual(["assistant"]);
    } finally {
      await proxy.dispose();
      await served.close();
      await agent.dispose();
    }
  });

  test("old_client_gets_full_result_when_it_fits", async () => {
    const client = await rawClient("hello there");
    try {
      const result = await client.run();
      expect(result.text).toBe("hello there");
      expect(result.content).toBeDefined();
      expect(result.message).toBeDefined();
      expect((result.messages as unknown[]).length).toBe(1);
      expect(omittedTypes(client.notes)).toEqual([]);
    } finally {
      await client.close();
    }
  });

  test("settled_without_message_when_final_message_exceeds_bound", async () => {
    const client = await rawClient("w".repeat(6000), { server: { maxFrameBytes: 4096 } });
    try {
      const result = await client.run();
      expect(result.status).toBe("completed");
      expect(result.truncated).toBe(true);
      expect(result.message).toBeUndefined();
      expect(omittedTypes(client.notes)).toContain("message.completed");
      // Forwarding went on after the omitted events.
      expect(client.notes.filter((n) => n.method === "run.event").map((n) => (n.params.event as JsonObject).type)).toContain(
        "run.completed",
      );
    } finally {
      await client.close();
    }
    // A final message that fits only without the duplicates gets the compact form.
    const compact = await rawClient("v".repeat(1500), { server: { maxFrameBytes: 4096 } });
    try {
      const result = await compact.run();
      expect(result.message).toBeDefined();
      expect(result.text).toBeUndefined();
      expect(result.truncated).toBeUndefined();
    } finally {
      await compact.close();
    }
  });

  test("client_limit_lowers_server_bound", async () => {
    const lowered = await rawClient("u".repeat(6000), { client: { maxFrameBytes: 4096 } });
    try {
      const result = await lowered.run();
      expect(result.truncated).toBe(true);
      expect(omittedTypes(lowered.notes)).toContain("message.completed");
    } finally {
      await lowered.close();
    }
    // A larger announced limit never raises the server's own bound.
    const raised = await rawClient("u".repeat(6000), { server: { maxFrameBytes: 4096 }, client: { maxFrameBytes: 1024 * 1024 } });
    try {
      expect((await raised.run()).truncated).toBe(true);
    } finally {
      await raised.close();
    }
    // An announced limit below the minimum is refused.
    const agent = await gatedAgent({ gate: false }).build();
    const [a, b] = createMemoryTransportPair();
    const served = serveAgent(agent, { transport: a });
    const raw = createDispatcher({ transport: b, role: "client" });
    try {
      const error = await raw.request("initialize", { protocol: "prism.remote/1", maxFrameBytes: 10 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RemoteError);
      expect((error as RemoteError).code).toBe("invalid_params");
    } finally {
      await raw.close();
      await served.close();
      await agent.dispose();
    }
  });
});
