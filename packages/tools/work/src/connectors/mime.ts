import type { JsonObject } from "@arnilo/prism";
import { optString, reqString } from "./args.js";
import { WorkToolError } from "./errors.js";

/** UTF-8 bytes per encoded word: 60 base64 characters, so a word stays under the 75 RFC 2047 allows. */
const ENCODED_WORD_BYTES = 45;

/** A header text; one with other characters than ASCII becomes RFC 2047 encoded words, split between characters. */
export function encodeHeaderText(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words: string[] = [];
  let word = "";
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > ENCODED_WORD_BYTES) {
      words.push(word);
      word = "";
      bytes = 0;
    }
    word += char;
    bytes += size;
  }
  words.push(word);
  return words.map((part) => `=?UTF-8?B?${Buffer.from(part, "utf8").toString("base64")}?=`).join("\r\n ");
}

/** A plain-text message for the Gmail API's `raw` field. `inReplyTo` and `references` thread a reply. */
export function rawMessage(args: JsonObject): string {
  const headers = [
    ["To", reqString(args, "to")],
    ["Subject", reqString(args, "subject")],
    ["Cc", optString(args, "cc")],
    ["Bcc", optString(args, "bcc")],
    ["From", optString(args, "from")],
    ["In-Reply-To", optString(args, "inReplyTo")],
    ["References", optString(args, "references")],
  ] as const;
  const lines = headers.flatMap(([name, value]) => {
    if (value === undefined) return [];
    if (/[\r\n]/.test(value)) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Mail headers cannot contain newlines");
    if (name === "Subject") return [`${name}: ${encodeHeaderText(value)}`];
    // One id per line: a long thread's list would pass the 998 characters a line may have.
    return [`${name}: ${name === "References" ? value.split(" ").join("\r\n ") : value}`];
  });
  const message = [...lines, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "", reqString(args, "body")].join("\r\n");
  return Buffer.from(message, "utf8").toString("base64url");
}
