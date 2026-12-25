import type {
  AgentEvent,
  ContentBlock,
  ErrorInfo,
  Message,
  ProviderFailureClass,
  ProviderRequest,
  RunLedgerRecord,
  SessionEntry,
} from "./contracts.js";

const REDACTED = "[REDACTED]";
// Depth bound matching agent-run-state.ts; hostile deep structures yield a placeholder
// instead of a stack overflow.
const MAX_REDACT_DEPTH = 32;
// Plan 070 Task 9: single-pass fast path. One left-to-right alternation replaces every
// occurrence of every needle in a single scan, instead of one split/join pass per needle.
// It is only equivalent to the ordered reduce below when no needle occurrence can overlap
// another needle's occurrence or a produced placeholder, so `singlePassMatcher` returns
// null for such sets and the loop stays authoritative. Below this length the set check
// costs more than the passes it saves (measured crossover ~4 KB, so the fast path only
// engages with a wide margin).
const SINGLE_PASS_MIN_CHARS = 16 * 1024;
// ponytail: bound the fast path to this needle count. The set check is O(k²) and the
// alternation compile grows with k, so the loop is no slower beyond it. Raise if a host
// redacts with much larger secret sets.
const SINGLE_PASS_MAX_NEEDLES = 32;
// Plan 257 Task 14: a needle shorter than this is redacted only as a whole token (both
// neighbors non-alphanumeric or the string edge), so a 1-character secret does not blank
// every matching letter of every event. Longer needles match anywhere, as before.
const MIN_SUBSTRING_NEEDLE_CHARS = 8;

export interface SecretRedactor {
  redact<T>(value: T): T;
}

export function createSecretRedactor(secrets: readonly (string | undefined)[]): SecretRedactor {
  return { redact: (value) => redactSecrets(value, secrets) };
}

/** Applies secret redaction; identity when no redactor is given (compat). */
function afterSecrets<T>(value: T, redactor: SecretRedactor | undefined): T {
  const after = redactor?.redact(value) ?? value;
  return after === value ? value : dropStaleCitations(value, after);
}

/** The parts of a message, event, session entry or request that hold content blocks. */
interface BlockHolder {
  readonly content?: ContentBlock | readonly ContentBlock[];
  readonly message?: Message;
  readonly messages?: readonly Message[];
}

/**
 * `after` without the citations of each text block whose text differs from `before`: `start` and `end` count
 * characters of the old text, so they would cite, or cut, the wrong part of the new one.
 */
function dropStaleCitations<T>(before: T, after: T): T {
  if (!before || !after || typeof before !== "object" || typeof after !== "object") return after;
  const [from, to] = [before as BlockHolder, after as BlockHolder];
  if (Array.isArray(to.content) && Array.isArray(from.content)) {
    const old: readonly ContentBlock[] = from.content;
    return replaced(after, "content", to.content, (block, index) => withoutStaleCitations(old[index], block));
  }
  if (to.content && !Array.isArray(to.content)) {
    const block = withoutStaleCitations(from.content as ContentBlock | undefined, to.content as ContentBlock);
    return block === to.content ? after : { ...after, content: block };
  }
  if (to.message && typeof to.message === "object") {
    const message = dropStaleCitations(from.message ?? to.message, to.message);
    return message === to.message ? after : { ...after, message };
  }
  if (Array.isArray(to.messages)) {
    return replaced(after, "messages", to.messages as readonly Message[], (message, index) =>
      dropStaleCitations(from.messages?.[index] ?? message, message),
    );
  }
  return after;
}

/** `holder` with every item of its `key` list mapped; the same object when no item changed. */
function replaced<T, I>(holder: T, key: string, items: readonly I[], map: (item: I, index: number) => I): T {
  const next = items.map(map);
  return next.some((item, index) => item !== items[index]) ? { ...holder, [key]: next } : holder;
}

export function withoutStaleCitations(before: ContentBlock | undefined, after: ContentBlock): ContentBlock {
  if (after?.type !== "text" || !after.citations || (before?.type === "text" && before.text === after.text)) return after;
  const { citations: _citations, ...plain } = after;
  return plain;
}

export function redactMessage(message: Message, redactor?: SecretRedactor): Message {
  return afterSecrets(message, redactor);
}

export function redactAgentEvent(event: AgentEvent, redactor?: SecretRedactor): AgentEvent {
  return afterSecrets(event, redactor);
}

export function redactSessionEntry(entry: SessionEntry, redactor?: SecretRedactor): SessionEntry {
  return afterSecrets(entry, redactor);
}

export function redactProviderRequest(request: ProviderRequest, redactor?: SecretRedactor): ProviderRequest {
  return afterSecrets(request, redactor);
}

export function redactRunLedgerRecord<T extends RunLedgerRecord>(record: T, redactor?: SecretRedactor): T {
  return afterSecrets(record, redactor);
}

export function resolveRedactor(redactor?: SecretRedactor, secrets?: readonly (string | undefined)[]): SecretRedactor | undefined {
  return redactor ?? (secrets?.some((secret) => Boolean(secret)) ? createSecretRedactor(secrets) : undefined);
}

export function redactSecrets<T>(value: T, secrets: readonly (string | undefined)[]): T {
  // Longest first, deduplicated: a secret that is a prefix of another must not run first
  // and leave the longer one's tail visible.
  const needles = [...new Set(secrets.filter((secret): secret is string => Boolean(secret)))].sort((a, b) => b.length - a.length);
  if (needles.length === 0) return value;
  const passes = needles.map((needle): ((text: string) => string) => {
    if (needle.length >= MIN_SUBSTRING_NEEDLE_CHARS) return (text) => text.split(needle).join(REDACTED);
    const token = new RegExp(`(?<![A-Za-z0-9])${escapeRegExpLiteral(needle)}(?![A-Za-z0-9])`, "g");
    return (text) => text.replace(token, REDACTED);
  });

  // Decided lazily on the first large string, and only once per call: a redaction of many
  // small strings never pays the set check and never regresses against the loop.
  let singlePass: RegExp | null | undefined;
  const redactString = (text: string) => {
    if (text.length >= SINGLE_PASS_MIN_CHARS) {
      if (singlePass === undefined) singlePass = singlePassMatcher(needles);
      if (singlePass) return text.replace(singlePass, REDACTED);
    }
    return passes.reduce((current, pass) => pass(current), text);
  };

  const redactKey = (key: unknown): string => {
    if (typeof key === "string") return redactString(key);
    return String(key);
  };

  const assignKey = (target: Record<string, unknown>, key: string, value: unknown): void => {
    if (!Object.hasOwn(target, key)) {
      // Assigning `__proto__` would set the prototype, and the reader would not see that the field exists.
      if (key === "__proto__") Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
      else target[key] = value;
      return;
    }
    let suffix = 2;
    while (Object.hasOwn(target, `${key}__${suffix}`)) suffix += 1;
    target[`${key}__${suffix}`] = value;
  };

  // ponytail: active-path WeakSet marks only ancestor cycles as [Circular]; shared
  // references (diamonds) are visited again on separate branches. Map/Set normalize
  // to JSON-shaped output; string keys are redacted like values.
  const redact = (input: unknown, active: WeakSet<object> = new WeakSet(), depth = 0): unknown => {
    if (typeof input === "string") return redactString(input);
    if (input === null || typeof input !== "object") return input;
    if (depth >= MAX_REDACT_DEPTH) return "[MaxDepth]";
    if (input instanceof Date || input instanceof RegExp) return input;
    if (ArrayBuffer.isView(input) || input instanceof ArrayBuffer) return input;
    if (active.has(input)) return "[Circular]";
    active.add(input);
    try {
      if (Array.isArray(input)) return input.map((item) => redact(item, active, depth + 1));
      if (input instanceof Map) {
        const out: Record<string, unknown> = {};
        for (const [key, item] of input) assignKey(out, redactKey(key), redact(item, active, depth + 1));
        return out;
      }
      if (input instanceof Set) return [...input].map((item) => redact(item, active, depth + 1));
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(input)) assignKey(out, redactKey(key), redact(item, active, depth + 1));
      return out;
    } finally {
      active.delete(input);
    }
  };

  return redact(value) as T;
}

function escapeRegExpLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compiled single-pass matcher for `needles`, or null when the set is not provably
 * equivalent to the ordered (longest-first) passes in `redactSecrets`. Equivalence holds when
 * no needle occurrence can overlap another needle's occurrence (overlap would make the
 * result depend on which needle is mentioned first rather than on position) and no needle
 * can occur inside or across the edges of a produced "[REDACTED]" placeholder (a later
 * pass would then redact text the single scan never sees). Both checks are conservative:
 * a false negative only costs the fast path.
 */
function singlePassMatcher(needles: readonly string[]): RegExp | null {
  if (needles.length < 2 || needles.length > SINGLE_PASS_MAX_NEEDLES) return null;
  // Short needles need token boundaries: the ordered passes handle them.
  if (needles.some((needle) => needle.length < MIN_SUBSTRING_NEEDLE_CHARS)) return null;
  for (const needle of needles) {
    if (needleTouchesPlaceholder(needle)) return null;
  }
  for (const left of needles) {
    for (const right of needles) {
      if (left !== right && needlesOverlap(left, right)) return null;
    }
  }
  return new RegExp(needles.map(escapeRegExpLiteral).join("|"), "g");
}

/** A placeholder-relative occurrence: needle inside "[REDACTED]", or a needle prefix equal
 * to a placeholder suffix / needle suffix equal to a placeholder prefix (a match spanning
 * the placeholder's edge that the ordered passes would create). */
function needleTouchesPlaceholder(needle: string): boolean {
  if (REDACTED.includes(needle)) return true;
  for (let n = 1; n < needle.length; n += 1) {
    if (REDACTED.endsWith(needle.slice(0, n)) || REDACTED.startsWith(needle.slice(n))) return true;
  }
  return false;
}

/** One occurrence of `left` overlapping one of `right`: containment either way, or a proper
 * suffix of `left` equal to a proper prefix of `right` (callers check both directions). */
function needlesOverlap(left: string, right: string): boolean {
  if (right.includes(left)) return true;
  for (let n = 1; n < left.length && n < right.length; n += 1) {
    if (right.startsWith(left.slice(left.length - n))) return true;
  }
  return false;
}

export function errorToErrorInfo(error: unknown, secrets: readonly (string | undefined)[] = []): ErrorInfo {
  const code = readErrorCode(error);
  const retry = readErrorRetryAfterMs(error);
  const retryAfter = retry !== undefined ? { retryAfterMs: retry } : {};
  const failureClass = readProviderFailureClass(error);
  const failure = failureClass === undefined ? {} : { failureClass };
  if (error instanceof Error) {
    // A failing hook handler is named by package and hook, so a failed run says whose handler it was.
    const { owner, hook } = error as { owner?: unknown; hook?: unknown };
    const hookSource = typeof owner === "string" && typeof hook === "string" ? { owner, hook } : {};
    return {
      name: error.name,
      message: redactSecrets(error.message, secrets),
      code,
      ...failure,
      ...retryAfter,
      ...hookSource,
      cause: error.cause ? redactSecrets(String(error.cause), secrets) : undefined,
    };
  }
  if (error && typeof error === "object" && "message" in error) {
    return { message: redactSecrets(String((error as { message: unknown }).message), secrets), code, ...failure, ...retryAfter };
  }

  return { message: redactSecrets(String(error), secrets), code, ...failure, ...retryAfter };
}

const SAFE_ERROR_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function readErrorCode(error: unknown): string | number | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "number") return Number.isFinite(code) ? code : undefined;
  // A wire code is provider-controlled text that reaches events unredacted, so only a short token
  // survives; anything else (a sentence, an echoed secret) is dropped and `failureClass` carries the meaning.
  return typeof code === "string" && SAFE_ERROR_CODE.test(code) ? code : undefined;
}

function readErrorRetryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== "object" || !("retryAfterMs" in error)) return undefined;
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readProviderFailureClass(error: unknown): ProviderFailureClass | undefined {
  if (!error || typeof error !== "object" || !("failureClass" in error)) return undefined;
  const value = (error as { failureClass?: unknown }).failureClass;
  return value === "quota" ||
    value === "auth" ||
    value === "rate_limited" ||
    value === "transient" ||
    value === "permanent" ||
    value === "context_overflow" ||
    value === "unknown"
    ? value
    : undefined;
}
