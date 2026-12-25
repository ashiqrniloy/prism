import { ignore } from "@arnilo/prism/util";

export type BodyReadErrorReason = "too_large" | "aborted" | "missing";

/** A request body the reader refused. Each host maps `reason` to its own status and error body. */
export class BodyReadError extends Error {
  readonly reason: BodyReadErrorReason;
  constructor(reason: BodyReadErrorReason, message: string) {
    super(message);
    this.name = "BodyReadError";
    this.reason = reason;
  }
}

/** What `readBoundedBody` reads: a `Request`, or a `Response` on the client side. */
export type BoundedBodySource = { readonly headers: Headers; readonly body: ReadableStream<Uint8Array> | null };

/**
 * Reads a request body of at most `maxBytes`. A declared `Content-Length` above the cap is refused before
 * any byte is read; a body that grows past the cap cancels its stream; an abort of `signal` cancels the
 * stream and fails `aborted`. A request with no body fails `missing`. A missing or unparsable
 * `Content-Length` counts as unknown, not zero.
 */
export async function readBoundedBody(
  request: BoundedBodySource,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const header = request.headers.get("content-length");
  const declared = header === null || header.trim() === "" ? Number.NaN : Number(header);
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyReadError("too_large", "request body too large");
  if (signal?.aborted) throw new BodyReadError("aborted", "request aborted");
  if (!request.body) throw new BodyReadError("missing", "request body is required");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abort = () => {
    void reader.cancel(signal?.reason).catch(ignore("the aborted body stream may already be closed"));
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      const next = await reader.read().catch((error: unknown) => {
        if (signal?.aborted) throw new BodyReadError("aborted", "request aborted");
        throw error;
      });
      if (signal?.aborted) throw new BodyReadError("aborted", "request aborted");
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(ignore("the oversized body stream may already be closed; too_large is the error"));
        throw new BodyReadError("too_large", "request body too large");
      }
      chunks.push(next.value);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
