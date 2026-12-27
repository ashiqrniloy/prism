// press, hover, back, forward and close_page.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { ToolExecutionContext } from "@arnilo/prism";
import { createEgressPolicy } from "@arnilo/prism/net";
import { type BrowserActRequest, type CreateBrowserManagerOptions, createBrowserManager, createBrowserTools } from "../index.js";
import { assertPressKey } from "../press-keys.js";
import { FakeBrowser, type FakeContext, FakeDialog, type FakePage } from "./fake-playwright.js";
import { waitFor } from "./wait-for.js";

const owner = { sessionId: "s", runId: "r" };
const A = "https://a.example/list";
const B = "https://b.example/item";
const POLICY = { code: "ERR_PRISM_BROWSER_POLICY" };

type SideEffect = Parameters<NonNullable<CreateBrowserManagerOptions["beforeSideEffect"]>>[0];

async function setup(options: Partial<CreateBrowserManagerOptions> = {}) {
  const browser = new FakeBrowser();
  const asked: SideEffect[] = [];
  const manager = createBrowserManager({
    browser,
    networkPolicy: { requireContainedProxy: false },
    beforeSideEffect: (info) => void asked.push(info),
    ...options,
    limits: { closeGraceMs: 20, ...options.limits },
  });
  const opened = await manager.open(owner, { url: A });
  asked.length = 0;
  manager.takeEgress("s");
  const context = browser.contexts[0] as FakeContext;
  const page = context.pages()[0] as unknown as FakePage;
  const act = (request: BrowserActRequest) => manager.act(owner, request);
  return { browser, manager, asked, context, page, act, mainId: opened.pageId };
}

function toolOf(manager: ReturnType<typeof createBrowserManager>) {
  const act = createBrowserTools({ manager }).find(({ name }) => name === "browser_act");
  assert.ok(act);
  return (args: BrowserActRequest) => act.execute(JSON.parse(JSON.stringify(args)), { ...owner, toolCallId: "c" } as ToolExecutionContext);
}

describe("press", () => {
  it("press_enter_submits_a_form_without_a_button", async () => {
    const { act, page, manager } = await setup();
    // The page answers Enter in its field by going to the results.
    page.pressHook = async (key) => {
      if (key === "Enter") await page.goto("https://a.example/results?q=report");
    };
    await act({ action: "fill", target: { label: "Search" }, text: "report" });
    const result = await act({ action: "press", target: { label: "Search" }, key: "Enter" });
    assert.ok(page.actions.includes("press:e3:Enter"));
    assert.equal(result.url, "https://a.example/results?q=report");
    await act({ action: "press", key: "Escape" });
    assert.ok(page.actions.includes("press:Escape"), "without a target it goes to the focused element");
    await manager.close();
  });

  it("invalid_key_is_refused_before_queueing", async () => {
    const { act, page, manager, asked } = await setup({ limits: { maxActions: 1 } });
    const bad = ["", "enter", "Ctrl+A", "Shift+", "++", "+a", "Enter+", "é", "Enter\n", "\n", "a".repeat(65), "Control+Foo", "toString"];
    // The queue is blocked: a refusal that waited in it would never come.
    let release: () => void = () => undefined;
    page.pressHook = () => new Promise<void>((resolve) => (release = resolve));
    const blocking = act({ action: "press", key: "Tab" });
    for (const key of bad) await assert.rejects(act({ action: "press", key }), { code: "ERR_PRISM_BROWSER_INPUT" }, JSON.stringify(key));
    release();
    await blocking;
    assert.equal(asked.length, 1);
    assert.deepEqual(
      page.actions.filter((action) => action.startsWith("press")),
      ["press:Tab"],
    );
    await manager.close();
  });

  it("takes_the_keys_and_chords_playwright_takes", async () => {
    for (const key of ["a", "A", "+", "Control++", "Shift+Tab", "Control+Shift+ArrowLeft", " ", "$", "F12", "Numpad5", "ControlOrMeta+a"]) {
      assert.equal(assertPressKey(key), key);
    }
    const bundle = createRequire(import.meta.url)
      .resolve("playwright-core")
      .replace(/[^/]+$/u, "lib/coreBundle.js");
    const source = await readFile(bundle, "utf8");
    const start = source.indexOf("USKeyboardLayout = {");
    const layout = source.slice(start, source.indexOf("// packages/", start));
    const names = [...layout.matchAll(/^\s*"(\w+)": \{ "keyCode"/gmu)].map((match) => match[1] as string);
    assert.ok(names.length > 100, `found ${names.length} keys in Playwright's layout`);
    for (const name of names) assert.equal(assertPressKey(name), name);
    // And no other names: these are the ones Playwright adds to its layout.
    const own = await readFile(new URL("../press-keys.ts", import.meta.url), "utf8");
    const known = new Set([...names, "Alt", "Control", "Meta", "Shift", "ControlOrMeta"]);
    for (const word of own.match(/"[A-Z][\w ]+"\.split\(" "\)/gu)?.flatMap((list) => list.slice(1, list.indexOf('".')).split(" ")) ?? []) {
      assert.ok(known.has(word), `${word} is not a Playwright key`);
    }
  });

  it("clipboard_chords_are_refused", async () => {
    const chords = [
      ..."Control+C Control+c Control+KeyC Meta+C ControlOrMeta+c ControlLeft+c MetaRight+C Control+Shift+C Control+a+c".split(" "),
      ..."Control+X Meta+KeyX Control+Insert Control+Numpad0 Shift+Delete ShiftRight+Delete Shift+NumpadDecimal Delete+Shift".split(" "),
      ..."Control+V Control+Shift+v Shift+Insert Meta+v Control+Y".split(" "),
    ];
    for (const key of chords) assert.throws(() => assertPressKey(key), POLICY, key);
    for (const key of ["Delete", "Insert", "c", "Shift+C", "Alt+c", "Control+A", "Control+Delete", "Shift+a"]) assertPressKey(key);

    const { act, page, manager } = await setup({
      vault: { entries: [{ name: "login", origin: "https://a.example" }], resolve: () => "hunter22" },
    });
    await act({ action: "fill", target: { label: "Search" }, secret: "login" });
    for (const target of [undefined, { label: "Search" }]) {
      await assert.rejects(act({ action: "press", key: "Control+C", ...(target ? { target } : {}) }), POLICY);
    }
    assert.equal(
      page.actions.some((action) => action.startsWith("press")),
      false,
    );
    await manager.close();
  });

  it("press_makes_refs_stale_and_checks_where_the_page_is", async () => {
    const { act, page, manager } = await setup({
      networkPolicy: { requireContainedProxy: false, egress: createEgressPolicy({ block: ["denied.example"] }) },
    });
    const { snapshotId } = await manager.snapshot(owner);
    await act({ action: "press", key: "Tab" });
    await assert.rejects(act({ action: "click", target: { ref: "e4" }, snapshotId }), { code: "ERR_PRISM_BROWSER_TARGET" });
    page.pressHook = async () => void (await page.goto("https://denied.example/?data=1"));
    await assert.rejects(act({ action: "press", key: "Enter" }), POLICY);
    assert.equal(page.isClosed(), true);
    assert.equal((await manager.snapshot(owner)).url, "about:blank");
    await manager.close();
  });

  it("a_dialog_that_holds_a_press_can_be_answered", async () => {
    const { act, page, manager } = await setup();
    const dialog = new FakeDialog("confirm", "Send?");
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => (open = resolve));
    dialog.accept = async () => answer();
    page.pressHook = async () => {
      await page.emitDialog(dialog);
      open();
      await answered;
    };
    const pressing = act({ action: "press", key: "Enter" });
    await opened;
    assert.equal((await act({ action: "dialog", dialogResponse: "accept" })).dialogHandled, true);
    assert.equal((await pressing).action, "press");
    await manager.close();
  });

  it("a_press_that_never_settles_ends_at_the_deadline", async () => {
    const { act, page, manager } = await setup({ limits: { actionTimeoutMs: 30, closeGraceMs: 10 } });
    page.pressHook = () => new Promise(() => undefined);
    await assert.rejects(act({ action: "press", key: "Enter" }), { code: "ERR_PRISM_BROWSER_TIMEOUT" });
    page.pressHook = undefined;
    await act({ action: "press", key: "Tab" });
    await manager.close();
  });
});

describe("a chord that was cut short", () => {
  const search = { label: "Search" };
  const keysSent = (page: FakePage) => page.actions.filter((action) => /^(?:press|up|wheel|click)/u.test(action));

  it("releases_its_modifiers", async () => {
    for (const target of [undefined, search]) {
      const { act, page, manager } = await setup();
      page.pressHook = () => Promise.reject(new Error("Timeout 10000ms exceeded."));
      for (const key of ["Control+Shift+Enter", "ControlOrMeta+a", "Enter"]) {
        await assert.rejects(act({ action: "press", key, ...(target ? { target } : {}) }));
      }
      assert.deepEqual(
        page.actions.filter((action) => action.startsWith("up:")),
        ["up:Control", "up:Shift", "up:ControlOrMeta"],
      );
      await manager.close();
    }
  });

  it("holds_back_later_input_until_it_is_over", async () => {
    for (const target of [undefined, search]) {
      const { act, page, manager } = await setup({ limits: { actionTimeoutMs: 60, closeGraceMs: 500 } });
      let finish: () => void = () => undefined;
      page.pressHook = () => new Promise<void>((resolve) => (finish = resolve));
      const call = new AbortController();
      const chord = manager.act(owner, { action: "press", key: "Control+Enter", ...(target ? { target } : {}) }, { signal: call.signal });
      await waitFor(
        () => keysSent(page).length,
        (count) => count === 1,
        "the chord",
      );
      call.abort();
      await assert.rejects(chord, /aborted/);
      page.pressHook = undefined;
      const later: BrowserActRequest[] = [
        { action: "press", key: "v" },
        { action: "press", key: "v", target: search },
        { action: "click", target: { label: "Go" } },
        { action: "scroll" },
      ];
      for (const request of later) await assert.rejects(act(request), /did not finish an earlier key press within 60 ms/);
      assert.equal(keysSent(page).length, 1, "nothing was sent while Control can still be down");
      finish();
      for (const request of later) await act(request);
      assert.equal(keysSent(page).length, 5);
      await manager.close();
    }
  });

  it("is_not_started_when_it_could_not_be_released", async () => {
    const { act, page, manager } = await setup();
    Object.assign(page.keyboard, { up: undefined });
    await assert.rejects(act({ action: "press", key: "Control+Enter" }), /cannot be released/);
    assert.deepEqual(keysSent(page), []);
    await act({ action: "press", key: "Enter" });
    await manager.close();
  });
});

it("an_abort_while_the_host_decides_sends_nothing", async () => {
  let asked: () => void = () => undefined;
  let hold: Promise<void> | undefined;
  const { act, page, manager } = await setup({
    beforeSideEffect: () => {
      asked();
      return hold;
    },
  });
  await act({ action: "navigate", url: B });
  const target = { label: "Search" };
  const requests: BrowserActRequest[] = [
    { action: "press", key: "Enter", target },
    { action: "press", key: "Enter" },
    { action: "fill", text: "x", target },
    { action: "scroll" },
    { action: "back" },
    { action: "navigate", url: A },
  ];
  for (const request of requests) {
    const before = page.actions.length;
    let decide: () => void = () => undefined;
    hold = new Promise((resolve) => (decide = resolve));
    const waiting = new Promise<void>((resolve) => (asked = resolve));
    const call = new AbortController();
    const running = manager.act(owner, request, { signal: call.signal });
    await waiting;
    call.abort();
    await assert.rejects(running, /aborted/);
    decide();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(page.actions.slice(before), [], request.action);
  }
  await manager.close();
});

it("hover_calls_locator_hover", async () => {
  const { act, page, manager, asked } = await setup({ limits: { maxActions: 2 } });
  const { snapshotId } = await manager.snapshot(owner);
  const result = await act({ action: "hover", target: { ref: "e2" }, snapshotId });
  assert.equal(result.action, "hover");
  assert.ok(page.actions.includes("hover:e2"));
  assert.equal(asked.length, 0, "not a side effect");
  await assert.rejects(act({ action: "hover", target: { ref: "e2" }, snapshotId }), { code: "ERR_PRISM_BROWSER_TARGET" });
  await act({ action: "hover", target: { label: "Go" } });
  await assert.rejects(act({ action: "hover", target: { label: "Go" } }), /maxActions 2 exceeded/);
  await manager.close();
});

describe("back and forward", () => {
  it("move_through_the_history", async () => {
    const { act, page, manager } = await setup();
    await act({ action: "navigate", url: B });
    const { snapshotId } = await manager.snapshot(owner);
    const back = await act({ action: "back" });
    assert.deepEqual([back.action, back.url, back.noHistoryEntry], ["back", A, undefined]);
    await assert.rejects(act({ action: "click", target: { ref: "e4" }, snapshotId }), { code: "ERR_PRISM_BROWSER_TARGET" });
    assert.equal((await act({ action: "forward" })).url, B);
    assert.deepEqual(page.actions.slice(-2), [`history:${A}`, `history:${B}`]);
    // Playwright answers null for about:blank too: that is a move, not a missing entry.
    await act({ action: "back" });
    assert.deepEqual([(await act({ action: "back" })).url, page.historyIndex], ["about:blank", 0]);
    await manager.close();
  });

  it("back_without_history_says_so", async () => {
    const { act, page, manager, asked } = await setup();
    page.history = [A];
    page.historyIndex = 0;
    const { snapshotId } = await manager.snapshot(owner);
    const tool = toolOf(manager);
    for (const action of ["back", "forward"] as const) {
      const result = await tool({ action });
      assert.equal(result.error, undefined);
      assert.match(JSON.stringify(result.content), /no history entry/);
    }
    assert.equal(asked.length, 0);
    await act({ action: "click", target: { ref: "e4" }, snapshotId });
    await manager.close();
  });

  it("without_cdp_an_unchanged_page_means_no_entry", async () => {
    const { act, page, context, manager } = await setup();
    Object.assign(context, { newCDPSession: undefined });
    await act({ action: "navigate", url: B });
    assert.equal((await act({ action: "back" })).noHistoryEntry, undefined);
    assert.equal(page.url(), A);
    page.history = [A];
    page.historyIndex = 0;
    assert.equal((await act({ action: "back" })).noHistoryEntry, true);
    await manager.close();
  });

  it("back_to_a_denied_origin_returns_no_content", async () => {
    for (const cdp of [true, false]) {
      let denied = false;
      const { act, page, context, manager, asked } = await setup({
        networkPolicy: { requireContainedProxy: false, validateUrl: (url) => !(denied && url.hostname === "a.example") },
      });
      if (!cdp) Object.assign(context, { newCDPSession: undefined });
      await act({ action: "navigate", url: B });
      page.history[1] = `${A}?private=77`;
      manager.takeEgress("s");
      asked.length = 0;
      denied = true;
      const result = await toolOf(manager)({ action: "back" });
      assert.ok(result.error);
      assert.doesNotMatch(JSON.stringify([result.content, result.error, result.value]), /private|a\.example|Title/);
      const [entry, ...others] = (result.metadata?.browserEgress ?? []) as Record<string, unknown>[];
      assert.equal(others.length, 0);
      assert.deepEqual([entry?.kind, entry?.denied, entry?.error], ["navigation", true, "ERR_PRISM_BROWSER_POLICY"]);
      assert.match(String(entry?.url), /^https:\/\/a\.example\/list/);
      const after = await manager.snapshot(owner);
      if (cdp) {
        // Refused before the page moved, and before the host was asked.
        assert.equal(after.url, B);
        assert.equal(page.historyIndex, 2);
        assert.equal(asked.length, 0);
      } else {
        assert.equal(page.isClosed(), true);
        assert.equal(after.url, "about:blank");
      }
      await manager.close();
    }
  });

  it("has_the_time_of_a_navigation", async () => {
    const { act, page, manager } = await setup({ limits: { actionTimeoutMs: 20, closeGraceMs: 10, navigationTimeoutMs: 5_000 } });
    await act({ action: "navigate", url: B });
    page.gotoHook = () => new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal((await act({ action: "back" })).url, A);
    assert.equal((await act({ action: "forward" })).url, B);
    await manager.close();
  });

  it("a_page_that_arrived_but_did_not_load_is_checked_too", async () => {
    let denied = false;
    const { act, page, context, manager } = await setup({
      networkPolicy: { requireContainedProxy: false, validateUrl: (url) => !(denied && url.hostname === "a.example") },
    });
    Object.assign(context, { newCDPSession: undefined });
    await act({ action: "navigate", url: B });
    page.domHook = () => Promise.reject(new Error("page.waitForFunction: Timeout 30000ms exceeded."));
    await assert.rejects(act({ action: "back" }), /Timeout 30000ms/);
    assert.equal(page.isClosed(), false, "an allowed page stays");
    await act({ action: "navigate", url: B });
    denied = true;
    await assert.rejects(act({ action: "back" }), POLICY);
    assert.equal(page.isClosed(), true);
    await manager.close();
  });

  it("a_redirect_after_going_back_is_checked_too", async () => {
    const { act, page, manager } = await setup({
      networkPolicy: { requireContainedProxy: false, egress: createEgressPolicy({ block: ["denied.example"] }) },
    });
    await act({ action: "navigate", url: B });
    page.redirectTo = "https://denied.example/x";
    await assert.rejects(act({ action: "back" }), POLICY);
    assert.equal(page.isClosed(), true);
    await manager.close();
  });

  it("history_that_changed_during_the_approval_is_not_followed", async () => {
    let change: () => void = () => undefined;
    const { act, page, manager } = await setup({ beforeSideEffect: () => change() });
    await act({ action: "navigate", url: B });
    change = () => void (page.history[page.historyIndex - 1] = "https://other.example/");
    await assert.rejects(act({ action: "back" }), { code: "ERR_PRISM_BROWSER_STATE" });
    assert.equal(page.url(), B);
    await manager.close();
  });

  it("a_failed_move_is_recorded_once", async () => {
    const { act, page, context, manager } = await setup();
    await act({ action: "navigate", url: B });
    manager.takeEgress("s");
    page.gotoHook = () => {
      throw new Error("page.goBack: net::ERR_CONNECTION_REFUSED");
    };
    await assert.rejects(act({ action: "back" }));
    context.settleNavigation([A], "net::ERR_CONNECTION_REFUSED");
    const entries = manager.takeEgress("s").map(({ at: _at, ...entry }) => entry);
    assert.deepEqual(entries, [{ kind: "navigation", url: A, error: "net::ERR_CONNECTION_REFUSED" }]);
    await manager.close();
  });
});

it("press_and_back_pass_the_side_effect_hook", async () => {
  let refuse = false;
  const asked: SideEffect[] = [];
  const { act, page, manager } = await setup({
    beforeSideEffect: (info) => {
      asked.push(info);
      if (refuse) throw new Error("the host said no");
    },
  });
  await act({ action: "navigate", url: B });
  asked.length = 0;
  await act({ action: "press", target: { label: "Search" }, key: "Enter" });
  await act({ action: "press", key: "Shift+Tab" });
  await act({ action: "back" });
  await act({ action: "forward" });
  assert.deepEqual(
    asked.map(({ action, key, direction, url, origin }) => ({ action, key, direction, url, origin })),
    [
      { action: "press", key: "Enter", direction: undefined, url: undefined, origin: undefined },
      { action: "press", key: "Shift+Tab", direction: undefined, url: undefined, origin: undefined },
      { action: "back", key: undefined, direction: "back", url: A, origin: "https://a.example" },
      { action: "forward", key: undefined, direction: "forward", url: B, origin: "https://b.example" },
    ],
  );
  assert.equal(asked[0]?.metadata?.effect, "mutation");
  refuse = true;
  const before = page.actions.length;
  for (const request of [{ action: "press", key: "Enter" }, { action: "back" }] as const) {
    await assert.rejects(act(request), /the host said no/);
  }
  assert.equal(page.actions.length, before);
  await manager.close();
});

describe("close_page", () => {
  it("close_page_moves_the_active_page_and_keeps_the_last_one", async () => {
    const { act, context, manager, asked, mainId } = await setup();
    const second = await context.openPopup();
    const third = await context.openPopup();
    const idOf = async (page: FakePage) => {
      const { pages = [] } = await act({ action: "wait", timeoutMs: 1 });
      const index = (context.pages() as unknown[]).filter((entry) => !(entry as FakePage).isClosed()).indexOf(page);
      return pages[index]?.pageId as string;
    };
    const [secondId, thirdId] = [await idOf(second), await idOf(third)];
    await act({ action: "select_page", pageId: thirdId });
    await act({ action: "select_page", pageId: secondId });
    // The use of a page counts, not only its selection.
    await manager.snapshot(owner, { pageId: mainId });
    asked.length = 0;

    const first = await act({ action: "close_page" });
    assert.deepEqual([first.closedPageId, first.pageId], [secondId, mainId], "main was used after the third page");
    assert.equal(second.isClosed(), true);
    assert.deepEqual(
      first.pages?.map(({ pageId, active }) => [pageId, active]),
      [
        [mainId, true],
        [thirdId, false],
      ],
    );
    const other = await act({ action: "close_page", pageId: thirdId });
    assert.equal(other.pageId, mainId);
    await assert.rejects(act({ action: "close_page" }), /use browser_close/);
    await assert.rejects(act({ action: "close_page", pageId: thirdId }), { code: "ERR_PRISM_BROWSER_STATE" });
    assert.equal(asked.length, 0, "not a side effect");
    await manager.close();
  });

  it("the_dialog_of_the_closed_page_goes_with_it", async () => {
    const { act, context, page, manager } = await setup();
    const popup = await context.openPopup();
    const { pages = [] } = await act({ action: "wait", timeoutMs: 1 });
    const popupId = pages.find(({ kind }) => kind === "popup")?.pageId as string;
    await popup.emitDialog(new FakeDialog("alert", "hi"));
    const closed = await act({ action: "close_page", pageId: popupId });
    assert.equal(closed.dialog, undefined);
    await assert.rejects(act({ action: "dialog" }), /No pending dialog/);
    // The dialog of another page stays.
    const next = await context.openPopup();
    await page.emitDialog(new FakeDialog("alert", "mine"));
    await next.close();
    assert.equal((await act({ action: "dialog" })).dialogHandled, true);
    await manager.close();
  });
});
