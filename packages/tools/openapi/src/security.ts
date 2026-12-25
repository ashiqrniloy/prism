import type { PackageAPI, SecretRedactor } from "@arnilo/prism";
import { createSecretRedactor } from "@arnilo/prism";
import { isRecord } from "@arnilo/prism/util";
import type { ToolsOpenapiConfig, ToolsOpenapiSpecConfig } from "./config.js";
import { OpenApiToolError } from "./errors.js";
import { resolvePointer } from "./schema-keywords.js";
import type { OpenApiCredentialResolver, OpenApiSecurityScheme } from "./types.js";

type Requirements = readonly (readonly OpenApiSecurityScheme[])[];

/** A header or cookie name (RFC 9110 token); a document's other names never reach a request or a result. */
export const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** The kernel's redactor matches a shorter value only as a whole word, which would blank ordinary text. */
const MIN_DERIVED_SECRET_CHARS = 8;
const MAX_NAMES_CHARS = 512;

/**
 * A `security` list with its scheme definitions: alternatives of conjunctions. An absent or empty
 * list means no credential; an empty alternative means anonymous calls are allowed.
 */
export function readSecurity(doc: Record<string, unknown>, security: unknown, label: string): Requirements {
  if (security === undefined) return [];
  if (!Array.isArray(security) || !security.every(isRecord)) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", `${label} must be an array of security requirement objects`);
  }
  return security.map((requirement) => Object.keys(requirement).map((name) => readScheme(doc, name)));
}

function readScheme(doc: Record<string, unknown>, name: string): OpenApiSecurityScheme {
  const schemes = isRecord(doc.components) ? doc.components.securitySchemes : undefined;
  let scheme = isRecord(schemes) && Object.hasOwn(schemes, name) ? schemes[name] : undefined;
  if (isRecord(scheme) && typeof scheme.$ref === "string") scheme = resolvePointer(doc, scheme.$ref);
  if (!isRecord(scheme) || typeof scheme.type !== "string") return { name, type: "undeclared" };
  return {
    name,
    type: scheme.type,
    ...(typeof scheme.in === "string" ? { in: scheme.in } : {}),
    ...(typeof scheme.name === "string" ? { paramName: scheme.name } : {}),
    ...(typeof scheme.scheme === "string" ? { scheme: scheme.scheme } : {}),
  };
}

/** Scheme names in the spec's `security` config that the document does not declare, most likely typos. */
export function undeclaredSchemes(doc: Record<string, unknown>, spec: ToolsOpenapiSpecConfig): string[] {
  return Object.keys(spec.security ?? {}).filter((name) => readScheme(doc, name).type === "undeclared");
}

type Placement =
  | { readonly kind: "header" | "query" | "cookie"; readonly name: string }
  | { readonly kind: "bearer" | "basic"; readonly name: "Authorization" };

/** Where a scheme's credential goes, or `undefined` for a scheme this package cannot send. */
function placementOf(scheme: OpenApiSecurityScheme): Placement | undefined {
  if (scheme.type === "oauth2" || scheme.type === "openIdConnect") return { kind: "bearer", name: "Authorization" };
  if (scheme.type === "http") {
    const kind = scheme.scheme?.toLowerCase();
    return kind === "bearer" || kind === "basic" ? { kind, name: "Authorization" } : undefined;
  }
  if (scheme.type !== "apiKey" || !scheme.paramName) return undefined;
  if (scheme.in === "query") return { kind: "query", name: scheme.paramName };
  if ((scheme.in === "header" || scheme.in === "cookie") && HTTP_TOKEN.test(scheme.paramName)) {
    return { kind: scheme.in, name: scheme.paramName };
  }
  return undefined;
}

export interface SpecCredentials {
  readonly resolver: OpenApiCredentialResolver;
  /** Redacts the encoded forms a secret is sent in; the kernel redacts only the value it resolved. */
  readonly redactor: SecretRedactor;
}

/**
 * One spec's per-request credentials: the refs in `security` for the schemes the operation
 * requires, then the raw `headers` on top.
 *
 * An operation whose requirements the config cannot meet fails before any request. A spec that
 * sets `headers` (even empty) and no `security` manages its credentials by hand, so its
 * requirements are not checked.
 */
export function createSpecCredentials(prism: PackageAPI<ToolsOpenapiConfig>, spec: ToolsOpenapiSpecConfig): SpecCredentials {
  const rawHeaders = Object.entries(spec.headers ?? {});
  const refs = new Map(Object.entries(spec.security ?? {}));
  const byHand = spec.headers !== undefined && spec.security === undefined;
  const rawNames = new Set(rawHeaders.map(([name]) => name.toLowerCase()));
  const derived = new Set<string>();

  const covered = (scheme: OpenApiSecurityScheme): boolean => {
    const placement = placementOf(scheme);
    if (placement === undefined) return false;
    if (refs.has(scheme.name)) return true;
    if (placement.kind === "query") return false;
    return rawNames.has(placement.kind === "cookie" ? "cookie" : placement.name.toLowerCase());
  };

  const resolver: OpenApiCredentialResolver = async (request, context) => {
    const headers: Record<string, string> = {};
    const query: Record<string, string> = {};
    const cookies: string[] = [];
    for (const scheme of byHand ? [] : chooseRequirement(request.operationId, request.security, covered)) {
      const placement = placementOf(scheme);
      const ref = refs.get(scheme.name);
      // A scheme without a ref is covered by a raw header, added below.
      if (placement === undefined || ref === undefined) continue;
      const secret = await prism.credentials.resolve(ref, context);
      if (secret === undefined) {
        throw new OpenApiToolError("ERR_PRISM_OPENAPI_CREDENTIALS", `unresolved credential ref for security scheme ${scheme.name}`);
      }
      const { value } = secret;
      if (placement.kind === "header") headers[placement.name] = value;
      else if (placement.kind === "bearer") headers.Authorization = `Bearer ${value}`;
      else if (placement.kind === "basic") headers.Authorization = `Basic ${basicToken(scheme.name, value, derived)}`;
      else {
        const encoded = encodeURIComponent(value);
        if (encoded !== value) derived.add(encoded);
        if (placement.kind === "query") query[placement.name] = value;
        else cookies.push(`${placement.name}=${encoded}`);
      }
    }
    if (cookies.length > 0) headers.Cookie = cookies.join("; ");
    for (const [name, ref] of rawHeaders) {
      const secret = await prism.credentials.resolve(ref, context);
      if (secret === undefined) {
        throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", `unresolved credential ref for header ${name}`);
      }
      headers[name] = secret.value;
    }
    return { headers, query };
  };
  return { resolver, redactor: { redact: (value) => createSecretRedactor([...derived]).redact(value) } };
}

/**
 * The first alternative whose every scheme is covered. An alternative that sends a credential is
 * preferred to the anonymous one (`{}`), wherever the document lists it.
 */
function chooseRequirement(
  operationId: string,
  security: Requirements,
  covered: (scheme: OpenApiSecurityScheme) => boolean,
): readonly OpenApiSecurityScheme[] {
  if (security.length === 0) return [];
  const usable = security.filter((schemes) => schemes.every(covered));
  const chosen = usable.find((schemes) => schemes.length > 0) ?? usable[0];
  if (chosen !== undefined) return chosen;
  const names = security.map((schemes) => schemes.map((scheme) => `${scheme.name} (${scheme.type})`).join(" and ")).join(", or ");
  throw new OpenApiToolError(
    "ERR_PRISM_OPENAPI_CREDENTIALS",
    `operation ${operationId} needs a credential the spec's security config does not supply: ${names.slice(0, MAX_NAMES_CHARS)}`,
  );
}

/** Base64 of a `user:password` secret; registers the forms an API could echo. */
function basicToken(schemeName: string, value: string, derived: Set<string>): string {
  const colon = value.indexOf(":");
  if (colon < 0) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_CREDENTIALS", `the secret for security scheme ${schemeName} must be user:password`);
  }
  const token = Buffer.from(value, "utf8").toString("base64");
  derived.add(token);
  // With an API key as the user name the password is empty or a placeholder, and the user is the secret.
  const password = value.slice(colon + 1);
  const secretPart = password.length >= MIN_DERIVED_SECRET_CHARS ? password : value.slice(0, colon);
  if (secretPart.length >= MIN_DERIVED_SECRET_CHARS) derived.add(secretPart);
  return token;
}
