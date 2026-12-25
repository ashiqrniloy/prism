// Plan 264 Task 4: maxListeners is enforced, maxPages counts open pages, a crashed browser is
// relaunched on the next open, and wait/navigation stop on abort. Fake Playwright host.

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ActionContext, BrowserSession, ManagedPage } from "../actions/types.js";
import { wait } from "../actions/wait.js";
import { BrowserError } from "../errors.js";
import type { BrowserLimitOptions } from "../limits.js";
import { createBrowserManager } from "../manager.js";
import type { PlaywrightBrowser } from "../types.js";
import { FakeBrowser, type FakeContext, type FakePage } from "./fake-playwright.js";
import { waitFor } from "./wait-for.js";

const own = (id: string) => ({ sessionId: id, runId: id });
const policy = { requireContainedProxy: false } as const;

function managerFor(browser: FakeBrowser, limits: BrowserLimitOptions = {}, relaunch?: () => Promise<PlaywrightBrowser>) {
  return createBrowserManager({ browser, networkPolicy: policy, limits, ...(relaunch ? { relaunch } : {}) });
}

/** Polls the open page count until it equals `want` (popup acceptance runs on a listener). */
async function pagesUntil(read: () => Promise<number>, want: number, label: string): Promise<number> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const count = await read();
    if (count === want) return count;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label} (last ${count})`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const contextOf = (browser: FakeBrowser, index = 0) => browser.contexts[index] as unknown as FakeContext;

describe("browser limits that hold (plan 264 Task 4)", () => {
  it("max_listeners_is_enforced", async () => {
    // Context listeners: routing, page and two for navigation records (the fake has the browser-level CDP hop
    // guard, so no request listener) = 4; the main page adds 4. 7 cannot fit the main page; 8 fits it but no popup.
    const tight = new FakeBrowser();
    const refused = managerFor(tight, { maxListeners: 7 });
    try {
      await assert.rejects(refused.open(own("s1")), (error: unknown) => {
        assert.ok(error instanceof BrowserError);
        assert.equal(error.code, "ERR_PRISM_BROWSER_LIMIT");
        assert.match(error.message, /maxListeners 7 exceeded/);
        return true;
      });
      assert.equal(contextOf(tight).closed, true, "the refused context is closed");
      assert.equal(refused.hasSession("s1"), false);
    } finally {
      await refused.close();
    }

    const browser = new FakeBrowser();
    const manager = managerFor(browser, { maxListeners: 8, maxPopups: 10 });
    try {
      await manager.open(own("s2"));
      const popup = await contextOf(browser).openPopup();
      await waitFor(
        () => popup.isClosed(),
        (closed) => closed,
        "popup refused over maxListeners",
      );
      const opened = await manager.open(own("s2"));
      assert.equal(opened.pages.length, 1, "only the main page is open");
    } finally {
      await manager.close();
    }
  });

  it("closed_pages_do_not_count_against_max_pages", async () => {
    const browser = new FakeBrowser();
    const manager = managerFor(browser, { maxPages: 2, maxPopups: 10, maxListeners: 12 });
    try {
      await manager.open(own("s1"));
      const context = contextOf(browser);
      for (let round = 0; round < 3; round += 1) {
        const popup = await context.openPopup();
        const listed = await pagesUntil(async () => (await manager.open(own("s1"))).pages.length, 2, `popup ${round} accepted`);
        assert.equal(listed, 2);
        assert.equal(popup.isClosed(), false, `popup ${round} stays open: closed pages free their slot and listeners`);
        await popup.close();
        await pagesUntil(async () => (await manager.open(own("s1"))).pages.length, 1, `popup ${round} left the registry`);
      }
    } finally {
      await manager.close();
    }
  });
});

describe("a crashed browser is relaunched (plan 264 Task 4)", () => {
  it("crashed_browser_is_relaunched_on_next_open", async () => {
    const first = new FakeBrowser();
    const relaunched: FakeBrowser[] = [];
    const manager = managerFor(first, {}, async () => {
      const next = new FakeBrowser();
      relaunched.push(next);
      return next;
    });
    try {
      await manager.open(own("a"));
      await manager.open(own("b"));
      first.crash();
      await assert.rejects(manager.act(own("a"), { action: "scroll", direction: "down" }), /the browser crashed; call browser_open/);
      await assert.rejects(manager.snapshot(own("b")), /the browser crashed; call browser_open/);

      // Two concurrent opens relaunch once.
      const [a, b] = await Promise.all([manager.open(own("a")), manager.open(own("b"))]);
      assert.equal(relaunched.length, 1, "single-flight relaunch");
      assert.equal(relaunched[0]!.contexts.length, 2, "both sessions now live on the new browser");
      assert.equal(first.contexts.length, 2, "no context was created on the crashed browser");
      assert.ok(a.pageId && b.pageId);
      await manager.act(own("a"), { action: "scroll", direction: "down" });
    } finally {
      await manager.close();
    }
  });

  it("without a relaunch callback a crashed browser fails open closed", async () => {
    const browser = new FakeBrowser();
    const manager = managerFor(browser);
    try {
      await manager.open(own("a"));
      browser.crash();
      await assert.rejects(manager.open(own("a")), (error: unknown) => {
        assert.ok(error instanceof BrowserError);
        assert.equal(error.code, "ERR_PRISM_BROWSER_CLOSED");
        return true;
      });
    } finally {
      await manager.close();
    }
  });
});

describe("actions stop on abort (plan 264 Task 4)", () => {
  it("wait_stops_on_abort", async () => {
    const page = { pageId: "p1", page: {}, kind: "main", closed: false } as unknown as ManagedPage;
    const ctx = {
      limits: { waitTimeoutMs: 10_000 },
      chargeAction: () => undefined,
      resolvePage: () => page,
      throwIfAborted: (signal: AbortSignal | undefined) => {
        if (signal?.aborted) throw new BrowserError("ERR_PRISM_BROWSER", "Operation aborted");
      },
      resultFor: () => ({ action: "wait", pageId: "p1", url: "", title: "", pages: [] }),
    } as unknown as ActionContext;
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(wait(ctx, {} as BrowserSession, { action: "wait", timeoutMs: 10_000 }, controller.signal), /Operation aborted/);
    assert.ok(Date.now() - started < 1_000, "the sleep itself stopped, not after its 10 s");
  });

  it("navigation_stops_on_abort", async () => {
    const browser = new FakeBrowser();
    const manager = managerFor(browser);
    try {
      await manager.open(own("s1"), { url: "https://example.com/" });
      const context = contextOf(browser);
      const page = context.pages()[0] as unknown as FakePage;
      page.gotoHook = () => new Promise<void>(() => undefined);
      const controller = new AbortController();
      const started = Date.now();
      setTimeout(() => controller.abort(), 30);
      await assert.rejects(
        manager.act(own("s1"), { action: "navigate", url: "https://example.org/" }, { signal: controller.signal }),
        // The queue's own abort answers first; navigateActive also stops the load.
        /aborted/,
      );
      assert.ok(Date.now() - started < 1_000);
      const cdp = await waitFor(
        () => context.cdpSessions.get(page),
        (session) => session?.sent.some((sent) => sent.method === "Page.stopLoading") === true,
        "Page.stopLoading sent",
      );
      assert.ok(cdp);
      assert.equal(page.url(), "https://example.com/", "the page is left as it was");
      page.gotoHook = undefined;
      await manager.act(own("s1"), { action: "navigate", url: "https://example.org/" });
      assert.equal(page.url(), "https://example.org/", "the session stays usable");
    } finally {
      await manager.close();
    }
  });
});
