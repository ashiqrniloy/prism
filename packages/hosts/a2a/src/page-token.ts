import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isRecord } from "@arnilo/prism/util";
import { A2AError } from "./errors.js";

const MAX_TOKEN_LENGTH = 4096;

/**
 * Opaque page cursors for one handler. A token holds a position and is tagged, with a key made at start, over that
 * position and the `binding` (the caller and the query's filters): with another caller, other filters, or after a
 * restart it is refused.
 */
export interface PageTokens {
  issue(position: Readonly<Record<string, string>>, binding: readonly unknown[]): string;
  read(token: string, binding: readonly unknown[]): Readonly<Record<string, unknown>>;
}

export function createPageTokens(): PageTokens {
  const key = randomBytes(32);
  const tagOf = (body: string, binding: readonly unknown[]) =>
    createHmac("sha256", key)
      .update(JSON.stringify([body, ...binding]))
      .digest();
  return {
    issue(position, binding) {
      const body = Buffer.from(JSON.stringify(position)).toString("base64url");
      return `${body}.${tagOf(body, binding).toString("base64url")}`;
    },
    read(token, binding) {
      const [body = "", tag = ""] = token.length <= MAX_TOKEN_LENGTH ? token.split(".") : [];
      const presented = Buffer.from(tag, "base64url");
      const expected = tagOf(body, binding);
      if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
        throw new A2AError("invalidParams", "pageToken is not valid for this request");
      }
      const position: unknown = JSON.parse(Buffer.from(body, "base64url").toString());
      return isRecord(position) ? position : {};
    },
  };
}
