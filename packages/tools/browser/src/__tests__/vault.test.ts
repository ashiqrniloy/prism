// Vault secrets: filled by name on their own origin, and never readable by the model.
import { afterEach, describe, it, mock } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentEvent,
  type AgentEventRecord,
  createAgent,
  createMemorySessionStore,
  type JsonObject,
  type RunLedger,
  type ToolExecutionContext,
} from "@arnilo/prism";
import {
  bindManifestInstance,
  mockProvider,
  packageConformance,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism/testing";
import { createFilledSecrets } from "../filled-secrets.js";
import toolsBrowser, {
  type BrowserStorageState,
  type BrowserVaultRequest,
  createBrowserManager,
  createBrowserTools,
  type ToolsBrowserConfig,
} from "../index.js";
import type { BrowserActRequest } from "../types.js";
import { FakeBrowser, type FakeCdpSession, FakeDialog, type FakePage } from "./fake-playwright.js";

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

const REF = "env:PRISM_TEST_BROWSER_VAULT";
const SECRET = 'hunter22: "it\'s  a\\secret"';
afterEach(() => {
  launched.length = 0;
  delete process.env.PRISM_TEST_BROWSER_VAULT;
});

const CRM = "https://crm.corp.example";
const vault = [{ name: "crm-login", origin: CRM, ref: REF }];
const owner = { sessionId: "s", runId: "r" };
const FILL: BrowserActRequest = { action: "fill", target: { label: "Search" }, secret: "crm-login" };
/** How Playwright prints a value in a snapshot line. */
const yaml = (value: string) => JSON.stringify(value.trim().replace(/\s+/gu, " "));

function setup(resolve: (request: BrowserVaultRequest) => string | undefined | Promise<string | undefined> = () => SECRET, limits = {}) {
  const browser = new FakeBrowser();
  const manager = createBrowserManager({
    browser,
    limits: { closeGraceMs: 20, ...limits },
    networkPolicy: { requireContainedProxy: false },
    vault: { entries: [{ name: "crm-login", origin: `${CRM}/` }], resolve },
  });
  return {
    manager,
    open: async (url = `${CRM}/login`) => {
      await manager.open(owner, { url });
      const [context] = browser.contexts;
      const [page] = (context?.pages() ?? []) as unknown as FakePage[];
      assert.ok(context && page);
      return { context, page };
    },
  };
}
const textbox = (page: FakePage) => page.elements.find(({ name }) => name === "Search") as FakePage["elements"][number];

describe("vault fill", () => {
  it("fills_a_secret_by_name", async () => {
    const asked: BrowserVaultRequest[] = [];
    const { manager, open } = setup((request) => {
      asked.push(request);
      return SECRET;
    });
    const { page } = await open();
    const caller = { toolCallId: "c" } as ToolExecutionContext;
    const result = await manager.act({ ...owner, ownership: undefined, runId: "r2" }, FILL, { caller });
    assert.equal(textbox(page).value, SECRET);
    assert.equal(result.filledSecret, "crm-login");
    assert.equal(asked.length, 1);
    assert.equal(asked[0]?.caller, caller, "the live tool context itself");
    assert.deepEqual([asked[0]?.name, asked[0]?.origin, asked[0]?.owner.runId], ["crm-login", CRM, "r2"]);
    await manager.close();
  });

  it("secret_on_wrong_origin_is_refused", async () => {
    let resolved = 0;
    const refused = { code: "ERR_PRISM_BROWSER_POLICY", message: "secret crm-login is not for this origin" };
    const attempt = async (url: string, prepare: (page: FakePage) => void = () => undefined) => {
      const { manager, open } = setup(() => {
        resolved += 1;
        return SECRET;
      });
      const { page } = await open(url);
      prepare(page);
      await assert.rejects(manager.act(owner, FILL), refused);
      assert.equal(textbox(page).value, "");
      await manager.close();
    };
    await attempt("https://evil.example/");
    await attempt("https://crm.corp.example.evil.example/");
    await attempt(`${CRM}:8443/`);
    await attempt("http://crm.corp.example/");
    // The page is right; the element belongs to a frame of another site, or to one without an origin.
    for (const frameUrl of ["https://ads.example/", "about:srcdoc", "about:blank", "data:text/html,x", `blob:${CRM}/id`, ""]) {
      await attempt(`${CRM}/`, (page) => {
        textbox(page).frameUrl = frameUrl;
      });
    }
    assert.equal(resolved, 0, "no value is asked for before the origin is right");
  });

  it("a_redirect_to_another_origin_is_refused", async () => {
    const { manager, open } = setup();
    const { page } = await open();
    page.redirectTo = "https://evil.example/login";
    await manager.act(owner, { action: "navigate", url: `${CRM}/logout` });
    await assert.rejects(manager.act(owner, FILL), { code: "ERR_PRISM_BROWSER_POLICY" });
    await manager.close();
  });

  it("a_navigation_during_the_resolve_gets_nothing", async () => {
    let page: FakePage | undefined;
    const { manager, open } = setup(async () => {
      await page?.goto("https://evil.example/");
      return SECRET;
    });
    ({ page } = await open());
    await assert.rejects(manager.act(owner, FILL), {
      code: "ERR_PRISM_BROWSER_TARGET",
      message: "secret crm-login was not filled: the element or its page went away",
    });
    assert.equal(textbox(page).value, "");
    await manager.close();
  });

  it("the_page_itself_checks_the_origin_again_at_the_write", async () => {
    const { manager, open } = setup();
    const { page } = await open();
    // The frame changes hands after the check outside the page, and the handle happens to survive it.
    page.evaluateHook = () => {
      textbox(page).frameUrl = "https://evil.example/";
    };
    await assert.rejects(manager.act(owner, FILL), { code: "ERR_PRISM_BROWSER_POLICY" });
    assert.equal(textbox(page).value, "");
    await manager.close();
  });

  it("a_document_whose_real_origin_is_unknown_gets_nothing", async () => {
    let resolved = 0;
    const { manager, open } = setup(() => {
      resolved += 1;
      return SECRET;
    });
    const { context, page } = await open();
    textbox(page).sandboxed = true;
    await assert.rejects(manager.act(owner, FILL), { code: "ERR_PRISM_BROWSER_POLICY" });
    textbox(page).sandboxed = false;
    context.newCDPSession = async () => {
      throw new Error("Target closed");
    };
    await assert.rejects(manager.act(owner, FILL), {
      code: "ERR_PRISM_BROWSER_TARGET",
      message: "secret crm-login was not filled: the origin of its page could not be read",
    });
    context.newCDPSession = undefined as never;
    await assert.rejects(manager.act(owner, FILL), { message: "a secret fill needs a Chromium browser with CDP" });
    assert.deepEqual([textbox(page).value, resolved], ["", 0]);
    await manager.close();
  });

  it("a_failed_fill_names_the_reason_and_never_quotes_the_value", async () => {
    const pem = `-----BEGIN KEY-----\n${Array.from({ length: 8 }, (_, line) => `line${line}hunter22`).join("\n")}`;
    const cases = [
      [{ readOnly: true }, "the field is disabled or read-only"],
      [{ disabled: true }, "the field is disabled or read-only"],
      [{ localName: "div" }, "the element is not a text field"],
      [{ type: "checkbox" }, "the element is not a text field"],
      [{ refusesValue: true }, "the field does not accept the value"],
    ] as const;
    for (const [dom, reason] of cases) {
      const { manager, open } = setup(() => pem);
      const { page } = await open();
      textbox(page).dom = dom;
      const refused = { code: "ERR_PRISM_BROWSER_TARGET", message: `secret crm-login was not filled: ${reason}`, detail: undefined };
      await assert.rejects(manager.act(owner, FILL), refused);
      await manager.close();
    }
    const { manager, open } = setup(() => pem);
    const { page } = await open();
    page.fillError = `\u001b[2m- fill("${pem}")\u001b[22m`;
    await assert.rejects(manager.act(owner, FILL), (error: Error) => {
      assert.equal(/BEGIN|line\d/u.test(JSON.stringify([error.message, (error as { detail?: string }).detail])), false);
      return true;
    });
    await manager.close();
  });

  it("an_abort_or_close_during_the_resolve_fills_nothing", async () => {
    for (const how of ["abort", "close", "timeout"] as const) {
      const controller = new AbortController();
      const { manager, open } = setup(
        async () => {
          if (how === "abort") controller.abort();
          if (how === "close") void manager.closeSession("s");
          await new Promise((resolve) => setTimeout(resolve, how === "timeout" ? 80 : 10));
          return SECRET;
        },
        { actionTimeoutMs: how === "timeout" ? 30 : 1_000 },
      );
      const { page } = await open();
      await assert.rejects(manager.act(owner, FILL, { signal: controller.signal }));
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(textbox(page).value, "", how);
      await manager.close();
    }
  });

  it("an_unknown_or_unresolved_secret_names_only_the_name", async () => {
    const answers = [() => undefined, () => "", () => Promise.reject(new Error(`${REF} -> ${SECRET}`))];
    for (const answer of answers) {
      const { manager, open } = setup(answer);
      await open();
      await assert.rejects(manager.act(owner, FILL), {
        code: "ERR_PRISM_BROWSER_STATE",
        message: "secret crm-login did not resolve",
        detail: undefined,
      });
      await assert.rejects(manager.act(owner, { ...FILL, secret: "other" }), { message: 'no secret is called "other"' });
      await assert.rejects(manager.act(owner, { ...FILL, text: "x" }), { code: "ERR_PRISM_BROWSER_INPUT" });
      await manager.close();
    }
  });

  it("evaluate_and_secrets_exclude_each_other", async () => {
    const first = setup();
    await first.open();
    await first.manager.act(owner, FILL);
    await assert.rejects(first.manager.evaluate(owner, { expression: "1" }), {
      code: "ERR_PRISM_BROWSER_POLICY",
      message: /off after a secret fill/u,
    });
    await first.manager.closeSession("s");
    await first.open();
    assert.equal((await first.manager.evaluate(owner, { expression: "1" })).value, 1, "a new context starts over");
    await first.manager.close();

    // A call that was given up while the host decided must not run once a secret is there.
    let decide: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      decide = resolve;
    });
    const browser = new FakeBrowser();
    const third = createBrowserManager({
      browser,
      networkPolicy: { requireContainedProxy: false },
      vault: { entries: [{ name: "crm-login", origin: CRM }], resolve: () => SECRET },
      beforeSideEffect: ({ action }) => (action === "evaluate" ? held : undefined),
    });
    await third.open(owner, { url: `${CRM}/login` });
    const controller = new AbortController();
    const abandoned = third.evaluate(owner, { expression: "1" }, { signal: controller.signal });
    abandoned.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await assert.rejects(abandoned);
    await third.act(owner, FILL);
    decide();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const [cdp] = [...(browser.contexts[0]?.cdpSessions.values() ?? [])];
    assert.equal(cdp?.sent.some(({ method }) => method === "Runtime.evaluate") ?? false, false);
    await third.close();

    // A script planted before the fill could copy the value out in another form.
    const second = setup();
    await second.open();
    await second.manager.evaluate(owner, { expression: "1" });
    await assert.rejects(second.manager.act(owner, FILL), { code: "ERR_PRISM_BROWSER_POLICY", message: /already ran/u });
    await second.manager.close();
  });

  it("another_user_of_the_session_cannot_use_the_logged_in_context", async () => {
    const { manager } = setup();
    const as = (userId: string) => ({ ...owner, ownership: { userId } });
    await manager.open(as("u1"));
    await assert.rejects(manager.act(as("u2"), FILL), { code: "ERR_PRISM_BROWSER_STATE" });
    await manager.close();
  });
});

describe("a filled value in what the pages give back", () => {
  it("snapshot_text_hides_it_before_the_cut", async () => {
    const { manager, open } = setup(undefined, { maxSnapshotBytes: 45 });
    const { page } = await open();
    await manager.act(owner, FILL);
    // The cut falls inside the value: scrubbing after it would leave the first half.
    page.ariaText = `- textbox "Password" [ref=e3]: ${yaml(SECRET)}\n- textbox "Copy": ${yaml(SECRET)}\n- paragraph: end`;
    const { ariaSnapshot } = await manager.snapshot(owner);
    assert.match(ariaSnapshot, /Password" \[ref=e3\]: "?\[REDACTED\]/u);
    assert.equal(ariaSnapshot.includes("hunter22"), false);
    await manager.close();
  });

  it("urls_errors_dialogs_and_observations_hide_it", async () => {
    const { manager, open } = setup();
    const { context, page } = await open();
    await manager.act(owner, FILL);
    const form = new URLSearchParams({ q: SECRET }).toString();

    page.fillError = `cannot fill ${SECRET}`;
    const failing = () =>
      manager.act(owner, { ...FILL, secret: undefined, text: "x" }).then(
        () => assert.fail("the fill fails"),
        (error: Error) => error.message,
      );
    const failed = await failing();
    assert.match(failed, /\[REDACTED\]/u);
    // Playwright colours its call log, prints a line break as an arrow, and cuts the text of an element.
    page.fillError = `\u001b[2m- <p>${SECRET.slice(0, 5)}\u001b[0m${SECRET.slice(5)}</p>\u001b[22m\n- <p>${SECRET.slice(0, 12)}\u2026</p>\n- <div>\u2026</div>`;
    const coloured = await failing();
    assert.match(coloured, /^- <p>\[REDACTED\]<\/p>\n\[a line was cut.*\n- <div>…<\/div>$/u);
    assert.equal(coloured.includes("hunter22"), false);
    await page.emitDialog(new FakeDialog("confirm", `Send ${SECRET}?`));
    await page.goto(`${CRM}/search?${form}`);
    const opened = await manager.open(owner);
    assert.match(opened.url, /search\?q=\[REDACTED\]/u);
    await manager.act(owner, { action: "dialog", dialogResponse: "dismiss" });

    await manager.observe(owner);
    const cdp = context.cdpSessions.get(page) as FakeCdpSession;
    cdp.emit("Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: `${"x".repeat(500)}${SECRET}` }] });
    cdp.emit("Network.requestWillBeSent", { requestId: "1", request: { url: `${CRM}/?${form}`, method: "GET" } });
    const observed = await manager.observe(owner);
    assert.equal(observed.console.length + observed.network.length, 2);
    assert.equal(JSON.stringify([failed, opened, observed]).includes("hunter22"), false);
    await manager.close();
  });

  it("every_form_of_a_value_is_matched", () => {
    const values = [
      SECRET,
      "pässword©123",
      '  - yaml: "x\'"  ',
      "a/b?c=d^e$(f)[g]{h}|",
      "\\\\srv\\share",
      "tab\tnew\nline",
      "1234",
      "😀key😀",
    ];
    for (const value of values) {
      const secrets = createFilledSecrets();
      secrets.add(value);
      const collapsed = value.trim().replace(/\s+/gu, " ");
      const forms = [
        value,
        collapsed,
        JSON.stringify(value),
        JSON.stringify(collapsed),
        value.replaceAll("\n", "\u21b5").replaceAll("\t", "\u21c6"),
        `'${JSON.stringify(collapsed).replaceAll("'", "''")}'`,
        encodeURIComponent(value),
        encodeURIComponent(value).toLowerCase(),
        new URLSearchParams({ p: value }).toString(),
      ];
      for (const form of forms)
        assert.match(secrets.scrub(`<${form}>`), /^<["']*(?:p=)?[\s+]*(?:%20)*\[REDACTED\]/u, `${value} as ${form}`);
    }
  });

  it("a_very_short_value_is_replaced_as_a_word_only", () => {
    const secrets = createFilledSecrets();
    secrets.add("42");
    assert.equal(secrets.scrub("code 42, ref=e421, x=%2042"), "code [REDACTED], ref=e421, x=%20[REDACTED]");
  });

  it("scrubbing_a_hostile_page_stays_linear", () => {
    const secrets = createFilledSecrets();
    secrets.add("a b\\\\\"c''d");
    const started = Date.now();
    for (const piece of ["a ", "%aa", "\\", "'", "a%20", "a+"]) secrets.scrub(`a${piece.repeat(200_000)}`);
    assert.ok(Date.now() - started < 2_000, `${Date.now() - started} ms`);
  });
});

describe("a secret in stored state", () => {
  it("stays_hidden_and_keeps_evaluate_off_when_the_state_comes_back", async () => {
    let stored: BrowserStorageState | undefined;
    let saves = true;
    const browser = new FakeBrowser();
    const manager = createBrowserManager({
      browser,
      networkPolicy: { requireContainedProxy: false },
      contextOptions: () => ({
        ...(stored === undefined ? {} : { storageState: stored }),
        beforeClose: async ({ storageState }) => {
          if (saves) stored = await storageState();
        },
      }),
      vault: { entries: [{ name: "crm-login", origin: CRM }], resolve: () => SECRET },
    });
    const as = (sessionId: string, tenantId = "acme", userId = "u1") => ({ sessionId, runId: "r", ownership: { tenantId, userId } });
    const evaluate = (who: ReturnType<typeof as>) => manager.evaluate(who, { expression: "1" });
    const reopened = async (who: ReturnType<typeof as>) => {
      await manager.open(who, { url: `${CRM}/me` });
      const page = browser.contexts.at(-1)?.pages()[0] as unknown as FakePage;
      page.ariaText = `- textbox "Password" [ref=e3]: ${yaml(SECRET)}`;
      return (await manager.snapshot(who)).ariaSnapshot;
    };
    await manager.open(as("s"), { url: `${CRM}/login` });
    await manager.act(as("s"), FILL);
    saves = false;
    await manager.closeSession("s");
    assert.match(await reopened(as("s")), /hunter22/u, "nothing was saved: the context starts over");
    await manager.act(as("s"), FILL);
    saves = true;
    await manager.closeSession("s");

    // Only the host knows who shares a state, so every session of the tenant is covered.
    const service = { ...as("s5"), principal: { kind: "service", id: "cron" } as const };
    for (const who of [as("s"), as("s2"), service, as("s6", "acme", "u2")]) {
      assert.match(await reopened(who), /\[REDACTED\]/u);
      await assert.rejects(evaluate(who), { code: "ERR_PRISM_BROWSER_POLICY", message: /its stored state/u });
    }
    await manager.closeSession("s");
    assert.match(await reopened(as("s")), /\[REDACTED\]/u, "saved again without another fill");
    // Scrubbing another tenant's pages would tell that tenant what the secret is.
    assert.match(await reopened(as("s3", "other")), /hunter22/u);
    stored = undefined;
    await reopened(as("s4"));
    assert.equal((await evaluate(as("s4"))).value, 1, "no state, nothing to protect");
    await manager.close();
  });
});

describe("browser_act with a vault", () => {
  const tool = (withVault: boolean) => {
    const tools = createBrowserTools({
      browser: new FakeBrowser(),
      ...(withVault ? { vault: { entries: [{ name: "crm-login", origin: CRM }], resolve: () => SECRET } } : {}),
    });
    const act = tools.find(({ name }) => name === "browser_act");
    assert.ok(act);
    return act;
  };
  const context = { sessionId: "s", runId: "r", toolCallId: "c" } as ToolExecutionContext;
  const properties = (withVault: boolean) => (tool(withVault).parameters as { properties: Record<string, unknown> }).properties;

  it("the_schema_mentions_secrets_only_with_a_vault", async () => {
    const { secret, ...rest } = properties(true);
    assert.deepEqual((secret as { enum: string[] }).enum, ["crm-login"]);
    assert.deepEqual(rest, properties(false));
    assert.match(tool(true).description ?? "", /^- fill: target, text or secret; optional snapshotId, pageId$/mu);
    assert.equal((tool(false).description ?? "").includes("secret"), false);
    const refused = await tool(false).execute({ action: "fill", target: { label: "x" }, secret: "crm-login" }, context);
    assert.equal(refused.error?.message, 'browser_act fill does not take field "secret"');
  });

  it("fill_takes_exactly_one_of_text_and_secret", async () => {
    for (const extra of [{}, { text: "a", secret: "crm-login" }] as JsonObject[]) {
      const result = await tool(true).execute({ action: "fill", target: { label: "x" }, ...extra }, context);
      assert.equal(result.error?.message, "browser_act fill requires exactly one of the fields text and secret");
    }
    const typed = await tool(true).execute({ action: "type", target: { label: "x" }, secret: "crm-login" }, context);
    assert.equal(typed.error?.message, 'browser_act type does not take field "secret"');
  });
});

describe("vault in package mode", () => {
  const load = (config: object) =>
    createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsBrowser(config as ToolsBrowserConfig)] });

  it("secret_fill_on_matching_origin_never_shows_the_value", async () => {
    process.env.PRISM_TEST_BROWSER_VAULT = SECRET;
    const calls = [
      ["browser_open", { url: `${CRM}/login` }],
      ["browser_act", { action: "fill", target: { label: "Search" }, secret: "crm-login" }],
      ["browser_snapshot", {}],
    ] as const;
    const records: AgentEventRecord[] = [];
    const ledger = new Proxy({} as RunLedger, {
      get: (_target, method) =>
        method === "then" ? undefined : async (record: AgentEventRecord) => void (method === "appendEvent" && records.push(record)),
    });
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      runLedger: ledger,
      slots: { store: createMemorySessionStore() },
      packages: [
        mockProvider(
          [
            ...calls.map(([name, args], index) => [providerToolCall(toolCallContent(`c${index}`, name, { ...args })), providerDone()]),
            [providerTextDelta("ok"), providerDone()],
          ],
          { id: "mock" },
        ),
        toolsBrowser({ directEgress: true, vault }),
      ],
    });
    const newContext = launched[0]?.newContext.bind(launched[0]);
    assert.ok(launched[0] && newContext);
    launched[0].newContext = async (options) => {
      const context = await newContext(options);
      const newPage = context.newPage.bind(context);
      context.newPage = async () => {
        const page = (await newPage()) as unknown as FakePage;
        page.ariaText = `- textbox "Password" [ref=e3]: ${yaml(SECRET)}`;
        return page as never;
      };
      return context;
    };
    const session = await agent.session({ id: "s1", create: true });
    const events: AgentEvent[] = [];
    for await (const event of session.stream("go")) events.push(event);
    const entries = JSON.stringify(await session.entries());
    const page = launched[0].contexts[0]?.pages()[0] as unknown as FakePage;
    assert.equal(textbox(page).value, SECRET, "the page got it");
    assert.match(entries, /filled secret crm-login/u);
    assert.match(entries, /\[REDACTED\]/u);
    const visible = JSON.stringify([entries, events, records, agent.inspect()]);
    assert.equal(visible.includes("hunter22"), false);
    await agent.dispose();
  });

  it("the_source_of_a_failed_call_hides_a_submitted_secret", async () => {
    const tools = createBrowserTools({
      browser: new FakeBrowser(),
      networkPolicy: { requireContainedProxy: false },
      vault: { entries: [{ name: "crm-login", origin: CRM }], resolve: () => SECRET },
    });
    const context = { sessionId: "s", runId: "r", toolCallId: "c" } as ToolExecutionContext;
    const call = async (name: string, args: JsonObject) => {
      const result = await tools.find((tool) => tool.name === name)?.execute(args, context);
      assert.ok(result);
      return result;
    };
    await call("browser_open", { url: `${CRM}/login` });
    assert.equal((await call("browser_act", { action: "fill", target: { label: "Search" }, secret: "crm-login" })).error, undefined);
    // As after a form with method GET.
    await call("browser_act", { action: "navigate", url: `${CRM}/search?${new URLSearchParams({ q: SECRET })}` });
    const failed = await call("browser_act", { action: "wait", url: "https://never.example/", timeoutMs: 5 });
    assert.ok(failed.error);
    assert.equal(failed.metadata?.source, `${CRM}/search?q=[REDACTED]`);
    assert.equal(JSON.stringify(failed).includes("hunter22"), false);
  });

  it("project_scope_vault_and_audit_are_refused", async () => {
    for (const [key, value] of [
      ["vault", vault],
      ["audit", { har: { dir: "/tmp/har" } }],
    ] as const) {
      const from = (scope: "project" | "user") =>
        createAgent({
          model: { provider: "mock", model: "m" },
          packages: [
            bindManifestInstance(
              toolsBrowser,
              { [key]: value },
              {
                optional: false,
                source: { kind: "manifest", scope, scopes: { [key]: scope } },
              },
            ),
          ],
        });
      await assert.rejects(from("project"), { code: "config_scope_denied", path: `/${key}` });
      await (await from("user")).dispose();
    }
  });

  it("credentials_capability_only_with_vault", async () => {
    for (const [config, expected] of [
      [{}, []],
      [{ vault: [] }, []],
      [{ vault }, ["credentials"]],
    ] as const) {
      const agent = await load(config);
      const loaded = agent.inspect().packages.find(({ name }) => name === "@arnilo/prism-tools/browser");
      assert.deepEqual(loaded?.capabilities, expected);
      await agent.dispose();
    }
  });

  it("a_wrong_vault_fails_setup_before_the_launch", async () => {
    const entry = { name: "a", origin: CRM, ref: REF };
    const cases: readonly (readonly [object, RegExp])[] = [
      [{ vault: [{ ...entry, origin: "https://*.corp.example" }] }, /vault\[0\]\.origin/u],
      [{ vault: [{ ...entry, origin: `${CRM}/login` }] }, /vault\[0\]\.origin/u],
      [{ vault: [{ ...entry, origin: "http://crm.corp.example" }] }, /vault\[0\]\.origin/u],
      [{ vault: [{ ...entry, origin: "https://user@crm.corp.example" }] }, /vault\[0\]\.origin/u],
      [{ vault: [{ ...entry, name: "two words" }] }, /vault\[0\]\.name/u],
      [{ vault: [entry, entry] }, /vault\[1\]\.name repeats a/u],
      [{ vault: [entry], audit: { har: { dir: "/tmp/har" } } }, /vault and audit\.har exclude each other/u],
      [{ audit: { har: { dir: "relative" } } }, /audit\.har\.dir must be an absolute path/u],
      [{ vault: [{ ...entry, field: "password" }] }, /unknown key "field"/u],
    ];
    for (const [config, message] of cases) await assert.rejects(load(config), message);
    assert.equal(launched.length, 0);
    await (await load({ vault: [{ ...entry, origin: "http://localhost:3000" }] })).dispose();
  });

  it("a_literal_secret_is_refused_without_repeating_it", async () => {
    await assert.rejects(load({ vault: [{ name: "a", origin: CRM, ref: "hunter22-literal" }] }), (error: Error & { code?: string }) => {
      assert.equal(error.code, "secret_literal");
      assert.equal(error.message.includes("hunter22"), false);
      return true;
    });
  });

  it("package_conformance_with_a_vault", async () => {
    const result = await packageConformance(toolsBrowser({ vault }));
    assert.deepEqual(
      result.checks.filter((check) => !check.ok),
      [],
    );
  });
});
