/**
 * Paged replay over a session's stored entries. Read-only: no run starts and no provider is consulted.
 * A cursor is the index of the next entry, so a page is a slice of the list the session already holds.
 */
import type { SessionEntry } from "@arnilo/prism";
import { DevtoolsError } from "./errors.js";

export const REPLAY_DEFAULT_LIMIT = 100;
/** Default largest page; `serveDevtools(agent, { maxPageSize })` sets another. */
export const REPLAY_MAX_LIMIT = 500;

export interface ReplayPage {
  readonly items: readonly SessionEntry[];
  readonly nextCursor?: string;
  readonly terminal: boolean;
}

export function replayPage(
  entries: readonly SessionEntry[],
  options: { readonly cursor?: string; readonly limit?: number; readonly maxLimit?: number } = {},
): ReplayPage {
  const start = parseCursor(options.cursor);
  const max = options.maxLimit ?? REPLAY_MAX_LIMIT;
  const limit = options.limit ?? Math.min(REPLAY_DEFAULT_LIMIT, max);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) {
    throw new DevtoolsError(`limit must be an integer from 1 to ${max}`, "ERR_PRISM_DEVTOOLS_QUERY");
  }
  if (start > entries.length) throw new DevtoolsError("cursor is past the last entry", "ERR_PRISM_DEVTOOLS_QUERY");
  const end = Math.min(entries.length, start + limit);
  const terminal = end === entries.length;
  return { items: entries.slice(start, end), terminal, ...(terminal ? {} : { nextCursor: String(end) }) };
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  if (!/^\d{1,15}$/.test(cursor)) throw new DevtoolsError("cursor must be a non-negative integer", "ERR_PRISM_DEVTOOLS_QUERY");
  return Number(cursor);
}
