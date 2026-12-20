/**
 * The browser package's one UTF-8 truncation (plan 264 Task 14): cut `text` to at most `maxBytes`
 * UTF-8 bytes and append `marker` when it was cut. A cut inside a multi-byte character decodes to
 * U+FFFD, as every former copy did.
 */
export function truncateUtf8(text: string, maxBytes: number, marker = "…"): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  return `${buf.subarray(0, maxBytes).toString("utf8")}${marker}`;
}
