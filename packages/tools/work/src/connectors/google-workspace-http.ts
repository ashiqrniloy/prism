import { randomUUID } from "node:crypto";
import { type JsonObject, type ToolExecutionContext } from "@arnilo/prism";
import { type ArtifactBodyStore } from "@arnilo/prism/artifacts";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import type { WorkSandboxFilesystem } from "../tools/filesystem.js";
import { asRecord, optInteger, optString, pathSegment, reqString } from "./args.js";
import { googleEventBody } from "./calendar-body.js";
import { draftMethods, selectDraftStore } from "./draft-methods.js";
import { WorkToolError } from "./errors.js";
import { readApprovedUpload } from "./file-bytes.js";
import { base64JsonBytes, readGmailAttachment } from "./gmail-attachments.js";
import { DEFAULT_GWS_OPS, googleWorkspaceUpdate } from "./google-workspace.js";
import { createWorkHttpClient, type WorkHttpClient } from "./http.js";
import { type AgentIdentity, assertIdentityActive } from "./identity.js";
import { attachmentLimit, resolveWorkLimits } from "./limits.js";
import { rawMessage } from "./mime.js";
import { searchQuery } from "./search.js";
import type { GoogleWorkspaceAdapter, GoogleWorkspaceOp, WorkDraftStore, WorkInboundFile, WorkLimits, WorkTokenProvider } from "./types.js";
import { GOOGLE_EVENT_FIELDS, gmailReplyTarget, googleEventTarget, isOwnCalendar, REPLY_HEADERS } from "./write-target.js";

const GOOGLE_API_ORIGINS = [
  "https://docs.googleapis.com",
  "https://gmail.googleapis.com",
  "https://sheets.googleapis.com",
  "https://slides.googleapis.com",
  "https://www.googleapis.com",
  "https://tasks.googleapis.com",
];
const GOOGLE_DOC_MIME_TYPES = {
  "docs.create": "application/vnd.google-apps.document",
  "sheets.create": "application/vnd.google-apps.spreadsheet",
  "slides.create": "application/vnd.google-apps.presentation",
} as const;

export interface GoogleWorkspaceHttpAdapterOptions {
  readonly identity: AgentIdentity;
  readonly tokenProvider: WorkTokenProvider;
  readonly accessEnvVar: string;
  readonly allowedOps?: readonly GoogleWorkspaceOp[];
  readonly limits?: WorkLimits;
  readonly fetch?: typeof globalThis.fetch;
  readonly draftStore?: WorkDraftStore;
  readonly checkpoints?: CheckpointStore;
  readonly bodies?: ArtifactBodyStore;
  /** The contained filesystem an upload's `filePath` is re-resolved and read through; without it `filePath` is refused. */
  readonly filesystem?: WorkSandboxFilesystem;
  readonly ephemeralDrafts?: boolean;
}

/** Google Workspace REST adapter with pinned default fetch and host-owned OAuth tokens. */
export function createGoogleWorkspaceHttpAdapter(options: GoogleWorkspaceHttpAdapterOptions): GoogleWorkspaceAdapter {
  if (!options || typeof options.tokenProvider?.tokenEnv !== "function") {
    throw new WorkToolError("ERR_PRISM_WORK_CREDENTIAL", "Google Workspace HTTP adapter requires a tokenProvider");
  }
  if (typeof options.accessEnvVar !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.accessEnvVar)) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "accessEnvVar must be an environment variable name");
  }
  if (options.fetch !== undefined && typeof options.fetch !== "function") {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "fetch must be a function");
  }
  assertIdentityActive(options.identity);
  const limits = resolveWorkLimits(options.limits);
  const allowedOps = new Set<GoogleWorkspaceOp>(options.allowedOps ?? [...DEFAULT_GWS_OPS, "file.get"]);
  const requestsFor = createWorkHttpClient({
    identity: options.identity,
    tokenProvider: options.tokenProvider,
    accessEnvVar: options.accessEnvVar,
    allowedOrigins: GOOGLE_API_ORIGINS,
    limits,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const draftStore = selectDraftStore(options);
  let readyVersion: string | undefined;

  const assertAllowed = (op: GoogleWorkspaceOp) => {
    if (!allowedOps.has(op)) throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", `Operation ${op} not allowed for this identity`);
  };
  const ensureReady = async (signal?: AbortSignal, caller?: ToolExecutionContext): Promise<string> => {
    if (!caller && readyVersion) return readyVersion;
    assertAllowed("version");
    const profile = asRecord(await requestsFor(caller)({ url: new URL("https://gmail.googleapis.com/gmail/v1/users/me/profile"), signal }));
    const account = string(profile?.emailAddress) ?? "google-workspace";
    if (!caller) readyVersion = account;
    return account;
  };

  return {
    provider: "google-workspace",
    identity: options.identity,
    allowedOps,
    draftStore,
    ensureReady,
    async runOp(op, args, signal, caller) {
      assertAllowed(op);
      const request = requestsFor(caller);
      switch (op) {
        case "version":
          return ensureReady(signal, caller);
        case "mail.list":
          return request({ url: gmailUrl("messages", args, limits.maxItemsPerPage), signal });
        case "mail.search":
          return request({ url: gmailUrl("messages", { ...args, q: searchQuery(args) }, limits.maxItemsPerPage), signal });
        case "mail.attachment.get":
          return getAttachment(request, args, attachmentLimit(limits), signal);
        case "mail.get":
          return request({ url: gmailUrl(`messages/${pathSegment(reqString(args, "id"))}`, args), signal });
        case "mail.send":
          return request({
            url: new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages/send"),
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ raw: rawMessage(args) }),
            signal,
          });
        case "mail.reply":
          return request({
            url: gmailUrl("messages/send", {}),
            method: "POST",
            headers: { "content-type": "application/json" },
            // Gmail joins the thread only when threadId, the reply headers and the subject all match.
            body: JSON.stringify({ raw: rawMessage(args), threadId: optString(args, "threadId") }),
            signal,
          });
        case "calendar.list":
          return request({ url: calendarListUrl(args, limits.maxItemsPerPage), signal });
        case "calendar.add":
          return request({
            url: args.attendees === undefined ? calendarUrl("events", args) : notifying(calendarUrl("events", args)),
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(newEvent(args)),
            signal,
          });
        case "calendar.update":
          return request({
            url: notifying(eventUrl(args)),
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(googleEventBody(args)),
            signal,
          });
        case "calendar.delete":
          return request({ url: notifying(eventUrl(args)), method: "DELETE", signal });
        case "file.list":
          return listFiles(request, args, limits, signal);
        case "file.get":
          return request({
            url: new URL(`https://www.googleapis.com/drive/v3/files/${pathSegment(reqString(args, "id"))}?alt=media`),
            responseType: "bytes",
            maxResponseBytes: limits.maxFileBytes,
            signal,
          });
        case "file.add":
          return uploadFile(request, args, limits, options.bodies, options.filesystem, signal);
        case "file.share":
          return createDrivePermission(request, args, signal);
        case "task.list":
          return request({ url: tasksUrl("tasks", args, limits.maxItemsPerPage), signal });
        case "task.add":
          return request({
            url: tasksUrl("tasks", args),
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: reqString(args, "title") }),
            signal,
          });
        case "task.complete":
          return request({
            url: tasksUrl(`tasks/${pathSegment(reqString(args, "id"))}`, args),
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ status: "completed" }),
            signal,
          });
        case "docs.create":
        case "sheets.create":
        case "slides.create":
          return request({
            url: new URL("https://www.googleapis.com/drive/v3/files"),
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: reqString(args, "title"), mimeType: GOOGLE_DOC_MIME_TYPES[op] }),
            signal,
          });
        case "docs.update":
        case "sheets.update":
        case "slides.update": {
          const update = googleWorkspaceUpdate(op, args);
          return request({
            url: googleWorkspaceUpdateUrl(op, update.resourceId, args),
            method: op === "sheets.update" ? "PUT" : "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(update.body),
            signal,
          });
        }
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
        const url = gmailUrl(`messages/${pathSegment(reqString(args, "messageId"))}`, {});
        url.searchParams.set("format", "metadata");
        for (const header of REPLY_HEADERS) url.searchParams.append("metadataHeaders", header);
        return gmailReplyTarget(await request({ url, signal }));
      }
      const url = eventUrl(args);
      url.searchParams.set("fields", GOOGLE_EVENT_FIELDS);
      return googleEventTarget(await request({ url, signal }), isOwnCalendar(args));
    },
    ...draftMethods(draftStore, options.identity, "google-workspace", assertAllowed),
  };
}

function googleWorkspaceUpdateUrl(op: "docs.update" | "sheets.update" | "slides.update", resourceId: string, args: JsonObject): URL {
  switch (op) {
    case "docs.update":
      return new URL(`https://docs.googleapis.com/v1/documents/${pathSegment(resourceId)}:batchUpdate`);
    case "sheets.update": {
      const url = new URL(
        `https://sheets.googleapis.com/v4/spreadsheets/${pathSegment(resourceId)}/values/${pathSegment(reqString(args, "range"))}`,
      );
      url.searchParams.set("valueInputOption", "RAW");
      return url;
    }
    case "slides.update":
      return new URL(`https://slides.googleapis.com/v1/presentations/${pathSegment(resourceId)}:batchUpdate`);
  }
}

function gmailUrl(path: string, args: JsonObject, maxItems?: number): URL {
  const userId = optString(args, "userId") ?? "me";
  const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/${pathSegment(userId)}/${path}`);
  setQuery(url, "q", optString(args, "q"));
  setQuery(url, "maxResults", boundedPageSize(args, "maxResults", maxItems));
  if (maxItems !== undefined) setQuery(url, "pageToken", optString(args, "pageToken"));
  return url;
}

async function getAttachment(request: WorkHttpClient, args: JsonObject, maxBytes: number, signal?: AbortSignal): Promise<WorkInboundFile> {
  const messageUrl = gmailUrl(`messages/${pathSegment(reqString(args, "messageId"))}`, {});
  const id = reqString(args, "attachmentId");
  const message = await request({ url: messageUrl, signal });
  return readGmailAttachment(message, id, maxBytes, (attachmentId) => {
    const url = new URL(`${messageUrl.href}/attachments/${pathSegment(attachmentId)}`);
    return request({ url, maxResponseBytes: base64JsonBytes(maxBytes), signal });
  });
}

function newEvent(args: JsonObject): JsonObject {
  for (const key of ["summary", "start", "end"]) reqString(args, key);
  return googleEventBody(args);
}

function calendarListUrl(args: JsonObject, maxItems: number): URL {
  const url = calendarUrl("events", args, maxItems);
  if (args.singleEvents === true) url.searchParams.set("singleEvents", "true");
  return url;
}

function eventUrl(args: JsonObject): URL {
  return calendarUrl(`events/${pathSegment(reqString(args, "eventId"))}`, args);
}

/** Tell every guest: Google's default for some callers is to change the event without a word. */
function notifying(url: URL): URL {
  url.searchParams.set("sendUpdates", "all");
  return url;
}

function calendarUrl(path: string, args: JsonObject, maxItems?: number): URL {
  const calendarId = optString(args, "calendarId") ?? "primary";
  const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${pathSegment(calendarId)}/${path}`);
  setQuery(url, "timeMin", optString(args, "timeMin"));
  setQuery(url, "timeMax", optString(args, "timeMax"));
  setQuery(url, "maxResults", boundedPageSize(args, "maxResults", maxItems));
  if (maxItems !== undefined) setQuery(url, "pageToken", optString(args, "pageToken"));
  return url;
}

function tasksUrl(path: string, args: JsonObject, maxItems?: number): URL {
  const tasklist = optString(args, "tasklist") ?? "@default";
  const url = new URL(`https://tasks.googleapis.com/tasks/v1/lists/${pathSegment(tasklist)}/${path}`);
  setQuery(url, "maxResults", boundedPageSize(args, "maxResults", maxItems));
  if (maxItems !== undefined) setQuery(url, "pageToken", optString(args, "pageToken"));
  return url;
}

/**
 * One Drive page, or with `pageAll` up to `maxPaginationPages` pages as one `{ files }` result. A
 * page over `maxItemsPerPage`, or files past `maxAggregateItems`, are cut and the result says
 * `truncated: true`; pages left when the page cap is reached are offered as `nextPageToken`.
 */
async function listFiles(request: WorkHttpClient, args: JsonObject, limits: ReturnType<typeof resolveWorkLimits>, signal?: AbortSignal) {
  const pageAll = args.pageAll === true || args.pageAll === "true";
  const files: unknown[] = [];
  let pageToken = optString(args, "pageToken");
  let pages = 0;
  let truncated = false;
  do {
    const url = new URL("https://www.googleapis.com/drive/v3/files");
    setQuery(url, "q", optString(args, "q"));
    setQuery(url, "pageSize", boundedInteger(args, "pageSize", limits.maxItemsPerPage) ?? String(Math.min(10, limits.maxItemsPerPage)));
    setQuery(url, "pageToken", pageToken);
    const page = asRecord(await request({ url, signal })) ?? {};
    pages += 1;
    let pageFiles = array(page.files);
    if (pageFiles.length > limits.maxItemsPerPage) {
      pageFiles = pageFiles.slice(0, limits.maxItemsPerPage);
      truncated = true;
    }
    const room = limits.maxAggregateItems - files.length;
    if (pageFiles.length > room) {
      pageFiles = pageFiles.slice(0, room);
      truncated = true;
    }
    files.push(...pageFiles);
    pageToken = truncated ? undefined : string(page.nextPageToken);
    if (!pageAll) break;
  } while (pageToken && pages < limits.maxPaginationPages);
  return { files, ...(pageToken ? { nextPageToken: pageToken } : {}), ...(truncated ? { truncated: true } : {}) };
}

async function uploadFile(
  request: WorkHttpClient,
  args: JsonObject,
  limits: ReturnType<typeof resolveWorkLimits>,
  bodies: ArtifactBodyStore | undefined,
  filesystem: WorkSandboxFilesystem | undefined,
  signal?: AbortSignal,
): Promise<unknown> {
  const source = await readApprovedUpload(args, { bodies, filesystem }, limits.maxFileBytes, signal);
  const parentId = optString(args, "parentId");
  const multipart = multipartUpload(
    { name: reqString(args, "name"), ...(parentId === undefined ? {} : { parents: [parentId] }) },
    source.bytes,
  );
  return request({
    url: new URL("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart"),
    method: "POST",
    headers: { "content-type": multipart.contentType },
    body: multipart.body,
    signal,
  });
}

async function createDrivePermission(request: WorkHttpClient, args: JsonObject, signal?: AbortSignal): Promise<unknown> {
  const type = reqString(args, "type");
  if (type === "anyone") throw new WorkToolError("ERR_PRISM_WORK_POLICY", "Anonymous share denied");
  if (type !== "domain" && type !== "user") throw new WorkToolError("ERR_PRISM_WORK_INPUT", "type must be domain or user");
  const role = optString(args, "role") ?? "reader";
  if (role !== "reader" && role !== "writer" && role !== "commenter") {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "role must be reader, writer, or commenter");
  }
  const body =
    type === "domain" ? { type, role, domain: reqString(args, "domain") } : { type, role, emailAddress: reqString(args, "emailAddress") };
  return request({
    url: new URL(`https://www.googleapis.com/drive/v3/files/${pathSegment(reqString(args, "fileId"))}/permissions`),
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

function multipartUpload(metadata: Record<string, unknown>, file: Buffer): { body: Buffer; contentType: string } {
  const boundary = `prism-${randomUUID()}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`, "utf8"),
    Buffer.from(`--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`, "utf8"),
    file,
    Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
  ]);
  return { body, contentType: `multipart/related; boundary=${boundary}` };
}

function boundedInteger(args: JsonObject, key: string, maximum: number | undefined): string | undefined {
  const value = optInteger(args, key, maximum);
  return value === undefined ? undefined : String(value);
}

function boundedPageSize(args: JsonObject, key: string, maximum: number | undefined): string | undefined {
  return boundedInteger(args, key, maximum) ?? (maximum === undefined ? undefined : String(maximum));
}

function setQuery(url: URL, name: string, value: string | undefined): void {
  if (value !== undefined) url.searchParams.set(name, value);
}

function array(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}
