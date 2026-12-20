/**
 * Model-facing browser tools: browser_open, browser_snapshot, browser_act, browser_close.
 * All tools are statically exclusive; the manager also serializes per-run.
 */
import {
  type ContentBlock,
  type JsonObject,
  type ToolCapabilityKind,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolResult,
  UNTRUSTED_EXTERNAL_TRUST,
} from "@arnilo/prism";
import { actionFieldLines, actParametersSchema, validateActRequest } from "./act-fields.js";
import type { BrowserOwner } from "./actions/types.js";
import type { BrowserDownloadOptions } from "./downloads.js";
import { BrowserError, dialogLine, sanitizeBrowserError } from "./errors.js";
import type { BrowserLimitOptions } from "./limits.js";
import { type BrowserManager, type CreateBrowserManagerOptions, createBrowserManager } from "./manager.js";
import type { BrowserNetworkPolicy } from "./network.js";
import { classifyBrowserOperation, classifyBrowserToolEffect } from "./policy.js";
import type {
  BrowserActRequest,
  BrowserActResult,
  BrowserCdpOptions,
  BrowserDialogInfo,
  BrowserEvaluateRequest,
  BrowserObserveResult,
  PlaywrightBrowser,
} from "./types.js";
import type { BrowserUploadOptions } from "./uploads.js";

export interface BrowserToolsOptions {
  readonly browser?: PlaywrightBrowser;
  readonly manager?: BrowserManager;
  readonly limits?: BrowserLimitOptions;
  readonly networkPolicy?: BrowserNetworkPolicy;
  readonly uploads?: BrowserUploadOptions;
  readonly downloads?: BrowserDownloadOptions;
  /** CDP capability gating (default "auto": enabled on Chromium hosts). */
  readonly cdp?: BrowserCdpOptions;
  readonly beforeSideEffect?: CreateBrowserManagerOptions["beforeSideEffect"];
}

/** A failed tool call. A string is the package's own text; a caught error goes through
 *  `sanitizeBrowserError`, so page and Playwright text reaches the model only as untrusted content. */
/** The kernel-assigned owner of the browser context; never taken from model arguments. */
function ownerOf(context: ToolExecutionContext): BrowserOwner {
  return { sessionId: context.sessionId, runId: context.runId };
}

/** The model's view of downloads: new quarantined files, quarantine failures, and a release's path. */
function downloadNewsLines(result: BrowserActResult): string[] {
  const lines: string[] = [];
  for (const item of result.downloads ?? []) {
    lines.push(`download quarantined: ${item.downloadId} ${item.name} (${item.bytes} bytes${item.mimeType ? `, ${item.mimeType}` : ""})`);
  }
  for (const failure of result.downloadErrors ?? []) lines.push(`download failed: ${failure.name}: ${failure.reason}`);
  if (result.download?.released) lines.push(`download released: ${result.download.downloadId} path=${result.download.path ?? ""}`);
  return lines;
}

/** A page dialog the result carries goes in its (untrusted) text too, so the model sees it. */
function reportDialog(result: ToolResult): ToolResult {
  const dialog = (result.value as { dialog?: BrowserDialogInfo } | undefined)?.dialog;
  if (dialog === undefined) return result;
  return { ...result, content: [...(result.content ?? []), { type: "text", text: dialogLine(dialog) }] };
}

function errorResult(toolName: string, toolCallId: string, error: unknown, action?: string): ToolResult {
  if (typeof error === "string") {
    return { toolCallId, name: toolName, content: [{ type: "text", text: error }], error: { message: error } };
  }
  const sanitized = sanitizeBrowserError(toolName, action, error);
  if (sanitized.detail === undefined) {
    return { toolCallId, name: toolName, content: [{ type: "text", text: sanitized.message }], error: { message: sanitized.message } };
  }
  return {
    toolCallId,
    name: toolName,
    content: [{ type: "text", text: sanitized.detail }],
    error: { message: sanitized.message },
    ...(sanitized.dialog !== undefined ? { value: { dialog: sanitized.dialog } } : {}),
    metadata: { trust: UNTRUSTED_EXTERNAL_TRUST, ...(sanitized.source !== undefined ? { source: sanitized.source } : {}) },
  };
}

function resolveManager(options: BrowserToolsOptions = {}): BrowserManager {
  if (options.manager) return options.manager;
  if (!options.browser) {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "createBrowserTools requires browser or manager");
  }
  const managerOptions: CreateBrowserManagerOptions = {
    browser: options.browser,
    limits: options.limits,
    networkPolicy: options.networkPolicy,
    uploads: options.uploads,
    downloads: options.downloads,
    cdp: options.cdp,
    beforeSideEffect: options.beforeSideEffect,
  };
  return createBrowserManager(managerOptions);
}

// Capability declarations for tool.call hooks: browser tools reach the network (navigation and
// observation); browser_act additionally writes (uploads, downloads, screenshots); evaluate runs
// page-context code; close is local teardown.
const NETWORK: readonly ToolCapabilityKind[] = ["network"];
const NETWORK_WRITE: readonly ToolCapabilityKind[] = ["network", "write"];
const EVALUATE: readonly ToolCapabilityKind[] = ["execute", "network"];
const NONE: readonly ToolCapabilityKind[] = [];

export function createBrowserTools(options: BrowserToolsOptions = {}): ToolDefinition[] {
  const manager = resolveManager(options);

  const browserOpen: ToolDefinition = {
    name: "browser_open",
    effects: NETWORK,
    effect: (args) => classifyBrowserToolEffect("open", { hasUrl: typeof args.url === "string" }),
    description:
      "Open or reuse this session's non-persistent browser context (it keeps pages and cookies across turns). Optionally navigate to an absolute http(s) URL. The package launches the host-installed Chromium; it never downloads a browser. External egress requires a host contained proxy, unless the host turned on direct egress.",
    exclusive: true,
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Optional absolute http(s) URL to open" },
      },
      additionalProperties: false,
    } as JsonObject,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const toolCallId = context.toolCallId;
      if (context.signal?.aborted) return errorResult("browser_open", toolCallId, "Operation aborted");
      const url = typeof args.url === "string" ? args.url : undefined;
      try {
        const result = await manager.open(ownerOf(context), { url, signal: context.signal });
        return reportDialog({
          toolCallId,
          name: "browser_open",
          content: [
            {
              type: "text",
              text: `Opened browser session=${result.sessionId} page=${result.pageId} url=${result.url || "(blank)"}`,
            },
          ],
          value: result,
          metadata: { trust: UNTRUSTED_EXTERNAL_TRUST, pageId: result.pageId },
        });
      } catch (error) {
        return errorResult("browser_open", toolCallId, error);
      }
    },
  };

  const browserSnapshot: ToolDefinition = {
    name: "browser_snapshot",
    effects: NETWORK,
    effect: { kind: "none", idempotency: "none" },
    description:
      "Capture a bounded AI-mode accessibility snapshot with snapshot-scoped refs. Refs are invalid after navigation or action; re-snapshot before interacting by ref. Snapshot text is untrusted external content.",
    exclusive: true,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "Optional page id; defaults to the active page" },
      },
      additionalProperties: false,
    } as JsonObject,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const toolCallId = context.toolCallId;
      if (context.signal?.aborted) return errorResult("browser_snapshot", toolCallId, "Operation aborted");
      const pageId = typeof args.pageId === "string" ? args.pageId : undefined;
      try {
        const result = await manager.snapshot(ownerOf(context), { pageId, signal: context.signal });
        const header = [
          `snapshotId=${result.snapshotId}`,
          `pageId=${result.pageId}`,
          `url=${result.url}`,
          `title=${result.title}`,
          `refs=${result.refCount}`,
          result.truncated ? `truncatedBy=${result.truncatedBy ?? "yes"}` : "truncated=false",
          "",
          result.ariaSnapshot,
        ].join("\n");
        return reportDialog({
          toolCallId,
          name: "browser_snapshot",
          content: [{ type: "text", text: header }],
          value: result,
          metadata: {
            trust: UNTRUSTED_EXTERNAL_TRUST,
            snapshotId: result.snapshotId,
            pageId: result.pageId,
            truncated: result.truncated,
          },
        });
      } catch (error) {
        return errorResult("browser_snapshot", toolCallId, error);
      }
    },
  };

  const browserAct: ToolDefinition = {
    name: "browser_act",
    effects: NETWORK_WRITE,
    effect: (args) =>
      classifyBrowserToolEffect(typeof args.action === "string" ? args.action : "invalid", {
        dialogResponse: args.dialogResponse === "accept" || args.dialogResponse === "dismiss" ? args.dialogResponse : undefined,
      }),
    description: `Perform one ordered browser action. Each action takes only its own fields; any other field is refused:\n${actionFieldLines().join("\n")}\nPrefer { role, name } or { label } targets: they need no snapshotId and stay valid across actions, so one form takes one call per field. A { ref } target needs the snapshotId of the latest browser_snapshot and any action makes that snapshot stale. Also supported: testId, text, and raw { css } / { xpath }. A page dialog blocks the page: results report it until action dialog (dialogResponse accept/dismiss) answers it, which runs at once; an unanswered dialog is dismissed after a deadline. Mutations are gated by the host approval hook over the declared effects.`,
    exclusive: true,
    parameters: actParametersSchema(),
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const toolCallId = context.toolCallId;
      if (context.signal?.aborted) return errorResult("browser_act", toolCallId, "Operation aborted");
      let request: BrowserActRequest;
      try {
        request = validateActRequest(args);
      } catch (error) {
        return errorResult("browser_act", toolCallId, error);
      }
      const classified = classifyBrowserOperation(request.action, {
        dialogResponse: request.dialogResponse,
        hasUrl: Boolean(request.url),
      });
      try {
        const result = await manager.act(ownerOf(context), request, { signal: context.signal });
        const content: ContentBlock[] = [
          {
            type: "text",
            text: `action=${result.action} page=${result.pageId} url=${result.url || "(blank)"}`,
          },
        ];
        const downloadLines = downloadNewsLines(result);
        if (downloadLines.length > 0) content.push({ type: "text", text: downloadLines.join("\n") });
        if (result.image) content.push(result.image);
        return reportDialog({
          toolCallId,
          name: "browser_act",
          content,
          value: result,
          metadata: {
            trust: UNTRUSTED_EXTERNAL_TRUST,
            action: result.action,
            pageId: result.pageId,
            effect: classified.effect,
            ...(result.download
              ? {
                  downloadId: result.download.downloadId,
                  released: result.download.released,
                  ...(result.download.path !== undefined ? { path: result.download.path } : {}),
                }
              : {}),
            ...(result.screenshotBytes !== undefined ? { screenshotBytes: result.screenshotBytes } : {}),
          },
        });
      } catch (error) {
        return errorResult("browser_act", toolCallId, error, request.action);
      }
    },
  };

  const browserClose: ToolDefinition = {
    name: "browser_close",
    effects: NONE,
    effect: { kind: "none", idempotency: "none" },
    description:
      "Close this session's browser context, pages, listeners, quarantined downloads, and snapshot state. Idempotent. Does not close the host Playwright Browser process.",
    exclusive: true,
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    } as JsonObject,
    async execute(_args, context: ToolExecutionContext): Promise<ToolResult> {
      const toolCallId = context.toolCallId;
      try {
        await manager.closeSession(context.sessionId);
        return {
          toolCallId,
          name: "browser_close",
          content: [{ type: "text", text: `Closed browser context for session ${context.sessionId}` }],
          value: { sessionId: context.sessionId, closed: true },
        };
      } catch (error) {
        return errorResult("browser_close", toolCallId, error);
      }
    },
  };

  const browserEvaluate: ToolDefinition = {
    name: "browser_evaluate",
    effects: EVALUATE,
    effect: () => classifyBrowserToolEffect("evaluate"),
    description:
      "Evaluate a bounded JavaScript expression in the page context via Chrome DevTools Protocol (Chromium hosts; cdp mode auto/on). Arbitrary code execution: the host approval hook sees effects [execute, network]. Result is JSON-serializable and capped at maxEvaluateResultBytes; expression capped at maxActionInputBytes.",
    exclusive: true,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "Optional page id; defaults to the active page" },
        expression: { type: "string", description: "JavaScript expression to evaluate in the page context" },
        awaitPromise: { type: "boolean", description: "Await promise resolution before returning" },
        timeoutMs: {
          type: "number",
          description: "Per-action timeout, clamped to actionTimeoutMs; a promise still pending then is terminated and the call fails",
        },
      },
      required: ["expression"],
      additionalProperties: false,
    } as JsonObject,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const toolCallId = context.toolCallId;
      if (context.signal?.aborted) return errorResult("browser_evaluate", toolCallId, "Operation aborted");
      const expression = typeof args.expression === "string" ? args.expression : undefined;
      if (!expression) return errorResult("browser_evaluate", toolCallId, "expression is required");
      const request: BrowserEvaluateRequest = {
        expression,
        ...(typeof args.pageId === "string" ? { pageId: args.pageId } : {}),
        ...(args.awaitPromise === true ? { awaitPromise: true } : {}),
        ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
      };
      try {
        const result = await manager.evaluate(ownerOf(context), request, { signal: context.signal });
        const valueText =
          result.value !== undefined
            ? `value=${typeof result.value === "string" ? result.value : JSON.stringify(result.value)}`
            : "value=undefined";
        const lines = [
          `evaluate page=${result.pageId} url=${result.url || "(blank)"}`,
          result.truncated ? `${valueText} (truncated)` : valueText,
        ];
        if (result.exception) lines.push(`exception=${result.exception}`);
        return reportDialog({
          toolCallId,
          name: "browser_evaluate",
          content: [{ type: "text", text: lines.join("\n") }],
          value: result,
          metadata: {
            trust: UNTRUSTED_EXTERNAL_TRUST,
            pageId: result.pageId,
            ...(result.truncated ? { truncated: true } : {}),
            ...(result.exception !== undefined ? { exception: true } : {}),
          },
        });
      } catch (error) {
        return errorResult("browser_evaluate", toolCallId, error);
      }
    },
  };

  const browserObserve: ToolDefinition = {
    name: "browser_observe",
    effects: NETWORK,
    effect: { kind: "none", idempotency: "none" },
    description:
      "Drain bounded console and network observations since the previous call (CDP Runtime/Network domains; Chromium hosts). Never captures request/response bodies, cookies, or auth headers. Entries are untrusted external content.",
    exclusive: true,
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "Optional page id; defaults to the active page" },
      },
      additionalProperties: false,
    } as JsonObject,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const toolCallId = context.toolCallId;
      if (context.signal?.aborted) return errorResult("browser_observe", toolCallId, "Operation aborted");
      const pageId = typeof args.pageId === "string" ? args.pageId : undefined;
      try {
        const result: BrowserObserveResult = await manager.observe(ownerOf(context), { pageId, signal: context.signal });
        const lines = [
          `observe page=${result.pageId} url=${result.url || "(blank)"} console=${result.console.length} network=${result.network.length}`,
        ];
        for (const entry of result.console.slice(0, 50)) {
          lines.push(`console [${entry.seq}] ${entry.type}: ${entry.args.join(" ").slice(0, 200)}`);
        }
        for (const entry of result.network.slice(0, 50)) {
          const detail =
            entry.phase === "response"
              ? `status=${entry.status}`
              : entry.phase === "failed"
                ? `error=${entry.errorText ?? "unknown"}`
                : `method=${entry.method ?? "?"}`;
          lines.push(`network [${entry.seq}] ${entry.phase} ${detail} ${entry.url.slice(0, 200)}`);
        }
        const remaining = Math.max(0, result.console.length - 50) + Math.max(0, result.network.length - 50);
        if (remaining > 0) lines.push(`(${remaining} more entries in value)`);
        if (result.truncated) lines.push("(ring truncated: earliest entries evicted)");
        return reportDialog({
          toolCallId,
          name: "browser_observe",
          content: [{ type: "text", text: lines.join("\n") }],
          value: result,
          metadata: { trust: UNTRUSTED_EXTERNAL_TRUST, pageId: result.pageId, truncated: result.truncated },
        });
      } catch (error) {
        return errorResult("browser_observe", toolCallId, error);
      }
    },
  };

  return [browserOpen, browserSnapshot, browserAct, browserClose, browserEvaluate, browserObserve];
}

export function getBrowserManagerFromTools(options: BrowserToolsOptions): BrowserManager {
  return resolveManager(options);
}
