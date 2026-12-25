import type { JsonObject, JsonValue, ToolExecutionContext } from "@arnilo/prism";
import { raceAbort } from "@arnilo/prism/net";
import { ignore } from "@arnilo/prism/util";
import { extractDraftRecipients } from "./draft-transitions.js";
import { WorkToolError } from "./errors.js";
import { assertContentHash, readUploadBytes } from "./file-bytes.js";
import type { AgentIdentity } from "./identity.js";
import { resolveWorkLimits } from "./limits.js";
import { htmlToText } from "./normalize.js";
import { oneLine } from "./one-line.js";
import type { WorkProvider, WorkToolsOptions } from "./types.js";

/** Default time one outbound check may take, in milliseconds. */
export const DEFAULT_OUTBOUND_TIMEOUT_MS = 10_000;
/** Longest delay a timer takes; a longer one would fire at once. */
const MAX_TIMER_MS = 2_147_483_647;
/** Characters of a service's reason the model sees. */
const MAX_REASON_CHARS = 200;
/** Payload keys that describe an upload's source: the host path stays out, the file itself is in `attachments`. */
const SOURCE_KEYS: ReadonlySet<string> = new Set(["filePath", "artifact", "contentHash", "byteLength"]);

/** A file a connector write is about to send. */
export interface WorkOutboundAttachment {
  /** The source file's name. The name an upload asks for, when it has one, is `target.name`. */
  readonly name?: string;
  readonly mimeType?: string;
  readonly bytes: Uint8Array;
  /** SHA-256 of `bytes`, in hex. The adapter sends only bytes with this hash. */
  readonly contentHash: string;
}

/** What an approved connector write is about to send. Every field the provider receives is in one of its parts. */
export interface WorkOutboundInput {
  /** The operation, such as `mail.send`, `file.share` or `docs.update`. */
  readonly op: string;
  readonly provider: WorkProvider;
  readonly identity: AgentIdentity;
  /** Lower-cased mail addresses and share domains. */
  readonly recipients: readonly string[];
  /** The mail subject, or the title of an event, task or new document. */
  readonly subject?: string;
  /** The body, inserted text or cell values as plain text; an HTML body is converted. */
  readonly text?: string;
  /** The raw body when it is HTML. Its comments, title, styles and attributes are sent too, and `text` has none of them. */
  readonly html?: string;
  /** The other fields that are sent: the file, folder, link, domain, role, sender or times. */
  readonly target: JsonObject;
  readonly attachments: readonly WorkOutboundAttachment[];
}

/** `reason` reaches the model, on one line and cut at 200 characters. */
export type WorkOutboundDecision = { readonly action: "allow" } | { readonly action: "deny"; readonly reason: string };

/**
 * The host's outbound content check, the package service `work.outbound`. It runs once per approved
 * write, just before the send. A throw, a timeout or any answer but `allow` sends nothing.
 */
export interface WorkOutboundInspector {
  inspect(input: WorkOutboundInput, signal: AbortSignal): Promise<WorkOutboundDecision> | WorkOutboundDecision;
}

/** Which payload keys of a write hold content. The keys not named here reach the check as `target`. */
export interface OutboundFields {
  readonly subject?: string;
  readonly text?: readonly string[];
  /** Whether the text is sent as HTML. */
  readonly html?: (payload: JsonObject) => boolean;
}

/** An approved write, as far as the outbound check needs it. */
export interface OutboundWrite {
  readonly options: WorkToolsOptions;
  readonly adapter: { readonly provider: WorkProvider; readonly identity: AgentIdentity };
  readonly op: string;
  readonly context: ToolExecutionContext;
  /** `"none"`: the operation sends no content and is not checked. */
  readonly outbound: OutboundFields | "none";
}

/**
 * Show an approved write to the host's outbound check and return the payload to send. An upload's
 * payload always names the hash of the bytes that were checked, so the adapter, which reads the file
 * again, refuses other bytes. Every failure is a `WorkToolError`, since nothing has been sent yet.
 */
export async function inspectOutbound(
  { options, adapter, op, context, outbound }: OutboundWrite,
  payload: JsonObject,
): Promise<JsonObject> {
  if (!options.outbound || outbound === "none") return payload;
  const attachment = await readAttachment(options, payload, context.signal);
  const input: WorkOutboundInput = {
    op,
    provider: adapter.provider,
    identity: adapter.identity,
    recipients: extractDraftRecipients(payload),
    ...outboundContent(outbound, payload),
    attachments: attachment ? [attachment] : [],
  };
  const decision = await decide(options.outbound, input, options.outboundTimeoutMs ?? DEFAULT_OUTBOUND_TIMEOUT_MS, context.signal);
  if (decision?.action !== "allow") {
    throw refused(decision?.action === "deny" && typeof decision.reason === "string" ? decision.reason : "the check gave no valid answer");
  }
  return attachment ? { ...payload, contentHash: attachment.contentHash } : payload;
}

function refused(reason: string): WorkToolError {
  return new WorkToolError("ERR_PRISM_WORK_POLICY", `outbound content refused: ${oneLine(reason, MAX_REASON_CHARS) || "no reason given"}`);
}

/** Ask the service under the timeout. Its own error text is not repeated: it may quote the content. */
async function decide(
  service: WorkOutboundInspector,
  input: WorkOutboundInput,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<WorkOutboundDecision | undefined> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), Math.min(timeoutMs, MAX_TIMER_MS));
  const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  try {
    combined.throwIfAborted();
    // An async call, so a service that throws at once rejects like any other.
    const answer = (async () => service.inspect(input, combined))();
    answer.catch(ignore("raceAbort reports it, except after an abort, when nobody reads it"));
    return await raceAbort(answer, combined);
  } catch (error) {
    ignore("the refusal below reports the failure without the service's text")(error);
    if (signal?.aborted) throw refused("the call was aborted during the check");
    throw refused(deadline.signal.aborted ? `the check timed out after ${timeoutMs}ms` : "the check failed");
  } finally {
    clearTimeout(timer);
  }
}

/** Read and hash an upload's bytes from its draft; undefined for a write without a file. */
async function readAttachment(
  options: WorkToolsOptions,
  payload: JsonObject,
  signal: AbortSignal | undefined,
): Promise<WorkOutboundAttachment | undefined> {
  if (payload.artifact === undefined && payload.filePath === undefined) return undefined;
  try {
    const { bytes, contentHash, name } = await readUploadBytes(
      payload,
      options.artifacts?.bodies,
      resolveWorkLimits(options.limits).maxFileBytes,
      signal,
      options.filesystem,
    );
    assertContentHash(payload, contentHash);
    const mimeType = (payload.artifact as JsonObject | undefined)?.mime;
    return { name, ...(typeof mimeType === "string" ? { mimeType } : {}), bytes, contentHash };
  } catch (error) {
    if (error instanceof WorkToolError) throw error;
    throw refused(signal?.aborted ? "the call was aborted during the check" : "the file could not be read for the check");
  }
}

function outboundContent(fields: OutboundFields, payload: JsonObject): Pick<WorkOutboundInput, "subject" | "text" | "html" | "target"> {
  const named = new Set([...(fields.subject ? [fields.subject] : []), ...(fields.text ?? [])]);
  const target = Object.fromEntries(Object.entries(payload).filter(([key]) => !named.has(key) && !SOURCE_KEYS.has(key)));
  const subject = fields.subject === undefined ? undefined : payload[fields.subject];
  const parts = (fields.text ?? []).flatMap((key) => (payload[key] === undefined ? [] : [plainText(payload[key])]));
  const raw = parts.length > 0 ? parts.join("\n") : undefined;
  const html = raw !== undefined && fields.html?.(payload) === true;
  return {
    ...(subject === undefined ? {} : { subject: plainText(subject) }),
    ...(raw === undefined ? {} : { text: html ? htmlToText(raw) : raw }),
    ...(html ? { html: raw } : {}),
    target,
  };
}

/** Every string and number in a payload value: the cells of a row separated by tabs, anything else by line breaks. */
function plainText(value: JsonValue): string {
  if (value === null || typeof value !== "object") return value === null ? "" : String(value);
  const isRow = Array.isArray(value) && value.every((cell) => cell === null || typeof cell !== "object");
  return Object.values(value as JsonObject)
    .map(plainText)
    .join(isRow ? "\t" : "\n");
}
