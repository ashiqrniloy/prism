import { appendFile, mkdir, open, readdir, readFile, rename, stat, truncate, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertSessionLinkFilter,
  createMemorySessionStore,
  isSessionEntryKind,
  resolveSessionListLimit,
  resolveSessionQueryLimits,
  type SessionQueryLimits,
  type Message,
  type Logger,
  type ModelConfig,
  type OwnershipScope,
  type PersistencePage,
  SESSION_APPEND_CONFLICT_CODE,
  SESSION_ENTRY_SCHEMA_VERSION,
  SESSION_SEARCH_WORKSPACE_METADATA_KEY,
  SESSION_TITLE_METADATA_KEY,
  SessionAppendConflictError,
  type SessionEntry,
  type SessionStore,
  type SessionSummary,
  sessionLinksMatch,
  sessionLinksOf,
  summaryLinkFields,
  validateSessionAppendBatch,
} from "@arnilo/prism";

const IDEMPOTENCY_SEEN_MAX = 4_096;
const IDEMPOTENCY_FILE = ".idempotency.json";
const DEFAULT_MAX_CACHED_SESSIONS = 64;
const EDGE_CHUNK_BYTES = 64 * 1024;
/**
 * Session ids are file names, so the accepted alphabet is deliberately narrow: it starts with an
 * alphanumeric and carries no separator, which rules out `..`, `a/b`, and absolute paths.
 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SESSION_FILE_SUFFIX = ".jsonl";
/** Sidecar for a repaired torn tail. It does not end in `.jsonl`, so `sessionIds()` never lists it. */
const TORN_FILE_SUFFIX = ".jsonl.torn";
const OWNERSHIP_KEYS = ["tenantId", "accountId", "userId"] as const;

/**
 * A JSONL store failure that names its code. `invalid_session_id` is the fail-closed path guard;
 * `corrupt_session_file` is a write refused because a line other than a torn tail does not parse.
 */
export class JsonlSessionStoreError extends Error {
  readonly code: "invalid_session_id" | "corrupt_session_file";
  constructor(code: "invalid_session_id" | "corrupt_session_file", message: string) {
    super(message);
    this.name = "JsonlSessionStoreError";
    this.code = code;
  }
}

export interface JsonlSessionStoreOptions {
  /** Directory holding one JSONL file per session (`<dir>/<sessionId>.jsonl`). Resolved against the cwd. */
  readonly dir: string;
  /**
   * Where the store reports readable-but-newer data: once per store, a `warn` when a line carries a
   * `schemaVersion` greater than this build's `SESSION_ENTRY_SCHEMA_VERSION`. The package passes its own logger.
   */
  readonly logger?: Pick<Logger, "warn">;
  /** Store query limits (plan 239 Task 5): list and search page sizes, search text, cursor and snippet bytes. Host-only. */
  readonly queryLimits?: SessionQueryLimits;
  /** Maximum parsed sessions and their entry IDs retained in memory. Defaults to 64. */
  readonly maxCachedSessions?: number;
}

export interface SessionEntryParseError {
  readonly line: number;
  readonly message: string;
  readonly raw?: string;
}

export interface SessionEntryReadResult {
  readonly entries: SessionEntry[];
  readonly errors: SessionEntryParseError[];
}

/**
 * Store-private line field marking a tip-checked (linear) append (plan 230 Task 2). It is stripped on read, so
 * it never reaches a `SessionEntry`; lines without it (every line written before) are not linear.
 */
const LINEAR_FIELD = "_prismLinear";
/** Parsed entries whose line carried {@link LINEAR_FIELD}. Keyed by object, so it costs nothing on `SessionEntry`. */
const linearEntries = new WeakSet<SessionEntry>();

/** Test-only counters on the store instance. Not `SessionStore` fields. */
export const JSONL_FILE_READS = Symbol.for("prism.jsonl.fileReads");
export const JSONL_BYTES_READ = Symbol.for("prism.jsonl.bytesRead");

function sessionPath(dir: string, sessionId: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new JsonlSessionStoreError(
      "invalid_session_id",
      `Invalid session id ${JSON.stringify(sessionId)}: the JSONL store writes one file per session and accepts only [A-Za-z0-9][A-Za-z0-9._-]{0,127}`,
    );
  }
  return join(dir, `${sessionId}${SESSION_FILE_SUFFIX}`);
}

function rememberIdempotencyKey(seen: Set<string>, key: string): void {
  if (seen.size >= IDEMPOTENCY_SEEN_MAX) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  seen.add(key);
}

/** One parsed session file as the cache holds it: `size` and `mtimeMs` are the cache key. */
interface SessionFileState {
  readonly size: number;
  readonly mtimeMs: number;
  readonly entries: SessionEntry[];
  /** Lines that did not parse; a torn last line is one of them, so a non-empty list sends an append to `readForWrite`. */
  readonly errors: readonly SessionEntryParseError[];
  readonly endsWithNewline: boolean;
}

/** The two sampled lines of one session file, newest last. `entries` is deduplicated for one-line files. */
interface SessionEdges {
  readonly entries: readonly SessionEntry[];
  readonly first: SessionEntry;
  readonly last: SessionEntry;
}

/**
 * A durable, single-process `SessionStore` over one JSONL file per session.
 *
 * ```ts
 * const store = createJsonlSessionStore({ dir: ".prism/sessions" });
 * ```
 *
 * Reads of one session parse that session's file; `listSessions` samples the first and last line of
 * each file, and `deleteSession` removes one file. `searchSessions` scans the whole directory.
 *
 * ponytail: single-process only. Appends are serialized by one in-process chain, so two processes
 * writing the same directory can still race. Multi-writer safety is host-owned. The tip
 * check (`tipCheck`) holds within one store instance only: it does not coordinate across processes.
 */
export function createJsonlSessionStore(options: JsonlSessionStoreOptions): SessionStore {
  const queryLimits = resolveSessionQueryLimits(options.queryLimits);
  const { maxCachedSessions = DEFAULT_MAX_CACHED_SESSIONS } = options;
  if (!Number.isSafeInteger(maxCachedSessions) || maxCachedSessions < 1) {
    throw new RangeError("maxCachedSessions must be a positive safe integer");
  }
  const dir = options.dir;
  let appendChain = Promise.resolve();
  const idempotencySeen = new Set<string>();
  let keysLoaded: Promise<void> | undefined;
  // ponytail: cache key is (size, mtimeMs). A same-size rewrite inside one filesystem timestamp tick
  // is invisible. Upgrade: hash the file.
  // Plan 246 Task 7: the cache keeps the parse errors with the entries, so an append served from it still refuses a
  // corrupt file and still repairs a torn tail (a torn last line is one of the errors).
  const cache = new Map<string, SessionFileState>();
  const sessionByEntryId = new Map<string, string>();
  let fileReads = 0;
  let bytesRead = 0;

  let warnedFutureSchema = false;

  const countBytes = (bytes: number): void => {
    bytesRead += bytes;
  };

  function forgetSession(sessionId: string): void {
    const cached = cache.get(sessionId);
    if (!cached) return;
    for (const { id } of cached.entries) {
      if (sessionByEntryId.get(id) === sessionId) sessionByEntryId.delete(id);
    }
    cache.delete(sessionId);
  }

  function rememberSession(sessionId: string, state: SessionFileState, previousEntries?: SessionEntry[]): void {
    const retained = previousEntries !== undefined && cache.get(sessionId)?.entries === previousEntries;
    if (retained) cache.delete(sessionId);
    else forgetSession(sessionId);
    cache.set(sessionId, state);
    const start = retained ? previousEntries.length : 0;
    for (let index = start; index < state.entries.length; index++) {
      sessionByEntryId.set(state.entries[index].id, sessionId);
    }
    const oldest = cache.keys().next().value;
    if (cache.size > maxCachedSessions && oldest !== undefined) forgetSession(oldest);
  }

  function warnFutureSchema(entries: readonly SessionEntry[]): void {
    if (warnedFutureSchema || !entries.some(isFutureSchemaEntry)) return;
    warnedFutureSchema = true;
    options.logger?.warn("session store holds entries from a newer schema version; they are returned unchanged", {
      schemaVersion: SESSION_ENTRY_SCHEMA_VERSION,
    });
  }

  /**
   * The write path's read (plan 246 Task 6): read the session once, repair a torn tail (copy the fragment to the
   * `.torn` sidecar, then truncate to the last complete line), and fail closed on any other line that does not
   * parse. Returns the complete text and its entries.
   */
  async function readForWrite(path: string, sessionId: string): Promise<{ text: string; entries: SessionEntry[] }> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (isNodeErrorCode(error, "ENOENT")) return { text: "", entries: [] };
      throw new Error(`Failed to read session store ${path}: ${errorMessage(error)}`);
    }
    fileReads++;
    countBytes(Buffer.byteLength(text));
    const torn = tornTail(text);
    if (torn) {
      const mode = (await stat(path)).mode & 0o777;
      // Sidecar first: a crash between the two writes repeats the copy on the next append, never loses the bytes.
      await appendFile(join(dir, `${sessionId}${TORN_FILE_SUFFIX}`), `${torn.fragment}\n`, { encoding: "utf8", mode });
      await truncate(path, torn.keepBytes);
      forgetSession(sessionId);
      options.logger?.warn("session store repaired a torn last line; the fragment was kept beside the session", {
        sessionId,
        bytes: Buffer.byteLength(torn.fragment),
      });
      text = text.slice(0, text.length - torn.fragment.length);
    }
    const result = parseJsonlSessionText(text);
    warnFutureSchema(result.entries);
    const parseError = result.errors[0];
    if (parseError) {
      throw new JsonlSessionStoreError("corrupt_session_file", `Invalid JSONL at line ${parseError.line}: ${parseError.message}`);
    }
    return { text, entries: result.entries };
  }

  /**
   * One session file through the `(size, mtimeMs)` cache: a stat per call, and a read and parse only when the file
   * changed since the last one. `undefined` is a missing file.
   */
  async function readSession(sessionId: string, refresh = false): Promise<SessionFileState | undefined> {
    const path = sessionPath(dir, sessionId);
    let size: number;
    let mtimeMs: number;
    try {
      const info = await stat(path);
      size = info.size;
      mtimeMs = info.mtimeMs;
    } catch (error) {
      if (isNodeErrorCode(error, "ENOENT")) {
        forgetSession(sessionId);
        return undefined;
      }
      throw new Error(`Failed to read session store ${path}: ${errorMessage(error)}`);
    }
    const cached = cache.get(sessionId);
    if (!refresh && cached && cached.size === size && cached.mtimeMs === mtimeMs) {
      cache.delete(sessionId);
      cache.set(sessionId, cached);
      return cached;
    }
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (isNodeErrorCode(error, "ENOENT")) {
        forgetSession(sessionId);
        return undefined;
      }
      throw new Error(`Failed to read session store ${path}: ${errorMessage(error)}`);
    }
    fileReads++;
    const bytes = Buffer.byteLength(text);
    countBytes(bytes);
    const result = parseJsonlSessionText(text);
    warnFutureSchema(result.entries);
    const state: SessionFileState = {
      size: bytes,
      mtimeMs,
      entries: result.entries,
      errors: result.errors,
      endsWithNewline: text.length === 0 || text.endsWith("\n"),
    };
    // A file that changed between the stat and the read is not cached under the stat's key.
    if (bytes === size) rememberSession(sessionId, state);
    else forgetSession(sessionId);
    return state;
  }

  async function readEntries(sessionId: string): Promise<SessionEntry[]> {
    return (await readSession(sessionId))?.entries ?? [];
  }

  /**
   * The single append's read: the cached parse when the file is clean, else `readForWrite`, which repairs a torn
   * tail or refuses a corrupt file (the rare path reads the file again).
   */
  async function readForAppend(
    path: string,
    sessionId: string,
  ): Promise<{ size: number; endsWithNewline: boolean; entries: SessionEntry[] }> {
    const state = await readSession(sessionId);
    if (!state) return { size: 0, endsWithNewline: true, entries: [] };
    if (state.errors.length === 0) return state;
    const { text, entries } = await readForWrite(path, sessionId);
    return { size: Buffer.byteLength(text), endsWithNewline: text.length === 0 || text.endsWith("\n"), entries };
  }

  /** Every valid session id in `dir`, sorted. A missing directory is an empty store. */
  async function sessionIds(): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      if (isNodeErrorCode(error, "ENOENT")) return [];
      throw new Error(`Failed to read session store directory ${dir}: ${errorMessage(error)}`);
    }
    return names
      .filter((name) => name.endsWith(SESSION_FILE_SUFFIX))
      .map((name) => name.slice(0, -SESSION_FILE_SUFFIX.length))
      .filter((sessionId) => SESSION_ID_PATTERN.test(sessionId))
      .sort();
  }

  async function readAllEntries(): Promise<SessionEntry[]> {
    const entries: SessionEntry[] = [];
    for (const sessionId of await sessionIds()) {
      const state = await readSession(sessionId, true);
      if (state) entries.push(...state.entries);
    }
    return entries;
  }

  /**
   * The first and last line of a session file, parsed. A torn last line is skipped for the line before it
   * (one more chunk read); any other line that does not parse drops the session.
   */
  async function readEdges(sessionId: string): Promise<SessionEdges | undefined> {
    const path = sessionPath(dir, sessionId);
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch (error) {
      if (isNodeErrorCode(error, "ENOENT")) return undefined;
      throw new Error(`Failed to read session store ${path}: ${errorMessage(error)}`);
    }
    if (size === 0) return undefined;
    const head = (await readEdge(path, size, "first", countBytes)).text.trimEnd();
    const first = parseEdge(head);
    if (!first) return undefined;
    let edge = await readEdge(path, size, "last", countBytes);
    const torn = tornTail(edge.text);
    if (torn) {
      const end = edge.offset + torn.keepBytes;
      if (end === 0) return undefined;
      edge = await readEdge(path, end, "last", countBytes);
    }
    const tail = edge.text.trimEnd();
    const last = head === tail ? first : parseEdge(tail);
    if (!last) return undefined;
    return { entries: head === tail ? [first] : [first, last], first, last };
  }

  /**
   * Summarize from the two sampled lines only: the kernel's own `listSessions` counts every entry, the
   * JSONL store trades that for two line reads per session. `title` and `workspaceRoot` are taken from
   * either end, times and the branch tip from the newest append, and `messageCount` counts the sampled
   * message entries (0–2).
   */
  function summarizeEdges(sessionId: string, edges: SessionEdges): SessionSummary {
    let title: string | undefined;
    let workspaceRoot: string | undefined;
    let messageCount = 0;
    for (const entry of edges.entries) {
      if (entry.kind === "message") messageCount += 1;
      const meta = entry.metadata;
      if (typeof meta?.[SESSION_TITLE_METADATA_KEY] === "string") title = meta[SESSION_TITLE_METADATA_KEY] as string;
      if (typeof meta?.[SESSION_SEARCH_WORKSPACE_METADATA_KEY] === "string") {
        workspaceRoot = meta[SESSION_SEARCH_WORKSPACE_METADATA_KEY] as string;
      }
    }
    return {
      sessionId,
      leafId: edges.last.id,
      createdAt: edges.first.timestamp < edges.last.timestamp ? edges.first.timestamp : edges.last.timestamp,
      updatedAt: edges.first.timestamp < edges.last.timestamp ? edges.last.timestamp : edges.first.timestamp,
      messageCount,
      ...(title !== undefined ? { title } : {}),
      ...(workspaceRoot !== undefined ? { metadata: { [SESSION_SEARCH_WORKSPACE_METADATA_KEY]: workspaceRoot } } : {}),
      ...summaryLinkFields(sessionLinksOf(edges.entries)),
    };
  }

  /**
   * Durable exact-retry dedup: the small key file beside the session files survives a restart, so a
   * retried append after a crash is still rejected. A missing or unreadable file only loses dedup.
   */
  async function loadIdempotencyKeys(): Promise<void> {
    keysLoaded ??= (async () => {
      try {
        const parsed: unknown = JSON.parse(await readFile(join(dir, IDEMPOTENCY_FILE), "utf8"));
        if (Array.isArray(parsed)) {
          for (const key of parsed) if (typeof key === "string") idempotencySeen.add(key);
        }
      } catch {
        // Fail soft: a corrupt or absent key file costs dedup, never an append.
      }
    })();
    return keysLoaded;
  }

  async function persistIdempotencyKeys(): Promise<void> {
    const path = join(dir, IDEMPOTENCY_FILE);
    const temp = `${path}.tmp`;
    await writeFile(temp, JSON.stringify([...idempotencySeen]), "utf8");
    await rename(temp, path);
  }

  const store: SessionStore = {
    tipCheck: true,
    append(entry, appendOptions) {
      const operation = appendChain
        .catch(() => undefined)
        .then(async () => {
          const path = sessionPath(dir, entry.sessionId);
          await mkdir(dir, { recursive: true });
          await loadIdempotencyKeys();
          const { size: beforeSize, endsWithNewline, entries } = await readForAppend(path, entry.sessionId);
          const dedupKey = appendOptions?.idempotencyKey
            ? `${entry.sessionId}\u0000${appendOptions.idempotencyKey}\u0000${appendOptions.expectedParentId ?? ""}`
            : undefined;
          if (dedupKey !== undefined && idempotencySeen.has(dedupKey)) {
            throw new SessionAppendConflictError({ code: SESSION_APPEND_CONFLICT_CODE, idempotencyDuplicate: true });
          }
          if (
            appendOptions?.expectedParentId !== undefined &&
            !entries.some((existing) => existing.id === appendOptions.expectedParentId)
          ) {
            throw new SessionAppendConflictError({
              code: SESSION_APPEND_CONFLICT_CODE,
              expectedParentId: appendOptions.expectedParentId,
            });
          }
          // Plan 230 Task 2: within this instance the chain serializes the check and the write.
          const linear = appendOptions?.tip === true && appendOptions.expectedParentId !== undefined;
          if (linear && entries.some((existing) => existing.parentId === appendOptions.expectedParentId && linearEntries.has(existing))) {
            throw new SessionAppendConflictError({
              code: SESSION_APPEND_CONFLICT_CODE,
              expectedParentId: appendOptions.expectedParentId,
              currentLeafId: entries.at(-1)?.id,
            });
          }
          if (entries.some((existing) => existing.id === entry.id)) {
            throw new Error(`Duplicate session entry id: ${entry.id}`);
          }
          // A complete last line without its newline (hand-written files) gets one, so the new line stays its own.
          const separator = endsWithNewline ? "" : "\n";
          const line = JSON.stringify(linear ? { ...entry, [LINEAR_FIELD]: true } : entry);
          const parsed = parseEntry(line, 1);
          if (parsed.ok) warnFutureSchema([parsed.entry]);
          const text = `${separator}${line}\n`;
          await appendFile(path, text, "utf8");
          const info = await stat(path);
          if (info.size === beforeSize + Buffer.byteLength(text)) {
            // Cache the disk representation, including independent objects across entries.
            if (parsed.ok) {
              rememberSession(entry.sessionId, {
                size: info.size,
                mtimeMs: info.mtimeMs,
                entries: entries.concat(parsed.entry),
                errors: [],
                endsWithNewline: true,
              }, entries);
            } else {
              forgetSession(entry.sessionId);
            }
            if (dedupKey !== undefined) {
              rememberIdempotencyKey(idempotencySeen, dedupKey);
              await persistIdempotencyKeys();
            }
          } else {
            forgetSession(entry.sessionId);
          }
        });
      appendChain = operation.catch(() => undefined);
      return operation;
    },
    appendMany(batchEntries, manyOptions) {
      const operation = appendChain
        .catch(() => undefined)
        .then(async () => {
          manyOptions?.signal?.throwIfAborted();
          const batch = validateSessionAppendBatch(batchEntries);
          if (!batch) return;
          const path = sessionPath(dir, batch.sessionId);
          await mkdir(dir, { recursive: true });
          const { text: before, entries: current } = await readForWrite(path, batch.sessionId);
          const existing = new Set(current.map((entry) => entry.id));
          for (const parentId of batch.externalParentIds) {
            if (!existing.has(parentId)) {
              throw new SessionAppendConflictError({ code: SESSION_APPEND_CONFLICT_CODE, expectedParentId: parentId });
            }
          }
          for (const entry of batchEntries) if (existing.has(entry.id)) throw new Error(`Duplicate session entry id: ${entry.id}`);
          // Plan 230 Task 5: the whole file is written beside the session and renamed over it, so a reader or a crash
          // sees the old file or the new one, never part of the batch. Copies are not linear.
          const separator = before.length > 0 && !before.endsWith("\n") ? "\n" : "";
          const lines = batchEntries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
          const parsed = parseJsonlSessionText(lines);
          warnFutureSchema(parsed.entries);
          const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
          let info;
          try {
            await writeFile(temp, `${before}${separator}${lines}`, "utf8");
            info = await stat(temp);
            await rename(temp, path);
          } catch (error) {
            await unlink(temp).catch(() => undefined);
            throw error;
          }
          // A later full parse supplies the original file's line numbers for malformed batch data.
          if (parsed.errors.length > 0) {
            forgetSession(batch.sessionId);
          } else {
            rememberSession(batch.sessionId, {
              size: info.size,
              mtimeMs: info.mtimeMs,
              entries: current.concat(parsed.entries),
              errors: [],
              endsWithNewline: true,
            });
          }
        });
      appendChain = operation.catch(() => undefined);
      return operation;
    },
    async list(sessionId) {
      const entries = await readEntries(sessionId);
      return entries.filter((entry) => entry.sessionId === sessionId);
    },
    async get(id) {
      const indexedSession = sessionByEntryId.get(id);
      if (indexedSession !== undefined) {
        const found = (await readEntries(indexedSession)).find((entry) => entry.id === id);
        if (found) return found;
      }
      for (const sessionId of await sessionIds()) {
        if (sessionId === indexedSession) continue;
        const found = (await readEntries(sessionId)).find((entry) => entry.id === id);
        if (found) return found;
      }
      return undefined;
    },
    async searchSessions(query) {
      // ponytail: no index. Every search reads and parses the whole directory, then reuses the kernel's
      // linear matcher and caps through a scratch memory store, so JSONL and memory results stay identical.
      const scratch = createMemorySessionStore(await readAllEntries(), { queryLimits: options.queryLimits ?? {} });
      const search = scratch.searchSessions;
      if (!search) throw new Error("the kernel memory store must implement searchSessions");
      return search.call(scratch, query);
    },
    async listSessions(query) {
      query.signal?.throwIfAborted();
      const limit = resolveSessionListLimit(query, queryLimits);
      const order = query.order ?? "desc";
      if (order !== "asc" && order !== "desc") throw new TypeError('SessionListQuery.order must be "asc" or "desc"');
      assertSessionLinkFilter(query);
      const summaries: SessionSummary[] = [];
      for (const sessionId of await sessionIds()) {
        const edges = await readEdges(sessionId);
        if (!edges || !edgesInScope(edges.entries, query)) continue;
        // The links entry is a session's first line, so the sampled edges carry it without a full read.
        if (!sessionLinksMatch(sessionLinksOf(edges.entries), query)) continue;
        summaries.push(summarizeEdges(sessionId, edges));
      }
      const key = (summary: SessionSummary) => `${summary.updatedAt ?? ""}\t${summary.sessionId}`;
      summaries.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0) * (order === "asc" ? 1 : -1));
      let start = 0;
      const cursor = query.cursor;
      if (cursor !== undefined) {
        if (typeof cursor !== "string" || !cursor.includes("\t")) {
          throw new TypeError("SessionListQuery.cursor is invalid");
        }
        start = summaries.findIndex((summary) => (order === "asc" ? key(summary) > cursor : key(summary) < cursor));
        if (start < 0) start = summaries.length;
      }
      const page = summaries.slice(start, start + limit);
      const last = page.at(-1);
      return {
        items: page,
        nextCursor: start + page.length < summaries.length && last ? key(last) : undefined,
      } satisfies PersistencePage<SessionSummary>;
    },
    async deleteSession(sessionId, scope) {
      const path = sessionPath(dir, sessionId);
      const edges = await readEdges(sessionId);
      // Fail closed and non-enumerating: an absent session and another scope's session answer alike.
      if (!edges || !edgesInScope(edges.entries, scope)) return false;
      await unlink(path);
      forgetSession(sessionId);
      await unlink(join(dir, `${sessionId}${TORN_FILE_SUFFIX}`)).catch((error: unknown) => {
        if (!isNodeErrorCode(error, "ENOENT")) throw error;
      });
      return true;
    },
  };
  Object.defineProperty(store, JSONL_FILE_READS, { get: () => fileReads });
  Object.defineProperty(store, JSONL_BYTES_READ, { get: () => bytesRead });
  return store;
}

/**
 * Mirrors the kernel's `entriesInScope` over the sampled lines: an undefined scope constrains nothing,
 * and a field a scope names must appear with that value on every sampled entry.
 */
function edgesInScope(entries: readonly SessionEntry[], scope: OwnershipScope | undefined): boolean {
  if (!scope) return true;
  return entries.every((entry) => OWNERSHIP_KEYS.every((key) => scope[key] === undefined || entry.metadata?.[key] === scope[key]));
}

function parseEdge(text: string): SessionEntry | undefined {
  const parsed = parseEntry(text, 1);
  return parsed.ok ? parsed.entry : undefined;
}

/**
 * Read one end of the first `size` bytes of a file: the first line or the last line, in chunks, counting the
 * bytes read. `text` is untrimmed (a terminated line keeps its newline); `offset` is the line's byte offset.
 */
async function readEdge(
  path: string,
  size: number,
  end: "first" | "last",
  countBytes: (bytes: number) => void,
): Promise<{ text: string; offset: number }> {
  const handle = await open(path, "r");
  let total = 0;
  try {
    let joined = Buffer.alloc(0);
    let cursor = end === "first" ? 0 : size;
    for (;;) {
      const length = end === "first" ? Math.min(EDGE_CHUNK_BYTES, size - cursor) : Math.min(EDGE_CHUNK_BYTES, cursor);
      if (length <= 0) break;
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead: read } = await handle.read(buffer, 0, length, end === "first" ? cursor : cursor - length);
      if (read === 0) break;
      total += read;
      const chunk = buffer.subarray(0, read);
      if (end === "first") {
        joined = Buffer.concat([joined, chunk]);
        cursor += read;
        if (firstLineEnd(joined) !== undefined || cursor >= size) break;
      } else {
        joined = Buffer.concat([chunk, joined]);
        cursor -= read;
        if (lastLineStart(joined) !== undefined || cursor <= 0) break;
      }
    }
    if (end === "first") {
      const stop = firstLineEnd(joined) ?? joined.length;
      return { text: joined.subarray(0, stop).toString("utf8"), offset: 0 };
    }
    const start = lastLineStart(joined) ?? 0;
    return { text: joined.subarray(start).toString("utf8"), offset: cursor + start };
  } finally {
    await handle.close();
    countBytes(total);
  }
}

/** The byte index of the first newline, when this chunk already holds one. */
function firstLineEnd(buffer: Buffer): number | undefined {
  const index = buffer.indexOf(0x0a);
  return index < 0 ? undefined : index;
}

/** The byte index just past the last newline that ends a complete line, when this chunk holds one. */
function lastLineStart(buffer: Buffer): number | undefined {
  let end = buffer.length - 1;
  while (end >= 0 && (buffer[end] === 0x0a || buffer[end] === 0x0d)) end -= 1;
  if (end < 0) return undefined;
  const index = buffer.lastIndexOf(0x0a, end);
  return index < 0 ? undefined : index + 1;
}

/**
 * The remains of a crashed write: a last line that is not newline-terminated and is not JSON. A complete JSON
 * line without its newline is not torn, and neither is a terminated line that does not parse (that is
 * corruption). `keepBytes` is the byte length of `text` up to the end of its last complete line.
 */
function tornTail(text: string): { readonly fragment: string; readonly keepBytes: number } | undefined {
  if (text.length === 0 || text.endsWith("\n")) return undefined;
  const start = text.lastIndexOf("\n") + 1;
  const fragment = text.slice(start);
  try {
    JSON.parse(fragment);
    return undefined;
  } catch {
    return { fragment, keepBytes: Buffer.byteLength(text.slice(0, start)) };
  }
}

/** Read a JSONL session file and return both valid entries and per-line parse errors. */
export async function readJsonlSessionEntries(path: string, onBytesRead?: (bytes: number) => void): Promise<SessionEntryReadResult> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) return { entries: [], errors: [] };
    throw new Error(`Failed to read session store ${path}: ${errorMessage(error)}`);
  }
  onBytesRead?.(Buffer.byteLength(text));
  return parseJsonlSessionText(text);
}

function parseJsonlSessionText(text: string): SessionEntryReadResult {
  const entries: SessionEntry[] = [];
  const errors: SessionEntryParseError[] = [];
  for (const [index, line] of text.split(/\r?\n/).filter(Boolean).entries()) {
    const parsed = parseEntry(line, index + 1);
    if (parsed.ok) {
      entries.push(parsed.entry);
    } else {
      errors.push(parsed.error);
    }
  }
  return { entries, errors };
}

function parseEntry(line: string, lineNumber: number): { ok: true; entry: SessionEntry } | { ok: false; error: SessionEntryParseError } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    return { ok: false, error: { line: lineNumber, message: `Invalid JSON: ${errorMessage(error)}`, raw: line } };
  }
  // The store-private linear marker never reaches the entry.
  let linear = false;
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && LINEAR_FIELD in parsed) {
    const { [LINEAR_FIELD]: marker, ...rest } = parsed as Record<string, unknown>;
    linear = marker === true;
    parsed = rest;
  }
  const result = validateSessionEntry(parsed, lineNumber, line);
  if (linear && result.ok) linearEntries.add(result.entry);
  return result;
}

function validateSessionEntry(
  value: unknown,
  lineNumber: number,
  raw: string,
): { ok: true; entry: SessionEntry } | { ok: false; error: SessionEntryParseError } {
  if (!isBasicSessionEntry(value)) {
    return {
      ok: false,
      error: { line: lineNumber, message: "Invalid session entry: expected object with id, sessionId, timestamp, and kind", raw },
    };
  }
  const entry = value as Record<string, unknown>;
  if (entry.parentId !== undefined && typeof entry.parentId !== "string") {
    return { ok: false, error: { line: lineNumber, message: "Invalid parentId: expected string", raw } };
  }
  const schemaVersion = entry.schemaVersion ?? SESSION_ENTRY_SCHEMA_VERSION;
  if (typeof schemaVersion !== "number" || !Number.isInteger(schemaVersion) || schemaVersion < SESSION_ENTRY_SCHEMA_VERSION) {
    return { ok: false, error: { line: lineNumber, message: `Unsupported session entry schema version: ${schemaVersion}`, raw } };
  }
  // Forward compatibility (docs/compatibility.md): an entry from a newer schema, or of a kind this build does not
  // know, keeps a valid envelope and is returned unchanged as an opaque entry. Only known kinds are checked further.
  const kind = entry.kind;
  if (schemaVersion > SESSION_ENTRY_SCHEMA_VERSION || !isSessionEntryKind(kind)) {
    return { ok: true, entry: entry as unknown as SessionEntry };
  }
  switch (kind) {
    case "message":
      if (!isMessage(entry.message)) {
        return { ok: false, error: { line: lineNumber, message: "Invalid message entry: expected Message object", raw } };
      }
      break;
    case "summary":
      if (typeof entry.summary !== "string") {
        return { ok: false, error: { line: lineNumber, message: "Invalid summary entry: expected string summary", raw } };
      }
      break;
    case "model_change":
      if (!isModelConfig(entry.model)) {
        return { ok: false, error: { line: lineNumber, message: "Invalid model_change entry: expected ModelConfig object", raw } };
      }
      break;
    case "custom":
      if (!isPlainObject(entry.data)) {
        return { ok: false, error: { line: lineNumber, message: "Invalid custom entry: expected object data", raw } };
      }
      break;
    case "compaction":
      if (typeof entry.summary !== "string") {
        return { ok: false, error: { line: lineNumber, message: "Invalid compaction entry: expected string summary", raw } };
      }
      if (!isPlainObject(entry.data)) {
        return { ok: false, error: { line: lineNumber, message: "Invalid compaction entry: expected object data", raw } };
      }
      break;
    case "label":
      if (typeof entry.label !== "string") {
        return { ok: false, error: { line: lineNumber, message: "Invalid label entry: expected string label", raw } };
      }
      break;
    case "event":
      if (!isAgentEvent(entry.event)) {
        return { ok: false, error: { line: lineNumber, message: "Invalid event entry: expected AgentEvent object", raw } };
      }
      break;
    case "metadata":
      if (!isPlainObject(entry.data)) {
        return { ok: false, error: { line: lineNumber, message: "Invalid metadata entry: expected object data", raw } };
      }
      break;
    case "package_state":
      if (!isPlainObject(entry.data)) {
        return { ok: false, error: { line: lineNumber, message: "Invalid package_state entry: expected object data", raw } };
      }
      break;
    case "external_state":
      if (!isPlainObject(entry.data)) {
        return { ok: false, error: { line: lineNumber, message: "Invalid external_state entry: expected object data", raw } };
      }
      break;
    case "suspended_run":
    case "run_checkpoint":
    case "session_limits":
      // `data` is parsed fail-closed by the kernel's resume, continue and session-limits paths, so the line only has to be well-formed JSON.
      break;
  }
  return { ok: true, entry: entry as unknown as SessionEntry };
}

function isFutureSchemaEntry(entry: SessionEntry): boolean {
  return typeof entry.schemaVersion === "number" && entry.schemaVersion > SESSION_ENTRY_SCHEMA_VERSION;
}

function isBasicSessionEntry(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === "string" &&
    typeof entry.sessionId === "string" &&
    typeof entry.timestamp === "string" &&
    typeof entry.kind === "string"
  );
}

function isMessage(value: unknown): value is Message {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  return typeof message.role === "string" && Array.isArray(message.content);
}

function isModelConfig(value: unknown): value is ModelConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const model = value as Record<string, unknown>;
  return typeof model.provider === "string" && typeof model.model === "string";
}

function isAgentEvent(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && typeof value.type === "string";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
