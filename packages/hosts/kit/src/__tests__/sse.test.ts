import { expect, test } from "bun:test";
import { createSseWriter, encodeSseFrame, parseSseStream, SseFrameTooLargeError } from "../sse.js";

const decoder = new TextDecoder();

/** Counts the bytes each `indexOf` call looks at, so a test can tell a linear scan from a rescan. */
class CountingBytes extends Uint8Array {
  static scanned = 0;
  override indexOf(value: number, from = 0): number {
    const found = super.indexOf(value, from);
    CountingBytes.scanned += (found === -1 ? this.length : found + 1) - from;
    return found;
  }
}

function streamOf(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>, maxFrameBytes: number) {
  const frames = [];
  for await (const frame of parseSseStream(stream, { maxFrameBytes })) frames.push(frame);
  return frames;
}

test("sse_parser_scans_each_byte_once: one 8 MiB frame in 64 KiB chunks", async () => {
  const size = 8 * 1024 * 1024;
  const text = new TextEncoder().encode(`data: ${"x".repeat(size)}\n\n`);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < text.length; offset += 64 * 1024) {
    const slice = text.subarray(offset, offset + 64 * 1024);
    const chunk = new CountingBytes(slice.length);
    chunk.set(slice);
    chunks.push(chunk);
  }
  CountingBytes.scanned = 0;
  const frames = await collect(streamOf(chunks), size);
  expect(frames).toHaveLength(1);
  expect(frames[0]?.data.length).toBe(size);
  // Linear: every byte is looked at once (a rescan of the growing buffer would be ~64x this).
  expect(CountingBytes.scanned).toBeLessThanOrEqual(text.length);
});

test("parser fields: event, id, multi-line data, comments, CRLF, frames split across chunks", async () => {
  const wire = ': hello\r\nevent: agent\r\nid: 7\r\ndata: a\r\ndata: b\r\n\r\ndata: {"x":1}\n\nevent: lone\n\n';
  const bytes = new TextEncoder().encode(wire);
  const chunks = [...bytes].map((byte) => Uint8Array.of(byte));
  expect(await collect(streamOf(chunks), 1024)).toEqual([{ event: "agent", id: "7", data: "a\nb" }, { data: '{"x":1}' }]);
});

test("parser refuses frames over maxFrameBytes, terminated or not", async () => {
  const over = new TextEncoder().encode(`data: ${"x".repeat(2000)}\n\n`);
  await expect(collect(streamOf([over]), 1024)).rejects.toBeInstanceOf(SseFrameTooLargeError);
  const unterminated = new TextEncoder().encode("x".repeat(5000));
  await expect(collect(streamOf([unterminated]), 1024)).rejects.toBeInstanceOf(SseFrameTooLargeError);
  const manyLines = new TextEncoder().encode(`${"data: xxxxxxxxxx\n".repeat(100)}\n`);
  await expect(collect(streamOf([manyLines]), 512)).rejects.toBeInstanceOf(SseFrameTooLargeError);
});

test("encodeSseFrame writes one data line per line and keeps fields single-line", () => {
  expect(decoder.decode(encodeSseFrame({ event: "a\nb", id: "1", data: "x\ny" }))).toBe("event: a b\nid: 1\ndata: x\ndata: y\n\n");
  expect(decoder.decode(encodeSseFrame("plain"))).toBe("data: plain\n\n");
});

test("sse_writer_waits_on_backpressure_and_sends_keep_alives", async () => {
  const writer = createSseWriter({ highWaterMark: 2, keepAliveMs: 0, maxStalledMs: 10_000 });
  const reader = writer.stream.getReader();
  expect(await writer.write("1")).toBe(true);
  expect(await writer.write("2")).toBe(true);
  let third = false;
  const pending = writer.write("3").then((ok) => {
    third = ok;
  });
  await Bun.sleep(20);
  expect(third).toBe(false); // waiting, not dropped and not closed
  expect(writer.closed).toBe(false);
  expect(decoder.decode((await reader.read()).value)).toBe("data: 1\n\n");
  await pending;
  expect(third).toBe(true);
  expect(decoder.decode((await reader.read()).value)).toBe("data: 2\n\n");
  expect(decoder.decode((await reader.read()).value)).toBe("data: 3\n\n");
  await writer.close();
  expect((await reader.read()).done).toBe(true);

  const idle = createSseWriter({ keepAliveMs: 15, openComment: "connected" });
  const idleReader = idle.stream.getReader();
  expect(decoder.decode((await idleReader.read()).value)).toBe(": connected\n\n");
  expect(decoder.decode((await idleReader.read()).value)).toBe(": keep-alive\n\n");
  await idle.close();
});

test("a write that stalls past maxStalledMs closes the stream", async () => {
  let ended = 0;
  const writer = createSseWriter({ highWaterMark: 1, keepAliveMs: 0, maxStalledMs: 20, onClose: () => void (ended += 1) });
  expect(await writer.write("1")).toBe(true);
  expect(await writer.write("2")).toBe(false);
  expect(writer.closed).toBe(true);
  expect(await writer.write("3")).toBe(false);
  expect(ended).toBe(1);
});

test("pull mode reads the source only as the client reads, writes onError's frame, and ends the source on cancel", async () => {
  let produced = 0;
  let returned = false;
  async function* source() {
    try {
      for (;;) {
        produced += 1;
        yield { data: String(produced) };
      }
    } finally {
      returned = true;
    }
  }
  const writer = createSseWriter({ source: source(), keepAliveMs: 0 });
  const reader = writer.stream.getReader();
  expect(decoder.decode((await reader.read()).value)).toBe("data: 1\n\n");
  await Bun.sleep(5);
  expect(produced).toBeLessThanOrEqual(2);
  await reader.cancel();
  expect(returned).toBe(true);

  async function* failing() {
    yield "ok";
    throw new Error("source broke");
  }
  const failed = createSseWriter({ source: failing(), keepAliveMs: 0, onError: () => ({ event: "error", data: "failed" }) });
  expect(await new Response(failed.stream).text()).toBe("data: ok\n\nevent: error\ndata: failed\n\n");
});

test("pull mode: an abort with no pull in progress ends the stream and runs onClose", async () => {
  const controller = new AbortController();
  let closed = 0;
  const writer = createSseWriter({
    source: (async function* () {
      yield "first";
      await new Promise(() => {});
    })(),
    keepAliveMs: 0,
    signal: controller.signal,
    onClose: () => void (closed += 1),
  });
  const reader = writer.stream.getReader();
  expect(decoder.decode((await reader.read()).value)).toBe("data: first\n\n");
  controller.abort();
  await Bun.sleep(5);
  expect(closed).toBe(1);
});
