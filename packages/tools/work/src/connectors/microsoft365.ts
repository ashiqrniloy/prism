import { type JsonObject, type ToolExecutionContext } from "@arnilo/prism";
import { type ArtifactBodyStore } from "@arnilo/prism/artifacts";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import type { WorkSandboxFilesystem } from "../tools/filesystem.js";
import { optString, reqString } from "./args.js";
import { assertMinVersion, assertSafeArgv, capCliList, createCliRunner, parseCliJson } from "./cli.js";
import { draftMethods, selectDraftStore } from "./draft-methods.js";
import { WorkToolError } from "./errors.js";
import { withVerifiedUploadCopy } from "./file-bytes.js";
import { type AgentIdentity, assertIdentityActive } from "./identity.js";
import { resolveWorkLimits } from "./limits.js";
import type { Microsoft365Adapter, Microsoft365Op, WorkCliRunner, WorkDraftStore, WorkLimits, WorkTokenProvider } from "./types.js";
/** Default ops enabled without capability gates. Teams/Planner/To Do stay opt-in. */
export const DEFAULT_M365_OPS: readonly Microsoft365Op[] = [
  "version",
  "mail.list",
  "mail.get",
  "mail.send",
  "calendar.list",
  "calendar.add",
  "file.list",
  "file.add",
  "file.copy",
  "file.share",
];

const GATED_DEFAULT_EXCLUDED: ReadonlySet<Microsoft365Op> = new Set([
  "todo.list",
  "todo.add",
  "todo.complete",
  "planner.list",
  "planner.add",
  "planner.complete",
]);

/** Ops excluded from DEFAULT_M365_OPS; host must pass them in allowedOps. */
export const GATED_M365_OPS = GATED_DEFAULT_EXCLUDED;

/**
 * One argv token per model value: `--name=value`. The CLI for Microsoft 365 documents this form
 * for values that start with `-`, so a value such as `--attachment=/etc/passwd` stays the value
 * of `name` and never becomes an option of its own. Fixed tokens (command words, `--output json`)
 * are written as literals.
 */
function opt(name: string, value: string): string {
  return `--${name}=${value}`;
}

/** Enumerated model arguments of the CLI builder, checked as the HTTP adapter checks them. */
const M365_CLI_ENUMS = {
  bodyContentType: ["Text", "HTML"],
  type: ["view", "edit"],
} as const satisfies Record<string, readonly string[]>;

function enumArg<K extends keyof typeof M365_CLI_ENUMS>(key: K, value: string): (typeof M365_CLI_ENUMS)[K][number] {
  const allowed: readonly string[] = M365_CLI_ENUMS[key];
  if (!allowed.includes(value)) throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${key} must be ${allowed.join(" or ")}`);
  return value as (typeof M365_CLI_ENUMS)[K][number];
}

/** `--userName` / `--userId`, at most one. */
function userOpts(args: JsonObject): string[] {
  const userName = optString(args, "userName");
  const userId = optString(args, "userId");
  if (userName && userId) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Specify userName or userId, not both");
  if (userName) return [opt("userName", userName)];
  return userId ? [opt("userId", userId)] : [];
}

/** `--listName` / `--listId`, exactly one. */
function todoListOpt(args: JsonObject): string {
  const listName = optString(args, "listName");
  const listId = optString(args, "listId");
  if ((listName ? 1 : 0) + (listId ? 1 : 0) !== 1) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Specify listName or listId");
  return listName ? opt("listName", listName) : opt("listId", listId!);
}

/**
 * Hard-coded argv templates for @pnp/cli-microsoft365 (verified 2026-07-23 docs):
 * - outlook message list/get, outlook mail send
 * - outlook event list; outlook event add (newer CLI; draft path still requires approval)
 * - file list/add/copy; spo file sharinglink add
 * - todo task list/add/set (gated); planner task * (gated)
 * Every model value is one `--name=value` token (`opt`); no model value is a positional argument.
 */
export function buildMicrosoft365Argv(op: Microsoft365Op, args: JsonObject): string[] {
  switch (op) {
    case "version":
      return ["version", "--output", "json"];
    case "mail.list": {
      const argv = ["outlook", "message", "list", "--output", "json"];
      const folderName = optString(args, "folderName");
      const folderId = optString(args, "folderId");
      if (folderName && folderId) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Specify folderName or folderId, not both");
      if (folderId) argv.push(opt("folderId", folderId));
      else argv.push(opt("folderName", folderName ?? "inbox"));
      return [...argv, ...userOpts(args)];
    }
    case "mail.get":
      return ["outlook", "message", "get", "--output", "json", opt("id", reqString(args, "id")), ...userOpts(args)];
    case "mail.send": {
      const argv = [
        "outlook",
        "mail",
        "send",
        "--output",
        "json",
        opt("to", reqString(args, "to")),
        opt("subject", reqString(args, "subject")),
        opt("bodyContents", reqString(args, "bodyContents")),
      ];
      const cc = optString(args, "cc");
      const bcc = optString(args, "bcc");
      const bodyContentType = optString(args, "bodyContentType");
      if (cc) argv.push(opt("cc", cc));
      if (bcc) argv.push(opt("bcc", bcc));
      if (bodyContentType) argv.push(opt("bodyContentType", enumArg("bodyContentType", bodyContentType)));
      return argv;
    }
    case "calendar.list": {
      const argv = ["outlook", "event", "list", "--output", "json"];
      const calendarId = optString(args, "calendarId");
      const calendarName = optString(args, "calendarName");
      if (calendarId && calendarName) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Specify calendarId or calendarName, not both");
      if (calendarId) argv.push(opt("calendarId", calendarId));
      else argv.push(opt("calendarName", calendarName ?? "Calendar"));
      argv.push(...userOpts(args));
      const start = optString(args, "startDateTime");
      const end = optString(args, "endDateTime");
      if (start) argv.push(opt("startDateTime", start));
      if (end) argv.push(opt("endDateTime", end));
      return argv;
    }
    case "calendar.add": {
      // Docs: m365 outlook event add --subject --start --end (CLI ≥ issue #7123).
      const argv = [
        "outlook",
        "event",
        "add",
        "--output",
        "json",
        opt("subject", reqString(args, "subject")),
        opt("start", reqString(args, "start")),
        opt("end", reqString(args, "end")),
      ];
      const calendarId = optString(args, "calendarId");
      const calendarName = optString(args, "calendarName");
      if (calendarId && calendarName) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Specify calendarId or calendarName, not both");
      if (calendarId) argv.push(opt("calendarId", calendarId));
      if (calendarName) argv.push(opt("calendarName", calendarName));
      return argv;
    }
    case "file.list":
      return ["file", "list", "--output", "json", opt("webUrl", reqString(args, "webUrl")), opt("folderUrl", reqString(args, "folderUrl"))];
    case "file.get":
      throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", "file.get requires the Microsoft 365 HTTP adapter");
    case "file.add": {
      const siteUrl = optString(args, "siteUrl");
      return [
        "file",
        "add",
        "--output",
        "json",
        opt("folderUrl", reqString(args, "folderUrl")),
        opt("filePath", reqString(args, "filePath")),
        ...(siteUrl ? [opt("siteUrl", siteUrl)] : []),
      ];
    }
    case "file.copy":
      return [
        "file",
        "copy",
        "--output",
        "json",
        opt("webUrl", reqString(args, "webUrl")),
        opt("sourceUrl", reqString(args, "sourceUrl")),
        opt("targetUrl", reqString(args, "targetUrl")),
      ];
    case "file.share": {
      const fileUrl = optString(args, "fileUrl");
      const fileId = optString(args, "fileId");
      if ((fileUrl ? 1 : 0) + (fileId ? 1 : 0) !== 1) {
        throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Specify fileUrl or fileId");
      }
      const type = enumArg("type", reqString(args, "type"));
      const scope = optString(args, "scope") ?? "organization";
      if (scope === "anonymous")
        throw new WorkToolError("ERR_PRISM_WORK_POLICY", "Anonymous share denied; host must allow explicitly via policy override");
      if (scope !== "organization") throw new WorkToolError("ERR_PRISM_WORK_INPUT", "scope must be organization");
      const argv = [
        "spo",
        "file",
        "sharinglink",
        "add",
        "--output",
        "json",
        opt("webUrl", reqString(args, "webUrl")),
        opt("type", type),
        opt("scope", scope),
      ];
      if (fileUrl) argv.push(opt("fileUrl", fileUrl));
      if (fileId) argv.push(opt("fileId", fileId));
      return argv;
    }
    case "todo.list":
      return ["todo", "task", "list", "--output", "json", todoListOpt(args)];
    case "todo.add":
      return ["todo", "task", "add", "--output", "json", opt("title", reqString(args, "title")), todoListOpt(args)];
    case "todo.complete":
      return ["todo", "task", "set", "--output", "json", opt("id", reqString(args, "id")), "--status", "completed", todoListOpt(args)];
    case "planner.list":
      return ["planner", "task", "list", "--output", "json", opt("planId", reqString(args, "planId"))];
    case "planner.add":
      return [
        "planner",
        "task",
        "add",
        "--output",
        "json",
        opt("title", reqString(args, "title")),
        opt("planId", reqString(args, "planId")),
        opt("bucketId", reqString(args, "bucketId")),
      ];
    case "planner.complete":
      return ["planner", "task", "set", "--output", "json", opt("id", reqString(args, "id")), "--percentComplete", "100"];
    default: {
      const _exhaustive: never = op;
      throw new WorkToolError("ERR_PRISM_WORK_OP", `Unknown op ${_exhaustive}`);
    }
  }
}

export interface Microsoft365CliAdapterOptions {
  readonly binary: string;
  readonly identity: AgentIdentity;
  readonly configDir: string;
  readonly allowedOps?: readonly Microsoft365Op[];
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

export function createMicrosoft365CliAdapter(options: Microsoft365CliAdapterOptions): Microsoft365Adapter {
  assertIdentityActive(options.identity);
  const allowedOps = new Set(options.allowedOps ?? DEFAULT_M365_OPS);
  if (allowedOps.has("file.get")) throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", "file.get requires the Microsoft 365 HTTP adapter");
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

  const assertAllowed = (op: Microsoft365Op) => {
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
    const argv = buildMicrosoft365Argv("version", {});
    assertSafeArgv(argv);
    const result = await runner.exec(argv, { signal, env });
    if (result.exitCode !== 0) throw new WorkToolError("ERR_PRISM_WORK_CLI", `m365 version failed (exit ${result.exitCode})`);
    const parsed = parseCliJson(result.stdout, limits);
    const version =
      typeof parsed === "string"
        ? parsed
        : typeof (parsed as { version?: string })?.version === "string"
          ? (parsed as { version: string }).version
          : String(parsed);
    assertMinVersion(version, options.minVersion);
    readyVersion = version;
    return version;
  };

  const runCli = async (op: Microsoft365Op, args: JsonObject, signal?: AbortSignal, caller?: ToolExecutionContext): Promise<unknown> => {
    // The argv is built and checked first: a refused model value starts no process, not even `version`.
    const argv = buildMicrosoft365Argv(op, args);
    assertSafeArgv(argv);
    const env = await tokenEnv(signal, caller);
    await checkVersion(signal, env);
    // Body/request size check for send payloads.
    const body = typeof args.bodyContents === "string" ? args.bodyContents : "";
    if (Buffer.byteLength(body) > limits.maxRequestBytes) {
      throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "Request body exceeds byte limit");
    }
    const result = await runner.exec(argv, { signal, env });
    if (result.exitCode !== 0) {
      throw new WorkToolError("ERR_PRISM_WORK_CLI", `m365 ${op} failed (exit ${result.exitCode})`);
    }
    const parsed = parseCliJson(result.stdout, limits);
    // The m365 CLI fetches every page of a list itself, so its whole list is capped as an aggregate.
    return op.endsWith(".list") ? capCliList(parsed, limits.maxAggregateItems) : parsed;
  };

  const adapter: Microsoft365Adapter = {
    provider: "microsoft365",
    identity: options.identity,
    allowedOps,
    draftStore,
    async ensureReady(signal, caller) {
      if (readyVersion) return readyVersion;
      return checkVersion(signal, await tokenEnv(signal, caller));
    },
    async runOp(op, args, signal, caller) {
      assertAllowed(op);
      // The m365 CLI returns whole lists and no page token, so no cursor of its own exists.
      if (args.pageToken !== undefined) {
        throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", "cursor paging requires the Microsoft 365 HTTP adapter");
      }
      if (op !== "file.add") return runCli(op, args, signal, caller);
      // Read, contain and hash-check the source before any CLI call; the CLI gets the verified copy.
      return withVerifiedUploadCopy(args, options, limits.maxFileBytes, signal, (copyPath) =>
        runCli(op, { ...args, filePath: copyPath }, signal, caller),
      );
    },
    ...draftMethods(draftStore, options.identity, "microsoft365", assertAllowed),
  };
  return adapter;
}
