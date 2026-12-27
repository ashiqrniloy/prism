import { type JsonObject, type MediaHostnameResolver, type ToolExecutionContext } from "@arnilo/prism";
import { type ArtifactBodyStore } from "@arnilo/prism/artifacts";
import { ignore } from "@arnilo/prism/util";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import type { WorkSandboxFilesystem } from "../tools/filesystem.js";
import { asRecord, optInteger, optString, pathSegment, reqString } from "./args.js";
import { graphEventBody } from "./calendar-body.js";
import { draftMethods, selectDraftStore } from "./draft-methods.js";
import { WorkToolError } from "./errors.js";
import { readApprovedUpload, requestedFileName } from "./file-bytes.js";
import { tooLarge } from "./gmail-attachments.js";
import { createWorkHttpClient, type WorkHttpClient } from "./http.js";
import { type AgentIdentity, assertIdentityActive } from "./identity.js";
import { attachmentLimit, resolveWorkLimits } from "./limits.js";
import { DEFAULT_M365_OPS, M365_HTTP_ONLY_OPS } from "./microsoft365.js";
import { graphSearchValue, searchOffset, searchPage, searchQuery } from "./search.js";
import type {
  Microsoft365Adapter,
  Microsoft365Op,
  ResolvedWorkLimits,
  WorkDraftStore,
  WorkInboundFile,
  WorkLimits,
  WorkTokenProvider,
} from "./types.js";
import { graphEventTarget, graphReplyTarget } from "./write-target.js";

const GRAPH_ORIGIN = "https://graph.microsoft.com";
/** Hosts Graph redirects `/drive/items/{id}/content` to (pre-authenticated download URLs). */
const GRAPH_DOWNLOAD_HOSTS: readonly string[] = ["sharepoint.com", "1drv.com"];
/** The message fields of a search result: no body, so a page of results stays small. */
const SEARCH_MESSAGE_FIELDS =
  "id,subject,bodyPreview,from,toRecipients,ccRecipients,replyTo,receivedDateTime,isDraft,hasAttachments,conversationId,internetMessageId,changeKey";

export interface Microsoft365HttpAdapterOptions {
  readonly identity: AgentIdentity;
  readonly tokenProvider: WorkTokenProvider;
  readonly accessEnvVar: string;
  readonly allowedOps?: readonly Microsoft365Op[];
  readonly limits?: WorkLimits;
  readonly fetch?: typeof globalThis.fetch;
  /**
   * Hosts `file.get` may follow Graph's one redirect to: a hostname that equals or ends with `.` +
   * an entry. The hop is https only, SSRF-checked and pinned, and carries no `Authorization` header.
   * Default `["sharepoint.com", "1drv.com"]`.
   */
  readonly downloadHosts?: readonly string[];
  /** DNS resolver for the download hop (and the Graph request that precedes it); default system DNS. */
  readonly resolver?: MediaHostnameResolver;
  readonly draftStore?: WorkDraftStore;
  readonly checkpoints?: CheckpointStore;
  readonly bodies?: ArtifactBodyStore;
  /** The contained filesystem an upload's `filePath` is re-resolved and read through; without it `filePath` is refused. */
  readonly filesystem?: WorkSandboxFilesystem;
  readonly ephemeralDrafts?: boolean;
}

/** Microsoft Graph adapter with pinned default fetch and host-owned OAuth tokens. */
export function createMicrosoft365HttpAdapter(options: Microsoft365HttpAdapterOptions): Microsoft365Adapter {
  if (!options || typeof options.tokenProvider?.tokenEnv !== "function") {
    throw new WorkToolError("ERR_PRISM_WORK_CREDENTIAL", "Microsoft 365 HTTP adapter requires a tokenProvider");
  }
  if (typeof options.accessEnvVar !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.accessEnvVar)) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "accessEnvVar must be an environment variable name");
  }
  if (options.fetch !== undefined && typeof options.fetch !== "function") {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "fetch must be a function");
  }
  assertIdentityActive(options.identity);
  const limits = resolveWorkLimits(options.limits);
  const allowedOps = new Set<Microsoft365Op>(options.allowedOps ?? [...DEFAULT_M365_OPS, ...M365_HTTP_ONLY_OPS]);
  const requestsFor = createWorkHttpClient({
    identity: options.identity,
    tokenProvider: options.tokenProvider,
    accessEnvVar: options.accessEnvVar,
    allowedOrigins: [GRAPH_ORIGIN],
    limits,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.resolver === undefined ? {} : { resolver: options.resolver }),
  });
  if (
    options.downloadHosts !== undefined &&
    (!Array.isArray(options.downloadHosts) || !options.downloadHosts.every((host) => typeof host === "string" && host.length > 0))
  ) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "downloadHosts must be an array of hostnames");
  }
  const downloadHosts = [...(options.downloadHosts ?? GRAPH_DOWNLOAD_HOSTS)];
  const draftStore = selectDraftStore(options);
  let readyVersion: string | undefined;

  const assertAllowed = (op: Microsoft365Op) => {
    if (!allowedOps.has(op)) throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", `Operation ${op} not allowed for this identity`);
  };
  const ensureReady = async (signal?: AbortSignal, caller?: ToolExecutionContext): Promise<string> => {
    if (!caller && readyVersion) return readyVersion;
    assertAllowed("version");
    const profile = asRecord(await requestsFor(caller)({ url: graphUrl("/me?$select=id,userPrincipalName"), signal }));
    const account = string(profile?.userPrincipalName) ?? string(profile?.id) ?? "microsoft365";
    if (!caller) readyVersion = account;
    return account;
  };

  return {
    provider: "microsoft365",
    identity: options.identity,
    allowedOps,
    draftStore,
    ensureReady,
    async runOp(op, args, signal, caller) {
      assertAllowed(op);
      const request = requestsFor(caller);
      const list = async (url: URL) => graphPage(await request({ url, signal }), url);
      switch (op) {
        case "version":
          return ensureReady(signal, caller);
        case "mail.list":
          return list(listUrl(mailPath(args), args, limits.maxItemsPerPage));
        case "mail.get":
          return getMessage(request, args, signal);
        case "mail.search":
          return list(messageSearchUrl(args, limits.maxItemsPerPage));
        case "mail.attachment.get":
          return getAttachment(request, args, attachmentLimit(limits), signal);
        case "mail.send":
          return request({
            url: graphUrl("/me/sendMail"),
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ message: graphMessage(args), saveToSentItems: true }),
            signal,
          });
        case "mail.reply":
          return replyDraft(request, args, signal);
        case "calendar.list":
          return list(calendarListUrl(args, limits.maxItemsPerPage));
        case "calendar.add":
          return request({
            url: calendarPath(args),
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(newEvent(args)),
            signal,
          });
        case "calendar.update":
          return request({
            url: eventUrl(args),
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(graphEventBody(args)),
            signal,
          });
        case "calendar.delete":
          return request({ url: eventUrl(args), method: "DELETE", signal });
        case "file.list":
          safeResourceUrl(reqString(args, "webUrl"), "webUrl");
          return list(listUrl(`${graphDriveItem(args, "folderUrl").path}/children`, args, limits.maxItemsPerPage));
        case "file.search":
          return searchFiles(request, args, limits, signal);
        case "file.get":
          return request({
            url: graphUrl(`${driveItemPath(args)}/content`),
            responseType: "bytes",
            maxResponseBytes: limits.maxFileBytes,
            followRedirect: { hosts: downloadHosts },
            signal,
          });
        case "file.add":
          return uploadFile(request, args, limits, options.bodies, options.filesystem, signal);
        case "file.copy":
          return copyFile(request, args, signal);
        case "file.share":
          return createOrganizationLink(request, args, signal);
        case "todo.list":
          return list(listUrl(`${todoListPath(args)}/tasks`, args, limits.maxItemsPerPage));
        case "todo.add":
          return request({
            url: graphUrl(`${todoListPath(args)}/tasks`),
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: reqString(args, "title") }),
            signal,
          });
        case "todo.complete":
          return request({
            url: graphUrl(`${todoListPath(args)}/tasks/${pathSegment(reqString(args, "id"))}`),
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ status: "completed" }),
            signal,
          });
        case "planner.list":
          return list(listUrl(`/planner/plans/${pathSegment(reqString(args, "planId"))}/tasks`, args, limits.maxItemsPerPage));
        case "planner.add":
          return request({
            url: graphUrl("/planner/tasks"),
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              title: reqString(args, "title"),
              planId: reqString(args, "planId"),
              bucketId: reqString(args, "bucketId"),
            }),
            signal,
          });
        case "planner.complete":
          return request({
            url: graphUrl(`/planner/tasks/${pathSegment(reqString(args, "id"))}`),
            method: "PATCH",
            headers: { "content-type": "application/json", "if-match": "*" },
            body: JSON.stringify({ percentComplete: 100 }),
            signal,
          });
        default: {
          const _exhaustive: never = op;
          throw new WorkToolError("ERR_PRISM_WORK_OP", `Unknown op ${_exhaustive}`);
        }
      }
    },
    async readTarget(op, args, signal, caller) {
      assertAllowed(op);
      const request = requestsFor(caller);
      if (op === "mail.reply") {
        const url = graphUrl(messagePath(args, "messageId"));
        url.searchParams.set("$select", "id,subject,from,replyTo");
        return graphReplyTarget(await request({ url, signal }));
      }
      const url = eventUrl(args);
      url.searchParams.set("$select", "id,type,subject,start,end,attendees,organizer,isOrganizer");
      return graphEventTarget(await request({ url, signal }));
    },
    ...draftMethods(draftStore, options.identity, "microsoft365", assertAllowed),
  };
}

function graphUrl(path: string): URL {
  return new URL(`/v1.0${path}`, GRAPH_ORIGIN);
}

function userPath(args: JsonObject): string {
  const userName = optString(args, "userName");
  const userId = optString(args, "userId");
  if (userName && userId) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Specify userName or userId, not both");
  const user = userName ?? userId;
  return user ? `/users/${pathSegment(user)}` : "/me";
}

function messagePath(args: JsonObject, key: "id" | "messageId"): string {
  return `${userPath(args)}/messages/${pathSegment(reqString(args, key))}`;
}

/** One event by id, in whichever of the user's calendars it is. */
function eventUrl(args: JsonObject): URL {
  return graphUrl(`/me/events/${pathSegment(reqString(args, "eventId"))}`);
}

/** A message with its body, and the list of its attachments when it has some. */
async function getMessage(request: WorkHttpClient, args: JsonObject, signal?: AbortSignal): Promise<unknown> {
  const path = messagePath(args, "id");
  // Graph converts HTML bodies to text when asked; normalizeMailMessage converts any HTML that remains.
  const raw = await request({ url: graphUrl(path), headers: { prefer: 'outlook.body-content-type="text"' }, signal });
  const message = asRecord(raw);
  if (message?.hasAttachments !== true) return raw;
  const url = graphUrl(`${path}/attachments`);
  url.searchParams.set("$select", "id,name,contentType,size");
  const page = asRecord(await request({ url, signal }));
  return { ...message, attachments: page?.value, attachmentsTruncated: page?.["@odata.nextLink"] !== undefined };
}

/** An attachment's bytes. Its description comes first, so one that is too large or only a link is not downloaded. */
async function getAttachment(request: WorkHttpClient, args: JsonObject, maxBytes: number, signal?: AbortSignal): Promise<WorkInboundFile> {
  const path = `${messagePath(args, "messageId")}/attachments/${pathSegment(reqString(args, "attachmentId"))}`;
  const url = graphUrl(path);
  url.searchParams.set("$select", "id,name,contentType,size");
  const info = asRecord(await request({ url, signal }));
  if (string(info?.["@odata.type"])?.endsWith("referenceAttachment")) {
    throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", "The attachment is a link to a file and has no bytes of its own");
  }
  if (typeof info?.size === "number" && info.size > maxBytes) throw tooLarge();
  const bytes = await request({ url: graphUrl(`${path}/$value`), responseType: "bytes", maxResponseBytes: maxBytes, signal });
  if (!(bytes instanceof Uint8Array)) throw new WorkToolError("ERR_PRISM_WORK_HTTP", "Connector attachment download was not bytes");
  const name = string(info?.name);
  const mimeType = string(info?.contentType);
  return { bytes, ...(name === undefined ? {} : { name }), ...(mimeType === undefined ? {} : { mimeType }) };
}

function messageSearchUrl(args: JsonObject, maxItems: number): URL {
  const url = listUrl(`${userPath(args)}/messages`, args, maxItems);
  url.searchParams.set("$search", graphSearchValue(args));
  url.searchParams.set("$select", SEARCH_MESSAGE_FIELDS);
  return url;
}

async function searchFiles(request: WorkHttpClient, args: JsonObject, limits: ResolvedWorkLimits, signal?: AbortSignal): Promise<unknown> {
  const from = searchOffset(args);
  const size = optInteger(args, "maxResults", limits.maxItemsPerPage) ?? limits.maxItemsPerPage;
  const answer = await request({
    url: graphUrl("/search/query"),
    method: "POST",
    readOnly: true,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requests: [{ entityTypes: ["driveItem"], query: { queryString: searchQuery(args) }, from, size }] }),
    signal,
  });
  return searchPage(answer, from, size);
}

/** A drive item by id: in the drive `driveId` names, else in the user's own. */
function driveItemPath(args: JsonObject): string {
  const driveId = optString(args, "driveId");
  const drive = driveId ? `/drives/${pathSegment(driveId)}` : "/me/drive";
  return `${drive}/items/${pathSegment(reqString(args, "id"))}`;
}

function newEvent(args: JsonObject): JsonObject {
  for (const key of ["subject", "start", "end"]) reqString(args, key);
  return graphEventBody(args);
}

function mailPath(args: JsonObject): string {
  const folderName = optString(args, "folderName");
  const folderId = optString(args, "folderId");
  if (folderName && folderId) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Specify folderName or folderId, not both");
  if (folderName && folderName.toLowerCase() !== "inbox") {
    throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", "Microsoft Graph HTTP mail.list supports inbox or folderId");
  }
  return `${userPath(args)}/mailFolders/${pathSegment(folderId ?? "inbox")}/messages`;
}

function calendarPath(args: JsonObject): URL {
  const calendarId = optString(args, "calendarId");
  const calendarName = optString(args, "calendarName");
  if (calendarId && calendarName) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Specify calendarId or calendarName, not both");
  if (calendarName && calendarName.toLowerCase() !== "calendar") {
    throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", "Microsoft Graph HTTP calendar supports Calendar or calendarId");
  }
  return graphUrl(`${userPath(args)}${calendarId ? `/calendars/${pathSegment(calendarId)}` : "/calendar"}/events`);
}

function calendarListUrl(args: JsonObject, maxItems: number): URL {
  const start = optString(args, "startDateTime");
  const end = optString(args, "endDateTime");
  if ((start === undefined) !== (end === undefined)) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "startDateTime and endDateTime must be supplied together");
  }
  const url = start === undefined ? calendarPath(args) : graphUrl(`${userPath(args)}/calendarView`);
  if (start !== undefined && end !== undefined) {
    url.searchParams.set("startDateTime", start);
    url.searchParams.set("endDateTime", end);
  }
  url.searchParams.set("$top", boundedPageSize(args, maxItems));
  setPageToken(url, args);
  return url;
}

function listUrl(path: string, args: JsonObject, maxItems: number): URL {
  const url = graphUrl(path);
  url.searchParams.set("$top", boundedPageSize(args, maxItems));
  setPageToken(url, args);
  return url;
}

/**
 * Graph page tokens (plan 265 Task 6): the next link's `$skiptoken` value as `t:<value>`, or its
 * `$skip` count as `n:<digits>` (mail lists page with `$skip`). Only the token travels in a cursor;
 * the next request is rebuilt on the Graph origin from the tool's own arguments.
 */
function setPageToken(url: URL, args: JsonObject): void {
  const token = optString(args, "pageToken");
  if (token === undefined) return;
  if (token.startsWith("t:") && token.length > 2) url.searchParams.set("$skiptoken", token.slice(2));
  else if (/^n:[0-9]{1,9}$/.test(token)) url.searchParams.set("$skip", token.slice(2));
  else throw new WorkToolError("ERR_PRISM_WORK_INPUT", "cursor is not a cursor this tool returned");
}

/**
 * A Graph list response with `@odata.nextLink` replaced by `nextPageToken`. A next link on another
 * origin or path, or without a page token, is not followed: the page says `truncated: true` instead.
 */
function graphPage(raw: unknown, requestUrl: URL): unknown {
  const rec = asRecord(raw);
  const link = rec?.["@odata.nextLink"];
  if (!rec || link === undefined) return raw;
  const { "@odata.nextLink": _link, ...rest } = rec;
  const token = typeof link === "string" ? graphPageToken(link, requestUrl) : undefined;
  return token ? { ...rest, nextPageToken: token } : { ...rest, truncated: true };
}

function graphPageToken(link: string, requestUrl: URL): string | undefined {
  let next: URL;
  try {
    next = new URL(link);
  } catch {
    return undefined;
  }
  if (next.origin !== GRAPH_ORIGIN || next.pathname !== requestUrl.pathname || next.username || next.password) return undefined;
  const skipToken = next.searchParams.get("$skiptoken");
  if (skipToken) return `t:${skipToken}`;
  const skip = next.searchParams.get("$skip");
  return skip && /^[0-9]{1,9}$/.test(skip) ? `n:${skip}` : undefined;
}

/**
 * Reply through a draft rather than `/reply`: createReply's default recipient can include the original sender,
 * and `/reply` may add `message.toRecipients` to that default. PATCH replaces the draft's To/Cc/Bcc with the approved
 * target, GET reads it back, and only a draft whose recipients are exactly the approved set is sent.
 */
async function replyDraft(request: WorkHttpClient, args: JsonObject, signal?: AbortSignal): Promise<unknown> {
  const path = messagePath(args, "messageId");
  const draft = asRecord(await request({ url: graphUrl(`${path}/createReply`), method: "POST", signal }));
  const draftId = typeof draft?.id === "string" && draft.id.length > 0 ? draft.id : undefined;
  if (!draftId) throw new WorkToolError("ERR_PRISM_WORK_HTTP", "Graph did not return a reply draft id");
  const draftPath = `${userPath(args)}/messages/${pathSegment(draftId)}`;
  const message = graphMessage(args);
  const expected = recipientAddresses(message.toRecipients);
  try {
    await request({
      url: graphUrl(draftPath),
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(message),
      signal,
    });
    const check = graphUrl(draftPath);
    check.searchParams.set("$select", "id,toRecipients,ccRecipients,bccRecipients");
    const readBack = asRecord(await request({ url: check, signal }));
    assertReplyRecipients(readBack, expected);
  } catch (error) {
    await request({ url: graphUrl(draftPath), method: "DELETE", signal }).catch(ignore("deleting a refused reply draft is best effort"));
    throw error;
  }
  return request({ url: graphUrl(`${draftPath}/send`), method: "POST", signal });
}

function recipientAddresses(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const address = asRecord(asRecord(entry)?.emailAddress)?.address;
    return typeof address === "string" && address.length > 0 ? [address.toLowerCase()] : [];
  });
}

function assertReplyRecipients(draft: Record<string, unknown> | undefined, expected: readonly string[]): void {
  if (!draft) throw new WorkToolError("ERR_PRISM_WORK_POLICY", "The reply draft recipients could not be verified");
  const want = new Set(expected);
  if (want.size === 0) throw new WorkToolError("ERR_PRISM_WORK_POLICY", "The reply draft has no approved recipients");
  const actual = new Set<string>();
  for (const field of ["toRecipients", "ccRecipients", "bccRecipients"] as const) {
    const list = draft[field];
    if (list === undefined && field !== "toRecipients") continue;
    if (!Array.isArray(list)) throw new WorkToolError("ERR_PRISM_WORK_POLICY", "The reply draft recipients could not be verified");
    for (const entry of list) {
      const address = asRecord(asRecord(entry)?.emailAddress)?.address;
      if (typeof address !== "string" || address.length === 0) {
        throw new WorkToolError("ERR_PRISM_WORK_POLICY", "The reply draft recipients could not be verified");
      }
      actual.add(address.toLowerCase());
    }
  }
  if (actual.size !== want.size || [...actual].some((address) => !want.has(address))) {
    throw new WorkToolError("ERR_PRISM_WORK_POLICY", "The reply draft has recipients outside the approved set");
  }
}

function graphMessage(args: JsonObject): Record<string, unknown> {
  const contentType = optString(args, "bodyContentType") ?? "Text";
  if (contentType !== "Text" && contentType !== "HTML") {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "bodyContentType must be Text or HTML");
  }
  const cc = optString(args, "cc");
  const bcc = optString(args, "bcc");
  return {
    subject: reqString(args, "subject"),
    body: { contentType, content: reqString(args, "bodyContents") },
    toRecipients: recipients(reqString(args, "to")),
    ...(cc ? { ccRecipients: recipients(cc) } : {}),
    ...(bcc ? { bccRecipients: recipients(bcc) } : {}),
  };
}

function recipients(value: string): readonly { emailAddress: { address: string } }[] {
  const addresses = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (addresses.length === 0 || addresses.some((address) => address.includes("\r") || address.includes("\n"))) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Recipient addresses must be comma-separated single-line values");
  }
  return addresses.map((address) => ({ emailAddress: { address } }));
}

async function uploadFile(
  request: WorkHttpClient,
  args: JsonObject,
  limits: ReturnType<typeof resolveWorkLimits>,
  bodies: ArtifactBodyStore | undefined,
  filesystem: WorkSandboxFilesystem | undefined,
  signal?: AbortSignal,
): Promise<unknown> {
  const name = requestedFileName(args);
  const source = await readApprovedUpload(args, { bodies, filesystem }, limits.maxFileBytes, signal);
  const folder = graphDriveItem(args, "folderUrl");
  return request({
    url: graphUrl(`${folder.path}:/${pathSegment(name ?? source.name)}:/content`),
    method: "PUT",
    headers: { "content-type": "application/octet-stream" },
    body: source.bytes,
    signal,
  });
}

async function copyFile(request: WorkHttpClient, args: JsonObject, signal?: AbortSignal): Promise<unknown> {
  const source = graphDriveItem(args, "sourceUrl", true);
  const target = graphDriveItem(args, "targetUrl", true);
  return request({
    url: graphUrl(`${source.path}/copy`),
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parentReference: { driveId: target.driveId, id: target.itemId } }),
    signal,
  });
}

async function createOrganizationLink(request: WorkHttpClient, args: JsonObject, signal?: AbortSignal): Promise<unknown> {
  safeResourceUrl(reqString(args, "webUrl"), "webUrl");
  const type = reqString(args, "type");
  if (type !== "view" && type !== "edit") throw new WorkToolError("ERR_PRISM_WORK_INPUT", "type must be view or edit");
  const scope = optString(args, "scope") ?? "organization";
  if (scope === "anonymous") throw new WorkToolError("ERR_PRISM_WORK_POLICY", "Anonymous share denied");
  if (scope !== "organization") throw new WorkToolError("ERR_PRISM_WORK_INPUT", "scope must be organization");
  const fileId = optString(args, "fileId");
  const file = fileId ? { path: `/me/drive/items/${pathSegment(fileId)}` } : graphDriveItem(args, "fileUrl");
  return request({
    url: graphUrl(`${file.path}/createLink`),
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type, scope }),
    signal,
  });
}

function todoListPath(args: JsonObject): string {
  const listName = optString(args, "listName");
  const listId = optString(args, "listId");
  if (listName && listId) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Specify listName or listId, not both");
  if (listName) throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", "Microsoft Graph HTTP To Do operations require listId");
  if (!listId) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Specify listName or listId");
  return `/me/todo/lists/${pathSegment(listId)}`;
}

function graphDriveItem(args: JsonObject, key: string): { path: string; driveId?: string; itemId?: string };
function graphDriveItem(args: JsonObject, key: string, requireDriveId: true): { path: string; driveId: string; itemId: string };
function graphDriveItem(args: JsonObject, key: string, requireDriveId = false): { path: string; driveId?: string; itemId?: string } {
  const url = safeResourceUrl(reqString(args, key), key);
  if (url.origin !== GRAPH_ORIGIN) {
    throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", `${key} must be a Microsoft Graph drive item URL for single-request execution`);
  }
  const [version, kind, driveId, itemKeyword, itemId] = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (
    version === "v1.0" &&
    kind === "drives" &&
    driveId &&
    itemKeyword === "items" &&
    itemId &&
    url.pathname.split("/").filter(Boolean).length === 5
  ) {
    return { path: `/drives/${pathSegment(driveId)}/items/${pathSegment(itemId)}`, driveId, itemId };
  }
  if (
    !requireDriveId &&
    version === "v1.0" &&
    kind === "me" &&
    driveId === "drive" &&
    itemKeyword === "items" &&
    itemId &&
    url.pathname.split("/").filter(Boolean).length === 5
  ) {
    return { path: `/me/drive/items/${pathSegment(itemId)}`, itemId };
  }
  throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", `${key} must identify a Microsoft Graph drive item`);
}

function safeResourceUrl(value: string, key: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${key} must be an HTTPS Microsoft Graph or SharePoint URL`);
  }
  const hostname = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    (hostname !== "graph.microsoft.com" && !hostname.endsWith(".sharepoint.com"))
  ) {
    throw new WorkToolError("ERR_PRISM_WORK_POLICY", `${key} must be an HTTPS Microsoft Graph or SharePoint URL`);
  }
  return url;
}

function boundedPageSize(args: JsonObject, maximum: number): string {
  return String(optInteger(args, "maxResults", maximum) ?? maximum);
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}
