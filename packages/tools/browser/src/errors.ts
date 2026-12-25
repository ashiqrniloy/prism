/** Stable browser-package errors. Messages stay bounded and omit storage/secrets. */

import { clipWithMarker } from "./text.js";
import type { BrowserDialogInfo } from "./types.js";

export type BrowserErrorCode =
  | "ERR_PRISM_BROWSER"
  | "ERR_PRISM_BROWSER_LIMIT"
  | "ERR_PRISM_BROWSER_TIMEOUT"
  | "ERR_PRISM_BROWSER_STATE"
  | "ERR_PRISM_BROWSER_TARGET"
  | "ERR_PRISM_BROWSER_CLOSED"
  | "ERR_PRISM_BROWSER_INPUT"
  | "ERR_PRISM_BROWSER_NETWORK"
  | "ERR_PRISM_BROWSER_POLICY"
  | "ERR_PRISM_BROWSER_ARTIFACT"
  | "ERR_PRISM_BROWSER_CDP_UNAVAILABLE"
  | "ERR_PRISM_BROWSER_CDP";

export class BrowserError extends Error {
  readonly code: BrowserErrorCode;
  /** Page- or Playwright-derived text. It never goes into `message`; tool results carry it, wrapped
   *  as untrusted content, after {@link sanitizeBrowserError}. */
  readonly detail?: string;

  constructor(code: BrowserErrorCode, message: string, detail?: string) {
    super(truncateMessage(message));
    this.name = "BrowserError";
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

/** The text of a caught foreign error, for {@link BrowserError.detail}. Without ANSI codes, which would hide a secret from the scrubber. */
export function foreignErrorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(ANSI, "");
}

const MAX_ERROR_BYTES = 1_024;

function truncateMessage(message: string): string {
  return clipWithMarker(message, MAX_ERROR_BYTES);
}

const pageUrls = new WeakMap<object, string>();

/** Records the page URL an action failed on, so the error result can name its source. */
export function rememberPageUrl(error: unknown, url: string | undefined): void {
  if (url && typeof error === "object" && error !== null && !pageUrls.has(error)) pageUrls.set(error, url);
}

const pageDialogs = new WeakMap<object, BrowserDialogInfo>();

/** Records the dialog that was open (or auto-dismissed) when an action failed; the error result reports it. */
export function rememberDialog(error: unknown, dialog: BrowserDialogInfo | undefined): void {
  if (dialog && typeof error === "object" && error !== null && !pageDialogs.has(error)) pageDialogs.set(error, dialog);
}

/** The untrusted line that reports a dialog in a result's text content. */
export function dialogLine(dialog: BrowserDialogInfo): string {
  return `dialog=${dialog.type} ${dialog.autoDismissed ? "auto-dismissed" : "open (answer it with browser_act dialog)"} message=${dialog.message}`;
}

export interface SanitizedBrowserError {
  /** One line the model and logs may read: package text only, never page or Playwright text. */
  readonly message: string;
  /** Page-derived detail for the result's text content, marked untrusted; absent for package errors. */
  readonly detail?: string;
  readonly source?: string;
  /** The page dialog open (or auto-dismissed) when the action failed; its message is page text. */
  readonly dialog?: BrowserDialogInfo;
}

const CALL_LOG_LINES = 5;
// CSI and OSC escapes, then any stray ESC.
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b/gu;

/**
 * The single rule for browser tool errors. A {@link BrowserError} without `detail` is the package's
 * own text (input, limits, state, policy) and is kept. Anything else (a Playwright error, or a
 * `BrowserError` wrapping one) becomes `<tool> <action> failed: <code> (<fixed reason>)`, and its
 * text, with ANSI escapes removed and the call log cut to five lines, becomes the untrusted detail.
 */
export function sanitizeBrowserError(toolName: string, action: string | undefined, error: unknown): SanitizedBrowserError {
  const dialog = typeof error === "object" && error !== null ? pageDialogs.get(error) : undefined;
  if (error instanceof BrowserError && error.detail === undefined) {
    // A dialog message is page text: the package's line stays the message, the dialog goes in the untrusted detail.
    return dialog === undefined ? { message: error.message } : { message: error.message, detail: dialogLine(dialog), dialog };
  }
  const raw = error instanceof BrowserError ? (error.detail ?? "") : foreignErrorText(error);
  const { code, reason } =
    error instanceof BrowserError ? { code: error.code, reason: error.message } : classifyForeignError(error, raw, action);
  const label = action === undefined ? toolName : `${toolName} ${action}`;
  const source = typeof error === "object" && error !== null ? pageUrls.get(error) : undefined;
  return {
    message: truncateMessage(`${label} failed: ${code} (${reason})`),
    detail: truncateMessage(dialog === undefined ? cleanDetail(raw) : `${dialogLine(dialog)}\n${cleanDetail(raw)}`),
    ...(source !== undefined ? { source } : {}),
    ...(dialog !== undefined ? { dialog } : {}),
  };
}

function classifyForeignError(error: unknown, text: string, action: string | undefined): { code: BrowserErrorCode; reason: string } {
  if (/intercepts pointer events|element is not (?:visible|enabled|stable|editable)|element is outside of the viewport/u.test(text)) {
    return { code: "ERR_PRISM_BROWSER_TARGET", reason: `the element did not receive the ${action ?? "action"}` };
  }
  if (/strict mode violation/u.test(text)) return { code: "ERR_PRISM_BROWSER_TARGET", reason: "the target matched more than one element" };
  if ((error instanceof Error && error.name === "TimeoutError") || /Timeout \d+ms exceeded/u.test(text)) {
    return { code: "ERR_PRISM_BROWSER", reason: "the page operation timed out" };
  }
  if (/Target (?:page, context or browser )?(?:has been )?closed/iu.test(text)) {
    return { code: "ERR_PRISM_BROWSER_CLOSED", reason: "the page or browser closed" };
  }
  return { code: "ERR_PRISM_BROWSER", reason: "the page operation failed" };
}

function cleanDetail(text: string): string {
  const lines = text.replace(ANSI, "").split(/\r?\n/u);
  const logAt = lines.findIndex((line) => line.trim() === "Call log:");
  if (logAt === -1) return lines.join("\n");
  const log = lines.slice(logAt + 1).filter((line) => line.trim().length > 0);
  const kept = log.slice(0, CALL_LOG_LINES);
  const more = log.length - kept.length;
  return [...lines.slice(0, logAt + 1), ...kept, ...(more > 0 ? [`  … ${more} more call-log lines`] : [])].join("\n");
}
