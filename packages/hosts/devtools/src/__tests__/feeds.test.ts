import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, providerDone, providerTextDelta } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { serveDevtools } from "../index.js";

/** Reads until `text` contains `needle`, or fails after a bounded wait. */
async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string, seen = ""): Promise<string> {
  const decoder = new TextDecoder();
  let text = seen;
  const deadline = Date.now() + 5000;
  while (!text.includes(needle)) {
    if (Date.now() > deadline) throw new Error(`feed did not carry ${needle}; got: ${text}`);
    const { value, done } = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`feed stalled before ${needle}; got: ${text}`)), 5000)),
    ]);
    if (done) throw new Error(`feed ended before ${needle}; got: ${text}`);
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

function streamOf(response: Response): ReadableStreamDefaultReader<Uint8Array> {
  assert.ok(response.body, "an event stream has a body");
  return response.body.getReader();
}

describe("devtools event feeds (HP-11)", () => {
  it("one_client_disconnect_does_not_end_other_feeds", async () => {
    const agent = await createAgent({
      model: { provider: "mock", model: "offline" },
      packages: [mockProvider([[providerTextDelta("ok"), providerDone()]])],
    });
    const devtools = serveDevtools(agent, { port: 0, keepAliveMs: 0 });
    try {
      const first = new AbortController();
      const one = streamOf(await fetch(`${devtools.url}/api/events`, { signal: first.signal }));
      const two = streamOf(await fetch(`${devtools.url}/api/events`));
      await readUntil(one, ": connected");
      const seen = await readUntil(two, ": connected");

      first.abort();
      await one.cancel().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 50));

      // The agent feed carries session.opened; the second client still receives it.
      const session = await agent.session({ id: "after-abort", create: true });
      const text = await readUntil(two, "after-abort", seen);
      assert.match(text, /event: agent/);
      await session.close();
      await two.cancel().catch(() => undefined);
    } finally {
      await devtools.close();
      await agent.dispose();
    }
  });
});
