import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/server";
import { createPrismMcpWebHandler } from "../server.js";
import type { CreatePrismMcpWebHandlerOptions, PrismMcpWebHandler } from "../types.js";

// Plan 262 Task 6 (HP-10): an event stream holds its request slot, timeout and session until its body ends.

const ORIGIN = "https://example.test";
const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()?.close();
});

async function statefulHandler(options: CreatePrismMcpWebHandlerOptions): Promise<PrismMcpWebHandler> {
  let next = 0;
  const handler = await createPrismMcpWebHandler(() => new McpServer({ name: "streams", version: "1.0.0" }, { capabilities: {} }), {
    allowedOrigins: [ORIGIN],
    sessionIdGenerator: () => `mcp-${++next}`,
    resolveIdentity: () => ({ id: "principal-1" }),
    ...options,
  });
  open.push(handler);
  return handler;
}

function post(sessionId: string | undefined, body: unknown): Request {
  return new Request("http://127.0.0.1/mcp", {
    method: "POST",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
}

/** A 2025-era session: `initialize`, then `notifications/initialized`. */
async function initialize(handler: PrismMcpWebHandler): Promise<string> {
  const response = await handler(
    post(undefined, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "streams-client", version: "1.0.0" } },
    }),
  );
  assert.equal(response.status, 200);
  const sessionId = response.headers.get("mcp-session-id");
  assert.ok(sessionId);
  await response.text();
  assert.equal((await handler(post(sessionId, { jsonrpc: "2.0", method: "notifications/initialized" }))).status, 202);
  return sessionId;
}

/** The session's standalone GET event stream; the body is left open until the caller reads or cancels it. */
async function eventStream(handler: PrismMcpWebHandler, sessionId: string): Promise<Response> {
  const response = await handler(
    new Request("http://127.0.0.1/mcp", {
      method: "GET",
      headers: { origin: ORIGIN, accept: "text/event-stream", "mcp-protocol-version": "2025-06-18", "mcp-session-id": sessionId },
    }),
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  return response;
}

const ping = (handler: PrismMcpWebHandler, sessionId: string) => handler(post(sessionId, { jsonrpc: "2.0", id: 9, method: "ping" }));

describe("MCP event streams", () => {
  it("event_streams_count_against_concurrency_until_they_end (HP-10)", async () => {
    const handler = await statefulHandler({ maxConcurrentRequests: 4 });
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) ids.push(await initialize(handler));
    const streams: Response[] = [];
    for (const id of ids.slice(0, 4)) streams.push(await eventStream(handler, id));

    // Four open streams fill the four slots: the fifth stream (and any other request) is refused.
    const fifth = await handler(
      new Request("http://127.0.0.1/mcp", {
        method: "GET",
        headers: { origin: ORIGIN, accept: "text/event-stream", "mcp-protocol-version": "2025-06-18", "mcp-session-id": ids[4] as string },
      }),
    );
    assert.equal(fifth.status, 503);
    assert.equal((await ping(handler, ids[0] as string)).status, 503);

    // A client that cancels its stream gives its slot back.
    await streams[0]?.body?.cancel();
    assert.equal((await ping(handler, ids[0] as string)).status, 200);
    streams[4] = await eventStream(handler, ids[4] as string);
    for (const stream of streams.slice(1)) await stream.body?.cancel();
  });

  it("event_stream_past_timeout_is_ended", async () => {
    const handler = await statefulHandler({ maxConcurrentRequests: 1, requestTimeoutMs: 100 });
    const sessionId = await initialize(handler);
    const stream = await eventStream(handler, sessionId);
    const started = Date.now();
    const reader = stream.body?.getReader();
    assert.ok(reader);
    while (!(await reader.read()).done) {}
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 50 && elapsed < 2_000, `the stream ended at the request timeout (${elapsed} ms)`);
    assert.equal((await ping(handler, sessionId)).status, 200, "the ended stream released its slot");
  });

  it("an_open_stream_keeps_its_session_from_idle_expiry", async () => {
    const handler = await statefulHandler({ idleSessionMs: 50 });
    const sessionId = await initialize(handler);
    const stream = await eventStream(handler, sessionId);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal((await ping(handler, sessionId)).status, 200, "the streaming session was in use, not idle");
    await stream.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal((await ping(handler, sessionId)).status, 404, "once the stream ended the session idled out");
  });
});
