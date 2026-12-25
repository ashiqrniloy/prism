const encoder = new TextEncoder();

/** The UTF-8 byte length of `text`, without encoding it. A lone surrogate counts as the 3 bytes of U+FFFD. */
export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * The longest prefix of `text` that fits in `maxBytes` UTF-8 bytes. The cut never splits a code point,
 * so a surrogate pair is kept whole or dropped whole, and the result never exceeds `maxBytes`. No marker
 * is added: a caller that wants one appends it itself. A lone surrogate counts as the 3 bytes of U+FFFD
 * it encodes to. Throws `RangeError` when `maxBytes` is negative or not a safe integer. O(`maxBytes`).
 */
export function clipUtf8(text: string, maxBytes: number): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("maxBytes must be a non-negative safe integer");
  // A UTF-16 unit encodes to at most 3 bytes, so a short string needs no encoding.
  if (text.length * 3 <= maxBytes) return text;
  const { read } = encoder.encodeInto(text, new Uint8Array(maxBytes));
  return read === text.length ? text : text.slice(0, read);
}
