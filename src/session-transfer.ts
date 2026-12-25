/** Session transfer over the `SessionStore` contract (plan 269 Task 6): export, import and copy. */
import {
  type OwnershipScope,
  type SessionEntry,
  SessionImportError,
  type SessionListQuery,
  SessionNotFoundError,
  type SessionStore,
  UnsupportedStoreCapabilityError,
} from "./contracts.js";
import { entriesInScope } from "./session-stores.js";
import { copyStoredResults, storedResultRefs } from "./tool-result-offload.js";
import { ignore } from "./util/ignore.js";

export interface SessionTransferOptions {
  readonly ownership?: OwnershipScope;
}

export interface SessionExportOptions extends SessionTransferOptions {}

export interface SessionImportOptions extends SessionTransferOptions {
  readonly onExisting: "fail" | "skip";
}

export type SessionImportResult = "imported" | "skipped";

export interface CopySessionsOptions extends SessionTransferOptions {
  readonly from: SessionStore;
  readonly to: SessionStore;
  /** Session ids to copy; omitted means every id `from.listSessions` pages through. */
  readonly ids?: Iterable<string> | AsyncIterable<string>;
  readonly onExisting: "fail" | "skip";
  readonly onProgress?: (progress: SessionCopyProgress) => void;
}

export type SessionCopyStatus = "copied" | "skipped" | "failed";

export interface SessionCopyProgress {
  readonly id: string;
  readonly status: SessionCopyStatus;
  readonly error?: unknown;
}

export interface SessionCopyFailure {
  readonly id: string;
  readonly error: unknown;
}

export interface SessionCopyReport {
  readonly copied: number;
  readonly skipped: number;
  readonly failed: readonly SessionCopyFailure[];
}

/**
 * Stream one session's entries in append order. An absent session, or one whose entries are not
 * wholly inside `ownership`, is refused as `SessionNotFoundError` (never partially yielded).
 */
export async function* exportSession(store: SessionStore, id: string, options: SessionExportOptions = {}): AsyncIterable<SessionEntry> {
  const entries = await store.list(id);
  if (entries.length === 0 || !entriesInScope(entries, options.ownership)) {
    throw new SessionNotFoundError(id);
  }
  for (const entry of entries) yield entry;
}

interface ImportValidation {
  readonly sessionId: string;
  readonly seenIds: Set<string>;
  count: number;
}

function createValidation(ownership: OwnershipScope | undefined): {
  accept(entry: SessionEntry): ImportValidation;
} {
  const seenIds = new Set<string>();
  let sessionId: string | undefined;
  return {
    accept(entry: SessionEntry): ImportValidation {
      if (
        !entry ||
        typeof entry !== "object" ||
        typeof entry.id !== "string" ||
        entry.id.length === 0 ||
        typeof entry.sessionId !== "string" ||
        entry.sessionId.length === 0
      ) {
        throw new SessionImportError("invalid_entries", "importSession entries must carry non-empty id and sessionId strings");
      }
      if (sessionId === undefined) sessionId = entry.sessionId;
      else if (entry.sessionId !== sessionId) {
        throw new SessionImportError(
          "invalid_entries",
          `importSession entries must belong to one session (expected "${sessionId}", got "${entry.sessionId}")`,
          {
            sessionId,
          },
        );
      }
      if (!entriesInScope([entry], ownership)) {
        throw new SessionImportError("ownership_scope", `Entry "${entry.id}" is outside the import ownership scope`, { sessionId });
      }
      if (seenIds.has(entry.id)) {
        throw new SessionImportError("invalid_entries", `importSession batch contains duplicate entry id "${entry.id}"`, { sessionId });
      }
      if (entry.parentId !== undefined && (typeof entry.parentId !== "string" || !seenIds.has(entry.parentId))) {
        throw new SessionImportError(
          "invalid_entries",
          `Entry "${entry.id}" parent "${String(entry.parentId)}" is not an earlier entry in the import batch`,
          { sessionId },
        );
      }
      seenIds.add(entry.id);
      return { sessionId, seenIds, count: seenIds.size };
    },
  };
}

function openIterator(entries: Iterable<SessionEntry> | AsyncIterable<SessionEntry>): Iterator<SessionEntry> | AsyncIterator<SessionEntry> {
  const asyncIterable = entries as AsyncIterable<SessionEntry>;
  if (typeof asyncIterable[Symbol.asyncIterator] === "function") return asyncIterable[Symbol.asyncIterator]();
  return (entries as Iterable<SessionEntry>)[Symbol.iterator]();
}

async function closeIterator(iterator: Iterator<SessionEntry> | AsyncIterator<SessionEntry>): Promise<void> {
  if (typeof iterator.return === "function") await iterator.return();
}

function assertOnExisting(onExisting: unknown): asserts onExisting is "fail" | "skip" {
  if (onExisting !== "fail" && onExisting !== "skip") {
    throw new TypeError('onExisting must be "fail" or "skip"');
  }
}

function existingError(sessionId: string, onExisting: "fail" | "skip"): "skipped" | never {
  if (onExisting === "skip") return "skipped";
  throw new SessionImportError("session_exists", `Session "${sessionId}" already exists in the target store`, { sessionId });
}

/**
 * Import one session's entries. Validates the whole batch when the target has `appendMany` (all or
 * nothing), otherwise streams entries through `append` and reports a partial write with `lastWrittenId`.
 */
export async function importSession(
  store: SessionStore,
  entries: Iterable<SessionEntry> | AsyncIterable<SessionEntry>,
  options: SessionImportOptions,
): Promise<SessionImportResult> {
  assertOnExisting(options.onExisting);
  const validation = createValidation(options.ownership);

  if (typeof store.appendMany === "function") {
    const batch: SessionEntry[] = [];
    let sessionId: string | undefined;
    for await (const entry of entries) {
      sessionId = validation.accept(entry).sessionId;
      batch.push(entry);
    }
    if (sessionId === undefined) {
      throw new SessionImportError("invalid_entries", "importSession requires at least one entry");
    }
    const existing = await store.list(sessionId);
    if (existing.length > 0) return existingError(sessionId, options.onExisting);
    await store.appendMany(batch);
    return "imported";
  }

  const iterator = openIterator(entries);
  const first = await iterator.next();
  if (first.done) throw new SessionImportError("invalid_entries", "importSession requires at least one entry");
  let current = first.value;
  const sessionId = validation.accept(current).sessionId;
  const existing = await store.list(sessionId);
  if (existing.length > 0) {
    await closeIterator(iterator);
    return existingError(sessionId, options.onExisting);
  }

  let lastWrittenId: string | undefined;
  try {
    for (;;) {
      await store.append(current);
      lastWrittenId = current.id;
      const next = await iterator.next();
      if (next.done) break;
      current = next.value;
      validation.accept(current);
    }
  } catch (error) {
    if (lastWrittenId !== undefined) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SessionImportError(
        "partial_write",
        `Import of session "${sessionId}" partially wrote up to entry "${lastWrittenId}": ${message}`,
        { sessionId, lastWrittenId, cause: error },
      );
    }
    throw error;
  }
  return "imported";
}

async function* listSessionIds(store: SessionStore, ownership: OwnershipScope | undefined): AsyncIterable<string> {
  if (!store.listSessions) throw new UnsupportedStoreCapabilityError("listSessions");
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  for (;;) {
    const query: SessionListQuery = { ...(ownership ?? {}), ...(cursor === undefined ? {} : { cursor }) };
    const page = await store.listSessions(query);
    for (const item of page.items) yield item.sessionId;
    if (!page.nextCursor) return;
    if (seenCursors.has(page.nextCursor)) throw new Error("Session list cursor repeated while copying sessions");
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

/**
 * Copy one or more sessions between stores through `exportSession` and `importSession`. One failed
 * session is recorded in `failed` and never stops the rest. When both stores have the `toolResults`
 * capability, the stored tool results that the copied messages name are copied too; a session whose
 * results cannot be copied is removed from `to` and recorded as failed.
 */
export async function copySessions(options: CopySessionsOptions): Promise<SessionCopyReport> {
  assertOnExisting(options.onExisting);
  const { from, to, ownership, onExisting, onProgress } = options;
  const report = { copied: 0, skipped: 0, failed: [] as SessionCopyFailure[] };
  const copyResults = async (id: string, refs: ReadonlyMap<string, string>): Promise<void> => {
    try {
      await copyStoredResults({ from, to, fromSessionId: id, toSessionId: id, refs, ownership });
    } catch (error) {
      await to.deleteSession?.(id, ownership).catch(ignore("the copy already failed; its error is reported"));
      throw error;
    }
  };
  const copyOne = async (id: string): Promise<void> => {
    try {
      const entries: SessionEntry[] = [];
      for await (const entry of exportSession(from, id, { ownership })) entries.push(entry);
      const result = await importSession(to, entries, { ownership, onExisting });
      if (result === "imported") await copyResults(id, storedResultRefs(entries));
      if (result === "skipped") {
        report.skipped += 1;
        onProgress?.({ id, status: "skipped" });
      } else {
        report.copied += 1;
        onProgress?.({ id, status: "copied" });
      }
    } catch (error) {
      report.failed.push({ id, error });
      onProgress?.({ id, status: "failed", error });
    }
  };

  if (options.ids === undefined) {
    for await (const id of listSessionIds(from, ownership)) await copyOne(id);
  } else {
    for await (const id of options.ids) await copyOne(id);
  }
  return report;
}
