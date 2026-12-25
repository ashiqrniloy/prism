import { extname } from "node:path";
import { type JsonObject, type JsonValue, type ToolExecutionContext } from "@arnilo/prism";
import { type ArtifactBodyStore } from "@arnilo/prism/artifacts";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import type { WorkSandboxFilesystem } from "../tools/filesystem.js";
import { assertNotDotSegment, optInteger, optString, reqString } from "./args.js";
import { googleEventBody } from "./calendar-body.js";
import { assertMinVersion, assertSafeArgv, capCliList, createCliRunner, execCli, parseCliJson, parseCliNdjsonPages } from "./cli.js";
import { readTokenEnv } from "./credentials.js";
import { draftMethods, selectDraftStore } from "./draft-methods.js";
import { WorkToolError } from "./errors.js";
import { beforeSend } from "./failures.js";
import { withVerifiedUploadCopy } from "./file-bytes.js";
import { base64JsonBytes, readGmailAttachment } from "./gmail-attachments.js";
import { type AgentIdentity, assertIdentityActive } from "./identity.js";
import { attachmentLimit, resolveWorkLimits } from "./limits.js";
import { rawMessage } from "./mime.js";
import { searchQuery } from "./search.js";
import type {
  GoogleWorkspaceAdapter,
  GoogleWorkspaceOp,
  ResolvedWorkLimits,
  WorkCliRunner,
  WorkDraftStore,
  WorkLimits,
  WorkTokenProvider,
} from "./types.js";
import { GOOGLE_EVENT_FIELDS, gmailReplyTarget, googleEventTarget, isOwnCalendar, REPLY_HEADERS } from "./write-target.js";

/** Default ops enabled without Docs/Sheets/Slides capability gates. */
export const DEFAULT_GWS_OPS: readonly GoogleWorkspaceOp[] = [
  "version",
  "mail.list",
  "mail.get",
  "mail.search",
  "mail.attachment.get",
  "mail.send",
  "mail.reply",
  "calendar.list",
  "calendar.add",
  "calendar.update",
  "calendar.delete",
  "file.list",
  "file.add",
  "file.share",
  "task.list",
  "task.add",
  "task.complete",
];

/** Ops only the HTTP adapter runs; it allows them by default. */
export const GWS_HTTP_ONLY_OPS: readonly GoogleWorkspaceOp[] = ["file.get"];

/** Ops excluded from DEFAULT_GWS_OPS; host must pass them in allowedOps. */
export const GATED_GWS_OPS: ReadonlySet<GoogleWorkspaceOp> = new Set([
  "docs.create",
  "docs.update",
  "sheets.create",
  "sheets.update",
  "slides.create",
  "slides.update",
]);

/** The API parameters that become a path segment of the request `gws` sends. */
const PATH_PARAMS: readonly string[] = [
  "calendarId",
  "documentId",
  "eventId",
  "fileId",
  "id",
  "messageId",
  "presentationId",
  "range",
  "spreadsheetId",
  "task",
  "tasklist",
  "userId",
];

function paramsJson(value: JsonObject): string {
  for (const name of PATH_PARAMS) {
    const param = value[name];
    if (typeof param === "string") assertNotDotSegment(param);
  }
  return JSON.stringify(value);
}

const LIST_OPS: ReadonlySet<GoogleWorkspaceOp> = new Set(["mail.list", "mail.search", "calendar.list", "file.list", "task.list"]);

// `gws` has no option for a response mask: `fields` is one of the API parameters in `--params`.
const MAIL_LIST_FIELDS = "messages(id,threadId,snippet),nextPageToken";
const MAIL_FIELDS = "id,threadId,snippet,internalDate,labelIds,payload(partId,mimeType,filename,headers,body,parts)";
const ATTACHMENT_FIELDS = "id,payload(partId,mimeType,filename,body,parts)";
const EVENT_LIST_FIELDS =
  "items(id,summary,start,end,etag,organizer(email),attendees(email,displayName,optional,resource,responseStatus)),nextPageToken";
const FILE_LIST_FIELDS = "files(id,name,mimeType,size),nextPageToken";

function messagesArgv(method: string, params: JsonObject): string[] {
  return ["gmail", "users", "messages", method, "--params", paramsJson({ userId: "me", ...params })];
}

function eventsArgv(method: string, args: JsonObject, params: JsonObject): string[] {
  return ["calendar", "events", method, "--params", paramsJson({ calendarId: optString(args, "calendarId") ?? "primary", ...params })];
}

/** A list cursor's page token, passed to the API as `pageToken` (plan 265 Task 6). */
function pageTokenParam(args: JsonObject): JsonObject {
  const pageToken = optString(args, "pageToken");
  return pageToken ? { pageToken } : {};
}

/** `--page-all` pages as one `{ files }` result; files past `maxAggregateItems` are cut and it says `truncated: true`. */
function cliFilePages(read: { readonly pages: readonly unknown[]; readonly truncated: boolean }, limits: ResolvedWorkLimits): JsonObject {
  let truncated = read.truncated;
  const files = read.pages.flatMap((page) => {
    const list = (page as { files?: unknown } | null)?.files;
    if (!Array.isArray(list)) return [];
    if (list.length > limits.maxItemsPerPage) truncated = true;
    return (list as JsonValue[]).slice(0, limits.maxItemsPerPage);
  });
  if (files.length > limits.maxAggregateItems) truncated = true;
  return { files: files.slice(0, limits.maxAggregateItems), ...(truncated ? { truncated: true } : {}) };
}

function reqText(args: JsonObject, key: string): string {
  const value = args[key];
  if (typeof value !== "string") throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${key} must be a string`);
  return value;
}

function optObject(args: JsonObject, key: string): JsonObject | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${key} must be an object`);
  }
  return value as JsonObject;
}

function assertKeys(args: JsonObject, allowed: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${key} is not allowed`);
  }
}

function positiveInteger(args: JsonObject, key: string): number {
  const value = args[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${key} must be an integer >= 1`);
  }
  return value;
}

function stringMatrix(args: JsonObject): string[][] {
  const value = args.values;
  if (!Array.isArray(value)) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "values must be an array of string arrays");
  return value.map((row) => {
    if (!Array.isArray(row) || row.some((cell) => typeof cell !== "string")) {
      throw new WorkToolError("ERR_PRISM_WORK_INPUT", "values must be an array of string arrays");
    }
    return row as string[];
  });
}

/** Maps fixed tool inputs to Google API batch bodies; never accepts free-form requests. */
export function googleWorkspaceUpdate(
  op: "docs.update" | "sheets.update" | "slides.update",
  args: JsonObject,
): { readonly resourceId: string; readonly body: JsonObject } {
  switch (op) {
    case "docs.update": {
      assertKeys(args, ["documentId", "replaceAllText", "insertText"]);
      const replaceAllText = optObject(args, "replaceAllText");
      const insertText = optObject(args, "insertText");
      if (!replaceAllText && !insertText) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "provide replaceAllText or insertText");
      const requests: JsonObject[] = [];
      if (replaceAllText) {
        assertKeys(replaceAllText, ["containsText", "replaceText"]);
        requests.push({
          replaceAllText: {
            containsText: { text: reqString(replaceAllText, "containsText") },
            replaceText: reqText(replaceAllText, "replaceText"),
          },
        });
      }
      if (insertText) {
        assertKeys(insertText, ["locationIndex", "text"]);
        requests.push({
          insertText: {
            location: { index: positiveInteger(insertText, "locationIndex") },
            text: reqText(insertText, "text"),
          },
        });
      }
      return { resourceId: reqString(args, "documentId"), body: { requests } };
    }
    case "sheets.update":
      assertKeys(args, ["spreadsheetId", "range", "values"]);
      return { resourceId: reqString(args, "spreadsheetId"), body: { values: stringMatrix(args) } };
    case "slides.update": {
      assertKeys(args, ["presentationId", "insertText"]);
      const insertText = optObject(args, "insertText");
      if (!insertText) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "insertText must be an object");
      assertKeys(insertText, ["objectId", "text"]);
      return {
        resourceId: reqString(args, "presentationId"),
        body: { requests: [{ insertText: { objectId: reqString(insertText, "objectId"), text: reqText(insertText, "text") } }] },
      };
    }
  }
}

/**
 * The option name and the model value as two tokens. `gws` (clap) is not yet verified live to
 * accept `--name=value` for every option this builder uses (plan 265 Task 9), so a value that
 * starts with `-` is refused here instead: as its own token it could be read as an option. JSON
 * passed to `--params` / `--json` starts with `{` and is not an option.
 */
function opt(name: string, value: string): [string, string] {
  if (value.startsWith("-")) throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${name} must not start with "-"`);
  return [`--${name}`, value];
}

/**
 * Hard-coded argv templates for @googleworkspace/cli (`gws`), verified 2026-07-24 docs:
 * - gmail users messages list/get/send and attachments get; gmail +send
 * - calendar events list/get/insert/patch/delete
 * - drive files list/create; drive permissions create (domain only)
 * - tasks tasks list/insert/patch
 * - docs/sheets/slides create (capability-gated)
 * Never expose Discovery free-form (`schema`) or `auth`/`login`/`setup`.
 * Every model value outside JSON goes through `opt`; no model value is a positional argument.
 */
export function buildGoogleWorkspaceArgv(op: GoogleWorkspaceOp, args: JsonObject): string[] {
  switch (op) {
    case "version":
      return ["--version"];
    case "mail.list": {
      const q = optString(args, "q");
      const maxResults = optString(args, "maxResults");
      const params: JsonObject = {
        userId: optString(args, "userId") ?? "me",
        ...(q ? { q } : {}),
        ...(maxResults ? { maxResults: Number(maxResults) } : {}),
        ...pageTokenParam(args),
      };
      return messagesArgv("list", { ...params, fields: MAIL_LIST_FIELDS });
    }
    case "mail.search": {
      const maxResults = optInteger(args, "maxResults");
      const page = { ...(maxResults === undefined ? {} : { maxResults }), ...pageTokenParam(args) };
      return messagesArgv("list", { q: searchQuery(args), ...page, fields: MAIL_LIST_FIELDS });
    }
    case "mail.get":
      return messagesArgv("get", {
        userId: optString(args, "userId") ?? "me",
        id: reqString(args, "id"),
        format: "full",
        fields: MAIL_FIELDS,
      });
    case "mail.attachment.get":
      // The message with the attachment's part; the adapter then asks for the bytes.
      return messagesArgv("get", { id: reqString(args, "messageId"), format: "full", fields: ATTACHMENT_FIELDS });
    case "mail.reply":
      return [
        ...messagesArgv("send", {}),
        "--json",
        // Gmail joins the thread only when threadId, the reply headers and the subject all match.
        JSON.stringify({ raw: rawMessage(args), threadId: optString(args, "threadId") }),
      ];
    case "mail.send": {
      // Convenience helper avoids model-controlled raw MIME/base64.
      const argv = [
        "gmail",
        "+send",
        ...opt("to", reqString(args, "to")),
        ...opt("subject", reqString(args, "subject")),
        ...opt("body", reqString(args, "body")),
      ];
      const cc = optString(args, "cc");
      const bcc = optString(args, "bcc");
      const from = optString(args, "from");
      if (cc) argv.push(...opt("cc", cc));
      if (bcc) argv.push(...opt("bcc", bcc));
      if (from) argv.push(...opt("from", from));
      return argv;
    }
    case "calendar.list": {
      const timeMin = optString(args, "timeMin");
      const timeMax = optString(args, "timeMax");
      const maxResults = optString(args, "maxResults");
      const params: JsonObject = {
        ...(timeMin ? { timeMin } : {}),
        ...(timeMax ? { timeMax } : {}),
        ...(maxResults ? { maxResults: Number(maxResults) } : {}),
        ...(args.singleEvents === true ? { singleEvents: true } : {}),
        ...pageTokenParam(args),
      };
      return eventsArgv("list", args, { ...params, fields: EVENT_LIST_FIELDS });
    }
    case "calendar.add": {
      for (const key of ["summary", "start", "end"]) reqString(args, key);
      // Google's default for some callers is to invite nobody.
      const notify: JsonObject = args.attendees === undefined ? {} : { sendUpdates: "all" };
      return [...eventsArgv("insert", args, notify), "--json", paramsJson(googleEventBody(args))];
    }
    case "calendar.update":
      return [
        ...eventsArgv("patch", args, { eventId: reqString(args, "eventId"), sendUpdates: "all" }),
        "--json",
        paramsJson(googleEventBody(args)),
      ];
    case "calendar.delete":
      return eventsArgv("delete", args, { eventId: reqString(args, "eventId"), sendUpdates: "all" });
    case "file.list": {
      const q = optString(args, "q");
      const pageSize = optString(args, "pageSize");
      const params: JsonObject = {
        pageSize: pageSize ? Number(pageSize) : 10,
        ...(q ? { q } : {}),
        ...pageTokenParam(args),
        fields: FILE_LIST_FIELDS,
      };
      const argv = ["drive", "files", "list", "--params", paramsJson(params)];
      if (args.pageAll === true || args.pageAll === "true") argv.push("--page-all");
      return argv;
    }
    case "file.get":
      throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", "file.get requires the Google Workspace HTTP adapter");
    case "file.add": {
      const parentId = optString(args, "parentId");
      const meta = {
        name: reqString(args, "name"),
        ...(parentId ? { parents: [parentId] } : {}),
      };
      return ["drive", "files", "create", "--json", JSON.stringify(meta), ...opt("upload", reqString(args, "filePath"))];
    }
    case "file.share": {
      const type = reqString(args, "type");
      if (type === "anyone")
        throw new WorkToolError("ERR_PRISM_WORK_POLICY", "Anonymous share denied; host must allow explicitly via policy override");
      if (type !== "domain" && type !== "user") throw new WorkToolError("ERR_PRISM_WORK_INPUT", "type must be domain or user");
      const role = optString(args, "role") ?? "reader";
      if (role !== "reader" && role !== "writer" && role !== "commenter") {
        throw new WorkToolError("ERR_PRISM_WORK_INPUT", "role must be reader, writer, or commenter");
      }
      const body: Record<string, string> = { role, type };
      if (type === "domain") body.domain = reqString(args, "domain");
      else body.emailAddress = reqString(args, "emailAddress");
      return [
        "drive",
        "permissions",
        "create",
        "--params",
        paramsJson({ fileId: reqString(args, "fileId") }),
        "--json",
        JSON.stringify(body),
      ];
    }
    case "task.list":
      return [
        "tasks",
        "tasks",
        "list",
        "--params",
        paramsJson({ tasklist: optString(args, "tasklist") ?? "@default", ...pageTokenParam(args) }),
      ];
    case "task.add":
      return [
        "tasks",
        "tasks",
        "insert",
        "--params",
        paramsJson({ tasklist: optString(args, "tasklist") ?? "@default" }),
        "--json",
        paramsJson({ title: reqString(args, "title") }),
      ];
    case "task.complete":
      return [
        "tasks",
        "tasks",
        "patch",
        "--params",
        paramsJson({
          tasklist: optString(args, "tasklist") ?? "@default",
          task: reqString(args, "id"),
        }),
        "--json",
        paramsJson({ status: "completed" }),
      ];
    case "docs.create":
      return ["docs", "documents", "create", "--json", paramsJson({ title: reqString(args, "title") })];
    case "docs.update": {
      const update = googleWorkspaceUpdate(op, args);
      return [
        "docs",
        "documents",
        "batchUpdate",
        "--params",
        paramsJson({ documentId: update.resourceId }),
        "--json",
        paramsJson(update.body),
      ];
    }
    case "sheets.create":
      return ["sheets", "spreadsheets", "create", "--json", paramsJson({ properties: { title: reqString(args, "title") } })];
    case "sheets.update": {
      const update = googleWorkspaceUpdate(op, args);
      return [
        "sheets",
        "spreadsheets",
        "values",
        "update",
        "--params",
        paramsJson({ spreadsheetId: update.resourceId, range: reqString(args, "range"), valueInputOption: "RAW" }),
        "--json",
        paramsJson(update.body),
      ];
    }
    case "slides.create":
      return ["slides", "presentations", "create", "--json", paramsJson({ title: reqString(args, "title") })];
    case "slides.update": {
      const update = googleWorkspaceUpdate(op, args);
      return [
        "slides",
        "presentations",
        "batchUpdate",
        "--params",
        paramsJson({ presentationId: update.resourceId }),
        "--json",
        paramsJson(update.body),
      ];
    }
    default: {
      const _exhaustive: never = op;
      throw new WorkToolError("ERR_PRISM_WORK_OP", `Unknown op ${_exhaustive}`);
    }
  }
}

export interface GoogleWorkspaceCliAdapterOptions {
  readonly binary: string;
  readonly identity: AgentIdentity;
  readonly configDir: string;
  readonly allowedOps?: readonly GoogleWorkspaceOp[];
  readonly limits?: WorkLimits;
  readonly runner?: WorkCliRunner;
  readonly env?: Readonly<Record<string, string>>;
  readonly minVersion?: string;
  /** Late-bound per-identity token source; undefined token fails the call closed. */
  readonly tokenProvider?: WorkTokenProvider;
  readonly draftStore?: WorkDraftStore;
  readonly checkpoints?: CheckpointStore;
  readonly bodies?: ArtifactBodyStore;
  /**
   * The contained filesystem an upload's `filePath` is re-resolved and read through. The CLI
   * receives a private, hash-checked copy, never the original path; without a filesystem
   * `filePath` is refused.
   */
  readonly filesystem?: WorkSandboxFilesystem;
  readonly ephemeralDrafts?: boolean;
}

export function createGoogleWorkspaceCliAdapter(options: GoogleWorkspaceCliAdapterOptions): GoogleWorkspaceAdapter {
  assertIdentityActive(options.identity);
  const allowedOps = new Set(options.allowedOps ?? DEFAULT_GWS_OPS);
  if (allowedOps.has("file.get"))
    throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", "file.get requires the Google Workspace HTTP adapter");
  const limits = resolveWorkLimits(options.limits);
  const runner =
    options.runner ??
    createCliRunner({
      binary: options.binary,
      configDir: options.configDir,
      limits: options.limits,
      env: options.env,
    });
  const draftStore = selectDraftStore(options);
  let readyVersion: string | undefined;

  const assertAllowed = (op: GoogleWorkspaceOp) => {
    if (!allowedOps.has(op)) throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", `Operation ${op} not allowed for this identity`);
  };

  // Resolve the per-identity token env; a configured provider returning undefined means the
  // credential is missing/expired/revoked, so the call fails closed before any side effect.
  const tokenEnv = async (signal?: AbortSignal, caller?: ToolExecutionContext): Promise<Readonly<Record<string, string>> | undefined> => {
    if (!options.tokenProvider) return undefined;
    const envVars = await readTokenEnv(options.tokenProvider, options.identity, signal, caller);
    if (!envVars) throw new WorkToolError("ERR_PRISM_WORK_CREDENTIAL", "Connector credential unavailable, expired, or revoked");
    return envVars;
  };

  const checkVersion = async (signal: AbortSignal | undefined, env: Readonly<Record<string, string>> | undefined) => {
    if (readyVersion) return readyVersion;
    assertAllowed("version");
    const argv = buildGoogleWorkspaceArgv("version", {});
    assertSafeArgv(argv);
    const stdout = await execCli(runner, "gws version", argv, { signal, env });
    const version = stdout.trim() || String(parseCliJson(stdout, limits) ?? "");
    assertMinVersion(version, options.minVersion);
    readyVersion = version;
    return version;
  };

  const runArgv = async (op: string, argv: readonly string[], signal?: AbortSignal, caller?: ToolExecutionContext): Promise<string> => {
    const env = await beforeSend(async () => {
      // The argv is checked first: a refused model value starts no process, not even `version`.
      assertSafeArgv(argv);
      const token = await tokenEnv(signal, caller);
      await checkVersion(signal, token);
      return token;
    });
    return execCli(runner, `gws ${op}`, argv, { signal, env });
  };

  /** The argv of a call, refused before any process starts when a value or the body cannot be sent. */
  const checkedArgv = (op: GoogleWorkspaceOp, args: JsonObject): string[] => {
    const argv = buildGoogleWorkspaceArgv(op, args);
    const body = typeof args.body === "string" ? args.body : "";
    if (Buffer.byteLength(body) > limits.maxRequestBytes) {
      throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "Request body exceeds byte limit");
    }
    return argv;
  };

  const runCli = async (op: GoogleWorkspaceOp, args: JsonObject, signal?: AbortSignal, caller?: ToolExecutionContext): Promise<unknown> => {
    const argv = checkedArgv(op, args);
    const stdout = await runArgv(op, argv, signal, caller);
    if (argv.includes("--page-all")) return cliFilePages(parseCliNdjsonPages(stdout, limits), limits);
    const parsed = parseCliJson(stdout, limits);
    return LIST_OPS.has(op) ? capCliList(parsed, limits.maxItemsPerPage) : parsed;
  };

  /** A download is base64 on stdout, so it must also fit the CLI's output limits. */
  const readAttachment = async (args: JsonObject, signal?: AbortSignal, caller?: ToolExecutionContext) => {
    const id = reqString(args, "attachmentId");
    const message = await runCli("mail.attachment.get", args, signal, caller);
    return readGmailAttachment(message, id, attachmentLimit(limits), async (attachmentId, size) => {
      if (base64JsonBytes(size) > Math.min(limits.maxStdoutBytes, limits.maxResponseBytes)) {
        throw new WorkToolError(
          "ERR_PRISM_WORK_LIMIT",
          "Attachment is too large for the gws CLI; the Google Workspace HTTP adapter can read it",
        );
      }
      const params = paramsJson({ userId: "me", messageId: reqString(args, "messageId"), id: attachmentId });
      const argv = ["gmail", "users", "messages", "attachments", "get", "--params", params];
      return parseCliJson(await runArgv("mail.attachment.get", argv, signal, caller), limits);
    });
  };

  const adapter: GoogleWorkspaceAdapter = {
    provider: "google-workspace",
    identity: options.identity,
    allowedOps,
    draftStore,
    async ensureReady(signal, caller) {
      if (readyVersion) return readyVersion;
      return checkVersion(signal, await tokenEnv(signal, caller));
    },
    async runOp(op, args, signal, caller) {
      assertAllowed(op);
      if (op === "mail.attachment.get") return readAttachment(args, signal, caller);
      if (op === "mail.search") {
        // A page never holds more than is shown: what a cap cut would be lost to the next page.
        const maxResults = optInteger(args, "maxResults", limits.maxItemsPerPage) ?? limits.maxItemsPerPage;
        return runCli(op, { ...args, maxResults }, signal, caller);
      }
      if (op !== "file.add") return runCli(op, args, signal, caller);
      // Read, contain and hash-check the source before any CLI call; the CLI gets the verified copy.
      const run = (copyPath: string) => runCli(op, { ...args, filePath: copyPath }, signal, caller);
      // Drive takes the name from `--json`, where any text is a name; the copy only keeps the file type.
      const copyName = `upload${extname(optString(args, "filePath") ?? reqString(args, "name")).match(/^\.[a-z0-9]{1,16}$/i)?.[0] ?? ""}`;
      return withVerifiedUploadCopy(args, options, limits.maxFileBytes, signal, run, copyName);
    },
    checkArgs(op, args) {
      // An upload's real path is the verified copy, which does not exist yet.
      checkedArgv(op, op === "file.add" ? { ...args, filePath: "/upload" } : args);
    },
    async readTarget(op, args, signal, caller) {
      assertAllowed(op);
      if (op === "mail.reply") {
        const params = { id: reqString(args, "messageId"), format: "metadata", metadataHeaders: [...REPLY_HEADERS] };
        return gmailReplyTarget(parseCliJson(await runArgv(op, messagesArgv("get", params), signal, caller), limits));
      }
      const argv = eventsArgv("get", args, { eventId: reqString(args, "eventId"), fields: GOOGLE_EVENT_FIELDS });
      return googleEventTarget(parseCliJson(await runArgv(op, argv, signal, caller), limits), isOwnCalendar(args));
    },
    ...draftMethods(draftStore, options.identity, "google-workspace", assertAllowed),
  };
  return adapter;
}
