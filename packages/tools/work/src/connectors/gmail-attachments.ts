import { asRecord } from "./args.js";
import { WorkToolError } from "./errors.js";
import type { WorkInboundFile, WorkMailAttachment } from "./types.js";

/** The id of a message that is itself the attachment: Gmail gives its only part an empty part id. */
const ROOT_PART = "root";

/** One attached file of a Gmail message. */
export interface GmailAttachment extends WorkMailAttachment {
  /** Gmail's id for the bytes. It can change between two reads of a message, so tools use the part id. */
  readonly attachmentId?: string;
  /** Base64url bytes of a small attachment that came with the message. */
  readonly data?: string;
}

/** The attached files of a Gmail message payload, in order. */
export function gmailAttachments(payload: unknown): GmailAttachment[] {
  const out: GmailAttachment[] = [];
  const stack: unknown[] = [payload];
  while (stack.length > 0) {
    const part = asRecord(stack.pop());
    if (!part) continue;
    const attachment = attachmentOf(part);
    if (attachment) out.push(attachment);
    if (Array.isArray(part.parts)) stack.push(...[...part.parts].reverse());
  }
  return out;
}

function attachmentOf(part: Record<string, unknown>): GmailAttachment | undefined {
  const body = asRecord(part.body);
  const name = text(part.filename);
  const attachmentId = text(body?.attachmentId);
  if (name === undefined && attachmentId === undefined) return undefined;
  const mimeType = text(part.mimeType);
  const data = text(body?.data);
  return {
    id: text(part.partId) ?? ROOT_PART,
    ...(name === undefined ? {} : { name }),
    ...(mimeType === undefined ? {} : { mimeType }),
    ...(typeof body?.size === "number" ? { size: body.size } : {}),
    ...(attachmentId === undefined ? {} : { attachmentId }),
    ...(data === undefined ? {} : { data }),
  };
}

/**
 * One attachment of a Gmail message, by the id `gws_mail_get` lists. Its size is checked before `fetchData`
 * asks for the bytes, and again after decoding.
 */
export async function readGmailAttachment(
  message: unknown,
  id: string,
  maxBytes: number,
  fetchData: (attachmentId: string, size: number) => Promise<unknown>,
): Promise<WorkInboundFile> {
  const found = gmailAttachments(asRecord(message)?.payload).find((attachment) => attachment.id === id);
  if (!found) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "The message has no attachment with this attachmentId");
  if ((found.size ?? 0) > maxBytes) throw tooLarge();
  const data = found.data ?? (found.attachmentId ? asRecord(await fetchData(found.attachmentId, found.size ?? maxBytes))?.data : undefined);
  if (typeof data !== "string") throw new WorkToolError("ERR_PRISM_WORK_HTTP", "Connector attachment download had no data");
  const bytes = new Uint8Array(Buffer.from(data, "base64url"));
  if (bytes.byteLength > maxBytes) throw tooLarge();
  return {
    bytes,
    ...(found.name === undefined ? {} : { name: found.name }),
    ...(found.mimeType === undefined ? {} : { mimeType: found.mimeType }),
  };
}

/** Characters a JSON answer with `bytes` base64 bytes takes at most, with room for its other fields. */
export function base64JsonBytes(bytes: number): number {
  return Math.ceil(bytes / 3) * 4 + 64 * 1024;
}

export function tooLarge(): WorkToolError {
  return new WorkToolError("ERR_PRISM_WORK_LIMIT", "Attachment exceeds byte limit");
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}
