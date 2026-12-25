import { isRecord } from "@arnilo/prism/util";
import { resolvePointer } from "./schema-keywords.js";
import { HTTP_TOKEN } from "./security.js";

/** Returned whenever the response has them, declared or not. */
const STANDARD_HEADERS: readonly string[] = [
  "location",
  "etag",
  "retry-after",
  "ratelimit",
  "ratelimit-policy",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
];

/**
 * Names of cookies and credentials: never returned, even when the document declares them. It goes by
 * the words in the name, because the document picks the names and no redactor knows a value the API has
 * just issued. A word may be glued to the one before it (`x-csrftoken`) but not to letters after it, so
 * `x-ratelimit-remaining-tokens` is not one; `auth` stands alone, so `x-oauth-scopes` is not one either.
 */
const SECRET_HEADER =
  /(?:(?<![a-z])auth|authorization|authenticat(?:e|ion)|cookie|credentials?|jwt|pass(?:word|wd|phrase)|secret|session(?:id)?|token|(?:access|api|auth|private|subscription)[-_.]?key)(?![a-z])/;

const MAX_DECLARED_HEADERS = 16;
const MAX_HEADER_VALUE_CHARS = 256;
/** `$ref` hops from an operation's response to its definition; ends a reference loop. */
const MAX_RESPONSE_REF_HOPS = 4;

/** A Response Object behind its internal `$ref`s, or `undefined` for anything else. */
function resolveResponse(doc: Record<string, unknown>, value: unknown): Record<string, unknown> | undefined {
  let current = value;
  for (let hop = 0; hop <= MAX_RESPONSE_REF_HOPS; hop++) {
    if (!isRecord(current)) return undefined;
    if (typeof current.$ref !== "string") return current;
    current = resolvePointer(doc, current.$ref);
  }
  return undefined;
}

function isReturnable(name: string): boolean {
  // `__proto__` is a valid token that would set the result object's prototype.
  return HTTP_TOKEN.test(name) && name !== "__proto__" && !SECRET_HEADER.test(name) && !STANDARD_HEADERS.includes(name);
}

/**
 * The header names an operation's responses declare, lower-cased, in document order: at most 16,
 * without the ones that are always or never returned. Header Objects are not read, only their names.
 * A malformed, external or dangling response is skipped: responses take no part in the request, so
 * they never fail an operation.
 */
export function declaredResponseHeaders(doc: Record<string, unknown>, responses: unknown): readonly string[] {
  if (!isRecord(responses)) return [];
  const names = new Set<string>();
  // Many status codes may share one response; its headers are read once.
  const definitions = new Set(Object.values(responses).map((response) => resolveResponse(doc, response)));
  for (const definition of definitions) {
    if (!isRecord(definition?.headers)) continue;
    for (const key of Object.keys(definition.headers)) {
      const name = key.toLowerCase();
      if (isReturnable(name)) names.add(name);
      if (names.size === MAX_DECLARED_HEADERS) return [...names];
    }
  }
  return [...names];
}

/**
 * The response headers a tool result carries, or `undefined` when there are none: the standard ones,
 * then `declared`. `withhold` holds this call's own credential header names (lower-cased), which an
 * API may echo. A value over 256 characters is left out, not cut: a cut secret no longer matches the
 * redactor, and a cut `location` is a wrong URL.
 */
export function readResponseHeaders(
  headers: Headers,
  declared: readonly string[],
  withhold: ReadonlySet<string>,
  redact: (text: string) => string,
): Record<string, string> | undefined {
  const found: Record<string, string> = {};
  for (const name of [...STANDARD_HEADERS, ...declared]) {
    const raw = withhold.has(name) ? null : headers.get(name);
    if (raw === null) continue;
    const value = redact(raw);
    if (value.length <= MAX_HEADER_VALUE_CHARS) found[name] = value;
  }
  return Object.keys(found).length > 0 ? found : undefined;
}
