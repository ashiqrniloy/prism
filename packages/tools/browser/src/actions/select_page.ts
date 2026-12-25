import { BrowserError } from "../errors.js";
import type { BrowserActRequest, BrowserActResult } from "../types.js";
import type { ActionContext, BrowserSession } from "./types.js";

export async function selectPage(ctx: ActionContext, session: BrowserSession, request: BrowserActRequest): Promise<BrowserActResult> {
  const id = request.pageId;
  if (typeof id !== "string" || !id) {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "select_page requires pageId");
  }
  const page = session.pages.get(id);
  if (!page || page.closed) {
    throw new BrowserError("ERR_PRISM_BROWSER_STATE", `Unknown or closed pageId ${id}`);
  }
  ctx.chargeAction(session);
  await ctx.maybeSideEffect(session, "select_page", {
    pageId: id,
    pageKind: page.kind,
  });
  session.activePageId = id;
  // Marks it as used, for close_page.
  ctx.resolvePage(session, id);
  return ctx.resultFor(session, "select_page", page);
}

/** Closes one page. The last open one stays: `browser_close` ends the whole context. */
export async function closePage(ctx: ActionContext, session: BrowserSession, request: BrowserActRequest): Promise<BrowserActResult> {
  const page = ctx.resolvePage(session, request.pageId);
  if ([...session.pages.values()].filter((entry) => !entry.closed).length <= 1) {
    throw new BrowserError("ERR_PRISM_BROWSER_STATE", "close_page does not close the last open page; use browser_close");
  }
  ctx.chargeAction(session);
  await ctx.closePage(session, page);
  return { ...ctx.resultFor(session, "close_page", ctx.resolvePage(session)), closedPageId: page.pageId };
}
