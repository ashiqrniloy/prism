// Plan 270 Task 2: files on the final reply. The runtime takes them from the final message's content blocks
// (bytes only, never a URL the model names), bounded by the channel limits; each adapter sends them after the
// text through `deliverFiles`, so a refused upload never fails a text that already landed.
import type { ContentBlock } from "@arnilo/prism";
import type { ChannelReplyFile, ChannelReplyRecord, ChannelSendResult, ResolvedChannelLimits } from "./types.js";

export interface ReplyFiles {
  readonly files: readonly ChannelReplyFile[];
  /** Image and document blocks left out: over a limit, or without usable bytes. */
  readonly omitted: number;
}

export const NO_REPLY_FILES: ReplyFiles = Object.freeze({ files: Object.freeze([]), omitted: 0 });

const MAX_FILE_NAME_CHARS = 120;
const MIME_TYPE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,126}$/;
const TEXT_MIME = /^text\/|^application\/(?:json|xml|yaml|csv|javascript)$|\+(?:json|xml)$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "application/json": "json",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "text/html": "html",
};

/** The final message's `image` and `document` blocks as files. Text files pass the channel redactor like the reply text. */
export function collectReplyFiles(
  content: readonly ContentBlock[],
  limits: Pick<ResolvedChannelLimits, "maxOutboundFileBytes" | "maxOutboundFiles">,
  redact: (text: string) => string,
): ReplyFiles {
  const files: ChannelReplyFile[] = [];
  let omitted = 0;
  for (const block of content) {
    if (block.type !== "image" && block.type !== "document") continue;
    const declared = (block.type === "image" ? block.mimeType : block.mediaType)?.toLowerCase() ?? "";
    const mimeType = MIME_TYPE.test(declared) ? declared : block.type === "image" ? "image/png" : "application/octet-stream";
    const bytes = files.length < limits.maxOutboundFiles ? fileBytes(block.data, mimeType, limits.maxOutboundFileBytes, redact) : undefined;
    if (bytes === undefined) omitted += 1;
    else
      files.push({ kind: block.type, bytes, mimeType, fileName: fileName(redact(block.name ?? ""), block.type, mimeType, files.length) });
  }
  return { files, omitted };
}

function fileBytes(data: string | undefined, mimeType: string, maxBytes: number, redact: (text: string) => string): Uint8Array | undefined {
  // The size is known from the base64 length, so an oversize file is never decoded.
  if (data === undefined || Math.floor((data.length * 3) / 4) - 2 > maxBytes || !BASE64.test(data)) return undefined;
  const bytes = Buffer.from(data, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return undefined;
  if (!TEXT_MIME.test(mimeType)) return bytes;
  const text = bytes.toString("utf8");
  const redacted = redact(text);
  return redacted === text ? bytes : Buffer.from(redacted, "utf8");
}

/** The block's own name without a path or control characters, else `image-1.png`. */
function fileName(name: string, kind: ChannelReplyFile["kind"], mimeType: string, index: number): string {
  const safe = (name.split(/[/\\]/).pop() ?? "").replace(/[^\p{L}\p{N} ._()-]/gu, "_").replace(/^[. ]+/, "");
  // By code point: a cut never leaves half a surrogate pair.
  const base = [...safe].slice(0, MAX_FILE_NAME_CHARS).join("").trim();
  return base.length > 0 ? base : `${kind}-${index + 1}.${EXTENSIONS[mimeType] ?? "bin"}`;
}

function filesWere(count: number): string {
  return count === 1 ? "1 file was" : `${count} files were`;
}

export function omittedFilesNotice(omitted: number): string {
  return omitted === 0 ? "" : `[${filesWere(omitted)} not sent: too large, too many, or no content.]`;
}

/** The text of a resend: the journal keeps no file bytes, so it says how many files are missing. */
export function withoutFiles(record: ChannelReplyRecord): string {
  if (record.fileCount === undefined || record.fileCount === 0) return record.text;
  const notice = `[${filesWere(record.fileCount)} left out of this resend.]`;
  return record.text.length === 0 ? notice : `${record.text}\n\n${notice}`;
}

/**
 * Sends a reply's files one message each, after its text (`text` is that send's result, absent for a reply of
 * files only). A file that fails is counted, never retried by a resend of the text, and the chat is told through
 * `note`. The reply counts as delivered when anything of it landed.
 */
export async function deliverFiles(
  files: readonly ChannelReplyFile[] | undefined,
  text: { readonly messageId: string | undefined; readonly renderFallbacks?: number } | undefined,
  send: (file: ChannelReplyFile) => Promise<string | undefined>,
  note: (text: string) => Promise<unknown>,
): Promise<ChannelSendResult> {
  let failed = 0;
  let landed = text !== undefined;
  let messageId = text?.messageId;
  for (const file of files ?? []) {
    try {
      const id = await send(file);
      messageId ??= id;
      landed = true;
    } catch {
      failed += 1;
    }
  }
  if (failed > 0) {
    try {
      await note(`[${failed === 1 ? "1 file" : `${failed} files`} could not be sent.]`);
      landed = true;
    } catch {
      // The reason below still reaches the journal.
    }
  }
  return {
    delivered: landed,
    ...(messageId === undefined ? {} : { messageId }),
    ...(text?.renderFallbacks ? { renderFallbacks: text.renderFallbacks } : {}),
    ...(failed === 0 ? {} : { reason: `files_failed:${failed}` }),
  };
}
