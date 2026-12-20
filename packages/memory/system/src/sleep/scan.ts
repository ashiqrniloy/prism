/**
 * One scope's current notes for a Sleep job (plan 221 Task 5): a metadata scan that keeps the rows a job accepts, then
 * one batched `get` for their texts. Archived, retired, superseded and flagged notes are left out unless the job asks
 * for them (the `triggers` job reads archived triggers, so an extinguished one is never acquired again).
 */
import type { Memory, VectorStore } from "@arnilo/prism-memory-system/core";
import { normalizeNoteStatus } from "../ltm/lifecycle/status.js";
import { type MemoryNoteMetadata, parseMemoryNoteMetadata } from "../ltm/types.js";
import type { SleepScope } from "./jobs.js";

const SCAN_PAGE = 500;
const GET_BATCH = 1_000;

export interface ScannedNote {
  readonly id: string;
  readonly metadata: MemoryNoteMetadata;
  /** `candidate`, `verified`, `archived` or `retired`. */
  readonly status: string;
  /** The later of the row's creation and its `generated.at` stamp, in ms. */
  readonly writtenAt: number;
  /** `generated.by`: who wrote the note. */
  readonly by?: string;
  /** The session the note came from. */
  readonly session?: string;
  readonly text: string;
}

export interface ScanOptions {
  /** Keep this row; called on every parsed note. */
  readonly accept: (metadata: MemoryNoteMetadata, status: string) => boolean;
  /** Keep archived, retired and flagged rows the accept function takes too. Default false. */
  readonly inactive?: boolean;
  /** Skip the text read (the text is then empty). */
  readonly metadataOnly?: boolean;
  readonly signal?: AbortSignal;
}

export async function scanScopeNotes(
  store: VectorStore,
  memory: Memory,
  scope: SleepScope,
  options: ScanOptions,
): Promise<readonly ScannedNote[]> {
  const scan = store.scanMetadata;
  if (scan === undefined) return [];
  const { signal } = options;
  const rows: Omit<ScannedNote, "text">[] = [];
  let cursor: string | undefined;
  do {
    signal?.throwIfAborted();
    const page = await scan({
      scope: { tenantId: scope.tenantId, resourceId: scope.resourceId },
      limit: SCAN_PAGE,
      ...(cursor === undefined ? {} : { cursor }),
      ...(signal === undefined ? {} : { signal }),
    });
    for (const row of page.rows) {
      const metadata = parseMemoryNoteMetadata(row.metadata);
      if (metadata === undefined) continue;
      const status = normalizeNoteStatus(row.metadata?.status as string | undefined, "verified");
      if (options.inactive !== true) {
        if ((metadata.flags?.length ?? 0) > 0 || metadata.validTo !== undefined) continue;
        if (status !== "candidate" && status !== "verified") continue;
      }
      if (!options.accept(metadata, status)) continue;
      const generated = row.metadata?.generated as { by?: unknown; at?: unknown; session?: unknown } | undefined;
      const stamped = typeof generated?.at === "string" ? Date.parse(generated.at) : Number.NaN;
      const created = Date.parse(row.createdAt);
      const session = metadata.session ?? (typeof generated?.session === "string" ? generated.session : undefined);
      rows.push({
        id: row.id,
        metadata,
        status,
        writtenAt: Math.max(Number.isFinite(created) ? created : 0, Number.isFinite(stamped) ? stamped : 0),
        ...(typeof generated?.by === "string" ? { by: generated.by } : {}),
        ...(session === undefined ? {} : { session }),
      });
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  if (options.metadataOnly === true) return rows.map((row) => ({ ...row, text: "" }));
  const text = new Map<string, string>();
  for (let index = 0; index < rows.length; index += GET_BATCH) {
    const ids = rows.slice(index, index + GET_BATCH).map((row) => row.id);
    for (const record of await memory.get(ids, signal === undefined ? {} : { signal })) text.set(record.id, record.text);
  }
  return rows.flatMap((row) => {
    const body = text.get(row.id);
    return body === undefined ? [] : [{ ...row, text: body }];
  });
}
