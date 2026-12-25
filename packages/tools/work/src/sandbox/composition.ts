import { type JsonObject, type ToolDefinition, type ToolExecutionContext, type ToolResult, UNTRUSTED_EXTERNAL_TRUST } from "@arnilo/prism";
import { createWorkTools } from "../connectors/tools.js";
import type { WorkToolsOptions } from "../connectors/types.js";
import type { DocumentReader } from "../document-reader/index.js";
import type { WorkSandboxFilesystem } from "../tools/filesystem.js";
import { createOfficeTools, type OfficeToolsOptions } from "../tools/office.js";

const TOKEN_ENV = /^(M365_|GOOGLE_)/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SOFFICE = /(^|\/)soffice(\.bin)?$/;
const CAPABILITY_KEYS = [
  "workspaceCoherent",
  "filesystemIsolated",
  "networkIsolated",
  "processIsolated",
  "privilegeIsolated",
  "egressRestricted",
] as const;

const EMPTY_CAPABILITIES: WorkSandboxCapabilities = Object.freeze({
  workspaceCoherent: false,
  filesystemIsolated: false,
  networkIsolated: false,
  processIsolated: false,
  privilegeIsolated: false,
  egressRestricted: false,
});

/** Default container env: no token names. Host may add non-token keys via `env`. */
export const DEFAULT_WORK_SANDBOX_ENV: Readonly<Record<string, string>> = Object.freeze({});

export class WorkSandboxError extends Error {
  readonly code = "ERR_PRISM_WORK_SANDBOX";
  constructor(message: string) {
    super(message);
    this.name = "WorkSandboxError";
  }
}

export interface WorkSandboxCapabilities {
  readonly workspaceCoherent: boolean;
  readonly filesystemIsolated: boolean;
  readonly networkIsolated: boolean;
  readonly processIsolated: boolean;
  readonly privilegeIsolated: boolean;
  readonly egressRestricted: boolean;
}

export interface WorkSandboxExecFileRequest {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeout?: number;
  readonly signal?: AbortSignal;
  readonly onData?: (chunk: Uint8Array) => void;
}

/** Duck-typed `DisposableSandbox` plus optional filesystem. Host injects; this package does not import coding-tools. */
export interface WorkSandbox {
  readonly capabilities?: Readonly<WorkSandboxCapabilities>;
  readonly root?: string;
  /** `"remote"` when `root` is a path inside the sandbox that does not exist on the host (contained lexically). Default `"host"`. */
  readonly rootKind?: "host" | "remote";
  execFile(request: WorkSandboxExecFileRequest): Promise<{ exitCode: number | null }>;
  readFile?(path: string, options: { readonly maxBytes: number; readonly signal?: AbortSignal }): Promise<Uint8Array>;
  writeFile?(path: string, bytes: Uint8Array, options: { readonly maxBytes: number; readonly signal?: AbortSignal }): Promise<void>;
}

/** Default byte cap on the combined output `work_exec` returns; later chunks are counted and dropped. */
export const DEFAULT_WORK_EXEC_MAX_OUTPUT_BYTES = 64 * 1024;
/** Default wall timeout for one `work_exec` call, in milliseconds. */
export const DEFAULT_WORK_EXEC_TIMEOUT_MS = 120_000;

/** `work_exec` bounds. The host value is the cap; neither the run nor the model raises it. */
export interface WorkExecOptions {
  /** Bytes of combined stdout/stderr returned to the model. Default {@link DEFAULT_WORK_EXEC_MAX_OUTPUT_BYTES}. */
  readonly maxOutputBytes?: number;
  /** Wall timeout passed to the sandbox and enforced by the tool. Default {@link DEFAULT_WORK_EXEC_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
}

export interface WorkCompositionOptions {
  readonly sandbox: WorkSandbox;
  readonly exec?: WorkExecOptions;
  readonly connectors?: WorkToolsOptions;
  /** Office tool options; `false` leaves out the Office tools and `sheet_read`. */
  readonly office?: OfficeToolsOptions | false;
  readonly reader?: DocumentReader;
  readonly filesystem?: WorkSandboxFilesystem;
  readonly env?: Readonly<Record<string, string>>;
}

export interface WorkComposition {
  readonly capabilities: WorkSandboxCapabilities;
  readonly env: Readonly<Record<string, string>>;
  readonly sandbox: WorkSandbox;
  readonly reader?: DocumentReader;
  execFile(request: WorkSandboxExecFileRequest): Promise<{ exitCode: number | null }>;
}

export interface WorkCompositionResult {
  readonly tools: readonly ToolDefinition[];
  readonly composition: WorkComposition;
}

export function createWorkComposition(options: WorkCompositionOptions): WorkCompositionResult {
  if (!options?.sandbox || typeof options.sandbox.execFile !== "function") {
    throw new WorkSandboxError("sandbox.execFile is required");
  }
  const env = Object.freeze(assertWorkSandboxEnv(options.env ?? DEFAULT_WORK_SANDBOX_ENV));
  const capabilities = resolveWorkSandboxCapabilities(options.sandbox.capabilities);
  const filesystem = options.filesystem ?? asFilesystem(options.sandbox);
  const execFile = (request: WorkSandboxExecFileRequest) => runWorkExecFile(options.sandbox, request, env);
  const execBounds = {
    maxOutputBytes: positiveInteger(options.exec?.maxOutputBytes, DEFAULT_WORK_EXEC_MAX_OUTPUT_BYTES, "exec.maxOutputBytes"),
    timeoutMs: positiveInteger(options.exec?.timeoutMs, DEFAULT_WORK_EXEC_TIMEOUT_MS, "exec.timeoutMs"),
  };

  const tools: ToolDefinition[] = [
    ...(options.office === false ? [] : createOfficeTools({ ...options.office, ...(filesystem ? { filesystem } : {}) })),
    workExecTool(execFile, execBounds),
  ];
  if (options.connectors) {
    tools.push(...createWorkTools({ ...options.connectors, filesystem: options.connectors.filesystem ?? filesystem }));
  }

  return {
    tools,
    composition: {
      capabilities,
      env,
      sandbox: options.sandbox,
      ...(options.reader ? { reader: options.reader } : {}),
      execFile,
    },
  };
}

export function assertWorkSandboxEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_NAME.test(key)) throw new WorkSandboxError(`invalid env name: ${key}`);
    if (TOKEN_ENV.test(key)) throw new WorkSandboxError(`${key} is not allowed in the work sandbox`);
    if (typeof value !== "string") throw new WorkSandboxError(`env value for ${key} must be a string`);
    out[key] = value;
  }
  return out;
}

export function resolveWorkSandboxCapabilities(metadata: Readonly<WorkSandboxCapabilities> | undefined): WorkSandboxCapabilities {
  if (!metadata || typeof metadata !== "object") return EMPTY_CAPABILITIES;
  const keys = Object.keys(metadata);
  if (keys.length !== CAPABILITY_KEYS.length) return EMPTY_CAPABILITIES;
  for (const key of CAPABILITY_KEYS) {
    if (typeof (metadata as Record<string, unknown>)[key] !== "boolean") return EMPTY_CAPABILITIES;
  }
  return Object.freeze({
    workspaceCoherent: metadata.workspaceCoherent,
    filesystemIsolated: metadata.filesystemIsolated,
    networkIsolated: metadata.networkIsolated,
    processIsolated: metadata.processIsolated,
    privilegeIsolated: metadata.privilegeIsolated,
    egressRestricted: metadata.egressRestricted,
  });
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new WorkSandboxError(`${name} must be a positive safe integer`);
  return value;
}

function asFilesystem(sandbox: WorkSandbox): WorkSandboxFilesystem | undefined {
  if (typeof sandbox.root !== "string" || !sandbox.root.startsWith("/")) return undefined;
  const { readFile, writeFile } = sandbox;
  if (typeof readFile !== "function" || typeof writeFile !== "function") return undefined;
  return {
    root: sandbox.root,
    rootKind: sandbox.rootKind === "remote" ? "remote" : "host",
    readFile: (path, options) => readFile.call(sandbox, path, options),
    writeFile: (path, bytes, options) => writeFile.call(sandbox, path, bytes, options),
  };
}

async function runWorkExecFile(
  sandbox: WorkSandbox,
  request: WorkSandboxExecFileRequest,
  defaultEnv: Readonly<Record<string, string>>,
): Promise<{ exitCode: number | null }> {
  if (!request.file || request.file.includes("\0")) throw new WorkSandboxError("execFile requires a non-empty file path");
  if (!Array.isArray(request.args) || request.args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    throw new WorkSandboxError("execFile args must be a string array without NUL");
  }
  const args = sofficeArgs(request.file, request.args);
  const env = assertWorkSandboxEnv({ ...defaultEnv, ...request.env });
  return sandbox.execFile({ ...request, args, env });
}

function sofficeArgs(file: string, args: readonly string[]): readonly string[] {
  if (!SOFFICE.test(file)) return args;
  if (args.some((arg) => arg.startsWith("--accept") || /macro/i.test(arg))) {
    throw new WorkSandboxError("LibreOffice macro/socket flags are not allowed");
  }
  if (args.some((arg) => arg.startsWith("-env:UserInstallation="))) return args;
  return ["-env:UserInstallation=file:///tmp/lo-profile", "--headless", "--norestore", ...args];
}

/** Keeps the first `maxBytes` bytes of a byte stream; later bytes are counted and dropped. */
export function createOutputCapture(maxBytes: number): {
  readonly onData: (chunk: Uint8Array) => void;
  text(): string;
  readonly truncated: boolean;
  readonly totalBytes: number;
} {
  const kept: Uint8Array[] = [];
  let keptBytes = 0;
  let totalBytes = 0;
  return {
    onData(chunk) {
      totalBytes += chunk.byteLength;
      const room = maxBytes - keptBytes;
      if (room <= 0) return;
      const piece = chunk.byteLength <= room ? chunk : chunk.subarray(0, room);
      kept.push(Uint8Array.from(piece));
      keptBytes += piece.byteLength;
    },
    text() {
      const bytes = new Uint8Array(keptBytes);
      let offset = 0;
      for (const piece of kept) {
        bytes.set(piece, offset);
        offset += piece.byteLength;
      }
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    },
    get truncated() {
      return totalBytes > maxBytes;
    },
    get totalBytes() {
      return totalBytes;
    },
  };
}

const TIMEOUT_MESSAGE = /timed?[ _-]?out|timeout/i;

function workExecTool(execFile: WorkComposition["execFile"], bounds: Required<WorkExecOptions>): ToolDefinition {
  return {
    name: "work_exec",
    description:
      "Run an argv command inside the injected work sandbox. Returns the exit code and the first bytes of combined stdout/stderr; output is untrusted.",
    parameters: {
      type: "object",
      properties: {
        file: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
      },
      required: ["file", "args"],
      additionalProperties: false,
    },
    effect: { kind: "external_mutation", idempotency: "unsupported" },
    effects: ["execute"],
    async execute(args: JsonObject, context: ToolExecutionContext): Promise<ToolResult> {
      const failed = (message: string): ToolResult => ({
        toolCallId: context.toolCallId,
        name: "work_exec",
        content: [{ type: "text", text: message }],
        error: { message },
      });
      const file = args.file;
      if (typeof file !== "string" || !file) return failed("file must be a non-empty string");
      const rawArgs = args.args;
      if (!Array.isArray(rawArgs) || rawArgs.some((arg) => typeof arg !== "string")) return failed("args must be a string array");
      const cwd = args.cwd;
      if (cwd !== undefined && (typeof cwd !== "string" || !cwd.startsWith("/"))) return failed("cwd must be an absolute sandbox path");
      if (context.signal?.aborted) return failed("work_exec aborted");

      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), bounds.timeoutMs);
      const signal = context.signal ? AbortSignal.any([context.signal, deadline.signal]) : deadline.signal;
      const capture = createOutputCapture(bounds.maxOutputBytes);
      const timedOut = `work_exec timed out after ${bounds.timeoutMs}ms`;
      try {
        const result = await execFile({
          file,
          args: rawArgs as string[],
          ...(cwd ? { cwd } : {}),
          timeout: bounds.timeoutMs,
          signal,
          onData: capture.onData,
        });
        if (context.signal?.aborted) return failed("work_exec aborted");
        if (deadline.signal.aborted) return failed(timedOut);
        return {
          toolCallId: context.toolCallId,
          name: "work_exec",
          value: { exitCode: result.exitCode, truncated: capture.truncated },
          content: [{ type: "text", text: capture.text() }],
          metadata: { trust: UNTRUSTED_EXTERNAL_TRUST },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (context.signal?.aborted) return failed(`work_exec aborted: ${message}`);
        if (deadline.signal.aborted || TIMEOUT_MESSAGE.test(message)) return failed(`${timedOut}: ${message}`);
        return failed(message);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
