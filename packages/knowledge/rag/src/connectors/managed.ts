/**
 * Turns a {@link ConnectorSource} into the `KnowledgeConnector` that `syncKnowledge` drives: marks every document with
 * its connector, and deletes the stored documents a complete listing no longer names.
 */
import { createHash } from "node:crypto";
import { RagSyncCursorError, RagValidationError } from "../errors.js";
import type { KnowledgeChange, KnowledgeConnector } from "../sync.js";
import { type ConnectorPage, type ConnectorSource, parseCursorJson, RAG_CONNECTOR_KEY } from "./contract.js";

export interface ManagedConnectorOptions {
  readonly id: string;
  /** Digest of the config that decides what is indexed and who may read it. A cursor saved under another one is refused. */
  readonly configDigest: string;
  readonly source: ConnectorSource;
  /** Source ids of the stored documents this connector owns, or `undefined` when the store cannot list them. */
  readonly stored: (signal?: AbortSignal) => AsyncIterable<string> | undefined;
}

/** `listing`: the last page belonged to an unfinished listing, so the names read so far are needed to finish it. */
interface ManagedCursor {
  readonly v: 1;
  readonly listing?: true;
  readonly config: string;
  readonly inner: string;
}

export interface ManagedConnector extends KnowledgeConnector {
  /** One sync starts. */
  begin(): void;
}

interface ReturnedPage {
  readonly at: string;
  readonly names: readonly Pick<KnowledgeChange, "kind" | "sourceId">[];
}

/** Pages in a row without a row before a sync gives up: a server can hand out new cursors for ever. */
const MAX_EMPTY_PAGES = 100;

export function createManagedConnector(options: ManagedConnectorOptions): ManagedConnector {
  const { id, source, stored, configDigest } = options;
  /** Source ids named by the listing in progress, up to the saved cursor `at`. Kept in memory only; see `resume`. */
  let named: { readonly ids: Set<string>; readonly at?: string } = { ids: new Set() };
  /** The page returned last. Its names count once its cursor comes back, which means that it was applied and saved. */
  let returned: ReturnedPage | undefined;
  const progress = createProgressCheck();
  let checkedStore = false;

  /** The cursor to continue from. Throws `RagSyncCursorError`, which restarts the sync with a full listing, when it cannot be trusted. */
  const resume = async (raw: string | undefined, signal: AbortSignal | undefined): Promise<ManagedCursor | undefined> => {
    const cursor = raw === undefined ? undefined : parseCursor(raw);
    if (returned !== undefined && raw === returned.at) named = { ids: addNames(named.ids, returned.names), at: raw };
    returned = undefined;
    if (cursor && cursor.config !== configDigest) throw new RagSyncCursorError("the connector's config changed; it is listed again");
    // Another process may have moved the cursor: the names would not match the listing.
    if (cursor?.listing && raw !== named.at) throw new RagSyncCursorError("a listing was interrupted; it starts over");
    if (cursor && !checkedStore) {
      // A saved cursor over an emptied store would report "nothing changed" for ever.
      checkedStore = true;
      if (await isEmpty(stored(signal))) throw new RagSyncCursorError("the store holds no document of this connector; it is listed again");
    }
    checkedStore = true;
    return cursor;
  };

  const missing = async (page: ConnectorPage, signal: AbortSignal | undefined): Promise<KnowledgeChange[]> => {
    const settled = new Set(page.changes.map((change) => change.sourceId));
    const gone = new Set<string>();
    for await (const sourceId of stored(signal) ?? []) {
      if (!named.ids.has(sourceId) && !settled.has(sourceId)) gone.add(sourceId);
    }
    return [...gone].map((sourceId) => ({ kind: "delete", sourceId }));
  };

  return {
    begin() {
      source.begin?.();
      progress.reset();
    },
    async listChanges(input) {
      if (input.cursor === undefined) progress.reset();
      const cursor = await resume(input.cursor, input.signal);
      if (!cursor?.listing) named = { ids: new Set() };
      const page = await source.listChanges({
        ...input,
        cursor: cursor?.inner,
      });
      if (!page.done) progress.check(cursor?.inner, page);
      const { listing } = page;
      const changes = page.changes.map((change) => owned(change, id));
      if (listing === "complete") changes.push(...(await missing(page, input.signal)));
      const next: ManagedCursor = {
        v: 1,
        ...(listing === "partial" ? { listing: true } : {}),
        config: configDigest,
        inner: page.resumeCursor,
      };
      const resumeCursor = JSON.stringify(next);
      if (listing === "partial") returned = { at: resumeCursor, names: page.changes.map(({ kind, sourceId }) => ({ kind, sourceId })) };
      return { changes, resumeCursor, done: page.done };
    },
  };
}

/** Tells a sync that gets somewhere from one a server keeps busy: with cursors in a circle, or with empty pages. */
function createProgressCheck() {
  const seen = new Set<string>();
  let empty = 0;
  const key = (cursor: string) => createHash("sha256").update(cursor).digest("base64");
  return {
    reset(): void {
      seen.clear();
      empty = 0;
    },
    check(read: string | undefined, { resumeCursor, rows, changes }: ConnectorPage): void {
      if (read !== undefined) seen.add(key(read));
      const next = key(resumeCursor);
      if (seen.has(next)) throw new RagValidationError("the connector returned a cursor it had already returned without being done");
      seen.add(next);
      empty = (rows ?? changes.length) === 0 ? empty + 1 : 0;
      if (empty >= MAX_EMPTY_PAGES) throw new RagValidationError(`the connector returned ${MAX_EMPTY_PAGES} empty pages in a row`);
    },
  };
}

/** Whether `raw`, a cursor {@link createManagedConnector} returned, was saved under this config. */
export function cursorMatchesConfig(raw: string, configDigest: string): boolean {
  try {
    return parseCursor(raw).config === configDigest;
  } catch (error) {
    if (error instanceof RagSyncCursorError) return false;
    throw error;
  }
}

function addNames(named: Set<string>, changes: ReturnedPage["names"]): Set<string> {
  for (const change of changes) {
    if (change.kind === "delete") named.delete(change.sourceId);
    else named.add(change.sourceId);
  }
  return named;
}

function owned(change: KnowledgeChange, id: string): KnowledgeChange {
  return change.kind === "upsert" ? { ...change, metadata: { ...change.metadata, [RAG_CONNECTOR_KEY]: id } } : change;
}

/** False when the store cannot say. */
async function isEmpty(ids: AsyncIterable<string> | undefined): Promise<boolean> {
  if (!ids) return false;
  for await (const _ of ids) return false;
  return true;
}

function parseCursor(raw: string): ManagedCursor {
  const cursor = parseCursorJson(raw);
  if (typeof cursor.inner !== "string" || !cursor.inner || typeof cursor.config !== "string") throw new RagSyncCursorError();
  return { v: 1, ...(cursor.listing === true ? { listing: true } : {}), config: cursor.config, inner: cursor.inner };
}
