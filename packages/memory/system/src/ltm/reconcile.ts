import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { Memory, VectorStore } from "@arnilo/prism-memory-system/core";
import { scanScopedMemoryContent } from "@arnilo/prism-memory-system/core";
import { createFabricFileJail } from "./files.js";
import { encodeMemoryNoteMetadata, MEMORY_NOTE_METADATA_KEY, parseMemoryNoteMetadata, stampProvenance } from "./types.js";

/** A SQLite file with its `-wal`/`-shm` siblings, in any of the excluded locations. */
function excludedSqlite(absolute: string, paths: string | readonly string[]): boolean {
  const list = typeof paths === "string" ? [paths] : paths;
  return list.some((path) => absolute === path || absolute.startsWith(`${path}-`));
}

/**
 * An ingested source's immutable original (`sources/<id>/source.<ext>`). Only its `extract.md` is a `file` note: the
 * original may be binary, and a text original would duplicate its extract as evidence (plan 207 Task 8).
 */
const STAGED_ORIGINAL = /^sources\/[^/]+\/source\.[A-Za-z0-9]+$/;
const WIKI_STATE_FILE = ".wiki-state.json";
const WIKI_SCOPES = ["project", "agent", "user", "team"] as const;

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

async function isNonSymlinkDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** True when `directoryAbs` contains `.wiki-state.json` or `<scope>/.wiki-state.json` (never following symlinks). */
async function isWikiStoreRoot(directoryAbs: string): Promise<boolean> {
  if (await isRegularFile(join(directoryAbs, WIKI_STATE_FILE))) return true;
  for (const scope of WIKI_SCOPES) {
    const scopeDir = join(directoryAbs, scope);
    if ((await isNonSymlinkDirectory(scopeDir)) && (await isRegularFile(join(scopeDir, WIKI_STATE_FILE)))) {
      return true;
    }
  }
  return false;
}

/** One bounded startup pass; incomplete listings never imply that a file was deleted. */
export async function reconcileFabricFiles(options: {
  memory: Memory;
  vectorStore: VectorStore;
  root: string;
  maxFileBytes?: number;
  sqlitePath?: string | readonly string[];
  /** Relative path of the markdown store's own tree; never walked (its files are not `file` notes). */
  notesDir?: string;
  /** Called when a subdirectory looks like a wiki store root overlapping `root` and is skipped. */
  onSkipWikiRoot?: (relativePath: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const { memory, vectorStore, signal } = options;
  const files = createFabricFileJail(options.root, { maxFileBytes: options.maxFileBytes });
  const scope = { ...memory.scope, threadId: memory.scope.threadId! };
  const budget = memory.limits.rebuildBatchSize;
  // shortcut: one index page per startup; use an explicit rebuild for indexes beyond the batch cap.
  const page = await vectorStore.listByThread!({ ...scope, limit: budget, signal });
  const invalidated = new Set(((await vectorStore.listInvalidated?.(scope, { signal })) ?? []).map((r) => r.id));
  const notes = new Map<string, { record: (typeof page.records)[number]; note: NonNullable<ReturnType<typeof parseMemoryNoteMetadata>> }>();
  for (const record of page.records) {
    const note = parseMemoryNoteMetadata(record.metadata);
    if (note?.kind === "file" && note.path) {
      const path = relative(files.root, await files.resolve(note.path));
      notes.set(path, { record, note });
    }
  }
  let visited = 0;
  const check = () => signal?.throwIfAborted();
  // Check deletion directly: a truncated directory listing is never evidence of deletion.
  for (const [path, { record }] of notes) {
    check();
    if (options.notesDir !== undefined && (path === options.notesDir || path.startsWith(`${options.notesDir}/`))) continue;
    if (invalidated.has(record.id)) continue;
    try {
      await files.resolve(path);
      await files.read(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await memory.forget({ ids: [record.id] }, { signal });
    }
  }
  async function walk(directory: string): Promise<void> {
    check();
    const listing = await files.view(directory);
    for (const entry of listing.entries) {
      check();
      if (entry.name.startsWith(".")) continue;
      if (++visited > budget) return;
      const path = join(directory, entry.name);
      const absolute = await files.resolve(path);
      const key = relative(files.root, absolute);
      const posixKey = key.split(sep).join("/");
      if (options.notesDir !== undefined && (posixKey === options.notesDir || posixKey.startsWith(`${options.notesDir}/`))) continue;
      if (options.sqlitePath && excludedSqlite(absolute, options.sqlitePath)) continue;
      if (STAGED_ORIGINAL.test(posixKey)) continue;
      if (entry.kind === "directory") {
        if (await isWikiStoreRoot(absolute)) {
          options.onSkipWikiRoot?.(posixKey);
          continue;
        }
        await walk(path);
        continue;
      }
      const old = notes.get(key);
      if (old && invalidated.has(old.record.id)) continue;
      // A partial index page cannot establish that a note is new.
      if (!old && page.nextCursor) continue;
      const file = await files.read(path);
      if (file.truncated || !file.text.trim()) continue;
      const hash = createHash("sha256").update(file.text).digest("hex");
      if (old?.note.contentHash === hash) continue;
      const id = old?.record.id ?? createHash("sha256").update(`fabric:file:${key}`).digest("hex").slice(0, 12);
      // A file changed on disk is a human edit: scan it once, then quarantine it as a candidate
      // when the scan trips. A clean edit on a previously flagged note clears the flag.
      const scan = scanScopedMemoryContent(file.text);
      const wasFlagged = (old?.note.flags?.length ?? 0) > 0;
      const priorStatus = typeof old?.record.metadata?.status === "string" ? old.record.metadata.status : undefined;
      const status = scan.ok ? (wasFlagged ? undefined : priorStatus) : "candidate";
      const { flags: _priorFlags, ...priorNote } = old?.note ?? { v: 1 as const, kind: "file" as const };
      const { status: _priorStatus, generated: _priorGenerated, ...hostRest } = old?.record.metadata ?? {};
      await memory.remember(
        {
          entries: [
            {
              ...(old?.record ?? {}),
              id,
              text: file.text.slice(0, memory.limits.maxEntryTextChars),
              metadata: {
                ...hostRest,
                ...(status === undefined ? {} : { status }),
                generated: stampProvenance("human", new Date().toISOString()),
                [MEMORY_NOTE_METADATA_KEY]: encodeMemoryNoteMetadata({
                  ...priorNote,
                  kind: "file",
                  path: key,
                  contentHash: hash,
                  ...(scan.ok ? {} : { flags: [scan.class] }),
                }),
              },
            },
          ],
        },
        { wait: true, signal },
      );
    }
  }
  await walk(".");
}
