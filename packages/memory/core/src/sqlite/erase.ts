import type { Database } from "bun:sqlite";

/**
 * Forgotten text leaves the file (plan 223.1). SQLite itself only marks room as free, so three things keep a deleted
 * note's text, and each has its own answer:
 *
 * - **The row's old bytes.** `PRAGMA secure_delete=ON` (every connection, `openSqliteDatabase`) writes zeros over them.
 * - **The full-text index** keeps a deleted note's words, with a delete mark, until its segments merge: `optimize` merges
 *   them all, in the transaction that deletes. FTS5's own `secure-delete` option is not allowed on this kind of table.
 * - **Copies in the unused part of a page.** When SQLite moves rows between pages it can leave the old bytes in the gap
 *   of a page it built again, `secure_delete` or not, and it may have done so long before the note was deleted. So the
 *   store looks for such bytes after the commit ({@link holdsStaleText}) and rewrites the file when there are any.
 *
 * In WAL mode the main file changes only at a checkpoint, and the log keeps the old pages until it is truncated.
 *
 * What the transaction cannot do is marked in the file in that transaction (`memory_config.erase`) and unmarked when it
 * is done, so a busy file, a full disk or a crash leaves it for the next write, open, close or `reclaimSpace`.
 */

/** Words of replaced notes are in the full-text index. Not urgent: `reclaimSpace` merges them away. */
const WORDS = 1;
/** Forgotten text may be anywhere in the file: it is to be rewritten. */
const REWRITE = 2;
/** The write-ahead log still holds pages from before a deletion. */
const LOG = 4;

/**
 * The largest file that is looked through, and rewritten when needed, in the write that forgets, or on open: about 0.1 s
 * per 20 MB, and the look takes that much memory. A larger one waits for `reclaimSpace`, which upkeep calls.
 */
const PROMPT_REWRITE_BYTES = 64 * 1024 * 1024;
/** How long a step waits for another connection. It blocks the process, and what it gives up is done later. */
const ERASE_WAIT_MS = 50;
/** The two indexes that hold text: the names, and the first word of each page of the full-text index. The others hold ids. */
const TEXT_INDEXES = "'sqlite_autoindex_semantic_memory_node_1', 'semantic_memory_fts_idx'";

/** True for an SQLite error that only says another connection holds the file. */
export function isSqliteBusy(error: unknown): boolean {
  return /^SQLITE_(BUSY|LOCKED)/.test(String((error as { code?: unknown } | undefined)?.code));
}
export const isDiskFull = (error: unknown): boolean => (error as { code?: unknown } | undefined)?.code === "SQLITE_FULL";

export function pragmaNumber(database: Database, name: string): number {
  return Number(Object.values(database.query(`PRAGMA ${name}`).get() as Record<string, number>)[0]);
}

/** Runs `work` with another wait for other connections, before the first read of the file: even that can be blocked. */
export function withBusyTimeout<T>(database: Database, ms: number, work: () => T): T {
  const wait = pragmaNumber(database, "busy_timeout");
  database.exec(`PRAGMA busy_timeout = ${ms}`);
  try {
    return work();
  } finally {
    database.exec(`PRAGMA busy_timeout = ${wait}`);
  }
}

const TABLE_LEAF = 13;
const INDEX_LEAF = 10;
const INDEX_INTERIOR = 2;
/** Bytes in a row that are content and not a leftover of the page's list of row offsets, whose first bytes are lower: */
const STALE_RUN = 4;
/** lower than this in pages up to 8 KiB. In larger ones such a leftover counts as text, which only costs a rewrite. */
const lowestContentByte = (pageSize: number): number => Math.min(pageSize / 256, 0x20) + 1;

/** The pages of the index whose first page is `root`: a list of itself and, below an interior page, all its children. */
function indexPages(bytes: Buffer, pageSize: number, root: number): number[] {
  const page = (root - 1) * pageSize;
  if (bytes[page] !== INDEX_INTERIOR) return [root];
  const children = [bytes.readUInt32BE(page + 8)];
  for (let cell = 0; cell < bytes.readUInt16BE(page + 3); cell += 1)
    children.push(bytes.readUInt32BE(page + bytes.readUInt16BE(page + 12 + 2 * cell)));
  return [root, ...children.flatMap((child) => indexPages(bytes, pageSize, child))];
}

/**
 * Whether the unused part of a page holds old bytes: of any page of table rows, and of the pages of the indexes that
 * start at `textIndexes`. It looks for bytes in general, because what was cut or compressed cannot be searched for.
 */
export function holdsStaleText(image: Uint8Array, textIndexes: readonly number[] = []): boolean {
  const bytes = Buffer.from(image.buffer, image.byteOffset, image.byteLength);
  const size = bytes.readUInt16BE(16);
  const pageSize = size === 1 ? 65_536 : size;
  const lowest = lowestContentByte(pageSize);
  const inTextIndex = new Set(textIndexes.flatMap((root) => indexPages(bytes, pageSize, root)));
  for (let page = 0; page + pageSize <= bytes.length; page += pageSize) {
    // The first page starts with the file's own header.
    const header = page === 0 ? 100 : page;
    const kind = bytes[header]!;
    if (kind !== TABLE_LEAF && !((kind === INDEX_LEAF || kind === INDEX_INTERIOR) && inTextIndex.has(page / pageSize + 1))) continue;
    const start = header + (kind === INDEX_INTERIOR ? 12 : 8) + 2 * bytes.readUInt16BE(header + 3);
    const end = page + (bytes.readUInt16BE(header + 5) || 65_536);
    let run = 0;
    for (let at = start; at < end; at += 1) {
      run = bytes[at]! >= lowest ? run + 1 : 0;
      if (run === STALE_RUN) return true;
    }
  }
  return false;
}

/** What a deletion's transaction left to do after its commit. */
export interface EraseStep {
  readonly mark: number;
  readonly rewrite: boolean;
  /** More parts of the same deletion follow ({@link VectorWriteOptions.erase} `"later"`). */
  readonly later: boolean;
}

interface EraseState {
  readonly erase: number;
  /** Goes up with every mark, so finishing one never takes off a newer one of another process. */
  readonly erase_mark: number;
}

/** `stored` is false for a database in memory, which has nothing to erase from. */
export function createEraser(database: Database, stored: boolean) {
  /** The mark this store's own unfinished deletion left; its next part finishes it. */
  let own: number | undefined;
  const wal = (): boolean => database.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode === "wal";
  const state = (): EraseState =>
    database.query<EraseState, []>("SELECT erase, erase_mark FROM memory_config WHERE id=1").get() ?? { erase: 0, erase_mark: 0 };
  const prompt = (): boolean => pragmaNumber(database, "page_count") * pragmaNumber(database, "page_size") <= PROMPT_REWRITE_BYTES;
  /** In one read transaction: another process's rewrite moves the indexes. */
  const holdsStale = (): boolean =>
    database.transaction(() => {
      const indexes = database.query<{ rootpage: number }, []>(`SELECT rootpage FROM sqlite_master WHERE name IN (${TEXT_INDEXES})`).all();
      return holdsStaleText(
        database.serialize(),
        indexes.map((index) => index.rootpage),
      );
    })();

  function merge(): void {
    database.exec("INSERT INTO semantic_memory_fts(semantic_memory_fts) VALUES ('optimize')");
  }
  /** The merge in a transaction of its own. */
  function mergeWords(): void {
    database
      .transaction(() => {
        merge();
        database.query("UPDATE memory_config SET erase=erase & ? WHERE id=1").run(~WORDS);
      })
      .immediate();
  }
  /** Rewrites the file; false when another connection or a full disk is in the way. */
  function rewrite(): boolean {
    try {
      database.exec("VACUUM");
    } catch (error) {
      if (isSqliteBusy(error) || isDiskFull(error)) return false;
      throw error;
    }
    database.query("UPDATE memory_config SET reclaimable=0 WHERE id=1").run();
    return true;
  }
  /** Moves the log into the file and empties it; false when a reader still needs it. */
  function checkpoint(): boolean {
    try {
      return database.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy === 0;
    } catch (error) {
      if (isSqliteBusy(error) || isDiskFull(error)) return false;
      throw error;
    }
  }
  function leave(mark: number, left: number): void {
    database.query("UPDATE memory_config SET erase=(erase & ?) | ? WHERE id=1 AND erase_mark=?").run(WORDS, left, mark);
  }
  /** The write is committed, so nothing here may fail it: what throws stays marked. */
  function afterCommit(work: () => void): void {
    try {
      withBusyTimeout(database, ERASE_WAIT_MS, work);
    } catch {}
  }

  return {
    /** In the transaction of an ordinary write that replaced a note's words. */
    replacedWords(): void {
      if (stored) database.query("UPDATE memory_config SET erase=erase | ? WHERE id=1 AND erase & ? = 0").run(WORDS, WORDS);
    },
    /** In a deletion's transaction. `removed`: whether it took anything away. */
    erased(later: boolean, removed: boolean): EraseStep | undefined {
      if (!removed && (later || own === undefined)) return undefined;
      if (!stored) return undefined;
      if (!later) merge();
      const before = state();
      const words = later ? before.erase | WORDS : before.erase & ~WORDS;
      const mark = before.erase_mark + 1;
      database.query("UPDATE memory_config SET erase=?, erase_mark=? WHERE id=1").run(words | REWRITE | (wal() ? LOG : 0), mark);
      return { mark, later, rewrite: (before.erase & REWRITE) !== 0 && before.erase_mark !== own };
    },
    /** After that transaction's commit. `adopt` false: the next write is to finish it, whoever makes it. */
    committed(step: EraseStep | undefined, adopt = true): void {
      if (step === undefined) return;
      if (step.later) {
        // A rewrite somebody else left undone stays due as a whole.
        own = adopt && !step.rewrite ? step.mark : undefined;
        return;
      }
      own = undefined;
      afterCommit(() => {
        // Too large to look through: `reclaimSpace` rewrites it.
        let left = 0;
        if (!prompt()) left = REWRITE;
        else if ((step.rewrite || holdsStale()) && !rewrite()) left = REWRITE;
        if (wal() && !checkpoint()) left |= LOG;
        leave(step.mark, left);
      });
    },
    /** Marks a file whose earlier deletions left their text; in the transaction that opens it. */
    markOld(): void {
      if (stored) database.query("UPDATE memory_config SET erase=erase | ?, erase_mark=erase_mark+1 WHERE id=1").run(WORDS | REWRITE);
    },
    /**
     * After any other write, on open and on close: finishes what was left, by another store or by a deletion whose last
     * part never came. `large`: a large file too.
     */
    finish(options: { readonly large?: boolean } = {}): void {
      if (!stored) return;
      afterCommit(() => {
        const { erase, erase_mark: mark } = state();
        const due = erase & (REWRITE | LOG);
        if (due === 0) return;
        let left = due;
        if (left & REWRITE && (options.large === true || prompt())) {
          if (erase & WORDS) mergeWords();
          if (rewrite()) left = wal() ? LOG : 0;
        }
        if (left & LOG && (!wal() || checkpoint())) left &= ~LOG;
        if (left !== due) leave(mark, left);
      });
    },
    /** Upkeep: finishes everything, and rewrites the file also when `worthIt`. True when it was rewritten. */
    upkeep(worthIt: boolean): boolean {
      const { erase, erase_mark: mark } = state();
      const wanted = worthIt || (erase & REWRITE) !== 0;
      if (wanted || erase & WORDS) mergeWords();
      const due = wanted || ((erase & WORDS) !== 0 && stored && prompt() && holdsStale());
      const rewritten = due && rewrite();
      // The words are merged and their mark is gone, so a rewrite that was refused needs one of its own.
      let left = due && !rewritten && erase !== 0 ? REWRITE : 0;
      if ((rewritten || erase !== 0) && wal() && !checkpoint()) left |= LOG;
      if (left !== (erase & ~WORDS)) leave(mark, left);
      if (left === 0) own = undefined;
      return rewritten;
    },
  };
}
