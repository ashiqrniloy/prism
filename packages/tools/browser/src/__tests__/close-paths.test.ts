// Plan 264 Task 1: a context close honours closeGraceMs, and a close that overlaps an open()
// disposes the context that open() creates. Fake Playwright host.

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createBrowserManager } from "../manager.js";
import type { PlaywrightBrowserContext } from "../types.js";
import { FakeBrowser, type FakeContext } from "./fake-playwright.js";

const own = (id: string) => ({ sessionId: id, runId: id });
const policy = { requireContainedProxy: false } as const;

/** Resolves after `ms`; used only to observe ordering, never to wait for the code under test. */
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class HangingCloseBrowser extends FakeBrowser {
  closeCalls = 0;
  override async newContext(options?: Record<string, unknown>): Promise<PlaywrightBrowserContext> {
    const ctx = (await super.newContext(options)) as unknown as FakeContext;
    ctx.close = () => {
      this.closeCalls += 1;
      return new Promise<void>(() => undefined);
    };
    return ctx as unknown as PlaywrightBrowserContext;
  }
}

/** newContext() waits until release() is called, so a close can overlap the open. */
class GatedBrowser extends FakeBrowser {
  closeCalls = 0;
  private gate: (() => void) | undefined;
  readonly entered: Promise<void>;
  private signalEntered!: () => void;
  constructor() {
    super();
    this.entered = new Promise((resolve) => {
      this.signalEntered = resolve;
    });
  }
  private released = false;
  /** Lets the gated newContext() answer; later calls answer at once. */
  release(): void {
    this.released = true;
    this.gate?.();
  }
  override async newContext(options?: Record<string, unknown>): Promise<PlaywrightBrowserContext> {
    this.signalEntered();
    if (!this.released) {
      await new Promise<void>((resolve) => {
        this.gate = resolve;
      });
    }
    const ctx = (await super.newContext(options)) as unknown as FakeContext;
    const close = ctx.close.bind(ctx);
    ctx.close = async () => {
      this.closeCalls += 1;
      await close();
    };
    return ctx as unknown as PlaywrightBrowserContext;
  }
}

describe("browser close paths (plan 264 Task 1)", () => {
  it("close_grace_bounds_a_hanging_context_close", async () => {
    const browser = new HangingCloseBrowser();
    const manager = createBrowserManager({ browser, limits: { closeGraceMs: 200 }, networkPolicy: policy });
    await manager.open(own("a"));
    await manager.open(own("b"));
    let started = Date.now();
    await manager.closeSession("a");
    assert.ok(Date.now() - started < 300, `closeSession took ${Date.now() - started} ms`);
    started = Date.now();
    await manager.close();
    assert.ok(Date.now() - started < 300, `close took ${Date.now() - started} ms`);
    assert.equal(browser.closeCalls, 2);
  });

  it("grace_timer_does_not_hold_the_process", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const timers = new Map<unknown, { cleared: boolean; unref: boolean; ms: number }>();
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
      const handle = realSetTimeout(fn, ms, ...rest) as unknown as { unref?: () => unknown };
      const record = { cleared: false, unref: false, ms: ms ?? 0 };
      timers.set(handle, record);
      const unref = handle.unref?.bind(handle);
      handle.unref = () => {
        record.unref = true;
        return unref ? unref() : handle;
      };
      return handle as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
      const record = timers.get(handle);
      if (record) record.cleared = true;
      realClearTimeout(handle);
    }) as typeof clearTimeout;
    try {
      const manager = createBrowserManager({
        browser: new FakeBrowser(),
        limits: { closeGraceMs: 5_000, idleSessionTtlMs: 0 },
        networkPolicy: policy,
      });
      await manager.open(own("a"));
      timers.clear();
      const started = Date.now();
      await manager.close();
      assert.ok(Date.now() - started < 1_000);
      const grace = [...timers.values()].filter((t) => t.ms === 5_000);
      assert.equal(grace.length, 1, "one grace timer per close");
      assert.equal(grace[0]!.cleared, true, "a fast close clears the grace timer");
      assert.equal(grace[0]!.unref, true, "the grace timer never holds the process");
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  });

  it("close_during_open_disposes_the_new_context", async () => {
    const browser = new GatedBrowser();
    const manager = createBrowserManager({ browser, limits: { closeGraceMs: 200 }, networkPolicy: policy });
    const opening = manager.open(own("a"));
    opening.catch(() => undefined);
    await browser.entered;
    const closing = manager.close();
    await tick(10);
    browser.release();
    await closing;
    await assert.rejects(opening, (error: Error & { code?: string }) => error.code === "ERR_PRISM_BROWSER_CLOSED");
    assert.equal(browser.closeCalls, 1, "the context open() created is closed once");
    assert.equal(manager.hasSession("a"), false);
  });

  it("close_session_during_open_disposes_the_new_context", async () => {
    const browser = new GatedBrowser();
    const manager = createBrowserManager({ browser, limits: { closeGraceMs: 200 }, networkPolicy: policy });
    const opening = manager.open(own("a"));
    opening.catch(() => undefined);
    await browser.entered;
    const closing = manager.closeSession("a");
    await tick(10);
    browser.release();
    await closing;
    await assert.rejects(opening, (error: Error & { code?: string }) => error.code === "ERR_PRISM_BROWSER_CLOSED");
    assert.equal(browser.closeCalls, 1);
    assert.equal(manager.hasSession("a"), false);
    // The session id stays usable after the cancelled open.
    await manager.open(own("a"));
    assert.equal(manager.hasSession("a"), true);
    await manager.close();
  });

  it("close_returns_within_grace_while_new_context_hangs", async () => {
    const browser = new GatedBrowser();
    const manager = createBrowserManager({ browser, limits: { closeGraceMs: 100 }, networkPolicy: policy });
    const opening = manager.open(own("a"));
    opening.catch(() => undefined);
    await browser.entered;
    const started = Date.now();
    await manager.close();
    assert.ok(Date.now() - started < 300, `close took ${Date.now() - started} ms`);
    // The late context is still disposed when newContext() finally answers.
    browser.release();
    await assert.rejects(opening);
    assert.equal(browser.closeCalls, 1);
  });

  it("new_page_failure_closes_the_context", async () => {
    const browser = new FakeBrowser();
    const realNewContext = browser.newContext.bind(browser);
    browser.newContext = async (options) => {
      const ctx = (await realNewContext(options)) as unknown as FakeContext;
      ctx.newPage = async () => {
        throw new Error("newPage failed");
      };
      return ctx as unknown as PlaywrightBrowserContext;
    };
    const manager = createBrowserManager({ browser, limits: { closeGraceMs: 100 }, networkPolicy: policy });
    await assert.rejects(manager.open(own("a")));
    assert.equal(browser.contexts.length, 1);
    assert.equal(browser.contexts[0]!.closed, true, "the context is closed when newPage fails");
    assert.equal(manager.hasSession("a"), false);
  });

  it("has_session_is_false_on_a_closed_manager", async () => {
    const manager = createBrowserManager({ browser: new FakeBrowser(), limits: { closeGraceMs: 50 }, networkPolicy: policy });
    await manager.open(own("a"));
    await manager.close();
    assert.equal(manager.hasSession("a"), false);
  });
});
