import { createHash, timingSafeEqual } from "node:crypto";

export type TokenRefErrorReason = "literal" | "unset" | "unsupported";

/** A token ref that is a literal, names nothing set, or uses a ref kind the host turned off. Never holds the value. */
export class TokenRefError extends Error {
  readonly reason: TokenRefErrorReason;
  constructor(reason: TokenRefErrorReason, message: string) {
    super(message);
    this.name = "TokenRefError";
    this.reason = reason;
  }
}

export interface ResolveTokenRefOptions {
  /** Where `env:` refs are read. Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Accept `keyring:` refs (read from the OS keyring through Bun). Default `true`. */
  readonly keyring?: boolean;
}

const ENV_REF = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;
const KEYRING_REF = /^keyring:(.+)$/;

/**
 * Resolves a bearer-token ref. `env:NAME` resolves synchronously; `keyring:NAME` (service `prism`) returns a
 * promise. A literal token is refused (`literal`), and a ref that resolves to nothing fails (`unset`). What an
 * omitted ref means (a random token, no guard) stays the host's call.
 */
export function resolveTokenRef(ref: string, options: ResolveTokenRefOptions = {}): string | Promise<string> {
  const envName = ENV_REF.exec(ref)?.[1];
  if (envName !== undefined) {
    const value = (options.env ?? process.env)[envName];
    if (!value) throw new TokenRefError("unset", `token ref ${ref} is not set`);
    return value;
  }
  const name = KEYRING_REF.exec(ref)?.[1];
  if (name !== undefined) {
    if (options.keyring === false) throw new TokenRefError("unsupported", "keyring: token refs are not accepted here");
    return import("bun")
      .then(({ secrets }) => secrets.get({ service: "prism", name }))
      .then(
        (value) => {
          if (!value) throw new TokenRefError("unset", `token ref ${ref} is not set`);
          return value;
        },
        (error: unknown) => {
          if (error instanceof TokenRefError) throw error;
          throw new TokenRefError("unset", `token ref ${ref} is unavailable`);
        },
      );
  }
  throw new TokenRefError("literal", "token must be an env: or keyring: reference; a literal token is refused");
}

/**
 * True when `header` (an `Authorization` value) is `Bearer <token>`. Both sides are hashed before the
 * constant-time compare, so neither the token nor its length leaks through timing.
 */
export function bearerMatches(header: string | null | undefined, token: string): boolean {
  if (!token) return false;
  const presented = createHash("sha256")
    .update(header ?? "")
    .digest();
  const expected = createHash("sha256").update(`Bearer ${token}`).digest();
  return timingSafeEqual(presented, expected);
}
