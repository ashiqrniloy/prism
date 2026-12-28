import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, opendir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { JsonValue } from "@arnilo/prism";
import { MemoryValidationError } from "../errors.js";
import { type MemoryLimitsInput, resolveMemoryLimits } from "../limits.js";
import { recordBlocked } from "../lineage.js";
import { createSqliteMemoryStores, type SqliteMemoryStores } from "../sqlite/index.js";
import type {
  MemoryScope,
  MemoryVectorRecord,
  ScopeCounterKey,
  ScopeMarkKey,
  VectorDeleteFilter,
  VectorLexicalQuery,
  VectorListResourcesQuery,
  VectorQuery,
  VectorScanMetadataQuery,
  VectorStore,
} from "../types.js";
import { assertNotAborted, encodeScopeMark, requireNonEmptyString, requireScope, scopeMarkArgs } from "../util.js";
import {
  assertInsideRoot,
  directoryForKind,
  episodeStartedAt,
  episodeTitle,
  FILE_MAP_FILE,
  FILE_MAP_JOURNAL_FILE,
  fabricFlags,
  fabricKind,
  INDEX_DB_FILE,
  INDEX_FILE,
  INDEX_PENDING_FILE,
  isArchived,
  isIndexOnlyKind,
  isNoteRelPath,
  LOG_FILE,
  noteDescription,
  noteRelPath,
  noteTitle,
  provenanceActor,
  RETIRED_WORKING_DIRECTORY,
  STATE_FILE,
  scopeDirectory,
  stateRelPath,
} from "./layout.js";

/** The `startedAt` an episode's path needs, spread into a {@link noteRelPath} input. */
function startedAtOf(record: MemoryVectorRecord): { readonly startedAt?: string } {
  const startedAt = episodeStartedAt(record);
  return startedAt === undefined ? {} : { startedAt };
}

import { createWriteLock, type WriteLockOptions } from "./lock.js";
import {
  IndexCatalog,
  type IndexEntry,
  LogDocument,
  type LogEntry,
  type NoteClassifier,
  parseLogFile,
  parseNoteFile,
  renderIndexLine,
  renderLogFile,
  renderNoteFile,
  unreadableReason,
} from "./okf.js";

export { noteRelPath } from "./layout.js";

import {
  atomicWriteFile,
  deserializeGeneration,
  FileIndex,
  type IndexedFile,
  isTemporaryFile,
  type ResourceState,
  readResourceState,
  serializeGeneration,
  type ThreadState,
  writeResourceState,
} from "./state.js";

/** Files are canonical; the SQLite index is derived and rebuildable. See plan 188.1 Task 4. */

export interface CreateMarkdownMemoryStoresOptions {
  readonly root: string;
  /** Override the derived index path; defaults to `<root>/.index.sqlite`. */
  readonly index?: { readonly path?: string };
  readonly dimensions?: number;
  /** Reconcile batching caps; defaults to the shared memory limits. */
  readonly limits?: MemoryLimitsInput;
  /** File-lock timing: how long a writer waits (default 5 s) and when a lock is stale (default 30 s). */
  readonly lock?: WriteLockOptions;
  /**
   * Names why a parsed note cannot be read by the package that owns its metadata, or returns `undefined`.
   * A note with `fabric.v` above 1 is always unreadable without this. An unreadable note is indexed and
   * counted, its file is never rewritten, renamed or moved by this store, and its text stays in the index.
   */
  readonly classifyNote?: NoteClassifier;
  /**
   * Looks at a note whose file changed outside this store, before it is indexed. `previous` is the indexed record the
   * edit replaces, when there is one. Return `undefined` to index the file as parsed, `{ record }` to index (and write
   * back to the file) a reviewed version, or `{ reject }` to keep `previous` indexed, leave the file as the person
   * wrote it, and log the rejection. Never called for an unreadable note.
   */
  readonly reviewEdit?: MarkdownNoteReviewer;
  /** Keep the association index in the derived SQLite index (plan 219.1 Task 6); default true. */
  readonly associations?: boolean;
  /**
   * When `index.md` is written. `"each-batch"` (default) writes it after every write batch. `{ coalesceMs }` writes it
   * at most once per interval, and always on `flush()`, on close, and before the store lets another process take its
   * lock: the store keeps the lock until then, so `coalesceMs` must stay below `lock.staleMs`. A reader of `index.md`
   * may see it up to `coalesceMs` behind. Notes, `log.md` and the derived index are written as before.
   */
  readonly indexWrite?: MarkdownIndexWrite;
}

/** {@link CreateMarkdownMemoryStoresOptions.indexWrite}. */
export type MarkdownIndexWrite = "each-batch" | { readonly coalesceMs: number };

function resolveIndexWrite(input: MarkdownIndexWrite | undefined, staleMs: number): number | undefined {
  if (input === undefined || input === "each-batch") return undefined;
  const coalesceMs = typeof input === "object" && input !== null ? input.coalesceMs : undefined;
  if (!Number.isSafeInteger(coalesceMs) || (coalesceMs as number) < 1) {
    throw new MemoryValidationError('indexWrite must be "each-batch" or { coalesceMs: positive integer }');
  }
  if ((coalesceMs as number) >= staleMs) {
    throw new MemoryValidationError(`indexWrite.coalesceMs must be below lock.staleMs (${staleMs})`);
  }
  return coalesceMs;
}

/** What a {@link MarkdownNoteReviewer} decided about one externally changed note file. */
export type MarkdownNoteReview =
  | { readonly record: MemoryVectorRecord; readonly reject?: undefined }
  | { readonly reject: { readonly verb: string; readonly note: string }; readonly record?: undefined };

export type MarkdownNoteReviewer = (record: MemoryVectorRecord, previous: MemoryVectorRecord | undefined) => MarkdownNoteReview | undefined;

/** Notes the index holds but this version cannot read, by reason. */
export interface MarkdownUnreadableCounts {
  readonly unreadable: number;
  readonly unreadableReasons: Readonly<Record<string, number>>;
}

export interface MarkdownReconcileReport extends MarkdownUnreadableCounts {
  readonly indexed: number;
  readonly removed: number;
  readonly malformed: number;
  readonly errors: readonly string[];
  /** False when the bounded pass stopped before walking the whole tree. */
  readonly complete: boolean;
}

export interface MarkdownMemoryStores {
  readonly root: string;
  readonly vectorStore: Required<VectorStore>;
  close(): Promise<void>;
  /** Writes a deferred `index.md` now (`indexWrite.coalesceMs`); a no-op when none is pending. */
  flush(): Promise<void>;
  /** Full pass: re-index every file, ignoring the cached mtime/size. */
  rebuild(options?: { readonly signal?: AbortSignal }): Promise<MarkdownReconcileReport>;
  /** Notes the index holds but this version cannot read, by reason, from the last pass. */
  unreadable(): MarkdownUnreadableCounts;
  /** Incremental pass: only new or changed files, plus externally removed ones. */
  reconcile(options?: { readonly signal?: AbortSignal }): Promise<MarkdownReconcileReport>;
  /**
   * Create or update a resource-level OKF file (for example `project.md`) under the store lock.
   * The file is not a note: it is never indexed, and `update` receives the current text if any.
   **/
  updateResourceFile(
    scope: { readonly tenantId: string; readonly resourceId: string },
    name: string,
    update: (current: string | undefined) => string,
  ): Promise<void>;
  /**
   * Write a derived resource file (for example `rules.md`) under the store lock. The file carries a
   * marker whose hash covers its own body, so a manual edit is detectable. A file a person edited is
   * kept, never overwritten: the call returns `false` until the caller has consumed the edit and
   * passes `replaceEdited: true`. Returns `true` when the file now holds `body`.
   */
  writeDerivedFile(
    scope: { readonly tenantId: string; readonly resourceId: string },
    name: string,
    body: string,
    options?: { readonly replaceEdited?: boolean },
  ): Promise<boolean>;
  /**
   * Read a derived resource file: the body after its marker, and whether a person edited it since
   * the last derived write (a missing or non-matching marker counts as edited). `undefined` when absent.
   */
  readDerivedFile(
    scope: { readonly tenantId: string; readonly resourceId: string },
    name: string,
  ): Promise<{ readonly body: string; readonly edited: boolean } | undefined>;
}

const HARD_INVALIDATION_BATCH = 64;

async function* walkFiles(dir: string, base = ""): AsyncGenerator<string> {
  const entries = await opendir(dir);
  for await (const entry of entries) {
    const rel = base.length > 0 ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) yield* walkFiles(join(dir, entry.name), rel);
    else if (entry.isFile()) yield rel;
  }
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** One `.md` file name; both resource-file writers refuse a path segment. */
function resourceFileName(name: string): void {
  if (!/^[^/\\\0]+\.md$/.test(name) || name === "." || name === "..") {
    throw new MemoryValidationError(`resource file name must be one .md segment: ${name}`);
  }
}

const DERIVED_MARKER = /^<!-- prism:derived content_hash=([0-9a-f]{64}) -->\r?\n/;

/** A derived file names itself in a comment whose hash covers the body that follows. */
function renderDerivedFile(body: string): string {
  return `<!-- prism:derived content_hash=${sha256(body)} -->\n${body}`;
}

/** True when the file is the previous derived write, so nothing was edited by hand. */
function derivedFileIntact(content: string): boolean {
  const marker = DERIVED_MARKER.exec(content);
  return marker !== null && sha256(content.slice(marker[0].length)) === marker[1];
}

function withoutEmbedderId(record: MemoryVectorRecord): MemoryVectorRecord {
  const { embedderId: _drop, ...rest } = record;
  return rest;
}

function emptyThreadState(): ThreadState {
  return { invalidations: {}, grants: {}, shares: {} };
}

/** A record is archived only when it is blocked (lineage rule); a `corrected` self-invalidation is not. */
function blockedIn(record: MemoryVectorRecord, state: ThreadState | undefined): boolean {
  return recordBlocked(record, new Map(Object.entries(state?.invalidations ?? {})));
}

export async function createMarkdownMemoryStores(options: CreateMarkdownMemoryStoresOptions): Promise<MarkdownMemoryStores> {
  const root = resolve(requireNonEmptyString(options.root, "root"));
  await mkdir(root, { recursive: true, mode: 0o700 });
  const limits = resolveMemoryLimits(options.limits ?? {});
  const lock = createWriteLock(root, options.lock);
  const coalesceMs = resolveIndexWrite(options.indexWrite, lock.staleMs);
  const indexPath = options.index?.path !== undefined ? resolve(root, options.index.path) : join(root, INDEX_DB_FILE);
  const fileMapPath = join(root, FILE_MAP_FILE);
  const fileMapJournalPath = join(root, FILE_MAP_JOURNAL_FILE);
  await assertInsideRoot(root, fileMapPath);
  await assertInsideRoot(root, fileMapJournalPath);
  const pendingPath = join(root, INDEX_PENDING_FILE);
  await assertInsideRoot(root, pendingPath);
  const classifyNote = options.classifyNote;
  const reviewEdit = options.reviewEdit;

  let force = !existsSync(indexPath);
  let sqlite: SqliteMemoryStores;
  const openIndex = () =>
    createSqliteMemoryStores({
      path: indexPath,
      ...(options.dimensions === undefined ? {} : { dimensions: options.dimensions }),
      ...(options.associations === undefined ? {} : { associations: options.associations }),
    });
  try {
    sqlite = await openIndex();
  } catch (error) {
    // A cause means the index is only busy: removing it would leave the process that holds it writing to a deleted file.
    if (force || (error as Error).cause !== undefined) throw error;
    // Its journal and log go too: they can hold the text of notes, and belong to a file that is gone.
    for (const suffix of ["", "-journal", "-wal", "-shm"]) await rm(`${indexPath}${suffix}`, { force: true });
    sqlite = await openIndex();
    force = true;
  }

  // A torn or newer-version journal drops the derived map: the open below then runs a full reconcile.
  const loaded = await FileIndex.load(fileMapPath, fileMapJournalPath);
  const fileMap = loaded.index;
  if (!loaded.intact) force = true;
  const states = new Map<string, ResourceState>();
  const stateKey = (tenantId: string, resourceId: string) => `${tenantId}\0${resourceId}`;

  // Load control state from its canonical files, then replay state into the index. A `working/` note from before
  // plan 216 Task 7 fails the open: working memory was retired from long-term memory, and silently indexing or
  // ignoring the file would hide what the host stored there.
  for await (const rel of walkFiles(root)) {
    if (rel.split("/").at(-1) === STATE_FILE) {
      const state = await readResourceState(join(root, rel));
      if (state?.version === 1 && typeof state.tenantId === "string" && typeof state.resourceId === "string" && state.threads) {
        states.set(stateKey(state.tenantId, state.resourceId), state);
      }
      continue;
    }
    if (rel.endsWith(".md") && rel.split("/").at(-2) === RETIRED_WORKING_DIRECTORY) {
      sqlite.close();
      throw new MemoryValidationError(
        `working_memory_retired: ${rel} holds long-term working memory, which was retired in 0.13.0. Export what you need ` +
          "(the file is one fenced JSON block: copy durable facts into notes with memory.insert), then move the working/ directory " +
          "out of the memory root and reopen.",
        "working_memory_retired",
      );
    }
  }
  for (const state of states.values()) {
    for (const [threadId, thread] of Object.entries(state.threads)) {
      const scope: Required<MemoryScope> = { tenantId: state.tenantId, resourceId: state.resourceId, threadId };
      const grants = Object.values(thread.grants);
      if (grants.length > 0) await sqlite.vectorStore.setSourceAccess(scope, grants);
      const invalidations = Object.values(thread.invalidations);
      for (let offset = 0; offset < invalidations.length; offset += HARD_INVALIDATION_BATCH) {
        await sqlite.vectorStore.invalidate(scope, invalidations.slice(offset, offset + HARD_INVALIDATION_BATCH));
      }
      for (const share of Object.values(thread.shares)) await sqlite.vectorStore.setShareGrant(scope, share);
      const generation = deserializeGeneration(thread.generation);
      if (generation !== undefined) await sqlite.vectorStore.setCurrentGeneration(scope, generation);
    }
  }

  function requireCounterTenant(key: ScopeCounterKey): string {
    return requireNonEmptyString(key.tenantId, "tenantId");
  }
  function requireCounterResource(key: ScopeCounterKey): string {
    return requireNonEmptyString(key.resourceId, "resourceId");
  }

  function resourceState(tenantId: string, resourceId: string): ResourceState {
    const key = stateKey(tenantId, resourceId);
    let state = states.get(key);
    if (!state) {
      state = { version: 1, tenantId, resourceId, threads: {} };
      states.set(key, state);
    }
    return state;
  }

  function threadState(scope: Required<MemoryScope>): ThreadState {
    const state = resourceState(scope.tenantId, scope.resourceId);
    return (state.threads[scope.threadId] ??= emptyThreadState());
  }

  async function persistState(tenantId: string, resourceId: string, mark?: Readonly<Record<string, string>>): Promise<void> {
    const state = states.get(stateKey(tenantId, resourceId));
    if (!state) return;
    const abs = join(root, stateRelPath(tenantId, resourceId));
    await assertInsideRoot(root, abs);
    // Another process may have set a mark since this store read them: the file wins, but for the one set now.
    const marks = { ...state.marks, ...(await readResourceState(abs))?.marks, ...mark };
    if (Object.keys(marks).length > 0) state.marks = marks;
    await writeResourceState(abs, state);
  }

  function findFileById(id: string): IndexedFile | undefined {
    return fileMap.findById(id);
  }

  function fileMapEntry(
    record: MemoryVectorRecord,
    relPath: string,
    kind: string | undefined,
    archived: boolean,
    info: { mtimeMs: number; size: number },
    content: string,
  ): IndexedFile {
    const flags = fabricFlags(record);
    const unreadable = unreadableReason(record);
    return {
      path: relPath,
      id: record.id,
      scope: { tenantId: record.tenantId, resourceId: record.resourceId, threadId: record.threadId },
      mtimeMs: info.mtimeMs,
      size: info.size,
      hash: sha256(content),
      ...(kind === undefined ? {} : { kind }),
      title: episodeTitle(record) ?? noteTitle(record.text),
      description: noteDescription(record.text),
      dir: archived ? `archive/${directoryForKind(kind)}` : directoryForKind(kind),
      ...(flags.length === 0 ? {} : { flags }),
      ...(unreadable === undefined ? {} : { unreadable }),
    };
  }

  function unreadableCounts(): MarkdownUnreadableCounts {
    const unreadableReasons: Record<string, number> = {};
    let unreadable = 0;
    for (const entry of fileMap.values()) {
      if (entry.unreadable === undefined) continue;
      unreadable += 1;
      unreadableReasons[entry.unreadable] = (unreadableReasons[entry.unreadable] ?? 0) + 1;
    }
    return { unreadable, unreadableReasons };
  }

  // Entries are immutable and replaced on change, so a rendered index line is cached per entry object.
  const indexLines = new WeakMap<IndexEntry, string>();
  function cachedIndexLine(entry: IndexEntry): string {
    let line = indexLines.get(entry);
    if (line === undefined) {
      line = renderIndexLine(entry);
      indexLines.set(entry, line);
    }
    return line;
  }

  /**
   * Changes the catalog places one by one; a larger batch (an open, a rebuild, a bulk write) is cheaper to sort whole.
   * One placement moves O(n) array slots but compares O(log n) titles, and a compare costs far more than a move.
   */
  const INDEX_PLACE_ONE_BY_ONE = 1024;
  const catalog = new IndexCatalog(cachedIndexLine);

  /**
   * `index.md` is written whole, so a write still costs its bytes. Its order is kept between writes: only the entries
   * the file map changed since the last write are placed, and only their sections are joined again.
   */
  async function regenerateIndex(): Promise<void> {
    const abs = join(root, INDEX_FILE);
    await assertInsideRoot(root, abs);
    const changed = fileMap.takeChanged();
    if (changed.length > INDEX_PLACE_ONE_BY_ONE) catalog.reset(fileMap.entries());
    else for (const path of changed) catalog.set(path, fileMap.get(path));
    await atomicWriteFile(abs, catalog.render());
  }

  /** A crashed deferral can leave the marker: the open's reconcile writes the index and removes it. */
  let markerOnDisk = true;
  let indexPending = false;
  let indexTimer: ReturnType<typeof setTimeout> | undefined;

  /** Writes `index.md` now and clears a deferral. Runs under the lock. */
  async function writeIndex(): Promise<void> {
    if (indexTimer !== undefined) clearTimeout(indexTimer);
    indexTimer = undefined;
    await regenerateIndex();
    indexPending = false;
    if (markerOnDisk) {
      await rm(pendingPath, { force: true });
      markerOnDisk = false;
    }
  }

  /**
   * After a write batch, under the lock: write `index.md`, or with `coalesceMs` mark it stale (marker first, so a crash
   * leaves a trace the next open repairs), keep the lock and write it when the interval ends.
   */
  async function indexAfterWrite(): Promise<void> {
    if (coalesceMs === undefined) return writeIndex();
    if (!markerOnDisk) {
      await writeFile(pendingPath, "", { mode: 0o600 });
      markerOnDisk = true;
    }
    indexPending = true;
    lock.hold();
    if (indexTimer !== undefined) return;
    indexTimer = setTimeout(() => {
      indexTimer = undefined;
      // A failed write leaves the marker; `flush()`, close and the next open write the index again.
      void lock.run(() => (indexPending ? writeIndex() : Promise.resolve())).catch(() => undefined);
    }, coalesceMs);
    (indexTimer as { unref?: () => void }).unref?.();
  }

  /** `lock.run` that keeps the file lock while an `index.md` write is deferred, so no other process sees it stale. */
  function locked<T>(fn: () => Promise<T>): Promise<T> {
    return lock.run(async () => {
      try {
        return await fn();
      } finally {
        if (indexPending) lock.hold();
      }
    });
  }

  /** The entries `log.md` held after this store's last write, keyed by the file's mtime and size then. */
  let logCache: { readonly entries: readonly LogEntry[]; readonly mtimeMs: number; readonly size: number } | undefined;
  /** Each `log-<year>.md` as this store last wrote it, keyed the same way: a spill adds to it and parses nothing. */
  const yearLogs = new Map<string, { readonly document: LogDocument; readonly mtimeMs: number; readonly size: number }>();

  /** Stat and read the same open handle so a concurrent replace cannot mix one file's metadata with another's text. */
  async function readFileWithStat(
    path: string,
  ): Promise<{ readonly info: { readonly mtimeMs: number; readonly size: number }; readonly text: string } | undefined> {
    const handle = await open(path, "r").catch(() => undefined);
    if (!handle) return undefined;
    try {
      const raw = await handle.stat();
      const info = { mtimeMs: Number(raw.mtimeMs), size: Number(raw.size) };
      const text = await handle.readFile("utf8");
      return { info, text };
    } finally {
      await handle.close();
    }
  }

  async function appendLog(newEntries: readonly LogEntry[]): Promise<void> {
    if (newEntries.length === 0) return;
    const logPath = join(root, LOG_FILE);
    const logState = await readFileWithStat(logPath).catch(() => undefined);
    const info = logState?.info;
    // Any change since this store's own write (an edit, another process) is re-parsed from the file.
    const existing =
      logCache !== undefined && info !== undefined && info.mtimeMs === logCache.mtimeMs && info.size === logCache.size
        ? logCache.entries
        : parseLogFile(logState?.text ?? "");
    const combined = [...newEntries, ...existing];
    const kept = combined.slice(0, 2000);
    await atomicWriteFile(logPath, renderLogFile(kept));
    const written = await stat(logPath);
    logCache = { entries: kept, mtimeMs: written.mtimeMs, size: written.size };
    const overflow = combined.slice(2000);
    if (overflow.length === 0) return;
    const byYear = new Map<string, LogEntry[]>();
    for (const entry of overflow) {
      const year = entry.date.slice(0, 4);
      byYear.set(year, [...(byYear.get(year) ?? []), entry]);
    }
    // Once `log.md` is full every write spills into a year file, so that file is never parsed or rendered whole here.
    for (const [year, list] of byYear) {
      const path = join(root, `log-${year}.md`);
      const held = yearLogs.get(path);
      const yearState = await readFileWithStat(path).catch(() => undefined);
      const onDisk = yearState?.info;
      const document =
        held !== undefined && onDisk !== undefined && onDisk.mtimeMs === held.mtimeMs && onDisk.size === held.size
          ? held.document
          : new LogDocument(parseLogFile(yearState?.text ?? ""));
      // Dropped until the write lands: a failed write must not leave a document that is ahead of its file.
      yearLogs.delete(path);
      document.add(list);
      await atomicWriteFile(path, document.render());
      const spilled = await stat(path);
      yearLogs.set(path, { document, mtimeMs: spilled.mtimeMs, size: spilled.size });
    }
  }

  /** Trust flags are equal as sets, so a reordered list does not read as a new flag event. */
  function sameFlags(a: readonly string[], b: readonly string[] | undefined): boolean {
    const left = [...a].sort();
    const right = [...(b ?? [])].sort();
    return left.length === right.length && left.every((value, index) => value === right[index]);
  }

  async function placeNoteFile(record: MemoryVectorRecord, archived: boolean, logs: LogEntry[], today: string): Promise<void> {
    const kind = fabricKind(record);
    const existing = findFileById(record.id);
    const flags = fabricFlags(record);
    const by = provenanceActor(record);
    const base = (fullId: boolean) =>
      noteRelPath({
        tenantId: record.tenantId,
        resourceId: record.resourceId,
        kind,
        text: record.text,
        archived,
        id: record.id,
        fullId,
        ...startedAtOf(record),
      });
    let rel = base(false);
    const occupant = fileMap.get(rel);
    if ((occupant && occupant.id !== record.id) || (!occupant && existsSync(join(root, rel)))) rel = base(true);
    // A note a newer version wrote stays where it is: this store never renames what it cannot read.
    if (existing && unreadableReason(record) !== undefined) rel = existing.path;
    const content = renderNoteFile(record);
    if (existing && existing.path !== rel) {
      const to = join(root, rel);
      await assertInsideRoot(root, to);
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
      await rename(join(root, existing.path), to);
      fileMap.delete(existing.path);
    }
    const abs = join(root, rel);
    await assertInsideRoot(root, abs);
    const current = await readFile(abs, "utf8").catch(() => undefined);
    if (current !== content) await atomicWriteFile(abs, content);
    const info = await stat(abs);
    fileMap.set(rel, fileMapEntry(record, rel, kind, archived, info, content));
    // A newly tripped trust flag is its own audit verb; `by` names the writer for every line.
    const newlyFlagged = flags.length > 0 && !sameFlags(flags, existing?.flags);
    const auditVerb = typeof record.metadata?.auditVerb === "string" ? record.metadata.auditVerb : undefined;
    if (!existing)
      logs.push({
        date: today,
        verb: auditVerb ?? (newlyFlagged ? "flagged" : "created"),
        id: record.id,
        ...(by === undefined ? {} : { by }),
      });
    else if (current !== content)
      logs.push({
        date: today,
        verb: auditVerb ?? (newlyFlagged ? "flagged" : "updated"),
        id: record.id,
        ...(by === undefined ? {} : { by }),
      });
  }

  async function repositionFile(scope: Required<MemoryScope>, id: string): Promise<void> {
    const existing = findFileById(id);
    if (!existing) return;
    if (existing.unreadable !== undefined) return;
    const record = (await sqlite.vectorStore.getByIds(scope, [id]))[0];
    if (!record || isIndexOnlyKind(fabricKind(record))) {
      if (!record) {
        await rm(join(root, existing.path), { force: true });
        fileMap.delete(existing.path);
      }
      return;
    }
    const blocked = blockedIn(record, threadState(scope));
    const archived = isArchived(record, blocked, Date.now());
    const kind = fabricKind(record);
    let target = noteRelPath({
      tenantId: record.tenantId,
      resourceId: record.resourceId,
      kind,
      text: record.text,
      archived,
      id: record.id,
      ...startedAtOf(record),
    });
    const occupant = fileMap.get(target);
    if (occupant && occupant.id !== record.id) {
      target = noteRelPath({
        tenantId: record.tenantId,
        resourceId: record.resourceId,
        kind,
        text: record.text,
        archived,
        id: record.id,
        fullId: true,
        ...startedAtOf(record),
      });
    }
    if (target === existing.path) {
      fileMap.set(target, { ...existing, dir: archived ? `archive/${directoryForKind(kind)}` : directoryForKind(kind) });
      return;
    }
    const to = join(root, target);
    await assertInsideRoot(root, to);
    await mkdir(dirname(to), { recursive: true, mode: 0o700 });
    await rename(join(root, existing.path), to);
    fileMap.delete(existing.path);
    fileMap.set(target, { ...existing, path: target, dir: archived ? `archive/${directoryForKind(kind)}` : directoryForKind(kind) });
  }

  async function reconcileInternal(forceFull: boolean, signal?: AbortSignal): Promise<MarkdownReconcileReport> {
    return locked(async () => {
      const report = { indexed: 0, removed: 0, malformed: 0, errors: [] as string[], complete: true };
      if (forceFull) fileMap.clear();
      const seen = new Set<string>();
      const logs: LogEntry[] = [];
      const today = new Date().toISOString().slice(0, 10);
      const start = Date.now();
      let processed = 0;
      for await (const rel of walkFiles(root)) {
        assertNotAborted(signal);
        // Every such file is written under the lock this pass holds, so one found here was left by a crash. It is a copy
        // of a note, the index or the file map that no later delete would find.
        if (isTemporaryFile(rel)) {
          await rm(join(root, rel), { force: true });
          continue;
        }
        if (!isNoteRelPath(rel)) continue;
        seen.add(rel);
        const abs = join(root, rel);
        const fileState = await readFileWithStat(abs);
        if (!fileState) continue;
        const info = fileState.info;
        const known = fileMap.get(rel);
        if (!forceFull && known && known.mtimeMs === info.mtimeMs && known.size === info.size) continue;
        try {
          const content = fileState.text;
          const parsed = parseNoteFile(content, rel, classifyNote);
          let record = parsed;
          let rewritten = false;
          if (reviewEdit !== undefined && unreadableReason(parsed) === undefined) {
            const previous = (await sqlite.vectorStore.getByIds(parsed, [parsed.id]))[0];
            const review = reviewEdit(parsed, previous);
            if (review?.reject !== undefined) {
              // Keep the last valid version indexed and the person's file as written; the log says why.
              const keep = previous ?? parsed;
              const keptBlocked = blockedIn(keep, states.get(stateKey(keep.tenantId, keep.resourceId))?.threads[keep.threadId]);
              fileMap.set(
                rel,
                fileMapEntry(keep, rel, fabricKind(keep), keptBlocked || isArchived(keep, false, Date.now()), info, content),
              );
              report.malformed += 1;
              report.errors.push(`${rel}: ${review.reject.verb}: ${review.reject.note}`);
              logs.push({ date: today, verb: review.reject.verb, id: parsed.id, by: "human", note: review.reject.note });
              processed += 1;
              continue;
            }
            if (review?.record !== undefined) {
              record = review.record;
              rewritten = true;
            }
          }
          await sqlite.vectorStore.upsert(
            [record.embedding.length === 0 && record.embedderId !== undefined ? withoutEmbedderId(record) : record],
            {
              signal,
            },
          );
          const kind = fabricKind(record);
          const blocked = blockedIn(record, states.get(stateKey(record.tenantId, record.resourceId))?.threads[record.threadId]);
          const archived = blocked || isArchived(record, false, Date.now()) || rel.includes("/archive/");
          let written = info;
          let text = content;
          if (rewritten) {
            // The file is canonical: a reviewed record (per-claim markers, a quarantine flag) is written back in place.
            text = renderNoteFile(record);
            await atomicWriteFile(abs, text);
            written = await stat(abs);
          }
          fileMap.set(rel, fileMapEntry(record, rel, kind, archived, written, text));
          report.indexed += 1;
          const by = provenanceActor(record);
          logs.push({ date: today, verb: rewritten ? "reviewed" : "indexed", id: record.id, ...(by === undefined ? {} : { by }) });
        } catch (error) {
          report.malformed += 1;
          report.errors.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`);
          fileMap.delete(rel);
        }
        processed += 1;
        if (processed >= limits.rebuildBatchSize && Date.now() - start > limits.rebuildMs) {
          report.complete = false;
          break;
        }
      }
      if (!forceFull && report.complete) {
        const gone = [...fileMap.entries()].filter(([rel]) => !seen.has(rel) && !existsSync(join(root, rel)));
        for (const [index, [rel, entry]] of gone.entries()) {
          await sqlite.vectorStore.delete(
            { tenantId: entry.scope.tenantId, resourceId: entry.scope.resourceId, ids: [entry.id] },
            { signal, erase: index === gone.length - 1 ? "now" : "later" },
          );
          fileMap.delete(rel);
          report.removed += 1;
          logs.push({ date: today, verb: "removed-externally", id: entry.id });
        }
      }
      await fileMap.flush({ compact: true });
      await appendLog(logs);
      await writeIndex();
      return { ...report, ...unreadableCounts() };
    });
  }

  const vectorStore: Required<VectorStore> = {
    authorization: "acl",
    lineage: "invalidation",
    lexicalModes: ["fts", "bm25"],
    async upsert(records, opts = {}) {
      assertNotAborted(opts.signal);
      await locked(async () => {
        const logs: LogEntry[] = [];
        const today = new Date().toISOString().slice(0, 10);
        for (const record of records) {
          requireNonEmptyString(record.id, "id");
          const kind = fabricKind(record);
          if (isIndexOnlyKind(kind)) {
            // Index-only notes (user files) have no note file; the flag shows up in the log and index.
            const by = provenanceActor(record);
            logs.push({
              date: today,
              verb: fabricFlags(record).length > 0 ? "flagged" : "indexed",
              id: record.id,
              ...(by === undefined ? {} : { by }),
            });
            continue;
          }
          const blocked = blockedIn(record, threadState(requireScope(record, true) as Required<MemoryScope>));
          await placeNoteFile(record, isArchived(record, blocked, Date.now()), logs, today);
        }
        await sqlite.vectorStore.upsert(records, opts);
        // The map and `index.md` quote a note's first lines: a correction takes the old ones out of both.
        const erase = opts.erase === "now";
        await fileMap.flush({ compact: erase });
        await appendLog(logs);
        await (erase ? writeIndex() : indexAfterWrite());
      });
    },
    async query(query: VectorQuery) {
      return sqlite.vectorStore.query(query);
    },
    async lexicalQuery(query: VectorLexicalQuery) {
      return sqlite.vectorStore.lexicalQuery(query);
    },
    async lexicalMatch(query: VectorLexicalQuery) {
      return sqlite.vectorStore.lexicalMatch(query);
    },
    async lexicalStats(scope, terms, options) {
      return sqlite.vectorStore.lexicalStats(scope, terms, options);
    },
    // The association index lives in the derived SQLite index, beside the lexical one; the files hold no edges.
    async associations(query) {
      return sqlite.vectorStore.associations(query);
    },
    async rebuildAssociations(options) {
      return sqlite.vectorStore.rebuildAssociations(options);
    },
    // Only the derived index is packed; the files stay readable, and an index built again from them is plain.
    async compact(scope, options) {
      return sqlite.vectorStore.compact(scope, options);
    },
    // A deleted note's file is gone already; only the derived index keeps free pages.
    async reclaimSpace(options) {
      return sqlite.vectorStore.reclaimSpace(options);
    },
    async delete(filter: VectorDeleteFilter, opts = {}) {
      assertNotAborted(opts.signal);
      return locked(async () => {
        requireScope(filter);
        const logs: LogEntry[] = [];
        const today = new Date().toISOString().slice(0, 10);
        for (const [rel, entry] of [...fileMap.entries()]) {
          if (entry.scope.tenantId !== filter.tenantId || entry.scope.resourceId !== filter.resourceId) continue;
          if (filter.threadId !== undefined && entry.scope.threadId !== filter.threadId) continue;
          if (filter.ids !== undefined && !filter.ids.includes(entry.id)) continue;
          await rm(join(root, rel), { force: true });
          fileMap.delete(rel);
          logs.push({ date: today, verb: "removed", id: entry.id });
        }
        const deleted = await sqlite.vectorStore.delete(filter, opts);
        await fileMap.flush();
        await appendLog(logs);
        // Not deferred: `index.md` quotes the first lines of the notes that are gone.
        await (opts.erase === "later" ? indexAfterWrite() : writeIndex());
        return deleted;
      });
    },
    async getByIds(scope, ids, opts) {
      return sqlite.vectorStore.getByIds(scope, ids, opts);
    },
    async getByThread(scope, opts) {
      return sqlite.vectorStore.getByThread(scope, opts);
    },
    async listByThread(query) {
      return sqlite.vectorStore.listByThread(query);
    },
    async countByThread(scope, opts) {
      return sqlite.vectorStore.countByThread(scope, opts);
    },
    async countByKind(scope, query) {
      return sqlite.vectorStore.countByKind(scope, query);
    },
    async topTags(scope, query) {
      return sqlite.vectorStore.topTags(scope, query);
    },
    async getCurrentGeneration(scope) {
      return sqlite.vectorStore.getCurrentGeneration(scope);
    },
    async setCurrentGeneration(scope, generation) {
      await locked(async () => {
        await sqlite.vectorStore.setCurrentGeneration(scope, generation);
        const exact = requireScope(scope, true) as Required<MemoryScope>;
        threadState(exact).generation = serializeGeneration(generation);
        await persistState(exact.tenantId, exact.resourceId);
      });
    },
    async setSourceAccess(scope, grants, opts) {
      await locked(async () => {
        await sqlite.vectorStore.setSourceAccess(scope, grants, opts);
        const exact = requireScope(scope, true) as Required<MemoryScope>;
        const thread = threadState(exact);
        for (const grant of grants) thread.grants[grant.sourceId] = grant;
        await persistState(exact.tenantId, exact.resourceId);
      });
    },
    async checkSourceAccess(scope, sourceId, authorization, opts) {
      return sqlite.vectorStore.checkSourceAccess(scope, sourceId, authorization, opts);
    },
    async invalidate(scope, entries, opts) {
      await locked(async () => {
        await sqlite.vectorStore.invalidate(scope, entries, opts);
        const exact = requireScope(scope, true) as Required<MemoryScope>;
        const listed = await sqlite.vectorStore.listInvalidated(exact, opts);
        threadState(exact).invalidations = Object.fromEntries(listed.map((entry) => [entry.id, entry]));
        await persistState(exact.tenantId, exact.resourceId);
        for (const entry of entries) await repositionFile(exact, entry.id);
        await fileMap.flush();
        await indexAfterWrite();
      });
    },
    async listInvalidated(scope, opts) {
      return sqlite.vectorStore.listInvalidated(scope, opts);
    },
    async clearInvalidation(scope, ids, opts) {
      await locked(async () => {
        await sqlite.vectorStore.clearInvalidation(scope, ids, opts);
        const exact = requireScope(scope, true) as Required<MemoryScope>;
        const listed = await sqlite.vectorStore.listInvalidated(exact, opts);
        threadState(exact).invalidations = Object.fromEntries(listed.map((entry) => [entry.id, entry]));
        await persistState(exact.tenantId, exact.resourceId);
        for (const id of ids) await repositionFile(exact, id);
        await fileMap.flush();
        await indexAfterWrite();
      });
    },
    async setShareGrant(scope, grant, opts) {
      await locked(async () => {
        await sqlite.vectorStore.setShareGrant(scope, grant, opts);
        const exact = requireScope(scope, true) as Required<MemoryScope>;
        const thread = threadState(exact);
        if (grant.sourceIds.length > 0) thread.shares[grant.childThreadId] = grant;
        else delete thread.shares[grant.childThreadId];
        await persistState(exact.tenantId, exact.resourceId);
      });
    },
    async getShareGrant(scope, child, opts) {
      return sqlite.vectorStore.getShareGrant(scope, child, opts);
    },
    async listBySession(scope, session, opts) {
      return sqlite.vectorStore.listBySession(scope, session, opts);
    },
    async scanMetadata(query: VectorScanMetadataQuery) {
      return sqlite.vectorStore.scanMetadata(query);
    },
    async listResources(query: VectorListResourcesQuery) {
      return sqlite.vectorStore.listResources(query);
    },
    // Marks are canonical in `.state.json` too, written under the store lock (plan 221 Task 2).
    scopeMarks: {
      async get(key: ScopeMarkKey, opts = {}) {
        assertNotAborted(opts.signal);
        const [tenantId, resourceId, name] = scopeMarkArgs(key);
        // The file is canonical, so a read sees another process's mark.
        const onDisk = await readResourceState(join(root, stateRelPath(tenantId, resourceId)));
        const text = onDisk?.marks?.[name] ?? resourceState(tenantId, resourceId).marks?.[name];
        return text === undefined ? undefined : (JSON.parse(text) as JsonValue);
      },
      async set(key: ScopeMarkKey, value: JsonValue, opts = {}) {
        assertNotAborted(opts.signal);
        const [tenantId, resourceId, name] = scopeMarkArgs(key);
        const text = encodeScopeMark(value);
        await locked(async () => {
          resourceState(tenantId, resourceId);
          await persistState(tenantId, resourceId, { [name]: text });
        });
      },
    },
    // The counter is canonical in `.state.json`: the derived index cannot rebuild it from files.
    scopeCounter: {
      async get(key: ScopeCounterKey, opts = {}) {
        assertNotAborted(opts.signal);
        // The change sequence lives in the shared derived index, which every process writes through; a rebuild may
        // restart it, so a reader compares it for inequality, never order.
        if (key.name === "changes") return sqlite.vectorStore.scopeCounter.get(key, opts);
        const tenantId = requireCounterTenant(key);
        const resourceId = requireCounterResource(key);
        // The file is canonical, so a read also sees another process's ticks (the map may lag).
        const onDisk = await readResourceState(join(root, stateRelPath(tenantId, resourceId)));
        return Math.max(resourceState(tenantId, resourceId).counters?.[key.name] ?? 0, onDisk?.counters?.[key.name] ?? 0);
      },
      async increment(key: ScopeCounterKey, opts = {}) {
        assertNotAborted(opts.signal);
        if (key.name === "changes") throw new MemoryValidationError("the changes counter is advanced by the store's writes only");
        if (key.name !== "sessions") throw new MemoryValidationError("unknown scope counter name");
        return locked(async () => {
          const tenantId = requireCounterTenant(key);
          const resourceId = requireCounterResource(key);
          const state = resourceState(tenantId, resourceId);
          // Another process may have ticked since this store loaded; the file under the lock wins.
          const onDisk = await readResourceState(join(root, stateRelPath(tenantId, resourceId)));
          const next = Math.max(state.counters?.[key.name] ?? 0, onDisk?.counters?.[key.name] ?? 0) + 1;
          state.counters = { ...state.counters, [key.name]: next };
          await persistState(tenantId, resourceId);
          return next;
        });
      },
    },
  };

  await reconcileInternal(force, undefined);

  return {
    root,
    vectorStore,
    async close() {
      try {
        await lock.drain();
        // A plain run: the lock is released after this write even when it fails (the marker then stays for the next open).
        if (indexPending) {
          await lock.run(async () => {
            if (indexPending) await writeIndex();
          });
        }
      } finally {
        await lock.drain();
        if (indexTimer !== undefined) clearTimeout(indexTimer);
        indexTimer = undefined;
        sqlite.close();
      }
    },
    async flush() {
      await lock.drain();
      if (!indexPending) return;
      await locked(async () => {
        if (indexPending) await writeIndex();
      });
    },
    unreadable: unreadableCounts,
    rebuild: (rebuildOptions = {}) => reconcileInternal(true, rebuildOptions.signal),
    reconcile: (reconcileOptions = {}) => reconcileInternal(false, reconcileOptions.signal),
    async updateResourceFile(scope, name, update) {
      resourceFileName(name);
      await locked(async () => {
        const abs = join(root, scopeDirectory(scope.tenantId, scope.resourceId), name);
        await assertInsideRoot(root, abs);
        const current = await readFile(abs, "utf8").catch(() => undefined);
        await atomicWriteFile(abs, update(current));
      });
    },
    async writeDerivedFile(scope, name, body, writeOptions = {}) {
      resourceFileName(name);
      if (typeof body !== "string" || body.includes("\0")) {
        throw new MemoryValidationError("derived file body must be text without NUL");
      }
      return locked(async () => {
        const abs = join(root, scopeDirectory(scope.tenantId, scope.resourceId), name);
        await assertInsideRoot(root, abs);
        const current = await readFile(abs, "utf8").catch(() => undefined);
        const content = renderDerivedFile(body);
        if (current === content) return true;
        if (current !== undefined && !derivedFileIntact(current) && writeOptions.replaceEdited !== true) return false;
        await atomicWriteFile(abs, content);
        return true;
      });
    },
    async readDerivedFile(scope, name) {
      resourceFileName(name);
      return locked(async () => {
        const abs = join(root, scopeDirectory(scope.tenantId, scope.resourceId), name);
        await assertInsideRoot(root, abs);
        const current = await readFile(abs, "utf8").catch(() => undefined);
        if (current === undefined) return undefined;
        const marker = DERIVED_MARKER.exec(current);
        return { body: marker === null ? current : current.slice(marker[0].length), edited: !derivedFileIntact(current) };
      });
    },
  };
}
