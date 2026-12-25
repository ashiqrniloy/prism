/**
 * Internal I/O helpers shared by the web adapters (not re-exported from the package entry).
 */

import { ignore } from "@arnilo/prism/util";
import { WebToolError } from "./transport.js";

/**
 * Reads at most `maxBytes` from a body; a larger body is cancelled and fails instead of filling memory. With `cut` its first
 * `maxBytes` are returned instead.
 */
export async function readBoundedBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal: AbortSignal,
  cut = false,
): Promise<Uint8Array> {
  if (body === null) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(ignore("cancelling an over-limit body is best effort; the limit decides the outcome"));
        if (cut) return concatBytes([...chunks, value.subarray(0, value.byteLength - (total - maxBytes))], maxBytes);
        throw new WebToolError("ERR_PRISM_WEB_LIMIT", `web response exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* Already released after cancel. */
    }
  }
  return concatBytes(chunks, total);
}

export function concatBytes(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
