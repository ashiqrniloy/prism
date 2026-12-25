/**
 * Indexes the current pages of Confluence Cloud spaces through the REST v2 API.
 *
 * A page is granted to the configured principals and groups only when neither it nor any ancestor is view-restricted:
 * the token's account may see pages the configured group may not. A sync reads the pages modified since the last one;
 * every `fullListEvery` syncs it lists every page instead, which finds deleted pages and changed restrictions.
 */
import { createHash } from "node:crypto";
import type { SourceAccessGrant } from "@arnilo/prism-memory-system/core";
import { RagError, RagLimitError, RagSyncCursorError, RagValidationError } from "../errors.js";
import { runBounded } from "../index-sources.js";
import type { KnowledgeChange } from "../sync.js";
import { assertNotAborted } from "../util.js";
import type { RagConnectorGrants } from "./config.js";
import { storageToText } from "./confluence-text.js";
import {
  type ConnectorPage,
  type ConnectorSource,
  connectorSourceId,
  metadataLabel,
  parseCursorJson,
  type StoredHash,
} from "./contract.js";
import {
  type ConnectorTransportOptions,
  connectorMaxBytes,
  connectorRoot,
  connectorTransport,
  readJsonObject,
  throttleError,
} from "./http.js";

export interface ConfluenceConnectorOptions extends ConnectorTransportOptions {
  /** Prefix of every source id, for example `confluence:eng/`. */
  readonly prefix: string;
  readonly baseUrl: string;
  readonly token: (signal?: AbortSignal) => Promise<string>;
  readonly email?: string;
  readonly spaceKeys: readonly string[];
  readonly grants: RagConnectorGrants;
  readonly fullListEvery?: number;
  readonly storedHash: StoredHash;
  /** Bytes one response may hold. Default 1 MiB. A larger page is withheld. */
  readonly maxResponseBytes?: number;
}

/** Syncs between two listings of every page unless the host sets `fullListEvery`. */
export const DEFAULT_CONFLUENCE_FULL_LIST_EVERY = 24;
/** The most items one v2 listing returns. */
const MAX_API_PAGE = 250;
/** The most spaces one request may name, in `keys` or in `space-id`. More spaces are walked in batches. */
const MAX_REQUEST_SPACES = 100;
/** Pages checked and read at once. */
const PAGE_CONCURRENCY = 4;
/** Requests that read one page's ancestors, 250 each; a page nested deeper is withheld. */
const MAX_ANCESTOR_REQUESTS = 8;
/** Changes when the text extracted from the same page version would change, so stored pages are read again. */
const HASH_VERSION = "confluence-1";
/** Collections that report a restriction state, by ancestor type. An ancestor of any other type cannot be checked. */
const RESTRICTABLE: Readonly<Record<string, string>> = {
  page: "pages",
  folder: "folders",
  whiteboard: "whiteboards",
  database: "databases",
};

/**
 * `list`: walking every page by id. `changes`: walking pages newest first down to `since`. Both walk one batch of
 * spaces after the other: `batch` is the current one, and `since` holds a timestamp per batch, because a page of an
 * earlier batch may change while a later one is read. `next` is the API's cursor inside a batch; `newest` the first
 * timestamp seen in it; `syncs` counts finished `changes` walks since a listing.
 */
interface ConfluenceCursor {
  readonly phase: "list" | "changes";
  readonly batch: number;
  readonly since: readonly string[];
  readonly next?: string;
  readonly newest?: string;
  readonly syncs: number;
}

interface PageRow {
  readonly id: string;
  readonly title: string;
  readonly version: number;
  readonly modifiedAt: string;
  /** `<type>:<id>` of the parent; unset for a top-level page. */
  readonly parent?: string;
}

interface Listing {
  readonly rows: readonly PageRow[];
  readonly next?: string;
}

class ConfluenceHttpError extends RagError {
  constructor(readonly status: number) {
    super(`Confluence request failed (${status})`);
    this.name = "ConfluenceHttpError";
  }
}

export function createConfluenceConnector(options: ConfluenceConnectorOptions): ConnectorSource {
  const fullListEvery = options.fullListEvery ?? DEFAULT_CONFLUENCE_FULL_LIST_EVERY;
  const api = createApi(options);
  let reader = createPageReader(api, options);
  let spaces: readonly string[] | undefined;
  /** The newest timestamp of the batches read so far while a listing starts, so a retry goes on after them. */
  let starts: string[] = [];

  const batches = async (signal?: AbortSignal): Promise<readonly string[]> =>
    (spaces ??= await api.spaceBatches(options.spaceKeys, signal));

  const list = async (cursor: ConfluenceCursor, limit: number, signal?: AbortSignal): Promise<ConnectorPage> => {
    const all = await batches(signal);
    const { rows, next } = await api.pages({ spaceIds: batchAt(all, cursor), sort: "id", limit, cursor: cursor.next }, signal);
    const changes = await reader.changes(rows, signal);
    const rest = laterPage(cursor, next, all.length);
    if (rest) return { changes, resumeCursor: encodeCursor(rest), done: false, listing: "partial", rows: rowsOf(rows, next) };
    // A space that became unreadable meanwhile must fail the sync, not look like a space without pages.
    await api.spaceBatches(options.spaceKeys, signal);
    // Pages edited while the listing ran are read next, from the timestamps taken before it began.
    const resumeCursor = encodeCursor({ phase: "changes", batch: 0, since: cursor.since, syncs: 0 });
    return { changes, resumeCursor, done: false, listing: "complete", rows: rowsOf(rows, next) };
  };

  const modified = async (cursor: ConfluenceCursor, limit: number, signal?: AbortSignal): Promise<ConnectorPage> => {
    const all = await batches(signal);
    const spaceIds = batchAt(all, cursor);
    const from = cursor.since[cursor.batch] ?? "";
    const { rows, next } = await api.pages({ spaceIds, sort: "-modified-date", limit, cursor: cursor.next }, signal);
    // The boundary itself is read again: two pages may share its timestamp.
    const fresh = rows.filter((row) => Date.parse(row.modifiedAt) >= Date.parse(from));
    const changes = await reader.changes(fresh, signal);
    const newest = cursor.newest ?? rows[0]?.modifiedAt ?? from;
    if (next !== undefined && fresh.length === rows.length) {
      return { changes, resumeCursor: encodeCursor({ ...cursor, next, newest }), done: false, rows: rows.length };
    }
    const reached = Date.parse(newest) > Date.parse(from) ? newest : from;
    const since = cursor.since.map((at, batch) => (batch === cursor.batch ? reached : at));
    const { newest: _seen, ...walked } = { ...cursor, since };
    const rest = laterPage(walked, undefined, all.length);
    const resumeCursor = encodeCursor(rest ?? { phase: "changes", batch: 0, since, syncs: cursor.syncs + 1 });
    return { changes, resumeCursor, done: rest === undefined, rows: rowsOf(rows, undefined) };
  };

  const startListing = async (signal?: AbortSignal): Promise<ConfluenceCursor> => {
    const all = await batches(signal);
    for (const spaceIds of all.slice(starts.length)) {
      const { rows } = await api.pages({ spaceIds, sort: "-modified-date", limit: 1 }, signal);
      starts.push(rows[0]?.modifiedAt ?? new Date(0).toISOString());
    }
    return { phase: "list", batch: 0, since: starts, syncs: 0 };
  };

  return {
    begin() {
      reader = createPageReader(api, options);
      spaces = undefined;
      starts = [];
    },
    async listChanges({ cursor: raw, limit: asked, signal }) {
      assertNotAborted(signal);
      const limit = Math.min(asked, MAX_API_PAGE);
      const saved = raw === undefined ? undefined : parseCursor(raw);
      const relist = saved?.phase === "changes" && saved.next === undefined && saved.batch === 0 && saved.syncs >= fullListEvery;
      const cursor = saved === undefined || relist ? await startListing(signal) : saved;
      return cursor.phase === "list" ? list(cursor, limit, signal) : modified(cursor, limit, signal);
    },
  };
}

function batchAt(batches: readonly string[], { batch, since }: ConfluenceCursor): string {
  const spaceIds = batches[batch];
  if (spaceIds === undefined || since.length !== batches.length) throw new RagSyncCursorError();
  return spaceIds;
}

/** Where the walk goes on: the batch's next page, else the next batch, else `undefined`. */
function laterPage({ next: _read, ...cursor }: ConfluenceCursor, next: string | undefined, batches: number): ConfluenceCursor | undefined {
  if (next !== undefined) return { ...cursor, next };
  return cursor.batch + 1 < batches ? { ...cursor, batch: cursor.batch + 1 } : undefined;
}

/** Rows of a page for the check on empty pages. The end of a batch is progress even when its spaces hold no page. */
function rowsOf(rows: readonly PageRow[], next: string | undefined): number {
  return next === undefined ? Math.max(rows.length, 1) : rows.length;
}

interface PageQuery {
  readonly spaceIds: string;
  readonly sort: "id" | "-modified-date";
  readonly limit: number;
  readonly cursor?: string;
}

interface ConfluenceApi {
  get(path: string, query?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  /** The spaces' ids in batches one listing can name, each comma-separated. Fails when any key does not resolve. */
  spaceBatches(keys: readonly string[], signal?: AbortSignal): Promise<readonly string[]>;
  pages(query: PageQuery, signal?: AbortSignal): Promise<Listing>;
}

function createApi(options: ConfluenceConnectorOptions): ConfluenceApi {
  const root = `${connectorRoot("Confluence", options.baseUrl, options.allowLoopback).replace(/\/wiki$/, "")}/wiki/api/v2`;
  const transport = connectorTransport("Confluence", options);
  const maxBytes = connectorMaxBytes(options.maxResponseBytes);

  const get: ConfluenceApi["get"] = async (path, query = {}, signal) => {
    assertNotAborted(signal);
    const url = new URL(`${root}${path}`);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const token = await options.token(signal);
    const authorization =
      options.email === undefined ? `Bearer ${token}` : `Basic ${Buffer.from(`${options.email}:${token}`).toString("base64")}`;
    const response = await transport(url, { headers: { authorization, accept: "application/json" }, ...(signal ? { signal } : {}) });
    if (response.ok) return readJsonObject(response, maxBytes, "Confluence");
    await response.body?.cancel();
    throw response.status === 429 ? throttleError(response) : new ConfluenceHttpError(response.status);
  };

  return {
    get,
    async spaceBatches(keys, signal) {
      const found = new Map<string, unknown>();
      for (const some of inBatches([...new Set(keys)])) {
        const body = await get("/spaces", { keys: some.join(","), limit: String(MAX_API_PAGE) }, signal);
        for (const space of results(body)) found.set(String(space.key).toLowerCase(), space.id);
      }
      const ids = keys.map((key) => {
        const id = found.get(key.toLowerCase());
        if (!isId(id)) throw new RagValidationError(`Confluence space ${JSON.stringify(key)} was not found, or the token cannot read it`);
        return id;
      });
      return inBatches([...new Set(ids)]).map((batch) => batch.join(","));
    },
    async pages({ spaceIds, sort, limit, cursor }, signal) {
      const query = { "space-id": spaceIds, status: "current", sort, limit: String(limit), ...(cursor ? { cursor } : {}) };
      const body = await get("/pages", query, signal).catch((error: unknown) => {
        // The API refuses a cursor it no longer knows; without one, 400 is a request that will never work.
        if (cursor && error instanceof ConfluenceHttpError && error.status === 400)
          throw new RagSyncCursorError("Confluence refused the cursor");
        throw error;
      });
      const next = nextCursor(body);
      return { rows: results(body).map(pageRow), ...(next === undefined ? {} : { next }) };
    },
  };
}

function inBatches(values: readonly string[]): string[][] {
  const batches: string[][] = [];
  for (let at = 0; at < values.length; at += MAX_REQUEST_SPACES) batches.push(values.slice(at, at + MAX_REQUEST_SPACES));
  return batches;
}

function results(body: Record<string, unknown>): readonly Record<string, unknown>[] {
  if (!Array.isArray(body.results)) throw new RagValidationError("Confluence listing has no results");
  return body.results.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null);
}

/** Only the cursor of the server's next link is used: following the link itself could send the token to another host. */
function nextCursor(body: Record<string, unknown>): string | undefined {
  const next = (body._links as { readonly next?: unknown } | undefined)?.next;
  if (next === undefined || next === null) return undefined;
  const base = "https://next.invalid";
  const cursor = typeof next === "string" && URL.canParse(next, base) ? new URL(next, base).searchParams.get("cursor") : null;
  // Treating a broken link as the last page would delete every page behind it.
  if (!cursor) throw new RagValidationError("Confluence next link has no cursor");
  return cursor;
}

function isId(value: unknown): value is string {
  return typeof value === "string" && /^\d{1,20}$/.test(value);
}

function pageRow(row: Record<string, unknown>): PageRow {
  const version = row.version as { readonly number?: unknown; readonly createdAt?: unknown } | undefined;
  const modifiedAt = version?.createdAt;
  if (!isId(row.id) || typeof version?.number !== "number" || typeof modifiedAt !== "string" || Number.isNaN(Date.parse(modifiedAt))) {
    throw new RagValidationError("Confluence returned a page without an id or version");
  }
  return {
    id: row.id,
    title: typeof row.title === "string" ? row.title : "",
    version: version.number,
    modifiedAt,
    ...(typeof row.parentId === "string" && row.parentId ? { parent: `${String(row.parentType ?? "page")}:${row.parentId}` } : {}),
  };
}

interface PageReader {
  changes(rows: readonly PageRow[], signal?: AbortSignal): Promise<KnowledgeChange[]>;
}

/** Lives for one sync: a throttled page is retried without repeating the requests that already answered. */
function createPageReader(api: ConfluenceApi, options: ConfluenceConnectorOptions): PageReader {
  const prepared = new Map<string, KnowledgeChange>();
  /** Whether everything above a page is open, by its parent. */
  const openParents = new Map<string, Promise<boolean>>();
  const states = new Map<string, Promise<boolean>>();
  const site = connectorRoot("Confluence", options.baseUrl, options.allowLoopback).replace(/\/wiki$/, "");

  const remember = <T>(memo: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> => {
    const known = memo.get(key);
    if (known) return known;
    const started = run();
    memo.set(key, started);
    // A throttled request is asked again.
    return started.catch((error: unknown) => {
      memo.delete(key);
      throw error;
    });
  };

  const isOpen = (type: string, id: string, signal?: AbortSignal): Promise<boolean> =>
    remember(states, `${type}:${id}`, async () => {
      const collection = Object.hasOwn(RESTRICTABLE, type) ? RESTRICTABLE[type] : undefined;
      if (collection === undefined || !isId(id)) return false;
      const { state } = await api.get(`/${collection}/${id}/restriction-state`, {}, signal);
      return state === "OPEN" || state === "EDIT_RESTRICTED";
    });

  const allOpen = async (items: readonly Record<string, unknown>[], signal?: AbortSignal): Promise<boolean> => {
    for (const { type, id } of items) if (!(await isOpen(String(type), String(id), signal))) return false;
    return true;
  };

  const ancestorsOpen = async (row: PageRow, signal?: AbortSignal): Promise<boolean> => {
    let from = row.id;
    for (let request = 0; request < MAX_ANCESTOR_REQUESTS; request += 1) {
      const rows = results(await api.get(`/pages/${from}/ancestors`, { limit: String(MAX_API_PAGE) }, signal));
      // An answer that leaves the parent out cannot prove that the page is open.
      if (from === row.id && !namesParent(rows, row)) return false;
      if (!(await allOpen(rows, signal))) return false;
      if (rows.length < MAX_API_PAGE) return true;
      // Top to bottom: the first one is the highest, and only a page's own ancestors can be asked for.
      const [top] = rows;
      if (top?.type !== "page" || !isId(top.id)) return false;
      from = top.id;
    }
    return false;
  };

  const readable = async (row: PageRow, signal?: AbortSignal): Promise<boolean> => {
    if (!(await isOpen("page", row.id, signal))) return false;
    return row.parent === undefined || remember(openParents, row.parent, () => ancestorsOpen(row, signal));
  };

  const grantsFor = (sourceId: string): SourceAccessGrant => ({
    sourceId,
    principalIds: options.grants.principalIds ?? [],
    groupIds: options.grants.groupIds ?? [],
    accessVersion: 1,
  });

  /** The change that indexes a page, or `undefined` when it must not be readable or has no text. */
  const granted = async (row: PageRow, sourceId: string, signal?: AbortSignal): Promise<KnowledgeChange | undefined> => {
    if (!(await readable(row, signal))) return undefined;
    const contentHash = createHash("sha256").update([HASH_VERSION, site, row.id, row.version].join("\0")).digest("hex");
    const grants = grantsFor(sourceId);
    // The stored text is this version's already; writing the grants again lifts an earlier restriction.
    if ((await options.storedHash(sourceId, signal)) === contentHash) return { kind: "acl", sourceId, grants };
    const storage = storageOf(await api.get(`/pages/${row.id}`, { "body-format": "storage" }, signal));
    if (storage === undefined) return undefined;
    const body = await storageToText(storage, sourceId, signal);
    const text = row.title ? `${row.title}\n\n${body}` : body;
    return { kind: "upsert", sourceId, text, contentHash, grants, metadata: { title: metadataLabel(row.title), pageId: row.id } };
  };

  const change = async (row: PageRow, signal?: AbortSignal): Promise<KnowledgeChange> => {
    const sourceId = connectorSourceId(options.prefix, row.id);
    const found = await granted(row, sourceId, signal).catch((error: unknown) => {
      // Over a size limit, or not readable by this account. The next full listing finds a page deleted since it was listed.
      if (error instanceof RagLimitError || isDenied(error)) return undefined;
      throw error;
    });
    return found ?? { kind: "withhold", sourceId, freshness: "unavailable" };
  };

  return {
    async changes(rows, signal) {
      await runBounded(rows, PAGE_CONCURRENCY, async (row) => {
        const key = `${row.id}:${row.version}`;
        if (!prepared.has(key)) prepared.set(key, await change(row, signal));
      });
      const out = rows.flatMap((row) => prepared.get(`${row.id}:${row.version}`) ?? []);
      prepared.clear();
      return out;
    },
  };
}

function namesParent(ancestors: readonly Record<string, unknown>[], row: PageRow): boolean {
  return ancestors.some(({ type, id }) => `${type}:${id}` === row.parent);
}

function isDenied(error: unknown): boolean {
  return error instanceof ConfluenceHttpError && (error.status === 403 || error.status === 404);
}

function storageOf(body: Record<string, unknown>): string | undefined {
  const value = (body.body as { readonly storage?: { readonly value?: unknown } } | undefined)?.storage?.value;
  return typeof value === "string" ? value : undefined;
}

function encodeCursor(cursor: ConfluenceCursor): string {
  return JSON.stringify({ v: 1, ...cursor });
}

function parseCursor(raw: string): ConfluenceCursor {
  const { phase, batch, since, next, newest, syncs } = parseCursorJson(raw);
  const optional = (value: unknown): value is string | undefined => value === undefined || (typeof value === "string" && value !== "");
  if (
    (phase !== "list" && phase !== "changes") ||
    !Number.isSafeInteger(batch) ||
    !Array.isArray(since) ||
    !since.every(isTimestamp) ||
    !optional(next) ||
    !optional(newest) ||
    typeof syncs !== "number"
  ) {
    throw new RagSyncCursorError();
  }
  return { phase, batch: batch as number, since, syncs, ...(next ? { next } : {}), ...(newest ? { newest } : {}) };
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}
