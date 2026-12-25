/**
 * The per-session serial action queue (plan 264 Task 12): `maxQueuedActions`, a deadline per action
 * (plan 250 Task 7), the policy-violation checks around each action, the dialog notice on results and
 * errors, and the dialog answer that bypasses the queue.
 */
import type { BrowserSession } from "./actions/types.js";
import { withDeadline } from "./deadline.js";
import { BrowserError, foreignErrorText, rememberDialog, rememberPageUrl } from "./errors.js";
import type { ResolvedBrowserLimits } from "./limits.js";
import { UNROUTED_SOCKET_VIOLATION } from "./page-registry.js";
import type { BrowserActRequest, BrowserDialogInfo } from "./types.js";

export interface ActionQueueOptions {
  readonly limits: ResolvedBrowserLimits;
  /** The session's active page URL, recorded on a failed action's error. */
  readonly activePageUrl: (session: BrowserSession) => string | undefined;
}

export interface ActionQueue {
  /**
   * Runs `work` after every earlier action of the session. Each action gets a deadline of its own
   * `timeoutMs` plus `closeGraceMs`, counted from when it starts and leaving out host approval time;
   * past it the action fails and the queue moves on. Results and errors carry the dialog notice.
   */
  enqueue<T extends object>(
    session: BrowserSession,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    work: () => Promise<T>,
  ): Promise<T>;
  /** Runs a dialog answer outside the queue: the dialog blocks the page and so every queued action. */
  answerDialog<T>(session: BrowserSession, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T>;
  /** The deadline for one queued action: its own Playwright timeout. */
  actTimeoutMs(request: BrowserActRequest): number;
}

export function createActionQueue(options: ActionQueueOptions): ActionQueue {
  const { limits, activePageUrl } = options;
  return {
    enqueue,
    answerDialog(session, signal, work) {
      session.lastUsedAt = Date.now();
      const budget = limits.actionTimeoutMs + limits.closeGraceMs;
      return withDeadline(work(), budget, signal, (reason) =>
        reason === "abort"
          ? new BrowserError("ERR_PRISM_BROWSER", "Operation aborted")
          : new BrowserError("ERR_PRISM_BROWSER_TIMEOUT", `the dialog answer did not settle within ${budget} ms`),
      ).then(
        (result) => session.secrets.scrubValue(result),
        (error: unknown) => {
          throw scrubError(session, error);
        },
      );
    },
    actTimeoutMs(request) {
      if (request.action === "navigate" || request.action === "back" || request.action === "forward") return limits.navigationTimeoutMs;
      if (request.action === "wait") return limits.waitTimeoutMs;
      return limits.actionTimeoutMs;
    },
  };

  async function enqueue<T extends object>(
    session: BrowserSession,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    work: () => Promise<T>,
  ): Promise<T> {
    if (session.queued >= limits.maxQueuedActions) {
      throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", `maxQueuedActions ${limits.maxQueuedActions} exceeded`);
    }
    session.queued += 1;
    session.lastUsedAt = Date.now();
    const budget = timeoutMs + limits.closeGraceMs;
    const run = session.queue.then(async () => {
      throwIfAborted(signal);
      const startedAt = Date.now();
      const hostWaitAtStart = session.hostWaitMs;
      const remaining = () => (session.hostWaits > 0 ? budget : startedAt + budget + (session.hostWaitMs - hostWaitAtStart) - Date.now());
      const body = async (): Promise<T> => {
        // A page closed for a policy violation is replaced outside the queue; wait so the action sees the new page.
        if (session.policyClose) await session.policyClose;
        throwPolicyViolation(session);
        const result = await work();
        throwPolicyViolation(session);
        return result;
      };
      try {
        const result = await withDeadline(body(), remaining, signal, (reason) =>
          reason === "abort"
            ? new BrowserError("ERR_PRISM_BROWSER", "Operation aborted")
            : new BrowserError("ERR_PRISM_BROWSER_TIMEOUT", `the action did not settle within ${budget} ms`),
        );
        return withDialogNotice(session, session.secrets.scrubValue(result));
      } catch (error) {
        throwPolicyViolation(session);
        const reported = scrubError(session, dialogTimeoutError(session, error));
        const url = activePageUrl(session);
        rememberPageUrl(reported, url === undefined ? undefined : session.secrets.scrub(url));
        rememberDialog(reported, takeDialogNotice(session));
        throw reported;
      }
    });
    session.queue = run.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await run;
    } finally {
      session.queued = Math.max(0, session.queued - 1);
      session.lastUsedAt = Date.now();
    }
  }
}

/** Adds the dialog notice to a result; an auto-dismissed notice is reported once. */
function withDialogNotice<T extends object>(session: BrowserSession, result: T): T {
  const dialog = takeDialogNotice(session);
  return dialog === undefined ? result : { ...result, dialog };
}

function takeDialogNotice(session: BrowserSession): BrowserDialogInfo | undefined {
  const dialog = session.dialogNotice;
  if (dialog?.autoDismissed) session.dialogNotice = undefined;
  return dialog;
}

/** A timeout while a dialog is open is the dialog's doing: say so, and keep the original text as detail. */
function dialogTimeoutError(session: BrowserSession, error: unknown): unknown {
  const dialog = session.dialogNotice;
  if (dialog === undefined || dialog.autoDismissed || !isTimeoutError(error)) return error;
  const detail = error instanceof BrowserError ? (error.detail ?? error.message) : foreignErrorText(error);
  return new BrowserError("ERR_PRISM_BROWSER_TIMEOUT", `a ${dialog.type} dialog is open; answer it with browser_act dialog`, detail);
}

/** Playwright quotes elements and their text, and a page can quote anything: a filled secret is taken out here. */
function scrubError(session: BrowserSession, error: unknown): unknown {
  const { secrets } = session;
  if (secrets.size === 0) return error;
  const clean = (text: string) => withoutCutLines(secrets.scrub(text));
  if (error instanceof BrowserError) {
    return new BrowserError(error.code, secrets.scrub(error.message), error.detail === undefined ? undefined : clean(error.detail));
  }
  const scrubbed = new Error(clean(foreignErrorText(error)));
  // The name tells a timeout from other failures.
  if (error instanceof Error) scrubbed.name = error.name;
  return scrubbed;
}

/** Playwright cuts an element's text at 50 characters: the start of a longer secret would be left, and match nothing. */
function withoutCutLines(text: string): string {
  // `>\u2026` is its sign for child elements and stands for no text.
  return text.replace(/^.*[^>\u2026]\u2026.*$/gmu, "[a line was cut and may hold a secret; left out]");
}

function throwPolicyViolation(session: BrowserSession): void {
  const violation = session.policyViolation;
  if (violation === undefined) return;
  session.policyViolation = undefined;
  // Hop reasons can quote a page-chosen URL, so only the fixed socket text is passed through.
  throw new BrowserError(
    "ERR_PRISM_BROWSER_POLICY",
    violation === UNROUTED_SOCKET_VIOLATION ? UNROUTED_SOCKET_VIOLATION : "navigation reached a denied destination",
  );
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof BrowserError) return error.code === "ERR_PRISM_BROWSER_TIMEOUT";
  return error instanceof Error && (error.name === "TimeoutError" || /Timeout \d+ms exceeded/u.test(error.message));
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new BrowserError("ERR_PRISM_BROWSER", "Operation aborted");
  }
}
