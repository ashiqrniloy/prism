export interface StderrRing {
  /** The redacted tail, at most `maxBytes` characters. */
  text(): string;
  /** Resolves when the stream ends. */
  readonly done: Promise<void>;
}

/**
 * Keeps a bounded, redacted tail of a stderr stream for error reports. Redaction runs before storage. Pass the
 * redactor's `secrets` too: the ring then holds back a carry-over window (the longest secret's length minus one)
 * so a secret split across two chunks is still masked, and flushes that window, redacted, when the stream ends.
 */
export function redactedStderr(
  stream: AsyncIterable<Uint8Array | string>,
  redactor: { redact<T>(value: T): T },
  options: { readonly maxBytes: number; readonly secrets?: readonly (string | undefined)[] },
): StderrRing {
  const decoder = new TextDecoder();
  const needles = (options.secrets ?? []).filter((secret): secret is string => Boolean(secret));
  const hold = Math.max(0, ...needles.map((needle) => needle.length - 1));
  let tail = "";
  let pending = "";
  const store = (raw: string) => {
    if (raw) tail = (tail + redactor.redact(raw)).slice(-options.maxBytes);
  };
  const push = (text: string) => {
    const raw = pending + text;
    let cut = Math.max(0, raw.length - hold);
    // A whole secret that crosses the cut moves the cut past it, so it is redacted in one piece.
    for (let moved = true; moved; ) {
      moved = false;
      for (const needle of needles) {
        for (let at = raw.indexOf(needle, Math.max(0, cut - needle.length + 1)); at !== -1 && at < cut; at = raw.indexOf(needle, at + 1))
          if (at + needle.length > cut) {
            cut = at + needle.length;
            moved = true;
          }
      }
    }
    store(raw.slice(0, cut));
    pending = raw.slice(cut);
  };
  const done = (async () => {
    try {
      for await (const chunk of stream) push(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }));
      push(decoder.decode());
    } catch {
      // A broken pipe ends capture; the tail so far is still useful.
    } finally {
      store(pending);
      pending = "";
    }
  })();
  return { text: () => tail, done };
}
