/**
 * Named check tool: host declares fixed executable+args; model selects only a name.
 */

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { Readable } from "node:stream";
import type { JsonObject, ToolDefinition, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { errorMessage, ignore } from "@arnilo/prism/util";
import { Semaphore } from "../security/semaphore.js";
import {
  type CheckReportDefinition,
  deleteStaleReport,
  formatCheckReport,
  MAX_CHECK_REPORT_BYTES,
  readCheckReport,
  validateCheckReport,
} from "./check-reports/index.js";
import { CODING_UNSUPPORTED_EFFECT } from "./effects.js";
import type { ExecutionPolicy } from "./execution-policy.js";
import { enforceExecutionPolicy } from "./execution-policy.js";
import { queueMutation } from "./file-mutation-queue.js";
import {
  DEFAULT_CHECK_TIMEOUT_MS,
  DEFAULT_MAX_CHECK_CONCURRENCY,
  DEFAULT_MAX_CHECK_DIAGNOSTIC_LINES,
  DEFAULT_MAX_CHECK_OUTPUT_BYTES,
  validateCodingLimit,
} from "./limits.js";
import { OutputAccumulator } from "./output-accumulator.js";

/** Bytes of a check's output shown inline; the rest stays in the artifact. */
const CHECK_DISPLAY_BYTES = 50 * 1024;

export interface NamedCheckDefinition {
  /** Absolute executable path, or a basename resolved only via host-supplied env PATH. */
  readonly file: string;
  readonly args: readonly string[];
  /** Default: the tool's directory. A relative path resolves against that directory (the worktree in a worktree session), not the process's. */
  readonly cwd?: string;
  /** Exact env allow-list (never inherits process.env unless host copies values in). */
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  /** A machine-readable report the check produces, returned as `metadata.report` with a failure list in the text. */
  readonly report?: CheckReportDefinition;
}

export interface CodingCheckToolOptions {
  readonly executionPolicy?: ExecutionPolicy;
  readonly checks: Readonly<Record<string, NamedCheckDefinition>>;
  readonly maxConcurrency?: number;
  readonly maxDiagnosticLines?: number;
  readonly maxOutputBytes?: number;
  readonly defaultTimeoutMs?: number;
}

function errorResult(toolCallId: string, message: string): ToolResult {
  return {
    toolCallId,
    name: "coding_check",
    content: [{ type: "text", text: message }],
    error: { message },
  };
}

function validateCheckMap(checks: Readonly<Record<string, NamedCheckDefinition>>, cwd: string): ReadonlyMap<string, NamedCheckDefinition> {
  const names = Object.keys(checks);
  if (names.length < 1) throw new Error("checks must declare at least one named command");
  validateCodingLimit("checkNames", names.length);
  const map = new Map<string, NamedCheckDefinition>();
  for (const name of names) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) {
      throw new Error(`invalid check name: ${name}`);
    }
    const def = checks[name]!;
    if (!def || typeof def.file !== "string" || def.file.length === 0) {
      throw new Error(`check ${name} requires a non-empty file`);
    }
    if (!Array.isArray(def.args) || def.args.some((a) => typeof a !== "string" || a.includes("\0"))) {
      throw new Error(`check ${name} args must be strings without NUL`);
    }
    // A relative cwd belongs to this tool set's directory, so a session in a worktree runs (and reports) there.
    const checkCwd = resolve(cwd, def.cwd ?? ".");
    if (def.report !== undefined) validateCheckReport(name, def.report, checkCwd);
    map.set(name, { ...def, cwd: checkCwd });
  }
  return map;
}

async function runNamedCheck(
  def: NamedCheckDefinition,
  cwd: string,
  options: {
    signal?: AbortSignal;
    timeoutMs: number;
    maxLines: number;
    maxBytes: number;
    onStdout?: (chunk: Buffer) => void;
  },
): Promise<{ exitCode: number | null; output: string; timedOut: boolean; aborted: boolean }> {
  if (options.signal?.aborted) {
    return { exitCode: null, output: "", timedOut: false, aborted: true };
  }

  const displayBytes = Math.min(CHECK_DISPLAY_BYTES, options.maxBytes);
  const accumulator = new OutputAccumulator({
    maxLines: options.maxLines,
    maxBytes: displayBytes,
    maxTotalOutputBytes: options.maxBytes,
    tempFilePrefix: "prism-check",
  });

  return await new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let child: ChildProcessByStdio<null, Readable, Readable>;
    let timer: NodeJS.Timeout | undefined;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      accumulator.finish();
      const snap = accumulator.snapshot({ persistIfTruncated: false });
      // Cleanup waits for queued spill writes, so the file is removed after it is created, not before.
      void accumulator.cleanupTempFile().catch(ignore("unpersisted check spill file removal is best effort"));
      resolve({
        exitCode,
        output: snap.content,
        timedOut,
        aborted,
      });
    };

    const onAbort = () => {
      aborted = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch (error) {
          ignore("the check child already exited; nothing is left to kill")(error);
        }
      }
    };

    try {
      const env = { PATH: "/usr/bin:/bin", LANG: "C", ...(def.env ?? {}) };
      child = spawn(def.file, [...def.args], {
        cwd: def.cwd ?? cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    child.stdout.on("data", (chunk: Buffer) => {
      accumulator.append(chunk);
      options.onStdout?.(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => accumulator.append(chunk));
    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on("close", (code) => finish(code));

    timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, options.timeoutMs);

    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

type CheckRunOptions = Omit<Parameters<typeof runNamedCheck>[2], "onStdout">;

/** Run the check and, when the host declared a report, read it. A run that was cut short has no report. */
async function runReportedCheck(def: NamedCheckDefinition, cwd: string, options: CheckRunOptions) {
  const definition = def.report;
  if (definition === undefined) return { result: await runNamedCheck(def, cwd, options), reported: undefined };
  const checkCwd = resolve(def.cwd ?? cwd);

  if (definition.path === undefined) {
    const chunks: Buffer[] = [];
    let kept = 0;
    let stdoutTruncated = false;
    const onStdout = (chunk: Buffer) => {
      const part = chunk.subarray(0, MAX_CHECK_REPORT_BYTES - kept);
      if (part.length < chunk.length) stdoutTruncated = true;
      if (part.length === 0) return;
      kept += part.length;
      chunks.push(part);
    };
    const result = await runNamedCheck(def, cwd, { ...options, onStdout });
    if (result.aborted || result.timedOut) return { result, reported: undefined };
    const stdout = Buffer.concat(chunks).toString("utf8");
    return { result, reported: await readCheckReport(definition, { cwd, checkCwd, stdout, stdoutTruncated }) };
  }

  const path = resolve(checkCwd, definition.path);
  // One run at a time per report file, from its deletion to its read, or two runs would mix their reports.
  return queueMutation(path, async () => {
    const fresh = options.signal?.aborted === true || (await deleteStaleReport(path, checkCwd));
    const result = await runNamedCheck(def, cwd, options);
    if (result.aborted || result.timedOut) return { result, reported: undefined };
    if (!fresh) return { result, reported: { reportError: "report_invalid" as const } };
    return { result, reported: await readCheckReport(definition, { cwd, checkCwd, stdout: "", stdoutTruncated: false }) };
  });
}

/**
 * Create the `coding_check` tool. Model may only select a declared name — never
 * executable path or arguments.
 */
export function createCodingCheckTool(cwd: string, options: CodingCheckToolOptions): ToolDefinition {
  const checks = validateCheckMap(options.checks, cwd);
  const maxConcurrency = validateCodingLimit("maxConcurrency", options.maxConcurrency ?? DEFAULT_MAX_CHECK_CONCURRENCY);
  const maxDiagnosticLines = validateCodingLimit("maxDiagnosticLines", options.maxDiagnosticLines ?? DEFAULT_MAX_CHECK_DIAGNOSTIC_LINES);
  const maxOutputBytes = validateCodingLimit("maxOutputBytes", options.maxOutputBytes ?? DEFAULT_MAX_CHECK_OUTPUT_BYTES);
  const defaultTimeoutMs = validateCodingLimit("defaultTimeoutMs", options.defaultTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS);
  const semaphore = new Semaphore(maxConcurrency);
  const names = [...checks.keys()].sort();

  return {
    name: "coding_check",
    effect: CODING_UNSUPPORTED_EFFECT,
    effects: ["execute"],
    description: `Run a host-declared named check. Allowed names: ${names.join(", ")}. The model cannot choose executables or arguments.`,
    exclusive: true,
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Declared check name",
          enum: names,
        },
      },
      required: ["name"],
      additionalProperties: false,
    } as JsonObject,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const toolCallId = context.toolCallId;
      if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");
      const name = typeof args.name === "string" ? args.name : "";
      const def = checks.get(name);
      if (!def) return errorResult(toolCallId, `unknown check name: ${name}`);

      if (!isAbsolute(def.file) && !(def.env && typeof def.env.PATH === "string")) {
        return errorResult(toolCallId, `check ${name} file must be absolute unless env.PATH is explicitly provided`);
      }

      const timeoutMs = validateCodingLimit("timeoutMs", def.timeoutMs ?? defaultTimeoutMs);

      const policyCheck = await enforceExecutionPolicy(
        options.executionPolicy,
        {
          kind: "check",
          operation: name,
          paths: [def.cwd ?? cwd],
          risk: "medium",
          metadata: {
            checkName: name,
            file: def.file,
            args: def.args,
            sessionId: context.sessionId,
            runId: context.runId,
            signal: context.signal,
          },
        },
        toolCallId,
        "coding_check",
      );
      if (!policyCheck.allowed) return policyCheck.result;

      await semaphore.acquire();
      try {
        const { result, reported } = await runReportedCheck(def, cwd, {
          signal: context.signal,
          timeoutMs,
          maxLines: maxDiagnosticLines,
          maxBytes: maxOutputBytes,
        });
        if (result.aborted) return errorResult(toolCallId, "Operation aborted");
        if (result.timedOut) {
          return {
            toolCallId,
            name: "coding_check",
            content: [{ type: "text", text: `${result.output}\n[check timed out]`.trim() }],
            error: { message: `check ${name} timed out` },
            metadata: { name, exitCode: result.exitCode, timedOut: true },
          };
        }
        const { note, ...reportMetadata }: { readonly note?: string; readonly [key: string]: unknown } = reported ?? {};
        const footer = `${note === undefined ? "" : `\n${note}`}${result.exitCode === 0 ? "" : `\n[check exited with code ${result.exitCode}]`}`;
        const text = `${result.output}${footer}`.trim() || `(check ${name} produced no output)`;
        return {
          toolCallId,
          name: "coding_check",
          content: [
            {
              type: "text",
              text: reported !== undefined && "report" in reported ? `${formatCheckReport(reported.report)}\n\n${text}` : text,
            },
          ],
          metadata: {
            name,
            exitCode: result.exitCode,
            summary: result.exitCode === 0 ? "passed" : `failed (${result.exitCode})`,
            ...reportMetadata,
          },
        };
      } catch (error) {
        // A spawn in a missing directory fails with an ENOENT that names the executable.
        const missingCwd =
          (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" &&
          (await access(def.cwd ?? cwd).then(
            () => false,
            () => true,
          ));
        const message = missingCwd ? `check ${name} cwd does not exist: ${def.cwd ?? cwd}` : errorMessage(error);
        return errorResult(toolCallId, message);
      } finally {
        semaphore.release();
      }
    },
  };
}
