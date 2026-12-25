// Plan 263 Tasks 5 and 10: the internal channel adapter kit (not exported from any subpath). It holds
// the helpers the four adapters shared as copies: the receiver state machine, the exact API origin,
// host-set integer limits, bounded bodies, abortable waits, the constant-time compare, the code-point-
// and fence-aware chunker, the draft tail, the capped send retry, preview messages and the connect handle.
import { createHash, timingSafeEqual } from "node:crypto";
import type { OwnershipScope, SecretRedactor } from "@arnilo/prism";
import { type HostLifecycle, readBoundedBody } from "@arnilo/prism-hosts/kit";
import type { CheckpointStore, LeaseStore } from "./checkpoint-contract.js";
import { bindChannelHostUi } from "./host-ui.js";
import { createMemoryCheckpointStore, createMemoryLeaseStore } from "./memory-stores.js";
import type {
  ChannelConnectionHandle,
  ChannelConnectionHealth,
  ChannelConnectionRuntime,
  ChannelInboundEvent,
  ChannelReceive,
  ChannelReceiverReport,
  ChannelRuntime,
} from "./types.js";

export interface ConnectionHealthTracker {
  health(): ChannelConnectionHealth;
  report: ChannelReceiverReport;
}

const MAX_ERROR_MESSAGE_CHARS = 512;

/**
 * One state per handle. A report that changes neither the state nor the error is dropped, so
 * `onStateChange` sees changes only. Messages pass the channel redactor; a throwing listener is ignored.
 */
export function createConnectionHealth(options: {
  readonly redactor?: SecretRedactor;
  readonly onStateChange?: (health: ChannelConnectionHealth) => void;
}): ConnectionHealthTracker {
  let current: ChannelConnectionHealth = { state: "stopped", since: new Date().toISOString() };
  return {
    health: () => current,
    report(state, error) {
      const message = error === undefined ? undefined : redactMessage(error.message, options.redactor);
      if (state === current.state && error?.code === current.lastError?.code && message === current.lastError?.message) return;
      // `close()` after a failure keeps the failure that stopped the receiver.
      if (state === "stopped" && current.state === "stopped" && error === undefined) return;
      current = {
        state,
        since: new Date().toISOString(),
        ...(error === undefined || message === undefined ? {} : { lastError: { code: error.code, message } }),
      };
      try {
        options.onStateChange?.(current);
      } catch {
        // A host listener never breaks the receiver.
      }
    },
  };
}

function redactMessage(message: string, redactor: SecretRedactor | undefined): string {
  let text = message.slice(0, MAX_ERROR_MESSAGE_CHARS);
  if (redactor !== undefined) {
    try {
      text = redactor.redact(text);
    } catch {
      text = "[redacted]";
    }
  }
  return text;
}

/** Exponential backoff with full jitter: `base·2^attempt` capped at `max`, then a random share of it. */
export function backoffDelayMs(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
  return Math.max(baseMs, Math.floor(ceiling * Math.min(Math.max(random(), 0), 1)));
}

/**
 * Runs the handle side of `start()`: `starting`, then `running` unless the adapter already reported
 * another state; a throwing start reports `stopped` with `ERR_PRISM_CHANNEL_RECEIVER_FAILED`.
 */
export async function trackStart(tracker: ConnectionHealthTracker, start: () => Promise<void>): Promise<void> {
  tracker.report("starting");
  try {
    await start();
  } catch (error) {
    tracker.report("stopped", {
      code: "ERR_PRISM_CHANNEL_RECEIVER_FAILED",
      message: error instanceof Error ? error.message : "channel start failed",
    });
    throw error;
  }
  if (tracker.health().state === "starting") tracker.report("running");
}

/** The runtime operations a connect handle exposes (plan 263 Task 6); `admit`, `drain` and `stop` stay with the handle. */
export function connectionRuntime(runtime: ChannelRuntime): ChannelConnectionRuntime {
  return Object.freeze({
    prune: runtime.prune,
    listUnresolved: runtime.listUnresolved,
    reconcile: runtime.reconcile,
    notify: runtime.notify,
    diagnostics: runtime.diagnostics,
    sweep: runtime.sweep,
  });
}

/** `handleVerified` never sees a `Request`: a request carries no proof until the signed `handleRequest` checks it. */
export function refuseUnverifiedRequest(update: unknown): void {
  if (typeof Request !== "undefined" && update instanceof Request) {
    throw new TypeError("handleVerified does not take a Request; mount handleRequest, which checks the platform signature");
  }
}

/** `handleRequest` takes only a `Request`; pre-parsed input goes to `handleVerified`. */
export function requireRequest(request: unknown): asserts request is Request {
  if (typeof Request === "undefined" || !(request instanceof Request)) {
    throw new TypeError("handleRequest takes a Request; pass already-verified input to handleVerified");
  }
}

/** A host listener for receiver reports that can never break the receiver. */
export function safeReport(report: ChannelReceiverReport | undefined): ChannelReceiverReport {
  return (...args) => {
    try {
      report?.(...args);
    } catch {
      // A host listener never breaks the receiver.
    }
  };
}

/** A trusted exact HTTPS origin (no path, query, credentials or trailing slash), or `fallback`. */
export function apiOrigin(value: string | undefined, fallback: string, platform: string): string {
  const raw = value ?? fallback;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TypeError(`${platform} apiOrigin must be an exact HTTPS origin`);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.origin !== raw
  ) {
    throw new TypeError(`${platform} apiOrigin must be an exact HTTPS origin`);
  }
  return parsed.origin;
}

/** A host-set adapter limit, at least `min`. The host's value is the cap (plan 239 Task 5). */
export function boundedInteger(value: number | undefined, fallback: number, min: number, name: string, platform: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < min) {
    throw new TypeError(`${platform} ${name} must be an integer of at least ${min}`);
  }
  return resolved;
}

/** {@link boundedInteger} bound to one platform's error prefix. */
export function platformLimit(platform: string): (value: number | undefined, fallback: number, min: number, name: string) => number {
  return (value, fallback, min, name) => boundedInteger(value, fallback, min, name, platform);
}

/** A host-selected connection id: a bounded non-empty string. */
export function assertConnectionId(connectionId: unknown, platform: string): asserts connectionId is string {
  if (typeof connectionId !== "string" || connectionId.length === 0 || Buffer.byteLength(connectionId, "utf8") > 256) {
    throw new TypeError(`${platform} connectionId must be a bounded non-empty string`);
  }
}

/** A bounded body as a `Buffer`; a message with no body (a 204 answer) reads as empty. Oversize throws `BodyReadError`. */
export async function readBody(message: Request | Response, maxBytes: number): Promise<Buffer> {
  return message.body ? Buffer.from(await readBoundedBody(message, maxBytes)) : Buffer.alloc(0);
}

/** Waits `ms`, resolving early (never rejecting) when `signal` aborts. */
export function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Compares SHA-256 digests in constant time, so neither length nor content leaks; `null` never matches. */
export function constantTimeEqual(expected: string, actual: string | null): boolean {
  if (actual === null) return false;
  return timingSafeEqual(createHash("sha256").update(expected).digest(), createHash("sha256").update(actual).digest());
}

export interface ChunkTextOptions {
  /** Most UTF-16 code units per chunk, as measured by `unitLength` (the platform's text limit). */
  readonly maxChars: number;
  /** Most UTF-8 bytes per chunk, when the platform counts bytes too. */
  readonly maxBytes?: number;
  /** The length one code point counts for (default its code units); Slack counts the escaped entity. */
  readonly unitLength?: (codePoint: string) => number;
}

interface Fence {
  readonly start: number;
  /** Where the body starts: just past the opener line's newline. */
  readonly bodyStart: number;
  /** Just past the closer line (its newline included), or the text end for an unclosed fence. */
  readonly end: number;
  /** The fence run (three or more backticks or tildes) a closer repeats. */
  readonly marker: string;
}

const FENCE_OPENER = /^ {0,3}(`{3,}|~{3,})[^`\n]*$/;
const FENCE_CLOSER = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** The fenced code blocks of `text`, in order (CommonMark fences: three or more backticks or tildes). */
function findFences(text: string): Fence[] {
  const fences: Fence[] = [];
  let open: { readonly start: number; readonly bodyStart: number; readonly marker: string } | undefined;
  let lineStart = 0;
  while (lineStart < text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? text.length : newline;
    const next = newline < 0 ? text.length : newline + 1;
    const line = text.slice(lineStart, lineEnd);
    if (open === undefined) {
      const match = FENCE_OPENER.exec(line);
      if (match !== null && newline >= 0) open = { start: lineStart, bodyStart: next, marker: match[1] as string };
    } else {
      const match = FENCE_CLOSER.exec(line);
      const run = match?.[1];
      if (run !== undefined && run[0] === open.marker[0] && run.length >= open.marker.length) {
        fences.push({ ...open, end: next });
        open = undefined;
      }
    }
    lineStart = next;
  }
  if (open !== undefined) fences.push({ ...open, end: text.length });
  return fences;
}

/** The end of the longest code-point run from `from` that fits the limits (after `reserved`); always past `from` when text remains. */
function fittingEnd(text: string, from: number, options: ChunkTextOptions, reservedChars = 0, reservedBytes = 0): number {
  let chars = reservedChars;
  let bytes = reservedBytes;
  let index = from;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    const width = code >= 0xd800 && code <= 0xdbff && index + 1 < text.length ? 2 : 1;
    const point = text.slice(index, index + width);
    chars += options.unitLength?.(point) ?? point.length;
    bytes += Buffer.byteLength(point, "utf8");
    if (chars > options.maxChars || (options.maxBytes !== undefined && bytes > options.maxBytes)) break;
    index += width;
  }
  if (index === from && from < text.length) {
    // One code point that alone exceeds the limit still makes progress.
    const code = text.charCodeAt(from);
    return from + (code >= 0xd800 && code <= 0xdbff && from + 1 < text.length ? 2 : 1);
  }
  return index;
}

function measure(text: string, options: ChunkTextOptions): { readonly chars: number; readonly bytes: number } {
  let chars = 0;
  for (const point of text) chars += options.unitLength?.(point) ?? point.length;
  return { chars, bytes: Buffer.byteLength(text, "utf8") };
}

/** Never break between the two halves of a surrogate pair. */
function onCodePoint(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return index <= 0 || index >= text.length || code < 0xdc00 || code > 0xdfff;
}

/**
 * The break in `rest` for the next chunk ending at or before `limit`. Prefers a paragraph break (or a
 * fence edge), then a line break, then whitespace, in the second half of the window when one exists;
 * never a position inside a fenced block. `undefined` when no such break exists.
 */
export function preferredBreak(
  rest: string,
  limit: number,
  fences: readonly { readonly start: number; readonly end: number }[],
): number | undefined {
  const inside = (index: number) => fences.some((fence) => index > fence.start && index < fence.end);
  const best: Array<number | undefined> = [undefined, undefined, undefined, undefined];
  const lateBest: Array<number | undefined> = [undefined, undefined, undefined, undefined];
  const half = Math.floor(limit / 2);
  const note = (index: number, rank: number) => {
    if (index <= 0 || index > limit || inside(index)) return;
    best[rank] = Math.max(best[rank] ?? 0, index);
    if (index >= half) lateBest[rank] = Math.max(lateBest[rank] ?? 0, index);
  };
  for (const fence of fences) {
    note(fence.start, 3);
    note(fence.end, 3);
  }
  for (let index = 1; index <= limit && index <= rest.length; index += 1) {
    const previous = rest[index - 1];
    if (previous === "\n") note(index, index >= 2 && rest[index - 2] === "\n" ? 3 : 2);
    else if (previous === " " || previous === "\t") note(index, 1);
    // Before a separator too: a paragraph or line break that does not fit whole still wins over a space.
    if (rest[index] === "\n") note(index, rest[index + 1] === "\n" ? 3 : 2);
  }
  for (let rank = 3; rank >= 1; rank -= 1) if (lateBest[rank] !== undefined) return lateBest[rank];
  let latest: number | undefined;
  for (let rank = 3; rank >= 1; rank -= 1) if (best[rank] !== undefined) latest = Math.max(latest ?? 0, best[rank] as number);
  return latest;
}

/**
 * Splits `text` into chunks that each fit `maxChars` (and `maxBytes`). Breaks at a paragraph, then a
 * line, then a word; never inside a fenced code block unless the block alone exceeds the limit, and then
 * it closes the fence at the end of one chunk and reopens it (same opener line) at the start of the next,
 * so every chunk renders as valid fenced code. Never splits a code point. Empty text gives no chunks.
 */
export function chunkText(text: string, options: ChunkTextOptions): string[] {
  if (!Number.isSafeInteger(options.maxChars) || options.maxChars < 1) throw new RangeError("chunkText maxChars must be at least 1");
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    const whole = measure(rest, options);
    if (whole.chars <= options.maxChars && (options.maxBytes === undefined || whole.bytes <= options.maxBytes)) {
      chunks.push(rest);
      break;
    }
    const limit = fittingEnd(rest, 0, options);
    const fences = findFences(rest);
    const cut = preferredBreak(rest, limit, fences);
    if (cut !== undefined) {
      chunks.push(rest.slice(0, cut));
      rest = rest.slice(cut);
      continue;
    }
    const fence = fences.find((candidate) => candidate.start === 0 && candidate.end > limit);
    const split = fence === undefined ? undefined : splitFence(rest, fence, options);
    if (split !== undefined) {
      chunks.push(split.chunk);
      rest = split.rest;
      continue;
    }
    // No break and no fence to reopen: a hard cut on a code-point boundary.
    let hard = limit;
    if (!onCodePoint(rest, hard)) hard -= 1;
    chunks.push(rest.slice(0, hard));
    rest = rest.slice(hard);
  }
  return chunks;
}

/** One chunk of a fenced block that alone exceeds the limit: closed with its marker, reopened in `rest`. */
function splitFence(rest: string, fence: Fence, options: ChunkTextOptions): { readonly chunk: string; readonly rest: string } | undefined {
  const closer = `\n${fence.marker}`;
  const reserved = measure(closer, options);
  const limit = fittingEnd(rest, 0, options, reserved.chars, reserved.bytes);
  if (limit <= fence.bodyStart) return undefined;
  // The last whole body line that fits; else a hard cut inside the line.
  const lastNewline = rest.lastIndexOf("\n", limit - 1);
  let cut = lastNewline >= fence.bodyStart ? lastNewline + 1 : limit;
  if (!onCodePoint(rest, cut)) cut -= 1;
  if (cut <= fence.bodyStart) return undefined;
  const body = rest.slice(0, cut);
  const opener = rest.slice(fence.start, fence.bodyStart);
  return { chunk: body.endsWith("\n") ? `${body}${fence.marker}` : `${body}${closer}`, rest: `${opener}${rest.slice(cut)}` };
}

/** A draft preview shows the newest part of the text: its last `maxChars` code units, never starting on a low surrogate. */
export function draftTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return text.slice(start);
}

/** The platform asked for a longer wait than the host's `maxRetryAfterMs`; the send settles without waiting. */
export class RetryAfterCapError extends Error {
  readonly seconds: number;

  constructor(seconds: number) {
    super("retry_after exceeds maxRetryAfterMs");
    this.name = "RetryAfterCapError";
    this.seconds = seconds;
  }
}

/**
 * The one send retry of every adapter (plan 263 Tasks 3 and 10). A refused send with a platform wait is
 * retried after it, up to `maxAttempts`; a wait longer than `maxRetryAfterMs` throws
 * {@link RetryAfterCapError} at once, so the reply settles `delivery_failed` instead of holding its route.
 * With `waitInCall`, the API client waits out the block itself (Discord's per-route buckets).
 */
export async function sendWithRetry<T>(
  send: () => Promise<T>,
  options: {
    readonly maxAttempts: number;
    readonly maxRetryAfterMs: number;
    readonly signal: AbortSignal;
    /** The wait a refused send asks for, in ms, or `undefined` when it is not retryable. */
    readonly retryAfterMs: (error: unknown) => number | undefined;
    readonly waitInCall?: boolean;
  },
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      const wait = options.retryAfterMs(error);
      if (wait === undefined || attempt >= options.maxAttempts || options.signal.aborted) throw error;
      if (wait > options.maxRetryAfterMs) throw new RetryAfterCapError(Math.ceil(wait / 1000));
      if (options.waitInCall !== true) await delay(wait, options.signal);
    }
  }
}

/** One preview message per conversation: posted once, edited, and deleted after the reply lands. */
export interface PreviewMessage {
  lastAt: number;
  /** Newest unsent preview text, raw: `render` shapes only what is written. */
  text?: string;
  timer?: ReturnType<typeof setTimeout>;
  inFlight?: Promise<void>;
  closed: boolean;
}

/**
 * Slack's and Discord's preview messages: at most one write in flight per conversation and at most one
 * per `intervalMs`, latest text wins. The runtime throttles previews first (plan 263 Task 9); this keeps
 * only the platform's write-rate bound. Writes and deletes are best effort: a failure is dropped.
 */
export function createPreviewMessages<P extends PreviewMessage>(options: {
  readonly intervalMs: number;
  readonly maxPreviews: number;
  readonly isStopped: () => boolean;
  readonly render: (text: string) => string;
  /** Posts the first preview or edits the posted one. */
  readonly write: (preview: P, text: string) => Promise<void>;
  /** Deletes a posted preview; a no-op when none was posted. */
  readonly remove: (preview: P) => Promise<void>;
}) {
  const previews = new Map<string, P>();

  function schedule(preview: P): void {
    if (preview.timer !== undefined || preview.inFlight !== undefined || preview.closed || preview.text === undefined) return;
    const wait = Math.max(0, preview.lastAt + options.intervalMs - Date.now());
    preview.timer = setTimeout(() => {
      preview.timer = undefined;
      flush(preview);
    }, wait);
  }

  function flush(preview: P): void {
    const raw = preview.text;
    if (preview.closed || options.isStopped() || raw === undefined) return;
    preview.text = undefined;
    const text = options.render(raw);
    if (text.trim().length === 0) return;
    preview.lastAt = Date.now();
    preview.inFlight = options
      .write(preview, text)
      .catch(() => {
        // A preview is best effort: a refused or rate-limited write is dropped, never retried.
      })
      .finally(() => {
        preview.inFlight = undefined;
        schedule(preview);
      });
  }

  return {
    /** Records the newest text for `key`; `create` builds a new preview (bounded by `maxPreviews`). */
    update(key: string, create: () => P, text: string): void {
      if (options.isStopped() || text.trim().length === 0) return;
      let preview = previews.get(key);
      if (preview === undefined) {
        if (previews.size >= options.maxPreviews) return;
        preview = create();
        previews.set(key, preview);
      }
      preview.text = text;
      schedule(preview);
    },
    /** Stops one conversation's preview and deletes its message once the reply has landed. */
    async close(key: string): Promise<void> {
      const preview = previews.get(key);
      if (preview === undefined) return;
      previews.delete(key);
      preview.closed = true;
      if (preview.timer !== undefined) clearTimeout(preview.timer);
      await preview.inFlight;
      try {
        await options.remove(preview);
      } catch {
        // Best effort: a preview that cannot be deleted stays as an earlier partial answer.
      }
    },
    /** Stops every preview without deleting messages (the adapter is stopping). */
    stopAll(): void {
      for (const preview of previews.values()) {
        preview.closed = true;
        if (preview.timer !== undefined) clearTimeout(preview.timer);
      }
      previews.clear();
    },
  };
}

/** The defaults every `connect*` shares: in-memory stores and the service cursor owner when the host sets none. */
export function connectionStores(options: {
  readonly checkpoints?: CheckpointStore;
  readonly leases?: LeaseStore;
  readonly cursorOwnership?: OwnershipScope;
}): { readonly checkpoints: CheckpointStore; readonly leases: LeaseStore; readonly cursorOwnership: OwnershipScope } {
  return {
    checkpoints: options.checkpoints ?? createMemoryCheckpointStore(),
    leases: options.leases ?? createMemoryLeaseStore(),
    cursorOwnership: options.cursorOwnership ?? { tenantId: "default", accountId: "default", userId: "service" },
  };
}

function isInboundEvent(update: unknown): update is ChannelInboundEvent {
  return typeof update === "object" && update !== null && "connectionId" in update && "externalActorId" in update && "eventId" in update;
}

/**
 * The connect handle boilerplate (options → runtime → handle). `handleRequest` gets only a `Request`;
 * `handleVerified` admits an already-built event directly and hands anything else to `parseVerified`;
 * `close` stops the runtime and the adapter together and reports `stopped`. The handle is bound to the
 * runtime's HostUi service.
 */
export function createConnectionHandle(input: {
  readonly connectionId: string;
  readonly runtime: ChannelRuntime;
  readonly health: ConnectionHealthTracker;
  readonly adapter: { stop(): Promise<void> };
  readonly handleRequest: (request: Request) => Promise<Response>;
  /** Admits an event `handleVerified` was given already built (default `runtime.admit`). */
  readonly admit?: ChannelReceive;
  readonly parseVerified: (update: object) => Promise<unknown>;
  readonly start: () => Promise<void>;
  /** Runs first in `close`, before the runtime and adapter stop. */
  readonly onClose?: () => void;
  /** Shared host lifecycle: `close()` drains it before stopping the runtime and adapter. */
  readonly lifecycle?: HostLifecycle;
}): ChannelConnectionHandle {
  const { runtime, health } = input;
  const handle: ChannelConnectionHandle = {
    async handleRequest(request: Request): Promise<Response> {
      requireRequest(request);
      return await input.handleRequest(request);
    },
    async handleVerified(update: unknown): Promise<unknown> {
      refuseUnverifiedRequest(update);
      if (typeof update !== "object" || update === null) return undefined;
      if (isInboundEvent(update)) return await (input.admit ?? runtime.admit)(update);
      return await input.parseVerified(update);
    },
    async start() {
      await trackStart(health, input.start);
    },
    async close() {
      input.onClose?.();
      if (input.lifecycle !== undefined) await input.lifecycle.drain();
      const stopping = runtime.stop();
      try {
        await input.adapter.stop();
      } finally {
        await stopping;
        health.report("stopped");
      }
    },
    async stop() {
      await handle.close();
    },
    async drain(opts) {
      return await runtime.drain(opts);
    },
    health: () => health.health(),
    runtime: connectionRuntime(runtime),
  };
  bindChannelHostUi(handle, runtime, input.connectionId);
  return handle;
}
