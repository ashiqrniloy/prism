import type { JsonObject } from "@arnilo/prism";
import { asRecord, optString, reqString } from "./args.js";
import { WorkToolError } from "./errors.js";

/** Characters of a search query. */
export const MAX_SEARCH_QUERY_CHARS = 1_024;
/** Microsoft Search returns at most 25 messages per page. */
export const MAX_MESSAGE_SEARCH_PAGE = 25;

export function searchQuery(args: JsonObject): string {
  const query = reqString(args, "query").trim();
  if (!query || query.length > MAX_SEARCH_QUERY_CHARS) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", `query must have 1 to ${MAX_SEARCH_QUERY_CHARS} characters`);
  }
  return query;
}

/** The query as Graph's `$search` value: in double quotes, with its own quotes and backslashes escaped. */
export function graphSearchValue(args: JsonObject): string {
  return `"${searchQuery(args).replace(/[\\"]/g, "\\$&")}"`;
}

/** The offset a Microsoft Search page starts at, from the `n:<digits>` page token of the page before it. */
export function searchOffset(args: JsonObject): number {
  const token = optString(args, "pageToken");
  if (token === undefined) return 0;
  if (!/^n:[0-9]{1,9}$/.test(token)) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "cursor is not a cursor this tool returned");
  return Number(token.slice(2));
}

/**
 * A Microsoft Search answer (Graph's `{ value: [response] }`, or the single response the m365 CLI prints)
 * as a list result: each hit's resource with the hit's id, and `nextPageToken` while there is more.
 */
export function searchPage(answer: unknown, offset: number, size: number): JsonObject {
  const outer = asRecord(answer);
  const response = Array.isArray(outer?.value) ? asRecord(outer.value[0]) : outer;
  const container = Array.isArray(response?.hitsContainers) ? asRecord(response.hitsContainers[0]) : undefined;
  const hits = Array.isArray(container?.hits) ? container.hits : [];
  const value = hits.slice(0, size).map((entry) => {
    const hit = asRecord(entry);
    const resource = asRecord(hit?.resource) ?? {};
    return { ...resource, id: hit?.hitId ?? resource.id ?? null } as JsonObject;
  });
  const more = container?.moreResultsAvailable === true;
  return {
    value,
    // An empty page that claims more would page forever.
    ...(more && hits.length > 0 ? { nextPageToken: `n:${offset + size}` } : {}),
    ...(hits.length > size || (more && hits.length === 0) ? { truncated: true } : {}),
  };
}
