/** Where `back` and `forward` lead, asked from the browser: Playwright's `goBack` does not say it. */
import { ignore } from "@arnilo/prism/util";
import { createPageCdpSession } from "./cdp.js";
import type { PlaywrightBrowser, PlaywrightBrowserContext, PlaywrightPage } from "./types.js";

export type HistoryDirection = "back" | "forward";

/** The neighbouring entry of a page's history; `url` is undefined when there is none. */
export interface HistoryStep {
  readonly url: string | undefined;
}

/**
 * Undefined when the browser cannot tell (no CDP). Like the redirect check this is a security check and not a CDP tool,
 * so it does not depend on the `cdp` mode; it uses a session of its own.
 */
export async function readHistoryStep(
  browser: PlaywrightBrowser,
  context: PlaywrightBrowserContext,
  page: PlaywrightPage,
  direction: HistoryDirection,
): Promise<HistoryStep | undefined> {
  try {
    const cdp = await createPageCdpSession(browser, context, page);
    try {
      const history = await cdp.send<{ currentIndex?: unknown; entries?: readonly { url?: unknown }[] }>("Page.getNavigationHistory");
      if (typeof history.currentIndex !== "number" || !Array.isArray(history.entries)) return undefined;
      const entry = history.entries[history.currentIndex + (direction === "back" ? -1 : 1)];
      if (entry === undefined) return { url: undefined };
      return typeof entry.url === "string" ? { url: entry.url } : undefined;
    } finally {
      void cdp.detach?.().catch(ignore("the session dies with its page anyway"));
    }
  } catch (error) {
    ignore("without a readable history the move is checked after it, like on a browser without CDP")(error);
    return undefined;
  }
}
