import { expect, test } from "bun:test";
import { serveAgent } from "../serve.js";
import { gatedAgent } from "./helpers.js";

// The gate, body reader and SSE parser are the host kit's (`kit/src/__tests__`); these check remote's use of them.

test("empty_allowed_hosts_denies and empty_allowed_origins_denies (HP-S5)", async () => {
  const agent = await gatedAgent({ gate: false }).build();
  // Today's `?.length` check let both through: an empty list turned the gate off.
  for (const [option, code, extra] of [
    [{ allowedHosts: [] }, "forbidden_host", { host: "evil.example" }],
    [{ allowedOrigins: [] }, "forbidden_origin", {}],
  ] as const) {
    const served = serveAgent(agent, { transport: { kind: "http", port: 0, ...option } });
    try {
      const response = await fetch(`${served.url}/rpc`, {
        method: "POST",
        headers: { authorization: `Bearer ${served.token}`, ...extra },
        body: "{}",
      });
      expect(response.status).toBe(403);
      expect(await response.text()).toContain(code);
    } finally {
      await served.close();
    }
  }
  await agent.dispose();
});

test("the event stream sends keep-alives and refuses an oversized POST by Content-Length", async () => {
  const agent = await gatedAgent({ gate: false }).build();
  const served = serveAgent(agent, { transport: { kind: "http", port: 0, maxRequestBytes: 1024 }, limits: { keepAliveMs: 20 } });
  try {
    const stream = await fetch(`${served.url}/events`, { headers: { authorization: `Bearer ${served.token}` } });
    const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
    let text = "";
    while (!text.includes(": keep-alive")) text += new TextDecoder().decode((await reader.read()).value);
    expect(text).toStartWith(": connected\n\n");
    await reader.cancel();
    const connection = stream.headers.get("x-prism-connection") ?? "";
    const response = await fetch(`${served.url}/rpc?connection=${connection}`, {
      method: "POST",
      headers: { authorization: `Bearer ${served.token}`, "content-length": "4096" },
      body: "x".repeat(4096),
    });
    expect(response.status).toBe(413);
  } finally {
    await served.close();
    await agent.dispose();
  }
});
