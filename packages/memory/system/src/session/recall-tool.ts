/**
 * The session tier behind `memory.recall` (plan 219 Task 4: one recall surface). The session `recall` tool is retired:
 * `memory.recall` resolves STM ids (records Rehearsal released included, with their reason), searches this session's
 * STM records by query in a section of its own, pages the current branch from a cursor, and reads one original entry by
 * byte offset (plan 218.3 Task 4).
 *
 * Every answer comes from the executing session itself (`ToolExecutionContext.session`): an in-memory fold of its
 * branch, so a session reads only its own records and its ancestors' (a fork's branch holds its parent's entries), and
 * no store is queried for a session id. Every answer stays within the page bytes.
 *
 * With long-term memory on, its `memory.recall` takes this port. With `ltm: false`, {@link createSessionRecallTool}
 * registers a read-only `memory.recall` over the session tier alone, so an STM-only profile keeps recall.
 */
import type { JsonObject, SessionContext, ToolDefinition, ToolResult } from "@arnilo/prism";

import {
  hasText,
  MAX_RECALL_IDS,
  readRecallIds,
  renderSessionIdRecalls,
  SESSION_RECALL_PARAMETERS,
  type SessionIdRecall,
  type SessionRecall,
  withoutEmptyRecallArgs,
} from "../recall-surface.js";

import { isMemoryId } from "./ids.js";
import { foldObservationalMemoryLedger } from "./ledger.js";
import { DEFAULT_RECALL_PAGE_LIMIT, MIN_RECALL_PAGE_BYTES, resolveRecallPageBytes } from "./limits.js";
import {
  recallObservationalMemory,
  recallObservationalMemoryBranchPage,
  recallObservationalMemoryEntryPage,
  recallObservationalMemoryQuery,
} from "./recall.js";
import { entryOriginals, idsOriginals } from "./recall-sources.js";
import type { MemorySessionReader } from "./sources.js";

export interface SessionRecallOptions {
  /** The page size of a cursor page when the call carries none. Default {@link DEFAULT_RECALL_PAGE_LIMIT}. */
  readonly pageLimit?: number;
  /** Bytes one answer may carry. Default 16_384 (`DEFAULT_RECALL_PAGE_BYTES`), at least 1_024. */
  readonly pageBytes?: number;
  /** Ceiling on the model's `limit`. Default 100 (`DEFAULT_MAX_RECALL_PAGE_LIMIT`). */
  readonly maxPageLimit?: number;
  /** The executing session's secrets; every answer is redacted with them again on output. */
  readonly secretsFor?: (sessionId: string) => readonly (string | undefined)[];
  /** Whether the session tier is on for this session (`memory:session`). Off, it answers nothing. */
  readonly enabled: (session: SessionContext) => boolean;
  /**
   * The host's reader (plan 260.2 Task 6), resolved at each call: originals of records from linked sessions are read
   * through it. Absent, or answering `undefined`, those originals are unavailable.
   */
  readonly reader?: () => MemorySessionReader | undefined;
}

export function createSessionRecall(options: SessionRecallOptions): SessionRecall {
  const pageBytes = resolveRecallPageBytes(options.pageBytes);
  const maxPageLimit = options.maxPageLimit;
  if (maxPageLimit !== undefined && (!Number.isSafeInteger(maxPageLimit) || maxPageLimit < 1))
    throw new RangeError("maxPageLimit must be a positive safe integer");
  const secretsOf = (session: SessionContext) => options.secretsFor?.(session.id) ?? [];
  const reader = () => options.reader?.();
  return {
    enabled: (session) => options.enabled(session),
    async ids(session, ids, detail) {
      const candidates = ids.filter(isMemoryId);
      if (!options.enabled(session) || candidates.length === 0) return { records: [], unknown: [...ids] };
      const entries = await session.entries();
      const ledger = foldObservationalMemoryLedger(entries);
      // The answer stays within the page bytes: each record gets an equal share of them.
      const share = Math.max(MIN_RECALL_PAGE_BYTES, Math.floor(pageBytes / candidates.length));
      // Records from linked sessions and recorded events cite originals off this branch (plan 260.2 Task 6).
      const originals = await idsOriginals(ledger, session.id, candidates, detail === "full", reader);
      const records: SessionIdRecall[] = [];
      const unknown: string[] = [];
      for (const id of ids) {
        const result = isMemoryId(id)
          ? recallObservationalMemory(entries, id, secretsOf(session), {
              ledger,
              detail,
              pageBytes: share,
              ...(originals ? { originals } : {}),
            })
          : undefined;
        if (result === undefined || !result.found) {
          unknown.push(id);
          continue;
        }
        const { sourceEntries, ...value } = result;
        records.push({ ...value, ...(sourceEntries ? { sourceEntryIds: sourceEntries.map((entry) => entry.id) } : {}) });
      }
      return { records, unknown };
    },
    async query(session, query, limit) {
      if (!options.enabled(session))
        return { found: false, query, limit: limit ?? 0, tiers: ["stm"], hits: [], reason: "no_match", text: "Session memory is off." };
      return recallObservationalMemoryQuery(
        await session.entries(),
        { query, ...(limit === undefined ? {} : { limit }) },
        secretsOf(session),
        { pageBytes, ...(maxPageLimit === undefined ? {} : { maxPageLimit }) },
      );
    },
    async page(session, args) {
      if (!options.enabled(session)) return { found: false, reason: "session_memory_off", text: "Session memory is off for this session." };
      const entries = await session.entries();
      const secrets = secretsOf(session);
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      if (typeof args.entry === "string") {
        const originals = await entryOriginals(foldObservationalMemoryLedger(entries), session.id, args.entry.trim(), reader);
        // The model receives the value: the page travels once, in `text` (plan 218.3 Task 12; `content` doubled it).
        const { content: _page, ...page } = recallObservationalMemoryEntryPage(
          entries,
          {
            entry: args.entry,
            ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
            ...(limit === undefined ? {} : { limit }),
          },
          secrets,
          { pageBytes, ...(originals ? { originals } : {}) },
        );
        return page;
      }
      const { entries: page, ...value } = recallObservationalMemoryBranchPage(
        entries,
        {
          cursor: String(args.cursor ?? "").trim(),
          limit: limit ?? options.pageLimit ?? DEFAULT_RECALL_PAGE_LIMIT,
          direction: args.direction === "forward" ? "forward" : "backward",
          detail: args.detail === "full" ? "full" : "summary",
        },
        secrets,
        { pageBytes, ...(maxPageLimit === undefined ? {} : { maxPageLimit }) },
      );
      return { ...value, entryIds: page.map((entry) => entry.id) };
    },
    async refusedSource(session) {
      if (!options.enabled(session)) return undefined;
      return Object.values(foldObservationalMemoryLedger(await session.entries()).refusedSources ?? {})[0];
    },
  };
}

/**
 * The session tier's `memory.recall` for a profile without long-term memory (`ltm: false`): read-only, session tier
 * only. Long-term memory's own `memory.recall` takes the same arguments plus its own.
 */
export function createSessionRecallTool(recall: SessionRecall): ToolDefinition {
  const name = "memory.recall";
  return {
    name,
    kind: "search",
    description:
      "Recall this session's memory. Give exactly one of: ids (record ids from the memory block or a citation: each record's description, kind, time, state and source entry ids; detail full adds the original source entries); query (search terms over this session's record descriptions, records no longer shown included; returns ids, kinds, times, states and descriptions); cursor (a current-branch message entry id: page user/assistant/tool messages around it); or entry (a message entry id: its original content, verbatim, one page at a time from offset).",
    parameters: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_RECALL_IDS, description: "Record ids to resolve." },
        query: { type: "string", description: "Search terms; finds this session's memory records by their descriptions." },
        tier: { type: "string", enum: ["session"], description: "The tier to search; only session is available here." },
        ...SESSION_RECALL_PARAMETERS,
        limit: {
          type: "integer",
          description: "With query: hits to return (default 8). With cursor: page size in messages. With entry: page bytes.",
        },
      },
    } as JsonObject,
    async execute(rawArgs, context): Promise<ToolResult> {
      const args = withoutEmptyRecallArgs(rawArgs);
      const answer = (value: { readonly text: string } & Record<string, unknown>): ToolResult => ({
        toolCallId: context.toolCallId,
        name,
        value,
        content: [{ type: "text", text: value.text }],
      });
      const session = context.session;
      if (!session) return answer({ found: false, reason: "no_session", text: "Recall needs the executing session." });
      if (args.tier !== undefined && args.tier !== "session")
        return answer({ found: false, reason: "tier_unavailable", text: "Long-term memory is off; only tier session is available." });
      return answer(await answerSessionRecall(recall, session, args));
    },
  };
}

/**
 * The session tier's answer to `memory.recall` arguments (empty placeholders already removed): exactly one of `ids`,
 * `query`, `cursor` or `entry`. The session-only tool and `memory:session:recall` both answer through it, so the host's
 * text is the tool's text (plan 260.2 Task 6). Read-only: no ledger append, no event, no model call.
 */
export async function answerSessionRecall(
  recall: SessionRecall,
  session: SessionContext,
  args: JsonObject,
): Promise<{ readonly text: string } & Record<string, unknown>> {
  const modes = [
    args.ids !== undefined ? "ids" : undefined,
    ...(["query", "cursor", "entry"] as const).filter((key) => hasText(args, key)),
  ].filter(Boolean);
  if (modes.length !== 1) return { found: false, reason: "invalid_request", text: "Provide exactly one of ids, query, cursor or entry." };
  switch (modes[0]) {
    case "ids": {
      let ids: readonly string[];
      try {
        ids = readRecallIds(args) ?? [];
      } catch (error) {
        return { found: false, reason: "invalid_request", text: (error as Error).message };
      }
      const { records, unknown } = await recall.ids(session, ids, args.detail === "full" ? "full" : "summary");
      const lines = [...renderSessionIdRecalls(records), ...unknown.map((id) => `${id} unknown: no record with this id in this session`)];
      return { found: records.length > 0, records, unknown, text: lines.join("\n\n") };
    }
    case "query": {
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      return { ...(await recall.query(session, args.query as string, limit)) };
    }
    default:
      return recall.page(session, args);
  }
}
