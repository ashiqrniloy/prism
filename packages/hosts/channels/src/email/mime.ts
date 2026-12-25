// A reply as one ASCII mail with CRLF lines. Header values are encoded or checked here, so no text of a model or a
// sender can start a header of its own.
import { randomUUID } from "node:crypto";
import type { ChannelReplyFile } from "../types.js";
import { domainOfAddress } from "./address.js";
import type { EmailThread } from "./threads.js";

const CRLF = "\r\n";
/** Bytes of UTF-8 in one encoded word: 60 base64 characters, within its 75-character limit. */
const ENCODED_WORD_BYTES = 45;
const LINE_CHARS = 76;

export interface EmailContent {
  readonly text: string;
  readonly html?: string;
  readonly files?: readonly ChannelReplyFile[];
}

/** An unstructured header value: ASCII as it is, anything else as UTF-8 encoded words (RFC 2047). */
function headerText(value: string): string {
  const line = value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
  if (/^[\x20-\x7e]*$/.test(line) && !line.includes("=?")) return line;
  const words: string[] = [];
  let word = "";
  for (const point of line) {
    if (Buffer.byteLength(word + point) > ENCODED_WORD_BYTES) {
      words.push(word);
      word = "";
    }
    word += point;
  }
  words.push(word);
  return words.map((part) => `=?utf-8?B?${Buffer.from(part).toString("base64")}?=`).join(`${CRLF} `);
}

/** Quoted-printable of UTF-8 text (RFC 2045): printable ASCII stays readable, and no line passes 76 characters. */
function quotedPrintable(text: string): string {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => {
      const bytes = Buffer.from(line);
      let out = "";
      let length = 0;
      for (const [index, byte] of bytes.entries()) {
        const space = (byte === 0x20 || byte === 0x09) && index < bytes.length - 1;
        const literal = space || (byte > 0x20 && byte < 0x7f && byte !== 0x3d);
        const unit = literal ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, "0")}`;
        if (length + unit.length >= LINE_CHARS) {
          out += `=${CRLF}`;
          length = 0;
        }
        out += unit;
        length += unit.length;
      }
      return out;
    })
    .join(CRLF);
}

function textPart(type: "plain" | "html", text: string): string {
  return [`Content-Type: text/${type}; charset=utf-8`, "Content-Transfer-Encoding: quoted-printable", "", quotedPrintable(text)].join(CRLF);
}

function filePart(file: ChannelReplyFile): string {
  const type = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(file.mimeType) ? file.mimeType : "application/octet-stream";
  // Percent-encoded (RFC 2231), so a name can hold neither a quote nor a line break.
  const name = [...Buffer.from(file.fileName)]
    .map((byte) =>
      /[A-Za-z0-9._-]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
    )
    .join("");
  const base64 = Buffer.from(file.bytes).toString("base64");
  return [
    `Content-Type: ${type}`,
    `Content-Disposition: attachment; filename*=utf-8''${name}`,
    "Content-Transfer-Encoding: base64",
    "",
    base64.replace(/.{76}(?=.)/g, `$&${CRLF}`),
  ].join(CRLF);
}

/** `=` is always encoded in both transfer encodings, so a boundary that starts with it never occurs in a part. */
function multipart(subtype: "alternative" | "mixed", parts: readonly string[]): string {
  const boundary = `=_${randomUUID()}`;
  const body = parts.map((part) => `--${boundary}${CRLF}${part}${CRLF}`).join("");
  return `Content-Type: multipart/${subtype}; boundary="${boundary}"${CRLF}${CRLF}${body}--${boundary}--${CRLF}`;
}

export interface EmailMessage {
  readonly mime: string;
  readonly messageId: string;
}

/** The reply to the last mail of `thread`. `from` and the thread's address and ids are already checked to be plain ASCII. */
export function replyMessage(from: string, thread: EmailThread, content: EmailContent): EmailMessage {
  const messageId = `<${randomUUID()}@${domainOfAddress(from)}>`;
  const subject = /^re:/i.test(thread.subject) ? thread.subject : `Re: ${thread.subject}`;
  const text = textPart("plain", content.text);
  const body = content.html === undefined ? text : multipart("alternative", [text, textPart("html", content.html)]);
  const files = content.files ?? [];
  const answered = thread.ids.at(-1);
  const headers = [
    `From: ${from}`,
    `To: ${thread.to}`,
    `Subject: ${headerText(subject)}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${messageId}`,
    ...(answered === undefined ? [] : [`In-Reply-To: ${answered}`, `References: ${thread.ids.join(`${CRLF} `)}`]),
    "Auto-Submitted: auto-replied",
    "MIME-Version: 1.0",
  ];
  const entity = files.length === 0 ? body : multipart("mixed", [body, ...files.map(filePart)]);
  return { mime: `${headers.join(CRLF)}${CRLF}${entity}`, messageId };
}
