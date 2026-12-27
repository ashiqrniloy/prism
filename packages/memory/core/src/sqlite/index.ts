import type { Database } from "bun:sqlite";
import { closeSync, openSync } from "node:fs";
import type { JsonValue } from "@arnilo/prism";
import { assertAccessConstraint, assertAccessGrants, assertAuthorizationTenant, grantAllows, sourceIdFromRecord } from "../acl.js";
import { ASSOCIATION_INDEX_VERSION, associationNodes, associationNoteId, noteAssociationNode } from "../association.js";
import { resolveDirectoryAsOf, resolveDirectoryLimit } from "../directory.js";
import { MemoryValidationError } from "../errors.js";
import { LEXICAL_ANALYZER_VERSION, type LexicalFields, lexicalFieldLength, lexicalFields, lexicalQueryTerms } from "../lexical.js";
import { assertInvalidationBatch, assertShareGrant, HARD_LINEAGE_EDGES, recordBlocked } from "../lineage.js";
import {
  compareMemoryRecord,
  compareMemoryRecords,
  decodeMemoryCursor,
  decodeMetadataCursor,
  encodeMemoryCursor,
  encodeMetadataCursor,
} from "../pagination.js";
import { normalizeImportance } from "../scoring.js";
import type {
  AssociationNeighbours,
  LexicalStats,
  MemoryInvalidationRecord,
  MemoryLexicalCandidate,
  MemoryLexicalMatch,
  MemoryScope,
  MemoryShareGrant,
  MemoryVectorHit,
  MemoryVectorMetadataPage,
  MemoryVectorRecord,
  ScopeCounterKey,
  ScopeMarkKey,
  SourceAccessGrant,
  VectorLexicalQuery,
  VectorListResourcesQuery,
  VectorQuery,
  VectorScanMetadataQuery,
  VectorStore,
} from "../types.js";
import {
  assertFiniteVector,
  assertNotAborted,
  assertRecordEmbedding,
  assertTextLimit,
  cosineSimilarity,
  encodeScopeMark,
  requireNonEmptyString,
  requireScope,
  scopeMarkArgs,
} from "../util.js";
import {
  buildSqliteMemoryDdl,
  buildSqliteMemoryV3Migration,
  buildSqliteMemoryV5Migration,
  buildSqliteMemoryV6Migration,
  buildSqliteMemoryV7Migration,
  buildSqliteMemoryV8Migration,
  SQLITE_MEMORY_APPLICATION_ID,
  SQLITE_MEMORY_ERASE_COLUMNS,
  SQLITE_MEMORY_SCHEMA_VERSION,
} from "./ddl.js";
import { createEraser, type EraseStep, isDiskFull, isSqliteBusy, pragmaNumber, withBusyTimeout } from "./erase.js";
import {
  createNoteCodec,
  decodeJson as decode,
  decodeHead,
  encodeJson as encode,
  encodeNote,
  MAX_SQLITE_NOTE_TEXT_CHARS,
  NOTE_COLUMNS,
  type NoteRow,
  type OpenDictionary,
} from "./pack.js";

export { buildSqliteMemoryDdl } from "./ddl.js";

export interface SqliteMemoryStoresOptions {
  readonly path: string;
  readonly dimensions?: number;
  /**
   * Keep the association index (plan 219.1 Task 6); default true. `false` writes no edges and empties the index on
   * open, so `associations` answers empty; turning it back on rebuilds the index on the next open.
   */
  readonly associations?: boolean;
}

type EdgeNode = { readonly n: number };
type Eraser = ReturnType<typeof createEraser>;

/** Replace the edges of the note at `rowKey`; runs inside the caller's write transaction. */
function writeAssociationRows(database: Database, rowKey: number, record: Pick<MemoryVectorRecord, "id" | "metadata">): number {
  const before = database.query<EdgeNode, [number]>("DELETE FROM semantic_memory_assoc WHERE k=? RETURNING n").all(rowKey);
  const nodes = associationNodes(record);
  for (const node of nodes) {
    database.query("INSERT INTO semantic_memory_node (name) VALUES (?) ON CONFLICT (name) DO NOTHING").run(node);
    database.query("INSERT INTO semantic_memory_assoc (k, n) SELECT ?, n FROM semantic_memory_node WHERE name=?").run(rowKey, node);
  }
  dropUnusedNodes(database, before);
  return nodes.length;
}

/** Drops the edges a note wrote and those of its scope that name it. */
function removeAssociationRows(database: Database, rowKey: number, id: string, scope: readonly [string, string, string]): void {
  const own = database.query<EdgeNode, [number]>("DELETE FROM semantic_memory_assoc WHERE k=? RETURNING n").all(rowKey);
  const naming = database
    .query<EdgeNode, string[]>(
      `DELETE FROM semantic_memory_assoc WHERE n=(SELECT n FROM semantic_memory_node WHERE name=?) AND EXISTS (
         SELECT 1 FROM semantic_memory m WHERE m.row_key=k AND m.tenant_id=? AND m.resource_id=? AND m.thread_id=?) RETURNING n`,
    )
    .all(noteAssociationNode(id), ...scope);
  dropUnusedNodes(database, [...own, ...naming.slice(0, 1)]);
}

/** A name can hold a person or a thing a deleted note was about, so it does not outlive its last edge. */
function dropUnusedNodes(database: Database, nodes: readonly EdgeNode[]): void {
  for (const { n } of nodes)
    database
      .query("DELETE FROM semantic_memory_node WHERE n=? AND NOT EXISTS (SELECT 1 FROM semantic_memory_assoc a WHERE a.n=?)")
      .run(n, n);
}

function clearAssociationRows(database: Database): void {
  database.exec("DELETE FROM semantic_memory_assoc; DELETE FROM semantic_memory_node;");
}

/** Empty the association index and re-derive it from every stored note; runs inside the caller's transaction. */
function rebuildAssociationRows(database: Database): number {
  clearAssociationRows(database);
  let written = 0;
  for (const row of database.query<NoteRow, []>(`SELECT ${NOTE_COLUMNS} FROM semantic_memory s`).iterate())
    written += writeAssociationRows(database, row.row_key, decodeHead(row));
  return written;
}

/** Puts a note's terms in the full-text index. A note already there goes first ({@link unindexTerms}). */
function indexTerms(database: Database, rowKey: number, fields: LexicalFields): void {
  database
    .query("INSERT INTO semantic_memory_fts (rowid, lex_text, lex_keys, lex_cues) VALUES (?, ?, ?, ?)")
    .run(rowKey, fields.body, fields.keys, fields.cues);
}
function unindexTerms(database: Database, rowKey: number): void {
  database.query("DELETE FROM semantic_memory_fts WHERE rowid=?").run(rowKey);
}

const fieldLengths = (fields: LexicalFields): [body: number, keys: number, cues: number] => [
  lexicalFieldLength(fields.body),
  lexicalFieldLength(fields.keys),
  lexicalFieldLength(fields.cues),
];

/** Every note's fields, index terms and lengths, written again by this analyzer version. A packed note stays packed. */
function reanalyzeLexicalRows(database: Database): void {
  const codec = createNoteCodec(database);
  database.exec("INSERT INTO semantic_memory_fts(semantic_memory_fts) VALUES ('delete-all')");
  const keys = database.query<{ row_key: number }, []>("SELECT row_key FROM semantic_memory ORDER BY row_key").all();
  for (const { row_key: rowKey } of keys) {
    const row = database.query<NoteRow, [number]>(`SELECT ${NOTE_COLUMNS} FROM semantic_memory s WHERE s.row_key=?`).get(rowKey)!;
    // A damaged packed text keeps its note out of a search for its words, not the store from opening.
    const fields = lexicalFields({ ...decodeHead(row), text: codec.textIfReadable(row) ?? "" });
    const stored = row.packed === null ? fields : { body: "", keys: "", cues: "" };
    database
      .query("UPDATE semantic_memory SET lex_text=?, lex_keys=?, lex_cues=?, lex_text_n=?, lex_keys_n=?, lex_cues_n=? WHERE row_key=?")
      .run(stored.body, stored.keys, stored.cues, ...fieldLengths(fields), rowKey);
    indexTerms(database, rowKey, fields);
  }
}

interface PlainNote {
  /** The row's number when it already has one (a migration); null lets SQLite choose, or keep the one of the same id. */
  readonly rowKey: number | null;
  readonly scope: readonly [string, string, string];
  readonly record: MemoryVectorRecord;
  readonly fields: LexicalFields;
  readonly status: string | null;
  readonly storage: number | null;
  readonly lastUseOrdinal: number | null;
}

/** Writes one note plain, over whatever the row held, and returns the row's number. The text index is the caller's. */
function writePlainNote(database: Database, note: PlainNote): number {
  const { record, elided } = encodeNote(note.record);
  return database
    .query<{ row_key: number }, (string | number | null)[]>(
      `INSERT INTO semantic_memory
         (row_key, tenant_id, resource_id, thread_id, id, status, storage, last_use_ordinal, lex_text_n, lex_keys_n, lex_cues_n,
          elided, record, lex_text, lex_keys, lex_cues)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id,resource_id,thread_id,id) DO UPDATE SET
         status=excluded.status, storage=excluded.storage, last_use_ordinal=excluded.last_use_ordinal,
         lex_text_n=excluded.lex_text_n, lex_keys_n=excluded.lex_keys_n, lex_cues_n=excluded.lex_cues_n, elided=excluded.elided,
         record=excluded.record, lex_text=excluded.lex_text, lex_keys=excluded.lex_keys, lex_cues=excluded.lex_cues,
         packed=NULL, dict=NULL
       RETURNING row_key`,
    )
    .get(
      note.rowKey,
      ...note.scope,
      note.record.id,
      note.status,
      note.storage,
      note.lastUseOrdinal,
      ...fieldLengths(note.fields),
      elided,
      record,
      note.fields.body,
      note.fields.keys,
      note.fields.cues,
    )!.row_key;
}

/** The notes of a v7 file, each in the new layout under its old number, with its terms in the new index. */
function moveV7Notes(database: Database): void {
  type V7Row = Omit<NoteRow, "row_key" | "elided" | "packed" | "dict"> & {
    readonly key: number;
    readonly lex_text: string;
    readonly lex_keys: string;
    readonly lex_cues: string;
    readonly status: string | null;
    readonly storage: number | null;
    readonly last_use_ordinal: number | null;
  };
  for (const row of database.query<V7Row, []>("SELECT rowid AS key, * FROM semantic_memory_v7 ORDER BY rowid").iterate()) {
    const fields = { body: row.lex_text, keys: row.lex_keys, cues: row.lex_cues };
    const rowKey = writePlainNote(database, {
      rowKey: row.key,
      scope: [row.tenant_id, row.resource_id, row.thread_id],
      record: decode<MemoryVectorRecord>(row.record),
      fields,
      status: row.status,
      storage: row.storage,
      lastUseOrdinal: row.last_use_ordinal,
    });
    indexTerms(database, rowKey, fields);
  }
}

export interface SqliteMemoryStores {
  readonly vectorStore: Required<VectorStore>;
  close(): void;
}

/** The lifecycle columns the scan filters on, mirrored from the record at write time (plan 188.4 Task 2). */
function lifecycleColumns(
  record: MemoryVectorRecord,
  importance: number | undefined,
): { readonly status: string | null; readonly storage: number | null; readonly lastUseOrdinal: number | null } {
  const status = typeof record.metadata?.status === "string" ? record.metadata.status : null;
  const fabric = record.metadata?.fabric;
  const uses = fabric !== null && typeof fabric === "object" ? (fabric as { uses?: unknown }).uses : undefined;
  const last = Array.isArray(uses) ? (uses.at(-1) as { s?: unknown } | undefined)?.s : undefined;
  return {
    status,
    storage: importance ?? null,
    lastUseOrdinal: typeof last === "number" && Number.isSafeInteger(last) ? last : null,
  };
}

function validGeneration(value: bigint | number): void {
  if (!(typeof value === "bigint" ? value >= 0n : Number.isSafeInteger(value) && value >= 0))
    throw new MemoryValidationError("generation must be a non-negative safe integer or bigint");
}

// The SQL form of `activeDirectoryNote`; julianday() is NULL for a malformed timestamp, which excludes the row (fail closed).
const FABRIC = "$.metadata.fabric";
interface FieldColumns {
  readonly lex_text: string;
  readonly lex_keys: string;
  readonly lex_cues: string;
}
const FIELD_COLUMNS = "s.lex_text, s.lex_keys, s.lex_cues";
/** The SQL form of `recordBlocked`: a self-invalidation other than `corrected`, or a derived row's blocked source. */
const NOT_BLOCKED = `NOT EXISTS (
    SELECT 1 FROM memory_state m
    WHERE m.tenant_id=s.tenant_id AND m.resource_id=s.resource_id AND m.thread_id=s.thread_id AND m.kind='invalidation'
      AND ((m.id=s.id AND json_extract(m.value,'$.reason') <> 'corrected')
        OR (m.id<>s.id AND EXISTS (SELECT 1 FROM json_each(s.record,'$.metadata._lineage.sourceIds') j WHERE j.value=m.id))))`;
const ACTIVE_NOTE = `s.tenant_id=? AND s.resource_id=? AND s.thread_id=?
  AND json_type(s.record,'${FABRIC}.kind')='text'
  AND COALESCE(json_extract(s.record,'$.consent.visible'),1) <> 0
  AND (COALESCE(json_extract(s.record,'$.metadata.status'),'') NOT IN ('candidate', 'archived') OR (json_extract(s.record,'$.metadata.status')='archived' AND json_extract(s.record,'${FABRIC}.archivedAt') IS NOT NULL AND julianday(json_extract(s.record,'${FABRIC}.archivedAt')) > julianday(?)))
  AND (json_type(s.record,'${FABRIC}.validFrom') IS NULL OR julianday(json_extract(s.record,'${FABRIC}.validFrom')) <= julianday(?))
  AND (json_type(s.record,'${FABRIC}.validTo') IS NULL OR julianday(json_extract(s.record,'${FABRIC}.validTo')) > julianday(?))
  AND ${NOT_BLOCKED}`;

/**
 * Opens a local SQLite file for a memory store: created mode 0600 when absent (`:memory:` creates no file), in strict
 * binding mode, with a 5 s busy timeout and zeros written over what is deleted (`erase.ts`). The caller owns the schema
 * and `close()`.
 */
export async function openSqliteDatabase(path: string): Promise<Database> {
  requireNonEmptyString(path, "path");
  if (path !== ":memory:") closeSync(openSync(path, "a", 0o600));
  const { Database } = await import("bun:sqlite");
  const db = new Database(path, { strict: true });
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON");
  return db;
}

/** `VACUUM` rewrites the whole file, so it runs only when at least this share of the pages is free, */
const RECLAIM_FREE_SHARE = 0.2;
/**
 * or when packing has made the notes smaller by this share of the file since the last rewrite. A packed note leaves its
 * room inside its page, which stays in use half empty: the free pages alone would never show it. Less than the share
 * above, because the room is spread over pages that later notes do not fill, and only upkeep packs notes.
 */
const RECLAIM_PACKED_SHARE = 0.05;
/** Notes packed in one transaction; other work of the process runs, and a stop is seen, between two. */
const COMPACT_BATCH = 256;

/**
 * Gives the free pages back to the disk and returns the bytes the file lost, and finishes what a forget could not erase.
 * Another connection reading or writing, or a disk with no room for the copy, leaves the notes as they are and returns 0:
 * the pages stay reusable and the next call tries again. It does not wait for the other connection, because a wait here
 * blocks the whole process.
 */
function reclaimFreePages(database: Database, eraser: Eraser): number {
  return withBusyTimeout(database, 0, () => {
    try {
      const before = pragmaNumber(database, "page_count");
      const size = pragmaNumber(database, "page_size");
      const packed =
        database.query<{ reclaimable: number }, []>("SELECT reclaimable FROM memory_config WHERE id=1").get()?.reclaimable ?? 0;
      const worthIt =
        pragmaNumber(database, "freelist_count") >= before * RECLAIM_FREE_SHARE || packed >= before * size * RECLAIM_PACKED_SHARE;
      return eraser.upkeep(worthIt) ? Math.max(0, before - pragmaNumber(database, "page_count")) * size : 0;
    } catch (error) {
      if (isSqliteBusy(error) || isDiskFull(error)) return 0;
      throw error;
    }
  });
}

export async function createSqliteMemoryStores(options: SqliteMemoryStoresOptions): Promise<SqliteMemoryStores> {
  requireNonEmptyString(options.path, "path");
  if (options.dimensions !== undefined && (!Number.isInteger(options.dimensions) || options.dimensions < 1))
    throw new MemoryValidationError("dimensions must be a positive integer");
  let db: Database | undefined;
  let dimensions = options.dimensions;
  let migrated = false;
  let eraser: Eraser | undefined;
  const associations = options.associations !== false;
  try {
    const openedDb = await openSqliteDatabase(options.path);
    db = openedDb;
    const opening = createEraser(openedDb, options.path !== ":memory:");
    eraser = opening;
    openedDb
      .transaction(() => {
        const app = openedDb.query<{ application_id: number }, []>("PRAGMA application_id").get()?.application_id;
        const version = openedDb.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
        const tables = openedDb.query("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all();
        if (app === 0 && version === 0 && tables.length === 0) {
          openedDb.exec(buildSqliteMemoryDdl());
          openedDb
            .query("INSERT INTO memory_config (id, dimensions, lexical_version) VALUES (1, ?, ?)")
            .run(dimensions ?? null, LEXICAL_ANALYZER_VERSION);
        } else if (app !== SQLITE_MEMORY_APPLICATION_ID) {
          throw new MemoryValidationError("Unknown SQLite memory schema");
        } else if (version === 2 || version === 3 || version === 4 || version === 5 || version === 6 || version === 7) {
          if (version === 2) openedDb.exec(buildSqliteMemoryV3Migration());
          // v5: drop the two-field index and add the third field; the rows are re-analyzed below.
          const hasCues = openedDb
            .query<{ name: string }, []>("PRAGMA table_info(semantic_memory)")
            .all()
            .some((column) => column.name === "lex_cues");
          if (version < 5) openedDb.exec(buildSqliteMemoryV5Migration("semantic_memory", !hasCues));
          // v6: the association index arrives empty; the version check below fills it.
          const hasAssociationVersion = openedDb
            .query<{ name: string }, []>("PRAGMA table_info(memory_config)")
            .all()
            .some((column) => column.name === "association_version");
          if (version < 6) openedDb.exec(buildSqliteMemoryV6Migration("semantic_memory", !hasAssociationVersion));
          // v7: the analyzer version column arrives NULL, so the check below re-analyzes every row once.
          const hasLexicalVersion = openedDb
            .query<{ name: string }, []>("PRAGMA table_info(memory_config)")
            .all()
            .some((column) => column.name === "lexical_version");
          if (!hasLexicalVersion) openedDb.exec(buildSqliteMemoryV7Migration());
          // v8: every note written again in the new layout, with its terms, under its old number.
          const v8 = buildSqliteMemoryV8Migration();
          openedDb.exec(v8.before);
          moveV7Notes(openedDb);
          openedDb.exec(v8.after);
          if (version < 5) reanalyzeLexicalRows(openedDb);
          migrated = true;
          openedDb.exec(`PRAGMA user_version = ${SQLITE_MEMORY_SCHEMA_VERSION}`);
        } else if (version !== SQLITE_MEMORY_SCHEMA_VERSION) {
          throw new MemoryValidationError("Unknown SQLite memory schema");
        }
        // A file nobody ever cleaned holds the text of notes deleted long ago: it is rewritten once.
        const erases = openedDb
          .query<{ name: string }, []>("PRAGMA table_info(memory_config)")
          .all()
          .some((column) => column.name === "erase");
        if (!erases) openedDb.exec(SQLITE_MEMORY_ERASE_COLUMNS);
        if (!erases || migrated) opening.markOld();
        openedDb.exec(
          `CREATE INDEX IF NOT EXISTS semantic_memory_session ON semantic_memory(tenant_id,resource_id,thread_id,json_extract(record,'${FABRIC}.session'),json_extract(record,'${FABRIC}.tRef'),id) WHERE json_extract(record,'${FABRIC}.kind')='exchange'`,
        );
        const stored = openedDb
          .query<{ dimensions: number | null; association_version: number | null; lexical_version: number | null }, []>(
            "SELECT dimensions, association_version, lexical_version FROM memory_config WHERE id = 1",
          )
          .get();
        if (!stored) throw new MemoryValidationError("Missing SQLite memory configuration");
        // The analyzed fields are derived: written by another analyzer version, every row is analyzed again here, packed
        // ones too, in the open transaction. So the fields a packed row is read with later match its index terms.
        if (stored.lexical_version !== LEXICAL_ANALYZER_VERSION) {
          reanalyzeLexicalRows(openedDb);
          openedDb.query("UPDATE memory_config SET lexical_version = ? WHERE id = 1").run(LEXICAL_ANALYZER_VERSION);
        }
        // The association index is derived: built by another version, or with the setting flipped, it is rebuilt here.
        const associationVersion = associations ? ASSOCIATION_INDEX_VERSION : null;
        if (stored.association_version !== associationVersion) {
          if (associations) rebuildAssociationRows(openedDb);
          else clearAssociationRows(openedDb);
          openedDb.query("UPDATE memory_config SET association_version = ? WHERE id = 1").run(associationVersion);
        }
        if (dimensions !== undefined && stored.dimensions !== null && dimensions !== stored.dimensions)
          throw new MemoryValidationError("SQLite memory dimensions mismatch");
        dimensions ??= stored.dimensions ?? undefined;
        if (dimensions !== undefined && stored.dimensions === null) {
          for (const row of openedDb.query<NoteRow, []>(`SELECT ${NOTE_COLUMNS} FROM semantic_memory s`).iterate()) {
            const { embedding } = decodeHead(row);
            if (embedding.length) assertFiniteVector(embedding, "embedding", dimensions);
          }
          openedDb.query("UPDATE memory_config SET dimensions = ? WHERE id = 1").run(dimensions);
        }
        if (openedDb.query<{ quick_check: string }, []>("PRAGMA quick_check").get()?.quick_check !== "ok")
          throw new MemoryValidationError("Corrupt SQLite memory file");
        openedDb.query(`SELECT ${NOTE_COLUMNS}, s.dict_member FROM semantic_memory s LIMIT 0`).all();
        openedDb.query("SELECT k, n, name FROM semantic_memory_assoc JOIN semantic_memory_node USING (n) LIMIT 0").all();
        openedDb.query("SELECT value FROM memory_state LIMIT 0").all();
        openedDb.query("SELECT value FROM memory_scope_counter LIMIT 0").all();
        openedDb.exec("INSERT INTO semantic_memory_fts(semantic_memory_fts) VALUES ('integrity-check')");
        // The index holds no copy to compare with the notes; that each note is in it, and nothing else, can be checked.
        if (
          openedDb
            .query(
              `SELECT row_key FROM semantic_memory WHERE row_key NOT IN (SELECT id FROM semantic_memory_fts_docsize)
               UNION ALL SELECT id FROM semantic_memory_fts_docsize WHERE id NOT IN (SELECT row_key FROM semantic_memory) LIMIT 1`,
            )
            .get() !== null
        )
          throw new MemoryValidationError("Corrupt SQLite memory file");
      })
      .immediate();
  } catch (error) {
    db?.close();
    // The file is sound, another connection holds it (a migration or a VACUUM of a large store): the cause says so, and
    // the markdown store must not take it for a corrupt index.
    if (isSqliteBusy(error))
      throw Object.assign(new MemoryValidationError("Cannot open SQLite memory file: another connection holds it, try again"), {
        cause: error,
      });
    throw new MemoryValidationError("Cannot open SQLite memory file: unknown, corrupt, or incompatible schema/configuration");
  }
  const database = db;
  const erasing = eraser!;
  // A migration wrote the whole file already, so it is rewritten here whatever its size: that takes out old deleted text
  // and the old tables' pages. Otherwise a large file waits for `reclaimSpace()`, not to surprise the host with a long
  // open. A busy file or a full disk never fails the open; what is not done stays marked in the file.
  erasing.finish({ large: migrated });
  const codec = createNoteCodec(database);
  /** An ordinary write, after which an erasing somebody left unfinished is tried again. */
  function write<T>(work: () => T): T {
    const result = database.transaction(work).immediate();
    erasing.finish();
    return result;
  }
  /** A write that takes note text away for good. On a full disk the deletion still counts and the erasing waits. */
  function eraseWrite<T>(later: boolean, work: () => { readonly result: T; readonly removed: boolean }): T {
    const attempt = (part: boolean): { readonly result: T; readonly step: EraseStep | undefined } =>
      database
        .transaction(() => {
          const { result, removed } = work();
          return { result, step: erasing.erased(part, removed) };
        })
        .immediate();
    let done: ReturnType<typeof attempt>;
    let adopt = true;
    try {
      done = attempt(later);
    } catch (error) {
      if (later || !isDiskFull(error)) throw error;
      done = attempt(true);
      adopt = false;
    }
    if (done.step === undefined) erasing.finish();
    else erasing.committed(done.step, adopt);
    return done.result;
  }
  /** One snapshot for a row and the dictionary it names: another process may build that one again in between. */
  const snapshot = <T>(read: () => T): T => database.transaction(read)();
  /** Each dictionary named, once: a thread's dictionary is its own even when another thread's has the same id. */
  function rebuildDictionaries(outdated: (readonly [thread: readonly [string, string, string], dict: number])[]): void {
    const named = new Map(outdated.map((entry) => [JSON.stringify(entry), entry]));
    for (const [thread, dict] of named.values()) codec.rebuild(thread, dict);
  }
  // A scope with no generation pointer still reports the max generation of its records. Computing
  // that max is a full JSON scan, so cache it until a write can have changed it.
  const generationFallbacks = new Map<string, bigint | number | undefined>();
  const generationKey = (scope: MemoryScope): string => scopeArgs(scope).join("\0");
  // BM25F statistics per scope, valid for one write version: own writes clear it, and another connection's commit
  // changes `PRAGMA data_version`.
  const statsCache = new Map<string, { n: number; length: LexicalStats["length"]; df: Map<string, number> }>();
  let statsDataVersion: number | undefined;
  const writeVersionChanged = (): void => {
    statsCache.clear();
    generationFallbacks.clear();
  };
  function requireScanScope(query: VectorScanMetadataQuery): { readonly tenantId: string; readonly resourceId: string } {
    if (!Number.isInteger(query.limit) || query.limit < 1) throw new MemoryValidationError("scan limit must be a positive integer");
    return {
      tenantId: requireNonEmptyString(query.scope?.tenantId, "tenantId"),
      resourceId: requireNonEmptyString(query.scope?.resourceId, "resourceId"),
    };
  }
  function counterArgs(key: ScopeCounterKey): [string, string, string] {
    if (key.name !== "sessions" && key.name !== "changes") throw new MemoryValidationError("unknown scope counter name");
    return [requireNonEmptyString(key.tenantId, "tenantId"), requireNonEmptyString(key.resourceId, "resourceId"), key.name];
  }
  /** The change sequence (plan 221 Task 2): one tick per write call per resource, inside the write's transaction. */
  function bumpChanges(resources: Iterable<readonly [string, string]>): void {
    const seen = new Set<string>();
    for (const [tenantId, resourceId] of resources) {
      const key = `${tenantId}\u0000${resourceId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      database
        .query(
          `INSERT INTO memory_scope_counter (tenant_id, resource_id, name, value) VALUES (?, ?, 'changes', 1)
           ON CONFLICT (tenant_id, resource_id, name) DO UPDATE SET value = value + 1`,
        )
        .run(tenantId, resourceId);
    }
  }
  const scopeArgs = (scope: MemoryScope, thread = true): [string, string, string] => {
    const s = requireScope(scope, thread);
    return [s.tenantId, s.resourceId, s.threadId ?? ""];
  };
  function state<T>(scope: MemoryScope, kind: string, id: string): T | undefined {
    const row = database
      .query<{ value: string }, [string, string, string, string, string]>(
        "SELECT value FROM memory_state WHERE tenant_id=? AND resource_id=? AND thread_id=? AND kind=? AND id=?",
      )
      .get(...scopeArgs(scope), kind, id);
    return row ? decode<T>(row.value) : undefined;
  }
  function putState(scope: MemoryScope, kind: string, id: string, value: unknown): void {
    database
      .query(
        "INSERT INTO memory_state VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id,resource_id,thread_id,kind,id) DO UPDATE SET value=excluded.value",
      )
      .run(...scopeArgs(scope), kind, id, encode(value));
  }
  function removeState(scope: MemoryScope, kind: string, id: string): void {
    database
      .query("DELETE FROM memory_state WHERE tenant_id=? AND resource_id=? AND thread_id=? AND kind=? AND id=?")
      .run(...scopeArgs(scope), kind, id);
  }
  function threadRows(scope: MemoryScope): NoteRow[] {
    return database
      .query<NoteRow, [string, string, string]>(
        `SELECT ${NOTE_COLUMNS} FROM semantic_memory s WHERE s.tenant_id=? AND s.resource_id=? AND s.thread_id=?`,
      )
      .all(...scopeArgs(scope));
  }
  const rows = (scope: MemoryScope): MemoryVectorRecord[] => snapshot(() => threadRows(scope).map(codec.read));
  /** A record without its text, for the reads that asked for none: a damaged packed text cannot fail them. */
  const withoutText = (head: MemoryVectorRecord): MemoryVectorRecord => ({ ...head, text: "" });
  function invalidated(scope: MemoryScope): MemoryInvalidationRecord[] {
    return database
      .query<{ value: string }, [string, string, string]>(
        "SELECT value FROM memory_state WHERE tenant_id=? AND resource_id=? AND thread_id=? AND kind='invalidation'",
      )
      .all(...scopeArgs(scope))
      .map((row) => decode<MemoryInvalidationRecord>(row.value));
  }
  function currentGeneration(scope: MemoryScope): bigint | number | undefined {
    const pointer = state<{ generation: bigint | number }>(scope, "generation", "");
    if (pointer) return pointer.generation;
    // Do not decode every record just to find a maximum; json_extract keeps this O(scope rows) in
    // SQLite rather than O(scope rows) JSON.parse in TypeScript on every lexical query.
    const key = generationKey(scope);
    if (generationFallbacks.has(key)) return generationFallbacks.get(key);
    const found = database
      .query<{ kind: string; value: string | number }, [string, string, string]>(
        "SELECT json_type(record,'$.generation') AS kind, CASE json_type(record,'$.generation') WHEN 'object' THEN json_extract(record,'$.generation.bigint') ELSE json_extract(record,'$.generation') END AS value FROM semantic_memory WHERE tenant_id=? AND resource_id=? AND thread_id=? AND json_extract(record,'$.generation') IS NOT NULL ORDER BY CAST(value AS NUMERIC) DESC LIMIT 1",
      )
      .get(...scopeArgs(scope));
    const max = found === null || found === undefined ? undefined : found.kind === "object" ? BigInt(found.value) : Number(found.value);
    generationFallbacks.set(key, max);
    return max;
  }
  function rank(query: VectorQuery, candidates: MemoryVectorHit[]): MemoryVectorHit[] {
    if (!Number.isInteger(query.topK) || query.topK < 1) throw new MemoryValidationError("topK must be a positive integer");
    const hits = visible(query, candidates);
    hits.sort((a, b) => b.score - a.score || a.sequence - b.sequence || a.id.localeCompare(b.id));
    return hits.slice(0, query.topK);
  }
  /**
   * Rows of the exact scope matching any analyzed term, in `query.ids` when given (bounded, applied in SQL). With `ids`
   * and `skipMatch` the ids are read by key and the full-text match is skipped: it would scan every posting of each term.
   */
  function lexicalRows<Row extends NoteRow & FieldColumns>(columns: string, query: VectorLexicalQuery, terms: readonly string[]): Row[] {
    if (query.ids && query.ids.length > HARD_LINEAGE_EDGES) throw new MemoryValidationError("query ids exceed hard cap");
    const ids = query.ids ? ` AND s.id IN (${query.ids.map(() => "?").join(",")})` : "";
    if (query.ids && query.skipMatch)
      return database
        .query<Row, string[]>(`SELECT ${columns} FROM semantic_memory s WHERE s.tenant_id=? AND s.resource_id=? AND s.thread_id=?${ids}`)
        .all(...scopeArgs(query), ...query.ids);
    // Analyzed terms, each quoted: they are letters, marks and digits only, never FTS operators.
    const match = terms.map((term) => `"${term}"`).join(" OR ");
    return database
      .query<Row, string[]>(
        `SELECT ${columns} FROM semantic_memory_fts JOIN semantic_memory s ON s.row_key=semantic_memory_fts.rowid WHERE semantic_memory_fts MATCH ? AND s.tenant_id=? AND s.resource_id=? AND s.thread_id=?${ids}`,
      )
      .all(match, ...scopeArgs(query), ...(query.ids ?? []));
  }
  /** The analyzed fields of a row: stored on a plain one, worked out again (and remembered) for a packed one. */
  const fieldsOf = (row: NoteRow & FieldColumns): LexicalFields =>
    row.packed === null ? { body: row.lex_text, keys: row.lex_keys, cues: row.lex_cues } : codec.fieldsOf(row);
  /** The predicates every leg shares: ids, generation, invalidation and ACL (with the opt-in denial report). */
  function visible<T extends MemoryVectorHit>(query: VectorQuery | VectorLexicalQuery, candidates: T[]): T[] {
    assertNotAborted(query.signal);
    scopeArgs(query);
    if (query.ids && query.ids.length > HARD_LINEAGE_EDGES) throw new MemoryValidationError("query ids exceed hard cap");
    const auth = query.authorization ? assertAccessConstraint(query.authorization) : undefined;
    if (auth) assertAuthorizationTenant(auth, query.tenantId);
    const blocked = new Map(invalidated(query).map((x) => [x.id, x]));
    const generation = currentGeneration(query);
    const denied = new Map<string, "no_grant" | "version_mismatch">();
    const hits = candidates.filter((record) => {
      if (query.ids && !query.ids.includes(record.id)) return false;
      if (generation !== undefined && record.generation !== undefined && BigInt(record.generation) !== BigInt(generation)) return false;
      if (recordBlocked(record, blocked)) return false;
      if (auth) {
        const sourceId = sourceIdFromRecord(record);
        const grant = sourceId ? state<SourceAccessGrant>(query, "acl", sourceId) : undefined;
        if (!grant || !grantAllows({ ...grant, principalIds: grant.principalIds ?? [], groupIds: grant.groupIds ?? [] }, auth)) {
          if (sourceId)
            denied.set(
              sourceId,
              grant && auth.accessVersion !== undefined && grant.accessVersion !== auth.accessVersion ? "version_mismatch" : "no_grant",
            );
          return false;
        }
      }
      return true;
    });
    if (auth) query.onDeniedSources?.([...denied].map(([sourceId, reason]) => ({ sourceId, reason })));
    return hits;
  }
  const vectorStore: Required<VectorStore> = {
    authorization: "acl",
    lineage: "invalidation",
    lexicalModes: ["fts", "bm25"],
    async upsert(records, opts = {}) {
      assertNotAborted(opts.signal);
      const erase = opts.erase;
      const store = (): { result: undefined; removed: boolean } => {
        const outdated: Parameters<typeof rebuildDictionaries>[0] = [];
        let removed = false;
        let replacedWords = false;
        for (const record of records) {
          const scope = scopeArgs(record);
          requireNonEmptyString(record.id, "id");
          assertTextLimit(record.text, MAX_SQLITE_NOTE_TEXT_CHARS, "vector text");
          assertRecordEmbedding(record, dimensions);
          if (!Number.isInteger(record.sequence)) throw new MemoryValidationError("sequence must be an integer");
          if (record.generation !== undefined) validGeneration(record.generation);
          if (record.embedderId !== undefined && (!record.embedderId.length || record.embedderId.length > 256))
            throw new MemoryValidationError("Invalid embedderId");
          const importance = normalizeImportance(record.importance);
          const fields = lexicalFields(record);
          const before = database
            .query<NoteRow & FieldColumns & { dict_member: number | null }, string[]>(
              `SELECT ${NOTE_COLUMNS}, ${FIELD_COLUMNS}, s.dict_member FROM semantic_memory s WHERE s.tenant_id=? AND s.resource_id=? AND s.thread_id=? AND s.id=?`,
            )
            .get(...scope, record.id);
          const sameText = before !== null && codec.textIfReadable(before) === record.text;
          // The old text leaves the dictionary with the note; the same text (a metadata change) may stay in it.
          const left = before !== null && !sameText ? before.dict_member : null;
          if (before !== null) {
            removed = true;
            const old =
              before.packed === null
                ? { keys: before.lex_keys, cues: before.lex_cues }
                : lexicalFields({ ...decodeHead(before), text: "" });
            replacedWords ||= !sameText || old.keys !== fields.keys || old.cues !== fields.cues;
          }
          const rowKey = writePlainNote(database, {
            rowKey: null,
            scope,
            record: { ...record, ...(importance !== undefined ? { importance } : {}) },
            fields,
            ...lifecycleColumns(record, importance),
          });
          if (before !== null) {
            codec.dropped(rowKey);
            unindexTerms(database, rowKey);
          }
          indexTerms(database, rowKey, fields);
          if (left !== null) outdated.push([scope, left]);
          if (associations) writeAssociationRows(database, rowKey, record);
        }
        rebuildDictionaries(outdated);
        bumpChanges(records.map((record) => [record.tenantId, record.resourceId] as const));
        if (erase === undefined && replacedWords) erasing.replacedWords();
        return { result: undefined, removed };
      };
      if (erase === undefined) write(store);
      else eraseWrite(erase === "later", store);
      writeVersionChanged();
    },
    async query(query) {
      assertNotAborted(query.signal);
      // An embedding-less (lexical-only) memory has no vector leg.
      if (query.embedding.length === 0) return rank(query, []);
      assertFiniteVector(query.embedding, "query embedding", dimensions);
      return rank(
        query,
        rows(query)
          .filter((r) => r.embedding.length === query.embedding.length)
          .map((r) => ({ ...r, score: cosineSimilarity(query.embedding, r.embedding) })),
      );
    },
    async lexicalQuery(query) {
      assertNotAborted(query.signal);
      scopeArgs(query);
      const terms = lexicalQueryTerms(query.terms);
      if (terms.length === 0) return [];
      return snapshot(() => {
        const matches = lexicalRows(`${NOTE_COLUMNS}, ${FIELD_COLUMNS}`, query, terms).map(
          (row): MemoryLexicalCandidate => ({ ...codec.read(row), score: 0, fields: fieldsOf(row) }),
        );
        return visible(query, matches);
      });
    },
    async lexicalMatch(query) {
      assertNotAborted(query.signal);
      scopeArgs(query);
      const terms = lexicalQueryTerms(query.terms);
      if (terms.length === 0) return [];
      // No record JSON is read for a plain note: visibility is applied by the by-id read of the hits (`queryLexical`). A
      // packed note's names its keys and cues.
      const columns = NOTE_COLUMNS.replace("s.record", "CASE WHEN s.packed IS NULL THEN '' ELSE s.record END AS record");
      return snapshot(() =>
        lexicalRows(`${columns}, ${FIELD_COLUMNS}`, query, terms).map((row): MemoryLexicalMatch => ({ id: row.id, fields: fieldsOf(row) })),
      );
    },
    async lexicalStats(scope, terms, options = {}) {
      assertNotAborted(options.signal);
      const args = scopeArgs(scope);
      const wanted = lexicalQueryTerms(terms);
      const dataVersion = database.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version;
      if (dataVersion !== statsDataVersion) {
        statsDataVersion = dataVersion;
        statsCache.clear();
      }
      const key = args.join("\0");
      let cached = statsCache.get(key);
      if (cached === undefined) {
        const row = database
          .query<{ n: number; body: number; keys: number; cues: number }, [string, string, string]>(
            `SELECT COUNT(*) AS n, COALESCE(SUM(lex_text_n),0) AS body, COALESCE(SUM(lex_keys_n),0) AS keys, COALESCE(SUM(lex_cues_n),0) AS cues
             FROM semantic_memory WHERE tenant_id=? AND resource_id=? AND thread_id=?`,
          )
          .get(...args);
        cached = { n: row?.n ?? 0, length: { body: row?.body ?? 0, keys: row?.keys ?? 0, cues: row?.cues ?? 0 }, df: new Map() };
        statsCache.set(key, cached);
      }
      const missing = wanted.filter((term) => !cached.df.has(term));
      // One statement per 100 uncached terms (SQLite caps compound selects at 500): a count per term over this exact scope.
      for (let offset = 0; offset < missing.length; offset += 100) {
        const batch = missing.slice(offset, offset + 100);
        const sql = batch
          .map(
            () =>
              "SELECT ? AS term, COUNT(*) AS df FROM semantic_memory_fts JOIN semantic_memory m ON m.row_key=semantic_memory_fts.rowid WHERE semantic_memory_fts MATCH ? AND m.tenant_id=? AND m.resource_id=? AND m.thread_id=?",
          )
          .join(" UNION ALL ");
        const params = batch.flatMap((term) => [term, `"${term}"`, ...args]);
        for (const row of database.query<{ term: string; df: number }, string[]>(sql).all(...params)) cached.df.set(row.term, row.df);
      }
      return { n: cached.n, length: { ...cached.length }, df: Object.fromEntries(wanted.map((term) => [term, cached.df.get(term) ?? 0])) };
    },
    async associations(query) {
      assertNotAborted(query.signal);
      const args = scopeArgs(query);
      if (!Number.isSafeInteger(query.perNode) || query.perNode < 1)
        throw new MemoryValidationError("association perNode must be a positive integer");
      const nodes = [...new Set(query.nodes)];
      if (!associations || nodes.length === 0) return [];
      const ids = nodes.flatMap((node) => {
        const id = associationNoteId(node);
        return id === undefined ? [] : [id];
      });
      const marks = (values: readonly string[]) => values.map(() => "?").join(",");
      // A note node meets the nodes it wrote and the notes that wrote it; any node meets the notes that wrote it.
      const edges = `SELECT 'n:' || m.id AS node, d.name AS other FROM semantic_memory m
          JOIN semantic_memory_assoc a ON a.k=m.row_key JOIN semantic_memory_node d ON d.n=a.n
          WHERE m.tenant_id=? AND m.resource_id=? AND m.thread_id=? AND m.id IN (${ids.length === 0 ? "NULL" : marks(ids)})
        UNION ALL
        SELECT d.name AS node, 'n:' || m.id AS other FROM semantic_memory_node d
          JOIN semantic_memory_assoc a ON a.n=d.n JOIN semantic_memory m ON m.row_key=a.k
          WHERE m.tenant_id=? AND m.resource_id=? AND m.thread_id=? AND d.name IN (${marks(nodes)})`;
      const rows = database
        .query<{ node: string; other: string; fan: number }, (string | number)[]>(
          `SELECT node, other, fan FROM (
             SELECT node, other, COUNT(*) OVER (PARTITION BY node) AS fan,
                    ROW_NUMBER() OVER (PARTITION BY node ORDER BY other) AS rn
             FROM (${edges})
           ) WHERE rn <= ? ORDER BY node, other`,
        )
        .all(...args, ...ids, ...args, ...nodes, query.perNode);
      const found = new Map<string, { fan: number; neighbours: string[] }>();
      for (const row of rows) {
        const entry = found.get(row.node) ?? { fan: row.fan, neighbours: [] };
        entry.neighbours.push(row.other);
        found.set(row.node, entry);
      }
      return nodes.flatMap((node): AssociationNeighbours[] => {
        const entry = found.get(node);
        return entry === undefined ? [] : [{ node, fan: entry.fan, neighbours: entry.neighbours }];
      });
    },
    async rebuildAssociations(options = {}) {
      assertNotAborted(options.signal);
      if (!associations) return 0;
      const written = database.transaction(() => rebuildAssociationRows(database)).immediate();
      return written;
    },
    async compact(scope, options = {}) {
      assertNotAborted(options.signal);
      const s = requireScope(scope);
      const threads = database
        .query<{ thread_id: string }, string[]>(
          `SELECT DISTINCT thread_id FROM semantic_memory WHERE tenant_id=? AND resource_id=?${s.threadId === undefined ? "" : " AND thread_id=?"} ORDER BY thread_id`,
        )
        .all(s.tenantId, s.resourceId, ...(s.threadId === undefined ? [] : [s.threadId]))
        .map((row): [string, string, string] => [s.tenantId, s.resourceId, row.thread_id]);
      const noteBytes =
        "SELECT COALESCE(SUM(octet_length(record) + octet_length(lex_text) + octet_length(lex_keys) + octet_length(lex_cues) + COALESCE(octet_length(packed), 0)), 0) AS bytes FROM semantic_memory WHERE";
      /** Bytes the thread's notes and its dictionaries take. */
      const bytesOf = (thread: readonly [string, string, string]): number =>
        database
          .query<{ bytes: number }, string[]>(
            `SELECT (${noteBytes} tenant_id=? AND resource_id=? AND thread_id=?)
                  + (SELECT COALESCE(SUM(octet_length(value)), 0) FROM memory_state
                     WHERE tenant_id=? AND resource_id=? AND thread_id=? AND kind='dictionary') AS bytes`,
          )
          .get(...thread, ...thread)!.bytes;
      const bytesOfRows = (keys: readonly number[]): number =>
        database.query<{ bytes: number }, [string]>(`${noteBytes} row_key IN (SELECT value FROM json_each(?))`).get(JSON.stringify(keys))!
          .bytes;
      const result = { packed: 0, bytesBefore: 0, bytesAfter: 0 };
      for (const thread of threads) {
        const before = bytesOf(thread);
        result.bytesBefore += before;
        // The latest note first in a new dictionary, but the oldest packed first: a stopped run leaves the newest plain.
        const pending = database
          .query<{ row_key: number }, string[]>(
            "SELECT row_key FROM semantic_memory WHERE tenant_id=? AND resource_id=? AND thread_id=? AND packed IS NULL ORDER BY row_key",
          )
          .all(...thread)
          .map((row) => row.row_key);
        let last: OpenDictionary | undefined;
        for (let offset = 0; offset < pending.length && !options.signal?.aborted; offset += COMPACT_BATCH) {
          const batch = database
            .transaction(() => {
              const keys = pending.slice(offset, offset + COMPACT_BATCH);
              const plain = bytesOfRows(keys);
              const done = codec.pack(thread, keys, pending.slice(offset), last);
              // Counted for `reclaimSpace` with the batch, so a process that dies before the last one still gets the file
              // smaller. The records did not change, so nothing else is told: not the `changes` counter.
              const saved = plain - bytesOfRows(keys);
              if (saved > 0) database.query("UPDATE memory_config SET reclaimable=reclaimable+? WHERE id=1").run(saved);
              return done;
            })
            .immediate();
          last = batch.dictionary;
          result.packed += batch.packed;
          await new Promise((resolve) => setImmediate(resolve));
        }
        const after = pending.length === 0 ? before : bytesOf(thread);
        result.bytesAfter += after;
      }
      return result;
    },
    async reclaimSpace(options = {}) {
      assertNotAborted(options.signal);
      return { freedBytes: reclaimFreePages(database, erasing) };
    },
    async delete(filter, opts = {}) {
      assertNotAborted(opts.signal);
      const s = requireScope(filter);
      const deleted = eraseWrite(opts.erase === "later", () => {
        const candidates = database
          .query<{ row_key: number; id: string; thread_id: string; dict_member: number | null }, [string, string]>(
            "SELECT row_key, id, thread_id, dict_member FROM semantic_memory WHERE tenant_id=? AND resource_id=?",
          )
          .all(s.tenantId, s.resourceId);
        const ids = filter.ids === undefined ? undefined : new Set(filter.ids);
        let deleted = 0;
        const outdated: Parameters<typeof rebuildDictionaries>[0] = [];
        for (const row of candidates)
          if ((s.threadId === undefined || s.threadId === row.thread_id) && (ids === undefined || ids.has(row.id))) {
            // The note's edges and every edge naming it go in the same transaction (I15), before the note that scopes them.
            removeAssociationRows(database, row.row_key, row.id, [s.tenantId, s.resourceId, row.thread_id]);
            unindexTerms(database, row.row_key);
            database.query("DELETE FROM semantic_memory WHERE row_key=?").run(row.row_key);
            codec.dropped(row.row_key);
            if (row.dict_member !== null) outdated.push([[s.tenantId, s.resourceId, row.thread_id], row.dict_member]);
            deleted += 1;
          }
        rebuildDictionaries(outdated);
        if (deleted > 0) bumpChanges([[s.tenantId, s.resourceId]]);
        return { result: deleted, removed: deleted > 0 };
      });
      writeVersionChanged();
      return deleted;
    },
    async getByIds(scope, ids, options = {}) {
      assertNotAborted(options.signal);
      const s = requireScope(scope, true);
      if (!ids.length) return [];
      return snapshot(() =>
        database
          .query<NoteRow, string[]>(
            `SELECT ${NOTE_COLUMNS} FROM semantic_memory s WHERE s.tenant_id=? AND s.resource_id=? AND s.thread_id=? AND s.id IN (${ids.map(() => "?").join(",")})`,
          )
          .all(s.tenantId, s.resourceId, s.threadId!, ...ids)
          .map(codec.read),
      );
    },
    async getByThread(scope, options = {}) {
      assertNotAborted(options.signal);
      const records = options.text === false ? threadRows(scope).map((row) => withoutText(decodeHead(row))) : rows(scope);
      return records.sort((a, b) => compareMemoryRecords(a, b, "sequence"));
    },
    async listByThread(query) {
      assertNotAborted(query.signal);
      if (!Number.isInteger(query.limit) || query.limit < 1)
        throw new MemoryValidationError("memory page limit must be a positive integer");
      const order = query.order ?? "sequence";
      const cursor = decodeMemoryCursor(query.cursor, order);
      return snapshot(() => {
        const all = threadRows(query)
          .map((row) => ({ row, head: decodeHead(row) }))
          .filter(({ head }) => compareMemoryRecord(head, cursor, order) > 0)
          .sort((a, b) => compareMemoryRecords(a.head, b.head, order));
        // Only the page's texts are unpacked.
        const records = all
          .slice(0, query.limit)
          .map(({ row, head }) => (query.text === false ? withoutText(head) : codec.withText(row, head)));
        const last = records.at(-1);
        return { records, ...(last && all.length > records.length ? { nextCursor: encodeMemoryCursor(last, order) } : {}) };
      });
    },
    async countByThread(scope, opts = {}) {
      assertNotAborted(opts.signal);
      return (
        database
          .query<{ count: number }, [string, string, string]>(
            "SELECT count(*) AS count FROM semantic_memory WHERE tenant_id=? AND resource_id=? AND thread_id=?",
          )
          .get(...scopeArgs(scope))?.count ?? 0
      );
    },
    async countByKind(scope, query = {}) {
      assertNotAborted(query.signal);
      const asOf = resolveDirectoryAsOf(query.asOf);
      const found = database
        .query<{ kind: string; count: number }, [string, string, string, string, string, string]>(
          `SELECT json_extract(s.record,'${FABRIC}.kind') AS kind, count(*) AS count FROM semantic_memory s WHERE ${ACTIVE_NOTE} GROUP BY kind ORDER BY kind`,
        )
        .all(...scopeArgs(scope), asOf, asOf, asOf);
      return Object.fromEntries(found.map((row) => [row.kind, row.count]));
    },
    async topTags(scope, query = {}) {
      assertNotAborted(query.signal);
      const limit = resolveDirectoryLimit(query.limit);
      const asOf = resolveDirectoryAsOf(query.asOf);
      const leg = (field: string) =>
        `SELECT s.id AS id, j.value AS tag FROM semantic_memory s, json_each(s.record,'${FABRIC}.${field}') j WHERE j.type='text' AND j.value<>'' AND ${ACTIVE_NOTE}`;
      const args = [...scopeArgs(scope), asOf, asOf, asOf];
      return database
        .query<{ tag: string; count: number }, (string | number)[]>(
          `SELECT tag, count(*) AS count FROM (${leg("tags")} UNION ${leg("keywords")}) GROUP BY tag ORDER BY count DESC, tag ASC LIMIT ?`,
        )
        .all(...args, ...args, limit);
    },
    async getCurrentGeneration(scope) {
      return currentGeneration(scope);
    },
    async setCurrentGeneration(scope, generation) {
      validGeneration(generation);
      putState(scope, "generation", "", { generation });
    },
    async setSourceAccess(scope, grants, opts = {}) {
      assertNotAborted(opts.signal);
      write(() => {
        for (const grant of assertAccessGrants(grants)) putState(scope, "acl", grant.sourceId, grant);
      });
    },
    async checkSourceAccess(scope, sourceId, authorization, opts = {}) {
      assertNotAborted(opts.signal);
      requireNonEmptyString(sourceId, "sourceId");
      const auth = assertAccessConstraint(authorization);
      assertAuthorizationTenant(auth, requireScope(scope, true).tenantId);
      const grant = state<SourceAccessGrant>(scope, "acl", sourceId);
      return !!grant && grantAllows({ ...grant, principalIds: grant.principalIds ?? [], groupIds: grant.groupIds ?? [] }, auth);
    },
    async invalidate(scope, entries, opts = {}) {
      assertNotAborted(opts.signal);
      write(() => {
        for (const entry of assertInvalidationBatch(entries)) {
          const prior = state<MemoryInvalidationRecord>(scope, "invalidation", entry.id);
          const hold = prior?.hold === true || prior?.reason === "legal_hold" || entry.hold === true || entry.reason === "legal_hold";
          putState(scope, "invalidation", entry.id, {
            ...entry,
            reason: prior?.hold || prior?.reason === "legal_hold" ? prior.reason : entry.reason,
            ...(hold ? { hold: true } : {}),
          });
        }
        const target = requireScope(scope, true);
        if (entries.length > 0) bumpChanges([[target.tenantId, target.resourceId]]);
      });
    },
    async listInvalidated(scope, opts = {}) {
      assertNotAborted(opts.signal);
      return invalidated(scope);
    },
    async clearInvalidation(scope, ids, opts = {}) {
      assertNotAborted(opts.signal);
      write(() => {
        for (const id of ids) {
          const prior = state<MemoryInvalidationRecord>(scope, "invalidation", id);
          if (prior && !prior.hold && prior.reason !== "legal_hold") removeState(scope, "invalidation", id);
        }
        const target = requireScope(scope, true);
        if (ids.length > 0) bumpChanges([[target.tenantId, target.resourceId]]);
      });
    },
    async setShareGrant(scope, input, opts = {}) {
      assertNotAborted(opts.signal);
      const s = requireScope(scope, true);
      const grant = assertShareGrant({ ...input, tenantId: s.tenantId, parentThreadId: scopeArgs(s)[2] });
      if (grant.sourceIds.length) putState(scope, "share", grant.childThreadId, grant);
      else removeState(scope, "share", grant.childThreadId);
    },
    async getShareGrant(scope, child, opts = {}) {
      assertNotAborted(opts.signal);
      return state<MemoryShareGrant>(scope, "share", requireNonEmptyString(child, "childThreadId"));
    },
    async listBySession(scope, session, opts = {}) {
      assertNotAborted(opts.signal);
      const exact = requireScope(scope, true);
      requireNonEmptyString(session, "session");
      return database
        .query<NoteRow, string[]>(
          `SELECT ${NOTE_COLUMNS} FROM semantic_memory s WHERE s.tenant_id=? AND s.resource_id=? AND s.thread_id=?
         AND json_extract(s.record,'$.metadata.fabric.session')=?
         AND json_extract(s.record,'$.metadata.fabric.kind')='exchange'
         AND json_extract(s.record,'$.consent.visible')=1 AND ${NOT_BLOCKED}
         ORDER BY json_extract(s.record,'$.metadata.fabric.tRef'),s.id`,
        )
        .all(...scopeArgs(exact), session)
        .map(decodeHead)
        .map((record) => ({ id: record.id, metadata: record.metadata, createdAt: record.createdAt }));
    },
    async scanMetadata(query: VectorScanMetadataQuery): Promise<MemoryVectorMetadataPage> {
      assertNotAborted(query.signal);
      const { tenantId, resourceId } = requireScanScope(query);
      const cursor = decodeMetadataCursor(query.cursor);
      const params: (string | number)[] = [tenantId, resourceId];
      const after = cursor === undefined ? "" : ` AND (s.thread_id > ? OR (s.thread_id = ? AND s.id > ?))`;
      if (cursor !== undefined) params.push(cursor.threadId, cursor.threadId, cursor.id);
      params.push(query.limit + 1);
      const found = database
        .query<NoteRow, (string | number)[]>(
          `SELECT ${NOTE_COLUMNS} FROM semantic_memory s
           WHERE s.tenant_id=? AND s.resource_id=?${after}
             AND json_extract(s.record,'$.consent.visible')=1
             AND ${NOT_BLOCKED}
           ORDER BY s.thread_id ASC, s.id ASC LIMIT ?`,
        )
        .all(...params);
      const page = found.slice(0, query.limit).map((row) => {
        const record = decodeHead(row);
        return Object.freeze({
          id: row.id,
          ...(record.metadata === undefined ? {} : { metadata: record.metadata }),
          createdAt: record.createdAt,
          ...(record.lastAccessedAt === undefined ? {} : { lastAccessedAt: record.lastAccessedAt }),
        });
      });
      const last = found[query.limit - 1];
      return Object.freeze({
        rows: Object.freeze(page),
        ...(last && found.length > page.length ? { nextCursor: encodeMetadataCursor({ threadId: last.thread_id, id: last.id }) } : {}),
      });
    },
    async listResources(query: VectorListResourcesQuery) {
      assertNotAborted(query.signal);
      const tenantId = requireNonEmptyString(query.tenantId, "tenantId");
      const prefix = query.prefix ?? "";
      return Object.freeze(
        database
          .query<{ resource_id: string }, [string, string, string]>(
            "SELECT DISTINCT resource_id FROM semantic_memory WHERE tenant_id=? AND substr(resource_id,1,length(?))=? ORDER BY resource_id",
          )
          .all(tenantId, prefix, prefix)
          .map((row) => row.resource_id),
      );
    },
    // Marks live in `memory_state` under the resource (thread ""), kind `mark` (plan 221 Task 2).
    scopeMarks: {
      async get(key: ScopeMarkKey, opts = {}) {
        assertNotAborted(opts.signal);
        const [tenantId, resourceId, name] = scopeMarkArgs(key);
        const row = database
          .query<{ value: string }, [string, string, string]>(
            "SELECT value FROM memory_state WHERE tenant_id=? AND resource_id=? AND thread_id='' AND kind='mark' AND id=?",
          )
          .get(tenantId, resourceId, name);
        return row ? (JSON.parse(row.value) as JsonValue) : undefined;
      },
      async set(key: ScopeMarkKey, value: JsonValue, opts = {}) {
        assertNotAborted(opts.signal);
        const [tenantId, resourceId, name] = scopeMarkArgs(key);
        database
          .query(
            `INSERT INTO memory_state (tenant_id, resource_id, thread_id, kind, id, value) VALUES (?, ?, '', 'mark', ?, ?)
             ON CONFLICT (tenant_id, resource_id, thread_id, kind, id) DO UPDATE SET value = excluded.value`,
          )
          .run(tenantId, resourceId, name, encodeScopeMark(value));
      },
    },
    scopeCounter: {
      async get(key: ScopeCounterKey, opts = {}) {
        assertNotAborted(opts.signal);
        const row = database
          .query<{ value: number }, [string, string, string]>(
            "SELECT value FROM memory_scope_counter WHERE tenant_id=? AND resource_id=? AND name=?",
          )
          .get(...counterArgs(key));
        return row?.value ?? 0;
      },
      async increment(key: ScopeCounterKey, opts = {}) {
        assertNotAborted(opts.signal);
        if (key.name === "changes") throw new MemoryValidationError("the changes counter is advanced by the store's writes only");
        const row = database
          .query<{ value: number }, [string, string, string]>(
            `INSERT INTO memory_scope_counter (tenant_id, resource_id, name, value) VALUES (?, ?, ?, 1)
             ON CONFLICT (tenant_id, resource_id, name) DO UPDATE SET value = value + 1
             RETURNING value`,
          )
          .get(...counterArgs(key));
        return Number(row?.value ?? 0);
      },
    },
  };
  let closed = false;
  return {
    vectorStore,
    close() {
      if (!closed) {
        erasing.finish();
        database.close();
        closed = true;
      }
    },
  };
}
