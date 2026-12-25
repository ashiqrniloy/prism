/**
 * The real origin of a document. Its URL is not enough: a document shown with a CSP `sandbox` header, or in a sandboxed
 * frame, has an opaque origin under the URL of the site. Nothing that runs in the page's own JavaScript world can tell
 * either, because the page can replace `self.origin`, and even the `eval` that Playwright's `evaluate` runs through.
 * So the origin is read in an isolated world, over CDP.
 */
import { ignore } from "@arnilo/prism/util";
import { BrowserError } from "./errors.js";
import type { PlaywrightBrowserContext, PlaywrightCdpSession, PlaywrightElementHandle, PlaywrightFrame } from "./types.js";

interface CdpFrameTree {
  readonly frame: { readonly id: string; readonly url: string };
  readonly childFrames?: readonly CdpFrameTree[];
}

/**
 * True when the document that owns the element really has `origin`. A document never changes its origin and the handle
 * dies with it, so the answer holds as long as the handle does.
 *
 * CDP does not say which frame a handle belongs to. So every document at a URL of `origin`, among the frames that share
 * the element's CDP session, has to have that origin: a sandboxed one beside the element refuses it too.
 */
export async function isDocumentOf(context: PlaywrightBrowserContext, handle: PlaywrightElementHandle, origin: string): Promise<boolean> {
  const frame = await handle.ownerFrame();
  if (frame === null || urlOrigin(frame.url()) !== origin) return false;
  const cdp = await sessionOf(context, frame);
  try {
    const { frameTree } = await cdp.send<{ frameTree: CdpFrameTree }>("Page.getFrameTree");
    const frameIds = framesAt(frameTree, origin);
    for (const frameId of frameIds) {
      if ((await originInIsolatedWorld(cdp, frameId)) !== origin) return false;
    }
    return frameIds.length > 0;
  } finally {
    await cdp.detach?.().catch(ignore("the session dies with its page anyway"));
  }
}

/** The CDP session of the closest ancestor that has one: a frame in the process of its parent has none of its own. */
async function sessionOf(context: PlaywrightBrowserContext, element: PlaywrightFrame): Promise<PlaywrightCdpSession> {
  if (context.newCDPSession === undefined) throw new BrowserError("ERR_PRISM_BROWSER", "a secret fill needs a Chromium browser with CDP");
  let frame = element;
  for (;;) {
    try {
      return await context.newCDPSession(frame);
    } catch (error) {
      const parent = frame.parentFrame?.();
      // Any other failure must not end at the parent, whose session does not list this frame.
      if (!parent || !/does not have a separate CDP session/u.test(String(error))) throw error;
      frame = parent;
    }
  }
}

async function originInIsolatedWorld(cdp: PlaywrightCdpSession, frameId: string): Promise<unknown> {
  // The browser keeps one world per name and document, so repeated fills do not add up.
  const world = { frameId, worldName: "prism-origin" };
  const { executionContextId } = await cdp.send<{ executionContextId: number }>("Page.createIsolatedWorld", world);
  const question = { contextId: executionContextId, expression: "self.origin", returnByValue: true };
  return (await cdp.send<{ result?: { value?: unknown } }>("Runtime.evaluate", question)).result?.value;
}

function framesAt({ frame, childFrames = [] }: CdpFrameTree, origin: string): string[] {
  const own = urlOrigin(frame.url) === origin ? [frame.id] : [];
  return [...own, ...childFrames.flatMap((child) => framesAt(child, origin))];
}

/** Undefined for `about:`, `blob:`, `data:` and other URLs that name no site. */
function urlOrigin(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const { protocol, origin } = new URL(url);
  return protocol === "https:" || protocol === "http:" ? origin : undefined;
}
