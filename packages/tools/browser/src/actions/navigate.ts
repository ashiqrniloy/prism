import { BrowserError } from "../errors.js";
import type { BrowserActRequest, BrowserActResult } from "../types.js";
import type { ActionContext, BrowserSession } from "./types.js";

export async function navigate(
  ctx: ActionContext,
  session: BrowserSession,
  request: BrowserActRequest,
  signal: AbortSignal | undefined,
): Promise<BrowserActResult> {
  const url = request.url;
  if (typeof url !== "string" || !url) {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "navigate requires url");
  }
  ctx.assertInputBytes(url);
  await ctx.navigateActive(session, url, signal, { pageId: request.pageId, chargeAction: true });
  const page = ctx.resolvePage(session, request.pageId);
  return ctx.resultFor(session, "navigate", page);
}
