import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { isRecord as providerKitIsRecord } from "../provider-kit/index.js";
import { asRecord, clipUtf8, delay, errorMessage, ignore, isRecord, utf8ByteLength } from "../util/index.js";

const bytes = (text: string) => new TextEncoder().encode(text).length;

describe("@arnilo/prism/util", () => {
  it("error_message_table", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const rows: ReadonlyArray<readonly [unknown, string]> = [
      [new Error("boom"), "boom"],
      [new Error(""), ""],
      [new TypeError("typed"), "typed"],
      ["plain", "plain"],
      [{ message: "from field" }, "from field"],
      [{ message: 42 }, "[object Object]"],
      [null, "null"],
      [undefined, "undefined"],
      [42, "42"],
      [cyclic, "[object Object]"],
      [Object.create(null), "[object Object]"],
      [
        {
          toString() {
            throw new Error("no");
          },
        },
        "[object Object]",
      ],
      [
        Object.defineProperty({}, "message", {
          get() {
            throw new Error("getter");
          },
        }),
        "[object Object]",
      ],
    ];
    for (const [input, expected] of rows) assert.equal(errorMessage(input), expected);
  });

  it("is_record_rejects_arrays_and_null", () => {
    for (const value of [null, undefined, [], [1], "x", 1, true, () => {}]) {
      assert.equal(isRecord(value), false, String(value));
      assert.equal(asRecord(value), undefined);
    }
    const record = { a: 1 };
    assert.equal(isRecord(record), true);
    assert.equal(isRecord(Object.create(null)), true);
    assert.equal(asRecord(record), record);
  });

  it("utf8_byte_length_counts_encoded_bytes", () => {
    for (const text of ["", "abc", "é", "€", "😀", "a😀b", "\uD800", "x\uDC00y"]) assert.equal(utf8ByteLength(text), bytes(text), text);
  });

  it("clip_utf8_never_splits_a_code_point_and_never_exceeds_max_bytes", () => {
    assert.equal(clipUtf8("hello", 10), "hello");
    assert.equal(clipUtf8("hello", 3), "hel");
    assert.equal(clipUtf8("hello", 0), "");
    // A surrogate pair (4 bytes) at the cut is kept whole or dropped whole.
    assert.equal(clipUtf8("ab😀", 5), "ab");
    assert.equal(clipUtf8("ab😀", 6), "ab😀");
    // A 3-byte character at the cut.
    assert.equal(clipUtf8("a€b", 2), "a");
    assert.equal(clipUtf8("a€b", 4), "a€");
    const text = "x😀é€\uD800y".repeat(20);
    for (let max = 0; max <= bytes(text) + 2; max++) {
      const out = clipUtf8(text, max);
      assert.ok(bytes(out) <= max, `max ${max}`);
      assert.ok(text.startsWith(out));
      assert.equal(out.endsWith("\uD83D"), false, `split pair at ${max}`); // 😀's high surrogate
    }
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => clipUtf8("x", bad), RangeError);
  });

  it("delay_rejects_with_abort_reason_and_clears_timer", async () => {
    await delay(1);
    await delay(1, new AbortController().signal);

    const reason = new Error("stop");
    const before = new AbortController();
    before.abort(reason);
    await assert.rejects(delay(10_000, before.signal), (error) => error === reason);

    const during = new AbortController();
    const started = Date.now();
    const pending = delay(10_000, during.signal);
    during.abort(reason);
    await assert.rejects(pending, (error) => error === reason);
    assert.ok(Date.now() - started < 1_000, "abort settles at once");

    // The timer is cleared: a resolved wait leaves no listener, an aborted one leaves no timer.
    const realClear = globalThis.clearTimeout;
    let cleared = 0;
    globalThis.clearTimeout = ((id?: Parameters<typeof clearTimeout>[0]) => {
      cleared += 1;
      realClear(id);
    }) as typeof clearTimeout;
    try {
      const controller = new AbortController();
      const wait = delay(10_000, controller.signal);
      controller.abort(reason);
      await wait.catch(() => undefined);
    } finally {
      globalThis.clearTimeout = realClear;
    }
    assert.equal(cleared, 1);
  });

  it("ignore_drops_the_error_and_resolves_undefined", async () => {
    const handler = ignore("the test drops this on purpose");
    assert.equal(handler(new Error("boom")), undefined);
    assert.equal(await Promise.reject(new Error("boom")).catch(ignore("rejection is expected here")), undefined);
    const kept: number | undefined = await Promise.resolve(7).catch(ignore("never rejects"));
    assert.equal(kept, 7);
    try {
      throw new Error("boom");
    } catch (error) {
      assert.equal(ignore("the catch-clause form")(error), undefined);
    }
  });

  it("provider_kit_is_record_is_the_util_function", () => {
    assert.equal(providerKitIsRecord, isRecord);
  });
});
