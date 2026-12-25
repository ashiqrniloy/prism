// The host's `browser.storageState` service: seeding, saving, and whom a context belongs to.
import { afterEach, describe, it, mock } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, createMemorySessionStore, definePackage, type Principal } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import toolsBrowser, {
  BROWSER_STORAGE_STATE_SERVICE,
  type BrowserContextOptions,
  type BrowserStorageScope,
  type BrowserStorageState,
  type BrowserStorageStateService,
  createBrowserManager,
  type ToolsBrowserConfig,
} from "../index.js";
import { storageContextOptions } from "../storage-state.js";
import { FakeBrowser, type FakeContext } from "./fake-playwright.js";
import { waitFor } from "./wait-for.js";

const launched: FakeBrowser[] = [];
mock.module("playwright-core", () => ({
  chromium: {
    launch: async () => {
      const browser = new FakeBrowser();
      launched.push(browser);
      return browser;
    },
  },
}));
afterEach(() => {
  launched.length = 0;
});

const COOKIE = "session-cookie-value";
const STATE: BrowserStorageState = { cookies: [{ name: "sid", value: COOKIE }], origins: [] };

type Call = { readonly name: string; readonly args: Record<string, string> };

async function statefulAgent(service: BrowserStorageStateService, runs: readonly (readonly Call[])[], config: ToolsBrowserConfig = {}) {
  const warnings: string[] = [];
  const quiet = () => undefined;
  const host = definePackage({
    name: "@acme/state",
    version: "1.0.0",
    requires: { api: 2 },
    setup: (prism) => prism.services.provide(BROWSER_STORAGE_STATE_SERVICE, service),
  });
  let id = 0;
  const turns = runs.flatMap((calls) => [
    ...calls.map(({ name, args }) => {
      id += 1;
      return [providerToolCall(toolCallContent(`c${id}`, name, args)), providerDone()];
    }),
    [providerTextDelta("ok"), providerDone()],
  ]);
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    slots: { store: createMemorySessionStore() },
    host: { log: { debug: quiet, info: quiet, warn: (message: string) => void warnings.push(message), error: quiet } },
    packages: [mockProvider(turns, { id: "mock" }), host(), toolsBrowser({ directEgress: true, ...config })],
  });
  return { agent, warnings, context: (index = 0) => launched[0]?.contexts[index] as FakeContext };
}

const OPEN: Call = { name: "browser_open", args: {} };

describe("browser.storageState in package mode", () => {
  it("session_context_is_seeded_from_the_service", async () => {
    const scopes: BrowserStorageScope[] = [];
    const service = {
      load: async (scope: BrowserStorageScope) => {
        scopes.push(scope);
        return STATE;
      },
    };
    const { agent, context } = await statefulAgent(service, [[OPEN, OPEN]]);
    const principal: Principal = { kind: "user", id: "u1" };
    const session = await agent.session({ id: "s1", create: true, ownership: { tenantId: "acme", userId: "u1" } });
    await session.run("go", { principal });
    const entries = JSON.stringify(await session.entries());
    await session.close();
    await agent.dispose();
    assert.deepEqual(context().createdWith.storageState, STATE);
    assert.equal(launched[0]?.contexts.length, 1);
    assert.deepEqual(scopes, [{ sessionId: "s1", ownership: { tenantId: "acme", userId: "u1" }, principal }], "one load, no run id");
    assert.equal(entries.includes(COOKIE), false);
  });

  it("state_is_saved_on_close_not_returned_to_the_model", async () => {
    const saved: unknown[] = [];
    const service = {
      load: () => undefined,
      save: async (scope: BrowserStorageScope, state: BrowserStorageState) => void saved.push([scope, state]),
    };
    const { agent, context } = await statefulAgent(service, [[OPEN], [{ name: "browser_close", args: {} }]]);
    const session = await agent.session({ id: "s1", create: true });
    await session.run("open");
    assert.equal("storageState" in context().createdWith, false, "nothing stored yet: an empty context");
    context().state = STATE;
    await session.run("close");
    assert.deepEqual(saved, [[{ sessionId: "s1" }, STATE]]);
    assert.equal(JSON.stringify(await session.entries()).includes(COOKIE), false);
    await session.close();
    await agent.dispose();
    assert.equal(saved.length, 1);
  });

  it("dispose_right_after_session_close_still_saves", async () => {
    const saved: BrowserStorageState[] = [];
    const service = {
      load: () => undefined,
      save: async (_scope: BrowserStorageScope, state: BrowserStorageState) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        saved.push(state);
      },
    };
    const { agent, context } = await statefulAgent(service, [[OPEN]]);
    const session = await agent.session({ id: "s1", create: true });
    await session.run("open");
    context().state = STATE;
    await session.close();
    await agent.dispose();
    assert.deepEqual(saved, [STATE]);
    assert.equal(launched[0]?.closeCount, 1);
  });

  it("a_failing_load_opens_no_context", async () => {
    for (const load of [
      () => Promise.reject(new Error(`cannot read ${COOKIE}`)),
      () => "/etc/state.json" as unknown as BrowserStorageState,
    ]) {
      const { agent } = await statefulAgent({ load }, [[OPEN]]);
      const session = await agent.session({ id: "s1", create: true });
      await session.run("go");
      const entries = JSON.stringify(await session.entries());
      await agent.dispose();
      assert.match(entries, /browser\.storageState .*no browser context was opened/u);
      assert.equal(entries.includes(COOKIE) || entries.includes("/etc/state.json"), false);
      assert.equal(launched.at(-1)?.contexts.length, 0);
    }
  });

  it("a_failing_save_is_logged_without_the_state", async () => {
    const service = { load: () => STATE, save: () => Promise.reject(new Error(`cannot write ${COOKIE}`)) };
    const { agent, warnings, context } = await statefulAgent(service, [[OPEN]]);
    const session = await agent.session({ id: "s1", create: true });
    await session.run("go");
    await session.close();
    await agent.dispose();
    assert.equal(context().closed, true);
    assert.deepEqual(
      warnings.filter((line) => line.includes("storageState")),
      ["browser.storageState: saving a session's state failed"],
    );
  });

  it("a_tenant_without_a_proxy_loads_no_state", async () => {
    let loads = 0;
    const service = {
      load: () => {
        loads += 1;
        return STATE;
      },
    };
    const { agent } = await statefulAgent(service, [[OPEN]], {
      directEgress: false,
      egress: { proxies: { byTenant: { acme: { url: "http://p.test:3128" } } } },
    });
    const session = await agent.session({ id: "s1", create: true, ownership: { tenantId: "beta" } });
    await session.run("go");
    assert.match(JSON.stringify(await session.entries()), /no proxy is configured/u);
    await agent.dispose();
    assert.equal(loads, 0);
  });
});

describe("closing a context", () => {
  const owner = { sessionId: "s", runId: "r" };
  const networkPolicy = { requireContainedProxy: false } as const;
  const warned: string[] = [];
  const managed = (service: BrowserStorageStateService, limits = {}) => {
    const browser = new FakeBrowser();
    const manager = createBrowserManager({
      browser,
      networkPolicy,
      limits: { closeGraceMs: 60, ...limits },
      contextOptions: ({ owner: { runId: _runId, ...scope } }) => storageContextOptions(service, scope, (line) => warned.push(line)),
    });
    return { browser, manager, context: (index = 0) => browser.contexts[index] as FakeContext };
  };
  const recording = (extra: Partial<BrowserStorageStateService> = {}) => {
    const saved: BrowserStorageState[] = [];
    return {
      saved,
      service: { load: () => undefined, save: (_scope: unknown, state: BrowserStorageState) => void saved.push(state), ...extra },
    };
  };

  it("idle_eviction_saves_only_when_asked", async () => {
    for (const saveOnEvict of [false, true]) {
      const { saved, service } = recording({ saveOnEvict });
      const { manager, context } = managed(service, { idleSessionTtlMs: 20 });
      await manager.open(owner);
      context().state = STATE;
      await waitFor(
        () => context().closed,
        (closed) => closed,
        "the idle sweep",
      );
      await manager.close();
      assert.equal(saved.length, saveOnEvict ? 1 : 0);
    }
  });

  it("a_crashed_or_half_open_context_is_never_saved", async () => {
    const { saved, service } = recording();
    const { browser, manager } = managed(service);
    await manager.open(owner);
    browser.crash();
    await manager.closeSession("s");
    await manager.close();

    const broken = managed(service);
    const newContext = broken.browser.newContext.bind(broken.browser);
    broken.browser.newContext = async (options) => {
      const context = await newContext(options);
      context.newPage = () => Promise.reject(new Error("no page"));
      return context;
    };
    await assert.rejects(broken.manager.open(owner));
    await broken.manager.close();
    assert.deepEqual(saved, []);
  });

  it("a_hanging_save_does_not_take_the_time_of_the_close", async () => {
    warned.length = 0;
    const { manager, context } = managed({ load: () => undefined, save: () => new Promise(() => undefined) });
    await manager.open(owner);
    let closedAfterSave = false;
    const close = context().close.bind(context());
    context().close = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      await close();
      closedAfterSave = true;
    };
    await manager.close();
    assert.equal(closedAfterSave, true, "the close has a grace of its own");
    assert.deepEqual(warned, ["browser.storageState: a session's state was not saved before closeGraceMs"]);
  });

  it("an_open_dialog_is_dismissed_before_the_state_is_read", async () => {
    const { FakeDialog } = await import("./fake-playwright.js");
    const { saved, service } = recording();
    const { manager, context } = managed(service);
    await manager.open(owner);
    const dialog = new FakeDialog("alert", "hello");
    const page = context().pages()[0] as unknown as { emitDialog(dialog: unknown): Promise<void> };
    await page.emitDialog(dialog);
    context().state = async () => {
      assert.equal(dialog.dismissed, true);
      return STATE;
    };
    await manager.close();
    assert.deepEqual(saved, [STATE]);
  });

  it("a_reopened_session_loads_what_the_closing_one_saves", async () => {
    let stored: BrowserStorageState | undefined;
    const { manager, context } = managed({
      load: () => stored,
      save: async (_scope, state) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        stored = state;
      },
    });
    await manager.open(owner);
    context().state = STATE;
    const closing = manager.closeSession("s");
    await manager.open(owner);
    await closing;
    assert.deepEqual(context(1).createdWith.storageState, STATE);
    await manager.close();
  });

  it("the_routes_stay_until_the_context_is_closed", async () => {
    const { saved, service } = recording();
    const { manager, context } = managed(service);
    await manager.open(owner);
    const outcomes: string[] = [];
    const close = context().close.bind(context());
    context().close = async () => {
      outcomes.push(await context().simulateRequest("http://10.0.0.1/late"));
      await close();
    };
    await manager.close();
    assert.equal(saved.length, 1);
    assert.deepEqual(outcomes, ["aborted"], "a page cannot reach a denied address while its context closes");
  });

  it("a_context_with_state_refuses_another_user_of_the_tenant", async () => {
    const as = (userId: string, runId: string) => ({ sessionId: "s", runId, ownership: { tenantId: "acme", userId } });
    const refused = { code: "ERR_PRISM_BROWSER_STATE", message: /opened for another user/u };
    const { manager } = managed({ load: () => undefined });
    await manager.open(as("u1", "r1"));
    await manager.open(as("u1", "r2"));
    await assert.rejects(manager.open(as("u2", "r3")), refused);
    await assert.rejects(manager.snapshot(as("u2", "r3")), refused);
    await manager.closeSession("s");
    const [first, second] = [manager.open(as("u1", "r4")), manager.open(as("u2", "r5"))];
    await first;
    await assert.rejects(second, refused, "also when both opened it at once");
    await manager.close();

    const options: BrowserContextOptions = { perUser: false };
    const shared = createBrowserManager({ browser: new FakeBrowser(), networkPolicy, contextOptions: () => options });
    await shared.open(as("u1", "r1"));
    await shared.open(as("u2", "r2"));
    await shared.close();
  });
});
