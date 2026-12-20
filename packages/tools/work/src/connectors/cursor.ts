import { WorkToolError } from "./errors.js";

/** Longest cursor a list tool accepts back (characters of base64url). */
const MAX_CURSOR_LENGTH = 8_192;

/**
 * A list tool's `nextCursor`: the provider's page token, bound to the tool that returned it,
 * base64url-encoded. It never carries a URL; the adapter rebuilds the next request on its own origin.
 */
export function encodeCursor(tool: string, pageToken: string): string {
  return Buffer.from(`${tool}:${pageToken}`, "utf8").toString("base64url");
}

/** The page token in a cursor `tool` returned. A cursor from another tool, or a malformed one, is `ERR_PRISM_WORK_INPUT`. */
export function decodeCursor(tool: string, cursor: unknown): string {
  if (typeof cursor !== "string" || !cursor || cursor.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "cursor is not a cursor this tool returned");
  }
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  const prefix = `${tool}:`;
  const token = text.startsWith(prefix) ? text.slice(prefix.length) : "";
  if (!token || token.includes("\0")) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "cursor is not a cursor this tool returned");
  return token;
}
