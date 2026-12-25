import { ignore } from "@arnilo/prism/util";

/** One server-sent event. `data` may hold newlines; each line is sent as its own `data:` field. */
export interface SseFrame {
  readonly data: string;
  readonly event?: string;
  readonly id?: string;
}

export const SSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store",
  "x-accel-buffering": "no",
});

export const DEFAULT_SSE_KEEP_ALIVE_MS = 15_000;
export const DEFAULT_SSE_HIGH_WATER_MARK = 64;
export const DEFAULT_SSE_MAX_STALLED_MS = 30_000;

interface SseWriterCommon {
  /** A `: keep-alive` comment after this many idle milliseconds. `0` sends none. Default 15,000. */
  readonly keepAliveMs?: number;
  /** A comment written before the first frame, for example `connected`. */
  readonly openComment?: string;
  /** Aborting it ends the stream (pull mode: after a pull in progress settles). */
  readonly signal?: AbortSignal;
  /**
   * Runs once when the stream ends for any reason: source done, close, cancel, stall, abort. `sourceEnded`
   * settles when a pull-mode source has finished ending; a source with a read in flight is not waited for,
   * so `onClose` must wake whatever that read waits on, or await `sourceEnded` itself.
   */
  readonly onClose?: (sourceEnded: Promise<void>) => void | Promise<void>;
}

/** Push mode: the host calls `write`, which waits while the client's buffer is full. */
export interface SsePushOptions extends SseWriterCommon {
  readonly source?: undefined;
  /** Frames the stream buffers before `write` waits. Default 64. */
  readonly highWaterMark?: number;
  /** A `write` that waited this long for the client closes the stream and returns `false`. Default 30,000. */
  readonly maxStalledMs?: number;
}

/** Pull mode: the stream reads `source` as fast as the client reads the response. */
export interface SsePullOptions extends SseWriterCommon {
  readonly source: AsyncIterable<SseFrame | string>;
  /** A frame written when `source` throws, before the stream closes. Default: none. */
  readonly onError?: (error: unknown) => SseFrame | string | undefined;
}

export interface SseWriter {
  /** The `text/event-stream` body. */
  readonly stream: ReadableStream<Uint8Array>;
  /** A response around `stream` with `SSE_HEADERS` plus `headers`. */
  response(init?: { readonly status?: number; readonly headers?: Readonly<Record<string, string>> }): Response;
  /** Push mode: writes one frame in order; `false` once the stream is closed (or closed by this call's stall). */
  write(frame: SseFrame | string): Promise<boolean>;
  /** Writes an SSE comment line. Skipped while the client's buffer is full. */
  comment(text: string): void;
  /** Ends the stream. Idempotent. */
  close(): Promise<void>;
  readonly closed: boolean;
}

const encoder = new TextEncoder();

/** Encodes one SSE frame: `event:` / `id:` fields, one `data:` line per data line, then a blank line. */
export function encodeSseFrame(frame: SseFrame | string): Uint8Array {
  const value = typeof frame === "string" ? { data: frame } : frame;
  let text = "";
  if (value.event !== undefined) text += `event: ${singleLine(value.event)}\n`;
  if (value.id !== undefined) text += `id: ${singleLine(value.id)}\n`;
  for (const line of value.data.split(/\r\n|\r|\n/)) text += `data: ${line}\n`;
  return encoder.encode(`${text}\n`);
}

/**
 * A server-sent-events body. Push mode (`write`) waits on backpressure instead of dropping or closing,
 * and closes the stream when one write waits longer than `maxStalledMs`. Pull mode reads `source` only
 * when the client has room. Both send a keep-alive comment after `keepAliveMs` of idle time.
 */
export function createSseWriter(options: SsePushOptions | SsePullOptions = {}): SseWriter {
  const keepAliveMs = options.keepAliveMs ?? DEFAULT_SSE_KEEP_ALIVE_MS;
  if (!Number.isSafeInteger(keepAliveMs) || keepAliveMs < 0) throw new RangeError("keepAliveMs must be a non-negative safe integer");
  const pull = options.source !== undefined;
  const highWaterMark = pull ? 1 : ((options as SsePushOptions).highWaterMark ?? DEFAULT_SSE_HIGH_WATER_MARK);
  const maxStalledMs = pull ? 0 : ((options as SsePushOptions).maxStalledMs ?? DEFAULT_SSE_MAX_STALLED_MS);
  if (!Number.isSafeInteger(highWaterMark) || highWaterMark < 1) throw new RangeError("highWaterMark must be a positive safe integer");
  if (!Number.isSafeInteger(maxStalledMs) || maxStalledMs < 0) throw new RangeError("maxStalledMs must be a non-negative safe integer");

  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  let closing: Promise<void> | undefined;
  let keepAlive: ReturnType<typeof setTimeout> | undefined;
  let room: (() => void) | undefined;
  let tail: Promise<boolean> = Promise.resolve(true);
  let iterator: AsyncIterator<SseFrame | string> | undefined;
  let pulling = false;

  const armKeepAlive = () => {
    if (keepAliveMs === 0 || closed) return;
    if (keepAlive) clearTimeout(keepAlive);
    keepAlive = setTimeout(() => {
      keepAlive = undefined;
      writer.comment("keep-alive");
      armKeepAlive();
    }, keepAliveMs);
    (keepAlive as { unref?: () => void }).unref?.();
  };

  const enqueue = (bytes: Uint8Array): boolean => {
    if (closed) return false;
    try {
      controller.enqueue(bytes);
    } catch {
      void close();
      return false;
    }
    armKeepAlive();
    return true;
  };

  const close = (): Promise<void> => {
    closing ??= (async () => {
      closed = true;
      if (keepAlive) clearTimeout(keepAlive);
      options.signal?.removeEventListener("abort", onAbort);
      const wake = room;
      room = undefined;
      wake?.();
      try {
        controller.close();
      } catch {
        // Already closed or cancelled by the client.
      }
      // A source with a pull in flight cannot end until that pull settles (an async generator queues
      // `return()` behind it), so close does not wait for it; `onClose` gets the promise and may.
      const ending = Promise.resolve(iterator?.return?.()).then(
        () => {},
        () => {},
      );
      if (!pulling) await ending;
      await options.onClose?.(ending);
    })();
    return closing;
  };

  const onAbort = () => {
    if (!pulling) void close();
  };

  const waitForRoom = async (): Promise<boolean> => {
    while (!closed && (controller.desiredSize ?? 0) <= 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = await new Promise<boolean>((resolve) => {
        room = () => resolve(false);
        if (maxStalledMs > 0) timer = setTimeout(() => resolve(true), maxStalledMs);
      });
      if (timer) clearTimeout(timer);
      room = undefined;
      if (stalled) {
        await close();
        return false;
      }
    }
    return !closed;
  };

  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
        if (options.openComment !== undefined) c.enqueue(encoder.encode(`: ${singleLine(options.openComment)}\n\n`));
        if (options.signal?.aborted) {
          void close();
          return;
        }
        options.signal?.addEventListener("abort", onAbort, { once: true });
        armKeepAlive();
      },
      async pull() {
        const wake = room;
        room = undefined;
        wake?.();
        if (!pull || closed) return;
        pulling = true;
        try {
          iterator ??= (options as SsePullOptions).source[Symbol.asyncIterator]();
          const next = await iterator.next();
          if (next.done) {
            iterator = undefined;
            await close();
            return;
          }
          enqueue(encodeSseFrame(next.value));
        } catch (error) {
          iterator = undefined;
          const last = (options as SsePullOptions).onError?.(error);
          if (last !== undefined) enqueue(encodeSseFrame(last));
          await close();
        } finally {
          pulling = false;
          if (options.signal?.aborted && !closed) await close();
        }
      },
      cancel() {
        return close();
      },
    },
    { highWaterMark, size: () => 1 },
  );

  const writer: SseWriter = {
    stream,
    response(init = {}) {
      return new Response(stream, { status: init.status ?? 200, headers: { ...SSE_HEADERS, ...init.headers } });
    },
    write(frame) {
      if (pull) return Promise.reject(new TypeError("write() is for push mode; this writer reads its source"));
      const bytes = encodeSseFrame(frame);
      tail = tail.then(async () => (await waitForRoom()) && enqueue(bytes));
      return tail;
    },
    comment(text) {
      if (closed || (controller.desiredSize ?? 0) <= 0) return;
      enqueue(encoder.encode(`: ${singleLine(text)}\n\n`));
    },
    close,
    get closed() {
      return closed;
    },
  };
  return writer;
}

/** The frame-size refusal of `parseSseStream`. Each client maps it to its own error. */
export class SseFrameTooLargeError extends Error {
  readonly maxFrameBytes: number;
  constructor(maxFrameBytes: number) {
    super("SSE frame exceeds limit");
    this.name = "SseFrameTooLargeError";
    this.maxFrameBytes = maxFrameBytes;
  }
}

/** Field-line overhead allowed on top of `maxFrameBytes` for one event (`data: ` prefixes, `event:`, `id:`). */
const FRAME_OVERHEAD_BYTES = 64;

/**
 * Parses an SSE body into frames. Each byte is scanned once: a line buffer of `maxFrameBytes + 64` bytes
 * holds the current line, and only newly read bytes are searched for line ends. Comments and unknown
 * fields are skipped; an event with no `data` is not yielded. An event whose raw bytes or joined data pass
 * `maxFrameBytes` throws `SseFrameTooLargeError`, as does an unterminated tail past the cap. The reader is
 * cancelled when iteration ends.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  options: { readonly maxFrameBytes: number },
): AsyncGenerator<SseFrame> {
  const cap = options.maxFrameBytes;
  if (!Number.isSafeInteger(cap) || cap < 1) throw new RangeError("maxFrameBytes must be a positive safe integer");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const line = new Uint8Array(cap + FRAME_OVERHEAD_BYTES);
  let length = 0;
  let eventBytes = 0;
  let data: string[] = [];
  let dataBytes = 0;
  let event: string | undefined;
  let id: string | undefined;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      const bytes = chunk.value;
      let start = 0;
      while (start < bytes.length) {
        const end = bytes.indexOf(10, start);
        const stop = end === -1 ? bytes.length : end;
        const count = stop - start;
        eventBytes += count + (end === -1 ? 0 : 1);
        if (eventBytes > line.length || length + count > line.length) throw new SseFrameTooLargeError(cap);
        line.set(bytes.subarray(start, stop), length);
        length += count;
        if (end === -1) break;
        start = end + 1;
        let text = decoder.decode(line.subarray(0, length));
        length = 0;
        if (text.endsWith("\r")) text = text.slice(0, -1);
        if (text === "") {
          if (data.length > 0) {
            const frame: SseFrame = {
              data: data.join("\n"),
              ...(event !== undefined ? { event } : {}),
              ...(id !== undefined ? { id } : {}),
            };
            data = [];
            dataBytes = 0;
            event = undefined;
            id = undefined;
            eventBytes = 0;
            yield frame;
          } else {
            event = undefined;
            eventBytes = 0;
          }
          continue;
        }
        if (text.startsWith(":")) continue;
        const colon = text.indexOf(":");
        const field = colon === -1 ? text : text.slice(0, colon);
        const value = colon === -1 ? "" : text.slice(text[colon + 1] === " " ? colon + 2 : colon + 1);
        if (field === "data") {
          dataBytes += Buffer.byteLength(value) + (data.length > 0 ? 1 : 0);
          if (dataBytes > cap) throw new SseFrameTooLargeError(cap);
          data.push(value);
        } else if (field === "event") event = value;
        else if (field === "id") id = value;
      }
    }
  } finally {
    await reader.cancel().catch(ignore("the finished SSE stream may already be closed"));
    reader.releaseLock();
  }
}

function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}
