/**
 * Devtools' token and Host/Origin refusals on the host kit. A token is a ref (`env:NAME`), never a literal:
 * the value is read from the environment at serve time and compared in constant time on every request.
 */
import { type HostOriginRefusal, resolveTokenRef, TokenRefError } from "@arnilo/prism-hosts/kit";
import { DevtoolsError } from "./errors.js";

export const DEVTOOLS_JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

/** The devtools body for a Host/Origin refusal of the kit gate. */
export function hostOriginRefusalResponse(refusal: HostOriginRefusal): Response {
  const error =
    refusal === "forbidden_host"
      ? { code: "ERR_PRISM_DEVTOOLS_FORBIDDEN_HOST", message: "Forbidden host" }
      : { code: "ERR_PRISM_DEVTOOLS_FORBIDDEN_ORIGIN", message: "Forbidden origin" };
  return new Response(JSON.stringify({ error }), { status: 403, headers: DEVTOOLS_JSON_HEADERS });
}

/** Resolves a token ref to its value. `undefined` in, `undefined` out: the server then runs without a guard. */
export function resolveDevtoolsToken(
  ref: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  if (ref === undefined) return undefined;
  try {
    // `serveDevtools` is synchronous, so only `env:` refs are accepted.
    return resolveTokenRef(ref, { env, keyring: false }) as string;
  } catch (error) {
    if (error instanceof TokenRefError && error.reason === "unset")
      throw new DevtoolsError(`token ref ${ref} is not set`, "ERR_PRISM_DEVTOOLS_TOKEN_UNSET");
    throw new DevtoolsError(
      "token must be an env: ref (for example env:PRISM_DEVTOOLS_TOKEN); a literal token is refused",
      "ERR_PRISM_DEVTOOLS_TOKEN_LITERAL",
    );
  }
}
