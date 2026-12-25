import { captureBoundedScreenshot, resolveScreenshotOptions } from "../screenshot.js";
import type { BrowserActRequest, BrowserActResult } from "../types.js";
import type { ActionContext, BrowserSession } from "./types.js";

export async function screenshot(
  ctx: ActionContext,
  session: BrowserSession,
  request: BrowserActRequest,
  signal: AbortSignal | undefined,
): Promise<BrowserActResult> {
  const options = resolveScreenshotOptions(request, ctx.screenshotDefaults);
  const page = ctx.resolvePage(session, request.pageId);
  ctx.chargeAction(session);
  await ctx.maybeSideEffect(session, "screenshot", { pageId: page.pageId, url: ctx.safeUrl(session, page.page) });
  const shot = await captureBoundedScreenshot({
    ...options,
    page: page.page,
    cdp: () => ctx.pageCdpIfAny(session, page),
    limits: ctx.limits,
    budget: session.screenshotBudget,
    fullPage: request.fullPage,
    clip: request.clip ? { ...request.clip } : undefined,
    signal,
  });
  return {
    ...ctx.resultFor(session, "screenshot", page),
    screenshotBytes: shot.bytes,
    image: shot.image,
  };
}
