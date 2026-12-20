import { expect, test } from "bun:test";
import { BodyReadError, readBoundedBody } from "../body.js";

const reason = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(BodyReadError);
    return (error as BodyReadError).reason;
  }
  return undefined;
};

test("body_reader_refuses_by_content_length_without_reading", async () => {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(10));
      controller.close();
    },
  });
  const request = new Request("http://local", {
    method: "POST",
    body,
    headers: { "content-length": "2048" },
    duplex: "half",
  } as RequestInit);
  expect(await reason(readBoundedBody(request, 1024))).toBe("too_large");
  expect(pulled).toBeLessThanOrEqual(1); // the stream's own start-up pull at most; the reader never read
});

test("reads up to the cap, cancels the stream past it", async () => {
  expect(new TextDecoder().decode(await readBoundedBody(new Request("http://local", { method: "POST", body: "hello" }), 5))).toBe("hello");
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(600));
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request("http://local", { method: "POST", body, duplex: "half" } as RequestInit);
  expect(await reason(readBoundedBody(request, 1024))).toBe("too_large");
  expect(cancelled).toBe(true);
});

test("a missing body and an abort have their own reasons", async () => {
  expect(await reason(readBoundedBody(new Request("http://local"), 10))).toBe("missing");
  const controller = new AbortController();
  const body = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
  const reading = readBoundedBody(
    new Request("http://local", { method: "POST", body, duplex: "half" } as RequestInit),
    10,
    controller.signal,
  );
  controller.abort(new Error("gone"));
  expect(await reason(reading)).toBe("aborted");
  expect(await reason(readBoundedBody(new Request("http://local", { method: "POST", body: "x" }), 10, controller.signal))).toBe("aborted");
});
