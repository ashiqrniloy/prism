import { setTimeout as sleep } from "node:timers/promises";
import { clampTimeout } from "../deadline.js";
import { BrowserError } from "../errors.js";
import type { BrowserActRequest, BrowserActResult } from "../types.js";
import type { ActionContext, BrowserSession } from "./types.js";

export async function wait(
  ctx: ActionContext,
  session: BrowserSession,
  request: BrowserActRequest,
  signal: AbortSignal | undefined,
): Promise<BrowserActResult> {
  ctx.chargeAction(session);
  const page = ctx.resolvePage(session, request.pageId);
  const timeout = clampTimeout(request.timeoutMs, ctx.limits.waitTimeoutMs);
  if (typeof request.url === "string" && request.url) {
    ctx.assertInputBytes(request.url);
    if (!page.page.waitForURL) {
      throw new BrowserError("ERR_PRISM_BROWSER", "Page does not support waitForURL");
    }
    await page.page.waitForURL(request.url, { timeout });
  } else if (typeof request.text === "string" && request.text) {
    ctx.assertInputBytes(request.text);
    const locator = page.page.getByText(request.text, { exact: false });
    const start = Date.now();
    while (Date.now() - start < timeout) {
      ctx.throwIfAborted(signal);
      if ((await locator.count()) > 0) break;
      await pause(ctx, 50, signal);
    }
    if ((await locator.count()) === 0) {
      throw new BrowserError("ERR_PRISM_BROWSER", `wait text not found within ${timeout}ms`);
    }
  } else {
    await pause(ctx, Math.min(timeout, ctx.limits.waitTimeoutMs), signal);
  }
  return ctx.resultFor(session, "wait", page);
}

/** Sleeps `ms`, or stops at once with the action's abort error when `signal` aborts. */
async function pause(ctx: ActionContext, ms: number, signal: AbortSignal | undefined): Promise<void> {
  try {
    await sleep(ms, undefined, signal ? { signal } : undefined);
  } catch (error) {
    ctx.throwIfAborted(signal);
    throw error;
  }
}
