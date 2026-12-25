import { assertSsrfAllowedUrl, MediaContentError, type SecretRedactor, type SsrfPolicy } from "@arnilo/prism";
import { isLoopbackHostname, pinnedFetch } from "@arnilo/prism/net";
import { ignore } from "@arnilo/prism/util";
import { canonicalJson } from "./canonical.js";
import { PolicyError } from "./errors.js";
import { createPolicyEvaluator } from "./evaluator.js";
import { createPolicyInputReader, type PolicyInputOptions, pointerProblem } from "./input.js";
import { DEFAULT_POLICY_LIMITS } from "./limits.js";
import { assertNoUnrestrictedPayload } from "./prepare.js";
import type { PolicyEvaluateRequest, PolicyEvaluateResult, PolicyEvaluator } from "./types.js";

/**
 * OPA REST decision adapter (plan 011 Task 2): `POST /v1/data/<path>` with
 * `{"input": <document>}` over native fetch. No OPA SDK dependency.
 *
 * - Endpoint URL is host-pinned and SSRF-checked (`assertSsrfAllowedUrl`);
 *   an SSRF refusal (URL precheck or pinned DNS) is `ERR_PRISM_OPA_SSRF_DENIED`
 *   and fails closed like the transport codes below (plan 259 Task 2). `ssrf`
 *   names a private endpoint the host trusts; a loopback endpoint it names is
 *   reached over plaintext `http:` (a sidecar), any other host needs `https:`.
 * - `headers` resolves request headers per evaluation (rotation); a throw is
 *   `ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE` and never carries a header value.
 * - Default input carries only redacted actor refs (tenant/account/user/
 *   principal/sponsor/scopes + action + resource) — never prompts, tool args,
 *   JWTs, or credentials. Hosts opt into the effects, listed arguments, and
 *   identity groups with `input`, or build the document with `mapInput`;
 *   top-level payload-like keys are rejected (`ERR_PRISM_POLICY_PAYLOAD`).
 * - Timeout/transport/parse/bounds/version/mapping failures fail closed:
 *   `onFailure: "deny"` (default) returns a deny result (recorded by
 *   `evaluateAndAppend`); `onFailure: "escalate"` rethrows the `PolicyError`.
 * - `requirePolicyVersion` sends `provenance=true` and requires at least one
 *   OPA bundle revision to match; stale/missing provenance fails closed
 *   (`ERR_PRISM_OPA_VERSION_MISMATCH`).
 * - Redirects are never followed; response body read is capped; retries are
 *   bounded (default 0, hard 2) and only for timeout/transport/5xx.
 * - Decision cache (plan 259 Task 4): a mapped decision carrying `expiresAt` is
 *   cached under the canonical JSON of the input document (after `mapInput`)
 *   until `expiresAt` or `cacheMaxAgeMs`, whichever is earlier; at most
 *   `cacheMaxEntries` entries, least recently used dropped first (`0`
 *   disables). A decision without `expiresAt` and any failure are never
 *   cached. A hit skips the `headers` resolve and the request, and carries the
 *   evidence ref `opa_cache:hit`.
 * - Frozen error codes: ERR_PRISM_OPA_TIMEOUT, ERR_PRISM_OPA_TRANSPORT,
 *   ERR_PRISM_OPA_RESPONSE_PARSE, ERR_PRISM_OPA_RESPONSE_BOUNDS,
 *   ERR_PRISM_OPA_DECISION_MAPPING, ERR_PRISM_OPA_VERSION_MISMATCH,
 *   ERR_PRISM_OPA_SSRF_DENIED, ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE.
 */

export type OpaDecisionDocument = Readonly<Record<string, unknown>>;

const OUTCOMES = new Set<PolicyEvaluateResult["outcome"]>(["allow", "deny", "modify", "approval"]);
const RETRYABLE_CODES = new Set(["ERR_PRISM_OPA_TIMEOUT", "ERR_PRISM_OPA_TRANSPORT"]);

interface OpaLimits {
  timeoutMs: number;
  maxInputBytes: number;
  maxResponseBytes: number;
  maxRetries: number;
}

const DEFAULT_OPA_LIMITS: OpaLimits = Object.freeze({
  timeoutMs: 2000,
  maxInputBytes: 16 * 1024,
  maxResponseBytes: 64 * 1024,
  maxRetries: 0,
});

function resolveOpaLimits(input: Partial<OpaLimits> = {}): OpaLimits {
  const out = {} as OpaLimits;
  for (const key of Object.keys(DEFAULT_OPA_LIMITS) as (keyof OpaLimits)[]) {
    const value = input[key] ?? DEFAULT_OPA_LIMITS[key];
    // Host-set: the host's value is the cap (plan 239 Task 5).
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new PolicyError(`${key} must be a non-negative safe integer`, "ERR_PRISM_POLICY_LIMITS");
    }
    out[key] = value;
  }
  return out;
}

/** Transport-level error carrying HTTP status (retry policy distinguishes 5xx). */
class OpaFetchError extends PolicyError {
  readonly status?: number;
  constructor(message: string, code: string, status?: number) {
    super(message, code);
    this.status = status;
  }
}

/** Default input builder: redacted actor refs only; context omitted by design. */
function defaultOpaMapInput(request: PolicyEvaluateRequest): OpaDecisionDocument {
  const id = request.identity;
  return Object.freeze({
    action: request.action,
    resource: Object.freeze({ kind: request.resource.kind, id: request.resource.id }),
    identity: Object.freeze({
      tenantId: id.tenantId,
      ...(id.accountId !== undefined ? { accountId: id.accountId } : {}),
      ...(id.userId !== undefined ? { userId: id.userId } : {}),
      principal: Object.freeze({ kind: id.principal.kind, id: id.principal.id }),
      ...(id.sponsor !== undefined ? { sponsorId: id.sponsor.id } : {}),
      ...(id.scopes?.length ? { scopes: Object.freeze([...id.scopes]) } : {}),
    }),
  });
}

/** The default document plus the facts `input` lists. An unset or inapplicable fact adds no key. */
function mapInputWith(options: PolicyInputOptions): (request: PolicyEvaluateRequest) => OpaDecisionDocument {
  for (const pointer of options.arguments ?? []) {
    const problem = pointerProblem(pointer);
    if (problem) throw new PolicyError(`input.arguments entry ${problem}`, "ERR_PRISM_POLICY_VALIDATION");
  }
  const read = createPolicyInputReader(options);
  return (request) => {
    const base = defaultOpaMapInput(request);
    const { groups, ...facts } = read(request);
    return { ...base, ...(groups ? { identity: { ...(base.identity as object), groups } } : {}), ...facts };
  };
}

function mappingError(message: string): PolicyError {
  return new PolicyError(message, "ERR_PRISM_OPA_DECISION_MAPPING");
}

/** Default decision mapper: boolean, `{allow}`, or `{outcome, reason?, evidenceRefs?, expiresAt?}`. */
function defaultOpaMapDecision(decision: unknown): PolicyEvaluateResult {
  if (typeof decision === "boolean") return { outcome: decision ? "allow" : "deny" };
  if (typeof decision !== "object" || decision === null) {
    throw mappingError("OPA decision must be boolean or object");
  }
  const doc = decision as Record<string, unknown>;
  const outcome = doc.outcome !== undefined ? doc.outcome : typeof doc.allow === "boolean" ? (doc.allow ? "allow" : "deny") : undefined;
  if (typeof outcome !== "string" || !OUTCOMES.has(outcome as PolicyEvaluateResult["outcome"])) {
    throw mappingError("OPA decision outcome must be allow|deny|modify|approval");
  }
  const normalized = outcome as PolicyEvaluateResult["outcome"];
  if (doc.reason !== undefined && (typeof doc.reason !== "string" || !doc.reason.trim())) {
    throw mappingError("OPA decision reason must be a non-empty string");
  }
  if (
    doc.evidenceRefs !== undefined &&
    (!Array.isArray(doc.evidenceRefs) || !doc.evidenceRefs.every((ref) => typeof ref === "string" && ref.trim()))
  ) {
    throw mappingError("OPA decision evidenceRefs must be an array of strings");
  }
  if (doc.expiresAt !== undefined && (typeof doc.expiresAt !== "string" || !Number.isFinite(Date.parse(doc.expiresAt)))) {
    throw mappingError("OPA decision expiresAt must be an ISO timestamp");
  }
  return {
    outcome: normalized,
    ...(doc.reason !== undefined ? { reason: doc.reason as string } : {}),
    ...(doc.evidenceRefs !== undefined ? { evidenceRefs: [...(doc.evidenceRefs as string[])] } : {}),
    ...(doc.expiresAt !== undefined ? { expiresAt: doc.expiresAt as string } : {}),
  };
}

export interface OpaPolicyEvaluatorOptions {
  /** Host-pinned OPA decision URL, e.g. `https://opa:8181/v1/data/prism/allow`. */
  readonly url: string;
  readonly policyId: string;
  readonly policyVersion: string;
  /** Bounded input builder; default is `defaultOpaMapInput` (redacted refs only). */
  readonly mapInput?: (request: PolicyEvaluateRequest) => OpaDecisionDocument | Promise<OpaDecisionDocument>;
  /**
   * Adds call facts to the default document: top-level `effects` and `arguments` (tool calls only), and
   * `identity.groups`. The one way `arguments` may be sent. Cannot be combined with `mapInput`.
   */
  readonly input?: PolicyInputOptions;
  /** Decision mapper; default is `defaultOpaMapDecision`. */
  readonly mapDecision?: (decision: unknown) => PolicyEvaluateResult | Promise<PolicyEvaluateResult>;
  /** Applied to mapped reason/evidenceRefs before the result leaves the adapter. */
  readonly redactor?: SecretRedactor;
  /** `deny` (default) returns a deny result on OPA failures; `escalate` rethrows. */
  readonly onFailure?: "deny" | "escalate";
  /** When set, sends `provenance=true` and requires a matching bundle revision. */
  readonly requirePolicyVersion?: string;
  readonly timeoutMs?: number;
  readonly maxInputBytes?: number;
  readonly maxResponseBytes?: number;
  readonly maxRetries?: number;
  /** Exact hosts or CIDRs the endpoint may be; a listed loopback host may use plaintext `http:`. */
  readonly ssrf?: SsrfPolicy;
  /**
   * Request headers, resolved once per evaluation so a rotated credential is sent on the next call.
   * A `PolicyError` it throws keeps its message (never put a header value in it); any other throw is
   * reported without its message. Either way the evaluation fails as `ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE`.
   */
  readonly headers?: (request: PolicyEvaluateRequest) => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;
  /** Most cached decisions (default 1,024); `0` disables the cache. Only decisions with `expiresAt` are cached. */
  readonly cacheMaxEntries?: number;
  /** Longest a cached decision is served, in ms (default 60,000); never past the decision's own `expiresAt`. */
  readonly cacheMaxAgeMs?: number;
  readonly fetch?: typeof fetch;
}

/** The evidence ref a decision served from the cache carries. */
const CACHE_HIT_REF = "opa_cache:hit";

const DEFAULT_CACHE_MAX_ENTRIES = 1024;
const DEFAULT_CACHE_MAX_AGE_MS = 60_000;

interface CachedDecision {
  readonly result: PolicyEvaluateResult;
  readonly until: number;
}

/** Bounded LRU of fresh decisions, keyed by the canonical input document. */
function createDecisionCache(maxEntries: number, maxAgeMs: number) {
  const entries = new Map<string, CachedDecision>();
  return {
    get(key: string): PolicyEvaluateResult | undefined {
      const hit = entries.get(key);
      if (!hit) return undefined;
      entries.delete(key);
      if (Date.now() >= hit.until) return undefined;
      entries.set(key, hit);
      return hit.result;
    },
    set(key: string, result: PolicyEvaluateResult): void {
      if (maxEntries === 0 || result.expiresAt === undefined) return;
      const now = Date.now();
      const until = Math.min(Date.parse(result.expiresAt), now + maxAgeMs);
      if (!(until > now)) return;
      entries.delete(key);
      const stored = Object.freeze({
        ...result,
        ...(result.evidenceRefs ? { evidenceRefs: Object.freeze([...result.evidenceRefs]) } : {}),
      });
      entries.set(key, { result: stored, until });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value as string);
    },
  };
}

function cacheSetting(name: string, value: number | undefined, fallback: number): number {
  const out = value ?? fallback;
  // Host-set: the host's value is the cap (plan 239 Task 5).
  if (!Number.isSafeInteger(out) || out < 0)
    throw new PolicyError(`${name} must be a non-negative safe integer`, "ERR_PRISM_POLICY_LIMITS");
  return out;
}

/** The canonical input document, or undefined when it is not canonical JSON (then the decision is not cached). */
function cacheKey(doc: OpaDecisionDocument): string | undefined {
  try {
    return canonicalJson(doc);
  } catch {
    return undefined;
  }
}

function withCacheHitRef(result: PolicyEvaluateResult): PolicyEvaluateResult {
  const refs = [CACHE_HIT_REF, ...(result.evidenceRefs ?? []).filter((ref) => ref !== CACHE_HIT_REF)];
  return { ...result, evidenceRefs: refs.slice(0, DEFAULT_POLICY_LIMITS.maxEvidenceRefs) };
}

const FAILURE_REASONS: Record<string, string> = {
  ERR_PRISM_OPA_TIMEOUT: "OPA decision timed out",
  ERR_PRISM_OPA_TRANSPORT: "OPA endpoint unavailable",
  ERR_PRISM_OPA_RESPONSE_PARSE: "OPA response malformed",
  ERR_PRISM_OPA_RESPONSE_BOUNDS: "OPA response exceeded bounds",
  ERR_PRISM_OPA_VERSION_MISMATCH: "OPA policy version mismatch",
  ERR_PRISM_OPA_DECISION_MAPPING: "OPA decision could not be mapped",
  ERR_PRISM_OPA_SSRF_DENIED: "OPA endpoint host is not allowed",
  ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE: "OPA credential unavailable",
};

const SSRF_DENIED = "ERR_PRISM_OPA_SSRF_DENIED";
const CREDENTIAL_UNAVAILABLE = "ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE";

/** An SSRF refusal as the named OPA code; the host name stays out of the reason. */
function ssrfDenied(): PolicyError {
  return new PolicyError(FAILURE_REASONS[SSRF_DENIED]!, SSRF_DENIED);
}

function isSsrfRefusal(error: unknown): boolean {
  return error instanceof MediaContentError && (error.code === "ssrf_denied" || error.code === "unsupported_url_scheme");
}

async function resolveRequestHeaders(
  headers: OpaPolicyEvaluatorOptions["headers"],
  request: PolicyEvaluateRequest,
): Promise<Readonly<Record<string, string>> | undefined> {
  if (!headers) return undefined;
  try {
    return await headers(request);
  } catch (error) {
    throw new PolicyError(error instanceof PolicyError ? error.message : "OPA headers could not be resolved", CREDENTIAL_UNAVAILABLE);
  }
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let out = "";
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(ignore("the oversized response is rejected below; cancelling the body is cleanup"));
      throw new PolicyError(`OPA response exceeds ${maxBytes} bytes`, "ERR_PRISM_OPA_RESPONSE_BOUNDS");
    }
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

interface OpaEnvelope {
  readonly result: unknown;
  readonly provenance?: { readonly bundles?: Readonly<Record<string, { readonly revision?: string }>> };
}

/** One bounded POST attempt; throws PolicyError (an SSRF refusal is `ERR_PRISM_OPA_SSRF_DENIED`). */
async function callOpa(
  url: URL,
  body: string,
  request: PolicyEvaluateRequest,
  limits: OpaLimits,
  ssrf: SsrfPolicy | undefined,
  fetchImpl: typeof fetch,
  headers: Readonly<Record<string, string>> | undefined,
): Promise<OpaEnvelope> {
  try {
    assertSsrfAllowedUrl(url.toString(), ssrf);
  } catch (error) {
    if (isSsrfRefusal(error)) throw ssrfDenied();
    throw error;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limits.timeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", accept: "application/json" },
      body,
      signal,
      redirect: "manual",
    });
  } catch (error) {
    // A refused address (URL or pinned DNS answer) is the SSRF code; a redirect, failed lookup, or
    // timeout from the pinned fetch is a transport failure like any other.
    if (isSsrfRefusal(error)) throw ssrfDenied();
    if (request.signal?.aborted) throw error;
    if (error instanceof Error && error.name === "AbortError") {
      throw new OpaFetchError("OPA decision timed out", "ERR_PRISM_OPA_TIMEOUT");
    }
    throw new OpaFetchError("OPA endpoint unreachable", "ERR_PRISM_OPA_TRANSPORT");
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    // Never follow redirects; 5xx is retryable, other statuses fail immediately.
    throw new OpaFetchError(`OPA endpoint returned HTTP ${response.status}`, "ERR_PRISM_OPA_TRANSPORT", response.status);
  }
  const text = await readBoundedBody(response, limits.maxResponseBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PolicyError("OPA response is not valid JSON", "ERR_PRISM_OPA_RESPONSE_PARSE");
  }
  if (typeof parsed !== "object" || parsed === null || !("result" in parsed)) {
    throw new PolicyError("OPA response missing result", "ERR_PRISM_OPA_RESPONSE_PARSE");
  }
  return parsed as OpaEnvelope;
}

/** OPA REST decision evaluator (see module comment). */
export function createOpaPolicyEvaluator(options: OpaPolicyEvaluatorOptions): PolicyEvaluator {
  if (!options.url?.trim()) throw new PolicyError("url required", "ERR_PRISM_POLICY_VALIDATION");
  let url: URL;
  try {
    url = new URL(options.url);
  } catch {
    throw new PolicyError("url must be an absolute URL", "ERR_PRISM_POLICY_VALIDATION");
  }
  const limits = resolveOpaLimits({
    timeoutMs: options.timeoutMs,
    maxInputBytes: options.maxInputBytes,
    maxResponseBytes: options.maxResponseBytes,
    maxRetries: options.maxRetries,
  });
  const cacheMaxEntries = cacheSetting("cacheMaxEntries", options.cacheMaxEntries, DEFAULT_CACHE_MAX_ENTRIES);
  const cache =
    cacheMaxEntries > 0
      ? createDecisionCache(cacheMaxEntries, cacheSetting("cacheMaxAgeMs", options.cacheMaxAgeMs, DEFAULT_CACHE_MAX_AGE_MS))
      : undefined;
  const onFailure = options.onFailure ?? "deny";
  if (options.input && options.mapInput) {
    throw new PolicyError("input and mapInput cannot be combined", "ERR_PRISM_POLICY_VALIDATION");
  }
  const mapInput = options.input ? mapInputWith(options.input) : (options.mapInput ?? defaultOpaMapInput);
  const mapDecision = options.mapDecision ?? defaultOpaMapDecision;
  // A loopback endpoint the host names in `ssrf` (a sidecar) is reached over plaintext and must
  // resolve to loopback; `callOpa` has already checked the URL against that allow-list.
  const allowLoopback =
    isLoopbackHostname(url.hostname) && Boolean(options.ssrf?.allowedHostnames?.length || options.ssrf?.allowedCidrs?.length);
  const pinnedEvaluateFetch = (input: RequestInfo | URL, init?: RequestInit) => {
    // Default path: DNS-pinned, redirect-free OPA decision fetches via the core
    // pinnedFetch primitive (0.2.1 task 4); hosts may inject their own fetch.
    const url = new URL(String(input));
    return pinnedFetch(url, init, {
      errorPrefix: "OPA decision",
      hostnameErrorPrefix: "OPA decision",
      allowLoopback,
      ssrf: options.ssrf,
    });
  };
  const fetchImpl = options.fetch ?? (pinnedEvaluateFetch as typeof fetch);
  if (options.requirePolicyVersion !== undefined && !options.requirePolicyVersion.trim()) {
    throw new PolicyError("requirePolicyVersion must be a non-empty string", "ERR_PRISM_POLICY_VALIDATION");
  }
  if (options.requirePolicyVersion) url.searchParams.set("provenance", "true");

  return createPolicyEvaluator({
    policyId: options.policyId,
    policyVersion: options.policyVersion,
    async evaluate(request) {
      let envelope: OpaEnvelope;
      let key: string | undefined;
      try {
        const doc = await mapInput(request);
        if (typeof doc !== "object" || doc === null) {
          throw new PolicyError("mapInput must return an object", "ERR_PRISM_POLICY_VALIDATION");
        }
        // `input` builds its own document and holds only listed arguments; a host-built one is checked.
        if (!options.input) assertNoUnrestrictedPayload(doc);
        // Before the headers resolve: a fresh hit costs no credentials resolve and no request.
        key = cache ? cacheKey(doc) : undefined;
        const cached = key !== undefined ? cache?.get(key) : undefined;
        if (cached) return withCacheHitRef(cached);
        let body: string;
        try {
          body = JSON.stringify({ input: doc });
        } catch {
          throw new PolicyError("OPA input is not JSON-serializable", "ERR_PRISM_POLICY_VALIDATION");
        }
        if (Buffer.byteLength(body, "utf8") > limits.maxInputBytes) {
          throw new PolicyError(`OPA input exceeds ${limits.maxInputBytes} bytes`, "ERR_PRISM_OPA_RESPONSE_BOUNDS");
        }
        const headers = await resolveRequestHeaders(options.headers, request);
        envelope = await retryingCall(url, body, request, limits, options.ssrf, fetchImpl, headers);
      } catch (error) {
        return handleFailure(error, onFailure);
      }

      if (options.requirePolicyVersion) {
        const bundles = envelope.provenance?.bundles;
        const match = bundles ? Object.values(bundles).some((bundle) => bundle?.revision === options.requirePolicyVersion) : false;
        if (!match) {
          const error = new PolicyError(
            `OPA bundle revision does not match ${options.requirePolicyVersion}`,
            "ERR_PRISM_OPA_VERSION_MISMATCH",
          );
          return handleFailure(error, onFailure);
        }
      }

      let result: PolicyEvaluateResult;
      try {
        result = await mapDecision(envelope.result);
      } catch (error) {
        if (error instanceof PolicyError) return handleFailure(error, onFailure);
        throw error;
      }
      if (options.redactor) {
        result = {
          ...result,
          ...(result.reason !== undefined ? { reason: options.redactor.redact(result.reason) } : {}),
          ...(result.evidenceRefs !== undefined ? { evidenceRefs: options.redactor.redact([...result.evidenceRefs]) } : {}),
        };
      }
      if (key !== undefined) cache?.set(key, result);
      return result;
    },
  });
}

async function retryingCall(
  url: URL,
  body: string,
  request: PolicyEvaluateRequest,
  limits: OpaLimits,
  ssrf: SsrfPolicy | undefined,
  fetchImpl: typeof fetch,
  headers: Readonly<Record<string, string>> | undefined,
): Promise<OpaEnvelope> {
  let last: unknown;
  for (let attempt = 0; attempt <= limits.maxRetries; attempt++) {
    try {
      return await callOpa(url, body, request, limits, ssrf, fetchImpl, headers);
    } catch (error) {
      last = error;
      if (attempt < limits.maxRetries && isRetryable(error)) continue;
      throw error;
    }
  }
  throw last;
}

function isRetryable(error: unknown): boolean {
  if (error instanceof OpaFetchError) {
    return RETRYABLE_CODES.has(error.code) && (error.status === undefined || error.status >= 500);
  }
  return false;
}

function handleFailure(error: unknown, onFailure: "deny" | "escalate"): PolicyEvaluateResult | never {
  if (onFailure === "escalate") throw error;
  if (error instanceof PolicyError && error.code === CREDENTIAL_UNAVAILABLE) {
    // The detail names the header and its ref, never a value.
    return { outcome: "deny", reason: `${FAILURE_REASONS[CREDENTIAL_UNAVAILABLE]}: ${error.message}` };
  }
  if (error instanceof PolicyError && FAILURE_REASONS[error.code]) {
    return { outcome: "deny", reason: FAILURE_REASONS[error.code] };
  }
  throw error;
}
