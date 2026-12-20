/**
 * Token-mode login for the devtools page. A browser cannot put a bearer header on `EventSource`, and a
 * token in the query string would land in logs and history. So the host mints a one-time code
 * (`loginUrl()`), the page's first load trades it for an `HttpOnly; SameSite=Strict` session cookie, and
 * every later request carries the cookie. The token itself never appears in a URL or in page script.
 *
 * Codes and session ids are random; only their SHA-256 digests are kept, so a lookup's timing says
 * nothing about a stored secret.
 */
import { createHash, randomBytes } from "node:crypto";

/** A login code is good for this long after it is minted, and for one exchange. */
export const LOGIN_CODE_TTL_MS = 60_000;
/** Unexchanged codes kept at once; minting past it drops the oldest. */
const MAX_PENDING_CODES = 16;
/** Cookie sessions kept at once; a new login past it ends the oldest. */
const MAX_LOGIN_SESSIONS = 64;
/** A cookie session ends this long after its login. */
const LOGIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export const DEVTOOLS_SESSION_COOKIE = "prism_devtools_session";

const digest = (value: string): string => createHash("sha256").update(value).digest("base64url");

export class DevtoolsLogin {
  /** digest(code) → expiry. */
  readonly #codes = new Map<string, number>();
  /** digest(session id) → expiry, oldest first. */
  readonly #sessions = new Map<string, number>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** A fresh single-use code, valid for {@link LOGIN_CODE_TTL_MS}. */
  mintCode(): string {
    prune(this.#codes, this.#now());
    while (this.#codes.size >= MAX_PENDING_CODES) dropOldest(this.#codes);
    const code = randomBytes(16).toString("base64url");
    this.#codes.set(digest(code), this.#now() + LOGIN_CODE_TTL_MS);
    return code;
  }

  /** Spends `code` (valid or not) and returns a new session id, or `undefined` for an unknown or expired code. */
  exchange(code: string): string | undefined {
    const key = digest(code);
    const expires = this.#codes.get(key);
    this.#codes.delete(key);
    const now = this.#now();
    if (expires === undefined || expires <= now) return undefined;
    prune(this.#sessions, now);
    while (this.#sessions.size >= MAX_LOGIN_SESSIONS) dropOldest(this.#sessions);
    const id = randomBytes(32).toString("base64url");
    this.#sessions.set(digest(id), now + LOGIN_SESSION_TTL_MS);
    return id;
  }

  /** True when the `Cookie` header carries a live session id. */
  accepts(cookieHeader: string | null): boolean {
    const id = sessionCookie(cookieHeader);
    if (id === undefined) return false;
    const expires = this.#sessions.get(digest(id));
    return expires !== undefined && expires > this.#now();
  }

  /** The `Set-Cookie` value for a session id: script cannot read it and no other site sends it. */
  static cookie(id: string): string {
    return `${DEVTOOLS_SESSION_COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/`;
  }
}

/** Maps keep insertion order, so the first key is the oldest. */
function dropOldest(entries: Map<string, number>): void {
  for (const key of entries.keys()) {
    entries.delete(key);
    return;
  }
}

function prune(entries: Map<string, number>, now: number): void {
  for (const [key, expires] of entries) if (expires <= now) entries.delete(key);
}

function sessionCookie(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === DEVTOOLS_SESSION_COOKIE) return part.slice(eq + 1).trim();
  }
  return undefined;
}
