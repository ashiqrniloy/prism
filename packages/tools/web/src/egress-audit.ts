/**
 * The audit trail of the web tools: one entry per page that a tool call asked a backend for (internal; the entry's types
 * are exported from `./types.js`).
 *
 * The tool layer keeps the entries of a call, because a failed fetch has no result to carry them. The package's
 * `tool.completed` observer takes them and emits one `web.fetch` package event each, whatever the call's outcome.
 */
import { DEFAULT_REDACT_QUERY } from "../../research/src/config.js";
import { stripUrl } from "../../research/src/urls.js";
import { callKey, forgetSession, remember } from "../../work/src/connectors/bounded-map.js";
import { snapshotWebEvidence } from "./normalize.js";
import type {
  WebDocument,
  WebDocumentEvidence,
  WebEgressEntry,
  WebEgressRecorder,
  WebEgressReport,
  WebEgressTrace,
  WebProvider,
} from "./types.js";

/** The package event name of one entry. */
export const WEB_FETCH_EVENT = "web.fetch";

/** The URL comes from the model or a server, so its recorded form is bounded. */
const MAX_AUDIT_URL_CHARS = 2_048;
const MAX_CONTENT_TYPE_CHARS = 128;

/**
 * Query parameters left out of a recorded URL. The session redactor replaces only secrets that it knows, in their literal
 * form; signatures of presigned URLs and percent-encoded values would pass it.
 */
const AUDIT_REDACT_QUERY = [
  ...DEFAULT_REDACT_QUERY,
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "x-goog-signature",
  "x-goog-credential",
  "awsaccesskeyid",
  "apikey",
  "api-key",
  "auth",
  "authorization",
  "client_secret",
  "code",
  "id_token",
  "jwt",
  "passwd",
  "password",
  "pwd",
  "refresh_token",
  "secret",
];

/** Keeps the entries of running calls until the kernel reports that a call has settled. */
export function createEgressRecorder(): WebEgressRecorder {
  const traces = new Map<string, OpenTrace>();
  return {
    open(sessionId, toolCallId) {
      const trace = createTrace();
      remember(traces, callKey(sessionId, toolCallId), trace);
      return trace;
    },
    settle(sessionId, toolCallId) {
      const key = callKey(sessionId, toolCallId);
      const trace = traces.get(key);
      traces.delete(key);
      return trace?.finish() ?? [];
    },
    dropSession: (sessionId) => forgetSession(traces, sessionId),
  };
}

/** The trace of one tool call: the recorder's, or one of its own for a tool list built without the package. */
export function openEgressTrace(
  recorder: WebEgressRecorder | undefined,
  call: { readonly sessionId: string; readonly toolCallId: string },
): WebEgressTrace {
  return recorder?.open(call.sessionId, call.toolCallId) ?? createTrace();
}

interface OpenTrace extends WebEgressTrace {
  /** Everything known now. A target whose backend has not answered yet is recorded as aborted: the kernel ended the call. */
  finish(): readonly WebEgressEntry[];
}

interface Target {
  readonly backend: WebProvider;
  readonly urls: readonly string[];
  /** What the backend said itself. */
  readonly reported: WebEgressEntry[];
  /** One entry per URL, made from the operation's result or error. It counts only while the backend has said nothing. */
  derived: readonly WebEgressEntry[];
}

/**
 * One outcome per target. An abort rejects the caller before the backend has stopped, so the backend's own report can come
 * after the error: it then takes the error's place, because it knows how far the fetch got.
 */
function createTrace(): OpenTrace {
  const targets: Target[] = [];
  const entriesOf = ({ reported, derived }: Target) => (reported.length > 0 ? reported : derived);
  const failed = ({ backend, urls }: Target, error: string) => urls.map((url) => toEntry(backend, { url, error }));
  return {
    entries: () => targets.flatMap(entriesOf),
    async track(backend, urls, operation, describe) {
      const target: Target = { backend, urls, reported: [], derived: [] };
      targets.push(target);
      try {
        const value = await operation((report) => target.reported.push(toEntry(backend, report)));
        // A backend that reports nothing itself (hosted ones, custom adapters) is recorded from what it returned.
        if (target.reported.length === 0)
          target.derived = urls.map((url, index) => toEntry(backend, { ...describe(value, url, index), url }));
        return value;
      } catch (error) {
        target.derived = failed(target, codeOf(error));
        throw error;
      }
    },
    finish: () =>
      targets.flatMap((target) => {
        const known = entriesOf(target);
        return known.length > 0 ? known : failed(target, "ERR_PRISM_WEB_ABORTED");
      }),
  };
}

/** What a returned page says about its fetch. Obscura cannot say where it landed, so its final URL stays unknown. */
export function documentReport(url: string, page: WebDocument, cached = false): WebEgressReport {
  return {
    url,
    ...(page.provider === "obscura" ? {} : { finalUrl: page.url }),
    ...(page.redirects === undefined ? {} : { redirects: page.redirects }),
    ...(page.status === undefined ? {} : { status: page.status }),
    ...pageEvidence(page),
    ...(cached ? { cached } : {}),
  };
}

/** What the page was made from: the backend's own evidence, or the text it returned. */
export function pageEvidence(page: WebDocument): WebDocumentEvidence {
  return page.evidence ?? bodyEvidence(page.provider, page.url, page.markdown);
}

/** Size and hash of a body: the bytes the native backend read, or the text that a hosted backend returned. */
export function bodyEvidence(provider: WebProvider, url: string, body: string | Uint8Array, contentType?: string): WebDocumentEvidence {
  return {
    bytes: typeof body === "string" ? Buffer.byteLength(body, "utf8") : body.byteLength,
    sha256: snapshotWebEvidence({ url, body, provider }).contentHash,
    ...(contentType ? { contentType: contentType.slice(0, MAX_CONTENT_TYPE_CHARS) } : {}),
  };
}

/** The error code of a failed fetch, for its entry. Never the message, which can quote a server. */
export function codeOf(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : "ERR_PRISM_WEB_REQUEST";
}

function toEntry(backend: WebProvider, report: WebEgressReport): WebEgressEntry {
  const { url, finalUrl, redirects, cached, ...facts } = report;
  return {
    backend,
    url: auditUrl(url),
    ...(finalUrl === undefined ? {} : { finalUrl: auditUrl(finalUrl) }),
    ...(redirects === undefined || redirects.length === 0 ? {} : { redirects: redirects.map(auditUrl) }),
    ...facts,
    cached: cached === true,
    at: new Date().toISOString(),
  };
}

function auditUrl(raw: string): string {
  const url = stripUrl(raw, AUDIT_REDACT_QUERY);
  if (url === undefined) return "[not an http(s) URL]";
  return url.length > MAX_AUDIT_URL_CHARS ? `${url.slice(0, MAX_AUDIT_URL_CHARS)}…` : url;
}
