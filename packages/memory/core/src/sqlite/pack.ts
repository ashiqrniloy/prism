import type { Database } from "bun:sqlite";
import { constants, crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { MemoryValidationError } from "../errors.js";
import { type LexicalFields, lexicalFields } from "../lexical.js";
import type { MemoryVectorRecord } from "../types.js";

/**
 * How a note is laid out in its row (plan 223.1 Task 4). Nothing outside `core/src/sqlite` sees it.
 *
 * - **Every row** leaves out of `record` what the row holds elsewhere: the id and scope columns, an empty embedding, and
 *   `metadata.generated.sourceEntryIds` when `metadata.fabric.sourceEntryIds` is the same list. `elided` says which.
 * - **A packed row** also has no `$.text` in `record`, and empty `lex_*` columns. `packed` holds the text: a CRC-32 of
 *   its UTF-8 bytes (4 bytes, little-endian), then raw deflate against the dictionary `dict` names. The metadata stays
 *   JSON, because the store filters on it in SQL. The full-text index keeps the terms.
 *
 * A dictionary is the scope's latest texts, so it holds note text: `dict_member` marks each note whose text is in one,
 * and the store builds the dictionary again in the transaction that deletes or rewrites such a note. Its id is the CRC-32
 * of its content, unique in its thread only: another thread's dictionary can have the same id, so a dictionary is always
 * looked up by thread and id. A note packed against the wrong one could never be read again.
 */

/** The most characters a note's text has in this store. */
export const MAX_SQLITE_NOTE_TEXT_CHARS = 64_384;
/** Characters of a scope's latest texts one dictionary holds. */
const DICTIONARY_CHARS = 12_000;
/** With fewer texts a dictionary costs more than it saves. */
const DICTIONARY_MIN_NOTES = 3;
/** Notes one dictionary serves at most: forgetting a note whose text is in it packs all of them again at once. */
export const DICTIONARY_MAX_NOTES = 4_096;
/** Dictionaries kept inflated, and characters of recomputed terms (with the records they came from) kept, per store. */
const DICTIONARY_CACHE_ENTRIES = 32;
const FIELDS_CACHE_CHARS = 16_000_000;
/** UTF-8 bytes per UTF-16 unit at most: what bounds an inflate. */
const UTF8_BYTES_PER_CHAR = 3;

const EMPTY_EMBEDDING = 1;
const SAME_SOURCE_IDS = 2;

/** The columns {@link NoteCodec.read} needs, over the alias `s`. */
export const NOTE_COLUMNS = "s.row_key, s.tenant_id, s.resource_id, s.thread_id, s.id, s.record, s.elided, s.packed, s.dict";

export interface NoteRow {
  readonly row_key: number;
  readonly tenant_id: string;
  readonly resource_id: string;
  readonly thread_id: string;
  readonly id: string;
  readonly record: string;
  readonly elided: number;
  readonly packed: Uint8Array | null;
  readonly dict: number | null;
}

type Thread = readonly [tenantId: string, resourceId: string, threadId: string];
type Fabric = { readonly sourceEntryIds?: unknown };

// Generations can exceed Number.MAX_SAFE_INTEGER; preserve their exact value and type.
export function encodeJson(value: unknown): string {
  return JSON.stringify(value, function (key, v) {
    return this === value && key === "generation" && typeof v === "bigint" ? { bigint: String(v) } : v;
  });
}
export function decodeJson<T>(value: string): T {
  const parsed = JSON.parse(value);
  if (parsed?.generation && typeof parsed.generation === "object" && typeof parsed.generation.bigint === "string") {
    parsed.generation = BigInt(parsed.generation.bigint);
  }
  return parsed as T;
}

/** The record column of a plain row and which fields it leaves to {@link decodeHead}. */
export function encodeNote(record: MemoryVectorRecord): { readonly record: string; readonly elided: number } {
  // An old file may hold a record with no embedding at all; it stays that way.
  const {
    id: _id,
    tenantId: _tenant,
    resourceId: _resource,
    threadId: _thread,
    embedding,
    ...rest
  } = record as Omit<MemoryVectorRecord, "embedding"> & { readonly embedding?: readonly number[] };
  let elided = 0;
  if (embedding?.length === 0) elided |= EMPTY_EMBEDDING;
  const generated = rest.metadata?.generated as Record<string, unknown> | undefined;
  const source = (rest.metadata?.fabric as Fabric | null | undefined)?.sourceEntryIds;
  let metadata = rest.metadata;
  // Only as the last key, so putting it back gives the record its exact key order again.
  if (
    Array.isArray(source) &&
    generated !== null &&
    typeof generated === "object" &&
    Object.keys(generated).at(-1) === "sourceEntryIds" &&
    JSON.stringify(generated.sourceEntryIds) === JSON.stringify(source)
  ) {
    const { sourceEntryIds: _same, ...own } = generated;
    metadata = { ...metadata, generated: own } as MemoryVectorRecord["metadata"];
    elided |= SAME_SOURCE_IDS;
  }
  return {
    record: encodeJson({
      ...(elided & EMPTY_EMBEDDING ? {} : { embedding }),
      ...rest,
      ...(metadata === undefined ? {} : { metadata }),
    }),
    elided,
  };
}

/** A row's record without its text when the row is packed; the fields {@link encodeNote} left out are back. */
export function decodeHead(row: Omit<NoteRow, "packed" | "dict" | "row_key">): MemoryVectorRecord {
  const parsed = decodeJson<MemoryVectorRecord>(row.record);
  if (row.elided & SAME_SOURCE_IDS) {
    const metadata = parsed.metadata as unknown as { generated: Record<string, unknown>; fabric: { sourceEntryIds: string[] } };
    metadata.generated.sourceEntryIds = [...metadata.fabric.sourceEntryIds];
  }
  // One key order for every row, packed or not: the text is always the fifth key.
  const own = { id: row.id, tenantId: row.tenant_id, resourceId: row.resource_id, threadId: row.thread_id, text: parsed.text };
  return Object.assign(own, row.elided & EMPTY_EMBEDDING ? { embedding: [] } : {}, parsed);
}

function unreadable(id: string, why: string, cause?: unknown): MemoryValidationError {
  const error = new MemoryValidationError(`Memory note ${id} cannot be read: ${why}`, "packed_text_corrupt");
  return cause === undefined ? error : Object.assign(error, { cause });
}

/** A dictionary's key in the process: ids of two threads can be equal. */
const dictionaryKey = (thread: Thread, id: number): string => JSON.stringify([...thread, id]);

const signed32 = (value: number): number => value | 0;

function packText(text: string, dictionary: Buffer | undefined): Buffer {
  const bytes = Buffer.from(text, "utf8");
  const out = deflateRawSync(bytes, { level: constants.Z_BEST_COMPRESSION, ...(dictionary === undefined ? {} : { dictionary }) });
  const head = Buffer.alloc(4);
  head.writeUInt32LE(crc32(bytes));
  return Buffer.concat([head, out]);
}

/** The checksum a packed text starts with, or undefined when damage left no bytes to hold one. */
function checksumOf(packed: unknown): number | undefined {
  return packed instanceof Uint8Array && packed.byteLength >= 4
    ? new DataView(packed.buffer, packed.byteOffset).getUint32(0, true)
    : undefined;
}

function unpackText(id: string, packed: Uint8Array, dictionary: Buffer | undefined): string {
  const checksum = checksumOf(packed);
  if (checksum === undefined) throw unreadable(id, "its packed text is damaged");
  const blob = Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength);
  let bytes: Buffer;
  try {
    bytes = inflateRawSync(blob.subarray(4), {
      maxOutputLength: MAX_SQLITE_NOTE_TEXT_CHARS * UTF8_BYTES_PER_CHAR,
      ...(dictionary === undefined ? {} : { dictionary }),
    });
  } catch (error) {
    throw unreadable(id, "its packed text is damaged or larger than a note can be", error);
  }
  if (crc32(bytes) !== checksum) throw unreadable(id, "its packed text is damaged");
  return bytes.toString("utf8");
}

/** UTF-8 replaces a lone surrogate, so such a text stays plain; so do one no reader would inflate and a record without any. */
function packable(text: string | undefined): text is string {
  return text !== undefined && text.length <= MAX_SQLITE_NOTE_TEXT_CHARS && !/\p{Surrogate}/u.test(text);
}

const THREAD = "tenant_id=? AND resource_id=? AND thread_id=?";
const NOTES_OF_THREAD = `SELECT ${NOTE_COLUMNS} FROM semantic_memory s WHERE s.tenant_id=? AND s.resource_id=? AND s.thread_id=?`;

/** The dictionary a run packs against and the notes on it; `id` null when the thread has too few texts for one. */
export interface OpenDictionary {
  readonly id: number | null;
  readonly notes: number;
}

/** The one place that reads and writes packed notes. Every method runs inside the caller's transaction. */
export function createNoteCodec(database: Database) {
  const dictionaries = new Map<string, Buffer>();
  const fieldsCache = new Map<number, { readonly record: string; readonly crc: number; readonly fields: LexicalFields }>();
  let fieldsChars = 0;

  function dictionaryOf(row: Omit<NoteRow, "row_key" | "record" | "elided" | "packed">): Buffer | undefined {
    if (row.dict === null) return undefined;
    const key = dictionaryKey([row.tenant_id, row.resource_id, row.thread_id], row.dict);
    const cached = dictionaries.get(key);
    if (cached !== undefined) return cached;
    const stored = database
      .query<{ value: Uint8Array }, [string, string, string, string]>(
        `SELECT value FROM memory_state WHERE ${THREAD} AND kind='dictionary' AND id=?`,
      )
      .get(row.tenant_id, row.resource_id, row.thread_id, String(row.dict));
    if (stored === null) throw unreadable(row.id, "the dictionary of its packed text is missing");
    let content: Buffer;
    try {
      content = inflateRawSync(Buffer.from(stored.value).subarray(4), { maxOutputLength: DICTIONARY_CHARS * UTF8_BYTES_PER_CHAR });
    } catch (error) {
      throw unreadable(row.id, "the dictionary of its packed text is damaged", error);
    }
    if (signed32(crc32(content)) !== row.dict) throw unreadable(row.id, "the dictionary of its packed text is damaged");
    if (dictionaries.size >= DICTIONARY_CACHE_ENTRIES) dictionaries.delete(dictionaries.keys().next().value!);
    dictionaries.set(key, content);
    return content;
  }

  const textOf = (row: NoteRow): string | undefined =>
    row.packed === null ? decodeJson<{ text?: string }>(row.record).text : unpackText(row.id, row.packed, dictionaryOf(row));

  /** What `read` answers, or undefined when what it reads is damaged: for the paths that must go on without it. */
  function ifReadable<T>(read: () => T): T | undefined {
    try {
      return read();
    } catch (error) {
      if (error instanceof MemoryValidationError && error.code === "packed_text_corrupt") return undefined;
      throw error;
    }
  }

  const textIfReadable = (row: NoteRow): string | undefined => ifReadable(() => textOf(row));

  function withText(row: NoteRow, head: MemoryVectorRecord): MemoryVectorRecord {
    return row.packed === null ? head : { ...head, text: unpackText(row.id, row.packed, dictionaryOf(row)) };
  }

  function forgetFields(rowKey: number): void {
    const cached = fieldsCache.get(rowKey);
    if (cached === undefined) return;
    fieldsCache.delete(rowKey);
    fieldsChars -= sizeOf(cached);
  }
  const sizeOf = (entry: { readonly record: string; readonly fields: LexicalFields }): number =>
    entry.record.length + entry.fields.body.length + entry.fields.keys.length + entry.fields.cues.length;

  /** A packed row's analyzed fields, worked out again by the analyzer that wrote the index (checked on open). */
  function fieldsOf(row: NoteRow): LexicalFields {
    // None is damage, which reading the text names.
    const crc = checksumOf(row.packed) ?? -1;
    const cached = fieldsCache.get(row.row_key);
    // The same record and the same text: whoever wrote or packed the row since, the fields are these.
    if (cached !== undefined && cached.crc === crc && cached.record === row.record) {
      fieldsCache.delete(row.row_key);
      fieldsCache.set(row.row_key, cached);
      return cached.fields;
    }
    forgetFields(row.row_key);
    const entry = { record: row.record, crc, fields: lexicalFields(withText(row, decodeHead(row))) };
    fieldsCache.set(row.row_key, entry);
    fieldsChars += sizeOf(entry);
    for (const key of fieldsCache.keys()) {
      if (fieldsChars <= FIELDS_CACHE_CHARS) break;
      forgetFields(key);
    }
    return entry.fields;
  }

  /** Between two batches a note may be deleted and its number go to a note of another thread, which is not ours to pack. */
  const rowsByKey = (thread: Thread, keys: readonly number[]): NoteRow[] =>
    database
      .query<NoteRow, string[]>(`${NOTES_OF_THREAD} AND s.row_key IN (SELECT value FROM json_each(?)) ORDER BY s.row_key`)
      .all(...thread, JSON.stringify(keys));

  /**
   * A text longer than a dictionary gains little from one, and is packed without: forgetting a note packs every note on
   * its dictionary again at once, so that work stays bounded in characters too.
   */
  function writePacked(row: NoteRow, text: string, open: number | null, content: Buffer | undefined): void {
    const [dict, dictionary] = text.length > DICTIONARY_CHARS ? [null, undefined] : [open, content];
    const { text: _text, ...rest } = JSON.parse(row.record) as Record<string, unknown>;
    const record = row.packed === null ? JSON.stringify(rest) : row.record;
    database
      .query("UPDATE semantic_memory SET record=?, packed=?, dict=?, lex_text='', lex_keys='', lex_cues='' WHERE row_key=?")
      .run(record, packText(text, dictionary), dict, row.row_key);
  }

  /**
   * Builds a dictionary from the latest of the thread's `pending` plain notes and of the notes packed against `replaced`
   * (null: against none), packs the latter against it, and drops `replaced`. A damaged note does not stop it, or nothing
   * whose text is in the dictionary could be forgotten: that note is left as it is and still fails by name when read.
   */
  function buildDictionary(thread: Thread, replaced: number | null, pending: readonly number[]): OpenDictionary {
    const served = database
      .query<NoteRow, [string, string, string, number | null]>(
        `${NOTES_OF_THREAD} AND s.packed IS NOT NULL AND s.dict IS ? ORDER BY s.row_key`,
      )
      .all(...thread, replaced)
      .flatMap((row) => {
        const text = textIfReadable(row);
        // Among the notes on no dictionary, the long ones stay so ({@link writePacked}).
        return text === undefined || (replaced === null && text.length > DICTIONARY_CHARS) ? [] : [{ row, text }];
      });
    if (replaced !== null) {
      database.query(`UPDATE semantic_memory SET dict_member=NULL WHERE ${THREAD} AND dict_member=?`).run(...thread, replaced);
      database.query(`DELETE FROM memory_state WHERE ${THREAD} AND kind='dictionary' AND id=?`).run(...thread, String(replaced));
      // The process keeps no copy of text that may be forgotten now.
      dictionaries.delete(dictionaryKey(thread, replaced));
    }
    const servedText = new Map(served.map(({ row, text }) => [row.row_key, text]));
    // A text already in another dictionary stays out: a note names one dictionary it is in.
    const free = database.query<NoteRow, [string, string, string, number]>(`${NOTES_OF_THREAD} AND s.row_key=? AND s.dict_member IS NULL`);
    const texts: string[] = [];
    const members: number[] = [];
    let room = DICTIONARY_CHARS;
    for (const key of [...pending, ...servedText.keys()].sort((a, b) => b - a)) {
      if (room <= 0) break;
      const row = free.get(...thread, key);
      if (row === null) continue;
      const text = servedText.get(key) ?? textIfReadable(row);
      if (!packable(text)) continue;
      texts.push(text.slice(0, room));
      members.push(key);
      room -= text.length + 1;
    }
    let id: number | null = null;
    let content: Buffer | undefined;
    if (members.length > 0 && served.length + pending.length >= DICTIONARY_MIN_NOTES) {
      // The latest text last: deflate names a nearer match in fewer bits.
      content = Buffer.from(texts.reverse().join("\n"), "utf8");
      id = signed32(crc32(content));
      // Notes that say the same give the same content: one more character gives each dictionary an id of its own.
      while (hasDictionary(thread, id)) {
        content = Buffer.concat([content, Buffer.from("\n")]);
        id = signed32(crc32(content));
      }
      const notes = Buffer.alloc(4);
      notes.writeUInt32LE(served.length + pending.length);
      const value = Buffer.concat([notes, deflateRawSync(content, { level: constants.Z_BEST_COMPRESSION })]);
      database.query("INSERT INTO memory_state VALUES (?, ?, ?, 'dictionary', ?, ?)").run(...thread, String(id), value);
      database
        .query("UPDATE semantic_memory SET dict_member=? WHERE row_key IN (SELECT value FROM json_each(?))")
        .run(id, JSON.stringify(members));
    }
    for (const { row, text } of served) if (id !== null || replaced !== null) writePacked(row, text, id, content);
    return { id, notes: served.length };
  }

  /** The dictionary the thread's `pending` plain notes are packed against, built when there is none to go on with. */
  function openDictionary(thread: Thread, pending: readonly number[]): OpenDictionary {
    const kept = database
      .query<{ id: string; notes: number; value: Uint8Array }, string[]>(
        `SELECT d.id, d.value, COALESCE(n.notes, 0) AS notes
         FROM (SELECT id, value FROM memory_state WHERE ${THREAD} AND kind='dictionary') d
         LEFT JOIN (SELECT dict, COUNT(*) AS notes FROM semantic_memory WHERE ${THREAD} AND dict IS NOT NULL GROUP BY dict) n
           ON n.dict=CAST(d.id AS INTEGER)
         ORDER BY notes, d.id`,
      )
      .all(...thread, ...thread);
    const [tenant_id, resource_id, thread_id] = thread;
    for (const { id: name, notes, value } of kept) {
      if (notes >= DICTIONARY_MAX_NOTES) break;
      const id = Number(name);
      // A damaged one fails the notes on it by name when they are read; the others are packed without it.
      if (ifReadable(() => dictionaryOf({ tenant_id, resource_id, thread_id, id: name, dict: id })) === undefined) continue;
      // Built over few notes, or long ago: once twice as many are there, the newer texts serve better. So however large the
      // store grows, a note is packed again a bounded number of times.
      const built = Buffer.from(value).readUInt32LE(0);
      return notes + pending.length >= 2 * built ? buildDictionary(thread, id, pending) : { id, notes };
    }
    return buildDictionary(thread, null, pending);
  }

  const hasDictionary = (thread: Thread, id: number): boolean =>
    database.query(`SELECT 1 FROM memory_state WHERE ${THREAD} AND kind='dictionary' AND id=?`).get(...thread, String(id)) !== null;

  return {
    /** The whole record of a row. */
    read: (row: NoteRow): MemoryVectorRecord => withText(row, decodeHead(row)),
    withText,
    textIfReadable,
    fieldsOf,
    /** Drops what the process remembers of a row that was written or deleted. */
    dropped: forgetFields,
    /** Builds a dictionary again without the texts of the notes that are gone or changed. */
    rebuild(thread: Thread, dict: number): void {
      buildDictionary(thread, dict, []);
    },
    /**
     * Packs the notes among `keys` that are still plain, all of one thread. `pending` are the thread's plain notes, which
     * a new dictionary is built from; `last` is what the run's previous call answered.
     */
    pack(
      thread: Thread,
      keys: readonly number[],
      pending: readonly number[],
      last?: OpenDictionary,
    ): { readonly packed: number; readonly dictionary: OpenDictionary } {
      // Another writer may have built it again between two calls.
      const usable = last !== undefined && last.notes < DICTIONARY_MAX_NOTES && (last.id === null || hasDictionary(thread, last.id));
      const { id, notes } = usable ? last : openDictionary(thread, pending);
      let packed = 0;
      for (const row of rowsByKey(thread, keys)) {
        if (row.packed !== null) continue;
        const text = textOf(row);
        if (!packable(text)) continue;
        writePacked(row, text, id, dictionaryOf({ ...row, dict: id }));
        packed += 1;
      }
      return { packed, dictionary: { id, notes: notes + packed } };
    },
  };
}
