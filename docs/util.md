# Util

`@arnilo/prism/util` holds small helpers the kernel and its packages share instead of keeping their own copies. The root entry does not re-export them.

```ts
import { asRecord, clipUtf8, delay, errorMessage, ignore, isRecord, utf8ByteLength } from "@arnilo/prism/util";
```

Every helper costs O(input) and has no dependency beyond the runtime.

## errorMessage

`errorMessage(error: unknown): string` gives the message of a caught value:

- an `Error` gives its `message`, even when that is `""`
- otherwise an object with a string `message` field gives that field
- otherwise `String(value)`: `null` gives `"null"`, `undefined` gives `"undefined"`

It never throws. A value `String()` cannot convert, such as `Object.create(null)` or an object whose `toString` throws, gives `"[object Object]"`. A `message` getter that throws is skipped the same way.

The message is not redacted. Pass it through your redactor before it reaches a log, an event or a reply.

## ignore

`ignore(reason: string): (error: unknown) => undefined` returns a rejection handler that drops the error on purpose. The `reason` is a short literal saying why dropping is correct at that site: a best-effort cleanup, an expected failure with a fallback, or a promise whose failure the caller already sees.

```ts
await rm(tempDir, { recursive: true, force: true }).catch(ignore("temp dir cleanup is best effort"));
const info = await stat(path).catch(ignore("an absent file means no cached state")); // Stats | undefined

try {
  await socket.close();
} catch (error) {
  ignore("the socket may already be closed")(error);
}
```

The handler returns `undefined`, so `.catch(ignore(…))` on a `Promise<T>` gives `Promise<T | undefined>`.

`ignore` does nothing with the reason at run time: it is there for the reader and for `grep`. The repository's `scripts/no-bare-swallow.test.mjs` gate refuses a bare `.catch(() => {})`, `.catch(() => undefined)`, `.catch(() => null)` or empty `catch {}` outside tests, so every dropped error in the first-party packages carries one. An error a caller needs to know about is surfaced instead, not ignored.

## isRecord and asRecord

`isRecord(value: unknown): value is Record<string, unknown>` is true for a non-null, non-array object. Arrays, `null`, functions and primitives are false. An object with a `null` prototype is a record.

`asRecord(value: unknown): Record<string, unknown> | undefined` returns the value when `isRecord` is true, and `undefined` otherwise.

`isRecord` from `@arnilo/prism/provider-kit` is the same function.

## utf8ByteLength

`utf8ByteLength(text: string): number` is the number of bytes `text` takes in UTF-8, counted without encoding it. A lone surrogate counts as 3 bytes, the size of the U+FFFD it encodes to.

It takes a string only. To size a JSON value, stringify it first.

## clipUtf8

`clipUtf8(text: string, maxBytes: number): string` returns the longest prefix of `text` that fits in `maxBytes` UTF-8 bytes.

- The result is never longer than `maxBytes` bytes.
- The cut never splits a code point: a surrogate pair is kept whole or dropped whole.
- No marker is added. A caller that wants one, such as `"…"`, reserves its bytes and appends it.
- A negative, fractional, `NaN` or infinite `maxBytes` throws `RangeError`.

Cost is O(`maxBytes`), not O(`text.length`).

```ts
clipUtf8("ab😀", 5); // "ab"   (the emoji is 4 bytes and does not fit)
clipUtf8("ab😀", 6); // "ab😀"
```

## delay

`delay(ms: number, signal?: AbortSignal): Promise<void>` resolves after `ms` milliseconds.

With a `signal`, it rejects with `signal.reason`:

- at once, when the signal is already aborted
- as soon as the signal aborts during the wait

The timer is cleared on abort, and the abort listener is removed when the wait ends.

## What is not here

- Clipping by character with a marker: the copies in the tree disagree on the marker text and on whether it fits inside the limit, so each keeps its own.
- Canonical JSON: the copies disagree on cycles, `undefined`, non-finite numbers and key order, and several feed persisted hashes, so changing one changes stored data.
