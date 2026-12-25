import { BrowserError } from "../errors.js";
import type { BrowserActRequest, BrowserActResult } from "../types.js";
import type { ActionContext, ActionHandler, BrowserSession } from "./types.js";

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

export const back: ActionHandler = (ctx, session, request, signal) => moveInHistory(ctx, session, request, "back", signal);

export const forward: ActionHandler = (ctx, session, request, signal) => moveInHistory(ctx, session, request, "forward", signal);

async function moveInHistory(
  ctx: ActionContext,
  session: BrowserSession,
  request: BrowserActRequest,
  direction: "back" | "forward",
  signal: AbortSignal | undefined,
): Promise<BrowserActResult> {
  const page = ctx.resolvePage(session, request.pageId);
  const moved = await ctx.goInHistory(session, page, direction, signal);
  return { ...ctx.resultFor(session, direction, page), ...(moved ? {} : { noHistoryEntry: true }) };
}
