import { type JsonObject, type JsonValue, type ToolExecutionContext } from "@arnilo/prism";
import { type ArtifactBodyStore } from "@arnilo/prism/artifacts";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import type { WorkSandboxFilesystem } from "../tools/filesystem.js";
import { optString, reqString } from "./args.js";
import { assertMinVersion, assertSafeArgv, capCliList, createCliRunner, parseCliJson, parseCliNdjsonPages } from "./cli.js";
import { draftMethods, selectDraftStore } from "./draft-methods.js";
import { WorkToolError } from "./errors.js";
import { withVerifiedUploadCopy } from "./file-bytes.js";
import { type AgentIdentity, assertIdentityActive } from "./identity.js";
import { resolveWorkLimits } from "./limits.js";
import type {
  GoogleWorkspaceAdapter,
  GoogleWorkspaceOp,
  ResolvedWorkLimits,
  WorkCliRunner,
  WorkDraftStore,
  WorkLimits,
  WorkTokenProvider,
} from "./types.js";
/** Default ops enabled without Docs/Sheets/Slides capability gates. */
export const DEFAULT_GWS_OPS: readonly GoogleWorkspaceOp[] = [
  "version",
  "mail.list",
  "mail.get",
  "mail.send",
  "calendar.list",
  "calendar.add",
  "file.list",
  "file.add",
  "file.share",
  "task.list",
  "task.add",
  "task.complete",
];

/** Ops excluded from DEFAULT_GWS_OPS; host must pass them in allowedOps. */
export const GATED_GWS_OPS: ReadonlySet<GoogleWorkspaceOp> = new Set([
  "docs.create",
  "docs.update",
  "sheets.create",
  "sheets.update",
  "slides.create",
  "slides.update",
]);

function paramsJson(value: JsonObject): string {
  return JSON.stringify(value);
}

const LIST_OPS: ReadonlySet<GoogleWorkspaceOp> = new Set(["mail.list", "calendar.list", "file.list", "task.list"]);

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
 * - gmail users messages list/get; gmail +send
 * - calendar events list; calendar events insert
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
      return ["gmail", "users", "messages", "list", "--params", paramsJson(params), "--fields", "messages(id,threadId,snippet)"];
    }
    case "mail.get":
      return [
        "gmail",
        "users",
        "messages",
        "get",
        "--params",
        paramsJson({ userId: optString(args, "userId") ?? "me", id: reqString(args, "id"), format: "full" }),
        "--fields",
        "id,threadId,snippet,internalDate,labelIds,payload(mimeType,headers,body/data,parts)",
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
        calendarId: optString(args, "calendarId") ?? "primary",
        ...(timeMin ? { timeMin } : {}),
        ...(timeMax ? { timeMax } : {}),
        ...(maxResults ? { maxResults: Number(maxResults) } : {}),
        ...pageTokenParam(args),
      };
      return ["calendar", "events", "list", "--params", paramsJson(params), "--fields", "items(id,summary,start,end,etag)"];
    }
    case "calendar.add": {
      const calendarId = optString(args, "calendarId") ?? "primary";
      const body = {
        summary: reqString(args, "summary"),
        start: { dateTime: reqString(args, "start") },
        end: { dateTime: reqString(args, "end") },
      };
      return ["calendar", "events", "insert", "--params", paramsJson({ calendarId }), "--json", JSON.stringify(body)];
    }
    case "file.list": {
      const q = optString(args, "q");
      const pageSize = optString(args, "pageSize");
      const params: JsonObject = {
        pageSize: pageSize ? Number(pageSize) : 10,
        ...(q ? { q } : {}),
        ...pageTokenParam(args),
      };
      const argv = ["drive", "files", "list", "--params", paramsJson(params), "--fields", "files(id,name,mimeType,size)"];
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
    const envVars = await options.tokenProvider.tokenEnv(options.identity, signal, caller);
    if (!envVars) throw new WorkToolError("ERR_PRISM_WORK_CREDENTIAL", "Connector credential unavailable, expired, or revoked");
    return envVars;
  };

  const checkVersion = async (signal: AbortSignal | undefined, env: Readonly<Record<string, string>> | undefined) => {
    if (readyVersion) return readyVersion;
    assertAllowed("version");
    const argv = buildGoogleWorkspaceArgv("version", {});
    assertSafeArgv(argv);
    const result = await runner.exec(argv, { signal, env });
    if (result.exitCode !== 0) throw new WorkToolError("ERR_PRISM_WORK_CLI", `gws version failed (exit ${result.exitCode})`);
    const version = result.stdout.trim() || String(parseCliJson(result.stdout, limits) ?? "");
    assertMinVersion(version, options.minVersion);
    readyVersion = version;
    return version;
  };

  const runCli = async (op: GoogleWorkspaceOp, args: JsonObject, signal?: AbortSignal, caller?: ToolExecutionContext): Promise<unknown> => {
    // The argv is built and checked first: a refused model value starts no process, not even `version`.
    const argv = buildGoogleWorkspaceArgv(op, args);
    assertSafeArgv(argv);
    const env = await tokenEnv(signal, caller);
    await checkVersion(signal, env);
    const body = typeof args.body === "string" ? args.body : "";
    if (Buffer.byteLength(body) > limits.maxRequestBytes) {
      throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "Request body exceeds byte limit");
    }
    const result = await runner.exec(argv, { signal, env });
    if (result.exitCode !== 0) {
      throw new WorkToolError("ERR_PRISM_WORK_CLI", `gws ${op} failed (exit ${result.exitCode})`);
    }
    if (argv.includes("--page-all")) return cliFilePages(parseCliNdjsonPages(result.stdout, limits), limits);
    const parsed = parseCliJson(result.stdout, limits);
    return LIST_OPS.has(op) ? capCliList(parsed, limits.maxItemsPerPage) : parsed;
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
      if (op !== "file.add") return runCli(op, args, signal, caller);
      // Read, contain and hash-check the source before any CLI call; the CLI gets the verified copy.
      return withVerifiedUploadCopy(args, options, limits.maxFileBytes, signal, (copyPath) =>
        runCli(op, { ...args, filePath: copyPath }, signal, caller),
      );
    },
    ...draftMethods(draftStore, options.identity, "google-workspace", assertAllowed),
  };
  return adapter;
}
