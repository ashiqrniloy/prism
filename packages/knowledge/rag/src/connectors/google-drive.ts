import { createHash } from "node:crypto";
import { type SsrfPolicy, trimTrailingSlashes } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import type { SourceAccessGrant } from "@arnilo/prism-memory-system/core";
import { RagLimitError, RagSyncCursorError, RagValidationError } from "../errors.js";
import { htmlParser, pdfParser, textParser } from "../parsers.js";
import type { KnowledgeChange, KnowledgeChangePage, KnowledgeConnector } from "../sync.js";
import { assertNotAborted, readCapped } from "../util.js";
import type { ConnectorPage, ConnectorSource } from "./contract.js";
import { connectorMaxBytes, connectorRoot, connectorTransport, readBody, readJsonObject, throttleError } from "./http.js";

/** Bytes of a 403 body read to tell a rate limit from a denied file. */
const MAX_ERROR_BODY_BYTES = 65_536;

const DEFAULT_BASE = "https://www.googleapis.com/drive/v3";
const GOOGLE_DOC = "application/vnd.google-apps.document";
const FOLDER = "application/vnd.google-apps.folder";
const PERMISSION_FIELDS = "permissions(id,type,emailAddress,domain,role)";
const FILE_FIELDS = `id,name,mimeType,md5Checksum,trashed,size,driveId,parents,${PERMISSION_FIELDS}`;
/** Permissions one request returns for a shared-drive file. */
const PERMISSION_PAGE = 100;
/** Requests that read one shared-drive file's permissions; a file with more is withheld. */
const MAX_PERMISSION_REQUESTS = 16;

export interface DrivePermission {
  readonly id?: string;
  readonly type?: string;
  readonly emailAddress?: string;
  /** The Google Workspace domain a `type: "domain"` permission opens the file to. */
  readonly domain?: string;
  readonly role?: string;
}

export interface DriveAccessMapping {
  readonly principalId?: string;
  readonly groupId?: string;
}

export interface GoogleDriveConnectorOptions {
  readonly tokenProvider: (input?: { readonly signal?: AbortSignal }) => Promise<string> | string;
  /**
   * Host maps a Drive permission to a principal/group. An unmapped `anyone` or `domain` permission withholds the file;
   * an unmapped `user` or `group` is ignored and the mapped permissions still apply. No mapped permission withholds it.
   */
  readonly resolveAccess: (permission: DrivePermission) => DriveAccessMapping | undefined;
  /**
   * The shared drive to index. A shared drive's file is withheld without it: only the drive's own change log reports who
   * joined or left the drive.
   */
  readonly driveId?: string;
  /**
   * Index only the direct children of this folder; files in its subfolders are not listed. A changed file that is not
   * in the folder is deleted, so a file moved out of it leaves the index.
   */
  readonly folderId?: string;
  /**
   * Every how many finished change walks all files are listed again, which reads their permissions again. Default 24 with
   * `driveId`; without it, never. A member change of the shared drive starts a listing at once.
   */
  readonly fullListEvery?: number;
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly ssrf?: SsrfPolicy;
  readonly allowLoopback?: boolean;
  /** Bytes one response may hold. Default 1 MiB. A larger file is withheld; a larger listing page fails the sync. */
  readonly maxResponseBytes?: number;
  /** Milliseconds one request may take, its body included; past it the sync fails. Default 30,000. */
  readonly requestTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

type DriveDeps = GoogleDriveConnectorOptions & {
  readonly base: URL;
  readonly transport: typeof fetch;
  readonly maxBytes: number;
};

/** Change walks of a shared drive between two listings unless the host sets `fullListEvery`. */
const DEFAULT_DRIVE_FULL_LIST_EVERY = 24;

interface DriveCursor {
  readonly v: 1;
  readonly phase: "list" | "changes";
  readonly pageToken?: string;
  readonly startPageToken: string;
  /** Finished change walks since the last listing. */
  readonly syncs?: number;
  /** The shared drive's members or settings changed, so every file's permissions must be read again. */
  readonly relist?: true;
  /** The change walk that follows a listing. It ends the sync, so a drive that never rests cannot be listed for ever. */
  readonly listed?: true;
}

export function createGoogleDriveConnector(options: GoogleDriveConnectorOptions): KnowledgeConnector {
  return createDriveSource(options);
}

/** The Drive connector with its listings marked, so that a stored file a listing no longer names is deleted. */
export function createDriveSource(options: GoogleDriveConnectorOptions): ConnectorSource {
  if (options.driveId !== undefined) requireId(options.driveId, "driveId");
  if (options.folderId !== undefined) requireId(options.folderId, "folderId");
  if (options.fullListEvery !== undefined && (!Number.isSafeInteger(options.fullListEvery) || options.fullListEvery < 1)) {
    throw new RagLimitError("fullListEvery must be an integer >= 1");
  }
  const base = new URL(connectorRoot("Drive", options.baseUrl ?? DEFAULT_BASE, options.allowLoopback));
  const maxBytes = connectorMaxBytes(options.maxResponseBytes);
  const deps: DriveDeps = { ...options, base, transport: connectorTransport("Drive", options), maxBytes };

  return {
    async listChanges(input) {
      const signal = input.signal ?? options.signal;
      assertNotAborted(signal);
      const cursor = parseCursor(input.cursor);
      if (!cursor) {
        const startPageToken = await startToken(base, options, deps.transport, signal, maxBytes);
        return listed(await listFiles(deps, { v: 1, phase: "list", startPageToken }, input.limit, signal));
      }
      if (cursor.phase === "list") return listed(await listFiles(deps, cursor, input.limit, signal));
      const page = await listDriveChanges(deps, cursor, input.limit, signal);
      return cursor.listed ? listed(page) : page;
    },
  };
}

/** A page of a listing, which ends with the walk over the changes made while the files were read. */
function listed(page: KnowledgeChangePage): ConnectorPage {
  return { ...page, listing: page.done ? "complete" : "partial" };
}

async function listFiles(deps: DriveDeps, cursor: DriveCursor, limit: number, signal?: AbortSignal): Promise<KnowledgeChangePage> {
  const url = new URL(`${trimTrailingSlashes(deps.base.toString())}/files`);
  url.searchParams.set("pageSize", String(limit));
  url.searchParams.set("fields", `nextPageToken,files(${FILE_FIELDS})`);
  url.searchParams.set("supportsAllDrives", "true");
  url.searchParams.set("includeItemsFromAllDrives", "true");
  url.searchParams.set("q", filesQuery(deps.folderId));
  if (deps.driveId) {
    url.searchParams.set("corpora", "drive");
    url.searchParams.set("driveId", deps.driveId);
  }
  if (cursor.pageToken) url.searchParams.set("pageToken", cursor.pageToken);
  const body = await cursorJson(url, deps, signal, deps.maxBytes);
  const files = Array.isArray(body.files) ? body.files : [];
  const changes: KnowledgeChange[] = [];
  for (const file of files) {
    const mapped = await mapFile(file, deps, signal);
    if (mapped) changes.push(mapped);
  }
  const next = typeof body.nextPageToken === "string" ? body.nextPageToken : undefined;
  if (next) {
    return {
      changes,
      resumeCursor: encodeCursor({ v: 1, phase: "list", pageToken: next, startPageToken: cursor.startPageToken }),
      done: false,
      rows: files.length,
    };
  }
  return {
    changes,
    resumeCursor: encodeCursor({
      v: 1,
      phase: "changes",
      pageToken: cursor.startPageToken,
      startPageToken: cursor.startPageToken,
      listed: true,
    }),
    done: false,
  };
}

async function listDriveChanges(deps: DriveDeps, cursor: DriveCursor, limit: number, signal?: AbortSignal): Promise<KnowledgeChangePage> {
  const url = new URL(`${trimTrailingSlashes(deps.base.toString())}/changes`);
  url.searchParams.set("pageToken", cursor.pageToken ?? cursor.startPageToken);
  url.searchParams.set("pageSize", String(limit));
  url.searchParams.set("fields", `nextPageToken,newStartPageToken,changes(changeType,driveId,fileId,removed,file(${FILE_FIELDS}))`);
  url.searchParams.set("supportsAllDrives", "true");
  url.searchParams.set("includeItemsFromAllDrives", "true");
  if (deps.driveId) url.searchParams.set("driveId", deps.driveId);
  const body = await cursorJson(url, deps, signal, deps.maxBytes);
  const raw = Array.isArray(body.changes) ? body.changes : [];
  const changes: KnowledgeChange[] = [];
  for (const entry of raw) {
    const mapped = await mapChange(entry, deps, signal);
    if (mapped) changes.push(mapped);
  }
  const next = typeof body.nextPageToken === "string" ? body.nextPageToken : undefined;
  const start = typeof body.newStartPageToken === "string" ? body.newStartPageToken : undefined;
  const relist = cursor.relist === true || (deps.driveId !== undefined && raw.some(isDriveEntry));
  if (next) {
    const resumeCursor = encodeCursor({ ...cursor, pageToken: next, ...(relist ? { relist } : {}) });
    return { changes, resumeCursor, done: false, rows: raw.length };
  }
  if (!start) throw new RagSyncCursorError("Drive changes page missing newStartPageToken");
  const syncs = cursor.listed ? 0 : (cursor.syncs ?? 0) + 1;
  const every = deps.fullListEvery ?? (deps.driveId === undefined ? Number.POSITIVE_INFINITY : DEFAULT_DRIVE_FULL_LIST_EVERY);
  if (!cursor.listed && (relist || syncs >= every)) {
    return { changes, resumeCursor: encodeCursor({ v: 1, phase: "list", startPageToken: start }), done: false, rows: raw.length };
  }
  const later: DriveCursor = { v: 1, phase: "changes", pageToken: start, startPageToken: start, syncs, ...(relist ? { relist } : {}) };
  return { changes, resumeCursor: encodeCursor(later), done: true };
}

/** An entry about the shared drive itself, such as a member who joined or left; it names no file. */
function isDriveEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const { changeType, driveId, fileId } = entry as { readonly changeType?: unknown; readonly driveId?: unknown; readonly fileId?: unknown };
  return changeType === "drive" || (typeof driveId === "string" && typeof fileId !== "string");
}

async function mapChange(entry: unknown, deps: DriveDeps, signal?: AbortSignal): Promise<KnowledgeChange | undefined> {
  if (!entry || typeof entry !== "object") return undefined;
  const row = entry as Record<string, unknown>;
  const fileId = typeof row.fileId === "string" ? row.fileId : undefined;
  if (!fileId) return undefined;
  // `q` limits the listing to the folder; the changes feed covers the whole drive.
  if (row.removed === true || !inFolder(row.file, deps.folderId) || becameUnreadable(row.file)) {
    return { kind: "delete", sourceId: sourceIdFor(fileId) };
  }
  return mapFile(row.file, deps, signal);
}

async function mapFile(file: unknown, deps: DriveDeps, signal?: AbortSignal): Promise<KnowledgeChange | undefined> {
  if (!file || typeof file !== "object") return undefined;
  const row = file as Record<string, unknown>;
  const fileId = typeof row.id === "string" ? row.id : undefined;
  if (!fileId) return undefined;
  const sourceId = sourceIdFor(fileId);
  if (row.trashed === true) return { kind: "delete", sourceId };
  const mimeType = typeof row.mimeType === "string" ? row.mimeType : "";
  if (mimeType === FOLDER || !ingestible(mimeType)) return undefined;
  try {
    const permissions = await permissionsOf(row, fileId, deps, signal);
    const grants = permissions && grantsFrom(sourceId, permissions, deps.resolveAccess);
    if (!grants) return { kind: "withhold", sourceId, freshness: "unavailable" };
    const text = await loadText(fileId, mimeType, deps, signal);
    if (text === undefined) return { kind: "withhold", sourceId, freshness: "unavailable" };
    const hash =
      typeof row.md5Checksum === "string" && /^[0-9a-f]{32}$/i.test(row.md5Checksum) ? row.md5Checksum.toLowerCase() : sha256(text);
    return { kind: "upsert", sourceId, text, contentHash: hash, grants };
  } catch (error) {
    if (error instanceof DriveHttpError && error.status === 404) return { kind: "delete", sourceId };
    if (error instanceof DriveHttpError && WITHHELD_STATUS.has(error.status)) {
      return { kind: "withhold", sourceId, freshness: "unavailable" };
    }
    throw error;
  }
}

/** Statuses that refuse one file. An expired token (401) or an outage (5xx) fails the sync instead. */
const WITHHELD_STATUS: ReadonlySet<number> = new Set([400, 403, 410]);

/** A changed file that is stored no longer has a type this connector reads: its old text and grants must go. */
function becameUnreadable(file: unknown): boolean {
  const mimeType = typeof file === "object" && file !== null ? (file as { readonly mimeType?: unknown }).mimeType : undefined;
  return typeof mimeType === "string" && mimeType !== FOLDER && !ingestible(mimeType);
}

/**
 * The file's permissions. Drive leaves them out of a shared-drive file's row, so they are read there. `undefined`: too
 * many, or a shared drive that is not the configured one, whose member changes would never be seen.
 */
async function permissionsOf(
  row: Record<string, unknown>,
  fileId: string,
  deps: DriveDeps,
  signal?: AbortSignal,
): Promise<readonly unknown[] | undefined> {
  const listed: readonly unknown[] = Array.isArray(row.permissions) ? row.permissions : [];
  if (typeof row.driveId !== "string") return listed;
  if (row.driveId !== deps.driveId) return undefined;
  if (listed.length > 0) return listed;
  const permissions: unknown[] = [];
  let pageToken: string | undefined;
  for (let request = 0; request < MAX_PERMISSION_REQUESTS; request += 1) {
    const url = new URL(`${trimTrailingSlashes(deps.base.toString())}/files/${encodeURIComponent(fileId)}/permissions`);
    url.searchParams.set("supportsAllDrives", "true");
    url.searchParams.set("pageSize", String(PERMISSION_PAGE));
    url.searchParams.set("fields", `nextPageToken,${PERMISSION_FIELDS}`);
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const body = await driveJson(url, deps, signal, deps.maxBytes);
    if (Array.isArray(body.permissions)) permissions.push(...body.permissions);
    if (typeof body.nextPageToken !== "string" || !body.nextPageToken) return permissions;
    pageToken = body.nextPageToken;
  }
  return undefined;
}

/** The file's text, or `undefined` when it is over a size limit or cannot be parsed: one bad file must not stop the sync. */
async function loadText(fileId: string, mimeType: string, deps: DriveDeps, signal?: AbortSignal): Promise<string | undefined> {
  const root = trimTrailingSlashes(deps.base.toString());
  const url =
    mimeType === GOOGLE_DOC
      ? new URL(`${root}/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent("text/plain")}`)
      : new URL(`${root}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`);
  const response = await driveRequest(url, deps, signal);
  try {
    return await parseBody(fileId, mimeType, await readBody(response, deps.maxBytes, "Drive file"));
  } catch (error) {
    // Only the body and the parser are covered; an empty token or a failed request still fails the sync.
    if (error instanceof RagLimitError || error instanceof RagValidationError) return undefined;
    throw error;
  }
}

async function parseBody(fileId: string, mimeType: string, bytes: Uint8Array): Promise<string> {
  const media = mimeType === GOOGLE_DOC ? "text/plain" : mimeType || "text/plain";
  const document = { uri: sourceIdFor(fileId), mediaType: media, data: bytes };
  if (media === "text/html" || media === "application/xhtml+xml") return (await htmlParser.parse(document)).text;
  if (media === "application/pdf") return (await pdfParser.parse(document)).text;
  return (await textParser.parse({ ...document, mediaType: "text/plain" })).text;
}

function ingestible(mimeType: string): boolean {
  return mimeType === GOOGLE_DOC || mimeType === "application/pdf" || mimeType === "application/json" || mimeType.startsWith("text/");
}

function grantsFrom(
  sourceId: string,
  permissions: readonly unknown[],
  resolve: GoogleDriveConnectorOptions["resolveAccess"],
): SourceAccessGrant | undefined {
  const principalIds: string[] = [];
  const groupIds: string[] = [];
  for (const entry of permissions) {
    if (!entry || typeof entry !== "object") continue;
    const permission = entry as DrivePermission;
    const mapped = resolve(permission);
    if (!mapped) {
      if (permission.type === "anyone" || permission.type === "domain") return undefined;
      continue;
    }
    if (mapped.principalId) principalIds.push(mapped.principalId);
    if (mapped.groupId) groupIds.push(mapped.groupId);
  }
  if (principalIds.length === 0 && groupIds.length === 0) return undefined;
  return { sourceId, principalIds: unique(principalIds), groupIds: unique(groupIds), accessVersion: 1 };
}

async function startToken(
  base: URL,
  options: GoogleDriveConnectorOptions,
  transport: typeof fetch,
  signal: AbortSignal | undefined,
  maxBytes: number,
): Promise<string> {
  const url = new URL(`${trimTrailingSlashes(base.toString())}/changes/startPageToken`);
  url.searchParams.set("supportsAllDrives", "true");
  if (options.driveId) url.searchParams.set("driveId", options.driveId);
  const body = await cursorJson(url, { tokenProvider: options.tokenProvider, transport }, signal, maxBytes);
  if (typeof body.startPageToken !== "string" || !body.startPageToken) throw new RagSyncCursorError("Drive startPageToken missing");
  return body.startPageToken;
}

/** A request that carries or creates a cursor: 400 and 410 mean that Drive does not know the page token any more. */
async function cursorJson(...args: Parameters<typeof driveJson>): Promise<Record<string, unknown>> {
  return driveJson(...args).catch((error: unknown) => {
    if (error instanceof DriveHttpError && (error.status === 400 || error.status === 410)) {
      throw new RagSyncCursorError("Drive page token is invalid");
    }
    throw error;
  });
}

async function driveJson(
  url: URL,
  deps: { tokenProvider: GoogleDriveConnectorOptions["tokenProvider"]; transport: typeof fetch },
  signal: AbortSignal | undefined,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  return readJsonObject(await driveRequest(url, deps, signal), maxBytes, "Drive");
}

async function driveRequest(
  url: URL,
  deps: { tokenProvider: GoogleDriveConnectorOptions["tokenProvider"]; transport: typeof fetch },
  signal?: AbortSignal,
): Promise<Response> {
  assertNotAborted(signal);
  const token = await Promise.resolve(deps.tokenProvider({ signal }));
  if (typeof token !== "string" || !token.trim()) throw new RagValidationError("Drive token provider returned an empty token");
  const response = await deps.transport(url, { headers: { authorization: `Bearer ${token}` }, signal });
  if (response.ok) return response;
  const { status } = response;
  if (status === 403 && /rateLimitExceeded|userRateLimitExceeded/i.test(await peek(response))) throw throttleError(response);
  await response.body?.cancel().catch(ignore("the refused response's body is discarded; its status is the error"));
  throw status === 429 ? throttleError(response) : new DriveHttpError(status);
}

async function peek(response: Response): Promise<string> {
  if (!response.body) return "";
  const bytes = await readCapped(response.body, MAX_ERROR_BODY_BYTES).catch(ignore("an unreadable 403 body is a denied request"));
  return new TextDecoder().decode(bytes);
}

class DriveHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Drive request failed (${status})`);
    this.name = "DriveHttpError";
    this.status = status;
  }
}

function parseCursor(raw?: string): DriveCursor | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RagSyncCursorError();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new RagSyncCursorError();
  const cursor = parsed as DriveCursor;
  if (cursor.v !== 1 || (cursor.phase !== "list" && cursor.phase !== "changes") || typeof cursor.startPageToken !== "string") {
    throw new RagSyncCursorError();
  }
  return cursor;
}

function encodeCursor(cursor: DriveCursor): string {
  return JSON.stringify(cursor);
}

function filesQuery(folderId?: string): string {
  return folderId ? `'${folderId}' in parents and trashed = false` : "trashed = false";
}

/** Whether a changed file is still a direct child of the configured folder; a file without visible parents is not. */
function inFolder(file: unknown, folderId: string | undefined): boolean {
  if (folderId === undefined) return true;
  const parents = typeof file === "object" && file !== null ? (file as { readonly parents?: unknown }).parents : undefined;
  return Array.isArray(parents) && parents.includes(folderId);
}

function sourceIdFor(fileId: string): string {
  return `drive:${fileId}`;
}

function requireId(value: string, label: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new RagValidationError(`${label} must be a Drive identifier`);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function unique(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}
