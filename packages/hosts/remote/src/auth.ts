import { randomBytes } from "node:crypto";
import { resolveTokenRef, TokenRefError } from "@arnilo/prism-hosts/kit";
import { RemoteError } from "./errors.js";

/** The server token: an omitted ref mints a random 32-byte token; a literal fails `literal_secret`. */
export function resolveToken(ref?: string): string | Promise<string> {
  if (ref === undefined) return randomBytes(32).toString("hex");
  try {
    const value = resolveTokenRef(ref);
    return typeof value === "string" ? value : value.catch((error: unknown) => Promise.reject(remoteTokenError(error)));
  } catch (error) {
    throw remoteTokenError(error);
  }
}

function remoteTokenError(error: unknown): RemoteError {
  if (error instanceof TokenRefError && error.reason === "literal")
    return new RemoteError("literal_secret", "literal_secret: token must be an env: or keyring: reference");
  return new RemoteError("unauthorized", "token reference unavailable");
}
